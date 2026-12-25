// Расход, который не записался (карточка 3.34; Т02.33–Т02.35, Т02.15, Т02.16; договор — #394 8010828561, принят 8010851209).
// Стоит между слоем моделей и учётом подключений. Запись не прошла — повторяется сразу, потом фоном, пока не пройдёт; номер
// строки ставится до первой попытки, поэтому второй строки повтор не даёт. Пока расход подключения не записан, лимит на нём
// закрыт: сумма в базе меньше настоящей. Долги живут в памяти, но начатый запрос отмечен в базе (3.36, Т02.50; договор — #415
// 8014104263, принят 8014675996): сервер убили — при подъёме такой запрос становится долгом и пишется оценкой.
import { randomUUID } from 'node:crypto';
import type { JournalActor, LlmConnections, SpendInput, SpendRecovery } from '@system/db';
import { HttpError } from './http.js';

/** Пределы исполнителя, не строки ТЗ. */
export const SPEND_DEBT = {
  /** Паузы перед второй и третьей попыткой, мс. */
  quickMs: [500, 1500],
  /** Фон: первая пауза и самая длинная, мс. */
  firstMs: 5_000,
  maxMs: 5 * 60_000,
  /** Сколько ждать одну попытку; она не отменяется, следующая ждёт её же. */
  attemptMs: 5_000,
  /** После скольких отказов подряд фон ждёт следующего раза: база, скорее всего, не пишет вовсе. */
  failuresInRow: 3,
  /** Сколько ждать записи долгов при остановке сервера. */
  finishMs: 5_000,
  /** Не записывается дольше — знает Мастер. */
  stuckMs: 5 * 60_000,
  /**
   * Столько незаписанных строк — и новые ответы не начинаются ни на одном подключении (3.35). Без предела очередь росла бы, когда
   * лимита у подключения нет, а не пишется одна таблица расхода. Уже идущие ответы свой расход добавляют и сверх него: он не теряется.
   */
  max: 10_000,
  /** Сколько старт сервера ждёт записи оборванного прошлым запуском; остальное дописывает фон. */
  recoverMs: 10_000,
};
export type SpendDebtLimits = { readonly [K in keyof typeof SPEND_DEBT]: (typeof SPEND_DEBT)[K] };

export interface SpendDebts extends Pick<LlmConnections, 'recordSpend' | 'spendStatus' | 'openSpend'> {
  /**
   * Запросы, оборванные падением сервера, — в учёт оценкой (3.36). Зовётся один раз, до приёма запросов; не бросает: что не
   * записалось, пишет фон, а до тех пор лимит на этих подключениях закрыт.
   */
  recover(): Promise<void>;
  /** Остановка сервера: последняя попытка записать всё; не вышло — в лог число потерянных строк. */
  finish(): Promise<void>;
}

export interface SpendDebtOptions {
  /** Расход не записывается дольше stuckMs. Бросила — зовётся снова со следующей фоновой попыткой. */
  readonly onStuck?: (since: Date, requests: number, recorded: boolean) => Promise<void>;
  readonly limits?: Partial<SpendDebtLimits>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

type Recorded = Awaited<ReturnType<LlmConnections['recordSpend']>>;

interface Debt {
  readonly actor: JournalActor;
  readonly input: SpendInput & { readonly id: string };
  readonly since: number;
  /** Идущая попытка: вторая рядом с ней не начинается. */
  attempt: Promise<Recorded> | null;
  failed: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const codeOf = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? 'ошибка');

export function createSpendDebts(connections: Pick<LlmConnections, 'recordSpend' | 'spendStatus' | 'openSpend'>, recovery: SpendRecovery, options: SpendDebtOptions = {}): SpendDebts {
  const limits: SpendDebtLimits = { ...SPEND_DEBT, ...options.limits };
  const now = options.now ?? Date.now;
  const log = options.log ?? ((m: string) => console.error(m));
  /** Всё, что ещё не записано, по порядку. Запись, которая идёт в первый раз, тоже здесь. */
  const debts = new Set<Debt>();
  /** О чём надо сказать Мастеру: копится, пока уведомление не записалось. */
  let stuck: { since: number; requests: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pause = limits.firstMs;

  /** Начатые этим запуском запросы, пока не прочитано, что осталось от прошлого: их считать оборванными нельзя. null — прочитано. */
  let unread: Set<string> | null = null;

  /** Долги, которые уже не прошли хоть раз. */
  const late = (): Debt[] => [...debts].filter((d) => d.failed);

  function noteStuck(): void {
    const list = late();
    const since = Math.min(...list.map((d) => d.since));
    if (list.length === 0 || now() - since < limits.stuckMs) return;
    stuck = { since: Math.min(since, stuck?.since ?? since), requests: Math.max(list.length, stuck?.requests ?? 0) };
  }

  async function inTime<T>(work: Promise<T>): Promise<T> {
    let tooLong: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, no) => {
          tooLong = setTimeout(() => no(Object.assign(new Error('учёт расхода: база отвечает слишком долго'), { code: 'TIMEOUT' })), limits.attemptMs);
        }),
      ]);
    } finally {
      clearTimeout(tooLong);
    }
  }

  /** Оборванное прошлым запуском — в долги. Уже просроченные: их записи ждёт лимит, и фон их не пропустит. */
  async function readLeftovers(): Promise<void> {
    const own = unread;
    if (own === null) return;
    const found = await inTime(recovery.spendLeftovers());
    if (unread !== own) return; // Прочитала соседняя попытка.
    unread = null;
    for (const { actor, input } of found) {
      if (!own.has(input.id)) debts.add({ actor, input, since: now(), attempt: null, failed: true });
    }
  }

  /** Одна попытка записать долг, не дольше attemptMs. Не прошла — ошибка, долг остаётся. */
  async function write(debt: Debt): Promise<Recorded> {
    debt.attempt ??= (async () => {
      try {
        const r = await connections.recordSpend(debt.actor, debt.input);
        // Пока долг ещё в очереди: был просрочен — Мастер узнает и о записанном.
        noteStuck();
        // Записано. Или подключения уже нет — его учёта тоже: писать некуда (3.9).
        debts.delete(debt);
        return r;
      } finally {
        debt.attempt = null;
      }
    })();
    try {
      return await inTime(debt.attempt);
    } catch (err) {
      if (debts.has(debt)) {
        debt.failed = true;
        plan();
      }
      throw err;
    }
  }

  function plan(): void {
    if (timer !== null || (late().length === 0 && stuck === null && unread === null)) return;
    timer = setTimeout(() => {
      void background().finally(() => {
        timer = null;
        pause = late().length === 0 && unread === null ? limits.firstMs : Math.min(pause * 2, limits.maxMs);
        plan();
      });
    }, pause);
    timer.unref();
  }

  /** В конец: непроходящий долг не заслоняет остальные. */
  function toEnd(debt: Debt): void {
    if (debts.delete(debt)) debts.add(debt);
  }

  /** Очередь полна: есть ли место после попытки записать одну строку. */
  async function room(): Promise<boolean> {
    const debt = late()[0] ?? [...debts][0];
    if (debts.size < limits.max || debt === undefined) return true;
    try {
      await write(debt);
    } catch {
      toEnd(debt);
    }
    return debts.size < limits.max;
  }

  async function background(): Promise<void> {
    let failures = 0;
    await readLeftovers().catch((err: unknown) => log(`учёт расхода: оборванные запросы не прочитаны, повторю (${codeOf(err)})`));
    for (const debt of late()) {
      if (!debts.has(debt)) continue; // Записан, пока фон был занят другими.
      try {
        await write(debt);
        failures = 0;
      } catch (err) {
        failures += 1;
        toEnd(debt);
        log(`учёт расхода: не записан, повторю (${codeOf(err)}); ждут записи: ${late().length}`);
        if (failures >= limits.failuresInRow) break;
      }
    }
    noteStuck();
    if (stuck === null) return;
    try {
      await options.onStuck?.(new Date(stuck.since), stuck.requests, late().length === 0);
      stuck = null;
    } catch (err) {
      log(`учёт расхода: уведомление Мастеру не записалось (${codeOf(err)})`);
    }
  }

  return {
    async recordSpend(actor, input) {
      const debt: Debt = { actor, input: { ...input, id: input.id ?? randomUUID() }, since: now(), attempt: null, failed: false };
      debts.add(debt);
      for (const wait of limits.quickMs) {
        try {
          return await write(debt);
        } catch {
          await sleep(wait);
        }
      }
      return write(debt);
    },

    async spendStatus(actor, id, model, at) {
      if (unread !== null) await readLeftovers().catch(() => undefined);
      // Долги — до чтения суммы: записанный во время чтения в неё мог не попасть.
      const owed = [...debts].filter((d) => d.input.connectionId.toLowerCase() === id.toLowerCase());
      const gate = await connections.spendStatus(actor, id, model, at);
      if (!gate.ok || gate.value.limit?.reached) return gate;
      if (!(await room())) throw new HttpError(503, { error: 'unavailable' });
      if (gate.value.limit === null) return gate;
      // Что осталось от прошлого запуска, неизвестно — значит, неизвестна и сумма.
      if (unread !== null) throw new HttpError(503, { error: 'unavailable' });
      if (owed.length === 0) return gate;
      for (const debt of owed.filter((d) => debts.has(d))) {
        try {
          await write(debt);
        } catch {
          // Как у 3.33: сумма неизвестна — мимо лимита не пропускаем.
          throw new HttpError(503, { error: 'unavailable' });
        }
      }
      return connections.spendStatus(actor, id, model, at);
    },

    async openSpend(actor, input) {
      unread?.add(input.id);
      await inTime(connections.openSpend(actor, input));
    },

    async recover() {
      unread = new Set();
      const until = now() + limits.recoverMs;
      try {
        await readLeftovers();
      } catch (err) {
        log(`учёт расхода: оборванные запросы не прочитаны, повторю (${codeOf(err)})`);
        plan();
        return;
      }
      const found = debts.size;
      if (found === 0) return;
      let failures = 0;
      for (const debt of [...debts]) {
        if (failures >= limits.failuresInRow || now() >= until) break;
        try {
          await write(debt);
          failures = 0;
        } catch {
          failures += 1;
        }
      }
      log(`учёт расхода: оборвано падением сервера запросов: ${found}, записано оценкой: ${found - debts.size}`);
      plan();
    },

    async finish() {
      let over: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...debts].map(write)),
        new Promise((r) => {
          over = setTimeout(r, limits.finishMs);
        }),
      ]);
      clearTimeout(over);
      if (debts.size > 0) log(`учёт расхода: сервер останавливается, не записано строк: ${debts.size}`);
    },
  };
}
