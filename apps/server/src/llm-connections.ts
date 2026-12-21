// Подключения к моделям: адреса /api/me/llm-connections (карточка 3.2; Т02.01, Т02.02, Т02.03, Т02.19, Т02.28, Т02.29).
// Договор адресов — #184 7904653327, дополнения 7904795878 (поле store) и 7904862055 («совместимый» в частной сети).
// Карточка 3.6 (Т02.06, Т02.20, Т02.21, Т02.30, Т02.31; договор #194 7908541601): google, «совместимый» с публичным
// адресом для всех, основная и вторая, что отвечает новому чату.
// Право и хранение — в @system/db (LlmConnections): человек видит и трогает только свои подключения, ключ поставщика
// шифруется ключом личного владельца. Здесь — HTTP, проверка адреса «совместимого», предел обращений к поставщикам
// и перевод отказов в ответы. Ключ не уходит ни в ответ, ни в лог, ни в текст ошибки.
// Карточка 3.9 (Т02.32–Т02.38, Т02.40; договор #214 7919982824): лимит трат на подключение и таблица цен /api/llm-prices.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  KEYS_UNAVAILABLE,
  PERSONAL_ABSENT,
  PERSONAL_CLOSED,
  type JournalActor,
  type LlmConnection,
  type LlmConnectionError,
  type LlmConnections,
  type LimitStatus,
  type LlmPrice,
  type LlmPriceError,
  type LlmPrices,
  type PersonalKeys,
  PRICE_UNIT,
  SPEND_CURRENCY,
} from '@system/db';
import { createAdapter, isModelError, isSupportedProvider, ModelError, type AdapterOptions, type ModelAdapter } from '@system/models';
import type { WhoAmI } from './auth.js';
import { isPrivateLiteral } from './backup-store.js';
import { HttpError, readJson } from './http.js';
import { checkPublicUrl, createGuardedFetch, type Resolve } from './model-address.js';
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

/** Состояние хранилища ключей для экрана (#184 7904795878): до ввода ключа видно, можно ли его сохранить. */
export type StoreState = 'open' | 'closed' | 'absent' | 'unavailable';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

function send(res: ServerResponse, status: number, body: unknown, head = false, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(head || status === 204 ? undefined : JSON.stringify(body));
}

/** Состояние лимита для ответа (3.9, договор #214, п. 4): суммы — целые µUSD. */
export const limitJson = (s: LimitStatus) => ({
  amount: s.amount,
  period: s.period,
  currency: s.currency,
  spent: s.spent,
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
  role: c.role,
  limit: c.limitAmount === null ? null : limit ? limitJson(limit) : null,
  createdAt: c.createdAt.toISOString(),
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
};

function fail(error: LlmConnectionError): never {
  if (error === 'not-found') throw new HttpError(404, { error: 'not-found' });
  if (error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
  if (error === 'main-required') throw new HttpError(409, { error: 'main-required' });
  if (error === 'no-price') throw new HttpError(409, { error: 'no-price' });
  throw new HttpError(400, { error: 'bad-request', field: FIELD[error] ?? 'body' });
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
    const { provider, key, baseUrl } = s.value;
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
        const prov = body['provider'];
        if (typeof prov !== 'string' || prov === '') throw new HttpError(400, { error: 'bad-request', field: 'provider' });
        if (!isSupportedProvider(prov)) throw new HttpError(400, { error: 'bad-request', field: 'provider' });
        let privateNetwork = false;
        if (prov === 'openai-compatible') {
          const url = parseUrl(body['baseUrl']);
          if (url === null) throw new HttpError(400, { error: 'bad-request', field: 'baseUrl' });
          privateNetwork = compatibleUrlAllowed(url.href);
          if (!privateNetwork) {
            // Вне частной сети — для всех, но только https и только на внешние адреса (#194 7908541601, п. 2).
            const problem = await checkPublicUrl(url.href, resolve);
            if (problem !== null) throw new HttpError(400, { error: problem, field: 'baseUrl' });
          }
        }
        const created = await llm.create(actor, { provider: prov, name: body['name'], key: body['key'], baseUrl: body['baseUrl'], privateNetwork });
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
        await readJson(req);
        await provider(actor, m[1] as string, (a) => a.check());
        return send(res, 200, { ok: true });
      }
      if ((m = MODELS_RE.exec(path))) {
        if (method !== 'GET' && !head) throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD' });
        const models = await provider(actor, m[1] as string, (a) => a.listModels());
        return send(res, 200, { models: models.map((x) => ({ id: x.id, name: x.name })) }, head);
      }
      if ((m = DEFAULT_RE.exec(path))) {
        if (method !== 'PUT') throw new HttpError(405, { error: 'method' }, { Allow: 'PUT' });
        const body = await readJson(req);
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
