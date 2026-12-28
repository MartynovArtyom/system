// Узел задачи в чате (карточка 6.43; Т07.22–Т07.29; договор #315 7980874309, решения 7980895738 и 7980951000). Хранится
// отдельно от переписки, одна строка на задачу. Содержимое у личного чата — шифротекст ключом владельца. Слова человека не
// копируются: в узле ссылка на сообщение, текст подставляет Система. Правила порядка и переходов — task-rules.ts.
import type pg from 'pg';
import { closedToReader } from './answer-sources.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { decodeContent, openTranscripts } from './chats.js';
import { isPersonalForm, KeyGoneError, KeysUnavailableError, openSealedNames, type PersonalKeys } from './personal-key.js';
import { historyFrom, isMasterSql, opens, sealedName, sharedPersonal } from './things.js';
import { joinSplit, readSplit, SPLIT_FORMAT_VERSION } from './task-split.js';
import { acceptClosed, applyTaskChanges, duringAnswer, namedTasks, TaskRefused, untilAccepted, withRead, bindSkill, type TaskRead, type TaskDoc, type TaskRefusal, type TaskStatus, type TaskWriting, type NodeSkill } from './task-rules.js';

import { editedPlaces, EditMalformed, editReason, editToChanges, viewTask, withoutClosed, type EditReason, type MaterialFiles, type TaskReader, type TaskView } from './task-view.js';

export const TASK_FORMAT_VERSION = 1;

/** Готовых задач за один список: предел исполнения, дальше — с номера before. */
export const FINISHED_PAGE = 50;

/** Готовые задачи, новые первыми; more — есть и старше. */
export interface FinishedTasks {
  readonly tasks: readonly { readonly number: number; readonly deliverable: string; readonly written: readonly TaskWriting[] }[];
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

/** План чата для экрана (6.45). closed — закрыт от этого читателя целиком (Т07.31). */
export interface TasksView {
  readonly tasks: readonly TaskView[];
  readonly finished: readonly { readonly number: number; readonly deliverable: string | null; readonly closed: boolean }[];
  readonly more: boolean;
  readonly canEdit: boolean;
  readonly closed: boolean;
}

export type TaskEditResult =
  | { readonly ok: true; readonly value: TaskView; readonly task: ChatTask }
  | { readonly ok: false; readonly error: 'not-found' }
  | { readonly ok: false; readonly error: 'changed'; readonly value: TaskView }
  | { readonly ok: false; readonly error: 'refused'; readonly at: number; readonly reason: EditReason; readonly field: string; readonly item?: readonly number[] };

export interface TaskChange {
  /** Ответ агента, в котором идёт вызов, и сообщение человека, на которое он отвечает. */
  readonly answerId: string;
  readonly messageId: string;
  /** Сообщения, которые ушли вместе с ним и на которые тот же ответ (6.63), по порядку. */
  readonly earlier?: readonly string[];
  /** Номер задачи → версия, которую видел вызывающий. */
  readonly seen: ReadonlyMap<number, number>;
  /** Что из файлов прочитано (6.44): без этого «готово» не засчитать. */
  readonly reading: TaskRead;
  /** Спрашивает Мастер (Т07.61): недочитанный материал «готово» не держит, о нём скажет предупреждение. */
  readonly warnOnly?: boolean;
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
  /**
   * Привязать взятый агентом скилл к задаче (6.53). seen — как у markRead. null — не записано: задача изменилась в другом
   * месте; пусто — менять нечего.
   */
  bindSkill(actor: { readonly id: string }, chatId: string, answerId: string, seen: ReadonlyMap<number, number>, number: number, skill: NodeSkill): Promise<readonly ChatTask[] | null>;
  /** Ответ прошёл проверку: закрытое в нём становится «готово» (Т07.26). Возвращает изменившиеся. */
  accept(actor: { readonly id: string }, chatId: string, answerId: string): Promise<readonly ChatTask[]>;
  /** План для экрана: читает тот, кому открыта переписка (Т07.31). before — только готовые старше этого номера. */
  view(actor: { readonly id: string }, chatId: string, before?: number): Promise<{ readonly ok: true; readonly value: TasksView } | { readonly ok: false; readonly error: 'not-found' }>;
  /** Одна задача для экрана; закрытой и несуществующей — null. */
  viewOne(actor: { readonly id: string }, chatId: string, number: number): Promise<{ readonly ok: true; readonly value: TaskView | null; readonly canEdit: boolean } | { readonly ok: false; readonly error: 'not-found' }>;
  /**
   * Правка человека (Т07.27, Т07.31): правит тот, кто пишет в чат. version — какую задачу он видел. Без отличий ничего не
   * пишется. Запись журнала — в той же транзакции: журнал недоступен — правки нет.
   */
  edit(actor: JournalActor, chatId: string, number: number, version: number, changes: unknown): Promise<TaskEditResult>;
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

export function createTasks(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Tasks {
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

  /** Расшифровать; orGone — чужому: где ключ автора стёрт, там undefined (6.138). Заперто или испорчено — ошибка и тогда. */
  async function unsealed(ownerId: string, items: readonly Buffer[], orGone: boolean): Promise<unknown[]> {
    if (!orGone) return unsealMany(ownerId, items);
    const out = new Array<unknown>(items.length).fill(undefined);
    // Ключи врозь: без ключа автора открытое всё равно читается.
    for (const own of [true, false]) {
      const at = [...items.keys()].filter((i) => isPersonalForm(items[i] as Buffer) === own);
      try {
        (await unsealMany(ownerId, at.map((i) => items[i] as Buffer))).forEach((v, k) => (out[at[k] as number] = v));
      } catch (err) {
        if (!own || !(err instanceof KeyGoneError)) throw err;
      }
    }
    return out;
  }

  /**
   * Содержимое строк. Закрытые коллегам места могут лежать отдельно под ключом автора (6.138). orGone — для коллеги: ключ автора стёрт —
   * эти места остаются закрытыми, а задачи, закрытой им целиком, нет. Автору — ошибка: план без этих мест записать нельзя.
   */
  async function docsOf(chat: OwnChat, rows: readonly TaskRow[], orGone = false): Promise<Map<number, { row: TaskRow; doc: TaskDoc }>> {
    const sealed = rows.filter((r) => r.sealed !== null);
    const opened = await unsealed(chat.ownerId, sealed.map((r) => r.sealed as Buffer), orGone);
    const plain = new Map<string, unknown>(rows.map((r) => [r.id, r.sealed === null ? r.content : opened[sealed.indexOf(r)]]));
    const splits = sealed.filter((r) => r.formatVersion === SPLIT_FORMAT_VERSION && plain.get(r.id) !== undefined).map((row) => ({ row, split: readSplit(row.sealed as Buffer, plain.get(row.id)) }));
    const parts = await unsealed(chat.ownerId, splits.map(({ split }) => split.own), orGone);
    const joined = new Map(splits.map(({ row, split }, i) => [row.id, joinSplit(split, { chatId: chat.id, number: row.number }, parts[i])]));
    const docs = rows.flatMap((row) => {
      if (plain.get(row.id) === undefined) return [];
      if (row.formatVersion !== TASK_FORMAT_VERSION && !joined.has(row.id)) throw new Error(`задача: неизвестная версия формата ${row.formatVersion}`);
      return [{ row, doc: joined.get(row.id) ?? (plain.get(row.id) as TaskDoc) }];
    });
    const now = await replacedIn(chat, docs.flatMap(({ doc }) => doc.given.messages), orGone);
    return new Map(docs.map(({ row, doc }) => [row.number, { row, doc: now.size === 0 ? doc : withReplaced(doc, now) }]));
  }

  /** Сообщения из «дано», которые человек отправил заново (6.48): прежнее → новое и тот же ли в нём текст. */
  async function replacedIn(chat: OwnChat, ids: readonly string[], orGone: boolean): Promise<Map<string, { readonly id: string; readonly same: boolean }>> {
    if (ids.length === 0) return new Map();
    const r = await pool.query<{ id: string; replacedBy: string }>(
      'SELECT "id", "replacedBy" FROM "chat_message" WHERE "chatId" = $1 AND "id" = ANY($2::uuid[]) AND "replacedBy" IS NOT NULL',
      [chat.id, [...new Set(ids)]],
    );
    const said = await texts(chat, r.rows.flatMap((x) => [x.id, x.replacedBy]), orGone);
    return new Map(r.rows.map((x) => [x.id, { id: x.replacedBy, same: said.get(x.id)?.text === said.get(x.replacedBy)?.text }]));
  }

  /** Узел, где вместо заменённых сообщений стоят новые. Место пересланного в изменённом тексте уже не то: его агент отметит заново. */
  const withReplaced = (doc: TaskDoc, now: Awaited<ReturnType<typeof replacedIn>>): TaskDoc => ({
    ...doc,
    given: {
      ...doc.given,
      messages: [...new Set(doc.given.messages.map((id) => now.get(id)?.id ?? id))],
      forwarded: doc.given.forwarded.flatMap((f) => {
        const next = now.get(f.messageId);
        return next === undefined ? [f] : next.same ? [{ ...f, messageId: next.id }] : [];
      }),
    },
  });

  /** Тексты сообщений этого чата: слова человека, как он их написал. orGone — чужому: сообщения, закрытого стёртым ключом автора, нет. */
  async function texts(chat: OwnChat, ids: readonly string[], orGone = false): Promise<Map<string, { id: string; seq: number; text: string }>> {
    if (ids.length === 0) return new Map();
    const r = await pool.query<{ id: string; seq: string; formatVersion: number; sealed: Buffer | null; parts: unknown }>(
      'SELECT "id", "seq", "formatVersion", "sealed", "parts" FROM "chat_message" WHERE "chatId" = $1 AND "id" = ANY($2::uuid[])',
      [chat.id, [...new Set(ids)]],
    );
    const sealed = r.rows.filter((x) => x.sealed !== null);
    const opened = await unsealed(chat.ownerId, sealed.map((x) => x.sealed as Buffer), orGone);
    const plain = new Map(sealed.map((x, i) => [x.id, opened[i]]));
    return new Map(
      r.rows.filter((x) => x.sealed === null || plain.get(x.id) !== undefined).map((x) => {
        const parts = decodeContent(x.formatVersion, x.sealed !== null ? plain.get(x.id) : x.parts);
        return [x.id, { id: x.id, seq: Number(x.seq), text: parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('') }];
      }),
    );
  }

  async function withWords(chat: OwnChat, items: readonly { number: number; version: number; doc: TaskDoc }[], orGone = false): Promise<ChatTask[]> {
    const said = await texts(chat, items.flatMap((i) => i.doc.given.messages), orGone);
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

  /** Задачи для модели: без того, что закрыто спросившему (5.25). */
  async function toTasks(chat: OwnChat, items: readonly { number: number; version: number; doc: TaskDoc }[]): Promise<ChatTask[]> {
    if (items.length === 0) return [];
    const shut = await shutFor(chat.ownerId, chat.id);
    return withWords(chat, items.map((i) => ({ ...i, doc: withoutClosed(i.doc, shut) })));
  }

  /** Номера ответов чата, закрытых этому человеку; спросившему — те, доступ к опоре которых у него забрали. */
  async function shutFor(personId: string, chatId: string): Promise<ReadonlySet<number>> {
    return new Set([...((await closedToReader(pool, personId, [chatId])).get(chatId)?.values() ?? [])].map((a) => a.seq));
  }

  /** Чат, переписка которого человеку открыта, и что в плане от него закрыто. null в reader — закрыт весь план. */
  async function readerOf(actorId: string, chatId: string): Promise<{ chat: OwnChat; reader: TaskReader | null } | null> {
    if (!(await openTranscripts(pool, actorId, [chatId])).has(chatId)) return null;
    const r = await pool.query<OwnChat & { readsFrom: string }>(
      `SELECT c."id", c."ownerId", c."personal", ${historyFrom('c', '$2::uuid')} AS "readsFrom" FROM "chat" c JOIN "thing" t ON t."id" = c."id" WHERE c."id" = $1 AND t."deletedAt" IS NULL AND NOT t."system"`,
      [chatId, actorId],
    );
    const chat = r.rows[0];
    if (!chat) return null;
    try {
      // Место узла закрыто вместе с ответом, в котором записано (Т07.31, Т05.39, Т05.43).
      return { chat, reader: { owner: chat.ownerId === actorId, readsFrom: Number(chat.readsFrom), shut: await shutFor(actorId, chat.id) } };
    } catch (err) {
      // Историю чата не проверить — закрыто всё: личное открыться не должно (Т07.31).
      console.error(`задача: опору чата не проверить, план закрыт (${err instanceof Error ? err.name : 'ошибка'})`);
      return { chat, reader: null };
    }
  }

  /** Имена материалов. Имя личного файла открывается только владельцу: чужому такой материал закрыт целиком. Открытый через «поделиться» (5.26) виден в плане тому, кто открывает сам файл. */
  async function filesOf(viewerId: string, chat: OwnChat, reader: TaskReader, tasks: readonly ChatTask[]): Promise<MaterialFiles> {
    const ids = [...new Set(tasks.flatMap((t) => t.doc.given.materials.map((m) => m.fileId)))];
    if (ids.length === 0) return new Map();
    const r = await pool.query<{ id: string; title: string; personal: boolean; nameSealed: Buffer | null }>(
      `SELECT f."id", t."title", (t."personalOrigin" OR (${sharedPersonal('t', 'f')} AND NOT ${opens('t', '$4::uuid', isMasterSql('$4::uuid'))})) AS "personal", ${sealedName('t', 'f')} AS "nameSealed"
         FROM "file" f JOIN "thing" t ON t."id" = f."id"
        WHERE f."id" = ANY($1::uuid[]) AND f."chatId" = $2 AND t."deletedAt" IS NULL AND ($3 OR f."state" = 'ready')`,
      // Не проверенный и пойманный файл другому не виден и в плане (5.8, Т17.24): у него это закрытый материал.
      [ids, chat.id, reader.owner, viewerId],
    );
    const names = reader.owner ? await openSealedNames(keys, chat.ownerId, r.rows.flatMap((x) => (x.nameSealed !== null ? [{ id: x.id, sealed: x.nameSealed }] : []))) : new Map<string, string>();
    return new Map(r.rows.map((x) => [x.id, { name: names.get(x.id) ?? (x.nameSealed === null ? x.title : ''), personal: x.personal }]));
  }

  /** Видна ли задача: открыта после границы истории. Слов, с которых она началась, нет — не сказать, закрыто. */
  const visible = (reader: TaskReader, t: ChatTask): boolean => reader.owner || (t.messages.length === t.doc.given.messages.length && t.messages.every((m) => m.seq >= reader.readsFrom));

  /** Номер последнего сообщения чата; role — только таких. Сообщений нет — 0. */
  async function lastSeq(chat: OwnChat, role?: 'person'): Promise<number> {
    const r = await pool.query<{ n: string }>('SELECT coalesce(max("seq"), 0) AS n FROM "chat_message" WHERE "chatId" = $1 AND ($2::text IS NULL OR "role" = $2)', [chat.id, role ?? null]);
    return Number(r.rows[0]?.n ?? 0);
  }

  /**
   * Задачи, по которым агент ждёт человека (Т07.48): план или поле изменились — руками человека или агентом, который ждёт «ок», — и
   * нового сообщения человека после этого не было. Чужому не говорится: ждут не его.
   */
  async function waitingFor(chat: OwnChat, reader: TaskReader, tasks: readonly ChatTask[]): Promise<Set<number>> {
    const maybe = reader.owner ? tasks.filter((t) => t.status !== 'done' && (t.doc.editedAfter !== undefined || t.status === 'awaiting-ok')) : [];
    if (maybe.length === 0) return new Set();
    const said = await lastSeq(chat, 'person');
    const ids = maybe.flatMap((t) => (t.status === 'awaiting-ok' && t.doc.awaitingIn !== null ? [t.doc.awaitingIn] : []));
    const answers = await pool.query<{ id: string; seq: string }>('SELECT "id", "seq" FROM "chat_message" WHERE "chatId" = $1 AND "id" = ANY($2::uuid[])', [chat.id, ids]);
    const seqOf = new Map(answers.rows.map((a) => [a.id, Number(a.seq)]));
    return new Set(maybe.filter((t) => said <= Math.max(t.doc.editedAfter ?? 0, t.status === 'awaiting-ok' ? (seqOf.get(t.doc.awaitingIn ?? '') ?? 0) : 0)).map((t) => t.number));
  }

  async function rowsToTasks(chat: OwnChat, reader: TaskReader, rows: readonly TaskRow[]): Promise<ChatTask[]> {
    const docs = await docsOf(chat, rows, !reader.owner);
    return withWords(chat, [...docs].map(([number, { row, doc }]) => ({ number, version: row.version, doc })), !reader.owner);
  }

  return {
    async view(actor, chatId, before) {
      const found = await readerOf(actor.id, chatId);
      if (!found) return { ok: false, error: 'not-found' };
      const { chat, reader } = found;
      if (reader === null) return { ok: true, value: { tasks: [], finished: [], more: false, canEdit: false, closed: true } };
      const open = before !== undefined ? [] : (await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "status" <> 'done'`, [chat.id])).rows;
      // Задачи в один шаг экран не показывает (Т07.47): страница полна и more верно без них. Модель такие задачи находит (finished).
      const done = await pool.query<TaskRow>(
        `SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "status" = 'done' AND "planned" IS DISTINCT FROM false AND ($2::int IS NULL OR "number" < $2::int) ORDER BY "number" DESC LIMIT $3`,
        [chat.id, before ?? null, FINISHED_PAGE + 1],
      );
      const all = (await rowsToTasks(chat, reader, [...open, ...done.rows.slice(0, FINISHED_PAGE)])).filter((t) => visible(reader, t));
      const files = await filesOf(actor.id, chat, reader, all);
      const waiting = await waitingFor(chat, reader, all);
      const shown = all.map((t) => viewTask(t, reader, files, waiting.has(t.number)));
      return {
        ok: true,
        value: {
          tasks: shown.filter((t) => t.status !== 'done'),
          finished: shown.filter((t) => t.status === 'done').reverse().map((t) => ({ number: t.number, deliverable: t.deliverable, closed: t.closed.includes('deliverable') })),
          more: done.rows.length > FINISHED_PAGE,
          canEdit: reader.owner,
          closed: false,
        },
      };
    },

    async viewOne(actor, chatId, number) {
      const found = await readerOf(actor.id, chatId);
      if (!found) return { ok: false, error: 'not-found' };
      const { chat, reader } = found;
      if (reader === null) return { ok: true, value: null, canEdit: false };
      const r = await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "number" = $2::int`, [chat.id, number]);
      const [task] = (await rowsToTasks(chat, reader, r.rows)).filter((t) => visible(reader, t));
      return { ok: true, value: task ? viewTask(task, reader, await filesOf(actor.id, chat, reader, [task]), (await waitingFor(chat, reader, [task])).has(number)) : null, canEdit: reader.owner };
    },

    async edit(actor, chatId, number, version, raw) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const load = async (): Promise<TaskRow | undefined> => (await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "number" = $2::int`, [chat.id, number])).rows[0];
      const own: TaskReader = { owner: true, readsFrom: 1, shut: await shutFor(actor.id, chat.id) };
      const show = async (t: ChatTask): Promise<TaskView> => viewTask(t, own, await filesOf(actor.id, chat, own, [t]), (await waitingFor(chat, own, [t])).has(number));
      const changed = async (row: TaskRow): Promise<TaskEditResult> => ({ ok: false, error: 'changed', value: await show((await rowsToTasks(chat, own, [row]))[0] as ChatTask) });
      const row = await load();
      if (!row) return { ok: false, error: 'not-found' };
      if (row.version !== version) return changed(row);
      const docs = await docsOf(chat, [row]);
      const was = (docs.get(number) as { doc: TaskDoc }).doc;
      let changes: Record<string, unknown>[];
      let doc: TaskDoc;
      try {
        changes = editToChanges(number, raw);
        const touched = applyTaskChanges(new Map([[number, was]]), number + 1, changes, {
          answerId: '',
          message: { id: '', text: '' },
          fileIds: new Set(),
          answerSeq: 0,
          reading: { read: new Map(), unreadable: new Set() },
          byPerson: true,
        });
        // Закрытое в идущем ответе и не задетое правкой ждёт его приёма дальше.
        doc = untilAccepted(touched.get(number) as TaskDoc, '');
      } catch (err) {
        if (err instanceof EditMalformed) return { ok: false, error: 'refused', at: err.at, reason: 'malformed', field: err.field };
        if (err instanceof TaskRefused) return { ok: false, error: 'refused', at: err.at, reason: editReason(err.code), field: err.detail === 'done_when' ? 'doneWhen' : err.detail, ...(err.item === undefined ? {} : { item: err.item }) };
        throw err;
      }
      const done = async (w: { number: number; version: number; doc: TaskDoc }): Promise<TaskEditResult> => {
        const [task] = await toTasks(chat, [w]);
        return { ok: true, value: await show(task as ChatTask), task: task as ChatTask };
      };
      if (JSON.stringify(doc) === JSON.stringify(was)) return done({ number, version, doc: was });
      doc.editedAfter = await lastSeq(chat);
      const writes = await sealed(chat, new Map([[number, doc]]), docs);
      const conflict = await save(chat, writes, async () => {
        // Ни слова из узла: только номер задачи и какие места изменены.
        await journal.record({
          action: 'chat.task-edited',
          person: { id: actor.id, label: actor.email },
          object: { type: 'thing', id: chat.id },
          place: { chatId: chat.id },
          change: { task: { after: number }, places: { after: editedPlaces(changes) } },
        });
      });
      const now = conflict === false ? undefined : await load();
      if (conflict === false) return done(written(writes[0] as TaskWrite));
      return conflict === null || !now ? { ok: false, error: 'not-found' } : changed(now);
    },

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
      const shut = docs.size === 0 ? new Set<number>() : await shutFor(chat.ownerId, chat.id);
      const line = (doc: TaskDoc): { deliverable: string; written: readonly TaskWriting[] } => {
        const { deliverable, writtenIn, byPerson } = withoutClosed(doc, shut);
        const seq = writtenIn.deliverable;
        return { deliverable: deliverable ?? '', written: deliverable === null || (seq === undefined && (byPerson ?? []).includes('deliverable')) ? [] : [{ seq: seq ?? null, text: deliverable }] };
      };
      return { ok: true, value: { tasks: [...docs].map(([number, { doc }]) => ({ number, ...line(doc) })), more: r.rows.length > FINISHED_PAGE } };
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

    async bindSkill(actor, chatId, answerId, seen, number, skill) {
      const chat = await ownChat(pool, actor.id, chatId);
      if (!chat) return [];
      const r = await pool.query<TaskRow>(`SELECT ${COLUMNS} FROM "chat_task" WHERE "chatId" = $1 AND "number" = $2::int AND "status" <> 'done'`, [chat.id, number]);
      const [row] = r.rows;
      if (row === undefined) return [];
      if (seen.get(number) !== row.version) return null;
      const docs = await docsOf(chat, [row]);
      // Глазами ответа: пункт, закрытый в нём, уже не текущий.
      const next = bindSkill(duringAnswer((docs.get(number) as { doc: TaskDoc }).doc, answerId), skill);
      if (next === null) return [];
      const writes = await sealed(chat, new Map([[number, untilAccepted(next, answerId)]]), docs);
      return (await save(chat, writes)) === false ? toTasks(chat, writes.map((w) => seenIn(written(w), answerId))) : null;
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
      const said = await texts(chat, [...(input.earlier ?? []).filter(isUuid), input.messageId]);
      const message = said.get(input.messageId);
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
          earlier: (input.earlier ?? []).flatMap((id) => said.get(id) ?? []),
          fileIds: new Set(files.rows.map((f) => f.id)),
          answerSeq: Number(answerSeq),
          reading: input.reading,
          ...(input.warnOnly === true ? { warnOnly: true } : {}),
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
  async function save(chat: OwnChat, writes: readonly TaskWrite[], before?: () => Promise<void>): Promise<boolean | null> {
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
                  `INSERT INTO "chat_task" ("chatId", "number", "status", "formatVersion", "sealed", "content", "planned") VALUES ($1, $2, $3, $4, $5, $6, $7)
                   ON CONFLICT ("chatId", "number") DO NOTHING`,
                  [chat.id, w.number, w.doc.status, TASK_FORMAT_VERSION, w.sealed, w.content, w.doc.items.length > 0],
                )
              : await client.query(
                  `UPDATE "chat_task" SET "status" = $3, "formatVersion" = $4, "sealed" = $5, "content" = $6, "planned" = $7, "version" = "version" + 1, "updatedAt" = now()
                    WHERE "id" = $1 AND "version" = $2`,
                  [w.row.id, w.row.version, w.doc.status, TASK_FORMAT_VERSION, w.sealed, w.content, w.doc.items.length > 0],
                );
          if (r.rowCount !== 1) {
            conflict = true;
            break;
          }
        }
      }
      if (locked && !conflict) await before?.();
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
