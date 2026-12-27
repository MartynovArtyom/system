// Файлы (карточка 5.2; Т16.03, Т16.09–Т16.12, Т17.14, Т17.20, Т04.05; договор #250 7944301976, решение 7944321067).
// Здесь — запись о файле, право, ключ и журнал. Самих байтов шов не видит: их кладёт и отдаёт сервер (FileStore),
// имя файла на диске — id вещи. Кто открывает файл, решает общее правило opens (things.ts, Т11.03).
// Файл из личного чата — «личное по происхождению»: открывает только автор. На файл — свой случайный ключ, он и имя
// закрыты ключом личного автора; через хранилище ключей проходят только 32 байта ключа и имя, не содержимое.
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { loadAccess, loadTree, lockAccess, securityRecipients } from './access.js';
import { closedToReader } from './answer-sources.js';
import type { FileTextState } from './base.js';
import { openText, PENDING_TEXT, textInfos, wholeText, type FileTextInfo, type NoTextReason } from './file-text.js';
import { isUuid, type FieldChange, type Journal, type JournalActor } from './journal.js';
import { notifySystem } from './notifications.js';
import { KeysUnavailableError, openSealedNames, vaultShut, type PersonalKeys } from './personal-key.js';
import { historyFrom, journalNames, MAX_TITLE, opens, placedVisibility, placeThing, readsAnswerOf, readsTranscript, sealedName, setCategories, sharedPersonal, titleVisible, uploadCategories, type ThingError } from './things.js';
import { fileTypeOf, typeNeedsName, typeOfFile } from './types.js';

export const FILE_STATES = ['checking', 'ready', 'quarantined'] as const;
export type FileState = (typeof FILE_STATES)[number];
export const FILE_SOURCES = ['chat-upload', 'base-upload', 'agent', 'connector'] as const;
export type FileSource = (typeof FILE_SOURCES)[number];

/** За что файл закрыт (Т17.22): программа под видом документа, документ с макросом, известный вирус. */
export const FILE_THREATS = ['program', 'macro', 'archive', 'virus'] as const;
export type FileThreat = (typeof FILE_THREATS)[number];

/** Как записаны байты: неличное — как есть, личное — кусками AES-256-GCM (формат — file-cipher.ts сервера). */
export const FILE_FORMAT_VERSION = 1;

/** Пределы файлов (выбор разработчика, приняты в #250 7944321067; не строки ТЗ). */
export const FILE_LIMITS = {
  /** Байтов в одном файле. */
  fileMax: 50 * 1024 * 1024,
  /** Байтов во всех файлах установки, считая удалённые: их байты остаются до этапа 10. Карантин не считается (5.8). */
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
  /** Смотрящий — автор, файл был личным и открыт через «поделиться»: его можно снова сделать личным (5.26, Т16.65). */
  readonly canMakePersonal: boolean;
  /** Рождённый личным файл отмечен «публичным»: его название видят все (Т16.69). Верно только у хозяина. */
  readonly titleForAll: boolean;
  /** Смотрящего — автора — надо спросить, личный это файл или рабочий (5.15, Т16.26). */
  readonly ask: boolean;
  readonly createdAt: Date;
}

/** Ответ на вопрос «личное или рабочее». */
export const ORIGIN_ANSWERS = ['personal', 'work'] as const;
export type OriginAnswer = (typeof ORIGIN_ANSWERS)[number];

/** Куда кладут файл, загруженный прямо в базу; не сказано — решают категории роли (Т11.18, Т16.40). */
export interface UploadPlace {
  readonly visibility?: unknown;
  readonly categoryIds?: unknown;
}

/** Разрешение на загрузку: выдано до приёма байтов. key — ключ байтов личного файла, null — писать как есть. */
export interface UploadTicket {
  readonly id: string;
  /** null — прямо в базу (5.6): place — что человек сказал о видимости и категориях. */
  readonly chatId: string | null;
  readonly place: UploadPlace | null;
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

/** Файл для проверки (карточка 5.8): читает его сама Система, человеку содержимое не показывается (Т17.02). */
export interface FileToCheck {
  readonly id: string;
  readonly name: string;
  readonly personal: boolean;
  readonly sizeBytes: number;
  readonly key: Buffer | null;
}

/** Ждущие проверки: новые (их пока видит только автор) и загруженные до 5.8 (их видят как прежде). */
export interface UncheckedFile {
  readonly id: string;
  readonly personal: boolean;
  readonly fresh: boolean;
  readonly createdAt: Date;
}

/** state — как у карточки базы: truncated — в text только начало; pending — файл ещё не разобран. */
export interface FileText {
  readonly state: FileTextState | 'pending';
  readonly text: string | null;
  /** Почему текста нет (5.20); у остальных состояний и у разобранного до 5.20 — null. */
  readonly why: NoTextReason | null;
}

export type FileError = 'answered' | 'not-found' | 'forbidden' | 'bad-name' | 'no-space' | 'files-not-here' | 'archived' | 'upload-forbidden' | 'bad-visibility' | 'bad-category';
export type FileResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: FileError };

/** Ответ агента, под которым стоит его готовый файл (6.67). */
export interface AnswerPlace {
  readonly chatId: string;
  readonly messageId: string;
}

export interface Files {
  /**
   * Можно ли грузить в этот чат (пишет владелец; чужой и несуществующий — not-found; чат уведомлений — files-not-here, в архиве — archived)
   * и чем шифровать. Личный чат при
   * запертом хранилище — ошибки шва 2.4 ещё до приёма байтов.
   */
  beginUpload(actor: JournalActor, chatId: string, name: unknown): Promise<FileResult<UploadTicket>>;
  /**
   * Можно ли грузить прямо в базу (Т16.09, карточка 5.6): право роли на загрузку файлов (Т11.17), названные видимость и
   * категории. То же проверяется ещё раз при записи: за время приёма байтов право могли снять.
   */
  beginBaseUpload(actor: JournalActor, name: unknown, place: UploadPlace): Promise<FileResult<UploadTicket>>;
  /**
   * Байты лежат на месте — записать файл в состоянии checking, с журналом file.uploaded одной транзакцией. Неличный
   * получает видимость, категории и доступ чата на этот момент. Больше общего предела — no-space.
   */
  register(actor: JournalActor, ticket: UploadTicket, stored: { readonly sizeBytes: number; readonly mime: string }): Promise<FileResult<StoredFile>>;
  /** Не проверенные, новые первыми, внутри — старые раньше; удалённые не проверяются. skip — эти не нужны. */
  unchecked(limit: number, skip?: readonly string[]): Promise<UncheckedFile[]>;
  /** Имя и ключ файла для проверки; записи уже нет, она удалена или проверена — null. Личное заперто — ошибки шва 2.4. */
  toCheck(id: string): Promise<FileToCheck | null>;
  /** Файл чист: открыт всем, кому положено. Готовый файл агента (6.67) — чат и ответ, под которым он стоит; иначе null. */
  pass(id: string): Promise<AnswerPlace | null>;
  /** Байтов файла нет на диске (подъём из копии, снятой до проверки): как любой потерянный файл 5.2, проверять нечего. */
  lost(id: string): Promise<void>;
  /**
   * Файл пойман: закрыт для всех, уведомления Мастеру и ролям с опцией и запись file.blocked — одной транзакцией
   * (Т17.04, Т17.15, Т17.24). Не записалось — файл остаётся на проверке. false — он уже проверен или удалён.
   */
  block(id: string, threat: FileThreat, threatName: string | null): Promise<boolean>;
  /** Состояния файлов — серверу чата, пока ответ ждёт проверки. */
  statesOf(ids: readonly string[]): Promise<Map<string, FileState>>;
  /**
   * Состояния файлов глазами человека — для ленты чата, одним запросом: кому карточка файла открыта (get), тому и состояние.
   * Остальных id в ответе нет.
   */
  statesFor(actor: JournalActor, ids: readonly string[]): Promise<Map<string, FileState>>;
  /**
   * Какие из этих файлов личные и не удалены: на их месте в открытом чате остальные видят «здесь личный файл» (Т05.32). И открытые
   * через «поделиться»: читателям чата они не открываются (5.26), а кому открыты, видно по statesFor.
   */
  personalOf(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Какие из этих файлов — личные файлы самого человека сейчас (5.26). */
  ownPersonal(actor: JournalActor, ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** О каких из этих файлов автора ещё надо спросить, личные ли они (5.15). */
  asks(actor: JournalActor, ids: readonly string[]): Promise<ReadonlySet<string>>;
  /**
   * Ответ автора «личное или рабочее» сразу на все файлы сообщения (5.15; Т16.26, Т16.45). «Личное» только запоминается.
   * «Рабочее»: та же вещь перестаёт быть личной по происхождению, видимость «личное» остаётся — коллегам файл закрыт, компании
   * нет (Т08.30). Обратно не меняется. Хоть один не ждёт ответа — answered, и ни один не меняется; чужой или нет такого — not-found.
   */
  answerOrigin(actor: JournalActor, ids: readonly string[], answer: OriginAnswer): Promise<FileResult<void>>;
  /** id пойманных: их байты лежат в папке карантина. */
  quarantinedIds(): Promise<string[]>;
  /**
   * Карточка файла. Не видит — not-found; видит только названием (public без доступа) — forbidden. Пойманный — только
   * автору и только карточка (state quarantined): байтов не получает никто.
   */
  get(actor: JournalActor, id: string): Promise<FileResult<StoredFile>>;
  /** Файл и ключ байтов — для отдачи; права как у get. Журнала здесь нет: его пишет recordDownload. */
  access(actor: JournalActor, id: string): Promise<FileResult<FileAccess>>;
  /**
   * Извлечённый текст файла (карточка 5.6, для читалки #279). Право и хранилище — как у access, журнал file.downloaded —
   * до выдачи текста. Текста нет (pending, none) — отдавать нечего, и записи нет.
   */
  text(actor: JournalActor, id: string): Promise<FileResult<FileText>>;
  /** Запись «скачан или показан»; не записалось — ошибка, байты не отдаются. */
  recordDownload(actor: JournalActor, file: StoredFile): Promise<void>;
  /** Удалить: автор или Мастер (личный — только автор). Файл пропадает у всех, байты остаются (стирание — этап 10). */
  remove(actor: JournalActor, id: string): Promise<FileResult<void>>;
  /**
   * Файлы этого чата, которые человек открывает: для вложения в сообщение (withFresh — и свои на проверке, Т17.14) и для
   * запроса к модели (только проверенные). Остальных id в ответе нет — почему, не различается.
   */
  ofChat(actor: JournalActor, chatId: string, ids: readonly string[], withFresh?: boolean): Promise<Map<string, FileAccess>>;
  /**
   * Поставить тип файлам, загруженным до 5.10: один раз, фоном. Личный архив ждёт отпирания хранилища: его тип виден только
   * по имени. Возвращает, скольким поставлен.
   */
  typeOld(signal?: AbortSignal): Promise<number>;
  /**
   * Что известно о тексте этих файлов чата (5.20): закрытый, удалённый и непроверенный в ответ не входят, как в ofChat.
   * Личное заперто — pending.
   */
  textInfo(actor: JournalActor, chatId: string, ids: readonly string[]): Promise<Map<string, FileTextInfo>>;
  /** Весь текст файла чата для запроса к модели; права — как у textInfo. Текста нет, ждёт разбора, личное заперто — null. */
  modelText(actor: JournalActor, chatId: string, id: string): Promise<string | null>;
  /** Сколько байтов занимают все файлы установки. */
  usedBytes(): Promise<number>;
  /** id всех файлов, и удалённых тоже: для уборки. */
  allIds(): Promise<string[]>;
  /** id файлов, байты которых идут в копию: без пойманных и без тех, что ещё на проверке (дойдут со следующей). */
  backupIds(): Promise<string[]>;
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
  /** Ключ файла, который автор назвал рабочим (5.15). */
  plainKey: Buffer | null;
  ask: boolean;
  canMakePersonal: boolean;
  titleForAll: boolean;
  /** Открывает как вещь. */
  open: boolean;
  /** Читает: открывает как вещь, читает чат, к которому файл приложен (5.15), или видит ответ, под которым он стоит (6.67). */
  reads: boolean;
  /** Чат и ответ готового файла, который человек видит только под ответом (6.67); иначе пусто. */
  answerChatId: string | null;
  answerId: string | null;
  named: boolean;
  /** Свой пойманный файл: видна только карточка. */
  caught: boolean;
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

/** id файлов, чьи байты есть в копии, — без журнала и ключей: команде restore после подъёма базы. */
export async function listFileIds(q: pg.Pool | pg.PoolClient): Promise<string[]> {
  const r = await q.query<{ id: string }>(`SELECT "id" FROM "file" WHERE "state" = 'ready' ORDER BY "id"`);
  return r.rows.map((x) => x.id);
}

/** Отказ вещи словами файла; прочие причины у загрузки файла не бывают. */
function placeError(error: ThingError): FileError {
  if (error === 'upload-forbidden' || error === 'bad-visibility' || error === 'bad-category' || error === 'forbidden') return error;
  throw new Error(`файл: неожиданный отказ ${error}`);
}

/** Замок учёта места: две загрузки разом не проходят общий предел обе. */
export const SPACE_LOCK = 1_797_300_001;

/** Сколько байтов занимают файлы установки; карантин не считается (5.8). */
export async function usedBytes(q: pg.Pool | pg.PoolClient): Promise<number> {
  const r = await q.query<{ n: string }>('SELECT coalesce(sum("sizeBytes"), 0)::text AS n FROM "file" WHERE "state" <> \'quarantined\'');
  return Number(r.rows[0]?.n ?? 0);
}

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

  /** Чат, в который человек пишет: только свой (как сообщения, 3.1). */
  async function ownChat(q: pg.Pool | pg.PoolClient, actor: JournalActor, chatId: string, lock = false): Promise<{ id: string; personal: boolean; system: boolean; archived: boolean } | null> {
    if (!isUuid(chatId) || !isUuid(actor.id)) return null;
    const r = await q.query<{ id: string; personal: boolean; system: boolean; archived: boolean }>(
      `SELECT c."id", c."personal", t."system", c."archivedAt" IS NOT NULL AS "archived" FROM "chat" c JOIN "thing" t ON t."id" = c."id"
        WHERE c."id" = $1 AND c."ownerId" = $2 AND t."deletedAt" IS NULL${lock ? ' FOR SHARE OF c, t' : ''}`,
      [chatId, actor.id],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Рабочий файл открыт вместе с историей: он приложен к чату, который был личным и открыт автором, и человек читает эту
   * переписку с места, где файл появился (решение #290, п. 4). Личный файл и файл без ответа остаются закрытыми (Т05.32, Т16.52), и
   * открытый через «поделиться» — тоже: в предупреждении названы только человек и Мастер (5.26, решение #395 8004516974).
   */
  const WITH_CHAT = `(f."source" <> 'agent' AND NOT t."personalOrigin" AND f."sealedKey" IS NULL AND t."deletedAt" IS NULL AND f."state" = 'ready' AND EXISTS (
    SELECT 1 FROM "chat" hc JOIN "thing" ht ON ht."id" = hc."id"
     WHERE hc."id" = f."chatId" AND hc."personal" AND NOT ht."personalOrigin" AND ht."deletedAt" IS NULL AND ${readsTranscript('hc', 'ht', '$1', '$2')}
       AND t."createdAt" > coalesce((SELECT hm."createdAt" FROM "chat_message" hm WHERE hm."chatId" = hc."id" AND hm."seq" < ${historyFrom('hc', '$1')} ORDER BY hm."seq" DESC LIMIT 1), '-infinity')))`;

  /** Готовый файл агента виден вместе с ответом (6.67, Т16.64). */
  const WITH_ANSWER = `(t."deletedAt" IS NULL AND ${readsAnswerOf('t', '$1', '$2')})`;

  /** Строки файлов, которые человек видит; open — открывает целиком. $1 — человек, $2 — Мастер ли он, $3 — id. */
  async function rows(q: pg.Pool | pg.PoolClient, viewerId: string, ids: readonly string[], lock = false): Promise<FileRow[]> {
    const known = ids.filter(isUuid);
    if (known.length === 0 || !isUuid(viewerId)) return [];
    const r = await q.query<FileRow>(
      `SELECT t."id", t."title", t."authorId", f."source", f."sizeBytes", f."mime", f."state", t."personalOrigin" AS "personal",
              t."createdAt", f."sealedKey", ${sealedName('t', 'f')} AS "nameSealed", f."plainKey", ${opens('t', '$1', '$2')} AS "open",
              (${opens('t', '$1', '$2')} OR ${WITH_CHAT} OR ${WITH_ANSWER}) AS "reads", ${titleVisible('t')} AS "named", f."answerId",
              (SELECT am."chatId" FROM "chat_message" am WHERE am."id" = f."answerId") AS "answerChatId", (f."originAnswer" = 'ask' AND t."authorId" = $1) IS TRUE AS "ask",
              (t."authorId" = $1 AND (${sharedPersonal('t', 'f')} OR t."titleOpen")) AS "canMakePersonal",
              (t."authorId" = $1 AND f."sealedKey" IS NOT NULL AND ${titleVisible('t')}) AS "titleForAll",
              (SELECT ct."id" FROM "thing" ct WHERE ct."id" = f."chatId" AND ${opens('ct', '$1', '$2')}) AS "chatId",
              (t."authorId" = $1 AND f."state" = 'quarantined' AND t."deletedAt" IS NULL) AS "caught"
         FROM "file" f JOIN "thing" t ON t."id" = f."id"
        WHERE f."id" = ANY($3::uuid[]) AND (${opens('t', '$1', '$2')} OR ${WITH_CHAT} OR ${WITH_ANSWER} OR ${titleVisible('t')}
                OR (t."authorId" = $1 AND f."state" = 'quarantined' AND t."deletedAt" IS NULL))${lock ? ' FOR UPDATE OF t' : ''}`,
      [viewerId, await isMaster(q, viewerId), known],
    );
    // Закрыт ответ — закрыт и файл под ним; раскрыл спросивший — открылся (Т16.64).
    const below = r.rows.filter((x) => x.reads && !x.open && x.answerId !== null);
    if (below.length === 0) return r.rows;
    const shut = await closedToReader(q, viewerId, [...new Set(below.map((x) => x.answerChatId as string))]);
    const closed = new Set(below.filter((x) => shut.get(x.answerChatId as string)?.has(x.answerId as string)).map((x) => x.id));
    return r.rows.filter((x) => !closed.has(x.id) || x.named).map((x) => (closed.has(x.id) ? { ...x, reads: false } : x));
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
    ask: r.ask,
    canMakePersonal: r.canMakePersonal,
    titleForAll: r.titleForAll,
    createdAt: r.createdAt,
  });

  async function namesOf(viewerId: string, list: readonly FileRow[]): Promise<Map<string, string>> {
    // Зашифрованное имя есть только у личного по происхождению, а его открывает только автор: ключ — смотрящего.
    return openSealedNames(keys, viewerId, list.flatMap((r) => (r.nameSealed !== null ? [{ id: r.id, sealed: r.nameSealed }] : [])));
  }

  /** Одна видимая строка: нет — not-found; только название, а для правки (lock) и только чтение с чатом — forbidden. */
  async function one(q: pg.Pool | pg.PoolClient, actor: JournalActor, id: string, lock = false): Promise<FileResult<FileRow>> {
    const [row] = await rows(q, actor.id, [id], lock);
    if (!row || row.caught) return { ok: false, error: 'not-found' };
    return (lock ? row.open : row.reads) ? { ok: true, value: row } : { ok: false, error: 'forbidden' };
  }

  /** Файлы чата, которые человек открывает и которые прошли проверку. */
  async function inChat(actor: JournalActor, chatId: string, ids: readonly string[], withFresh = false): Promise<FileRow[]> {
    const wanted = [...new Set(ids.map((x) => x.toLowerCase()))];
    return (await rows(pool, actor.id, wanted)).filter((r) => r.open && (r.state === 'ready' || (withFresh && r.state === 'checking')) && r.chatId === chatId.toLowerCase());
  }

  /** Ключи личных из этих файлов. Открытый через «поделиться» может быть не смотрящего: ключ — автора (5.26). */
  async function authorKeys(list: readonly FileRow[]): Promise<Map<string, Buffer>> {
    const sealed = list.filter((r) => r.sealedKey !== null);
    const keyOf = new Map<string, Buffer>();
    for (const authorId of new Set(sealed.map((r) => r.authorId))) {
      if (!keys) throw new KeysUnavailableError('не подключено');
      const his = sealed.filter((r) => r.authorId === authorId);
      const opened = await keys.decryptPersonalMany(authorId, his.map((r) => new Uint8Array(r.sealedKey as Buffer)));
      his.forEach((r, i) => keyOf.set(r.id, Buffer.from(opened[i] as Uint8Array)));
    }
    return keyOf;
  }

  /** Ключи личных из этих файлов; заперто — null. */
  async function fileKeys(list: readonly FileRow[]): Promise<Map<string, Buffer> | null> {
    try {
      return await authorKeys(list);
    } catch (err) {
      if (!vaultShut(err)) throw err;
      return null;
    }
  }

  async function record(action: 'file.uploaded' | 'file.downloaded' | 'file.deleted', actor: JournalActor, file: Omit<StoredFile, 'createdAt' | 'state' | 'ask' | 'canMakePersonal' | 'titleForAll'>, bornPersonal: boolean): Promise<void> {
    // Имя — только у рабочего: личное по происхождению закрыто и от Мастера, который читает журнал (Т08.22, как название чата), а
    // журнал переживёт возврат «личного» — поэтому имени в нём нет, и пока файл открыт другим (5.40).
    const change: Record<string, FieldChange> = { mime: { after: file.mime }, sizeBytes: { after: file.sizeBytes } };
    if (!bornPersonal) change['title'] = { after: file.name };
    await journal.record({
      action,
      person: person(actor),
      object: { type: 'thing', id: file.id },
      change,
      ...(file.chatId !== null ? { place: { chatId: file.chatId } } : {}),
    });
  }

  /** Запись файла, загруженного прямо в базу: место — по тем же правилам, что у вещи без байтов (things.ts). */
  async function registerInBase(client: pg.PoolClient, actor: JournalActor, ticket: UploadTicket, stored: { readonly sizeBytes: number; readonly mime: string }): Promise<FileResult<StoredFile>> {
    const placed = await placeThing(client, actor.id, 'file', ticket.place ?? {});
    if (!placed.ok) return { ok: false, error: placeError(placed.error) };
    const { type, subtype } = await typeOfFile(client, stored.mime, ticket.name);
    const t = await client.query<{ createdAt: Date }>(
      `INSERT INTO "thing" ("id", "kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin", "visibilityFrom")
       VALUES ($1, 'file', $2, $3, $5, $6, $4, false, $7) RETURNING "createdAt"`,
      [ticket.id, ticket.name, actor.id, placed.value.visibility, type, subtype, placed.value.visibilityFrom],
    );
    const createdAt = t.rows[0]?.createdAt;
    if (createdAt === undefined) throw new Error('файл: база не вернула запись');
    await client.query('INSERT INTO "thing_category" ("thingId", "categoryId") SELECT $1, unnest($2::uuid[])', [ticket.id, placed.value.categoryIds]);
    await client.query(`INSERT INTO "file" ("id", "source", "sizeBytes", "mime", "formatVersion", "typedAt") VALUES ($1, 'base-upload', $2, $3, $4, now())`, [
      ticket.id,
      stored.sizeBytes,
      stored.mime,
      FILE_FORMAT_VERSION,
    ]);
    const file: StoredFile = {
      id: ticket.id,
      name: ticket.name,
      authorId: actor.id,
      source: 'base-upload',
      chatId: null,
      sizeBytes: stored.sizeBytes,
      mime: stored.mime,
      state: 'checking',
      personal: false,
      ask: false,
      canMakePersonal: false,
      titleForAll: false,
      createdAt,
    };
    await record('file.uploaded', actor, file, false);
    return { ok: true, value: file };
  }

  return {
    async beginUpload(actor, chatId, rawName) {
      const chat = await ownChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      if (chat.system) return { ok: false, error: 'files-not-here' };
      // Начатую загрузку архив не обрывает (6.118).
      if (chat.archived) return { ok: false, error: 'archived' };
      const name = cleanFileName(rawName);
      if (name === null) return { ok: false, error: 'bad-name' };
      const id = randomUUID();
      if (!chat.personal) return { ok: true, value: { id, chatId: chat.id, place: null, name, key: null, sealedKey: null, nameSealed: null } };
      if (!keys) throw new KeysUnavailableError('не подключено');
      const key = randomBytes(32);
      const sealedKey = Buffer.from(await keys.encryptPersonal(actor.id, new Uint8Array(key)));
      const nameSealed = Buffer.from(await keys.encryptPersonal(actor.id, new Uint8Array(Buffer.from(JSON.stringify(name), 'utf8'))));
      return { ok: true, value: { id, chatId: chat.id, place: null, name, key, sealedKey, nameSealed } };
    },

    async beginBaseUpload(actor, rawName, place) {
      if (!isUuid(actor.id)) return { ok: false, error: 'not-found' };
      const name = cleanFileName(rawName);
      if (name === null) return { ok: false, error: 'bad-name' };
      const placed = await inTransaction((client) => placeThing(client, actor.id, 'file', place));
      if (!placed.ok) return { ok: false, error: placeError(placed.error) };
      return { ok: true, value: { id: randomUUID(), chatId: null, place, name, key: null, sealedKey: null, nameSealed: null } };
    },

    async register(actor, ticket, stored) {
      return inTransaction(async (client): Promise<FileResult<StoredFile>> => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [SPACE_LOCK]);
        if ((await usedBytes(client)) + stored.sizeBytes > FILE_LIMITS.totalMax) return { ok: false, error: 'no-space' };
        if (ticket.chatId === null) return registerInBase(client, actor, ticket, stored);
        const chat = await ownChat(client, actor, ticket.chatId, true);
        // Чат не меняет вида (личный или нет); если разошлось с выданным разрешением, байты записаны не так.
        if (!chat || chat.personal !== (ticket.key !== null)) return { ok: false, error: 'not-found' };
        // У личного подтип в базу не пишется: он назвал бы содержимое. Автору его показывает имя (types.ts).
        const { type, subtype } = chat.personal ? { type: fileTypeOf(stored.mime, ticket.name), subtype: null } : await typeOfFile(client, stored.mime, ticket.name);
        const t = await client.query<{ createdAt: Date }>(
          `INSERT INTO "thing" ("id", "kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin", "visibilityFrom")
           SELECT $1, 'file', $2, $3, $6, $7, c."visibility", $4, c."visibilityFrom" FROM "thing" c WHERE c."id" = $5 RETURNING "createdAt"`,
          [ticket.id, chat.personal ? SEALED_FILE_NAME : ticket.name, actor.id, chat.personal, chat.id, type, subtype],
        );
        const createdAt = t.rows[0]?.createdAt;
        if (createdAt === undefined) throw new Error('файл: база не вернула запись');
        if (!chat.personal) {
          await client.query('INSERT INTO "thing_category" ("thingId", "categoryId") SELECT $1, "categoryId" FROM "thing_category" WHERE "thingId" = $2', [ticket.id, chat.id]);
          await client.query('INSERT INTO "thing_access" ("thingId", "userId") SELECT $1, "userId" FROM "thing_access" WHERE "thingId" = $2', [ticket.id, chat.id]);
        }
        await client.query(
          // Загруженное в личный чат: рабочее оно или нет, происхождение и тип не говорят — спросим (Т16.45).
          `INSERT INTO "file" ("id", "chatId", "source", "sizeBytes", "mime", "sealedKey", "nameSealed", "formatVersion", "typedAt", "originAnswer")
           VALUES ($1, $2, 'chat-upload', $3, $4, $5, $6, $7, now(), $8)`,
          [ticket.id, chat.id, stored.sizeBytes, stored.mime, ticket.sealedKey, ticket.nameSealed, FILE_FORMAT_VERSION, chat.personal ? 'ask' : null],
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
          ask: chat.personal,
          canMakePersonal: false,
          titleForAll: false,
          createdAt,
        };
        await record('file.uploaded', actor, file, ticket.sealedKey !== null);
        return { ok: true, value: file };
      });
    },

    async unchecked(limit, skip = []) {
      const r = await pool.query<UncheckedFile>(
        // Открытый через «поделиться» заперт тем же ключом, что личный: без него его не прочитать.
        `SELECT f."id", (t."personalOrigin" OR f."sealedKey" IS NOT NULL) AS "personal", f."state" = 'checking' AS "fresh", t."createdAt"
           FROM "file" f JOIN "thing" t ON t."id" = f."id"
          WHERE f."checkedAt" IS NULL AND f."state" <> 'quarantined' AND t."deletedAt" IS NULL AND NOT (f."id" = ANY($2::uuid[]))
          ORDER BY f."state" = 'checking' DESC, t."createdAt", f."id" LIMIT $1`,
        [limit, skip],
      );
      return r.rows;
    },

    async toCheck(id) {
      const r = await pool.query<{ title: string; authorId: string; personal: boolean; sizeBytes: string; sealedKey: Buffer | null; nameSealed: Buffer | null; plainKey: Buffer | null }>(
        `SELECT t."title", t."authorId", t."personalOrigin" AS "personal", f."sizeBytes", f."sealedKey", f."nameSealed", f."plainKey"
           FROM "file" f JOIN "thing" t ON t."id" = f."id"
          WHERE f."id" = $1 AND f."checkedAt" IS NULL AND f."state" <> 'quarantined' AND t."deletedAt" IS NULL`,
        [id],
      );
      const row = r.rows[0];
      if (!row) return null;
      const base = { id, personal: row.personal, sizeBytes: Number(row.sizeBytes) };
      if (row.sealedKey === null || row.nameSealed === null) return { ...base, name: row.title, key: row.plainKey };
      if (!keys) throw new KeysUnavailableError('не подключено');
      const [key, name] = await keys.decryptPersonalMany(row.authorId, [new Uint8Array(row.sealedKey), new Uint8Array(row.nameSealed)]);
      return { ...base, name: String(JSON.parse(Buffer.from(name as Uint8Array).toString('utf8'))), key: Buffer.from(key as Uint8Array) };
    },

    async pass(id) {
      const r = await pool.query<{ chatId: string | null; messageId: string | null }>(
        `UPDATE "file" f SET "state" = 'ready', "checkedAt" = now() WHERE f."id" = $1 AND f."checkedAt" IS NULL AND f."state" <> 'quarantined'
         RETURNING f."answerId" AS "messageId", (SELECT m."chatId" FROM "chat_message" m WHERE m."id" = f."answerId") AS "chatId"`,
        [id],
      );
      const { chatId = null, messageId = null } = r.rows[0] ?? {};
      return chatId === null || messageId === null ? null : { chatId, messageId };
    },

    async lost(id) {
      await pool.query(`UPDATE "file" SET "state" = 'ready' WHERE "id" = $1 AND "state" = 'checking'`, [id]);
    },

    async block(id, threat, threatName) {
      return inTransaction(async (client) => {
        const r = await client.query<{ authorId: string; email: string; title: string; personal: boolean; bornPersonal: boolean; chatId: string | null; sizeBytes: string; mime: string }>(
          `SELECT t."authorId", u."email", t."title", t."personalOrigin" AS "personal", f."sealedKey" IS NOT NULL AS "bornPersonal", f."chatId", f."sizeBytes", f."mime"
             FROM "file" f JOIN "thing" t ON t."id" = f."id" JOIN "user" u ON u."id" = t."authorId"
            WHERE f."id" = $1 AND f."checkedAt" IS NULL AND f."state" <> 'quarantined' AND t."deletedAt" IS NULL FOR UPDATE OF t, f`,
          [id],
        );
        const row = r.rows[0];
        if (!row) return false;
        // Из личного наружу — только кто, когда, вид угрозы, тип и размер (Т17.02, Т17.19): ни имени, ни чата, ни сигнатуры.
        const signature = row.personal || threatName === null ? null : threatName.slice(0, 200);
        const at = (
          await client.query<{ at: Date }>(
            `UPDATE "file" SET "state" = 'quarantined', "checkedAt" = now(), "threat" = $2, "threatName" = $3 WHERE "id" = $1 RETURNING "checkedAt" AS "at"`,
            [id, threat, signature],
          )
        ).rows[0]?.at as Date;
        const sizeBytes = Number(row.sizeBytes);
        const params = {
          personId: row.authorId,
          email: row.email,
          at: at.toISOString(),
          threat,
          mime: row.mime,
          sizeBytes,
          personal: row.personal,
          ...(row.personal ? {} : { name: row.title, chatId: row.chatId }),
        };
        for (const to of await securityRecipients(client)) await notifySystem(client, journal, to, 'security.file-blocked', params, { key: `file-blocked:${id}`, within: 'ever' });
        await journal.record({
          action: 'file.blocked',
          person: { id: row.authorId, label: row.email },
          via: { kind: 'system', id: 'system' },
          object: { type: 'thing', id },
          change: {
            threat: { after: threat },
            ...(signature === null ? {} : { 'threat-name': { after: signature } }),
            mime: { after: row.mime },
            sizeBytes: { after: sizeBytes },
            // Имя открытого через «поделиться» — в уведомлении, но не в журнале (5.40).
            ...(row.bornPersonal ? {} : { title: { after: row.title } }),
          },
          ...(row.chatId !== null && !row.personal ? { place: { chatId: row.chatId } } : {}),
        });
        return true;
      });
    },

    async statesOf(ids) {
      const known = ids.filter(isUuid);
      if (known.length === 0) return new Map();
      const r = await pool.query<{ id: string; state: FileState }>('SELECT "id", "state" FROM "file" WHERE "id" = ANY($1::uuid[])', [known]);
      return new Map(r.rows.map((x) => [x.id, x.state]));
    },

    async statesFor(actor, ids) {
      return new Map((await rows(pool, actor.id, [...new Set(ids)])).filter((r) => r.reads || r.caught).map((r) => [r.id, r.state]));
    },

    async personalOf(ids) {
      const known = ids.filter(isUuid);
      if (known.length === 0) return new Set();
      const r = await pool.query<{ id: string }>(`SELECT t."id" FROM "thing" t JOIN "file" f ON f."id" = t."id" WHERE t."id" = ANY($1::uuid[]) AND (t."personalOrigin" OR f."sealedKey" IS NOT NULL) AND t."deletedAt" IS NULL`, [known]);
      return new Set(r.rows.map((x) => x.id));
    },

    async ownPersonal(actor, ids) {
      return new Set((await rows(pool, actor.id, [...new Set(ids)])).filter((r) => r.personal && r.authorId === actor.id).map((r) => r.id));
    },

    async asks(actor, ids) {
      return new Set((await rows(pool, actor.id, [...new Set(ids)])).filter((r) => r.open && r.ask).map((r) => r.id));
    },

    async answerOrigin(actor, ids, answer) {
      const wanted = [...new Set(ids.map((x) => x.toLowerCase()))].sort();
      const NOT_FOUND = { ok: false, error: 'not-found' } as const;
      const mine = (await rows(pool, actor.id, wanted)).filter((r) => r.open && r.authorId === actor.id && r.source === 'chat-upload');
      if (wanted.length === 0 || mine.length !== wanted.length) return NOT_FOUND;
      if (mine.some((r) => !r.ask)) return { ok: false, error: 'answered' };
      // Ключи и имена — до транзакции: хранилище заперто — ничего не меняется.
      const opened = new Map<string, { key: Buffer; name: string }>();
      if (answer === 'work') {
        const names = await namesOf(actor.id, mine);
        if (!keys) throw new KeysUnavailableError('не подключено');
        const plain = await keys.decryptPersonalMany(actor.id, mine.map((r) => new Uint8Array(r.sealedKey as Buffer)));
        mine.forEach((r, i) => opened.set(r.id, { key: Buffer.from(plain[i] as Uint8Array), name: names.get(r.id) as string }));
      }
      return inTransaction(async (client): Promise<FileResult<void>> => {
        await lockAccess(client, 'use');
        const r = await client.query<{ id: string; mime: string }>(
          `SELECT f."id", f."mime" FROM "file" f JOIN "thing" t ON t."id" = f."id"
            WHERE f."id" = ANY($1::uuid[]) AND f."originAnswer" = 'ask' AND f."state" <> 'quarantined' AND t."deletedAt" IS NULL ORDER BY f."id" FOR UPDATE OF t, f`,
          [wanted],
        );
        if (r.rows.length !== wanted.length) return { ok: false, error: 'answered' };
        const access = await loadAccess(client, actor.id);
        const tree = await loadTree(client, access);
        // Компания получает файл с категориями, которые роль человека ставит загруженному (Т11.18).
        const categoryIds = answer === 'work' ? await uploadCategories(client, access) : [];
        // И видимость — та же, что у загруженного прямо в базу: решают категории (Т16.39, 5.41).
        const place = placedVisibility(tree, categoryIds);
        for (const f of r.rows) {
          await client.query('UPDATE "file" SET "originAnswer" = $2 WHERE "id" = $1', [f.id, answer]);
          const own = opened.get(f.id);
          if (own !== undefined) {
            const { type, subtype } = await typeOfFile(client, f.mime, own.name);
            await client.query('UPDATE "file" SET "plainKey" = $2, "sealedKey" = NULL, "nameSealed" = NULL WHERE "id" = $1', [f.id, own.key]);
            await client.query(
              `UPDATE "thing" SET "personalOrigin" = false, "visibility" = $5, "visibilityFrom" = $6, "title" = $2, "type" = $3, "subtype" = $4 WHERE "id" = $1`,
              [f.id, own.name, type, subtype, place.visibility, place.visibilityFrom],
            );
            await setCategories(client, f.id, categoryIds);
            // Текст лежал шифротекстом: его извлекут заново, уже для общего поиска.
            await client.query('DELETE FROM "file_text" WHERE "id" = $1', [f.id]);
          }
          await journal.record({
            action: 'file.origin-answered',
            person: person(actor),
            object: { type: 'thing', id: f.id },
            change: { origin: { after: answer }, ...(own !== undefined ? { categories: { after: journalNames(tree, categoryIds) } } : {}) },
          });
        }
        return { ok: true, value: undefined };
      });
    },

    async quarantinedIds() {
      return (await pool.query<{ id: string }>(`SELECT "id" FROM "file" WHERE "state" = 'quarantined' ORDER BY "id"`)).rows.map((x) => x.id);
    },

    async get(actor, id) {
      const [row] = await rows(pool, actor.id, [id]);
      if (!row) return { ok: false, error: 'not-found' };
      if (!row.reads && !row.caught) return { ok: false, error: 'forbidden' };
      return { ok: true, value: toFile(row, (await namesOf(actor.id, [row])).get(row.id) ?? row.title) };
    },

    async access(actor, id) {
      const r = await one(pool, actor, id);
      if (!r.ok) return r;
      const row = r.value;
      const file = toFile(row, (await namesOf(actor.id, [row])).get(row.id) ?? row.title);
      if (row.sealedKey === null) return { ok: true, value: { file, key: row.plainKey } };
      if (!keys) throw new KeysUnavailableError('не подключено');
      return { ok: true, value: { file, key: Buffer.from(await keys.decryptPersonal(row.authorId, new Uint8Array(row.sealedKey))) } };
    },

    async text(actor, id) {
      const r = await one(pool, actor, id);
      if (!r.ok) return r;
      const row = r.value;
      // Ключ — до чтения состояния: при запертом хранилище о личном файле не говорится ничего, как у содержимого.
      let key: Buffer | null = null;
      if (row.sealedKey !== null) {
        if (!keys) throw new KeysUnavailableError('не подключено');
        key = Buffer.from(await keys.decryptPersonal(row.authorId, new Uint8Array(row.sealedKey)));
      }
      const x = (
        await pool.query<{ state: FileTextState; text: string | null; textSealed: Buffer | null; why: NoTextReason | null }>(
          'SELECT "state", "text", "textSealed", "why" FROM "file_text" WHERE "id" = $1',
          [row.id],
        )
      ).rows[0];
      if (x === undefined) return { ok: true, value: { state: 'pending', text: null, why: null } };
      const text = x.textSealed !== null && key !== null ? openText(x.textSealed, key, row.id) : x.text;
      if (text === null) return { ok: true, value: { state: 'none', text: null, why: x.why } };
      await record('file.downloaded', actor, toFile(row, row.title), row.sealedKey !== null);
      return { ok: true, value: { state: x.state, text, why: null } };
    },

    async recordDownload(actor, file) {
      const r = await pool.query<{ work: boolean }>('SELECT "sealedKey" IS NULL AS "work" FROM "file" WHERE "id" = $1', [file.id]);
      await record('file.downloaded', actor, file, r.rows[0]?.work !== true);
    },

    async remove(actor, id) {
      return inTransaction(async (client): Promise<FileResult<void>> => {
        const r = await one(client, actor, id, true);
        if (!r.ok) return r;
        const row = r.value;
        if (row.authorId !== actor.id && !(await isMaster(client, actor.id))) return { ok: false, error: 'forbidden' };
        await client.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [row.id]);
        // Имя личного для журнала не нужно, поэтому удалить его можно и при запертом хранилище.
        await record('file.deleted', actor, toFile(row, row.title), row.sealedKey !== null);
        return { ok: true, value: undefined };
      });
    },

    async textInfo(actor, chatId, ids) {
      const list = await inChat(actor, chatId, ids);
      const known = await textInfos(pool, list.map((r) => r.id));
      // Текст есть, но личное заперто: модели его не отдать.
      const shut = list.some((r) => r.sealedKey !== null && known.has(r.id)) && (await fileKeys(list)) === null;
      return new Map(list.map((r) => [r.id, shut && r.sealedKey !== null ? PENDING_TEXT : (known.get(r.id) ?? PENDING_TEXT)]));
    },

    async modelText(actor, chatId, id) {
      const list = await inChat(actor, chatId, [id]);
      const row = list[0];
      const opened = row === undefined ? null : await fileKeys(list);
      return row === undefined || opened === null ? null : wholeText(pool, row.id, opened.get(row.id) ?? null);
    },

    async ofChat(actor, chatId, ids, withFresh = false) {
      const list = await inChat(actor, chatId, ids, withFresh);
      const names = await namesOf(actor.id, list);
      const keyOf = await authorKeys(list);
      return new Map(list.map((r) => [r.id, { file: toFile(r, names.get(r.id) ?? r.title), key: keyOf.get(r.id) ?? r.plainKey }]));
    },

    async typeOld(signal) {
      let after: string | null = null;
      let done = 0;
      while (signal?.aborted !== true) {
        const r: pg.QueryResult<{ id: string; title: string; authorId: string; mime: string; nameSealed: Buffer | null; text: string | null }> = await pool.query(
          `SELECT f."id", t."title", t."authorId", f."mime", f."nameSealed", left(x."text", 2000) AS "text"
             FROM "file" f JOIN "thing" t ON t."id" = f."id" LEFT JOIN "file_text" x ON x."id" = f."id"
            WHERE f."typedAt" IS NULL AND ($1::uuid IS NULL OR f."id" > $1::uuid) ORDER BY f."id" LIMIT 200`,
          [after],
        );
        for (const row of r.rows) {
          let type;
          let subtype: string | null = null;
          if (row.nameSealed === null) ({ type, subtype } = await typeOfFile(pool, row.mime, row.title, row.text));
          else {
            let name = '';
            if (typeNeedsName(row.mime)) {
              try {
                name = (await openSealedNames(keys, row.authorId, [{ id: row.id, sealed: row.nameSealed }])).get(row.id) ?? '';
              } catch (err) {
                if (!vaultShut(err)) throw err;
                continue;
              }
            }
            type = fileTypeOf(row.mime, name);
          }
          await pool.query(
            `WITH f AS (UPDATE "file" SET "typedAt" = now() WHERE "id" = $1 AND "typedAt" IS NULL RETURNING "id")
             UPDATE "thing" t SET "type" = $2, "subtype" = $3 FROM f WHERE t."id" = f."id"`,
            [row.id, type, subtype],
          );
          done += 1;
        }
        if (r.rows.length < 200) break;
        after = r.rows[r.rows.length - 1]?.id ?? null;
      }
      return done;
    },

    usedBytes: () => usedBytes(pool),
    async allIds() {
      return (await pool.query<{ id: string }>('SELECT "id" FROM "file" ORDER BY "id"')).rows.map((x) => x.id);
    },
    backupIds: () => listFileIds(pool),
  };
}
