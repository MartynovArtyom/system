// Учёт расхода, таблица цен и лимит трат (карточка 3.9; Т02.32–Т02.38, Т02.40; договор #214 7919982824, принят
// 7919994229). Деньги — целые микродоллары (µUSD = 10^-6 USD), без дробей; цена — µUSD за 1 000 000 единиц
// поставщика. Здесь чистые правила (единицы ответа, сумма, период, оценка) и шов таблицы цен; лимит и учёт по
// подключению — в llm-connections.ts. По правилу шва SQL живёт здесь.
import type pg from 'pg';
import { isUuid, type FieldChange, type Journal, type JournalActor, type JsonValue } from './journal.js';
import { cleanModelId, isLlmProvider, type LlmProvider } from './llm-connections.js';

export const SPEND_CURRENCY = 'USD';
/** Единица цены в адресах и таблице: µUSD за миллион единиц поставщика. */
export const PRICE_UNIT = 'micro-usd-per-million';
/** Наибольшая цена за миллион единиц: $1 000 000 — с запасом выше любой страницы цен. */
export const MAX_PRICE = 1_000_000_000_000;
/** Лимит: от 1 µUSD до $1 000 000. */
export const MAX_LIMIT = 1_000_000_000_000;
/** Знаков на единицу в оценке, когда поставщик не вернул расход (договор, п. 3): с запасом для кириллицы и английского. */
export const CHARS_PER_UNIT = 3;

export const LIMIT_PERIODS = ['day', 'month'] as const;
export type LimitPeriod = (typeof LIMIT_PERIODS)[number];

export const PRICE_FIELDS = [
  'input',
  'output',
  'cachedInput',
  'cacheWrite',
  'tierThreshold',
  'tierInput',
  'tierOutput',
  'tierCachedInput',
  'tierCacheWrite',
] as const;
export type PriceField = (typeof PRICE_FIELDS)[number];

export interface LlmPrice {
  readonly provider: LlmProvider;
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cachedInput: number | null;
  readonly cacheWrite: number | null;
  readonly tierThreshold: number | null;
  readonly tierInput: number | null;
  readonly tierOutput: number | null;
  readonly tierCachedInput: number | null;
  readonly tierCacheWrite: number | null;
  readonly updatedAt: Date;
}

/** Единицы одного ответа по видам цены. */
export interface SpendUnits {
  readonly input: number;
  readonly cached: number;
  readonly cacheWrite: number;
  readonly output: number;
}

/** Расход, как его вернул адаптер (3.2/3.6): вход, выход и подробности поставщика как есть. */
export interface ProviderUsage {
  readonly input: number;
  readonly output: number;
  readonly extra: { readonly [key: string]: JsonValue } | null;
}

/** Состояние лимита подключения в текущем периоде. */
export interface LimitStatus {
  readonly amount: number;
  readonly period: LimitPeriod;
  readonly currency: typeof SPEND_CURRENCY;
  readonly spent: number;
  readonly periodStart: Date;
  readonly resetsAt: Date;
  readonly reached: boolean;
}

// ── Чистые правила ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Границы периода, в который попадает момент at. Сейчас по UTC (договор, п. 4): у установки ещё нет часового пояса;
 * когда появится, его подставят сюда, а записи расхода хранят момент — прошлое пересчитается без миграции.
 */
export function periodOf(at: Date, period: LimitPeriod, zone: 'UTC' = 'UTC'): { start: Date; end: Date } {
  void zone;
  const y = at.getUTCFullYear();
  const m = at.getUTCMonth();
  if (period === 'day') {
    const d = at.getUTCDate();
    return { start: new Date(Date.UTC(y, m, d)), end: new Date(Date.UTC(y, m, d + 1)) };
  }
  return { start: new Date(Date.UTC(y, m, 1)), end: new Date(Date.UTC(y, m + 1, 1)) };
}

const num = (v: JsonValue | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const obj = (v: JsonValue | undefined): { readonly [key: string]: JsonValue } =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as { readonly [key: string]: JsonValue }) : {};

/**
 * Единицы ответа по видам цены (договор, п. 2). Anthropic: вход без кеша, чтение и запись кеша — отдельными полями.
 * OpenAI и «совместимый»: чтение и запись кеша входят в prompt_tokens; вход = из кеша + запись + обычный
 * (3.29, #262), поэтому запись не больше остатка после чтения и ни одна единица не считается дважды. Google: кеш входит в promptTokenCount, размышления
 * (thoughtsTokenCount) в candidatesTokenCount не входят, а оплачиваются как выход.
 */
export function unitsOf(provider: LlmProvider, usage: ProviderUsage): SpendUnits {
  const extra = usage.extra ?? {};
  const input = Math.max(0, Math.floor(usage.input));
  const output = Math.max(0, Math.floor(usage.output));
  if (provider === 'anthropic') {
    return { input, cached: num(extra['cache_read_input_tokens']), cacheWrite: num(extra['cache_creation_input_tokens']), output };
  }
  if (provider === 'google') {
    const cached = Math.min(input, num(extra['cachedContentTokenCount']));
    return { input: input - cached, cached, cacheWrite: 0, output: output + num(extra['thoughtsTokenCount']) };
  }
  const details = obj(extra['prompt_tokens_details']);
  const cached = Math.min(input, num(details['cached_tokens']));
  const cacheWrite = Math.min(input - cached, num(details['cache_write_tokens']));
  return { input: input - cached - cacheWrite, cached, cacheWrite, output };
}

/** Оценка единиц, когда поставщик расхода не вернул (договор, п. 3): знаки / 3 с округлением вверх. */
export function estimateUnits(inputChars: number, outputChars: number): SpendUnits {
  return { input: Math.ceil(Math.max(0, inputChars) / CHARS_PER_UNIT), cached: 0, cacheWrite: 0, output: Math.ceil(Math.max(0, outputChars) / CHARS_PER_UNIT) };
}

/** Применённые цены ответа — снимок для учёта. */
export interface AppliedPrice {
  readonly input: number;
  readonly output: number;
  readonly cachedInput: number;
  readonly cacheWrite: number;
  readonly tier: boolean;
}

/** Какие цены применяются к ответу: выше порога (вход целиком) — весь ответ по ценам порога (договор, п. 2). */
export function appliedPrice(price: LlmPrice, units: SpendUnits): AppliedPrice {
  const promptUnits = units.input + units.cached + units.cacheWrite;
  if (price.tierThreshold !== null && price.tierInput !== null && price.tierOutput !== null && promptUnits > price.tierThreshold) {
    return {
      input: price.tierInput,
      output: price.tierOutput,
      cachedInput: price.tierCachedInput ?? price.tierInput,
      cacheWrite: price.tierCacheWrite ?? price.tierInput,
      tier: true,
    };
  }
  return { input: price.input, output: price.output, cachedInput: price.cachedInput ?? price.input, cacheWrite: price.cacheWrite ?? price.input, tier: false };
}

/** Сумма ответа в µUSD: Σ(единицы × цена за миллион) / 1 000 000, вверх один раз на ответ; целыми (BigInt). */
export function costOf(units: SpendUnits, price: AppliedPrice): number {
  const b = (n: number): bigint => BigInt(Math.max(0, Math.floor(n)));
  const total =
    b(units.input) * b(price.input) + b(units.cached) * b(price.cachedInput) + b(units.cacheWrite) * b(price.cacheWrite) + b(units.output) * b(price.output);
  const million = 1_000_000n;
  return Number((total + million - 1n) / million);
}

// ── Таблица цен (Т02.40) ─────────────────────────────────────────────────────────────────────────────────────────

export type LlmPriceError = 'forbidden' | 'bad-provider' | 'bad-model' | `bad-${PriceField}` | 'not-found';
export type LlmPriceResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: LlmPriceError };

export interface LlmPrices {
  /** Вся таблица, по поставщику и модели. */
  list(): Promise<LlmPrice[]>;
  /** Цена модели поставщика или null. */
  get(provider: LlmProvider, model: string): Promise<LlmPrice | null>;
  /** Может ли человек править таблицу (право «Система», сейчас Мастер) — проверка до чтения тела запроса. */
  canEdit(actor: JournalActor): Promise<boolean>;
  /** Поставить или поправить строку (только Мастер — право «Система»); запись журнала до фиксации, повтор без записи. */
  put(actor: JournalActor, input: { readonly [key: string]: unknown }): Promise<LlmPriceResult<LlmPrice>>;
  /** Убрать строку (только Мастер); нет такой — без ошибки и без записи. */
  remove(actor: JournalActor, provider: unknown, model: unknown): Promise<LlmPriceResult<void>>;
}

interface PriceRow {
  provider: LlmProvider;
  model: string;
  input: string;
  output: string;
  cachedInput: string | null;
  cacheWrite: string | null;
  tierThreshold: string | null;
  tierInput: string | null;
  tierOutput: string | null;
  tierCachedInput: string | null;
  tierCacheWrite: string | null;
  updatedAt: Date;
}

export const PRICE_COLUMNS =
  '"provider", "model", "input", "output", "cachedInput", "cacheWrite", "tierThreshold", "tierInput", "tierOutput", "tierCachedInput", "tierCacheWrite", "updatedAt"';

const n = (v: string | null): number | null => (v === null ? null : Number(v));

export function toPrice(r: PriceRow): LlmPrice {
  return {
    provider: r.provider,
    model: r.model,
    input: Number(r.input),
    output: Number(r.output),
    cachedInput: n(r.cachedInput),
    cacheWrite: n(r.cacheWrite),
    tierThreshold: n(r.tierThreshold),
    tierInput: n(r.tierInput),
    tierOutput: n(r.tierOutput),
    tierCachedInput: n(r.tierCachedInput),
    tierCacheWrite: n(r.tierCacheWrite),
    updatedAt: r.updatedAt,
  };
}

/** Целое µUSD (или единиц для порога) в допустимых пределах; null разрешён для необязательных полей. */
function cleanAmount(v: unknown, optional: boolean, min: number): number | null | undefined {
  if (v === undefined || v === null) return optional ? null : undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > MAX_PRICE) return undefined;
  return v;
}

type PriceValues = Record<PriceField, number | null>;

/** Разбор строки цены: обязательны input и output; порог — вместе с ценами выше порога. */
export function cleanPrice(input: { readonly [key: string]: unknown }): LlmPriceResult<{ provider: LlmProvider; model: string; values: PriceValues }> {
  if (!isLlmProvider(input['provider'])) return { ok: false, error: 'bad-provider' };
  const model = cleanModelId(input['model']);
  if (typeof model !== 'string') return { ok: false, error: 'bad-model' };
  const values = {} as PriceValues;
  for (const f of PRICE_FIELDS) {
    const required = f === 'input' || f === 'output';
    const v = cleanAmount(input[f], !required, f === 'tierThreshold' ? 1 : 0);
    if (v === undefined) return { ok: false, error: `bad-${f}` };
    values[f] = v;
  }
  const tier = values.tierThreshold !== null;
  if (tier !== (values.tierInput !== null)) return { ok: false, error: tier ? 'bad-tierInput' : 'bad-tierThreshold' };
  if (tier !== (values.tierOutput !== null)) return { ok: false, error: tier ? 'bad-tierOutput' : 'bad-tierThreshold' };
  if (!tier && (values.tierCachedInput !== null || values.tierCacheWrite !== null)) return { ok: false, error: 'bad-tierThreshold' };
  return { ok: true, value: { provider: input['provider'], model, values } };
}

export function createLlmPrices(pool: pg.Pool, journal: Journal): LlmPrices {
  async function isMaster(personId: string): Promise<boolean> {
    if (!isUuid(personId)) return false;
    const r = await pool.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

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

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  return {
    canEdit: (actor) => isMaster(actor.id),

    async list() {
      const r = await pool.query<PriceRow>(`SELECT ${PRICE_COLUMNS} FROM "llm_price" ORDER BY "provider", "model"`);
      return r.rows.map(toPrice);
    },

    async get(provider, model) {
      const r = await pool.query<PriceRow>(`SELECT ${PRICE_COLUMNS} FROM "llm_price" WHERE "provider" = $1 AND "model" = $2`, [provider, model]);
      return r.rows[0] ? toPrice(r.rows[0]) : null;
    },

    async put(actor, input) {
      // Право — первым: без права «Система» ответ один, что бы ни было в теле.
      if (!(await isMaster(actor.id))) return { ok: false, error: 'forbidden' };
      const clean = cleanPrice(input);
      if (!clean.ok) return clean;
      const { provider, model, values } = clean.value;
      return inTransaction(async (client): Promise<LlmPriceResult<LlmPrice>> => {
        const cur = await client.query<PriceRow>(
          `SELECT ${PRICE_COLUMNS} FROM "llm_price" WHERE "provider" = $1 AND "model" = $2 FOR UPDATE`,
          [provider, model],
        );
        const before = cur.rows[0] ? toPrice(cur.rows[0]) : null;
        const change: Record<string, FieldChange> = {};
        for (const f of PRICE_FIELDS) {
          const was = before ? before[f] : undefined;
          if (was !== values[f]) change[f] = before ? { before: was ?? null, after: values[f] } : { after: values[f] };
        }
        if (before && Object.keys(change).length === 0) return { ok: true, value: before };
        const r = await client.query<PriceRow>(
          `INSERT INTO "llm_price" ("provider", "model", ${PRICE_FIELDS.map((f) => `"${f}"`).join(', ')}, "updatedAt")
           VALUES ($1, $2, ${PRICE_FIELDS.map((_, i) => `$${i + 3}`).join(', ')}, now())
           ON CONFLICT ("provider", "model") DO UPDATE SET ${PRICE_FIELDS.map((f) => `"${f}" = EXCLUDED."${f}"`).join(', ')}, "updatedAt" = now()
           RETURNING ${PRICE_COLUMNS}`,
          [provider, model, ...PRICE_FIELDS.map((f) => values[f])],
        );
        await journal.record({
          action: 'llm-price.changed',
          person: person(actor),
          object: { type: 'llm-price', id: `${provider}/${model}` },
          change: { provider: { after: provider }, model: { after: model }, ...change },
        });
        return { ok: true, value: toPrice(r.rows[0] as PriceRow) };
      });
    },

    async remove(actor, provider, model) {
      if (!(await isMaster(actor.id))) return { ok: false, error: 'forbidden' };
      if (!isLlmProvider(provider)) return { ok: false, error: 'bad-provider' };
      const m = cleanModelId(model);
      if (typeof m !== 'string') return { ok: false, error: 'bad-model' };
      return inTransaction(async (client): Promise<LlmPriceResult<void>> => {
        const r = await client.query<PriceRow>(`DELETE FROM "llm_price" WHERE "provider" = $1 AND "model" = $2 RETURNING ${PRICE_COLUMNS}`, [provider, m]);
        const row = r.rows[0];
        if (!row) return { ok: true, value: undefined };
        const was = toPrice(row);
        const change: Record<string, FieldChange> = { provider: { before: provider }, model: { before: m } };
        for (const f of PRICE_FIELDS) if (was[f] !== null) change[f] = { before: was[f] };
        await journal.record({ action: 'llm-price.deleted', person: person(actor), object: { type: 'llm-price', id: `${provider}/${m}` }, change });
        return { ok: true, value: undefined };
      });
    },
  };
}
