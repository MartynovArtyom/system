// Подключения к моделям (карточка 3.2; Т02.01, Т02.02, Т02.19, Т02.28, Т02.29; договор адресов — #184 7904653327).
// Основная и вторая (карточка 3.6; Т02.21, Т02.30, Т02.31; договор — #194 7908541601).
// По правилу шва SQL живёт здесь. Подключение видит и трогает только владелец: чужое и несуществующее — одно и то же
// not-found, Мастер чужих подключений не видит. «Совместимого» поставщика с адресом в частной сети заводит только
// Мастер (#184 7904862055; роли с правом «Система» — этап 10); сеть адреса определяет сервер до вызова шва.
// Ключ поставщика шифруется ключом личного владельца через хранилище ключей (2.4) и наружу не отдаётся: в ответах —
// только последние 4 знака. Ключа нет ни в журнале, ни в текстах ошибок.
import type pg from 'pg';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { KeysUnavailableError, type PersonalKeys } from './personal-key.js';
import {
  appliedPrice,
  costOf,
  estimateUnits,
  LIMIT_PERIODS,
  MAX_LIMIT,
  periodOf,
  PRICE_COLUMNS,
  SPEND_CURRENCY,
  toPrice,
  unitsOf,
  type LimitPeriod,
  type LimitStatus,
  type ProviderUsage,
  type SpendUnits,
} from './llm-spend.js';

export const LLM_PROVIDERS = ['anthropic', 'openai', 'google', 'openai-compatible'] as const;
export type LlmProvider = (typeof LLM_PROVIDERS)[number];

export const MAX_CONNECTION_NAME = 100;
export const MIN_PROVIDER_KEY = 8;
export const MAX_PROVIDER_KEY = 500;
export const MAX_MODEL_ID = 200;
export const MAX_BASE_URL = 2000;

/** Роль подключения у человека (Т02.30): main — основная (она же по умолчанию, Т02.21), secondary — вторая. */
export const LLM_ROLES = ['main', 'secondary'] as const;
export type LlmRole = (typeof LLM_ROLES)[number];

export interface LlmConnection {
  readonly id: string;
  readonly provider: LlmProvider;
  readonly name: string;
  readonly baseUrl: string | null;
  readonly keyLast4: string;
  readonly defaultModel: string | null;
  readonly role: LlmRole | null;
  /** Лимит трат в µUSD (3.9, Т02.32); null — лимита нет. */
  readonly limitAmount: number | null;
  readonly limitPeriod: LimitPeriod;
  readonly createdAt: Date;
}

/** Расход одного запроса к модели для учёта (3.9, договор #214 7919982824, п. 3). */
export interface SpendInput {
  readonly connectionId: string;
  readonly messageId: string | null;
  readonly provider: LlmProvider;
  readonly model: string;
  /** Расход от поставщика; null — не вернул (обрыв, «стоп» до итога): считается оценка по знакам. */
  readonly usage: ProviderUsage | null;
  /** Знаков запроса и пришедшего ответа — для оценки, если usage нет. */
  readonly inputChars: number;
  readonly outputChars: number;
  /** Отказ до потока: поставщик ничего не начал — сумма 0, без оценки. */
  readonly refusedBeforeStream?: boolean;
  readonly at: Date;
}

/** Проверка перед запросом к модели: цена модели (нужна только с лимитом) и состояние лимита. */
export interface SpendGate {
  readonly limit: LimitStatus | null;
  /** Есть ли цена модели в таблице. */
  readonly priced: boolean;
}

/** Расшифрованное подключение для адаптера модели: живёт только в памяти вызова. */
export interface LlmConnectionSecret {
  readonly provider: LlmProvider;
  readonly key: string;
  readonly baseUrl: string | null;
}

export type LlmConnectionError =
  | 'not-found'
  | 'forbidden'
  | 'bad-provider'
  | 'bad-name'
  | 'bad-key'
  | 'bad-url'
  | 'bad-model'
  | 'bad-role'
  | 'main-required'
  | 'bad-amount'
  | 'bad-period'
  | 'no-price';
export type LlmResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: LlmConnectionError };

export interface NewLlmConnection {
  readonly provider: unknown;
  readonly name: unknown;
  readonly key: unknown;
  readonly baseUrl?: unknown;
  /**
   * Адрес «совместимого» — в частной сети (решает сервер по адресу). Такой заводит только Мастер. Без поля для
   * «совместимого» считается частным: по умолчанию строже.
   */
  readonly privateNetwork?: boolean;
}

export interface LlmConnections {
  /** Свои подключения, от новых к старым. Хранилище не трогается: список есть и при запертом. */
  list(actor: JournalActor): Promise<LlmConnection[]>;
  /** Одно своё подключение; чужое или нет такого — not-found. */
  get(actor: JournalActor, id: string): Promise<LlmResult<LlmConnection>>;
  /**
   * Новое подключение: ключ шифруется ключом личного владельца. Заперто — PersonalClosedError, код личного не
   * создан — PersonalAbsentError, хранилище не отвечает — KeysUnavailableError; запись в журнал до фиксации.
   */
  create(actor: JournalActor, input: NewLlmConnection): Promise<LlmResult<LlmConnection>>;
  /**
   * Удалить своё подключение; запись в журнал до фиксации. Удалили основную — основной становится вторая, нет второй —
   * самое раннее из оставшихся (своя запись role-changed).
   */
  remove(actor: JournalActor, id: string): Promise<LlmResult<void>>;
  /**
   * Роль подключения (Т02.30). main на второй — меняются местами; main на подключении без роли — прежняя основная
   * без роли; secondary — прежняя вторая без роли; снять основную или сделать её второй — main-required.
   * Та же роль — без записи. Каждое подключение, у которого роль сменилась, — запись role-changed до фиксации.
   */
  setRole(actor: JournalActor, id: string, role: unknown): Promise<LlmResult<LlmConnection[]>>;
  /** Основное подключение человека (Т02.21): с него и его моделью отвечает новый чат без своего выбора. Нет — null. */
  main(actor: JournalActor): Promise<LlmConnection | null>;
  /** Модель по умолчанию (null — снять); поставщику не звонит; запись в журнал до фиксации. */
  setDefaultModel(actor: JournalActor, id: string, model: unknown): Promise<LlmResult<LlmConnection>>;
  /**
   * Лимит трат (3.9): { amount µUSD, period } или null — снять. Модель по умолчанию без цены — no-price. Запись
   * limit-changed до фиксации; тот же лимит — без записи.
   */
  setLimit(actor: JournalActor, id: string, limit: { readonly amount: unknown; readonly period?: unknown } | null): Promise<LlmResult<LlmConnection>>;
  /** Состояние лимитов своих подключений на момент at (только у подключений с лимитом). */
  limits(actor: JournalActor, at: Date): Promise<Map<string, LimitStatus>>;
  /** Перед запросом к модели: лимит подключения на момент at и есть ли цена модели. Чужое или нет — not-found. */
  spendStatus(actor: JournalActor, id: string, model: string, at: Date): Promise<LlmResult<SpendGate>>;
  /** Записать расход одного запроса по цене на момент записи; возвращает сумму в µUSD. Чужое или нет — not-found. */
  recordSpend(actor: JournalActor, input: SpendInput): Promise<LlmResult<{ amount: number; estimated: boolean }>>;
  /** Расшифровать ключ своего подключения для запроса к поставщику. Ошибки хранилища — как у create. */
  secret(actor: JournalActor, id: string): Promise<LlmResult<LlmConnectionSecret>>;
}

interface Row {
  id: string;
  ownerId: string;
  provider: LlmProvider;
  name: string;
  baseUrl: string | null;
  keyLast4: string;
  defaultModel: string | null;
  role: LlmRole | null;
  limitAmount: string | null;
  limitPeriod: LimitPeriod;
  createdAt: Date;
}

const COLUMNS = '"id", "ownerId", "provider", "name", "baseUrl", "keyLast4", "defaultModel", "role", "limitAmount", "limitPeriod", "createdAt"';

const toConnection = (r: Row): LlmConnection => ({
  id: r.id,
  provider: r.provider,
  name: r.name,
  baseUrl: r.baseUrl,
  keyLast4: r.keyLast4,
  defaultModel: r.defaultModel,
  role: r.role,
  limitAmount: r.limitAmount === null ? null : Number(r.limitAmount),
  limitPeriod: r.limitPeriod,
  createdAt: r.createdAt,
});

export function isLlmProvider(v: unknown): v is LlmProvider {
  return typeof v === 'string' && (LLM_PROVIDERS as readonly string[]).includes(v);
}

/** Имя подключения: 1–100 знаков после обрезки пробелов, без управляющих символов. */
export function cleanConnectionName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const n = [...s].length;
  // eslint-disable-next-line no-control-regex
  if (n < 1 || n > MAX_CONNECTION_NAME || /[\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

/** Ключ поставщика: 8–500 видимых знаков ASCII, без пробелов и переводов строк. */
export function isProviderKey(v: unknown): v is string {
  return typeof v === 'string' && v.length >= MIN_PROVIDER_KEY && v.length <= MAX_PROVIDER_KEY && /^[\x21-\x7e]+$/.test(v);
}

/** id модели у поставщика: 1–200 видимых знаков ASCII; null — снять модель по умолчанию. */
export function cleanModelId(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s.length >= 1 && s.length <= MAX_MODEL_ID && /^[\x21-\x7e]+$/.test(s) ? s : undefined;
}

/** Адрес «совместимого»: http или https без учётных данных, до 2000 знаков. Сеть адреса проверяет сервер. */
export function cleanBaseUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > MAX_BASE_URL) return null;
  let url: URL;
  try {
    url = new URL(v.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || url.hash !== '') return null;
  return url.href.replace(/\/+$/, '');
}

export function createLlmConnections(pool: pg.Pool, journal: Journal, personalKeys: PersonalKeys | undefined): LlmConnections {
  /** Хранилище ключей; не настроено (нет SYSTEM_KEYS_ADDR) — как не отвечает. */
  const keys = (): PersonalKeys => {
    if (!personalKeys) throw new KeysUnavailableError('не настроено');
    return personalKeys;
  };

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

  async function isMaster(personId: string): Promise<boolean> {
    const r = await pool.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

  async function own(q: pg.Pool | pg.PoolClient, actor: JournalActor, id: string, lock = false): Promise<Row | null> {
    if (!isUuid(id) || !isUuid(actor.id)) return null;
    const r = await q.query<Row>(
      `SELECT ${COLUMNS} FROM "llm_connection" WHERE "id" = $1 AND "ownerId" = $2${lock ? ' FOR UPDATE' : ''}`,
      [id, actor.id],
    );
    return r.rows[0] ?? null;
  }

  /** Изменения ролей одного человека идут по очереди: замок на время транзакции (подключений может ещё не быть). */
  async function lockRoles(client: pg.PoolClient, ownerId: string): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('llm-roles:' || $1))", [ownerId]);
  }

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  async function setRoleRow(client: pg.PoolClient, actor: JournalActor, row: Row, to: LlmRole | null, cause: 'person' | 'main-deleted'): Promise<void> {
    await client.query('UPDATE "llm_connection" SET "role" = $2, "updatedAt" = now() WHERE "id" = $1', [row.id, to]);
    await journal.record({
      action: 'llm-connection.role-changed',
      person: person(actor),
      object: { type: 'llm-connection', id: row.id },
      change: { provider: { after: row.provider }, name: { after: row.name }, role: { before: row.role, after: to }, cause: { after: cause } },
    });
  }

  async function ownRows(client: pg.PoolClient, ownerId: string): Promise<Row[]> {
    const r = await client.query<Row>(`SELECT ${COLUMNS} FROM "llm_connection" WHERE "ownerId" = $1 ORDER BY "createdAt" DESC, "id" DESC`, [ownerId]);
    return r.rows;
  }
  const notFound = { ok: false, error: 'not-found' } as const;

  async function hasPrice(q: pg.Pool | pg.PoolClient, provider: LlmProvider, model: string): Promise<boolean> {
    return ((await q.query('SELECT 1 FROM "llm_price" WHERE "provider" = $1 AND "model" = $2', [provider, model])).rowCount ?? 0) > 0;
  }

  /** Израсходовано подключением в [start, end). */
  async function spentIn(q: pg.Pool | pg.PoolClient, connectionId: string, start: Date, end: Date): Promise<number> {
    const r = await q.query<{ sum: string | null }>(
      'SELECT sum("amount") AS "sum" FROM "llm_spend" WHERE "connectionId" = $1 AND "at" >= $2 AND "at" < $3',
      [connectionId, start, end],
    );
    return Number(r.rows[0]?.sum ?? 0);
  }

  async function statusOf(q: pg.Pool | pg.PoolClient, row: Row, at: Date): Promise<LimitStatus | null> {
    if (row.limitAmount === null) return null;
    const amount = Number(row.limitAmount);
    const { start, end } = periodOf(at, row.limitPeriod);
    const spent = await spentIn(q, row.id, start, end);
    return { amount, period: row.limitPeriod, currency: SPEND_CURRENCY, spent, periodStart: start, resetsAt: end, reached: spent >= amount };
  }

  return {
    async list(actor) {
      if (!isUuid(actor.id)) return [];
      const r = await pool.query<Row>(`SELECT ${COLUMNS} FROM "llm_connection" WHERE "ownerId" = $1 ORDER BY "createdAt" DESC, "id" DESC`, [
        actor.id,
      ]);
      return r.rows.map(toConnection);
    },

    async get(actor, id) {
      const row = await own(pool, actor, id);
      return row ? { ok: true, value: toConnection(row) } : notFound;
    },

    async create(actor, input) {
      if (!isLlmProvider(input.provider)) return { ok: false, error: 'bad-provider' };
      const provider = input.provider;
      const name = cleanConnectionName(input.name);
      if (name === null) return { ok: false, error: 'bad-name' };
      if (!isProviderKey(input.key)) return { ok: false, error: 'bad-key' };
      const key = input.key;
      let baseUrl: string | null = null;
      if (provider === 'openai-compatible') {
        baseUrl = cleanBaseUrl(input.baseUrl);
        if (baseUrl === null) return { ok: false, error: 'bad-url' };
      } else if (input.baseUrl !== undefined && input.baseUrl !== null) {
        return { ok: false, error: 'bad-url' };
      }
      if (!isUuid(actor.id)) return { ok: false, error: 'forbidden' };
      // Адрес в своей сети компании направляет сервер туда, куда сказано: решает Мастер (роли — этап 10).
      if (provider === 'openai-compatible' && input.privateNetwork !== false && !(await isMaster(actor.id))) {
        return { ok: false, error: 'forbidden' };
      }
      // Шифруем до транзакции: запрос к хранилищу не держит соединение с базой.
      const sealed = await keys().encryptPersonal(actor.id, new TextEncoder().encode(key));
      const last4 = key.slice(-4);
      return inTransaction(async (client): Promise<LlmResult<LlmConnection>> => {
        await lockRoles(client, actor.id);
        // Первое подключение человека становится основным само (Т02.30).
        const first = (await client.query('SELECT 1 FROM "llm_connection" WHERE "ownerId" = $1 LIMIT 1', [actor.id])).rowCount === 0;
        const role: LlmRole | null = first ? 'main' : null;
        const r = await client.query<Row>(
          `INSERT INTO "llm_connection" ("ownerId", "provider", "name", "baseUrl", "keySealed", "keyLast4", "role")
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
          [actor.id, provider, name, baseUrl, Buffer.from(sealed), last4, role],
        );
        const row = r.rows[0];
        if (row === undefined) throw new Error('подключение: база не вернула строку');
        await journal.record({
          action: 'llm-connection.created',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: { provider: { after: provider }, name: { after: name }, role: { after: role } },
        });
        return { ok: true, value: toConnection(row) };
      });
    },

    async remove(actor, id) {
      if (!isUuid(actor.id)) return notFound;
      return inTransaction(async (client): Promise<LlmResult<void>> => {
        await lockRoles(client, actor.id);
        const row = await own(client, actor, id, true);
        if (row === null) return notFound;
        await client.query('DELETE FROM "llm_connection" WHERE "id" = $1', [row.id]);
        await journal.record({
          action: 'llm-connection.deleted',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: { provider: { before: row.provider }, name: { before: row.name }, role: { before: row.role } },
        });
        if (row.role === 'main') {
          const rest = await ownRows(client, actor.id);
          const next = rest.find((x) => x.role === 'secondary') ?? rest[rest.length - 1];
          if (next) await setRoleRow(client, actor, next, 'main', 'main-deleted');
        }
        return { ok: true, value: undefined };
      });
    },

    async setDefaultModel(actor, id, model) {
      const next = cleanModelId(model);
      if (next === undefined) return { ok: false, error: 'bad-model' };
      return inTransaction(async (client): Promise<LlmResult<LlmConnection>> => {
        const row = await own(client, actor, id, true);
        if (row === null) return notFound;
        if (row.defaultModel === next) return { ok: true, value: toConnection(row) };
        // С лимитом модель без цены не ставится: расход нечем считать (3.9, договор #214, п. 4).
        if (row.limitAmount !== null && next !== null && !(await hasPrice(client, row.provider, next))) return { ok: false, error: 'no-price' };
        const r = await client.query<Row>(
          `UPDATE "llm_connection" SET "defaultModel" = $2, "updatedAt" = now() WHERE "id" = $1 RETURNING ${COLUMNS}`,
          [row.id, next],
        );
        await journal.record({
          action: 'llm-connection.default-model-changed',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: { model: { before: row.defaultModel, after: next } },
        });
        return { ok: true, value: toConnection(r.rows[0] as Row) };
      });
    },

    async setRole(actor, id, role) {
      if (role !== null && !(LLM_ROLES as readonly unknown[]).includes(role)) return { ok: false, error: 'bad-role' };
      const to = role as LlmRole | null;
      if (!isUuid(actor.id)) return notFound;
      return inTransaction(async (client): Promise<LlmResult<LlmConnection[]>> => {
        await lockRoles(client, actor.id);
        const row = await own(client, actor, id, true);
        if (row === null) return notFound;
        if (row.role === to) return { ok: true, value: (await ownRows(client, actor.id)).map(toConnection) };
        if (row.role === 'main') return { ok: false, error: 'main-required' };
        const rows = await ownRows(client, actor.id);
        // Что меняется: [строка, новая роль]. Применяем через снятие ролей, чтобы уникальные индексы не мешали обмену.
        const changes: [Row, LlmRole | null][] = [];
        const holder = rows.find((x) => x.role === to && to !== null);
        if (holder) changes.push([holder, to === 'main' && row.role === 'secondary' ? 'secondary' : null]);
        changes.push([row, to]);
        for (const [r] of changes) if (r.role !== null) await client.query('UPDATE "llm_connection" SET "role" = NULL WHERE "id" = $1', [r.id]);
        for (const [r, next] of changes) await setRoleRow(client, actor, r, next, 'person');
        return { ok: true, value: (await ownRows(client, actor.id)).map(toConnection) };
      });
    },

    async main(actor) {
      if (!isUuid(actor.id)) return null;
      const r = await pool.query<Row>(`SELECT ${COLUMNS} FROM "llm_connection" WHERE "ownerId" = $1 AND "role" = 'main'`, [actor.id]);
      return r.rows[0] ? toConnection(r.rows[0]) : null;
    },

    async setLimit(actor, id, limit) {
      let amount: number | null = null;
      let period: LimitPeriod = 'month';
      if (limit !== null) {
        const a = limit.amount;
        if (typeof a !== 'number' || !Number.isSafeInteger(a) || a < 1 || a > MAX_LIMIT) return { ok: false, error: 'bad-amount' };
        amount = a;
        if (limit.period !== undefined && limit.period !== null) {
          if (!(LIMIT_PERIODS as readonly unknown[]).includes(limit.period)) return { ok: false, error: 'bad-period' };
          period = limit.period as LimitPeriod;
        }
      }
      return inTransaction(async (client): Promise<LlmResult<LlmConnection>> => {
        const row = await own(client, actor, id, true);
        if (row === null) return notFound;
        const was = row.limitAmount === null ? null : Number(row.limitAmount);
        // Снять лимит — период остаётся прежним (он без лимита ничего не значит).
        const nextPeriod = amount === null ? row.limitPeriod : period;
        if (was === amount && row.limitPeriod === nextPeriod) return { ok: true, value: toConnection(row) };
        if (amount !== null && row.defaultModel !== null && !(await hasPrice(client, row.provider, row.defaultModel))) {
          return { ok: false, error: 'no-price' };
        }
        const r = await client.query<Row>(
          `UPDATE "llm_connection" SET "limitAmount" = $2, "limitPeriod" = $3, "updatedAt" = now() WHERE "id" = $1 RETURNING ${COLUMNS}`,
          [row.id, amount, nextPeriod],
        );
        await journal.record({
          action: 'llm-connection.limit-changed',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: {
            provider: { after: row.provider },
            name: { after: row.name },
            limit: { before: was, after: amount },
            period: { before: row.limitPeriod, after: nextPeriod },
          },
        });
        return { ok: true, value: toConnection(r.rows[0] as Row) };
      });
    },

    async limits(actor, at) {
      const out = new Map<string, LimitStatus>();
      if (!isUuid(actor.id)) return out;
      const r = await pool.query<Row>(`SELECT ${COLUMNS} FROM "llm_connection" WHERE "ownerId" = $1 AND "limitAmount" IS NOT NULL`, [actor.id]);
      for (const row of r.rows) {
        const s = await statusOf(pool, row, at);
        if (s) out.set(row.id, s);
      }
      return out;
    },

    async spendStatus(actor, id, model, at) {
      const row = await own(pool, actor, id);
      if (row === null) return notFound;
      return { ok: true, value: { limit: await statusOf(pool, row, at), priced: await hasPrice(pool, row.provider, model) } };
    },

    async recordSpend(actor, input) {
      if (!isUuid(actor.id) || !isUuid(input.connectionId)) return notFound;
      const row = await own(pool, actor, input.connectionId);
      if (row === null) return notFound;
      const pr = await pool.query(`SELECT ${PRICE_COLUMNS} FROM "llm_price" WHERE "provider" = $1 AND "model" = $2`, [input.provider, input.model]);
      const price = pr.rows[0] ? toPrice(pr.rows[0]) : null;
      let units: SpendUnits;
      let estimated = false;
      if (input.refusedBeforeStream) units = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
      else if (input.usage !== null && (input.usage.input > 0 || input.usage.output > 0)) {
        units = unitsOf(input.provider, input.usage);
        // Поставщик вернул только часть расхода (Anthropic присылает вход в начале потока): настоящее берётся как есть,
        // недостающая сторона оценивается по знакам (договор, п. 3).
        const guess = estimateUnits(input.inputChars, input.outputChars);
        if (units.output === 0 && guess.output > 0) {
          units = { ...units, output: guess.output };
          estimated = true;
        }
        if (units.input + units.cached + units.cacheWrite === 0 && guess.input > 0) {
          units = { ...units, input: guess.input };
          estimated = true;
        }
      } else {
        units = estimateUnits(input.inputChars, input.outputChars);
        estimated = true;
      }
      const applied = price ? appliedPrice(price, units) : null;
      const amount = applied ? costOf(units, applied) : 0;
      await pool.query(
        `INSERT INTO "llm_spend" ("ownerId", "connectionId", "messageId", "provider", "model", "inputUnits", "cachedUnits",
           "cacheWriteUnits", "outputUnits", "price", "amount", "estimated", "at")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          actor.id,
          row.id,
          input.messageId !== null && isUuid(input.messageId) ? input.messageId : null,
          input.provider,
          input.model,
          units.input,
          units.cached,
          units.cacheWrite,
          units.output,
          applied === null ? null : JSON.stringify(applied),
          amount,
          estimated,
          input.at,
        ],
      );
      return { ok: true, value: { amount, estimated } };
    },

    async secret(actor, id) {
      if (!isUuid(id) || !isUuid(actor.id)) return notFound;
      const r = await pool.query<{ provider: LlmProvider; baseUrl: string | null; keySealed: Buffer }>(
        'SELECT "provider", "baseUrl", "keySealed" FROM "llm_connection" WHERE "id" = $1 AND "ownerId" = $2',
        [id, actor.id],
      );
      const row = r.rows[0];
      if (!row) return notFound;
      const plain = await keys().decryptPersonal(actor.id, new Uint8Array(row.keySealed));
      return { ok: true, value: { provider: row.provider, key: new TextDecoder().decode(plain), baseUrl: row.baseUrl } };
    },
  };
}
