// Расход, который не записался (карточка 3.34; Т02.33–Т02.35, Т02.15, Т02.16).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpendGate, SpendInput, SpendLeftover } from '@system/db';
import { createModelGateway } from './chats.js';
import { createSpendDebts, SPEND_DEBT, type SpendDebtOptions } from './spend-debts.js';

const ANNA = { id: 'anna', email: 'anna@example.invalid' };
const BORIS = { id: 'boris', email: 'boris@example.invalid' };
const LIMIT = 100;

const input = (over: Partial<SpendInput> = {}): SpendInput => ({ connectionId: 'c1', messageId: 'm1', provider: 'openai', model: 'gpt', usage: { input: 10, output: 0, extra: null }, inputChars: 0, outputChars: 0, at: new Date('2026-12-23T23:59:00Z'), ...over });

/** Учёт, как в базе: строка на номер, сумма — вход; запись падает, зависает или падает уже после записи. */
function book(limit: number | null = LIMIT) {
  const rows = new Map<string, SpendInput>();
  const b = {
    rows,
    calls: 0,
    mode: 'ok' as 'ok' | 'fail' | 'hang' | 'written-but-failed' | 'gone',
    failNext: 0,
    spent: () => [...rows.values()].reduce((sum, r) => sum + (r.usage?.input ?? 0), 0),
    release: (): void => undefined,
    /** Начатые прошлым запуском и не записанные (3.36). */
    left: [] as SpendLeftover[],
    readFails: false,
    recovery: {
      spendLeftovers: async () => {
        if (b.readFails) throw Object.assign(new Error('нет связи'), { code: 'ECONNRESET' });
        return b.left.filter((l) => !rows.has(l.input.id));
      },
    },
    connections: {
      openSpend: async () => undefined,
      recordSpend: async (_who: unknown, x: SpendInput) => {
        b.calls += 1;
        if (b.mode === 'hang') await new Promise<void>((r) => (b.release = r));
        if (b.mode === 'gone') return { ok: false as const, error: 'not-found' as const };
        if (b.mode === 'fail' || b.failNext > 0) {
          b.failNext -= 1;
          throw Object.assign(new Error('нет места'), { code: '53100' });
        }
        rows.set(x.id as string, x);
        if (b.mode === 'written-but-failed') throw Object.assign(new Error('связь оборвалась'), { code: 'ECONNRESET' });
        return { ok: true as const, value: { amount: x.usage?.input ?? 0, estimated: false } };
      },
      spendStatus: async () => {
        const spent = b.spent();
        const at = new Date(0);
        const status = limit === null ? null : { amount: limit, period: 'month' as const, currency: 'USD' as const, spent, periodStart: at, resetsAt: at, reached: spent >= limit };
        return { ok: true as const, value: { limit: status, priced: true, scope: 'connection', hidden: false } satisfies SpendGate };
      },
    },
  };
  return b;
}

const log: string[] = [];
const make = (b: ReturnType<typeof book>, options: SpendDebtOptions = {}) => createSpendDebts(b.connections, b.recovery, { log: (m) => void log.push(m), ...options });
/** Записать и пройти сразу все быстрые попытки. */
async function failed(debts: ReturnType<typeof make>, x: SpendInput, who = ANNA): Promise<void> {
  const r = expect(debts.recordSpend(who, x)).rejects.toMatchObject({ code: '53100' });
  await vi.advanceTimersByTimeAsync(2_000);
  await r;
}
const gate = (debts: ReturnType<typeof make>, connectionId = 'c1', who = ANNA) => debts.spendStatus(who, connectionId, 'gpt', new Date());
const UNAVAILABLE = { status: 503, body: { error: 'unavailable' } };

describe('расход не теряется при сбое записи (3.34)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-24T00:00:00Z') });
    log.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('запись упала дважды и прошла с третьего раза: строка одна, момент прежний', async () => {
    const b = book();
    b.failNext = 2;
    const debts = make(b);
    const r = debts.recordSpend(ANNA, input());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await r).toEqual({ ok: true, value: { amount: 10, estimated: false } });
    expect(b.calls).toBe(3);
    expect([...b.rows.values()]).toEqual([{ ...input(), id: expect.any(String) }]);
  });

  it('не пишется долго, лимит стоит — 503; база ожила — проверка сама записывает долг и видит настоящую сумму', async () => {
    const b = book(15);
    const debts = make(b);
    await debts.recordSpend(ANNA, input());
    b.mode = 'fail';
    await failed(debts, input());
    await expect(gate(debts)).rejects.toMatchObject(UNAVAILABLE);
    b.mode = 'ok';
    expect(await gate(debts)).toMatchObject({ ok: true, value: { limit: { spent: 20, reached: true } } });
    expect(b.rows.size).toBe(2);
  });

  it('слой моделей отдаёт тот же отказ: чат не пойдёт к модели и сообщение не сохранит', async () => {
    const b = book();
    const debts = make(b);
    const models = createModelGateway({ list: async () => [], ...debts }, {} as Parameters<typeof createModelGateway>[1]);
    const target = { connectionId: 'c1', provider: 'openai', model: 'gpt' } as const;
    const entry = { target, messageId: 'm1', usage: { input: 10, output: 0, extra: null }, inputChars: 0, outputChars: 0, refusedBeforeStream: false, at: new Date() };
    b.mode = 'fail';
    const r = expect(models.record(ANNA, entry)).rejects.toMatchObject({ code: '53100' });
    await vi.advanceTimersByTimeAsync(2_000);
    await r;
    await expect(models.spend(ANNA, target, new Date())).rejects.toMatchObject(UNAVAILABLE);
    b.mode = 'ok';
    expect(await models.spend(ANNA, target, new Date())).toMatchObject({ limit: { spent: 10 } });
  });

  it('долг одного человека держит общий лимит для другого, а чужое подключение не держит', async () => {
    const b = book();
    const debts = make(b);
    b.mode = 'fail';
    await failed(debts, input(), BORIS);
    await expect(gate(debts, 'C1', ANNA)).rejects.toMatchObject(UNAVAILABLE);
    expect(await gate(debts, 'c2', ANNA)).toMatchObject({ ok: true });
  });

  it('долг записался, пока читали сумму: сумма перечитывается, мимо лимита никто не проходит', async () => {
    const b = book(10);
    const old = await b.connections.spendStatus();
    let read = (): void => undefined;
    let first = true;
    const debts = make({
      ...b,
      connections: {
        ...b.connections,
        spendStatus: async () => {
          if (!first) return b.connections.spendStatus();
          first = false;
          await new Promise<void>((r) => (read = r));
          return old;
        },
      },
    });
    b.mode = 'fail';
    await failed(debts, input());
    b.mode = 'ok';
    const g = gate(debts);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(b.rows.size).toBe(1);
    read();
    expect(await g).toMatchObject({ value: { limit: { spent: 10, reached: true } } });
  });

  it('лимита нет или он уже достигнут — долг не держит', async () => {
    for (const limit of [null, 0]) {
      const b = book(limit);
      const debts = make(b);
      b.mode = 'fail';
      await failed(debts, input());
      const calls = b.calls;
      expect(await gate(debts)).toMatchObject({ ok: true });
      expect(b.calls).toBe(calls);
    }
  });

  it('очередь полна: новые ответы не начинаются и без лимита; ни одна строка не потеряна; место появилось — снова можно (3.35)', async () => {
    const b = book(null);
    const debts = make(b, { limits: { max: 3 } });
    b.mode = 'fail';
    for (let i = 0; i < 2; i += 1) await failed(debts, input());
    expect(await gate(debts)).toMatchObject({ ok: true });
    await failed(debts, input());
    for (const id of ['c1', 'c2']) await expect(gate(debts, id)).rejects.toMatchObject(UNAVAILABLE);
    // Ответ, который уже шёл, дописывает свой расход и сверх предела.
    await failed(debts, input());
    b.mode = 'ok';
    // Проверка пишет по одной строке: одной мало — ещё отказ, следующая проходит.
    await expect(gate(debts)).rejects.toMatchObject(UNAVAILABLE);
    expect(await gate(debts)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(SPEND_DEBT.maxMs);
    expect(b.rows.size).toBe(4);
  });

  it('очередь полна, первый долг не проходит никогда: проверка берёт следующий (3.35)', async () => {
    const b = book(null);
    const debts = make({ ...b, connections: { ...b.connections, recordSpend: async (who, x) => (x.model === 'bad' || b.mode === 'fail' ? Promise.reject(Object.assign(new Error('нет'), { code: '53100' })) : b.connections.recordSpend(who, x)) } }, { limits: { max: 2, firstMs: 3_600_000 } });
    b.mode = 'fail';
    await failed(debts, input({ model: 'bad' }));
    await failed(debts, input());
    b.mode = 'ok';
    await expect(gate(debts)).rejects.toMatchObject(UNAVAILABLE);
    expect(await gate(debts)).toMatchObject({ ok: true });
    expect(b.rows.size).toBe(1);
  });

  const leftover = (id: string, over: Partial<SpendInput> = {}): SpendLeftover => ({ actor: ANNA, input: { ...input(over), id } });

  it('подъём: оборванные запросы записаны, каждый один раз, со своим моментом; второй подъём ничего не добавляет (3.36)', async () => {
    const b = book();
    b.left = [leftover('a'), leftover('b', { connectionId: 'c2' })];
    await make(b).recover();
    expect([...b.rows.keys()]).toEqual(['a', 'b']);
    expect(b.rows.get('a')?.at).toEqual(new Date('2026-12-23T23:59:00Z'));
    await make(b).recover();
    expect(b.calls).toBe(2);
    expect(log).toEqual([expect.stringContaining('записано оценкой: 2')]);
  });

  it('подъём, а записать не вышло: сервер стартует, лимит на этом подключении закрыт, без лимита — открыт; записалось — открыт (3.36)', async () => {
    for (const limit of [LIMIT, null]) {
      const b = book(limit);
      b.left = [leftover('a')];
      b.mode = 'fail';
      const debts = make(b);
      await debts.recover();
      if (limit === null) expect(await gate(debts)).toMatchObject({ ok: true });
      else await expect(gate(debts)).rejects.toMatchObject(UNAVAILABLE);
      expect(await gate(debts, 'c2')).toMatchObject({ ok: true });
      b.mode = 'ok';
      await vi.advanceTimersByTimeAsync(SPEND_DEBT.firstMs);
      expect([...b.rows.keys()]).toEqual(['a']);
      expect(await gate(debts)).toMatchObject({ ok: true });
    }
  });

  it('подъём, а прочитать оборванное не вышло: с лимитом закрыто всё; прочитано фоном — свои идущие запросы за оборванные не приняты (3.36)', async () => {
    const b = book();
    b.readFails = true;
    const debts = make(b);
    await debts.recover();
    for (const id of ['c1', 'c2']) await expect(gate(debts, id)).rejects.toMatchObject(UNAVAILABLE);
    await debts.openSpend(ANNA, { id: 'mine', connectionId: 'c1', messageId: 'm2', provider: 'openai', model: 'gpt', inputChars: 5, at: new Date() });
    b.left = [leftover('a'), leftover('mine')];
    b.readFails = false;
    await vi.advanceTimersByTimeAsync(SPEND_DEBT.firstMs);
    expect([...b.rows.keys()]).toEqual(['a']);
    expect(await gate(debts)).toMatchObject({ ok: true });
  });

  it('подъём: база молчит — старт ждёт не дольше предела (3.36)', async () => {
    const b = book();
    b.mode = 'hang';
    b.left = Array.from({ length: 50 }, (_, i) => leftover(`r${i}`));
    let up = false;
    void make(b).recover().then(() => (up = true));
    await vi.advanceTimersByTimeAsync(SPEND_DEBT.recoverMs + SPEND_DEBT.attemptMs);
    expect(up).toBe(true);
  });

  it('отметка начала зависла: ответ не ждёт её вечно (3.36)', async () => {
    const b = book();
    const debts = make({ ...b, connections: { ...b.connections, openSpend: () => new Promise<undefined>(() => undefined) } });
    const r = expect(debts.openSpend(ANNA, { id: 'x', connectionId: 'c1', messageId: 'm1', provider: 'openai', model: 'gpt', inputChars: 5, at: new Date() })).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(SPEND_DEBT.attemptMs);
    await r;
  });

  it('база записала, а ответ о записи потерялся: второй строки нет', async () => {
    const b = book();
    b.mode = 'written-but-failed';
    const debts = make(b);
    const r = debts.recordSpend(ANNA, input()).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    await r;
    b.mode = 'ok';
    expect(await gate(debts)).toMatchObject({ ok: true, value: { limit: { spent: 10 } } });
    expect(b.rows.size).toBe(1);
  });

  it('запись зависла: проверка не ждёт вечно, вторая попытка рядом не начинается, прошла — долга нет', async () => {
    const b = book();
    b.mode = 'hang';
    const debts = make(b);
    const r = debts.recordSpend(ANNA, input()).catch(() => 'не записано');
    const g = expect(gate(debts)).rejects.toMatchObject(UNAVAILABLE);
    await vi.advanceTimersByTimeAsync(SPEND_DEBT.attemptMs);
    await g;
    await vi.advanceTimersByTimeAsync(2_000 + 2 * SPEND_DEBT.attemptMs);
    expect(await r).toBe('не записано');
    expect(b.calls).toBe(1);
    b.mode = 'ok';
    b.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await gate(debts)).toMatchObject({ ok: true, value: { limit: { spent: 10 } } });
    expect(b.calls).toBe(1);
  });

  it('фон пишет сам, с растущей паузой; записано — больше не повторяет', async () => {
    const b = book();
    b.mode = 'fail';
    const debts = make(b);
    await failed(debts, input());
    expect(b.calls).toBe(3);
    // Пауза идёт от первого отказа, две секунды из пяти заняли быстрые попытки.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(b.calls).toBe(4);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(b.calls).toBe(4);
    b.mode = 'ok';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.rows.size).toBe(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(b.calls).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('непроходящие долги не заслоняют остальные', async () => {
    const b = book(null);
    const debts = make({ ...b, connections: { ...b.connections, recordSpend: async (who, x) => (x.model === 'bad' || b.mode === 'fail' ? Promise.reject(Object.assign(new Error('нет'), { code: '53100' })) : b.connections.recordSpend(who, x)) } });
    b.mode = 'fail';
    for (let i = 0; i < 3; i += 1) await failed(debts, input({ model: 'bad' }));
    await failed(debts, input());
    b.mode = 'ok';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.rows.size).toBe(1);
  });

  it('подключение удалили — долг снят', async () => {
    const b = book();
    b.mode = 'fail';
    const debts = make(b);
    await failed(debts, input());
    b.mode = 'gone';
    expect(await gate(debts)).toMatchObject({ ok: true });
    b.mode = 'fail';
    expect(await gate(debts)).toMatchObject({ ok: true });
  });

  it('дольше пяти минут — уведомление: с какого времени и сколько запросов; короче — нет', async () => {
    const b = book();
    b.mode = 'fail';
    const told: unknown[] = [];
    const debts = make(b, { onStuck: async (...x) => void told.push(x) });
    const since = new Date();
    await failed(debts, input());
    await failed(debts, input());
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(told).toEqual([]);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(told).toEqual([[since, 2, false]]);
    b.mode = 'ok';
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(b.rows.size).toBe(2);
  });

  it('не пишет вся база: уведомление приходит, когда она вернулась, и говорит, что расход уже записан', async () => {
    const b = book();
    b.mode = 'fail';
    const told: unknown[] = [];
    const debts = make(b, {
      onStuck: async (...x) => {
        if (b.mode === 'fail') throw Object.assign(new Error('нет'), { code: '53100' });
        told.push(x);
      },
    });
    const since = new Date();
    await failed(debts, input());
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(told).toEqual([]);
    b.mode = 'ok';
    // Долг записала проверка лимита, а не фон.
    await gate(debts);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(told).toEqual([[since, 1, true]]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(told).toHaveLength(1);
  });

  it('остановка: долг записан; не вышло — в лог только число строк; зависла — не дольше пяти секунд', async () => {
    const b = book();
    b.mode = 'fail';
    const debts = make(b);
    await failed(debts, input());
    log.length = 0;
    await debts.finish();
    expect(log).toEqual(['учёт расхода: сервер останавливается, не записано строк: 1']);
    b.mode = 'hang';
    const end = debts.finish();
    await vi.advanceTimersByTimeAsync(5_000);
    await end;
    b.mode = 'ok';
    b.release();
    await debts.finish();
    expect(b.rows.size).toBe(1);
  });
});
