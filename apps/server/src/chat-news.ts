// «Что нового» в открытом чате (карточка 5.35, Т05.53): какие сообщения изменились с отметки экрана и кто ждёт нового. Хранится в памяти,
// только id и номера, без текста: сервер у установки один. После перезапуска прежние отметки не годятся — экран перечитывает ленту.
import { createHash, randomBytes } from 'node:crypto';

export const NEWS_LIMITS = {
  /** Столько последних изменений чата помнит сервер. */
  events: 200,
  /** И столько времени после последнего изменения. */
  keepMs: 10 * 60_000,
} as const;

/** Отметка экрана: до какого изменения он всё видел и что ему тогда было закрыто. */
export interface NewsMark {
  readonly boot: string;
  readonly tick: number;
  readonly shut: string;
}

/** Что изменилось после отметки. */
export interface NewsSince {
  /** Перечитать ленту: ответ раскрыли или закрыли, сообщение заменили. */
  readonly reload: boolean;
  readonly ids: ReadonlySet<string>;
}

interface ChatLog {
  /** Изменения до этого номера включительно забыты. */
  from: number;
  /** null — перечитать ленту. */
  readonly events: { readonly tick: number; readonly id: string | null }[];
}

const MARK_RE = /^([0-9a-f]{16})\.([0-9a-z]{1,11})\.([0-9A-Za-z_-]{16})$/;

/** Отпечаток закрытого: сравнивается, обратно не читается. */
export const shutPrint = (parts: readonly string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 16);

export function parseMark(text: string | null): NewsMark | null {
  const m = MARK_RE.exec(text ?? '');
  return m === null ? null : { boot: m[1] ?? '', tick: parseInt(m[2] ?? '', 36), shut: m[3] ?? '' };
}

export class ChatNews {
  private readonly boot = randomBytes(8).toString('hex');
  private readonly logs = new Map<string, ChatLog>();
  private readonly waiting = new Map<string, Set<() => void>>();
  /** Номер — время, но всегда растёт: по отметке не узнать, сколько всего писали в Системе. */
  private last = 0;
  /** Последний номер среди забытых целиком чатов. */
  private forgotten = 0;

  constructor(private readonly now: () => number) {}

  /** Место «всё, что было до сих пор». */
  position(): number {
    this.last = Math.max(this.last, this.now());
    return this.last;
  }

  mark(tick: number, shut: string): string {
    return `${this.boot}.${tick.toString(36)}.${shut}`;
  }

  /** Сообщения появились или изменились; null вместо id — перечитать ленту. */
  note(chatId: string, ids: readonly (string | null)[]): void {
    this.forget();
    let log = this.logs.get(chatId);
    if (log === undefined) {
      log = { from: this.forgotten, events: [] };
      this.logs.set(chatId, log);
    }
    for (const id of ids) {
      this.last = Math.max(this.last + 1, this.now());
      log.events.push({ tick: this.last, id });
    }
    for (const old of log.events.splice(0, Math.max(0, log.events.length - NEWS_LIMITS.events))) log.from = old.tick;
    this.wake([chatId]);
  }

  /** null — сервер этого уже не помнит. */
  since(chatId: string, mark: NewsMark): NewsSince | null {
    const log = this.logs.get(chatId);
    if (mark.boot !== this.boot || mark.tick < (log?.from ?? this.forgotten)) return null;
    const after = (log?.events ?? []).filter((e) => e.tick > mark.tick);
    return { reload: after.some((e) => e.id === null), ids: new Set(after.flatMap((e) => (e.id === null ? [] : [e.id]))) };
  }

  /** Будить при каждом изменении чата; возвращает отписку. */
  watch(chatId: string, wake: () => void): () => void {
    const all = this.waiting.get(chatId) ?? new Set();
    this.waiting.set(chatId, all.add(wake));
    return () => {
      all.delete(wake);
      if (all.size === 0 && this.waiting.get(chatId) === all) this.waiting.delete(chatId);
    };
  }

  watchers(chatId: string): number {
    return this.waiting.get(chatId)?.size ?? 0;
  }

  watched(): string[] {
    return [...this.waiting.keys()];
  }

  wake(chatIds: Iterable<string>): void {
    for (const id of chatIds) for (const w of [...(this.waiting.get(id) ?? [])]) w();
  }

  private forget(): void {
    const old = this.now() - NEWS_LIMITS.keepMs;
    for (const [id, log] of this.logs) {
      const tick = log.events.at(-1)?.tick ?? 0;
      if (tick >= old) continue;
      this.logs.delete(id);
      this.forgotten = Math.max(this.forgotten, tick);
    }
  }
}
