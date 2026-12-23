// Подключения к моделям: адреса /api/me/llm-connections (карточка 3.2; Т02.01, Т02.02, Т02.03, Т02.19, Т02.28, Т02.29).
// Договор адресов — #184 7904653327, дополнения 7904795878 (поле store) и 7904862055 («совместимый» в частной сети).
// Карточка 3.6 (Т02.06, Т02.20, Т02.21, Т02.30, Т02.31; договор #194 7908541601): google, «совместимый» с публичным
// адресом для всех, основная и вторая, что отвечает новому чату.
// Право и хранение — в @system/db (LlmConnections): человек видит и трогает только свои подключения, ключ поставщика
// шифруется ключом личного владельца. Здесь — HTTP, проверка адреса «совместимого», предел обращений к поставщикам
// и перевод отказов в ответы. Ключ не уходит ни в ответ, ни в лог, ни в текст ошибки.
// Карточка 3.9 (Т02.32–Т02.38, Т02.40; договор #214 7919982824): лимит трат на подключение и таблица цен /api/llm-prices.
// Карточка 3.31 (Т02.45–Т02.47; договор #298 7963403819): поставщик по ключу или адресу (llm-detect.ts), подключение без
// ключа, средняя модель по умолчанию сразу после ключа.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  KEYS_UNAVAILABLE,
  PERSONAL_ABSENT,
  PERSONAL_CLOSED,
  type JournalActor,
  type LlmConnection,
  type LlmConnectionError,
  type LlmConnections,
  type LlmConnectionSecret,
  type LlmShare,
  type LimitStatus,
  type LlmPrice,
  type LlmPriceError,
  type LlmPrices,
  type PersonalKeys,
  isProviderKey,
  PRICE_UNIT,
  SPEND_CURRENCY,
  type ModelProvider,
} from '@system/db';
import { createAdapter, isModelError, ModelError, type AdapterOptions, type ModelAdapter, type ModelInfo } from '@system/models';
import type { WhoAmI } from './auth.js';
import { isPrivateLiteral } from './backup-store.js';
import { HttpError, readJson } from './http.js';
import { detectDestination, freeName, KNOWN_PROVIDERS, middleModel } from './llm-detect.js';
import { checkPublicUrl, createGuardedFetch, type Resolve } from './model-address.js';
import { modelHasTools } from './prompt.js';
import { RateLimiter, RULES } from './rate-limit.js';

export const LLM_CONNECTIONS_API = '/api/me/llm-connections';

/** Таблица цен моделей (3.9, Т02.40). */
export const LLM_PRICES_API = '/api/llm-prices';

export function isLlmConnectionsPath(path: string): boolean {
  return path === LLM_CONNECTIONS_API || path.startsWith(`${LLM_CONNECTIONS_API}/`) || path === LLM_PRICES_API;
}

const ID = '([0-9A-Za-z-]{1,64})';
const ONE_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}$`);
const CHECK_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/check$`);
const MODELS_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/models$`);
const DEFAULT_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/default-model$`);
const ROLE_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/role$`);
const LIMIT_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/limit$`);
const SHARES_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/shares$`);
const SHARE_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/shares/${ID}$`);
const SHARE_LIMIT_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/shares/${ID}/limit$`);

/** Состояние хранилища ключей для экрана (#184 7904795878): до ввода ключа видно, можно ли его сохранить. */
export type StoreState = 'open' | 'closed' | 'absent' | 'unavailable';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

function send(res: ServerResponse, status: number, body: unknown, head = false, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(head || status === 204 ? undefined : JSON.stringify(body));
}

/**
 * Состояние лимита для ответа (3.9, договор #214, п. 4): суммы — целые µUSD. hidden — общий лимит владельца у
 * получателя (3.10, договор #220, п. 5): суммы не раскрываются, остаются период и сброс.
 */
export const limitJson = (s: LimitStatus, hidden = false) => ({
  amount: hidden ? null : s.amount,
  period: s.period,
  currency: s.currency,
  spent: hidden ? null : s.spent,
  periodStart: s.periodStart.toISOString(),
  resetsAt: s.resetsAt.toISOString(),
  reached: s.reached,
});

export const connectionJson = (c: LlmConnection, limit?: LimitStatus | null) => ({
  id: c.id,
  provider: c.provider,
  name: c.name,
  baseUrl: c.baseUrl,
  keyLast4: c.keyLast4,
  defaultModel: c.defaultModel,
  // Получит ли модель по умолчанию память и инструменты (3.24); null — модели нет.
  defaultModelTools: c.defaultModel === null ? null : modelHasTools(c.provider, c.defaultModel),
  role: c.role,
  limit: c.limitAmount === null ? null : limit ? limitJson(limit) : null,
  // Своё — null; выданное — от кого (3.10, договор #220, п. 3).
  shared: c.shared ? { from: { id: c.shared.from.id, email: c.shared.from.email } } : null,
  createdAt: c.createdAt.toISOString(),
});

/** Выдача для владельца (3.10): кому, роль у него, его лимит (статус) и расход за текущий период подключения. */
export const shareJson = (s: LlmShare, limit: LimitStatus | null, spent?: number) => ({
  person: { id: s.person.id, email: s.person.email },
  role: s.role,
  limit: s.limitAmount === null ? null : limit ? limitJson(limit) : null,
  ...(spent === undefined ? {} : { spent }),
  createdAt: s.createdAt.toISOString(),
});

export const priceJson = (p: LlmPrice) => ({
  provider: p.provider,
  model: p.model,
  input: p.input,
  output: p.output,
  cachedInput: p.cachedInput,
  cacheWrite: p.cacheWrite,
  tierThreshold: p.tierThreshold,
  tierInput: p.tierInput,
  tierOutput: p.tierOutput,
  tierCachedInput: p.tierCachedInput,
  tierCacheWrite: p.tierCacheWrite,
  updatedAt: p.updatedAt.toISOString(),
});

const FIELD: Partial<Record<LlmConnectionError, string>> = {
  'bad-provider': 'provider',
  'bad-name': 'name',
  'bad-key': 'key',
  'bad-url': 'baseUrl',
  'bad-model': 'model',
  'bad-role': 'role',
  'bad-amount': 'amount',
  'bad-period': 'period',
  'bad-email': 'email',
};

function fail(error: LlmConnectionError): never {
  if (error === 'not-found') throw new HttpError(404, { error: 'not-found' });
  if (error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
  if (error === 'main-required') throw new HttpError(409, { error: 'main-required' });
  if (error === 'no-price') throw new HttpError(409, { error: 'no-price' });
  if (error === 'unknown-person') throw new HttpError(404, { error: 'unknown-person' });
  throw new HttpError(400, { error: 'bad-request', field: FIELD[error] ?? 'body' });
}

/** Список моделей для экрана: по id. tools — получит ли модель память и инструменты (3.24). */
const modelsJson = (provider: ModelProvider, models: readonly ModelInfo[]) =>
  [...models].sort((a, b) => a.id.localeCompare(b.id)).map((x) => ({ id: x.id, name: x.name, tools: modelHasTools(provider, x.id) }));

/** Поле формы: пустое или не пришло — null; не строка — 400 с полем. */
function filled(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new HttpError(400, { error: 'bad-request', field });
  return v.trim() === '' ? null : v;
}

/** Адрес «совместимого» читается как URL http(s); иначе null. */
function parseUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Адрес «совместимого» в частной сети числом (#184 7904862055; договор 3.6 #194 7908541601, п. 2): http или https,
 * петля или частная сеть числом. Такой заводит только Мастер; запросы идут без проверки адреса соединения.
 * Имя (в том числе localhost) — как любое имя: разрешается и проверяется, во внутреннюю сеть — address-refused.
 */
export function compatibleUrlAllowed(raw: unknown): boolean {
  const url = parseUrl(raw);
  return url !== null && url.hostname !== 'localhost' && isPrivateLiteral(url.hostname);
}

export interface LlmConnectionRoutesOptions {
  readonly llm: LlmConnections | undefined;
  readonly keys: PersonalKeys | undefined;
  readonly whoAmI: WhoAmI;
  /** Запросы к поставщикам (в модульных тестах — записанные ответы). */
  readonly adapterOptions?: LlmServiceOptions;
  /** Часы для предела обращений (модульные тесты). */
  readonly now?: () => number;
  /** Разрешение имён для проверки адреса «совместимого» при сохранении (модульные тесты). */
  readonly resolve?: Resolve;
  /** Общий с чатом предел обращений к поставщику (карточка 3.7: проверка выбора модели чата). */
  readonly providerLimit?: RateLimiter;
  /** Таблица цен (3.9); без неё /api/llm-prices отвечает 503. */
  readonly prices?: LlmPrices;
  /** Предел выдач по почте на человека (3.10; модульные тесты). */
  readonly shareLimit?: RateLimiter;
}

function priceFail(error: LlmPriceError): never {
  if (error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
  if (error === 'not-found') throw new HttpError(404, { error: 'not-found' });
  throw new HttpError(400, { error: 'bad-request', field: error.slice('bad-'.length) });
}

export type LlmConnectionHandler = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<void>;

export interface LlmService {
  /**
   * Адаптер модели для своего подключения человека (для потока 3.4, #184 7904945003). Ключ расшифровывается здесь
   * и живёт только в памяти адаптера. Нет подключения или оно чужое — HttpError 404; хранилище — ошибки шва 2.4.
   */
  adapterFor(actor: JournalActor, connectionId: string): Promise<ModelAdapter>;
  /** Адаптер по ещё не сохранённому подключению: проверка ключа до записи (3.31). Те же правила адреса. */
  adapterOf(secret: LlmConnectionSecret): ModelAdapter;
  /**
   * Что отвечает новому чату без своего выбора (Т02.21, Т02.30; для 3.4 и 3.7): основное подключение человека и его
   * модель по умолчанию. Нет подключений — ModelError no-connection; у основной не выбрана модель — no-model.
   */
  defaultFor(actor: JournalActor): Promise<{ readonly connectionId: string; readonly provider: LlmConnection['provider']; readonly model: string; readonly adapter: ModelAdapter }>;
}

export interface LlmServiceOptions extends AdapterOptions {
  /**
   * fetch для «совместимого» вне частной сети (по умолчанию — с проверкой адреса соединения, model-address.ts).
   * Модульные тесты подменяют его записанными ответами.
   */
  readonly publicCompatibleFetch?: typeof fetch;
}

export function createLlmService(llm: LlmConnections | undefined, adapterOptions: LlmServiceOptions = {}): LlmService {
  const { publicCompatibleFetch, ...base } = adapterOptions;
  let guarded: typeof fetch | undefined = publicCompatibleFetch;
  async function adapterFor(actor: JournalActor, connectionId: string): Promise<ModelAdapter> {
    if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });
    const s = await llm.secret(actor, connectionId);
    if (!s.ok) fail(s.error);
    return adapterOf(s.value);
  }
  function adapterOf({ provider, key, baseUrl }: LlmConnectionSecret): ModelAdapter {
    if (provider === 'openai-compatible' && baseUrl !== null && !compatibleUrlAllowed(baseUrl)) {
      // Вне частной сети — только https и только через fetch с проверкой адреса соединения (#194 7908541601, п. 2).
      if (parseUrl(baseUrl)?.protocol !== 'https:') throw new ModelError('address-refused');
      guarded ??= createGuardedFetch();
      return createAdapter({ provider, key, baseUrl }, { ...base, fetch: guarded });
    }
    return createAdapter({ provider, key, baseUrl }, base);
  }
  return {
    adapterFor,
    adapterOf,
    async defaultFor(actor) {
      if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });
      const main = await llm.main(actor);
      if (main === null) throw new ModelError('no-connection');
      if (main.defaultModel === null) throw new ModelError('no-model');
      return { connectionId: main.id, provider: main.provider, model: main.defaultModel, adapter: await adapterFor(actor, main.id) };
    },
  };
}

export function createLlmConnectionRoutes(options: LlmConnectionRoutesOptions): LlmConnectionHandler {
  const { llm, keys, whoAmI } = options;
  const service = createLlmService(llm, options.adapterOptions);
  const resolve = options.resolve;
  const providerLimit = options.providerLimit ?? new RateLimiter(RULES.modelProvider, options.now);
  const clock = options.now ?? Date.now;
  const shareLimit = options.shareLimit ?? new RateLimiter(RULES.llmShare, options.now);

  /** Менять может только владелец: выданное — 403, чужое и несуществующее — 404; до чтения тела (3.10, п. 2). */
  async function ownerOnly(actor: JournalActor, id: string): Promise<void> {
    if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });
    const seen = await llm.get(actor, id);
    if (!seen.ok) fail(seen.error);
    if (seen.value.shared) fail('forbidden');
  }

  /** Лимит человеку на сейчас — из отчёта по выдачам (одна выдача). */
  async function shareStatus(actor: JournalActor, id: string, share: LlmShare): Promise<LimitStatus | null> {
    if (!llm || share.limitAmount === null) return null;
    const r = await llm.shares(actor, id, new Date(clock()));
    return r.ok ? (r.value.shares.find((x) => x.share.person.id === share.person.id)?.limit ?? null) : null;
  }

  /** Подключения с состоянием лимита на сейчас (3.9). */
  async function withLimits(actor: JournalActor, list: readonly LlmConnection[]) {
    if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });
    const limits = list.some((c) => c.limitAmount !== null) ? await llm.limits(actor, new Date(clock())) : new Map<string, LimitStatus>();
    return list.map((c) => connectionJson(c, limits.get(c.id) ?? null));
  }

  async function store(actor: JournalActor): Promise<StoreState> {
    if (!keys) return 'unavailable';
    try {
      const s = await keys.state(actor);
      if (s === 'open') return 'open';
      if (s === 'absent') return 'absent';
      // Хранилище не Системы (foreign) для человека значит то же, что заперто: ключ не сохранить и не прочесть.
      return 'closed';
    } catch {
      return 'unavailable';
    }
  }

  /**
   * Обращение к поставщику: своё подключение, затем предел на человека, затем адаптер; отказ поставщика — 502 с
   * причиной. Несуществующее подключение предел не тратит (замечание ревьюера 3.2).
   */
  async function provider<T>(actor: JournalActor, id: string, work: (adapter: ModelAdapter) => Promise<T>): Promise<T> {
    if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });
    const own = await llm.get(actor, id);
    if (!own.ok) fail(own.error);
    if (!providerLimit.take(actor.id)) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(providerLimit.retryAfterSeconds(actor.id)) });
    }
    try {
      return await work(await service.adapterFor(actor, id));
    } catch (err) {
      if (isModelError(err)) throw new HttpError(502, { error: err.reason });
      throw err;
    }
  }

  /**
   * Поставить среднюю модель (слова владельца 22.12, 19:20Z) после удачной проверки ключа. Уже выбранную человеком не
   * трогает. Модель без цены не проходит лимит (3.9) — тогда только из моделей с ценой в таблице.
   */
  async function setMiddle(actor: JournalActor, id: string, models: readonly ModelInfo[]) {
    if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });
    const now = await llm.get(actor, id);
    if (!now.ok) fail(now.error);
    let connection = now.value;
    if (connection.defaultModel === null) {
      const table = ((await options.prices?.list()) ?? []).filter((p) => p.provider === connection.provider);
      for (const pricedOnly of [false, true]) {
        const model = middleModel(models, table, pricedOnly);
        if (model === null) break;
        const set = await llm.setDefaultModel(actor, id, model, { ifEmpty: true });
        if (set.ok) connection = set.value;
        else if (set.error !== 'no-price') fail(set.error);
        if (set.ok) break;
      }
    }
    return (await withLimits(actor, [connection]))[0];
  }

  /**
   * Подключить с проверкой (3.31): ключ проверяется списком моделей до записи. Неверный ключ — 502, ничего не сохранено;
   * другой отказ или исчерпанный предел обращений — подключение остаётся с причиной, имя модели впишет человек.
   */
  async function connect(actor: JournalActor, secret: LlmConnectionSecret, create: (verify: () => Promise<void>) => ReturnType<LlmConnections['create']>) {
    let models: readonly ModelInfo[] | null = null;
    let reason: string | null = null;
    const created = await create(async () => {
      if (!providerLimit.take(actor.id)) {
        reason = 'too-many';
        return;
      }
      try {
        models = await service.adapterOf(secret).listModels();
      } catch (err) {
        if (!isModelError(err)) throw err;
        if (err.reason === 'bad-key') throw new HttpError(502, { error: err.reason });
        reason = err.reason;
      }
    });
    if (!created.ok) fail(created.error);
    if (models === null) return { connection: connectionJson(created.value), models, reason };
    return { connection: await setMiddle(actor, created.value.id, models), models: modelsJson(created.value.provider, models) };
  }

  return async (req, res, path, method) => {
    const head = method === 'HEAD';
    const user = await whoAmI(req);
    if (!user) return send(res, 401, { error: 'not-signed-in' }, head);
    const actor: JournalActor = { id: user.id, email: user.email ?? user.id };
    try {
      if (path === LLM_PRICES_API) {
        const prices = options.prices;
        if (!prices) throw new HttpError(503, { error: 'unavailable' });
        if (method === 'GET' || head) {
          return send(res, 200, { currency: SPEND_CURRENCY, unit: PRICE_UNIT, prices: (await prices.list()).map(priceJson) }, head);
        }
        // Изменять — только право «Система»: проверка до чтения тела, не Мастеру всегда 403, что бы ни было в теле.
        if ((method === 'PUT' || method === 'DELETE') && !(await prices.canEdit(actor))) throw new HttpError(403, { error: 'forbidden' });
        if (method === 'PUT') {
          const r = await prices.put(actor, await readJson(req));
          if (!r.ok) priceFail(r.error);
          return send(res, 200, { price: priceJson(r.value) });
        }
        if (method === 'DELETE') {
          const body = await readJson(req);
          const r = await prices.remove(actor, body['provider'], body['model']);
          if (!r.ok) priceFail(r.error);
          return send(res, 200, { ok: true });
        }
        throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD, PUT, DELETE' });
      }

      if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });

      if (path === LLM_CONNECTIONS_API) {
        if (method === 'GET' || head) {
          const [list, state] = await Promise.all([llm.list(actor), store(actor)]);
          return send(res, 200, { store: state, connections: await withLimits(actor, list) }, head);
        }
        if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD, POST' });
        const body = await readJson(req);
        const key = filled(body['key'], 'key');
        const address = filled(body['baseUrl'], 'baseUrl');
        const found = detectDestination({ provider: body['provider'], baseUrl: address, key });
        if (!found.ok && (found.error === 'bad-provider' || found.error === 'bad-url')) fail(found.error);
        // Ключ не того вида или его нет — раньше вопроса «чей он».
        if (key === null ? address === null || (found.ok && found.value.provider !== 'openai-compatible') : !isProviderKey(key)) fail('bad-key');
        if (!found.ok) {
          // Ничего не сохранено и никуда не отправлено: экран спрашивает, чей ключ, или адрес.
          if (found.error === 'address-needed') throw new HttpError(400, { error: 'address-needed', field: 'baseUrl' });
          throw new HttpError(400, { error: 'provider-unknown', field: 'provider', providers: KNOWN_PROVIDERS });
        }
        const { provider: prov, baseUrl, known, label } = found.value;
        let privateNetwork = false;
        if (prov === 'openai-compatible' && !known) {
          const url = parseUrl(baseUrl);
          if (url === null) throw new HttpError(400, { error: 'bad-request', field: 'baseUrl' });
          privateNetwork = compatibleUrlAllowed(url.href);
          if (!privateNetwork) {
            // Вне частной сети — для всех, но только https и только на внешние адреса (#194 7908541601, п. 2).
            const problem = await checkPublicUrl(url.href, resolve);
            if (problem !== null) throw new HttpError(400, { error: problem, field: 'baseUrl' });
          }
        }
        const name = body['name'] ?? freeName(label, (await llm.list(actor)).map((c) => c.name));
        const input = { provider: prov, name, key, ...(baseUrl === null ? {} : { baseUrl }), privateNetwork };
        if (body['auto'] !== undefined) {
          if (body['auto'] !== true) throw new HttpError(400, { error: 'bad-request', field: 'auto' });
          const made = await connect(actor, { provider: prov, key: key ?? '', baseUrl }, (verify) => llm.create(actor, { ...input, verify }));
          return send(res, 201, made, false, 'reason' in made && made.reason === 'too-many' ? { 'Retry-After': String(providerLimit.retryAfterSeconds(actor.id)) } : {});
        }
        const created = await llm.create(actor, input);
        if (!created.ok) fail(created.error);
        return send(res, 201, { connection: connectionJson(created.value) });
      }

      let m = ONE_RE.exec(path);
      if (m) {
        if (method !== 'DELETE') throw new HttpError(405, { error: 'method' }, { Allow: 'DELETE' });
        const removed = await llm.remove(actor, m[1] as string);
        if (!removed.ok) fail(removed.error);
        return send(res, 204, null);
      }
      if ((m = CHECK_RE.exec(path))) {
        if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
        // Проверка ключа — дело владельца: получателю выданного — 403 до чтения тела (3.10, договор #220, п. 2).
        const seen = await llm.get(actor, m[1] as string);
        if (seen.ok && seen.value.shared) fail('forbidden');
        await readJson(req);
        if (seen.ok && seen.value.defaultModel === null) {
          // Модели по умолчанию ещё нет (первая проверка не удалась) — удачная проверка ставит среднюю (3.31, Т02.48).
          const models = await provider(actor, m[1] as string, (a) => a.listModels());
          return send(res, 200, { ok: true, connection: await setMiddle(actor, m[1] as string, models) });
        }
        await provider(actor, m[1] as string, (a) => a.check());
        return send(res, 200, { ok: true });
      }
      if ((m = MODELS_RE.exec(path))) {
        if (method !== 'GET' && !head) throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD' });
        const { provider: kind, value: models } = await provider(actor, m[1] as string, async (a) => ({ provider: a.provider, value: await a.listModels() }));
        return send(res, 200, { models: modelsJson(kind, models) }, head);
      }
      if ((m = DEFAULT_RE.exec(path))) {
        if (method !== 'PUT') throw new HttpError(405, { error: 'method' }, { Allow: 'PUT' });
        await ownerOnly(actor, m[1] as string);
        const body = await readJson(req);
        if (body['auto'] !== undefined) {
          if (body['auto'] !== true || body['model'] !== undefined) throw new HttpError(400, { error: 'bad-request', field: 'auto' });
          const { provider: kind, value: models } = await provider(actor, m[1] as string, async (a) => ({ provider: a.provider, value: await a.listModels() }));
          return send(res, 200, { connection: await setMiddle(actor, m[1] as string, models), models: modelsJson(kind, models) });
        }
        if (!Object.prototype.hasOwnProperty.call(body, 'model')) throw new HttpError(400, { error: 'bad-request', field: 'model' });
        const updated = await llm.setDefaultModel(actor, m[1] as string, body['model']);
        if (!updated.ok) fail(updated.error);
        return send(res, 200, { connection: (await withLimits(actor, [updated.value]))[0] });
      }
      if ((m = ROLE_RE.exec(path))) {
        if (method !== 'PUT') throw new HttpError(405, { error: 'method' }, { Allow: 'PUT' });
        const body = await readJson(req);
        if (!Object.prototype.hasOwnProperty.call(body, 'role')) throw new HttpError(400, { error: 'bad-request', field: 'role' });
        const updated = await llm.setRole(actor, m[1] as string, body['role']);
        if (!updated.ok) fail(updated.error);
        return send(res, 200, { store: await store(actor), connections: await withLimits(actor, updated.value) });
      }
      if ((m = LIMIT_RE.exec(path))) {
        if (method !== 'PUT' && method !== 'DELETE') throw new HttpError(405, { error: 'method' }, { Allow: 'PUT, DELETE' });
        let limit: { amount: unknown; period?: unknown } | null = null;
        if (method === 'PUT') {
          await ownerOnly(actor, m[1] as string);
          const body = await readJson(req);
          limit = { amount: body['amount'], period: body['period'] };
        }
        const updated = await llm.setLimit(actor, m[1] as string, limit);
        if (!updated.ok) {
          if (updated.error === 'no-price') throw new HttpError(409, { error: 'no-price', field: 'defaultModel' });
          fail(updated.error);
        }
        return send(res, 200, { store: await store(actor), connections: await withLimits(actor, await llm.list(actor)) });
      }
      if ((m = SHARES_RE.exec(path))) {
        const id = m[1] as string;
        if (method === 'GET' || head) {
          const r = await llm.shares(actor, id, new Date(clock()));
          if (!r.ok) fail(r.error);
          const { period, own, shares } = r.value;
          return send(
            res,
            200,
            {
              period: { period: period.period, start: period.start.toISOString(), end: period.end.toISOString() },
              own: { spent: own.spent },
              shares: shares.map((x) => shareJson(x.share, x.limit, x.spent)),
            },
            head,
          );
        }
        if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD, POST' });
        // Право — до чтения тела: получателю 403, чужое 404 (как 3.9).
        await ownerOnly(actor, id);
        // Выдача по почте говорит, есть ли такой человек в установке: предел на человека (договор #220, правка 7926540690).
        if (!shareLimit.take(actor.id)) {
          throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(shareLimit.retryAfterSeconds(actor.id)) });
        }
        const body = await readJson(req);
        const r = await llm.grant(actor, id, body['email']);
        if (!r.ok) fail(r.error);
        const status = await shareStatus(actor, id, r.value.share);
        return send(res, r.value.created ? 201 : 200, { share: shareJson(r.value.share, status) });
      }
      if ((m = SHARE_RE.exec(path))) {
        if (method !== 'DELETE') throw new HttpError(405, { error: 'method' }, { Allow: 'DELETE' });
        const r = await llm.revoke(actor, m[1] as string, m[2] as string);
        if (!r.ok) fail(r.error);
        return send(res, 204, null);
      }
      if ((m = SHARE_LIMIT_RE.exec(path))) {
        if (method !== 'PUT' && method !== 'DELETE') throw new HttpError(405, { error: 'method' }, { Allow: 'PUT, DELETE' });
        const id = m[1] as string;
        let limit: { amount: unknown; period?: unknown } | null = null;
        if (method === 'PUT') {
          await ownerOnly(actor, id);
          const body = await readJson(req);
          limit = { amount: body['amount'], period: body['period'] };
        }
        const r = await llm.setPersonLimit(actor, id, m[2] as string, limit);
        if (!r.ok) {
          if (r.error === 'no-price') throw new HttpError(409, { error: 'no-price', field: 'defaultModel' });
          fail(r.error);
        }
        return send(res, 200, { share: shareJson(r.value, await shareStatus(actor, id, r.value)) });
      }
      return send(res, 404, { error: 'not-found' }, head);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, err.body, head, err.headers);
      if (codeOf(err) === PERSONAL_CLOSED) return send(res, 423, { error: 'personal-closed' }, head);
      if (codeOf(err) === PERSONAL_ABSENT) return send(res, 409, { error: 'not-created' }, head);
      if (codeOf(err) === KEYS_UNAVAILABLE) return send(res, 503, { error: 'keys-unavailable' }, head);
      if (codeOf(err) === 'JOURNAL_UNAVAILABLE') return send(res, 503, { error: 'journal-unavailable' }, head);
      throw err;
    }
  };
}
