// Узел задачи в чате (карточка 6.43; Т07.22–Т07.29; договор #315 7980874309, решения 7980895738 и 7980951000). Хранится
// отдельно от переписки, одна строка на задачу. Содержимое у личного чата — шифротекст ключом владельца. Слова человека не
// копируются: в узле ссылка на сообщение, текст подставляет Система. Правила порядка и переходов — task-rules.ts.
import type pg from 'pg';
import { isUuid } from './journal.js';
import { decodeContent } from './chats.js';
import { KeysUnavailableError, type PersonalKeys } from './personal-key.js';
import { acceptClosed, applyTaskChanges, duringAnswer, namedTasks, TaskRefused, untilAccepted, withRead, type TaskRead, type TaskDoc, type TaskRefusal, type TaskStatus } from './task-rules.js';

export const TASK_FORMAT_VERSION = 1;

/** Готовых задач за один список: предел исполнения, дальше — с номера before. */
export const FINISHED_PAGE = 50;

/** Готовые задачи, новые первыми; more — есть и старше. */
export interface FinishedTasks {
  readonly tasks: readonly { readonly number: number; readonly deliverable: string }[];
  readonly more: boolean;
}

/** Задача для запроса к модели: содержимое и слова человека из сообщений. */
export interface ChatTask {
  readonly number: number;
  readonly status: TaskStatus;
  readonly version: number;
  readonly doc: TaskDoc;
  /** Сообщения из «дано» в порядке переписки: номер и текст. */
  readonly messages: readonly { readonly id: string; readonly seq: number; readonly text: string }[];
}

export type TaskChangeResult =
  | { readonly ok: true; readonly value: readonly ChatTask[] }
  | { readonly ok: false; readonly error: 'not-found' }
  /** Задача изменилась после того, как её видел вызывающий: вот какая она сейчас. */
  | { readonly ok: false; readonly error: 'changed'; readonly value: readonly ChatTask[] }
  | { readonly ok: false; readonly error: 'refused'; readonly at: number; readonly code: TaskRefusal; readonly detail: string };

export interface TaskChange {
  /** Ответ агента, в котором идёт вызов, и сообщение человека, на которое он отвечает. */
  readonly answerId: string;
  readonly messageId: string;
  /** Номер задачи → версия, которую видел вызывающий. */
  readonly seen: ReadonlyMap<number, number>;
  /** Что из файлов прочитано (6.44): без этого «готово» не засчитать. */
  readonly reading: TaskRead;
  readonly changes: unknown;
}

export interface Tasks {
  /**
   * Задачи своего чата для запроса к модели (Т07.29): все незаконченные и последняя законченная — к ней возвращаются
   * поправкой (Т07.27). Чужой чат и чат уведомлений — not-found.
   */
  current(actor: { readonly id: string }, chatId: string): Promise<{ readonly ok: true; readonly value: readonly ChatTask[] } | { readonly ok: false; readonly error: 'not-found' }>;
  /** Готовые задачи своего чата (Т07.26): по списку находят ту, к которой вернулся человек. before — только с меньшим номером. */
  finished(actor: { readonly id: string }, chatId: string, before?: number): Promise<{ readonly ok: true; readonly value: FinishedTasks } | { readonly ok: false; readonly error: 'not-found' }>;
  /** Одна задача своего чата целиком, в любом статусе; нет — null. answerId — глазами этого ответа: закрытое в нём «готово». */
  one(actor: { readonly id: string }, chatId: string, number: number, answerId?: string): Promise<{ readonly ok: true; readonly value: ChatTask | null } | { readonly ok: false; readonly error: 'not-found' }>;
  /**
   * Записать прочитанное в незаконченные задачи (Т07.28). seen — как у change: задачу, изменённую в другом месте, не трогает.
   * Возвращает изменившиеся.
   */
  markRead(actor: { readonly id: string }, chatId: string, answerId: string, seen: ReadonlyMap<number, number>, reading: TaskRead): Promise<readonly ChatTask[]>;
  /** Ответ прошёл проверку: закрытое в нём становится «готово» (Т07.26). Возвращает изменившиеся. */
  accept(actor: { readonly id: string }, chatId: string, answerId: string): Promise<readonly ChatTask[]>;
  /** Применить набор изменений целиком или никак. Закрытое ждёт accept; возвращает задетые задачи глазами этого ответа. */
  change(actor: { readonly id: string }, chatId: string, input: TaskChange): Promise<TaskChangeResult>;
}

interface TaskRow {
  id: string;
  number: number;
  status: TaskStatus;
  version: number;
  formatVersion: number;
  sealed: Buffer | null;
  content: unknown;
}

interface OwnChat {
  id: string;
  ownerId: string;
  personal: boolean;
}

interface TaskWrite {
  readonly number: number;
  readonly doc: TaskDoc;
  readonly row: TaskRow | undefined;
  readonly sealed: Buffer | null;
  readonly content: string | null;
}

/** Задача, какой она стала после записи. */
const written = (w: TaskWrite): { number: number; version: number; doc: TaskDoc } => ({ number: w.number, version: (w.row?.version ?? 0) + 1, doc: w.doc });

const seenIn = <T extends { doc: TaskDoc }>(t: T, answerId: string): T => ({ ...t, doc: duringAnswer(t.doc, answerId) });

/** Попыток поставить «готово», если задачу в тот же миг пишет кто-то ещё. */
const ACCEPT_TRIES = 3;

const COLUMNS = '"id", "number", "status", "version", "formatVersion", "sealed", "content"';

export function createTasks(pool: pg.Pool, keys?: PersonalKeys): Tasks {
  function vault(): PersonalKeys {
    if (!keys) throw new KeysUnavailableError('не подключено');
    return keys;
  }

  async function unsealMany(ownerId: string, items: readonly Buffer[]): Promise<unknown[]> {
    if (items.length === 0) return [];
    const plain = await vault().decryptPersonalMany(ownerId, items.map((b) => new Uint8Array(b)));
    return plain.map((p) => JSON.parse(Buffer.from(p).toString('utf8')) as unknown);
  }

  /** Чат, в который человек пишет: только свой и не чат уведомлений (4.1). */
  async function ownChat(q: pg.Pool | pg.PoolClient, actorId: string, chatId: string, lock = false): Promise<OwnChat | null> {
    if (!isUuid(actorId) || !isUuid(chatId)) return null;
    const r = await q.query<OwnChat>(
      `SELECT c."id", c."ownerId", c."personal" FROM "chat" c JOIN "thing" t ON t."id" = c."id"
        WHERE c."id" = $1 AND c."ownerId" = $2 AND t."deletedAt" IS NULL AND NOT t."system"${lock ? ' FOR UPDATE OF c' : ''}`,
      [chatId, actorId],
    );
    return r.rows[0] ?? null;
  }

  async function docsOf(chat: OwnChat, rows: readonly TaskRow[]): Promise<Map<number, { row: TaskRow; doc: TaskDoc }>> {
    const sealed = rows.filter((r) => r.sealed !== null);
    const opened = await unsealMany(chat.ownerId, sealed.map((r) => r.sealed as Buffer));
    const plain = new Map(sealed.map((r, i) => [r.id, opened[i]]));
    return new Map(
      rows.map((row) => {
        if (row.formatVersion !== TASK_FORMAT_VERSION) throw new Error(`задача: неизвестная версия формата ${row.formatVersion}`);
        return [row.number, { row, doc: (row.sealed !== null ? plain.get(row.id) : row.content) as TaskDoc }];
      }),
    );
  }

  /** Тексты сообщений этого чата: слова человека, как он их написал. */
  async function texts(chat: OwnChat, ids: readonly string[]): Promise<Map<string, { id: string; seq: number; text: string }>> {
    if (ids.length === 0) return new Map();
    const r = await pool.query<{ id: string; seq: string; formatVersion: number; sealed: Buffer | null; parts: unknown }>(
      'SELECT "id", "seq", "formatVersion", "sealed", "parts" FROM "chat_message" WHERE "chatId" = $1 AND "id" = ANY($2::uuid[])',
      [chat.id, [...new Set(ids)]],
    );
    const sealed = r.rows.filter((x) => x.sealed !== null);
    const opened = await unsealMany(chat.ownerId, sealed.map((x) => x.sealed as Buffer));
    const plain = new Map(sealed.map((x, i) => [x.id, opened[i]]));
    return new Map(
      r.rows.map((x) => {
        const parts = decodeContent(x.formatVersion, x.sealed !== null ? plain.get(x.id) : x.parts);
        return [x.id, { id: x.id, seq: Number(x.seq), text: parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('') }];
      }),
    );
  }

  async function toTasks(chat: OwnChat, items: readonly { number: number; version: number; doc: TaskDoc }[]): Promise<ChatTask[]> {
    const said = await texts(chat, items.flatMap((i) => i.doc.given.messages));
    return items
      .map(({ number, version, doc }) => ({
        number,
        status: doc.status,
        version,
        doc,
        messages: doc.given.messages.flatMap((id) => said.get(id) ?? []).sort((a, b) => a.seq - b.seq),
      }))
      .sort((a, b) => a.number - b.number);
  }

  return {
    async current(actor, chatId) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const r = await pool.query<TaskRow>(
        `SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND ("status" <> 'done'
           OR "number" = (SELECT max("number") FROM "chat_task" WHERE "chatId" = $1 AND "status" = 'done'))`,
        [chat.id],
      );
      const docs = await docsOf(chat, r.rows);
      return { ok: true, value: await toTasks(chat, [...docs].map(([number, { row, doc }]) => ({ number, version: row.version, doc }))) };
    },

    async finished(actor, chatId, before) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const r = await pool.query<TaskRow>(
        `SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "status" = 'done' AND ($2::int IS NULL OR "number" < $2::int) ORDER BY "number" DESC LIMIT $3`,
        [chat.id, before ?? null, FINISHED_PAGE + 1],
      );
      const docs = await docsOf(chat, r.rows.slice(0, FINISHED_PAGE));
      return { ok: true, value: { tasks: [...docs].map(([number, { doc }]) => ({ number, deliverable: doc.deliverable ?? '' })), more: r.rows.length > FINISHED_PAGE } };
    },

    async one(actor, chatId, number, answerId) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const r = await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "number" = $2::int`, [chat.id, number]);
      const docs = await docsOf(chat, r.rows);
      const [task] = await toTasks(chat, [...docs].map(([n, { row, doc }]) => ({ number: n, version: row.version, doc: answerId === undefined ? doc : duringAnswer(doc, answerId) })));
      return { ok: true, value: task ?? null };
    },

    async markRead(actor, chatId, answerId, seen, reading) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat) return [];
      const r = await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "status" <> 'done'`, [chat.id]);
      const docs = await docsOf(chat, r.rows.filter((row) => seen.get(row.number) === row.version));
      const touched = new Map<number, TaskDoc>();
      for (const [number, { doc }] of docs) {
        const materials = withRead(doc.given.materials, reading);
        if (materials.some((m, i) => m !== doc.given.materials[i])) touched.set(number, { ...doc, given: { ...doc.given, materials } });
      }
      if (touched.size === 0) return [];
      const writes = await sealed(chat, touched, docs);
      return (await save(chat, writes)) === false ? toTasks(chat, writes.map((w) => seenIn(written(w), answerId))) : [];
    },

    async accept(actor, chatId, answerId) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat) return [];
      // Версию берём свежую: пока ответ проверялся, задачу мог поправить человек. Занято — ещё раз.
      for (let turn = 0; turn < ACCEPT_TRIES; turn += 1) {
        const r = await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "status" <> 'done'`, [chat.id]);
        const docs = await docsOf(chat, r.rows);
        const touched = new Map<number, TaskDoc>();
        for (const [number, { doc }] of docs) {
          const next = acceptClosed(doc, answerId);
          if (next !== null) touched.set(number, next);
        }
        if (touched.size === 0) return [];
        const writes = await sealed(chat, touched, docs);
        const conflict = await save(chat, writes);
        if (conflict === null) return [];
        if (!conflict) return toTasks(chat, writes.map(written));
      }
      throw new Error('задача занята другой записью');
    },

    async change(actor, chatId, input) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat || !isUuid(input.messageId) || !isUuid(input.answerId)) return { ok: false, error: 'not-found' };
      const answer = await pool.query<{ seq: string }>('SELECT "seq" FROM "chat_message" WHERE "id" = $1 AND "chatId" = $2', [input.answerId, chat.id]);
      const answerSeq = answer.rows[0]?.seq;
      if (answerSeq === undefined) return { ok: false, error: 'not-found' };
      const message = (await texts(chat, [input.messageId])).get(input.messageId);
      if (!message) return { ok: false, error: 'not-found' };
      const named = await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "number" = ANY($2::int[])`, [chat.id, namedTasks(input.changes)]);
      const docs = await docsOf(chat, named.rows);
      const stale = [...docs].filter(([number, { row }]) => input.seen.get(number) !== row.version);
      if (stale.length > 0) return { ok: false, error: 'changed', value: await toTasks(chat, stale.map(([number, { row, doc }]) => seenIn({ number, version: row.version, doc }, input.answerId))) };
      const files = await pool.query<{ id: string }>(
        `SELECT f."id" FROM "file" f JOIN "thing" t ON t."id" = f."id" WHERE f."chatId" = $1 AND f."state" = 'ready' AND t."deletedAt" IS NULL AND t."authorId" = $2`,
        [chat.id, chat.ownerId],
      );
      const last = await pool.query<{ n: number }>('SELECT coalesce(max("number"), 0)::int AS n FROM "chat_task" WHERE "chatId" = $1', [chat.id]);
      const next = (last.rows[0]?.n ?? 0) + 1;
      let touched: Map<number, TaskDoc>;
      try {
        touched = applyTaskChanges(new Map([...docs].map(([n, d]) => [n, d.doc])), next, input.changes, {
          answerId: input.answerId,
          message: { id: message.id, text: message.text },
          fileIds: new Set(files.rows.map((f) => f.id)),
          answerSeq: Number(answerSeq),
          reading: input.reading,
        });
      } catch (err) {
        if (err instanceof TaskRefused) return { ok: false, error: 'refused', at: err.at, code: err.code, detail: err.detail };
        throw err;
      }
      // Шифр личного — до транзакции: при запертом хранилище ничего не пишется.
      const held = new Map([...touched].map(([n, doc]) => [n, untilAccepted(doc, input.answerId)]));
      const writes = await sealed(chat, held, docs);
      const conflict = await save(chat, writes);
      if (conflict === null) return { ok: false, error: 'not-found' };
      if (conflict) {
        const again = await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "number" = ANY($2::int[])`, [chat.id, [...touched.keys()]]);
        const now = await docsOf(chat, again.rows);
        return { ok: false, error: 'changed', value: await toTasks(chat, [...now].map(([number, { row, doc }]) => seenIn({ number, version: row.version, doc }, input.answerId))) };
      }
      return { ok: true, value: await toTasks(chat, writes.map((w) => seenIn(written(w), input.answerId))) };
    },
  };

  /** Строки к записи; у личного чата — шифротекст. */
  async function sealed(chat: OwnChat, touched: ReadonlyMap<number, TaskDoc>, docs: ReadonlyMap<number, { row: TaskRow }>): Promise<TaskWrite[]> {
    const writes: TaskWrite[] = [];
    for (const [number, doc] of touched) {
      const json = JSON.stringify(doc);
      const bytes = chat.personal ? Buffer.from(await vault().encryptPersonal(chat.ownerId, new Uint8Array(Buffer.from(json, 'utf8')))) : null;
      writes.push({ number, doc, row: docs.get(number)?.row, sealed: bytes, content: bytes === null ? json : null });
    }
    return writes;
  }

  /** Записать все задачи разом. true — кто-то успел раньше, ничего не записано; null — чата уже нет. */
  async function save(chat: OwnChat, writes: readonly TaskWrite[]): Promise<boolean | null> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Замок чата: две записи одного чата идут по очереди, номер новой задачи не повторится.
      const locked = await ownChat(client, chat.ownerId, chat.id, true);
      let conflict = false;
      if (locked) {
        for (const w of writes) {
          const r =
            w.row === undefined
              ? await client.query(
                  `INSERT INTO "chat_task" ("chatId", "number", "status", "formatVersion", "sealed", "content") VALUES ($1, $2, $3, $4, $5, $6)
                   ON CONFLICT ("chatId", "number") DO NOTHING`,
                  [chat.id, w.number, w.doc.status, TASK_FORMAT_VERSION, w.sealed, w.content],
                )
              : await client.query(
                  `UPDATE "chat_task" SET "status" = $3, "formatVersion" = $4, "sealed" = $5, "content" = $6, "version" = "version" + 1, "updatedAt" = now()
                    WHERE "id" = $1 AND "version" = $2`,
                  [w.row.id, w.row.version, w.doc.status, TASK_FORMAT_VERSION, w.sealed, w.content],
                );
          if (r.rowCount !== 1) {
            conflict = true;
            break;
          }
        }
      }
      await client.query(locked && !conflict ? 'COMMIT' : 'ROLLBACK');
      return locked ? conflict : null;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
