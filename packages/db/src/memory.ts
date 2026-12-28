// Память чата (карточка 3.13; Т05.06, Т05.26, Т07.01–Т07.04, Т07.06, Т07.11; договор #222 7926545440, правки 7926566815).
// Пересказ старой части чата (chat_summary), кандидаты в индекс памяти и полная запись для инструмента get_record.
// Права — по правилу вещей (things.ts, opens) на каждом обращении; невидимое, чужое и несуществующее неотличимы.
// Пересказ личного чата — шифротекст ключом владельца; при запертом хранилище он молча не попадает ни в индекс,
// ни в ответ инструмента (правка 3), ответ в чате идёт.
import type pg from 'pg';
import { personalChatsMemory } from './agent-memory.js';
import { closedToReader, closingLines, forbiddenIn, endCheck, noteRequest, type AnswerRequest, type AnswerSource, type Forbidden, noteSources, type ShutAnswer, type SourceVia } from './answer-sources.js';
import { PENDING_TEXT, textInfos, textReader, type FileTextInfo } from './file-text.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { KeysUnavailableError, openSealedNames, vaultShut, type PersonalKeys } from './personal-key.js';
import type { ModelProvider, Responder } from './chats.js';
import { withPersonalSubtypes } from './types.js';
import { historyFrom, opens, sealedName } from './things.js';

export const MEMORY_FORMAT_VERSION = 1;

/** Пределы памяти (выбор разработчика, названы в договоре). */
export const MEMORY_LIMITS = {
  /** Знаков в пересказе. */
  summaryMax: 8_000,
  /** Знаков в ответе инструмента get_record. */
  recordMax: 20_000,
  /** Вещей-кандидатов в индекс за один запрос (новые первыми). */
  thingCandidates: 500,
  /** Своих чатов-кандидатов за один запрос, с пересказом и без (по последнему сообщению). */
  chatCandidates: 100,
  /** Личных чатов в индексе, когда человек выбрал «только факт» (5.37): последние по дате. */
  factChats: 10,
  /** Шифротекст первого сообщения личного чата без пересказа, байт: больше — в индекс идёт только название. */
  firstSealedMax: 32 * 1024,
  /** Сообщений за одно чтение, когда запись — последние сообщения чата без пересказа (3.25). */
  recordPage: 20,
  /** Знаков в строке-описании кандидата. */
  lineMax: 120,
} as const;

/** Ссылка на запись памяти: вещь 2.1 или пересказ чата. */
export type MemoryRef = `thing:${string}` | `chat:${string}`;

export function parseMemoryRef(v: unknown): { kind: 'thing' | 'chat'; id: string } | null {
  if (typeof v !== 'string') return null;
  const m = /^(thing|chat):([0-9a-f-]{36})$/i.exec(v.trim());
  if (!m || !isUuid(m[2] as string)) return null;
  return { kind: (m[1] as string).toLowerCase() as 'thing' | 'chat', id: (m[2] as string).toLowerCase() };
}

export interface ChatSummary {
  readonly chatId: string;
  readonly uptoSeq: number;
  readonly text: string;
  /** Номера сообщений до uptoSeq, которых в пересказе нет (5.25). */
  readonly omitted: readonly number[];
  readonly responder: Responder;
  readonly updatedAt: string;
}

export interface IndexCandidate {
  readonly ref: MemoryRef;
  readonly title: string;
  /** Одна строка описания (до MEMORY_LIMITS.lineMax знаков). */
  readonly line: string;
  /** Весь пересказ чата (3.25): слова ищутся по нему, в индекс идёт только строка, где они нашлись. */
  readonly text?: string;
  /**
   * О личном чате известно только то, что он был, и дата (5.37, Т05.44): по словам вопроса такая строка не отбирается, а опорой
   * ответа не считается.
   */
  readonly fact?: true;
  /** Когда запись появилась, у чата — последнее сообщение (для равенства в правиле отбора: новее первой). */
  readonly at: string;
}

export interface MemoryRecord {
  readonly ref: MemoryRef;
  readonly title: string;
  readonly text: string;
}

export type MemoryError = 'not-found' | 'forbidden' | 'bad-summary' | 'replaced';
export type MemoryResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: MemoryError };

/** Кто читает запись через инструмент: человек чата и агент, от чьего имени идёт вызов (для журнала). */
export interface MemoryReader {
  readonly actor: JournalActor;
  readonly agentId: string;
  /** Чат, из которого идёт вызов: личное отдаётся только в личный чат его владельца (Т05.26). Нет — как неличный. Он же — место записи журнала (3.16, Т13.05). */
  readonly chatId?: string;
  /** Сообщение агента, в ответе которого вызван инструмент: место записи журнала (3.16, Т13.05). */
  readonly messageId?: string;
}

export interface Memory {
  /** Пересказ чата, если человек открывает чат; пересказа нет — null. Запертое хранилище личного — как у чатов (3.1). */
  getSummary(actor: JournalActor, chatId: string): Promise<MemoryResult<ChatSummary | null>>;
  /** Записать пересказ, заменив прежний (Т07.09). Только владелец чата; uptoSeq не назад. omitted — номера сообщений до uptoSeq, не вошедших ни в этот пересказ, ни в прежний, по которому он сделан. */
  putSummary(actor: JournalActor, chatId: string, input: { uptoSeq: number; text: string; responder: Responder; omitted?: readonly number[] }): Promise<MemoryResult<ChatSummary>>;
  /**
   * Кандидаты в индекс памяти: вещи, которые человек открывает, и его другие чаты — с пересказом или без него
   * (название и начало первого сообщения человека, 3.25). Человек выбрал «только факт» — о личных чатах одна дата, последние
   * MEMORY_LIMITS.factChats (5.37). exceptChatId — текущий чат: сам он не кандидат; если это не личный чат человека (или он не задан) — без личного (Т05.26).
   */
  indexCandidates(actor: JournalActor, options?: { exceptChatId?: string }): Promise<IndexCandidate[]>;
  /**
   * Свои чаты, где после пересказа накопилось не меньше minMessages сообщений человека и законченных ответов (3.25),
   * последние первыми; без чата уведомлений. Содержимое не читается, хранилище ключей не нужно.
   */
  chatsToSummarize(actor: JournalActor, options: { exceptChatId?: string; minMessages: number; limit: number }): Promise<string[]>;
  /** Полная запись для инструмента get_record; права на каждом вызове, запись в журнал memory.read. Нет — null. */
  readRecord(reader: MemoryReader, ref: string): Promise<MemoryRecord | null>;
  /**
   * Файл для инструментов чтения (5.4, Т16.12): права и журнал memory.read — как у readRecord, ref записи — file:<id>. Нет,
   * чужой, удалён, не прошёл проверку, личный не в личном чате автора, хранилище заперто — null. Байты читает сервер.
   */
  openFile(reader: MemoryReader, id: string): Promise<ReadableFile | null>;
  /** Открыт ли файл инструментам и сейчас: то же право, что у openFile, без журнала — второй взгляд перед самой передачей байтов (6.67). */
  stillOpen(reader: MemoryReader, id: string): Promise<boolean>;
  /**
   * То же и извлечённый текст файла (5.20): права, ключ и запись memory.read — как у openFile, обращение одно и для байтов, и
   * для текста. read — кусок в единицах строки JavaScript; пара суррогатов на краю может быть разрезана, как у slice.
   */
  openFileText(reader: MemoryReader, id: string): Promise<ReadableText | null>;
  /**
   * Записать, что модель получает для ответа messageId (5.16, Т05.33): файлы чата — всегда, refs — записи памяти и файлы.
   * До отправки запроса: нет true — содержимое модели не отдаётся.
   */
  noteSources(actor: JournalActor, chatId: string, messageId: string, via: SourceVia, refs: readonly string[]): Promise<boolean>;
  /** Что в своём чате закрыто кому-то из читателей и в новый ответ не переносится (5.25, Т05.46); null — ничего. */
  forbidden(actor: JournalActor, chatId: string): Promise<Forbidden | null>;
  /** Какие прежние сообщения чата ушли модели для своего ответа (Т05.50); без записи — считается, что все. */
  noteRequest(actor: JournalActor, messageId: string, request: AnswerRequest): Promise<boolean>;
  /** Сверка своего ответа закончена; used — закрытое, которое она в нём нашла. */
  endCheck(actor: JournalActor, messageId: string, used: readonly Pick<AnswerSource, 'kind' | 'id'>[], lost?: readonly string[]): Promise<boolean>;
}

/** Что нужно серверу, чтобы прочитать байты файла; key — у личного. */
export interface ReadableFile {
  readonly file: { readonly id: string; readonly name: string; readonly mime: string; readonly sizeBytes: number };
  readonly key: Buffer | null;
}

export interface ReadableText extends ReadableFile {
  readonly info: FileTextInfo;
  /** Текста нет или место за концом — пустая строка. */
  read(offset: number, length: number): Promise<string>;
}

interface OpenFileRow {
  id: string;
  title: string;
  authorId: string;
  mime: string;
  sizeBytes: string;
  sealedKey: Buffer | null;
  plainKey: Buffer | null;
  nameSealed: Buffer | null;
}

interface SummaryRow {
  chatId: string;
  ownerId: string;
  personal: boolean;
  uptoSeq: number;
  sealed: Buffer | null;
  text: string | null;
  connectionId: string | null;
  provider: ModelProvider | null;
  model: string | null;
  updatedAt: Date;
  omitted: string[];
}

/** Убрать управляющие символы и лишние пробелы; не длиннее max знаков. */
function oneLine(v: string, max: number): string {
  const flat = [...v].map((c) => (c.charCodeAt(0) < 0x20 || c === '\u007f' ? ' ' : c)).join('').replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

function cleanSummary(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\r\n?/g, '\n').trim();
  if (t === '' || [...t].length > MEMORY_LIMITS.summaryMax) return null;
  return t;
}

/** Текст сообщения (parts формата 3.1): только текстовые части. */
function messageText(content: unknown): string {
  const parts = (content as { parts?: unknown } | null)?.parts;
  if (!Array.isArray(parts)) return '';
  return (parts as { type?: unknown; text?: unknown }[]).map((p) => (p?.type === 'text' && typeof p.text === 'string' ? p.text : '')).join('');
}

/** Вещь для агента: не личная — или личная, но своя и обращение из своего личного чата (personal). */
export const thingAllowed = (t: string, viewer: string, personal: boolean): string =>
  personal
    ? `((${t}."visibility" <> 'personal' AND NOT ${t}."personalOrigin") OR ${t}."authorId" = ${viewer})`
    : `(${t}."visibility" <> 'personal' AND NOT ${t}."personalOrigin")`;

/**
 * Вещи, которых нет в индексе памяти и в get_record: чат идёт своим пересказом, агент записью не бывает, а у скилла запись
 * показала бы одно имя, и под ответом стояло бы «использовано» без текста (решение 7986387712). Скилл агент берёт сам — 6.2.
 */
const NOT_RECORDS = `('chat', 'agent', 'skill')`;

export function createMemory(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Memory {
  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  function vault(): PersonalKeys {
    if (!keys) throw new KeysUnavailableError('не подключено');
    return keys;
  }

  async function seal(ownerId: string, value: unknown): Promise<Buffer> {
    return Buffer.from(await vault().encryptPersonal(ownerId, new Uint8Array(Buffer.from(JSON.stringify(value), 'utf8'))));
  }

  async function unsealMany(ownerId: string, items: readonly Buffer[]): Promise<unknown[]> {
    if (items.length === 0) return [];
    const plain = await vault().decryptPersonalMany(ownerId, items.map((b) => new Uint8Array(b)));
    return plain.map((p) => JSON.parse(Buffer.from(p).toString('utf8')) as unknown);
  }

  /** Имена личных файлов владельца среди вещей; хранилище недоступно — пусто. */
  async function fileNames(ownerId: string, rows: readonly { id: string; nameSealed: Buffer | null }[]): Promise<Map<string, string>> {
    try {
      return await openSealedNames(keys, ownerId, rows.flatMap((r) => (r.nameSealed !== null ? [{ id: r.id, sealed: r.nameSealed }] : [])));
    } catch (err) {
      if (!vaultShut(err)) throw err;
      return new Map();
    }
  }

  async function isMaster(q: pg.Pool | pg.PoolClient, personId: string): Promise<boolean> {
    const r = await q.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

  /** Чат, если человек его открывает; иначе null. */
  async function openChat(
    q: pg.Pool | pg.PoolClient,
    actor: JournalActor,
    chatId: string,
    lock = false,
  ): Promise<{ id: string; ownerId: string; personal: boolean; plainTitle: string; titleSealed: Buffer | null; archived: boolean } | null> {
    if (!isUuid(chatId) || !isUuid(actor.id)) return null;
    const master = await isMaster(q, actor.id);
    const r = await q.query<{ id: string; ownerId: string; personal: boolean; plainTitle: string; titleSealed: Buffer | null; archived: boolean }>(
      `SELECT c."id", c."ownerId", c."personal", t."title" AS "plainTitle", c."titleSealed", c."archivedAt" IS NOT NULL AS "archived"
         FROM "chat" c JOIN "thing" t ON t."id" = c."id"
        WHERE c."id" = $1 AND NOT t."system" AND ${opens('t', '$2', '$3')}${lock ? ' FOR UPDATE OF c' : ''}`,
      [chatId, actor.id, master],
    );
    return r.rows[0] ?? null;
  }

  async function summaryRow(q: pg.Pool | pg.PoolClient, chatId: string): Promise<SummaryRow | null> {
    const r = await q.query<SummaryRow>(
      `SELECT s."chatId", c."ownerId", c."personal", s."uptoSeq", s."sealed", s."text", s."connectionId", s."provider",
              s."model", s."updatedAt", s."omitted"
         FROM "chat_summary" s JOIN "chat" c ON c."id" = s."chatId" WHERE s."chatId" = $1`,
      [chatId],
    );
    return r.rows[0] ?? null;
  }

  const owns = async (ownerId: string, chatId: string): Promise<boolean> =>
    isUuid(chatId) && (await pool.query('SELECT 1 FROM "chat" WHERE "id" = $1 AND "ownerId" = $2', [chatId, ownerId])).rowCount === 1;

  /** Закрытые человеку ответы чата. */
  const shutIn = async (viewerId: string, chatId: string) => (await closedToReader(pool, viewerId, [chatId])).get(chatId);

  /** Вошёл ли в пересказ закрытый ответ. */
  const holdsShut = (summary: Pick<SummaryRow, 'uptoSeq' | 'omitted'>, shut: ReadonlyMap<string, ShutAnswer> | undefined): boolean =>
    [...(shut?.values() ?? [])].some((a) => a.seq <= summary.uptoSeq && !summary.omitted.map(Number).includes(a.seq));

  /** Читает ли человек всё, из чего собран пересказ: ни закрытой прежней части (Т05.34), ни закрытых ответов (Т05.33, Т05.39). */
  async function wholeFor(viewerId: string, chatId: string, summary: Pick<SummaryRow, 'uptoSeq' | 'omitted'>): Promise<boolean> {
    const r = await pool.query<{ from: string }>(`SELECT ${historyFrom('c', '$2::uuid')} AS "from" FROM "chat" c WHERE c."id" = $1`, [chatId, viewerId]);
    if (Number(r.rows[0]?.from ?? 0) !== 1) return false;
    return !holdsShut(summary, await shutIn(viewerId, chatId));
  }

  /** Текст пересказа: личный — расшифровать (ошибки хранилища — наружу). */
  async function summaryText(row: SummaryRow): Promise<string | null> {
    if (row.sealed === null) return cleanSummary(row.text);
    const [v] = await unsealMany(row.ownerId, [row.sealed]);
    return cleanSummary((v as { text?: unknown } | null)?.text);
  }

  const toSummary = (row: SummaryRow, text: string): ChatSummary => ({
    chatId: row.chatId,
    uptoSeq: row.uptoSeq,
    text,
    omitted: row.omitted.map(Number),
    responder: { connectionId: row.connectionId, provider: row.provider, model: row.model },
    updatedAt: row.updatedAt.toISOString(),
  });

  /** Название чата для индекса и записи: личный — расшифровать. */
  async function chatTitle(chat: { ownerId: string; personal: boolean; plainTitle: string; titleSealed: Buffer | null }): Promise<string> {
    if (chat.personal && chat.titleSealed !== null) {
      const [v] = await unsealMany(chat.ownerId, [chat.titleSealed]);
      if (typeof v === 'string' && v.trim() !== '') return v;
    }
    return chat.personal ? 'chat' : chat.plainTitle;
  }

  /**
   * Запись чата без пересказа (3.25): его последние сообщения, от старых к новым, до max знаков. Самое старое из
   * вошедших режется с начала. Идущий ответ и закрытые читающему ответы shut не берутся. Сообщений с текстом нет — пустая строка.
   */
  async function lastMessages(chat: { id: string; ownerId: string }, max: number, shut: readonly string[]): Promise<string> {
    const lines: string[] = [];
    let left = max;
    let before: string | null = null;
    while (left > 0) {
      const page: pg.QueryResult<{ seq: string; role: string; sealed: Buffer | null; parts: unknown }> = await pool.query(
        `SELECT m."seq", m."role", m."sealed", m."parts" FROM "chat_message" m
          WHERE m."chatId" = $1 AND m."replacedBy" IS NULL AND m."role" IN ('person', 'agent') AND m."status" <> 'streaming' AND ($2::bigint IS NULL OR m."seq" < $2::bigint)
            AND NOT (m."id" = ANY($4::uuid[]))
          ORDER BY m."seq" DESC LIMIT $3`,
        [chat.id, before, MEMORY_LIMITS.recordPage, shut],
      );
      const opened = await unsealMany(chat.ownerId, page.rows.flatMap((r) => (r.sealed !== null ? [r.sealed] : [])));
      let i = 0;
      for (const r of page.rows) {
        const text = messageText(r.sealed !== null ? opened[i++] : r.parts).trim();
        if (text === '' || left <= 0) continue;
        const head = `${r.role === 'person' ? 'Person' : 'Agent'}: `;
        const chars = [...text];
        const room = left - head.length - 1;
        left = room - chars.length;
        if (room > 1) lines.push(head + (chars.length > room ? `…${chars.slice(chars.length - room + 1).join('')}` : text));
      }
      before = page.rows[page.rows.length - 1]?.seq ?? null;
      if (page.rows.length < MEMORY_LIMITS.recordPage) break;
    }
    return lines.reverse().join('\n');
  }

  /**
   * Личное (пересказы личных чатов, вещи personal и личные по происхождению) выходит только в личный чат его
   * владельца (Т05.26, решение тимлида #222 7935940226): неличный чат видят другие (Мастер), и что попало в его
   * запрос, части ответа или «использовано», они прочтут. Здесь — личный ли чат человека, откуда идёт обращение.
   */
  async function personalHere(actor: JournalActor, chatId: string | undefined): Promise<boolean> {
    if (chatId === undefined || !isUuid(chatId) || !isUuid(actor.id)) return false;
    const r = await pool.query<{ personal: boolean }>('SELECT t."personalOrigin" AS "personal" FROM "chat" c JOIN "thing" t ON t."id" = c."id" WHERE c."id" = $1 AND c."ownerId" = $2', [chatId, actor.id]);
    return r.rows[0]?.personal === true;
  }

  /** Файл, если его открывает человек и он годится для этого чата; иначе null. */
  async function fileRow(reader: MemoryReader, id: string): Promise<OpenFileRow | null> {
    if (!isUuid(id) || !isUuid(reader.actor.id)) return null;
    const personal = await personalHere(reader.actor, reader.chatId);
    const r = await pool.query<OpenFileRow>(
      `SELECT f."id", t."title", t."authorId", f."mime", f."sizeBytes", f."sealedKey", f."plainKey", ${sealedName('t', 'f')} AS "nameSealed" FROM "file" f JOIN "thing" t ON t."id" = f."id"
        WHERE f."id" = $1 AND f."state" = 'ready' AND ${opens('t', '$2', '$3')} AND (${thingAllowed('t', '$2', personal)} OR f."chatId" = $4::uuid)`,
      // Файл, приложенный к этому же чату, читается и в открытом: его и так видят те, кто читает чат (5.15).
      [id, reader.actor.id, await isMaster(pool, reader.actor.id), reader.chatId !== undefined && isUuid(reader.chatId) ? reader.chatId : null],
    );
    return r.rows[0] ?? null;
  }

  /** Свои личные чаты одной датой (5.37). Названия, пересказа и слов запрос не достаёт, поэтому хранилище ключей не нужно. */
  async function personalFacts(ownerId: string, except: string | null): Promise<IndexCandidate[]> {
    const r = await pool.query<{ id: string; at: Date }>(
      `SELECT c."id", coalesce(c."lastMessageAt", c."createdAt") AS "at" FROM "chat" c JOIN "thing" t ON t."id" = c."id"
        WHERE c."ownerId" = $1 AND ($2::uuid IS NULL OR c."id" <> $2::uuid) AND c."personal" AND NOT t."system"
          AND (EXISTS (SELECT 1 FROM "chat_summary" s WHERE s."chatId" = c."id")
            OR EXISTS (SELECT 1 FROM "chat_message" m WHERE m."chatId" = c."id" AND m."role" = 'person' AND m."replacedBy" IS NULL))
        ORDER BY 2 DESC, c."id" LIMIT $3`,
      [ownerId, except, MEMORY_LIMITS.factChats],
    );
    return r.rows.map((x) => ({ ref: `chat:${x.id}`, title: 'personal chat', line: x.at.toISOString().slice(0, 10), fact: true, at: x.at.toISOString() }));
  }

  async function journalRead(reader: MemoryReader, ref: string, objectId: string | null, found: boolean): Promise<void> {
    await journal.record({
      action: 'memory.read',
      person: person(reader.actor),
      via: { kind: 'agent', id: reader.agentId },
      ...(reader.chatId !== undefined ? { place: { chatId: reader.chatId, messageId: reader.messageId ?? null } } : {}),
      ...(objectId !== null ? { object: { type: 'thing', id: objectId } } : {}),
      change: { ref: { after: ref.slice(0, 80) }, result: { after: found ? 'found' : 'denied' } },
    });
  }

  async function openFile(reader: MemoryReader, id: string): Promise<ReadableFile | null> {
    const ref = `file:${id}`;
    let found: ReadableFile | null = null;
    const row = await fileRow(reader, id);
    if (row) {
      try {
        const key = row.sealedKey === null ? row.plainKey : Buffer.from(await vault().decryptPersonal(row.authorId, new Uint8Array(row.sealedKey)));
        const names = await openSealedNames(keys, reader.actor.id, row.nameSealed === null ? [] : [{ id: row.id, sealed: row.nameSealed }]);
        found = { file: { id: row.id, name: names.get(row.id) ?? row.title, mime: row.mime, sizeBytes: Number(row.sizeBytes) }, key };
      } catch (err) {
        if (!vaultShut(err)) throw err;
      }
    }
    // Журнал — до байтов: не записалось — содержимое не отдаётся.
    await journalRead(reader, ref, found?.file.id ?? null, found !== null);
    return found;
  }

  return {
    async getSummary(actor, chatId) {
      const chat = await openChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const row = await summaryRow(pool, chat.id);
      if (!row || !(await wholeFor(actor.id, chat.id, row))) return { ok: true, value: null };
      const text = await summaryText(row);
      return { ok: true, value: text === null ? null : toSummary(row, text) };
    },

    async putSummary(actor, chatId, input) {
      const text = cleanSummary(input.text);
      if (text === null || !Number.isSafeInteger(input.uptoSeq) || input.uptoSeq < 1) return { ok: false, error: 'bad-summary' };
      const omitted = [...new Set(input.omitted ?? [])].sort((a, b) => a - b);
      if (!omitted.every((n) => Number.isSafeInteger(n) && n > 0 && n <= input.uptoSeq)) return { ok: false, error: 'bad-summary' };
      const before = await openChat(pool, actor, chatId);
      if (!before) return { ok: false, error: 'not-found' };
      if (before.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
      // Пересказ, куда вошло закрытое самому автору или хоть одному читателю (5.27), в запрос не идёт; новый заменяет его и при меньшем номере.
      const old = await summaryRow(pool, before.id);
      const shut = old === null ? null : await forbiddenIn(pool, before.id);
      const spoiled = async (s: SummaryRow): Promise<boolean> =>
        (shut?.answers ?? []).some((a) => a.seq <= s.uptoSeq && !s.omitted.map(Number).includes(a.seq)) || !(await wholeFor(actor.id, before.id, s));
      const unusable = old !== null && (await spoiled(old)) ? old.uptoSeq : null;
      // Шифр личного — до транзакции: при запертом хранилище ничего не пишется (как сообщения 3.1).
      const sealed = before.personal ? await seal(before.ownerId, { text }) : null;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const chat = await openChat(client, actor, chatId, true);
        if (!chat || chat.ownerId !== actor.id) {
          await client.query('ROLLBACK');
          return { ok: false, error: 'not-found' };
        }
        // Пока пересказывали, последнюю пару заменили новой отправкой (6.48): такой пересказ захватил то, чего в чате уже нет.
        const gone = await client.query('SELECT 1 FROM "chat_message" WHERE "chatId" = $1 AND "seq" = $2 AND "replacedBy" IS NOT NULL', [chat.id, input.uptoSeq]);
        if (gone.rows.length > 0) {
          await client.query('ROLLBACK');
          return { ok: false, error: 'replaced' };
        }
        // Пересказ не уходит назад: более старый (гонка двух пересказов) не заменяет новый.
        await client.query(
          `INSERT INTO "chat_summary" ("chatId", "uptoSeq", "formatVersion", "sealed", "text", "connectionId", "provider", "model", "omitted")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT ("chatId") DO UPDATE SET
             "uptoSeq" = EXCLUDED."uptoSeq", "formatVersion" = EXCLUDED."formatVersion", "sealed" = EXCLUDED."sealed",
             "text" = EXCLUDED."text", "connectionId" = EXCLUDED."connectionId", "provider" = EXCLUDED."provider",
             "model" = EXCLUDED."model", "omitted" = EXCLUDED."omitted", "updatedAt" = now()
           WHERE "chat_summary"."uptoSeq" <= EXCLUDED."uptoSeq" OR "chat_summary"."uptoSeq" = $10`,
          [
            chat.id,
            input.uptoSeq,
            MEMORY_FORMAT_VERSION,
            sealed,
            sealed === null ? text : null,
            input.responder.connectionId,
            input.responder.provider,
            input.responder.model,
            omitted,
            unusable,
          ],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      const row = await summaryRow(pool, before.id);
      if (!row || !(await wholeFor(actor.id, before.id, row))) return { ok: false, error: 'not-found' };
      const stored = await summaryText(row);
      return stored === null ? { ok: false, error: 'not-found' } : { ok: true, value: toSummary(row, stored) };
    },

    async indexCandidates(actor, options = {}) {
      if (!isUuid(actor.id)) return [];
      const master = await isMaster(pool, actor.id);
      const personal = await personalHere(actor, options.exceptChatId);
      const things = await pool.query<{ id: string; title: string; kind: string; type: string; subtype: string | null; createdAt: Date; nameSealed: Buffer | null }>(
        `SELECT t."id", t."title", t."kind", t."type", t."subtype", t."createdAt", ${sealedName('t', 'f')} AS "nameSealed"
           FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
          WHERE t."kind" NOT IN ${NOT_RECORDS} AND ${opens('t', '$1', '$2')} AND ${thingAllowed('t', '$1', personal)}
          ORDER BY t."createdAt" DESC, t."id" LIMIT $3`,
        [actor.id, master, MEMORY_LIMITS.thingCandidates],
      );
      // Имена своих личных файлов (5.2); хранилище заперто — эти файлы пропускаются молча, как личные пересказы.
      const names = await fileNames(actor.id, things.rows);
      const named = things.rows.filter((r) => r.nameSealed === null || names.has(r.id)).map((r) => ({ ...r, title: names.get(r.id) ?? r.title }));
      const out: IndexCandidate[] = (await withPersonalSubtypes(pool, named, new Set(names.keys()))).map((r) => ({
        ref: `thing:${r.id}`,
        title: oneLine(r.title, 300),
        line: oneLine([r.kind, r.type, r.subtype].filter((x): x is string => typeof x === 'string' && x !== '').join(' / '), MEMORY_LIMITS.lineMax),
        at: r.createdAt.toISOString(),
      }));
      // Свои другие чаты: только владелец (индекс строится для человека чата). Без пересказа — начало первого сообщения
      // человека (3.25); чат уведомлений и чат без сообщений не кандидаты.
      const except = options.exceptChatId !== undefined && isUuid(options.exceptChatId) ? options.exceptChatId : null;
      const factOnly = personal && (await personalChatsMemory(pool, actor.id)) === 'fact';
      const chats = await pool.query<{
        chatId: string;
        personal: boolean;
        plainTitle: string;
        titleSealed: Buffer | null;
        at: Date;
        summarySealed: Buffer | null;
        summaryText: string | null;
        upto: number | null;
        omitted: string[] | null;
        firstSealed: Buffer | null;
        firstText: string | null;
      }>(
        `SELECT c."id" AS "chatId", c."personal", t."title" AS "plainTitle", c."titleSealed",
                coalesce(c."lastMessageAt", c."createdAt") AS "at", s."sealed" AS "summarySealed", s."text" AS "summaryText", s."uptoSeq" AS "upto", s."omitted",
                CASE WHEN octet_length(f."sealed") <= $5 THEN f."sealed" END AS "firstSealed",
                left(jsonb_path_query_first(f."parts", '$.parts[*] ? (@.type == "text").text') #>> '{}', 1000) AS "firstText"
           FROM "chat" c JOIN "thing" t ON t."id" = c."id"
           LEFT JOIN "chat_summary" s ON s."chatId" = c."id"
           LEFT JOIN LATERAL (
             SELECT m."sealed", m."parts" FROM "chat_message" m
              WHERE s."chatId" IS NULL AND m."chatId" = c."id" AND m."role" = 'person' AND m."replacedBy" IS NULL ORDER BY m."seq" LIMIT 1
           ) f ON true
          WHERE c."ownerId" = $1 AND ($2::uuid IS NULL OR c."id" <> $2::uuid) AND ($4::boolean OR NOT c."personal")
            AND NOT t."system" AND (s."chatId" IS NOT NULL OR f."sealed" IS NOT NULL OR f."parts" IS NOT NULL)
          ORDER BY coalesce(c."lastMessageAt", c."createdAt") DESC, c."id" LIMIT $3`,
        [actor.id, except, MEMORY_LIMITS.chatCandidates, personal && !factOnly, MEMORY_LIMITS.firstSealedMax],
      );
      // Пересказ, куда вошёл ответ, закрытый и автору (доступ к источнику забрали), в индекс не идёт.
      const shut = await closedToReader(pool, actor.id, chats.rows.filter((r) => r.upto !== null).map((r) => r.chatId));
      for (const r of chats.rows) if (r.upto !== null && holdsShut({ uptoSeq: r.upto, omitted: r.omitted ?? [] }, shut.get(r.chatId))) [r.summarySealed, r.summaryText] = [null, null];
      const add = (r: { chatId: string; at: Date }, title: string, summary: string | null, first: string): void => {
        const line = oneLine(summary ?? first, MEMORY_LIMITS.lineMax);
        out.push({ ref: `chat:${r.chatId}`, title: oneLine(title, 300), line, ...(summary !== null ? { text: summary } : {}), at: r.at.toISOString() });
      };
      for (const r of chats.rows) if (!r.personal) add(r, r.plainTitle, cleanSummary(r.summaryText), r.firstText ?? '');
      const own = chats.rows.filter((r) => r.personal);
      if (own.length > 0) {
        // Личные: одной пачкой пересказы, начала и названия. Хранилище заперто — личные пропускаются молча (правка 3).
        try {
          const opened = await unsealMany(actor.id, own.flatMap((r) => [r.titleSealed, r.summarySealed, r.firstSealed].filter((b): b is Buffer => b !== null)));
          let i = 0;
          for (const r of own) {
            const title = r.titleSealed !== null ? opened[i++] : null;
            const summary = r.summarySealed !== null ? cleanSummary((opened[i++] as { text?: unknown } | null)?.text) : null;
            const first = r.firstSealed !== null ? messageText(opened[i++]) : '';
            add(r, typeof title === 'string' && title.trim() !== '' ? title : 'chat', summary, first);
          }
        } catch (err) {
          if (!vaultShut(err)) throw err;
        }
      }
      const facts = factOnly ? await personalFacts(actor.id, except) : [];
      if (except === null) return [...out, ...facts];
      const idOf = (c: IndexCandidate): string => c.ref.slice(c.ref.indexOf(':') + 1);
      // Строка-факт ответа не закрывает: проверять её незачем.
      const closing = await closingLines(pool, except, out.map(idOf));
      return [...out.filter((c) => !closing.has(idOf(c))), ...facts];
    },

    openFile,

    async openFileText(reader, id) {
      const opened = await openFile(reader, id);
      if (opened === null) return null;
      const info = (await textInfos(pool, [opened.file.id])).get(opened.file.id) ?? PENDING_TEXT;
      return { ...opened, info, read: info.chars === 0 ? () => Promise.resolve('') : textReader(pool, opened.file.id, opened.key) };
    },

    stillOpen: async (reader, id) => (await fileRow(reader, id)) !== null,

    async forbidden(actor, chatId) {
      return (await owns(actor.id, chatId)) ? forbiddenIn(pool, chatId) : null;
    },
    noteRequest: (actor, messageId, request) => noteRequest(pool, actor.id, messageId, request),
    endCheck: (actor, messageId, used, lost) => endCheck(pool, actor.id, messageId, used, lost),
    noteSources: (actor, chatId, messageId, via, refs) => noteSources(pool, actor, chatId, messageId, via, refs),

    async chatsToSummarize(actor, options) {
      if (!isUuid(actor.id)) return [];
      const except = options.exceptChatId !== undefined && isUuid(options.exceptChatId) ? options.exceptChatId : null;
      const r = await pool.query<{ id: string }>(
        `SELECT c."id" FROM "chat" c JOIN "thing" t ON t."id" = c."id" LEFT JOIN "chat_summary" s ON s."chatId" = c."id"
          WHERE c."ownerId" = $1 AND ($2::uuid IS NULL OR c."id" <> $2::uuid) AND NOT t."system"
            AND (SELECT count(*) FROM (
                  SELECT 1 FROM "chat_message" m
                   WHERE m."chatId" = c."id" AND m."replacedBy" IS NULL AND m."seq" > coalesce(s."uptoSeq", 0) AND (m."role" = 'person' OR (m."role" = 'agent' AND m."status" = 'done'))
                   LIMIT $3) n) >= $3
          ORDER BY coalesce(c."lastMessageAt", c."createdAt") DESC, c."id" LIMIT $4`,
        [actor.id, except, options.minMessages, options.limit],
      );
      return r.rows.map((x) => x.id);
    },

    async readRecord(reader, ref) {
      const parsed = parseMemoryRef(ref);
      const shown = typeof ref === 'string' ? ref : '';
      if (!parsed || !isUuid(reader.actor.id)) {
        await journalRead(reader, shown, null, false);
        return null;
      }
      const personal = await personalHere(reader.actor, reader.chatId);
      if (parsed.kind === 'thing') {
        const master = await isMaster(pool, reader.actor.id);
        const r = await pool.query<{ id: string; title: string; kind: string; type: string; subtype: string | null; createdAt: Date; nameSealed: Buffer | null; mime: string | null }>(
          `SELECT t."id", t."title", t."kind", t."type", t."subtype", t."createdAt", ${sealedName('t', 'f')} AS "nameSealed", f."mime"
             FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
            WHERE t."id" = $1 AND t."kind" NOT IN ${NOT_RECORDS} AND ${opens('t', '$2', '$3')} AND ${thingAllowed('t', '$2', personal)}`,
          [parsed.id, reader.actor.id, master],
        );
        const row = r.rows[0];
        const names = await fileNames(reader.actor.id, r.rows);
        const [t] = row === undefined || (row.nameSealed !== null && !names.has(row.id)) ? [] : await withPersonalSubtypes(pool, [{ ...row, title: names.get(row.id) ?? row.title }], new Set(names.keys()));
        await journalRead(reader, shown, t ? parsed.id : null, t !== undefined);
        if (!t) return null;
        const text = [
          `Title: ${t.title}`,
          `Kind: ${t.kind}`,
          `Type: ${t.type}${t.subtype ? ` / ${t.subtype}` : ''}`,
          `Created: ${t.createdAt.toISOString()}`,
          // Запись о файле — не сам файл: модель не должна думать, что прочитала его (5.2, Т16.12).
          ...(t.mime !== null ? [`File type: ${t.mime}`, 'The content of this file is not included in this record.'] : []),
        ].join('\n');
        return { ref: `thing:${t.id}`, title: t.title, text: [...text].slice(0, MEMORY_LIMITS.recordMax).join('') };
      }
      // Пересказ чата, без пересказа — его последние сообщения (3.25): только если человек открывает чат (Т05.26); личный — только в личный чат владельца, иначе как
      // несуществующий; личный при запертом хранилище — как «нет» (правка 3).
      const chat = await openChat(pool, reader.actor, parsed.id);
      let record: MemoryRecord | null = null;
      if (chat && (!chat.personal || (personal && chat.ownerId === reader.actor.id))) {
        try {
          const found = await summaryRow(pool, chat.id);
          const shut = await shutIn(reader.actor.id, chat.id);
          // Пересказ, куда вошёл закрытый этому человеку ответ, не отдаётся: вместо него — открытые сообщения (5.25).
          const row = found !== null && holdsShut(found, shut) ? null : found;
          const summary = row ? await summaryText(row) : null;
          const title = await chatTitle(chat);
          // Архивный чат агент помнит, но знает, что он в архиве (6.118, Т05.03).
          const head = `Title: ${title}\n${chat.archived ? 'Archived: yes\n' : ''}${summary !== null ? 'Kind: chat summary\nSummary:' : 'Kind: chat\nLast messages:'}\n`;
          const text = summary ?? (row ? '' : await lastMessages(chat, MEMORY_LIMITS.recordMax - [...head].length, [...(shut?.keys() ?? [])]));
          if (text !== '') record = { ref: `chat:${chat.id}`, title, text: [...(head + text)].slice(0, MEMORY_LIMITS.recordMax).join('') };
        } catch (err) {
          if (!vaultShut(err)) throw err;
        }
      }
      await journalRead(reader, shown, record ? parsed.id : null, record !== null);
      return record;
    },
  };
}
