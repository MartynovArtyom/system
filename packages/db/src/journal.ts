// Журнал действий (карточка 2.2; Т13.01–Т13.04, Т13.07, Т13.10, Т13.18, Т13.19, Н.10).
// Отдельная база журнала (по умолчанию system_journal) в том же сервере PostgreSQL, свои миграции
// (packages/db/journal-migrations). Приложение пишет и читает под своей учётной записью: ей выданы только
// INSERT и SELECT; UPDATE, DELETE и TRUNCATE отклоняет само хранилище (права роли и триггер — и владельцу тоже).
// Наружу — интерфейс Journal: одна операция «записать», чтение только по праву (проверка здесь, в ядре, Т11.03).
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runner } from 'node-pg-migrate';
import { toPoolConfig, type DatabaseConfig } from './config.js';
import { createRemovalStore, type RemovalStore } from './removals.js';

/** Миграции базы журнала: packages/db/journal-migrations. */
export const JOURNAL_MIGRATIONS_DIR = fileURLToPath(new URL('../journal-migrations/', import.meta.url));

/** Имя базы журнала по умолчанию. */
export const JOURNAL_DATABASE = 'system_journal';
/** Учётная запись приложения в базе журнала, если её не дали снаружи (JOURNAL_DATABASE_URL). */
export const JOURNAL_APP_ROLE = 'system_journal_app';

/**
 * Виды действий, которые уже есть в Системе (список этапа 2, #74, правка тимлида 7680255927).
 * Новый вид добавляется сюда вместе с самим действием.
 */
export const JOURNAL_ACTIONS = [
  'install.completed',
  'auth.sign-in',
  'auth.sign-out',
  'auth.sign-in-failed',
  'invite.created',
  'invite.accepted',
  'settings.changed',
  'auth.recovered',
  'install.recovery-code-reissued',
  'auth.recovery-code-revoked',
  'auth.password-changed',
  'llm-connection.created',
  'llm-connection.deleted',
  'llm-connection.default-model-changed',
  'llm-connection.role-changed',
  'llm-connection.limit-changed',
  'llm-connection.shared',
  'llm-connection.unshared',
  'llm-connection.person-limit-changed',
  'llm-price.changed',
  'llm-price.deleted',
  'thing.created',
  'chat.model-changed',
  'chat.opened',
  'chat.task-edited',
  'chat.archived',
  'chat.unarchived',
  'agent.changed',
  'thing.changed',
  'thing.access-granted',
  'thing.access-revoked',
  'access.requested',
  'access.denied',
  'category.created',
  'category.changed',
  'category.deleted',
  'category.right-granted',
  'category.right-revoked',
  'role.created',
  'role.changed',
  'role.deleted',
  'role.assigned',
  'role.access-changed',
  'job.queued',
  'job.failed',
  'job.completed',
  'personal-key.created',
  'personal-key.opened',
  'personal-key.open-failed',
  'personal-key.foreign',
  'backup.completed',
  'backup.failed',
  'memory.read',
  'memory.setting-changed',
  'skill.taken',
  'skill.always-on',
  'skill.always-off',
  'skill.here-on',
  'skill.here-off',
  'skill.skipped',
  'skill.returned',
  'file.uploaded',
  'file.downloaded',
  'file.deleted',
  'file.blocked',
  'agent.proposed',
  'agent.declined',
  'subtype.created',
  'subtype.changed',
  'category.proposed',
  'category.proposal-declined',
  'chat.shared',
  'chat.made-personal',
  'chat.answer-opened',
  'chat.answer-closed',
  'file.origin-answered',
  'file.shared',
  'file.made-personal',
  'code.started',
  'code.finished',
  'repository.connected',
  'repository.key-replaced',
  'repository.disconnected',
] as const;
export type JournalAction = (typeof JOURNAL_ACTIONS)[number];

export function isJournalAction(value: unknown): value is JournalAction {
  return typeof value === 'string' && (JOURNAL_ACTIONS as readonly string[]).includes(value);
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { readonly [key: string]: JsonValue };

/** Одно изменённое поле: было → стало (любой из краёв может отсутствовать: создано, удалено). */
export interface FieldChange {
  readonly before?: JsonValue;
  readonly after?: JsonValue;
}

/** Что записать. Кто — всегда человек (Т13.01): агент и процесс пишут человека, от чьего имени действуют. */
export interface JournalRecord {
  readonly action: JournalAction;
  /** Человек: UUID, если известен, и адрес; для действий до входа — введённый адрес. */
  readonly person: { readonly id: string | null; readonly label: string };
  /** Через кого (агент, процесс, сама Система — этапы 3 и 6); без поля — сам человек. */
  readonly via?: { readonly kind: 'agent' | 'process' | 'system'; readonly id: string; readonly label?: string };
  /** Что затронуто. */
  readonly object?: { readonly type: string; readonly id: string };
  /**
   * Что изменилось: { поле: { before, after } }. Журнал не правится, поэтому здесь данные, а не готовая фраза
   * (решение тимлида по #76): имя поля и значение из закрытого списка Системы — кодом (session, open, …),
   * введённое человеком (почта, имя) — как есть. Фразу на языке человека собирает экран.
   * Секреты сюда не попадают (см. sanitizeChange).
   */
  readonly change?: Readonly<Record<string, FieldChange>>;
  /**
   * Где в переписке родилось действие (3.16, Т13.05): чат и, если известно, сообщение. Не uuid — места нет.
   * Наружу отдаётся только тому, кто открывает переписку этого чата (PlaceAccess).
   */
  readonly place?: { readonly chatId: string; readonly messageId?: string | null };
}

/** Место записи для смотрящего (3.16): открыто — с id; закрыто — без id (Т13.06); места нет — null. */
export type JournalPlace = { readonly open: true; readonly chatId: string; readonly messageId: string | null } | { readonly open: false };

/** Какие из мест смотрящий откроет (правило чтения сообщений чата): id сообщения, а у места без сообщения — id чата. */
export type PlaceAccess = (viewer: JournalViewer, places: readonly { readonly chatId: string; readonly messageId: string | null }[]) => Promise<ReadonlySet<string>>;

/** Кто действует: человек, вошедший в Систему (для записей «кто», Т13.01). */
export interface JournalActor {
  readonly id: string;
  readonly email: string;
}

/** Запись журнала, как её отдаёт чтение. */
export interface JournalEntry {
  readonly id: string;
  readonly when: string;
  readonly action: string;
  /** Кто: адрес человека (или введённый адрес). */
  readonly who: string;
  readonly whoId: string | null;
  readonly via: { readonly kind: string; readonly id: string | null; readonly label: string | null } | null;
  readonly object: { readonly type: string; readonly id: string | null } | null;
  /** Что изменилось: поля «было → стало» (коды и введённые значения; фразу собирает экран). */
  readonly change: Readonly<Record<string, FieldChange>>;
  /** Место в переписке (3.16): чтение журнала отдаёт его всегда (null — места нет); необязательно в типе для подмен. */
  readonly place?: JournalPlace | null;
}

export interface JournalQuery {
  /** Поиск по тексту записи: кто, вид действия, что изменилось. */
  readonly search?: string;
  /** Кто: часть адреса человека. */
  readonly who?: string;
  /** Что: код вида действия. */
  readonly action?: string;
  /** Когда: с (включительно) и по (включительно). */
  readonly from?: Date;
  readonly to?: Date;
  /** Страница с 1. */
  readonly page?: number;
  readonly pageSize?: number;
}

export interface JournalPage {
  readonly entries: JournalEntry[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

/** Кто читает журнал. */
export interface JournalViewer {
  readonly id: string;
}

export const JOURNAL_UNAVAILABLE = 'JOURNAL_UNAVAILABLE';
export const JOURNAL_FORBIDDEN = 'JOURNAL_FORBIDDEN';

/** Журнал недоступен: действие, которое должно было в него записаться, отклоняется. */
export class JournalUnavailableError extends Error {
  readonly code = JOURNAL_UNAVAILABLE;
  constructor(cause: unknown) {
    super(`журнал недоступен: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** Нет права читать журнал (Т13.03, Т11.03). */
export class JournalForbiddenError extends Error {
  readonly code = JOURNAL_FORBIDDEN;
  constructor() {
    super('журнал: нет права');
  }
}

export interface Journal {
  /**
   * Записать действие. Вызывается в той же операции ядра, что и само действие, до его завершения:
   * не записалось — бросает JournalUnavailableError, и действие отклоняется.
   */
  record(entry: JournalRecord): Promise<{ readonly id: string }>;
  /** Лента по праву: нет права — JournalForbiddenError. */
  list(viewer: JournalViewer, query?: JournalQuery): Promise<JournalPage>;
  /** Одна запись по праву; нет такой — null. */
  get(viewer: JournalViewer, id: string): Promise<JournalEntry | null>;
  /** База журнала отвечает. Не бросает. */
  isReady(): Promise<boolean>;
  close(): Promise<void>;
}

/** Журнал на своей базе; рядом с ним лежит вторая копия списка стёртого и снятых прав (карточка 7.11). */
export interface OpenedJournal extends Journal {
  readonly removals: RemovalStore;
}

/** Ключи, под которыми может оказаться секрет: значение в журнал не пишется (#76 п. 3). */
const SECRET_KEY = /pass|secret|token|code|key|hash|cookie|credential|otp|salt|signature|auth/i;
export const HIDDEN = '[hidden]';
const MAX_TEXT = 500;
const MAX_LABEL = 320;
const MAX_DEPTH = 4;

function cleanValue(value: unknown, depth: number): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (depth >= MAX_DEPTH) return '…';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => cleanValue(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      out[k] = SECRET_KEY.test(k) ? HIDDEN : cleanValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

/**
 * Что изменилось — без секретов: значение поля, чьё имя похоже на секрет (пароль, ключ, код, токен…),
 * заменяется на HIDDEN на любой глубине; длинные строки обрезаются.
 */
export function sanitizeChange(change: Readonly<Record<string, FieldChange>> | undefined): Record<string, FieldChange> {
  const out: Record<string, FieldChange> = {};
  if (!change) return out;
  for (const [field, c] of Object.entries(change).slice(0, 50)) {
    const secret = SECRET_KEY.test(field);
    const next: { before?: JsonValue; after?: JsonValue } = {};
    if (c.before !== undefined) next.before = secret ? HIDDEN : cleanValue(c.before, 1);
    if (c.after !== undefined) next.after = secret ? HIDDEN : cleanValue(c.after, 1);
    out[field] = next;
  }
  return out;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? t.slice(0, max) : t;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string): boolean => UUID.test(value);

/** Строка для ILIKE: %, _ и \ ищутся как есть. */
export function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

interface Row {
  id: string;
  at: Date;
  action: string;
  person_id: string | null;
  person_label: string;
  actor_kind: string;
  actor_id: string | null;
  actor_label: string | null;
  object_type: string | null;
  object_id: string | null;
  change: Record<string, FieldChange>;
  place_chat_id: string | null;
  place_message_id: string | null;
}

const COLUMNS =
  'id, at, action, person_id, person_label, actor_kind, actor_id, actor_label, object_type, object_id, change, place_chat_id, place_message_id';

function toEntry(r: Row, opened: ReadonlySet<string>): JournalEntry {
  return {
    id: r.id,
    when: r.at.toISOString(),
    action: r.action,
    who: r.person_label,
    whoId: r.person_id,
    via: r.actor_kind === 'person' ? null : { kind: r.actor_kind, id: r.actor_id, label: r.actor_label },
    object: r.object_type === null ? null : { type: r.object_type, id: r.object_id },
    change: r.change,
    place:
      r.place_chat_id === null
        ? null
        : opened.has(r.place_message_id ?? r.place_chat_id)
          ? { open: true, chatId: r.place_chat_id, messageId: r.place_message_id }
          : { open: false },
  };
}

/** Право читать журнал. На этапе 2 — только Мастер (роли с правом на журнал придут с ролями, этап 10). */
export type JournalAccess = (viewer: JournalViewer) => Promise<boolean>;

/** Журнал поверх пула учётной записи приложения в базе журнала. */
export function createJournal(pool: pg.Pool, canRead: JournalAccess, placeAccess?: PlaceAccess): Journal {
  async function check(viewer: JournalViewer): Promise<void> {
    if (!(await canRead(viewer))) throw new JournalForbiddenError();
  }

  /** Записи для смотрящего: места открыты только в переписке, которую он читает; без правила — все закрыты. */
  async function entries(viewer: JournalViewer, rows: readonly Row[]): Promise<JournalEntry[]> {
    const places = rows.flatMap((r) => (r.place_chat_id === null ? [] : [{ chatId: r.place_chat_id, messageId: r.place_message_id }]));
    const opened = places.length > 0 && placeAccess ? await placeAccess(viewer, places) : new Set<string>();
    return rows.map((r) => toEntry(r, opened));
  }

  return {
    async record(entry) {
      if (!isJournalAction(entry.action)) throw new Error(`журнал: неизвестный вид действия ${JSON.stringify(entry.action)}`);
      const label = clip(entry.person.label, MAX_LABEL);
      if (label === '') throw new Error('журнал: у записи нет человека (Т13.01)');
      const personId = entry.person.id !== null && isUuid(entry.person.id) ? entry.person.id : null;
      // Место — только uuid; сообщение без чата не бывает.
      const placeChat = entry.place && isUuid(entry.place.chatId) ? entry.place.chatId : null;
      const placeMessage = placeChat !== null && typeof entry.place?.messageId === 'string' && isUuid(entry.place.messageId) ? entry.place.messageId : null;
      try {
        const r = await pool.query<{ id: string }>(
          `INSERT INTO journal_entry (action, person_id, person_label, actor_kind, actor_id, actor_label, object_type, object_id, change,
             place_chat_id, place_message_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
          [
            entry.action,
            personId,
            label,
            entry.via?.kind ?? 'person',
            entry.via ? clip(entry.via.id, MAX_LABEL) : null,
            entry.via?.label !== undefined ? clip(entry.via.label, MAX_LABEL) : null,
            entry.object ? clip(entry.object.type, 100) : null,
            entry.object ? clip(entry.object.id, MAX_LABEL) : null,
            JSON.stringify(sanitizeChange(entry.change)),
            placeChat,
            placeMessage,
          ],
        );
        const id = r.rows[0]?.id;
        if (id === undefined) throw new Error('база журнала не вернула id записи');
        return { id };
      } catch (err) {
        throw new JournalUnavailableError(err);
      }
    },

    async list(viewer, query = {}) {
      await check(viewer);
      const pageSize = Math.min(Math.max(Math.trunc(query.pageSize ?? DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
      const page = Math.max(Math.trunc(query.page ?? 1), 1);
      const search = query.search?.trim() ? likePattern(query.search.trim()) : null;
      const who = query.who?.trim() ? likePattern(query.who.trim()) : null;
      const action = query.action?.trim() ? query.action.trim() : null;
      const from = query.from && !Number.isNaN(query.from.getTime()) ? query.from : null;
      const to = query.to && !Number.isNaN(query.to.getTime()) ? query.to : null;
      const r = await pool.query<Row & { total: string }>(
        `SELECT ${COLUMNS}, count(*) OVER () AS total FROM journal_entry
         WHERE ($1::text IS NULL OR person_label ILIKE $1 OR action ILIKE $1
                OR coalesce(actor_label, '') ILIKE $1 OR change::text ILIKE $1)
           AND ($2::text IS NULL OR person_label ILIKE $2)
           AND ($3::text IS NULL OR action = $3)
           AND ($4::timestamptz IS NULL OR at >= $4)
           AND ($5::timestamptz IS NULL OR at <= $5)
         ORDER BY seq DESC
         LIMIT $6 OFFSET $7`,
        [search, who, action, from, to, pageSize, (page - 1) * pageSize],
      );
      return { entries: await entries(viewer, r.rows), total: Number(r.rows[0]?.total ?? 0), page, pageSize };
    },

    async get(viewer, id) {
      await check(viewer);
      if (!isUuid(id)) return null;
      const r = await pool.query<Row>(`SELECT ${COLUMNS} FROM journal_entry WHERE id = $1`, [id]);
      const row = r.rows[0];
      return row ? ((await entries(viewer, [row]))[0] ?? null) : null;
    },

    async isReady() {
      try {
        await pool.query('SELECT 1 FROM journal_entry LIMIT 1');
        return true;
      } catch {
        return false;
      }
    },

    async close() {
      await pool.end();
    },
  };
}

/** Как найти базу журнала. */
export interface JournalOptions {
  /** Имя базы журнала; по умолчанию system_journal. */
  readonly database?: string;
  /**
   * Учётная запись приложения в базе журнала (строка подключения, JOURNAL_DATABASE_URL). Без неё Система
   * заводит свою учётную запись system_journal_app сама, если у основной учётной записи хватает прав.
   */
  readonly appConnectionString?: string;
  /** Имя своей учётной записи (только без appConnectionString); по умолчанию system_journal_app. */
  readonly appRole?: string;
  /** Папка миграций журнала; другая — только для тестов. */
  readonly migrationsDir?: string;
}

/** Настройки журнала из окружения сервера: JOURNAL_DATABASE (имя базы), JOURNAL_DATABASE_URL (учётная запись приложения). */
export function journalOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): JournalOptions {
  const database = env['JOURNAL_DATABASE']?.trim();
  const url = env['JOURNAL_DATABASE_URL']?.trim();
  return { ...(database ? { database } : {}), ...(url ? { appConnectionString: url } : {}) };
}

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** Те же адрес и учётная запись, другая база. */
export function withDatabase(config: DatabaseConfig, database: string): DatabaseConfig {
  if ('connectionString' in config) {
    const u = new URL(config.connectionString);
    u.pathname = `/${database}`;
    return { connectionString: u.toString() };
  }
  return { ...config, database };
}

/** Тот же адрес, другие база и учётная запись. */
export function withAccount(config: DatabaseConfig, database: string, user: string, password: string): DatabaseConfig {
  if ('connectionString' in config) {
    const u = new URL(config.connectionString);
    u.pathname = `/${database}`;
    u.username = encodeURIComponent(user);
    u.password = encodeURIComponent(password);
    return { connectionString: u.toString() };
  }
  return { ...config, database, user, password };
}

const pgCode = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
};

/** Ошибка старта с понятным текстом: что не так с базой журнала. */
function startError(what: string, err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  return new Error(`журнал: ${what}: ${message}`, { cause: err });
}

/** Пароль своей учётной записи журнала: создаётся при первом старте и хранится только в основной базе. */
async function appPassword(main: pg.Pool): Promise<string> {
  const name = 'journal-app';
  await main.query('INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2) ON CONFLICT ("name") DO NOTHING', [
    name,
    randomBytes(32).toString('base64url'),
  ]);
  const r = await main.query<{ value: string }>('SELECT "value" FROM "system_secret" WHERE "name" = $1', [name]);
  const value = r.rows[0]?.value;
  if (value === undefined) throw new Error('нет пароля учётной записи журнала в основной базе');
  return value;
}

/** Завести или обновить свою учётную запись журнала: вход по паролю, без особых прав. */
async function ensureAppRole(owner: pg.Client, role: string, password: string): Promise<void> {
  const statement = async (verb: 'CREATE' | 'ALTER'): Promise<string> => {
    const r = await owner.query<{ s: string }>(
      `SELECT format('${verb} ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', $1::text, $2::text) AS s`,
      [role, password],
    );
    return r.rows[0]?.s ?? '';
  };
  const has = await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (has.rowCount !== 0) {
    await owner.query(await statement('ALTER'));
    return;
  }
  try {
    await owner.query(await statement('CREATE'));
  } catch (err) {
    // Два экземпляра при выкатке: роль успел завести второй.
    if (pgCode(err) !== '42710') throw err;
    await owner.query(await statement('ALTER'));
  }
}

/**
 * Подготовить базу журнала и открыть журнал. Под основной учётной записью: создать базу, если её нет;
 * применить миграции журнала; завести (или обновить) учётную запись приложения и выдать ей только
 * CONNECT, USAGE, SELECT и INSERT. Не хватает прав — понятная ошибка, сервер не стартует.
 * Учётная запись приложения не может быть суперпользователем или владельцем таблиц журнала — иначе отказ.
 */
export async function openJournalStore(
  mainConfig: DatabaseConfig,
  main: pg.Pool,
  canRead: JournalAccess,
  options: JournalOptions = {},
  log: (message: string) => void = (m) => console.log(m),
  placeAccess?: PlaceAccess,
): Promise<OpenedJournal> {
  const database = options.database ?? JOURNAL_DATABASE;
  if (!IDENT.test(database)) throw new Error(`журнал: плохое имя базы ${JSON.stringify(database)}`);
  const migrationsDir = options.migrationsDir ?? JOURNAL_MIGRATIONS_DIR;

  // 1. База журнала.
  const exists = await main.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
  if (exists.rowCount === 0) {
    try {
      await main.query(`CREATE DATABASE "${database}"`);
      log(`журнал: создана база ${database}`);
    } catch (err) {
      // Два экземпляра при выкатке: второй видит, что база уже есть.
      if (pgCode(err) !== '42P04') {
        throw startError(`нет базы ${database} и не хватает прав создать её (её создаёт выкатка сервера, карточка 2.6)`, err);
      }
    }
  }

  // 2. Миграции журнала — владельцем (основной учётной записью).
  const owner = new pg.Client(toPoolConfig(withDatabase(mainConfig, database)));
  let appConfig: DatabaseConfig;
  let appRole: string;
  try {
    await owner.connect();
    const done = await runner({
      dbClient: owner,
      dir: migrationsDir,
      direction: 'up',
      migrationsTable: 'pgmigrations',
      checkOrder: true,
      singleTransaction: true,
      advisoryLockMode: 'wait',
      log: () => undefined,
    });
    const names = done.map((m) => m.name);
    log(names.length === 0 ? 'журнал: новых миграций нет' : `журнал: применены миграции ${names.join(', ')}`);

    // 3. Учётная запись приложения.
    if (options.appConnectionString) {
      appConfig = { connectionString: options.appConnectionString };
      appRole = decodeURIComponent(new URL(options.appConnectionString).username);
    } else {
      appRole = options.appRole ?? JOURNAL_APP_ROLE;
      if (!IDENT.test(appRole)) throw new Error(`журнал: плохое имя учётной записи ${JSON.stringify(appRole)}`);
      const password = await appPassword(main);
      try {
        await ensureAppRole(owner, appRole, password);
      } catch (err) {
        throw startError(`не хватает прав завести учётную запись ${appRole} (её заводит выкатка сервера, карточка 2.6)`, err);
      }
      appConfig = withAccount(mainConfig, database, appRole, password);
    }

    // 4. Права: только подключиться, читать и добавлять. Никакой правки, удаления и очистки.
    try {
      const grants = await owner.query<{ s: string }>(
        `SELECT unnest(ARRAY[
           format('REVOKE ALL ON DATABASE %I FROM PUBLIC', $1::text),
           format('GRANT CONNECT ON DATABASE %I TO %I', $1::text, $2::text),
           'REVOKE ALL ON SCHEMA public FROM PUBLIC',
           format('GRANT USAGE ON SCHEMA public TO %I', $2::text),
           format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', $2::text),
           format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', $2::text),
           format('GRANT SELECT, INSERT ON journal_entry, removal TO %I', $2::text)
         ]) AS s`,
        [database, appRole],
      );
      for (const row of grants.rows) await owner.query(row.s);
    } catch (err) {
      throw startError(`не хватает прав выдать учётной записи ${appRole} права на журнал`, err);
    }

    // Суперпользователь или владелец таблиц обошёл бы запрет хранилища: такой учётной записью журнал не открывается.
    const role = await owner.query<{ rolsuper: boolean; owns: boolean }>(
      `SELECT r.rolsuper, EXISTS (SELECT 1 FROM pg_tables t WHERE t.schemaname = 'public' AND t.tableowner = r.rolname) AS owns
       FROM pg_roles r WHERE r.rolname = $1`,
      [appRole],
    );
    const info = role.rows[0];
    if (!info) throw new Error(`журнал: нет учётной записи ${appRole}`);
    if (info.rolsuper || info.owns) {
      throw new Error(`журнал: учётная запись приложения ${appRole} — суперпользователь или владелец таблиц журнала; нужна отдельная, только INSERT и SELECT`);
    }
  } finally {
    await owner.end().catch(() => undefined);
  }

  const pool = new pg.Pool({ ...toPoolConfig(appConfig), application_name: 'system-journal' });
  pool.on('error', (err) => log(`журнал: соединение оборвалось: ${err.message}`));
  try {
    await pool.query('SELECT 1 FROM journal_entry LIMIT 1');
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw startError(`учётная запись ${appRole} не читает журнал`, err);
  }
  return { ...createJournal(pool, canRead, placeAccess), removals: createRemovalStore(pool) };
}
