// Файлы (карточка 5.2; Т16.03, Т16.09–Т16.12, Т17.14, Т17.20, Т04.05; договор #250 7944301976, решение 7944321067).
// Здесь — запись о файле, право, ключ и журнал. Самих байтов шов не видит: их кладёт и отдаёт сервер (FileStore),
// имя файла на диске — id вещи. Кто открывает файл, решает общее правило opens (things.ts, Т11.03).
// Файл из личного чата — «личное по происхождению»: открывает только автор. На файл — свой случайный ключ, он и имя
// закрыты ключом личного автора; через хранилище ключей проходят только 32 байта ключа и имя, не содержимое.
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { isUuid, type FieldChange, type Journal, type JournalActor } from './journal.js';
import { KeysUnavailableError, openSealedNames, type PersonalKeys } from './personal-key.js';
import { MAX_TITLE, opens, titleVisible } from './things.js';

export const FILE_STATES = ['checking', 'ready', 'quarantined'] as const;
export type FileState = (typeof FILE_STATES)[number];
export const FILE_SOURCES = ['chat-upload', 'agent', 'connector'] as const;
export type FileSource = (typeof FILE_SOURCES)[number];

/** Как записаны байты: неличное — как есть, личное — кусками AES-256-GCM (формат — file-cipher.ts сервера). */
export const FILE_FORMAT_VERSION = 1;

/** Пределы файлов (выбор разработчика, приняты в #250 7944321067; не строки ТЗ). */
export const FILE_LIMITS = {
  /** Байтов в одном файле. */
  fileMax: 50 * 1024 * 1024,
  /** Байтов во всех файлах установки, считая удалённые: их байты остаются до этапа 10. */
  totalMax: 5 * 1024 * 1024 * 1024,
  /** Файлов в одном сообщении. */
  perMessage: 10,
} as const;

/** thing.title личного файла: настоящее имя зашифровано (file.nameSealed). */
export const SEALED_FILE_NAME = 'file';

export interface StoredFile {
  readonly id: string;
  readonly name: string;
  readonly authorId: string;
  readonly source: FileSource;
  /** Чат рождения; null — его нет или смотрящий его не открывает. */
  readonly chatId: string | null;
  readonly sizeBytes: number;
  readonly mime: string;
  readonly state: FileState;
  readonly personal: boolean;
  readonly createdAt: Date;
}

/** Разрешение на загрузку: выдано до приёма байтов. key — ключ байтов личного файла, null — писать как есть. */
export interface UploadTicket {
  readonly id: string;
  readonly chatId: string;
  readonly name: string;
  readonly key: Buffer | null;
  readonly sealedKey: Buffer | null;
  readonly nameSealed: Buffer | null;
}

/** Что нужно, чтобы прочитать байты. */
export interface FileAccess {
  readonly file: StoredFile;
  readonly key: Buffer | null;
}

export type FileError = 'not-found' | 'forbidden' | 'bad-name' | 'no-space' | 'files-not-here';
export type FileResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: FileError };

export interface Files {
  /**
   * Можно ли грузить в этот чат (пишет владелец; чужой и несуществующий — not-found; чат уведомлений — files-not-here)
   * и чем шифровать. Личный чат при
   * запертом хранилище — ошибки шва 2.4 ещё до приёма байтов.
   */
  beginUpload(actor: JournalActor, chatId: string, name: unknown): Promise<FileResult<UploadTicket>>;
  /**
   * Байты лежат на месте — записать файл в состоянии checking, с журналом file.uploaded одной транзакцией. Неличный
   * получает видимость, категории и доступ чата на этот момент. Больше общего предела — no-space.
   */
  register(actor: JournalActor, ticket: UploadTicket, stored: { readonly sizeBytes: number; readonly mime: string }): Promise<FileResult<StoredFile>>;
  /** Итог проверки файла (карточка 5.8 подставит свою): из checking в ready или quarantined. */
  settle(id: string, state: 'ready' | 'quarantined'): Promise<void>;
  /** Файлы, застрявшие в checking дольше срока (сервер упал между записью и проверкой). */
  stuck(olderThanMs: number): Promise<string[]>;
  /** Карточка файла. Не видит — not-found; видит только названием (public без доступа) — forbidden. */
  get(actor: JournalActor, id: string): Promise<FileResult<StoredFile>>;
  /** Файл и ключ байтов — для отдачи; права как у get. Журнала здесь нет: его пишет recordDownload. */
  access(actor: JournalActor, id: string): Promise<FileResult<FileAccess>>;
  /** Запись «скачан или показан»; не записалось — ошибка, байты не отдаются. */
  recordDownload(actor: JournalActor, file: StoredFile): Promise<void>;
  /** Удалить: автор или Мастер (личный — только автор). Файл пропадает у всех, байты остаются (стирание — этап 10). */
  remove(actor: JournalActor, id: string): Promise<FileResult<void>>;
  /**
   * Файлы этого чата, которые человек открывает и которые прошли проверку: для вложения в сообщение и для запроса к
   * модели. Остальных id в ответе нет — почему, не различается.
   */
  ofChat(actor: JournalActor, chatId: string, ids: readonly string[]): Promise<Map<string, FileAccess>>;
  /** Сколько байтов занимают все файлы установки. */
  usedBytes(): Promise<number>;
  /** id всех файлов, и удалённых тоже: для копии, подъёма и уборки. */
  allIds(): Promise<string[]>;
}

interface FileRow {
  id: string;
  title: string;
  authorId: string;
  source: FileSource;
  chatId: string | null;
  sizeBytes: string;
  mime: string;
  state: FileState;
  personal: boolean;
  createdAt: Date;
  sealedKey: Buffer | null;
  nameSealed: Buffer | null;
  open: boolean;
}

/** Управляющие знаки и знаки направления письма: последними имя «txt.exe» выдают за «exe.txt». */
const BAD_NAME = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069/\\]/u;

/** Имя файла: 1..300 знаков после обрезки пробелов, без путей и управляющих знаков; иначе null. */
export function cleanFileName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t.length < 1 || t.length > MAX_TITLE || BAD_NAME.test(t) || t === '.' || t === '..') return null;
  return t;
}

/** id всех файлов — без журнала и ключей: команде restore после подъёма базы. */
export async function listFileIds(q: pg.Pool | pg.PoolClient): Promise<string[]> {
  const r = await q.query<{ id: string }>('SELECT "id" FROM "file" ORDER BY "id"');
  return r.rows.map((x) => x.id);
}

/** Замок учёта места: две загрузки разом не проходят общий предел обе. */
const SPACE_LOCK = 1_797_300_001;

export function createFiles(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Files {
  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async function isMaster(q: pg.Pool | pg.PoolClient, personId: string): Promise<boolean> {
    const r = await q.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

  async function usedBytes(q: pg.Pool | pg.PoolClient): Promise<number> {
    const r = await q.query<{ n: string }>('SELECT coalesce(sum("sizeBytes"), 0)::text AS n FROM "file"');
    return Number(r.rows[0]?.n ?? 0);
  }

  /** Чат, в который человек пишет: только свой (как сообщения, 3.1). */
  async function ownChat(q: pg.Pool | pg.PoolClient, actor: JournalActor, chatId: string, lock = false): Promise<{ id: string; personal: boolean; system: boolean } | null> {
    if (!isUuid(chatId) || !isUuid(actor.id)) return null;
    const r = await q.query<{ id: string; personal: boolean; system: boolean }>(
      `SELECT c."id", c."personal", t."system" FROM "chat" c JOIN "thing" t ON t."id" = c."id"
        WHERE c."id" = $1 AND c."ownerId" = $2 AND t."deletedAt" IS NULL${lock ? ' FOR SHARE OF c, t' : ''}`,
      [chatId, actor.id],
    );
    return r.rows[0] ?? null;
  }

  /** Строки файлов, которые человек видит; open — открывает целиком. $1 — человек, $2 — Мастер ли он, $3 — id. */
  async function rows(q: pg.Pool | pg.PoolClient, viewerId: string, ids: readonly string[], lock = false): Promise<FileRow[]> {
    const known = ids.filter(isUuid);
    if (known.length === 0 || !isUuid(viewerId)) return [];
    const r = await q.query<FileRow>(
      `SELECT t."id", t."title", t."authorId", f."source", f."sizeBytes", f."mime", f."state", t."personalOrigin" AS "personal",
              t."createdAt", f."sealedKey", f."nameSealed", ${opens('t', '$1', '$2')} AS "open",
              (SELECT ct."id" FROM "thing" ct WHERE ct."id" = f."chatId" AND ${opens('ct', '$1', '$2')}) AS "chatId"
         FROM "file" f JOIN "thing" t ON t."id" = f."id"
        WHERE f."id" = ANY($3::uuid[]) AND (${opens('t', '$1', '$2')} OR ${titleVisible('t')})${lock ? ' FOR UPDATE OF t' : ''}`,
      [viewerId, await isMaster(q, viewerId), known],
    );
    return r.rows;
  }

  const toFile = (r: FileRow, name: string): StoredFile => ({
    id: r.id,
    name,
    authorId: r.authorId,
    source: r.source,
    chatId: r.chatId,
    sizeBytes: Number(r.sizeBytes),
    mime: r.mime,
    state: r.state,
    personal: r.personal,
    createdAt: r.createdAt,
  });

  async function namesOf(viewerId: string, list: readonly FileRow[]): Promise<Map<string, string>> {
    // Зашифрованное имя есть только у личного по происхождению, а его открывает только автор: ключ — смотрящего.
    return openSealedNames(keys, viewerId, list.flatMap((r) => (r.nameSealed !== null ? [{ id: r.id, sealed: r.nameSealed }] : [])));
  }

  /** Одна видимая строка: нет — not-found, только название — forbidden. */
  async function one(q: pg.Pool | pg.PoolClient, actor: JournalActor, id: string, lock = false): Promise<FileResult<FileRow>> {
    const [row] = await rows(q, actor.id, [id], lock);
    if (!row) return { ok: false, error: 'not-found' };
    return row.open ? { ok: true, value: row } : { ok: false, error: 'forbidden' };
  }

  async function record(action: 'file.uploaded' | 'file.downloaded' | 'file.deleted', actor: JournalActor, file: Omit<StoredFile, 'createdAt' | 'state'>): Promise<void> {
    // Имя — только у неличного: у личного оно закрыто и от Мастера, который читает журнал (Т08.22, как название чата).
    const change: Record<string, FieldChange> = { mime: { after: file.mime }, sizeBytes: { after: file.sizeBytes } };
    if (!file.personal) change['title'] = { after: file.name };
    await journal.record({
      action,
      person: person(actor),
      object: { type: 'thing', id: file.id },
      change,
      ...(file.chatId !== null ? { place: { chatId: file.chatId } } : {}),
    });
  }

  return {
    async beginUpload(actor, chatId, rawName) {
      const chat = await ownChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      if (chat.system) return { ok: false, error: 'files-not-here' };
      const name = cleanFileName(rawName);
      if (name === null) return { ok: false, error: 'bad-name' };
      const id = randomUUID();
      if (!chat.personal) return { ok: true, value: { id, chatId: chat.id, name, key: null, sealedKey: null, nameSealed: null } };
      if (!keys) throw new KeysUnavailableError('не подключено');
      const key = randomBytes(32);
      const sealedKey = Buffer.from(await keys.encryptPersonal(actor.id, new Uint8Array(key)));
      const nameSealed = Buffer.from(await keys.encryptPersonal(actor.id, new Uint8Array(Buffer.from(JSON.stringify(name), 'utf8'))));
      return { ok: true, value: { id, chatId: chat.id, name, key, sealedKey, nameSealed } };
    },

    async register(actor, ticket, stored) {
      return inTransaction(async (client): Promise<FileResult<StoredFile>> => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [SPACE_LOCK]);
        if ((await usedBytes(client)) + stored.sizeBytes > FILE_LIMITS.totalMax) return { ok: false, error: 'no-space' };
        const chat = await ownChat(client, actor, ticket.chatId, true);
        // Чат не меняет вида (личный или нет); если разошлось с выданным разрешением, байты записаны не так.
        if (!chat || chat.personal !== (ticket.key !== null)) return { ok: false, error: 'not-found' };
        const t = await client.query<{ createdAt: Date }>(
          `INSERT INTO "thing" ("id", "kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin")
           SELECT $1, 'file', $2, $3, 'file', NULL, c."visibility", $4 FROM "thing" c WHERE c."id" = $5 RETURNING "createdAt"`,
          [ticket.id, chat.personal ? SEALED_FILE_NAME : ticket.name, actor.id, chat.personal, chat.id],
        );
        const createdAt = t.rows[0]?.createdAt;
        if (createdAt === undefined) throw new Error('файл: база не вернула запись');
        if (!chat.personal) {
          await client.query('INSERT INTO "thing_category" ("thingId", "categoryId") SELECT $1, "categoryId" FROM "thing_category" WHERE "thingId" = $2', [ticket.id, chat.id]);
          await client.query('INSERT INTO "thing_access" ("thingId", "userId") SELECT $1, "userId" FROM "thing_access" WHERE "thingId" = $2', [ticket.id, chat.id]);
        }
        await client.query(
          `INSERT INTO "file" ("id", "chatId", "source", "sizeBytes", "mime", "sealedKey", "nameSealed", "formatVersion")
           VALUES ($1, $2, 'chat-upload', $3, $4, $5, $6, $7)`,
          [ticket.id, chat.id, stored.sizeBytes, stored.mime, ticket.sealedKey, ticket.nameSealed, FILE_FORMAT_VERSION],
        );
        const file: StoredFile = {
          id: ticket.id,
          name: ticket.name,
          authorId: actor.id,
          source: 'chat-upload',
          chatId: chat.id,
          sizeBytes: stored.sizeBytes,
          mime: stored.mime,
          state: 'checking',
          personal: chat.personal,
          createdAt,
        };
        await record('file.uploaded', actor, file);
        return { ok: true, value: file };
      });
    },

    async settle(id, state) {
      await pool.query(`UPDATE "file" SET "state" = $2 WHERE "id" = $1 AND "state" = 'checking'`, [id, state]);
    },

    async stuck(olderThanMs) {
      const r = await pool.query<{ id: string }>(
        `SELECT f."id" FROM "file" f JOIN "thing" t ON t."id" = f."id"
          WHERE f."state" = 'checking' AND t."createdAt" < now() - $1 * interval '1 millisecond' ORDER BY t."createdAt" LIMIT 1000`,
        [olderThanMs],
      );
      return r.rows.map((x) => x.id);
    },

    async get(actor, id) {
      const r = await one(pool, actor, id);
      if (!r.ok) return r;
      return { ok: true, value: toFile(r.value, (await namesOf(actor.id, [r.value])).get(r.value.id) ?? r.value.title) };
    },

    async access(actor, id) {
      const r = await one(pool, actor, id);
      if (!r.ok) return r;
      const row = r.value;
      const file = toFile(row, (await namesOf(actor.id, [row])).get(row.id) ?? row.title);
      if (row.sealedKey === null) return { ok: true, value: { file, key: null } };
      if (!keys) throw new KeysUnavailableError('не подключено');
      return { ok: true, value: { file, key: Buffer.from(await keys.decryptPersonal(actor.id, new Uint8Array(row.sealedKey))) } };
    },

    recordDownload: (actor, file) => record('file.downloaded', actor, file),

    async remove(actor, id) {
      return inTransaction(async (client): Promise<FileResult<void>> => {
        const r = await one(client, actor, id, true);
        if (!r.ok) return r;
        const row = r.value;
        if (row.authorId !== actor.id && !(await isMaster(client, actor.id))) return { ok: false, error: 'forbidden' };
        await client.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [row.id]);
        // Имя личного для журнала не нужно, поэтому удалить его можно и при запертом хранилище.
        await record('file.deleted', actor, toFile(row, row.title));
        return { ok: true, value: undefined };
      });
    },

    async ofChat(actor, chatId, ids) {
      const wanted = [...new Set(ids.map((x) => x.toLowerCase()))];
      const list = (await rows(pool, actor.id, wanted)).filter((r) => r.open && r.state === 'ready' && r.chatId === chatId.toLowerCase());
      const names = await namesOf(actor.id, list);
      const sealed = list.filter((r) => r.sealedKey !== null);
      let opened: Uint8Array[] = [];
      if (sealed.length > 0) {
        if (!keys) throw new KeysUnavailableError('не подключено');
        opened = await keys.decryptPersonalMany(actor.id, sealed.map((r) => new Uint8Array(r.sealedKey as Buffer)));
      }
      const keyOf = new Map(sealed.map((r, i) => [r.id, Buffer.from(opened[i] as Uint8Array)]));
      return new Map(list.map((r) => [r.id, { file: toFile(r, names.get(r.id) ?? r.title), key: keyOf.get(r.id) ?? null }]));
    },

    usedBytes: () => usedBytes(pool),
    allIds: () => listFileIds(pool),
  };
}
