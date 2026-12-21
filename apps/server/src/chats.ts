// Сервер чата с агентом (карточка 3.4; Т01.06, Т05.05, Т05.24, Т07.05, Т07.06, Т11.04).
// Договор адресов — комментарий 7904831906 в #186 (принят тимлидом, 7904836603). Доставка ответа — короткими
// запросами с ожиданием (решение #181, 7904769386). Хранение и право — шов 3.1 (ChatStore), модель — слой 3.2
// (ModelGateway); здесь только HTTP, ход ответа в памяти сервера и пределы.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WhoAmI } from './auth.js';
import { CHAT_SYSTEM_PROMPT } from './chat-prompt.js';
import { HttpError, readJson, sendJson } from './http.js';
import { RateLimiter, type RateRule } from './rate-limit.js';

export const AGENTS_API = '/api/agents';
export const CHATS_API = '/api/chats';

export function isChatsPath(path: string): boolean {
  return path === AGENTS_API || path === CHATS_API || path.startsWith(`${CHATS_API}/`);
}

// ---- Шов 3.1 и слой моделей 3.2: то, что этому файлу от них нужно ----

export interface ChatActor {
  readonly id: string;
  readonly email: string;
}

/** Ошибки шва, которые доходят до HTTP. */
export type ChatStoreError = 'not-found' | 'personal-closed' | 'not-created' | 'keys-unavailable' | 'journal-unavailable' | 'bad-title';
export type StoreResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ChatStoreError };

/** Часть содержимого в формате v1 (шов 3.1). В этапе 3 сервер пишет только text. */
export type MessagePart = { readonly type: 'text'; readonly text: string } | { readonly type: string; readonly [k: string]: unknown };

export type MessageRole = 'person' | 'agent' | 'system' | 'tool';
export type MessageStatus = 'streaming' | 'done' | 'stopped' | 'error';
/** Закрытый список причин шва 3.1 (limit-reached — с карточкой 3.9). */
export const ERROR_REASONS = ['provider-unavailable', 'bad-key', 'no-funds', 'model-unavailable', 'rate-limited', 'interrupted', 'other'] as const;
export type ErrorReason = (typeof ERROR_REASONS)[number];

export interface ChatAgent {
  readonly id: string;
  readonly name: string;
  readonly isDefault: boolean;
  readonly connectionId: string | null;
  readonly model: string | null;
}

export interface ChatInfo {
  readonly id: string;
  readonly agentId: string;
  readonly title: string | null;
  readonly personal: boolean;
  readonly createdAt: Date;
  readonly lastMessageAt: Date | null;
}

export interface StoredMessage {
  readonly id: string;
  readonly seq: number;
  readonly role: MessageRole;
  readonly status: MessageStatus;
  readonly errorReason: ErrorReason | null;
  readonly parts: readonly MessagePart[];
  readonly provider: string | null;
  readonly model: string | null;
  readonly createdAt: Date;
}

export interface Usage {
  readonly inputUnits: number;
  readonly outputUnits: number;
  readonly extra?: Record<string, unknown>;
}

export interface NewMessage {
  readonly role: 'person' | 'agent';
  readonly status: MessageStatus;
  readonly parts: readonly MessagePart[];
  readonly responder?: ModelTarget;
}

export interface MessagePatch {
  readonly parts?: readonly MessagePart[];
  readonly status?: MessageStatus;
  readonly errorReason?: ErrorReason;
  readonly usage?: Usage;
}

export interface ChatStore {
  defaultAgent(actor: ChatActor): Promise<StoreResult<ChatAgent>>;
  listAgents(actor: ChatActor): Promise<StoreResult<readonly ChatAgent[]>>;
  createChat(actor: ChatActor, input: { agentId?: string; title?: string }): Promise<StoreResult<ChatInfo>>;
  listChats(
    actor: ChatActor,
    options: { cursor?: string; limit: number },
  ): Promise<StoreResult<{ chats: readonly ChatInfo[]; nextCursor: string | null; titlesLocked: boolean }>>;
  getChat(actor: ChatActor, chatId: string): Promise<StoreResult<ChatInfo>>;
  appendMessage(actor: ChatActor, chatId: string, message: NewMessage): Promise<StoreResult<{ id: string; seq: number }>>;
  updateMessage(actor: ChatActor, messageId: string, patch: MessagePatch): Promise<StoreResult<void>>;
  /** От новых к старым; before — seq, limit ≤ 200. */
  readMessages(actor: ChatActor, chatId: string, options: { before?: number; limit: number }): Promise<StoreResult<readonly StoredMessage[]>>;
  getMessage(actor: ChatActor, chatId: string, messageId: string): Promise<StoreResult<StoredMessage>>;
  /** Старт сервера: все «идёт» → «ошибка»/interrupted (решение 7904848034). */
  interruptStreaming(): Promise<number>;
}

export interface ModelTarget {
  readonly connectionId: string;
  readonly provider: string;
  readonly model: string;
}

export type PickError = 'no-connection' | 'no-model' | 'personal-closed' | 'not-created' | 'keys-unavailable';
export type ModelEvent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'done'; readonly usage?: Usage }
  | { readonly type: 'error'; readonly reason: ErrorReason; readonly usage?: Usage };

export interface ModelRequest {
  readonly system: string;
  readonly messages: readonly { readonly role: 'person' | 'agent'; readonly parts: readonly MessagePart[] }[];
}

export interface ModelGateway {
  /** Модель ответа: подключение и модель агента, иначе модель по умолчанию первого подключения человека. */
  pick(actor: ChatActor, agent: ChatAgent): Promise<{ ok: true; target: ModelTarget } | { ok: false; error: PickError }>;
  /** Поток ответа. Обрыв signal обрывает запрос к поставщику. Текст поставщика об ошибке наружу не отдаётся. */
  stream(actor: ChatActor, target: ModelTarget, request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>;
}

// ---- Пределы (выбор разработчика, названы в договоре) ----

export const CHAT_LIMITS = {
  /** Идущих ответов у одного человека. */
  runningPerPerson: 4,
  /** Отправок сообщений на человека. */
  send: { max: 30, windowMs: 60_000 },
  /** Запросов «что нового» на человека. */
  updates: { max: 600, windowMs: 60_000 },
  /** Одновременно ждущих запросов «что нового» на человека. */
  waitingPerPerson: 8,
  /** Знаков в сообщении человека. */
  textMax: 100_000,
  /** Тело отправки: 100 000 знаков даже экранированными \uXXXX помещаются. */
  sendBodyMax: 1024 * 1024,
  /** Сообщений истории в запросе к модели (одна страница шва). */
  historyMax: 200,
  titleMax: 200,
} as const satisfies Record<string, number | RateRule>;

/** Сколько ждёт пустой запрос «что нового». */
export const POLL_WAIT_MS = 20_000;
/** Как часто идущий ответ пишется в базу (решение 7904637004, п. 4). */
export const FLUSH_MS = 2_000;
/** Сколько закончившийся ответ ещё держится в памяти для запросов «что нового». */
export const KEEP_FINISHED_MS = 60_000;

// ---- Ход ответа в памяти ----

interface Run {
  readonly messageId: string;
  readonly chatId: string;
  readonly owner: ChatActor;
  readonly target: ModelTarget;
  readonly abort: AbortController;
  readonly waiters: Set<() => void>;
  text: string;
  status: MessageStatus;
  errorReason: ErrorReason | null;
  usage: Usage | undefined;
  lastWrite: number;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  writing: Promise<void>;
}

const partsOf = (text: string): MessagePart[] => (text === '' ? [] : [{ type: 'text', text }]);

/** Текст сообщения: все части text по порядку. */
export function textOf(parts: readonly MessagePart[]): string {
  let out = '';
  for (const p of parts) if (p.type === 'text' && typeof p['text'] === 'string') out += p['text'];
  return out;
}

export interface ChatRoutesOptions {
  readonly whoAmI: WhoAmI;
  /** Без шва или слоя моделей адреса отвечают 503. */
  readonly store?: ChatStore | undefined;
  readonly models?: ModelGateway | undefined;
  readonly now?: () => number;
  /** Подмена времён ожидания — только модульные тесты. */
  readonly pollWaitMs?: number;
  readonly flushMs?: number;
}

export interface ChatRoutes {
  (req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void>;
  /** Для тестов и остановки сервера: дождаться окончания всех идущих ответов. */
  idle(): Promise<void>;
}

const ID = '([0-9A-Za-z-]{1,64})';
const CHAT_RE = new RegExp(`^${CHATS_API}/${ID}$`);
const MESSAGES_RE = new RegExp(`^${CHATS_API}/${ID}/messages$`);
const UPDATES_RE = new RegExp(`^${CHATS_API}/${ID}/messages/${ID}/updates$`);
const STOP_RE = new RegExp(`^${CHATS_API}/${ID}/stop$`);

const NOT_FOUND = { error: 'not-found' } as const;

const STORE_STATUS: Record<ChatStoreError, number> = {
  'not-found': 404,
  'personal-closed': 423,
  'not-created': 409,
  'keys-unavailable': 503,
  'journal-unavailable': 503,
  'bad-title': 400,
};

function storeFail(error: ChatStoreError): never {
  if (error === 'not-found') throw new HttpError(404, NOT_FOUND);
  if (error === 'bad-title') throw new HttpError(400, { error: 'bad-request', field: 'title' });
  throw new HttpError(STORE_STATUS[error], { error });
}

function ok<T>(r: StoreResult<T>): T {
  if (!r.ok) storeFail(r.error);
  return r.value;
}

function allow(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
}

function badRequest(field: string): never {
  throw new HttpError(400, { error: 'bad-request', field });
}

/** Целое из строки запроса: нет — undefined; не целое или вне [min, max] — 400. */
function intParam(params: URLSearchParams, name: string, min: number, max: number): number | undefined {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  if (!/^\d{1,16}$/.test(raw)) badRequest(name);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) badRequest(name);
  return n;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

const agentJson = (a: ChatAgent) => ({ id: a.id, name: a.name, isDefault: a.isDefault, connectionId: a.connectionId, model: a.model });

export function createChatRoutes(options: ChatRoutesOptions): ChatRoutes {
  const { whoAmI } = options;
  const now = options.now ?? Date.now;
  const pollWaitMs = options.pollWaitMs ?? POLL_WAIT_MS;
  const flushMs = options.flushMs ?? FLUSH_MS;
  const sendLimit = new RateLimiter(CHAT_LIMITS.send, now);
  const updatesLimit = new RateLimiter(CHAT_LIMITS.updates, now);

  /** Идущие ответы по id сообщения агента; закончившиеся держатся KEEP_FINISHED_MS. */
  const runs = new Map<string, Run>();
  /** Чат → id идущего ответа (или 'reserved' на время проверок отправки). */
  const busyChats = new Map<string, string>();
  /** Человек → число идущих ответов (с учётом резерва). */
  const runningOf = new Map<string, number>();
  const waitingOf = new Map<string, number>();
  const active = new Set<Promise<void>>();

  const inc = (m: Map<string, number>, k: string, d: number): void => {
    const v = (m.get(k) ?? 0) + d;
    if (v <= 0) m.delete(k);
    else m.set(k, v);
  };

  async function signedIn(req: IncomingMessage): Promise<ChatActor> {
    const user = await whoAmI(req);
    if (!user) throw new HttpError(401, { error: 'not-signed-in' });
    return { id: user.id, email: user.email ?? user.id };
  }

  function store(): ChatStore {
    if (!options.store) throw new HttpError(503, { error: 'unavailable' });
    return options.store;
  }

  function models(): ModelGateway {
    if (!options.models) throw new HttpError(503, { error: 'unavailable' });
    return options.models;
  }

  const runningIdOf = (chatId: string): string | null => {
    const id = busyChats.get(chatId);
    return id !== undefined && runs.has(id) ? id : null;
  };

  const chatJson = (c: ChatInfo) => ({
    id: c.id,
    agentId: c.agentId,
    title: c.title,
    personal: c.personal,
    createdAt: c.createdAt.toISOString(),
    lastMessageAt: iso(c.lastMessageAt),
    runningMessageId: runningIdOf(c.id),
  });

  /** Сообщение для истории: у идущего ответа — свежий текст из памяти, а не из базы. */
  function messageJson(m: StoredMessage) {
    const run = runs.get(m.id);
    const parts = run ? partsOf(run.text) : m.parts;
    return {
      id: m.id,
      seq: m.seq,
      role: m.role,
      status: run ? run.status : m.status,
      errorReason: run ? run.errorReason : m.errorReason,
      parts,
      position: textOf(parts).length,
      provider: m.provider,
      model: m.model,
      createdAt: m.createdAt.toISOString(),
    };
  }

  // ---- Запись идущего ответа в базу: не чаще раза в flushMs и один раз в конце ----

  function write(run: Run, patch: MessagePatch): Promise<void> {
    run.lastWrite = now();
    run.writing = run.writing
      .then(async () => {
        const r = await store().updateMessage(run.owner, run.messageId, patch);
        // Не записалось (например, хранилище заперли на ходу): в памяти ответ цел, после перезапуска сообщение
        // получит interrupted. Текст ответа в лог не пишется.
        if (!r.ok) console.error(`чат: запись ответа не прошла (${r.error})`);
      })
      .catch(() => console.error('чат: запись ответа оборвалась'));
    return run.writing;
  }

  function scheduleFlush(run: Run): void {
    if (run.flushTimer !== undefined || run.status !== 'streaming') return;
    const wait = Math.max(0, run.lastWrite + flushMs - now());
    run.flushTimer = setTimeout(() => {
      run.flushTimer = undefined;
      if (run.status === 'streaming') void write(run, { parts: partsOf(run.text) });
    }, wait);
  }

  function notify(run: Run): void {
    for (const w of [...run.waiters]) w();
  }

  /** Конец ответа: состояние в памяти, разбудить ждущих, освободить чат. Запись в базу — finish(). */
  function settle(run: Run, status: Exclude<MessageStatus, 'streaming'>, reason: ErrorReason | null): void {
    if (run.status !== 'streaming') return;
    run.status = status;
    run.errorReason = reason;
    if (busyChats.get(run.chatId) === run.messageId) busyChats.delete(run.chatId);
    inc(runningOf, run.owner.id, -1);
    notify(run);
  }

  async function finish(run: Run): Promise<void> {
    if (run.flushTimer !== undefined) {
      clearTimeout(run.flushTimer);
      run.flushTimer = undefined;
    }
    await write(run, {
      parts: partsOf(run.text),
      status: run.status,
      ...(run.errorReason !== null ? { errorReason: run.errorReason } : {}),
      ...(run.usage !== undefined ? { usage: run.usage } : {}),
    });
    setTimeout(() => {
      if (runs.get(run.messageId) === run) runs.delete(run.messageId);
    }, KEEP_FINISHED_MS).unref();
  }

  async function drive(run: Run, request: ModelRequest): Promise<void> {
    try {
      for await (const event of models().stream(run.owner, run.target, request, run.abort.signal)) {
        if (run.status !== 'streaming') break;
        if (event.type === 'text') {
          if (event.text === '') continue;
          run.text += event.text;
          notify(run);
          scheduleFlush(run);
        } else if (event.type === 'done') {
          run.usage = event.usage;
          settle(run, 'done', null);
        } else {
          run.usage = event.usage;
          settle(run, 'error', (ERROR_REASONS as readonly string[]).includes(event.reason) ? event.reason : 'other');
        }
      }
      // Поток кончился без итога: стоп уже отмечен, иначе — оборван.
      if (run.abort.signal.aborted) settle(run, 'stopped', null);
      else settle(run, 'error', 'other');
    } catch {
      if (run.abort.signal.aborted) settle(run, 'stopped', null);
      else settle(run, 'error', 'other');
    }
    await finish(run);
  }

  // ---- Обработчики ----

  async function sendMessage(req: IncomingMessage, res: ServerResponse, actor: ChatActor, chatId: string): Promise<void> {
    if (!sendLimit.take(actor.id)) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(sendLimit.retryAfterSeconds(actor.id)) });
    }
    const body = await readJson(req, CHAT_LIMITS.sendBodyMax);
    const text = body['text'];
    if (typeof text !== 'string' || text.trim() === '' || text.length > CHAT_LIMITS.textMax) badRequest('text');

    const s = store();
    const chat = ok(await s.getChat(actor, chatId));
    // Проверка занятости и резерв — без await между ними: две отправки подряд не пройдут обе.
    if (busyChats.has(chat.id)) throw new HttpError(409, { error: 'busy' });
    if ((runningOf.get(actor.id) ?? 0) >= CHAT_LIMITS.runningPerPerson) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': '5' });
    }
    busyChats.set(chat.id, 'reserved');
    inc(runningOf, actor.id, 1);
    let started = false;
    try {
      const agents = ok(await s.listAgents(actor));
      const agent = agents.find((a) => a.id === chat.agentId) ?? ok(await s.defaultAgent(actor));
      const picked = await models().pick(actor, agent);
      if (!picked.ok) {
        if (picked.error === 'no-connection' || picked.error === 'no-model') throw new HttpError(409, { error: picked.error });
        storeFail(picked.error);
      }
      const history = ok(await s.readMessages(actor, chat.id, { limit: CHAT_LIMITS.historyMax }));
      const person = ok(await s.appendMessage(actor, chat.id, { role: 'person', status: 'done', parts: [{ type: 'text', text }] }));
      const agentMsg = ok(await s.appendMessage(actor, chat.id, { role: 'agent', status: 'streaming', parts: [], responder: picked.target }));

      const run: Run = {
        messageId: agentMsg.id,
        chatId: chat.id,
        owner: actor,
        target: picked.target,
        abort: new AbortController(),
        waiters: new Set(),
        text: '',
        status: 'streaming',
        errorReason: null,
        usage: undefined,
        lastWrite: now(),
        flushTimer: undefined,
        writing: Promise.resolve(),
      };
      runs.set(run.messageId, run);
      busyChats.set(chat.id, run.messageId);
      started = true;

      const request: ModelRequest = {
        system: CHAT_SYSTEM_PROMPT,
        messages: [
          ...[...history]
            .reverse()
            .filter((m): m is StoredMessage & { role: 'person' | 'agent' } => m.role === 'person' || m.role === 'agent')
            .filter((m) => m.status !== 'streaming' && textOf(m.parts).trim() !== '')
            .map((m) => ({ role: m.role, parts: partsOf(textOf(m.parts)) })),
          { role: 'person' as const, parts: [{ type: 'text', text }] },
        ],
      };
      const p = drive(run, request).finally(() => active.delete(p));
      active.add(p);

      sendJson(res, 202, {
        person: { id: person.id, seq: person.seq },
        agent: { id: agentMsg.id, seq: agentMsg.seq, status: 'streaming', provider: picked.target.provider, model: picked.target.model },
      });
    } finally {
      if (!started) {
        if (busyChats.get(chat.id) === 'reserved') busyChats.delete(chat.id);
        inc(runningOf, actor.id, -1);
      }
    }
  }

  function updateJson(run: { text: string; status: MessageStatus; errorReason: ErrorReason | null; provider: string | null; model: string | null }, after: number) {
    if (after > run.text.length) {
      return { position: run.text.length, text: run.text, status: run.status, errorReason: run.errorReason, provider: run.provider, model: run.model, reset: true };
    }
    return {
      position: run.text.length,
      text: run.text.slice(after),
      status: run.status,
      errorReason: run.errorReason,
      provider: run.provider,
      model: run.model,
      reset: false,
    };
  }

  async function updates(req: IncomingMessage, res: ServerResponse, actor: ChatActor, chatId: string, messageId: string): Promise<void> {
    if (!updatesLimit.take(actor.id)) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(updatesLimit.retryAfterSeconds(actor.id)) });
    }
    const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const after = intParam(params, 'after', 0, Number.MAX_SAFE_INTEGER) ?? 0;

    const run = runs.get(messageId);
    if (!run || run.owner.id !== actor.id || run.chatId !== chatId) {
      // Не в памяти (или чужое — тогда шов ответит not-found так же, как на несуществующее).
      const m = ok(await store().getMessage(actor, chatId, messageId));
      const text = textOf(m.parts);
      sendJson(res, 200, updateJson({ text, status: m.status, errorReason: m.errorReason, provider: m.provider, model: m.model }, after));
      return;
    }
    const view = () => updateJson({ text: run.text, status: run.status, errorReason: run.errorReason, provider: run.target.provider, model: run.target.model }, after);
    if (run.text.length !== after || run.status !== 'streaming') {
      sendJson(res, 200, view());
      return;
    }
    if ((waitingOf.get(actor.id) ?? 0) >= CHAT_LIMITS.waitingPerPerson) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': '1' });
    }
    inc(waitingOf, actor.id, 1);
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        run.waiters.delete(done);
        res.off('close', done);
        resolve();
      };
      const timer = setTimeout(done, pollWaitMs);
      run.waiters.add(done);
      res.once('close', done);
    });
    inc(waitingOf, actor.id, -1);
    if (!res.writableEnded && !res.destroyed) sendJson(res, 200, view());
  }

  async function stop(res: ServerResponse, actor: ChatActor, chatId: string): Promise<void> {
    const id = busyChats.get(chatId);
    const run = id !== undefined ? runs.get(id) : undefined;
    if (!run || run.owner.id !== actor.id) {
      // Ничего не идёт (или чужой чат): чужой и несуществующий — 404 от шва.
      ok(await store().getChat(actor, chatId));
      sendJson(res, 200, { stopped: false, messageId: null });
      return;
    }
    settle(run, 'stopped', null);
    run.abort.abort();
    sendJson(res, 200, { stopped: true, messageId: run.messageId });
  }

  const handler = (async (req, res, path, method) => {
    if (path === AGENTS_API) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      const s = store();
      const def = ok(await s.defaultAgent(actor));
      const all = ok(await s.listAgents(actor));
      const agents = all.some((a) => a.id === def.id) ? all : [def, ...all];
      sendJson(res, 200, { agents: agents.map(agentJson) });
      return;
    }

    if (path === CHATS_API) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      if (method === 'GET') {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const limit = intParam(params, 'limit', 1, 100) ?? 50;
        const cursor = params.get('cursor') ?? undefined;
        if (cursor !== undefined && (cursor === '' || cursor.length > 200)) badRequest('cursor');
        const page = ok(await store().listChats(actor, { limit, ...(cursor !== undefined ? { cursor } : {}) }));
        sendJson(res, 200, { chats: page.chats.map(chatJson), nextCursor: page.nextCursor, titlesLocked: page.titlesLocked });
        return;
      }
      const body = await readJson(req);
      const input: { agentId?: string; title?: string } = {};
      if (body['agentId'] !== undefined && body['agentId'] !== null) {
        if (typeof body['agentId'] !== 'string' || !/^[0-9A-Za-z-]{1,64}$/.test(body['agentId'])) badRequest('agentId');
        input.agentId = body['agentId'];
      }
      if (body['title'] !== undefined && body['title'] !== null) {
        if (typeof body['title'] !== 'string' || body['title'].trim() === '' || body['title'].length > CHAT_LIMITS.titleMax) badRequest('title');
        input.title = body['title'].trim();
      }
      const chat = ok(await store().createChat(actor, input));
      sendJson(res, 201, { chat: chatJson(chat) });
      return;
    }

    const one = CHAT_RE.exec(path);
    if (one) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      sendJson(res, 200, { chat: chatJson(ok(await store().getChat(actor, one[1] ?? ''))) });
      return;
    }

    const msgs = MESSAGES_RE.exec(path);
    if (msgs) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      const chatId = msgs[1] ?? '';
      if (method === 'POST') return sendMessage(req, res, actor, chatId);
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const limit = intParam(params, 'limit', 1, 200) ?? 50;
      const before = intParam(params, 'before', 1, Number.MAX_SAFE_INTEGER);
      const page = ok(await store().readMessages(actor, chatId, { limit, ...(before !== undefined ? { before } : {}) }));
      const last = page[page.length - 1];
      const nextBefore = page.length === limit && last !== undefined && last.seq > 1 ? last.seq : null;
      sendJson(res, 200, { messages: page.map(messageJson), nextBefore });
      return;
    }

    const upd = UPDATES_RE.exec(path);
    if (upd) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      return updates(req, res, actor, upd[1] ?? '', upd[2] ?? '');
    }

    const st = STOP_RE.exec(path);
    if (st) {
      allow(method, ['POST']);
      const actor = await signedIn(req);
      // Тело не нужно, но изменяющий запрос принимается только как JSON со своего Origin.
      await readJson(req);
      return stop(res, actor, st[1] ?? '');
    }

    // Прочие адреса под /api/chats — как несуществующий чат (после входа).
    await signedIn(req);
    throw new HttpError(404, NOT_FOUND);
  }) as ChatRoutes;

  handler.idle = async () => {
    while (active.size > 0) await Promise.all([...active]);
  };
  return handler;
}

/** Старт сервера: оборванные перезапуском ответы — «ошибка»/interrupted. Не бросает: чат не держит старт. */
export async function interruptLeftovers(store: ChatStore): Promise<void> {
  try {
    const n = await store.interruptStreaming();
    if (n > 0) console.error(`чат: ${n} ответ(ов) оборвано перезапуском, отмечены interrupted`);
  } catch {
    console.error('чат: отметка оборванных ответов не прошла');
  }
}
