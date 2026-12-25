// Подключения к моделям (карточка 3.2; Т02.01, Т02.02, Т02.19, Т02.28, Т02.29; договор адресов — #184 7904653327).
// Основная и вторая (карточка 3.6; Т02.21, Т02.30, Т02.31; договор — #194 7908541601).
// По правилу шва SQL живёт здесь. Подключение видит и трогает только владелец: чужое и несуществующее — одно и то же
// not-found, Мастер чужих подключений не видит. «Совместимого» поставщика с адресом в частной сети заводит только
// Мастер (#184 7904862055; роли с правом «Система» — этап 10); сеть адреса определяет сервер до вызова шва.
// Ключ поставщика шифруется ключом личного владельца через хранилище ключей (2.4) и наружу не отдаётся: в ответах —
// только последние 4 знака. Ключа нет ни в журнале, ни в текстах ошибок.
// Выдача другому (карточка 3.10; Т02.04, Т02.05, Т02.15, Т02.16; договор #220 7926529460, принят 7926540690):
// владелец выдаёт право человеку установки; получатель видит подключение в своём списке с пометкой «от кого», без
// последних знаков ключа и адреса, работает через него, но не меняет и не удаляет его (forbidden). Ключ при этом
// расшифровывается ключом личного владельца; расход пишется на владельца с пометкой, кто потратил.
import type pg from 'pg';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { notifySystem } from './notifications.js';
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
  /** Последние 4 знака ключа; null у своего — подключение без ключа (3.31); у выданного (3.10) — null: получатель не видит ни ключа, ни его кусков. */
  readonly keyLast4: string | null;
  readonly defaultModel: string | null;
  /** Роль у этого человека: у выданного — роль у получателя (3.10). */
  readonly role: LlmRole | null;
  /** Лимит трат в µUSD (3.9, Т02.32); null — лимита нет. У выданного — лимит этому человеку (3.10, Т02.16). */
  readonly limitAmount: number | null;
  readonly limitPeriod: LimitPeriod;
  /** Своё — null; выданное — от кого (3.10). */
  readonly shared: { readonly from: SharePerson } | null;
  /** Когда появилось у человека: своё — создано, выданное — выдано. */
  readonly createdAt: Date;
}

/** Человек установки в выдаче: id и почта. */
export interface SharePerson {
  readonly id: string;
  readonly email: string;
}

/** Выдача своего подключения человеку (3.10). */
export interface LlmShare {
  readonly person: SharePerson;
  readonly role: LlmRole | null;
  readonly limitAmount: number | null;
  readonly limitPeriod: LimitPeriod;
  readonly createdAt: Date;
}

/** Расход по каждому за текущий период подключения (Т02.15): владелец и каждый, кому выдано. */
export interface ShareReport {
  readonly period: { readonly period: LimitPeriod; readonly start: Date; readonly end: Date };
  readonly own: { readonly spent: number };
  readonly shares: readonly { readonly share: LlmShare; readonly limit: LimitStatus | null; readonly spent: number }[];
}

/** Расход одного запроса к модели для учёта (3.9, договор #214 7919982824, п. 3). */
export interface SpendInput {
  /** Номер строки учёта (3.34): повтор записи с тем же номером второй строки не даёт. Нет — номер ставит база. */
  readonly id?: string;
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

/** Запрос к модели, который начинается (3.36): по этой строке расход посчитается, если сервер упадёт раньше итога. */
export interface OpenSpend {
  /** Тот же номер получит строка учёта. */
  readonly id: string;
  readonly connectionId: string;
  readonly messageId: string | null;
  readonly provider: LlmProvider;
  readonly model: string;
  readonly inputChars: number;
  readonly at: Date;
}

/** Запрос, расход которого не записан: сервер упал посреди него. input готов для recordSpend и даёт оценку. */
export interface SpendLeftover {
  readonly actor: JournalActor;
  readonly input: SpendInput & { readonly id: string };
}

/** Подъём сервера (3.36): отметки всех людей. Зовёт только сервер при старте, до приёма запросов. */
export interface SpendRecovery {
  /** Начатые запросы без записанного расхода, от старых к новым. Момент — последнее, что о запросе известно. */
  spendLeftovers(): Promise<SpendLeftover[]>;
}

/** Проверка перед запросом к модели: цена модели (нужна только с лимитом) и состояние лимита. */
export interface SpendGate {
  readonly limit: LimitStatus | null;
  /** Есть ли цена модели в таблице. */
  readonly priced: boolean;
  /**
   * Чей лимит в limit (3.10, договор #220, п. 5): person — лимит этому человеку на выданном, connection — общий лимит
   * подключения. Достигнуты оба — person.
   */
  readonly scope: 'person' | 'connection';
  /** Общий лимит владельца у получателя: суммы наружу не отдаются, только период и сброс. */
  readonly hidden: boolean;
}

/** Расшифрованное подключение для адаптера модели: живёт только в памяти вызова. */
export interface LlmConnectionSecret {
  readonly provider: LlmProvider;
  /** Пустая строка — подключение без ключа (3.31). */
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
  | 'no-price'
  | 'bad-email'
  | 'unknown-person';
export type LlmResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: LlmConnectionError };

export interface NewLlmConnection {
  readonly provider: unknown;
  readonly name: unknown;
  /** null или нет — подключение без ключа (3.31, Т02.45): только «совместимый» с адресом. */
  readonly key?: unknown;
  readonly baseUrl?: unknown;
  /**
   * Адрес «совместимого» — в частной сети (решает сервер по адресу). Такой заводит только Мастер. Без поля для
   * «совместимого» считается частным: по умолчанию строже.
   */
  readonly privateNetwork?: boolean;
  /**
   * Проверка ключа у поставщика до записи (3.31): зовётся, когда поля, право на адрес и хранилище уже проверены.
   * Бросила — ничего не сохранено и в журнале записи нет.
   */
  readonly verify?: () => Promise<void>;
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
  /**
   * Модель по умолчанию (null — снять); поставщику не звонит; запись в журнал до фиксации. ifEmpty — только если ещё
   * не выбрана: модель, которую ставит Система (3.31), выбор человека не перезаписывает.
   */
  setDefaultModel(actor: JournalActor, id: string, model: unknown, options?: { readonly ifEmpty?: boolean }): Promise<LlmResult<LlmConnection>>;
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
  /**
   * Запрос к модели начинается (3.36). Тот же номер ещё раз — тот же запрос заново, с другим входом. Знаки ответа дописывает
   * updateMessage шва чатов; строку убирает recordSpend с этим номером.
   * Доступ — как у recordSpend; нет его или номер чужой — ничего не меняется и ошибка с кодом NO_ACCESS.
   */
  openSpend(actor: JournalActor, input: OpenSpend): Promise<void>;
  /**
   * Расшифровать ключ своего или выданного подключения для запроса к поставщику — ключом личного владельца (3.10, п. 6).
   * Ошибки хранилища — как у create.
   */
  secret(actor: JournalActor, id: string): Promise<LlmResult<LlmConnectionSecret>>;
  /** Кому выдано и расход по каждому за текущий период подключения (Т02.15). Только владелец; получателю — forbidden. */
  shares(actor: JournalActor, id: string, at: Date): Promise<LlmResult<ShareReport>>;
  /**
   * Выдать своё подключение человеку установки по почте (Т02.04). Нет такого — unknown-person; себе — bad-email.
   * Уже выдано — та же выдача, created false, без записи. Нет основной у получателя — выданное становится основной.
   */
  grant(actor: JournalActor, id: string, email: unknown): Promise<LlmResult<{ share: LlmShare; created: boolean }>>;
  /**
   * Забрать право. Чаты и агенты получателя с этим подключением остаются без подключения (connectionMissing, 3.7);
   * было основной — основной становится вторая или самое раннее (role-changed, причина share-revoked).
   */
  revoke(actor: JournalActor, id: string, personId: string): Promise<LlmResult<void>>;
  /** Лимит человеку по своему подключению (Т02.16): как setLimit 3.9; запись person-limit-changed до фиксации. */
  setPersonLimit(
    actor: JournalActor,
    id: string,
    personId: string,
    limit: { readonly amount: unknown; readonly period?: unknown } | null,
  ): Promise<LlmResult<LlmShare>>;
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
  /** Только у выданного: почта владельца. */
  fromEmail?: string | null;
}

const COLUMNS = '"id", "ownerId", "provider", "name", "baseUrl", "keyLast4", "defaultModel", "role", "limitAmount", "limitPeriod", "createdAt"';

/** Выданные человеку $1: роль и лимит — из выдачи, «когда» — когда выдано. */
const SHARED_FROM = `FROM "llm_share" s JOIN "llm_connection" c ON c."id" = s."connectionId" JOIN "user" u ON u."id" = c."ownerId"`;
const SHARED_COLUMNS = `c."id", c."ownerId", c."provider", c."name", c."baseUrl", c."keyLast4", c."defaultModel", s."role",
  s."limitAmount", s."limitPeriod", s."createdAt", u."email" AS "fromEmail"`;

const isShared = (r: Row): boolean => typeof r.fromEmail === 'string';

const toConnection = (r: Row): LlmConnection => {
  const shared = isShared(r);
  return {
    id: r.id,
    provider: r.provider,
    name: r.name,
    // Получатель не видит ни кусков ключа, ни адреса «совместимого» (адрес может быть во внутренней сети владельца).
    baseUrl: shared ? null : r.baseUrl,
    keyLast4: shared || r.keyLast4 === '' ? null : r.keyLast4,
    defaultModel: r.defaultModel,
    role: r.role,
    limitAmount: r.limitAmount === null ? null : Number(r.limitAmount),
    limitPeriod: r.limitPeriod,
    shared: shared ? { from: { id: r.ownerId, email: r.fromEmail as string } } : null,
    createdAt: r.createdAt,
  };
};

interface ShareRow {
  granteeId: string;
  email: string;
  role: LlmRole | null;
  limitAmount: string | null;
  limitPeriod: LimitPeriod;
  createdAt: Date;
}

const SHARE_COLUMNS = 's."granteeId", u."email", s."role", s."limitAmount", s."limitPeriod", s."createdAt"';

const toShare = (r: ShareRow): LlmShare => ({
  person: { id: r.granteeId, email: r.email },
  role: r.role,
  limitAmount: r.limitAmount === null ? null : Number(r.limitAmount),
  limitPeriod: r.limitPeriod,
  createdAt: r.createdAt,
});

/** Почта человека для выдачи: строка 3–320 знаков после обрезки пробелов. */
export function cleanShareEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length >= 3 && s.length <= 320 && s.includes('@') && !/\s/.test(s) ? s : null;
}

/** Лимит из тела (3.9): сумма 1…MAX_LIMIT µUSD, период day|month (по умолчанию month); null — снять. */
function cleanLimit(
  limit: { readonly amount: unknown; readonly period?: unknown } | null,
): { ok: true; amount: number | null; period: LimitPeriod } | { ok: false; error: LlmConnectionError } {
  if (limit === null) return { ok: true, amount: null, period: 'month' };
  const a = limit.amount;
  if (typeof a !== 'number' || !Number.isSafeInteger(a) || a < 1 || a > MAX_LIMIT) return { ok: false, error: 'bad-amount' };
  if (limit.period !== undefined && limit.period !== null) {
    if (!(LIMIT_PERIODS as readonly unknown[]).includes(limit.period)) return { ok: false, error: 'bad-period' };
    return { ok: true, amount: a, period: limit.period as LimitPeriod };
  }
  return { ok: true, amount: a, period: 'month' };
}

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

/** Единицы помещаются в учёт. */
const fits = (units: SpendUnits): boolean => Object.values(units).every(Number.isSafeInteger);

/** Данные события о доступе к ключу для получателя (4.1): что за подключение и от кого, без ключа и адреса. */
const accessParams = (from: JournalActor, row: Row) => ({ name: row.name, provider: row.provider, from: { id: from.id, email: from.email } });

/** Системный шов подъёма (3.36): прав человека здесь нет, поэтому отдельно от LlmConnections. Адресам и чату его не дают. */
export function createSpendRecovery(pool: pg.Pool): SpendRecovery {
  return {
    async spendLeftovers() {
      const r = await pool.query<{
        id: string;
        spenderId: string;
        email: string;
        connectionId: string;
        messageId: string | null;
        provider: LlmProvider;
        model: string;
        inputChars: string;
        outputChars: string;
        updatedAt: Date;
      }>(
        `SELECT o."id", o."spenderId", u."email", o."connectionId", o."messageId", o."provider", o."model", o."inputChars", o."outputChars", o."updatedAt"
         FROM "llm_spend_open" o JOIN "user" u ON u."id" = o."spenderId" ORDER BY o."startedAt", o."id"`,
      );
      return r.rows.map((o) => ({
        actor: { id: o.spenderId, email: o.email },
        input: {
          id: o.id,
          connectionId: o.connectionId,
          messageId: o.messageId,
          provider: o.provider,
          model: o.model,
          usage: null,
          inputChars: Number(o.inputChars),
          outputChars: Number(o.outputChars),
          at: o.updatedAt,
        },
      }));
    },
  };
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

  /** Выданное человеку подключение (3.10); нет выдачи — null. */
  async function sharedTo(q: pg.Pool | pg.PoolClient, personId: string, id: string): Promise<Row | null> {
    if (!isUuid(id) || !isUuid(personId)) return null;
    const r = await q.query<Row>(`SELECT ${SHARED_COLUMNS} ${SHARED_FROM} WHERE s."granteeId" = $1 AND s."connectionId" = $2`, [personId, id]);
    return r.rows[0] ?? null;
  }

  /** Своё или выданное. */
  async function visible(q: pg.Pool | pg.PoolClient, actor: JournalActor, id: string): Promise<Row | null> {
    return (await own(q, actor, id)) ?? (await sharedTo(q, actor.id, id));
  }

  const notFound = { ok: false, error: 'not-found' } as const;
  const forbidden = { ok: false, error: 'forbidden' } as const;

  /** Не своё: выданное — forbidden (получатель не меняет чужое, п. 2), иначе not-found. */
  async function notOwn(q: pg.Pool | pg.PoolClient, actor: JournalActor, id: string): Promise<{ ok: false; error: 'forbidden' | 'not-found' }> {
    return (await sharedTo(q, actor.id, id)) ? forbidden : notFound;
  }

  /** Изменения ролей одного человека идут по очереди: замок на время транзакции (подключений может ещё не быть). */
  async function lockRoles(client: pg.PoolClient, personId: string): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('llm-roles:' || $1))", [personId]);
  }

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  /** Всё, что у человека в списке: свои и выданные, от новых к старым. */
  async function visibleRows(q: pg.Pool | pg.PoolClient, personId: string): Promise<Row[]> {
    const r = await q.query<Row>(
      `SELECT * FROM (
         SELECT ${COLUMNS}, NULL::text AS "fromEmail" FROM "llm_connection" WHERE "ownerId" = $1
         UNION ALL
         SELECT ${SHARED_COLUMNS} ${SHARED_FROM} WHERE s."granteeId" = $1
       ) v ORDER BY "createdAt" DESC, "id" DESC`,
      [personId],
    );
    return r.rows;
  }

  /**
   * Роль подключения у человека personId: своё — в llm_connection, выданное — в llm_share. Запись — от имени actor
   * (тот, кто сделал действие: сам человек или владелец, забравший право).
   */
  async function setRoleRow(
    client: pg.PoolClient,
    actor: JournalActor,
    personId: string,
    row: Row,
    to: LlmRole | null,
    cause: 'person' | 'main-deleted' | 'share-revoked',
  ): Promise<void> {
    if (isShared(row)) {
      await client.query('UPDATE "llm_share" SET "role" = $3, "updatedAt" = now() WHERE "connectionId" = $1 AND "granteeId" = $2', [row.id, personId, to]);
    } else {
      await client.query('UPDATE "llm_connection" SET "role" = $2, "updatedAt" = now() WHERE "id" = $1', [row.id, to]);
    }
    await journal.record({
      action: 'llm-connection.role-changed',
      person: person(actor),
      object: { type: 'llm-connection', id: row.id },
      change: { provider: { after: row.provider }, name: { after: row.name }, role: { before: row.role, after: to }, cause: { after: cause } },
    });
  }

  /** Основная человека ушла (удалили подключение или забрали право): основной становится вторая, иначе самое раннее. */
  async function promoteNext(client: pg.PoolClient, actor: JournalActor, personId: string, cause: 'main-deleted' | 'share-revoked'): Promise<void> {
    const rest = await visibleRows(client, personId);
    if (rest.some((x) => x.role === 'main')) return;
    const next = rest.find((x) => x.role === 'secondary') ?? rest[rest.length - 1];
    if (!next) return;
    await setRoleRow(client, actor, personId, next, 'main', cause);
  }

  /** Снять роль без записи — только чтобы уникальные индексы не мешали обмену; запись делает setRoleRow. */
  async function setRoleClear(client: pg.PoolClient, personId: string, row: Row): Promise<void> {
    if (isShared(row)) await client.query('UPDATE "llm_share" SET "role" = NULL WHERE "connectionId" = $1 AND "granteeId" = $2', [row.id, personId]);
    else await client.query('UPDATE "llm_connection" SET "role" = NULL WHERE "id" = $1', [row.id]);
  }

  async function hasPrice(q: pg.Pool | pg.PoolClient, provider: LlmProvider, model: string): Promise<boolean> {
    return ((await q.query('SELECT 1 FROM "llm_price" WHERE "provider" = $1 AND "model" = $2', [provider, model])).rowCount ?? 0) > 0;
  }

  /** Израсходовано подключением в [start, end); со spender — только этим человеком (3.10; пусто — строки до 3.10, владелец). */
  async function spentIn(q: pg.Pool | pg.PoolClient, connectionId: string, start: Date, end: Date, spender?: string): Promise<number> {
    const r =
      spender === undefined
        ? await q.query<{ sum: string | null }>(
            'SELECT sum("amount") AS "sum" FROM "llm_spend" WHERE "connectionId" = $1 AND "at" >= $2 AND "at" < $3',
            [connectionId, start, end],
          )
        : await q.query<{ sum: string | null }>(
            'SELECT sum("amount") AS "sum" FROM "llm_spend" WHERE "connectionId" = $1 AND coalesce("spenderId", "ownerId") = $4 AND "at" >= $2 AND "at" < $3',
            [connectionId, start, end, spender],
          );
    return Number(r.rows[0]?.sum ?? 0);
  }

  async function statusOf(
    q: pg.Pool | pg.PoolClient,
    connectionId: string,
    limitAmount: string | null,
    period: LimitPeriod,
    at: Date,
    spender?: string,
  ): Promise<LimitStatus | null> {
    if (limitAmount === null) return null;
    const amount = Number(limitAmount);
    const { start, end } = periodOf(at, period);
    const spent = await spentIn(q, connectionId, start, end, spender);
    return { amount, period, currency: SPEND_CURRENCY, spent, periodStart: start, resetsAt: end, reached: spent >= amount };
  }

  /** Лимит этому человеку на выданном — его расход; на своём — общий лимит подключения. */
  const rowStatus = (q: pg.Pool | pg.PoolClient, row: Row, personId: string, at: Date) =>
    statusOf(q, row.id, row.limitAmount, row.limitPeriod, at, isShared(row) ? personId : undefined);

  /** Строка подключения как есть у владельца (общий лимит). */
  async function connectionRow(q: pg.Pool | pg.PoolClient, id: string): Promise<Row | null> {
    if (!isUuid(id)) return null;
    const r = await q.query<Row>(`SELECT ${COLUMNS} FROM "llm_connection" WHERE "id" = $1`, [id]);
    return r.rows[0] ?? null;
  }

  async function shareOf(q: pg.Pool | pg.PoolClient, connectionId: string, personId: string, lock = false): Promise<ShareRow | null> {
    if (!isUuid(personId)) return null;
    const r = await q.query<ShareRow>(
      `SELECT ${SHARE_COLUMNS} FROM "llm_share" s JOIN "user" u ON u."id" = s."granteeId"
       WHERE s."connectionId" = $1 AND s."granteeId" = $2${lock ? ' FOR UPDATE OF s' : ''}`,
      [connectionId, personId],
    );
    return r.rows[0] ?? null;
  }

  return {
    async list(actor) {
      if (!isUuid(actor.id)) return [];
      return (await visibleRows(pool, actor.id)).map(toConnection);
    },

    async get(actor, id) {
      const row = await visible(pool, actor, id);
      return row ? { ok: true, value: toConnection(row) } : notFound;
    },

    async create(actor, input) {
      if (!isLlmProvider(input.provider)) return { ok: false, error: 'bad-provider' };
      const provider = input.provider;
      const name = cleanConnectionName(input.name);
      if (name === null) return { ok: false, error: 'bad-name' };
      const keyless = (input.key === undefined || input.key === null) && provider === 'openai-compatible';
      if (!keyless && !isProviderKey(input.key)) return { ok: false, error: 'bad-key' };
      const key = keyless ? '' : (input.key as string);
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
      // Без ключа (3.31) шифровать нечего: в базе пустой шифротекст и пустые последние знаки.
      const sealed = keyless ? new Uint8Array() : await keys().encryptPersonal(actor.id, new TextEncoder().encode(key));
      const last4 = key.slice(-4);
      if (input.verify) await input.verify();
      return inTransaction(async (client): Promise<LlmResult<LlmConnection>> => {
        await lockRoles(client, actor.id);
        // Нет основной (ни своей, ни выданной) — новое становится основной само (Т02.30; выданные — 3.10).
        const first = !(await visibleRows(client, actor.id)).some((x) => x.role === 'main');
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
        if (row === null) return notOwn(client, actor, id);
        // У кого из получателей это подключение было основной — тем основную назначаем заново (п. 7).
        const heirs = await client.query<{ granteeId: string }>(
          `SELECT "granteeId" FROM "llm_share" WHERE "connectionId" = $1 AND "role" = 'main' ORDER BY "granteeId"`,
          [row.id],
        );
        const grantees = await client.query<{ id: string; email: string }>(
          `SELECT u."id", u."email" FROM "llm_share" s JOIN "user" u ON u."id" = s."granteeId" WHERE s."connectionId" = $1 ORDER BY u."id"`,
          [row.id],
        );
        await client.query('DELETE FROM "llm_connection" WHERE "id" = $1', [row.id]);
        await journal.record({
          action: 'llm-connection.deleted',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: { provider: { before: row.provider }, name: { before: row.name }, role: { before: row.role } },
        });
        if (row.role === 'main') await promoteNext(client, actor, actor.id, 'main-deleted');
        for (const h of heirs.rows) {
          await lockRoles(client, h.granteeId);
          await promoteNext(client, actor, h.granteeId, 'main-deleted');
        }
        // Получатели остались без доступа (Т14.06, 4.1).
        for (const g of grantees.rows) {
          await notifySystem(client, journal, g, 'llm-access.revoked', { ...accessParams(actor, row), cause: 'connection-deleted' });
        }
        return { ok: true, value: undefined };
      });
    },

    async setDefaultModel(actor, id, model, options) {
      const next = cleanModelId(model);
      if (next === undefined) return { ok: false, error: 'bad-model' };
      return inTransaction(async (client): Promise<LlmResult<LlmConnection>> => {
        const row = await own(client, actor, id, true);
        if (row === null) return notOwn(client, actor, id);
        if (row.defaultModel === next || (options?.ifEmpty === true && row.defaultModel !== null)) return { ok: true, value: toConnection(row) };
        // С лимитом — общим (3.9, договор #214, п. 4) или человеку (3.10, п. 5) — модель без цены не ставится.
        const personLimits =
          ((await client.query('SELECT 1 FROM "llm_share" WHERE "connectionId" = $1 AND "limitAmount" IS NOT NULL LIMIT 1', [row.id])).rowCount ?? 0) > 0;
        if ((row.limitAmount !== null || personLimits) && next !== null && !(await hasPrice(client, row.provider, next))) {
          return { ok: false, error: 'no-price' };
        }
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
      if (!isUuid(actor.id) || !isUuid(id)) return notFound;
      return inTransaction(async (client): Promise<LlmResult<LlmConnection[]>> => {
        await lockRoles(client, actor.id);
        // Роль — у себя: и на своём, и на выданном (3.10, п. 3).
        const rows = await visibleRows(client, actor.id);
        const row = rows.find((x) => x.id === id);
        if (row === undefined) return notFound;
        if (row.role === to) return { ok: true, value: rows.map(toConnection) };
        if (row.role === 'main') return { ok: false, error: 'main-required' };
        // Что меняется: [строка, новая роль]. Применяем через снятие ролей, чтобы уникальные индексы не мешали обмену.
        const changes: [Row, LlmRole | null][] = [];
        const holder = rows.find((x) => x.role === to && to !== null);
        if (holder) changes.push([holder, to === 'main' && row.role === 'secondary' ? 'secondary' : null]);
        changes.push([row, to]);
        for (const [r] of changes) if (r.role !== null) await setRoleClear(client, actor.id, r);
        for (const [r, next] of changes) await setRoleRow(client, actor, actor.id, r, next, 'person');
        return { ok: true, value: (await visibleRows(client, actor.id)).map(toConnection) };
      });
    },

    async main(actor) {
      if (!isUuid(actor.id)) return null;
      const row = (await visibleRows(pool, actor.id)).find((x) => x.role === 'main');
      return row ? toConnection(row) : null;
    },

    async setLimit(actor, id, limit) {
      const clean = cleanLimit(limit);
      if (!clean.ok) return clean;
      const { amount } = clean;
      return inTransaction(async (client): Promise<LlmResult<LlmConnection>> => {
        const row = await own(client, actor, id, true);
        if (row === null) return notOwn(client, actor, id);
        const was = row.limitAmount === null ? null : Number(row.limitAmount);
        // Снять лимит — период остаётся прежним (он без лимита ничего не значит).
        const nextPeriod = amount === null ? row.limitPeriod : clean.period;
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
      for (const row of await visibleRows(pool, actor.id)) {
        const s = await rowStatus(pool, row, actor.id, at);
        if (s) out.set(row.id, s);
      }
      return out;
    },

    async spendStatus(actor, id, model, at) {
      const row = await visible(pool, actor, id);
      if (row === null) return notFound;
      const priced = await hasPrice(pool, row.provider, model);
      if (!isShared(row)) {
        return { ok: true, value: { limit: await rowStatus(pool, row, actor.id, at), priced, scope: 'connection', hidden: false } };
      }
      // Выданное: лимит человеку и общий лимит подключения (Т02.35: расход получателей идёт в общий). Достигнут лимит
      // человеку — его и показываем; иначе общий достигнут — общий (без сумм); иначе тот, что есть (нужен для no-price).
      const mine = await rowStatus(pool, row, actor.id, at);
      const conn = await connectionRow(pool, row.id);
      const common = conn ? await statusOf(pool, conn.id, conn.limitAmount, conn.limitPeriod, at) : null;
      const usePerson = mine !== null && (mine.reached || common === null || !common.reached);
      const limit = usePerson ? mine : common;
      const scope = usePerson ? 'person' : 'connection';
      return { ok: true, value: { limit, priced, scope, hidden: scope === 'connection' } };
    },

    async openSpend(actor, input) {
      // Кому можно — те же, чей расход примет recordSpend: владелец, получатель или тот, чей ответ на этом подключении уже идёт.
      const r = await pool.query(
        `INSERT INTO "llm_spend_open" ("id", "spenderId", "connectionId", "messageId", "provider", "model", "inputChars", "startedAt", "updatedAt")
         SELECT $1::uuid, $2::uuid, c."id", $4::uuid, $5, $6, $7::bigint, $8::timestamptz, $8::timestamptz
           FROM "llm_connection" c
          WHERE c."id" = $3::uuid AND (c."ownerId" = $2::uuid
             OR EXISTS (SELECT 1 FROM "llm_share" s WHERE s."connectionId" = c."id" AND s."granteeId" = $2::uuid)
             OR EXISTS (SELECT 1 FROM "chat_message" m JOIN "chat" h ON h."id" = m."chatId"
                         WHERE m."id" = $4::uuid AND m."connectionId" = c."id" AND h."ownerId" = $2::uuid))
         ON CONFLICT ("id") DO UPDATE SET "inputChars" = excluded."inputChars", "outputChars" = 0, "updatedAt" = excluded."updatedAt"
          WHERE "llm_spend_open"."spenderId" = excluded."spenderId"`,
        [input.id, actor.id, input.connectionId, input.messageId, input.provider, input.model, input.inputChars, input.at],
      );
      if (r.rowCount === 0) throw Object.assign(new Error('учёт расхода: начать запрос на этом подключении нельзя'), { code: 'NO_ACCESS' });
    },

    async recordSpend(actor, input) {
      if (!isUuid(actor.id) || !isUuid(input.connectionId)) return notFound;
      const row = await connectionRow(pool, input.connectionId);
      if (row === null) return notFound;
      // Пишет владелец, получатель с правом — или тот, чей ответ уже шёл, когда право забрали (п. 7: идущий ответ не
      // обрывается, его расход идёт владельцу). Ответ узнаётся по сообщению агента в своём чате с этим подключением.
      if (row.ownerId !== actor.id && (await sharedTo(pool, actor.id, row.id)) === null) {
        const started =
          input.messageId !== null &&
          isUuid(input.messageId) &&
          ((
            await pool.query(
              `SELECT 1 FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId"
               WHERE m."id" = $1 AND m."connectionId" = $2 AND c."ownerId" = $3`,
              [input.messageId, row.id, actor.id],
            )
          ).rowCount ?? 0) > 0;
        if (!started) {
          // Писать некуда и потом будет некуда: начатый запрос не должен всплывать при каждом подъёме.
          if (input.id !== undefined) await pool.query('DELETE FROM "llm_spend_open" WHERE "id" = $1 AND "spenderId" = $2', [input.id, actor.id]);
          return notFound;
        }
      }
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
      let applied = price && fits(units) ? appliedPrice(price, units) : null;
      let amount = applied ? costOf(units, applied) : 0;
      // Число не помещается в учёт: повтор записи не помог бы, и лимит остался бы закрыт навсегда (3.34). Пишется оценка.
      if (!fits(units) || !Number.isSafeInteger(amount)) {
        units = estimateUnits(input.inputChars, input.outputChars);
        estimated = true;
        applied = price ? appliedPrice(price, units) : null;
        amount = applied ? costOf(units, applied) : 0;
      }
      // Расход — на данные владельца (Т02.05), кто потратил — отдельно (Т02.15). Сообщения уже нет — строка без ссылки (3.34).
      // Расход записан — начатого запроса больше нет: одной командой (3.36). Порядок важен: updateMessage берёт сообщение, потом строку
      // начатого запроса. Здесь так же — сообщение, учёт и только затем удаление, иначе две записи могли бы ждать друг друга.
      await pool.query(
        `WITH msg AS MATERIALIZED (SELECT m."id" FROM "chat_message" m WHERE m."id" = $4 FOR KEY SHARE),
         spent AS (
           INSERT INTO "llm_spend" ("ownerId", "spenderId", "connectionId", "messageId", "provider", "model", "inputUnits", "cachedUnits",
             "cacheWriteUnits", "outputUnits", "price", "amount", "estimated", "at", "id")
           VALUES ($1, $2, $3, (SELECT "id" FROM msg), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, coalesce($15::uuid, gen_random_uuid()))
           ON CONFLICT ("id") DO NOTHING RETURNING 1
         )
         DELETE FROM "llm_spend_open" WHERE "id" = $15::uuid AND "spenderId" = $2 AND (SELECT count(*) FROM spent) >= 0`,
        [
          row.ownerId,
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
          input.id ?? null,
        ],
      );
      return { ok: true, value: { amount, estimated } };
    },

    async secret(actor, id) {
      const row = await visible(pool, actor, id);
      if (row === null) return notFound;
      const r = await pool.query<{ keySealed: Buffer }>('SELECT "keySealed" FROM "llm_connection" WHERE "id" = $1', [row.id]);
      const sealed = r.rows[0];
      if (!sealed) return notFound;
      if (sealed.keySealed.length === 0) return { ok: true, value: { provider: row.provider, key: '', baseUrl: row.baseUrl } };
      // Ключом личного владельца (п. 6): в сети ли владелец — не важно; заперто хранилище — PersonalClosedError.
      const plain = await keys().decryptPersonal(row.ownerId, new Uint8Array(sealed.keySealed));
      return { ok: true, value: { provider: row.provider, key: new TextDecoder().decode(plain), baseUrl: row.baseUrl } };
    },

    async shares(actor, id, at) {
      const row = await own(pool, actor, id);
      if (row === null) return notOwn(pool, actor, id);
      const { start, end } = periodOf(at, row.limitPeriod);
      const r = await pool.query<ShareRow>(
        `SELECT ${SHARE_COLUMNS} FROM "llm_share" s JOIN "user" u ON u."id" = s."granteeId"
         WHERE s."connectionId" = $1 ORDER BY s."createdAt", s."granteeId"`,
        [row.id],
      );
      const shares = [];
      for (const s of r.rows) {
        shares.push({
          share: toShare(s),
          limit: await statusOf(pool, row.id, s.limitAmount, s.limitPeriod, at, s.granteeId),
          spent: await spentIn(pool, row.id, start, end, s.granteeId),
        });
      }
      return {
        ok: true,
        value: { period: { period: row.limitPeriod, start, end }, own: { spent: await spentIn(pool, row.id, start, end, row.ownerId) }, shares },
      };
    },

    async grant(actor, id, emailInput) {
      const email = cleanShareEmail(emailInput);
      if (email === null) return { ok: false, error: 'bad-email' };
      if (!isUuid(actor.id)) return notFound;
      const row = await own(pool, actor, id);
      if (row === null) return notOwn(pool, actor, id);
      const u = await pool.query<{ id: string; email: string }>('SELECT "id", "email" FROM "user" WHERE lower("email") = lower($1)', [email]);
      const grantee = u.rows[0];
      if (!grantee) return { ok: false, error: 'unknown-person' };
      if (grantee.id === actor.id) return { ok: false, error: 'bad-email' };
      return inTransaction(async (client): Promise<LlmResult<{ share: LlmShare; created: boolean }>> => {
        await lockRoles(client, grantee.id);
        // Подключение могли удалить между проверками.
        if ((await own(client, actor, row.id, true)) === null) return notFound;
        const was = await shareOf(client, row.id, grantee.id);
        if (was) return { ok: true, value: { share: toShare(was), created: false } };
        // Нет основной у получателя — выданное становится основной, как первое своё (п. 3).
        const role: LlmRole | null = (await visibleRows(client, grantee.id)).some((x) => x.role === 'main') ? null : 'main';
        await client.query('INSERT INTO "llm_share" ("connectionId", "granteeId", "role") VALUES ($1, $2, $3)', [row.id, grantee.id, role]);
        await journal.record({
          action: 'llm-connection.shared',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: { provider: { after: row.provider }, name: { after: row.name }, grantee: { after: grantee.email }, role: { after: role } },
        });
        await notifySystem(client, journal, grantee, 'llm-access.granted', { connectionId: row.id, ...accessParams(actor, row) });
        const share = await shareOf(client, row.id, grantee.id);
        if (share === null) throw new Error('выдача: база не вернула строку');
        return { ok: true, value: { share: toShare(share), created: true } };
      });
    },

    async revoke(actor, id, personId) {
      if (!isUuid(actor.id) || !isUuid(personId)) return notFound;
      return inTransaction(async (client): Promise<LlmResult<void>> => {
        await lockRoles(client, personId);
        const row = await own(client, actor, id, true);
        if (row === null) return notOwn(client, actor, id);
        const share = await shareOf(client, row.id, personId, true);
        if (share === null) return notFound;
        await client.query('DELETE FROM "llm_share" WHERE "connectionId" = $1 AND "granteeId" = $2', [row.id, personId]);
        // Чаты и агенты получателя с этим подключением — как после удаления подключения (connectionMissing, 3.7).
        await client.query('UPDATE "chat" SET "connectionId" = NULL WHERE "ownerId" = $1 AND "connectionId" = $2', [personId, row.id]);
        await client.query('UPDATE "agent" SET "connectionId" = NULL WHERE "ownerId" = $1 AND "connectionId" = $2', [personId, row.id]);
        await journal.record({
          action: 'llm-connection.unshared',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: { provider: { after: row.provider }, name: { after: row.name }, grantee: { before: share.email } },
        });
        if (share.role === 'main') await promoteNext(client, actor, personId, 'share-revoked');
        await notifySystem(client, journal, { id: personId, email: share.email }, 'llm-access.revoked', { ...accessParams(actor, row), cause: 'revoked' });
        return { ok: true, value: undefined };
      });
    },

    async setPersonLimit(actor, id, personId, limit) {
      const clean = cleanLimit(limit);
      if (!clean.ok) return clean;
      const { amount } = clean;
      if (!isUuid(actor.id)) return notFound;
      return inTransaction(async (client): Promise<LlmResult<LlmShare>> => {
        const row = await own(client, actor, id, true);
        if (row === null) return notOwn(client, actor, id);
        const share = await shareOf(client, row.id, personId, true);
        if (share === null) return notFound;
        const was = share.limitAmount === null ? null : Number(share.limitAmount);
        const nextPeriod = amount === null ? share.limitPeriod : clean.period;
        if (was === amount && share.limitPeriod === nextPeriod) return { ok: true, value: toShare(share) };
        // Правило «без цены» 3.9 — и для лимита человеку (п. 5).
        if (amount !== null && row.defaultModel !== null && !(await hasPrice(client, row.provider, row.defaultModel))) {
          return { ok: false, error: 'no-price' };
        }
        await client.query(
          'UPDATE "llm_share" SET "limitAmount" = $3, "limitPeriod" = $4, "updatedAt" = now() WHERE "connectionId" = $1 AND "granteeId" = $2',
          [row.id, personId, amount, nextPeriod],
        );
        await journal.record({
          action: 'llm-connection.person-limit-changed',
          person: person(actor),
          object: { type: 'llm-connection', id: row.id },
          change: {
            provider: { after: row.provider },
            name: { after: row.name },
            grantee: { after: share.email },
            limit: { before: was, after: amount },
            period: { before: share.limitPeriod, after: nextPeriod },
          },
        });
        return { ok: true, value: toShare((await shareOf(client, row.id, personId)) as ShareRow) };
      });
    },
  };
}
