// Подключения к моделям: адреса /api/me/llm-connections (карточка 3.2; Т02.01, Т02.02, Т02.03, Т02.19, Т02.28, Т02.29).
// Договор адресов — #184 7904653327, дополнения 7904795878 (поле store) и 7904862055 («совместимый» в частной сети).
// Право и хранение — в @system/db (LlmConnections): человек видит и трогает только свои подключения, ключ поставщика
// шифруется ключом личного владельца. Здесь — HTTP, проверка адреса «совместимого», предел обращений к поставщикам
// и перевод отказов в ответы. Ключ не уходит ни в ответ, ни в лог, ни в текст ошибки.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  KEYS_UNAVAILABLE,
  PERSONAL_ABSENT,
  PERSONAL_CLOSED,
  type JournalActor,
  type LlmConnection,
  type LlmConnectionError,
  type LlmConnections,
  type PersonalKeys,
} from '@system/db';
import { createAdapter, isModelError, isSupportedProvider, type AdapterOptions, type ModelAdapter } from '@system/models';
import type { WhoAmI } from './auth.js';
import { isPrivateLiteral } from './backup-store.js';
import { HttpError, readJson } from './http.js';
import { RateLimiter, RULES } from './rate-limit.js';

export const LLM_CONNECTIONS_API = '/api/me/llm-connections';

export function isLlmConnectionsPath(path: string): boolean {
  return path === LLM_CONNECTIONS_API || path.startsWith(`${LLM_CONNECTIONS_API}/`);
}

const ID = '([0-9A-Za-z-]{1,64})';
const ONE_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}$`);
const CHECK_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/check$`);
const MODELS_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/models$`);
const DEFAULT_RE = new RegExp(`^${LLM_CONNECTIONS_API}/${ID}/default-model$`);

/** Состояние хранилища ключей для экрана (#184 7904795878): до ввода ключа видно, можно ли его сохранить. */
export type StoreState = 'open' | 'closed' | 'absent' | 'unavailable';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

function send(res: ServerResponse, status: number, body: unknown, head = false, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(head || status === 204 ? undefined : JSON.stringify(body));
}

export const connectionJson = (c: LlmConnection) => ({
  id: c.id,
  provider: c.provider,
  name: c.name,
  baseUrl: c.baseUrl,
  keyLast4: c.keyLast4,
  defaultModel: c.defaultModel,
  createdAt: c.createdAt.toISOString(),
});

const FIELD: Partial<Record<LlmConnectionError, string>> = {
  'bad-provider': 'provider',
  'bad-name': 'name',
  'bad-key': 'key',
  'bad-url': 'baseUrl',
  'bad-model': 'model',
};

function fail(error: LlmConnectionError): never {
  if (error === 'not-found') throw new HttpError(404, { error: 'not-found' });
  if (error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
  throw new HttpError(400, { error: 'bad-request', field: FIELD[error] ?? 'body' });
}

/**
 * Адрес «совместимого» до карточки 3.6 (#184 7904862055): http или https, хост — localhost или частная сеть числом
 * (то же правило, что у места копий, 2.5). Иначе — provider-not-supported: остальное решает 3.6.
 */
export function compatibleUrlAllowed(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && isPrivateLiteral(url.hostname);
}

export interface LlmConnectionRoutesOptions {
  readonly llm: LlmConnections | undefined;
  readonly keys: PersonalKeys | undefined;
  readonly whoAmI: WhoAmI;
  /** Запросы к поставщикам (в модульных тестах — записанные ответы). */
  readonly adapterOptions?: AdapterOptions;
  /** Часы для предела обращений (модульные тесты). */
  readonly now?: () => number;
  /** Общий с чатом предел обращений к поставщику (карточка 3.7: проверка выбора модели чата). */
  readonly providerLimit?: RateLimiter;
}

export type LlmConnectionHandler = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<void>;

export interface LlmService {
  /**
   * Адаптер модели для своего подключения человека (для потока 3.4, #184 7904945003). Ключ расшифровывается здесь
   * и живёт только в памяти адаптера. Нет подключения или оно чужое — HttpError 404; хранилище — ошибки шва 2.4.
   */
  adapterFor(actor: JournalActor, connectionId: string): Promise<ModelAdapter>;
}

export function createLlmService(llm: LlmConnections | undefined, adapterOptions: AdapterOptions = {}): LlmService {
  return {
    async adapterFor(actor, connectionId) {
      if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });
      const s = await llm.secret(actor, connectionId);
      if (!s.ok) fail(s.error);
      return createAdapter({ provider: s.value.provider, key: s.value.key, baseUrl: s.value.baseUrl }, adapterOptions);
    },
  };
}

export function createLlmConnectionRoutes(options: LlmConnectionRoutesOptions): LlmConnectionHandler {
  const { llm, keys, whoAmI } = options;
  const service = createLlmService(llm, options.adapterOptions);
  const providerLimit = options.providerLimit ?? new RateLimiter(RULES.modelProvider, options.now);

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

  /** Обращение к поставщику: предел на человека, затем адаптер; отказ поставщика — 502 с причиной. */
  async function provider<T>(actor: JournalActor, id: string, work: (adapter: ModelAdapter) => Promise<T>): Promise<T> {
    if (!providerLimit.take(actor.id)) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(providerLimit.retryAfterSeconds(actor.id)) });
    }
    const adapter = await service.adapterFor(actor, id);
    try {
      return await work(adapter);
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
      if (!llm) throw new HttpError(503, { error: 'keys-unavailable' });

      if (path === LLM_CONNECTIONS_API) {
        if (method === 'GET' || head) {
          const [list, state] = await Promise.all([llm.list(actor), store(actor)]);
          return send(res, 200, { store: state, connections: list.map(connectionJson) }, head);
        }
        if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD, POST' });
        const body = await readJson(req);
        const prov = body['provider'];
        if (typeof prov !== 'string' || prov === '') throw new HttpError(400, { error: 'bad-request', field: 'provider' });
        if (prov === 'openai-compatible' ? !compatibleUrlAllowed(body['baseUrl']) : !isSupportedProvider(prov)) {
          // Известный поставщик, которого ещё не принимаем (google; «совместимый» вне частной сети) — карточка 3.6.
          if (prov === 'google' || prov === 'openai-compatible') throw new HttpError(400, { error: 'provider-not-supported' });
          throw new HttpError(400, { error: 'bad-request', field: 'provider' });
        }
        const created = await llm.create(actor, { provider: prov, name: body['name'], key: body['key'], baseUrl: body['baseUrl'] });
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
        return send(res, 200, { connection: connectionJson(updated.value) });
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
