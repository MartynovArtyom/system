// Сервер чата (карточка 3.4, договор #186 7904831906). Шов 3.1 и слой моделей 3.2 здесь подменены: хранение
// в памяти с теми же правилами (только владелец, чужое = несуществующее, запертое хранилище), поставщик — сценарий.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { CHAT_SYSTEM_PROMPT } from './chat-prompt.js';
import {
  PersonalClosedError,
  type Agent,
  type Chat,
  type ChatError,
  type ChatMessage,
  type ChatPage,
  type ChatResult,
  type Chats,
  type MessagePage,
  type MessagePart,
  type MessagePatch,
  type MessageStatus,
  type NewMessage,
  type Responder,
} from '@system/db';
import {
  CHAT_LIMITS,
  createChatRoutes,
  interruptLeftovers,
  textOf,
  type ChatActor,
  type ChatRoutes,
  type ModelEvent,
  type ModelGateway,
  type ModelRequest,
  type PickResult,
} from './chats.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const POLL_MS = 300;
const FLUSH_MS = 200;

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('тест: значения нет');
  return v;
}

const fail = (error: ChatError) => ({ ok: false as const, error });
const okv = <T>(value: T): ChatResult<T> => ({ ok: true as const, value });

class FakeStore implements Chats {
  locked = false;
  agents: Agent[] = [];
  chats: Chat[] = [];
  messages: ChatMessage[] = [];
  updates: { id: string; patch: MessagePatch; at: number }[] = [];
  interrupted = 0;
  private n = 0;
  private id(p: string): string {
    return `${p}-${++this.n}`;
  }
  private chatOf(actor: ChatActor, chatId: string): Chat | undefined {
    return this.chats.find((c) => c.id === chatId && c.ownerId === actor.id);
  }
  private seal(): void {
    if (this.locked) throw new PersonalClosedError();
  }
  async defaultAgent(actor: ChatActor): Promise<Agent> {
    let a = this.agents.find((x) => x.ownerId === actor.id && x.isDefault);
    if (!a) {
      a = { id: this.id('agent'), ownerId: actor.id, name: 'agent', isDefault: true, connectionId: null, model: null, createdAt: new Date() };
      this.agents.push(a);
    }
    return a;
  }
  async createAgent(): Promise<ChatResult<Agent>> {
    return fail('forbidden');
  }
  async listAgents(actor: ChatActor): Promise<Agent[]> {
    return this.agents.filter((a) => a.ownerId === actor.id);
  }
  async createChat(actor: ChatActor, input: { readonly agentId?: unknown; readonly title?: unknown } = {}): Promise<ChatResult<Chat>> {
    this.seal();
    const agentId = typeof input.agentId === 'string' ? input.agentId : (await this.defaultAgent(actor)).id;
    if (!this.agents.some((a) => a.id === agentId && a.ownerId === actor.id)) return fail('bad-agent');
    const c: Chat = {
      id: this.id('chat'),
      ownerId: actor.id,
      agentId,
      personal: true,
      title: typeof input.title === 'string' ? input.title : null,
      titleHidden: false,
      connectionId: null,
      model: null,
      createdAt: new Date(),
      lastMessageAt: null,
    };
    this.chats.push(c);
    return okv(c);
  }
  async listChats(actor: ChatActor, options: { readonly cursor?: string; readonly limit?: number } = {}): Promise<ChatResult<ChatPage>> {
    const limit = options.limit ?? 50;
    const mine = this.chats.filter((c) => c.ownerId === actor.id).reverse();
    const start = options.cursor ? Number(options.cursor) : 0;
    const page = mine.slice(start, start + limit).map((c) => (this.locked && c.title !== null ? { ...c, title: null, titleHidden: true } : c));
    return okv({ chats: page, nextCursor: start + limit < mine.length ? String(start + limit) : null });
  }
  async getChat(actor: ChatActor, chatId: string): Promise<ChatResult<Chat>> {
    const c = this.chatOf(actor, chatId);
    return c ? okv(c) : fail('not-found');
  }
  async appendMessage(actor: ChatActor, chatId: string, m: NewMessage): Promise<ChatResult<{ id: string; seq: number }>> {
    if (!this.chatOf(actor, chatId)) return fail('not-found');
    this.seal();
    const seq = this.messages.filter((x) => x.chatId === chatId).length + 1;
    const r = (m.responder ?? { connectionId: null, provider: null, model: null }) as Responder;
    const msg: ChatMessage = {
      id: this.id('msg'),
      chatId,
      seq,
      role: m.role as ChatMessage['role'],
      authorId: m.role === 'person' ? actor.id : null,
      status: (m.status ?? 'done') as MessageStatus,
      errorReason: null,
      responder: r,
      usage: { input: null, output: null, extra: null },
      formatVersion: 1,
      parts: m.parts as MessagePart[],
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.messages.push(msg);
    return okv({ id: msg.id, seq });
  }
  async updateMessage(actor: ChatActor, messageId: string, patch: MessagePatch): Promise<ChatResult<ChatMessage>> {
    const i = this.messages.findIndex((m) => m.id === messageId && this.chatOf(actor, m.chatId));
    const cur = this.messages[i];
    if (!cur) return fail('not-found');
    if (cur.status !== 'streaming') return fail('finished');
    this.updates.push({ id: messageId, patch, at: Date.now() });
    const next: ChatMessage = {
      ...cur,
      ...(patch.parts !== undefined ? { parts: patch.parts as MessagePart[] } : {}),
      ...(patch.status !== undefined ? { status: patch.status as MessageStatus } : {}),
      ...(patch.errorReason !== undefined ? { errorReason: patch.errorReason as ChatMessage['errorReason'] } : {}),
      ...(patch.usage !== undefined ? { usage: patch.usage as ChatMessage['usage'] } : {}),
    };
    this.messages[i] = next;
    return okv(next);
  }
  async readMessages(actor: ChatActor, chatId: string, options: { readonly before?: number; readonly limit?: number } = {}): Promise<ChatResult<MessagePage>> {
    if (!this.chatOf(actor, chatId)) return fail('not-found');
    this.seal();
    const limit = options.limit ?? 50;
    const all = this.messages.filter((m) => m.chatId === chatId && (options.before === undefined || m.seq < options.before)).sort((a, b) => b.seq - a.seq);
    const page = all.slice(0, limit);
    const last = page[page.length - 1];
    return okv({ messages: page, nextBefore: all.length > limit && last ? last.seq : null });
  }
  async getMessage(actor: ChatActor, chatId: string, messageId: string): Promise<ChatResult<ChatMessage>> {
    const m = this.messages.find((x) => x.id === messageId && x.chatId === chatId && this.chatOf(actor, chatId));
    return m ? okv(m) : fail('not-found');
  }
  async interruptStreaming(): Promise<number> {
    let n = 0;
    this.messages = this.messages.map((m) => (m.status === 'streaming' ? (n++, { ...m, status: 'error' as const, errorReason: 'interrupted' as const }) : m));
    this.interrupted += n;
    return n;
  }
}

/** Поставщик-сценарий: куски с паузой; слушает signal; записывает запросы и обрывы. */
class FakeModels implements ModelGateway {
  pickError: 'no-connection' | 'no-model' | null = null;
  locked = false;
  chunks: string[] = ['При', 'вет', '!'];
  delayMs = 0;
  /** Итог после кусков: null — поток просто кончается. */
  end: ModelEvent | null = { type: 'done', usage: { input: 10, output: 3, extra: null } };
  throwAt: number | null = null;
  requests: ModelRequest[] = [];
  aborted = 0;
  closed = 0;
  async pick(): Promise<PickResult> {
    if (this.pickError) return { ok: false, error: this.pickError };
    return { ok: true, target: { connectionId: 'conn-1', provider: 'openai-compatible', model: 'stub-fast' } };
  }
  async open(): Promise<(request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>> {
    if (this.locked) throw new PersonalClosedError();
    return (request, signal) => this.stream(request, signal);
  }
  private async *stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    this.requests.push(request);
    signal.addEventListener('abort', () => this.aborted++);
    try {
      for (let i = 0; i < this.chunks.length; i++) {
        if (this.delayMs > 0) await sleep(this.delayMs, signal);
        if (signal.aborted) {
          yield { type: 'stopped', parts: [], usage: { input: 10, output: i, extra: null } };
          return;
        }
        if (this.throwAt === i) throw new Error('сеть');
        yield { type: 'text', text: this.chunks[i] ?? '' };
      }
      if (this.end) yield this.end;
    } finally {
      this.closed++;
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

let store: FakeStore;
let models: FakeModels;
let chats: ChatRoutes;
let server: Server;
let base: string;
let bare: Server;
let bareBase: string;

beforeAll(async () => {
  bare = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => bare.listen(0, '127.0.0.1', r));
  bareBase = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  store = new FakeStore();
  models = new FakeModels();
  chats = createChatRoutes({ whoAmI: stubWhoAmI, store, models, pollWaitMs: POLL_MS, flushMs: FLUSH_MS });
  server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, chats }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await chats.idle();
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => bare.close(() => r()));
});

const ALICE = 'employee:alice';
const BOB = 'employee:bob';
const MASTER = 'master';
const cookie = (who: string | null): Record<string, string> => ({ cookie: `system-stub-user=${who ?? 'nobody!'}` });
const get = (who: string | null, path: string, at = base): Promise<Response> => fetch(at + path, { headers: cookie(who) });
const post = (who: string | null, path: string, body: unknown = {}, at = base): Promise<Response> =>
  fetch(at + path, { method: 'POST', body: JSON.stringify(body), headers: { ...cookie(who), origin: at, 'Content-Type': 'application/json' } });

async function newChat(who = ALICE): Promise<string> {
  const r = await post(who, '/api/chats', {});
  expect(r.status).toBe(201);
  return ((await r.json()) as { chat: { id: string } }).chat.id;
}

interface Sent {
  person: { id: string; seq: number };
  agent: { id: string; seq: number; status: string; provider: string; model: string };
}
async function send(chatId: string, text = 'Привет', who = ALICE): Promise<Sent> {
  const r = await post(who, `/api/chats/${chatId}/messages`, { text });
  expect(r.status).toBe(202);
  return (await r.json()) as Sent;
}

interface Update {
  position: number;
  text: string;
  status: string;
  errorReason: string | null;
  provider: string | null;
  model: string | null;
  reset: boolean;
}
async function poll(chatId: string, messageId: string, after: number, who = ALICE): Promise<Update> {
  const r = await get(who, `/api/chats/${chatId}/messages/${messageId}/updates?after=${after}`);
  expect(r.status).toBe(200);
  return (await r.json()) as Update;
}

/** Как браузер: спрашивает «что нового», пока ответ идёт; возвращает весь текст и итог. */
async function readAll(chatId: string, messageId: string, who = ALICE): Promise<{ text: string; last: Update; calls: number }> {
  let text = '';
  let position = 0;
  let calls = 0;
  for (;;) {
    const u = await poll(chatId, messageId, position, who);
    calls++;
    text = u.reset ? u.text : text + u.text;
    position = u.position;
    if (u.status !== 'streaming') return { text, last: u, calls };
  }
}

describe('чат: вход, наличие шва, методы', () => {
  it('без входа — 401 not-signed-in на все адреса', async () => {
    for (const r of [
      await get(null, '/api/agents'),
      await get(null, '/api/chats'),
      await post(null, '/api/chats'),
      await get(null, '/api/chats/c1'),
      await get(null, '/api/chats/c1/messages'),
      await post(null, '/api/chats/c1/messages', { text: 'x' }),
      await get(null, '/api/chats/c1/messages/m1/updates'),
      await post(null, '/api/chats/c1/stop'),
    ]) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'not-signed-in' });
    }
  });

  it('без шва чата и слоя моделей — 503', async () => {
    const r = await get(ALICE, '/api/chats', bareBase);
    expect(r.status).toBe(503);
    expect(r.headers.get('cache-control')).toBe('no-store');
  });

  it('чужой метод — 405 с Allow; чужой Origin у отправки — 403', async () => {
    const r = await fetch(`${base}/api/chats/c1/messages`, { method: 'DELETE', headers: { ...cookie(ALICE), origin: base } });
    expect(r.status).toBe(405);
    expect(r.headers.get('allow')).toBe('GET, POST');
    const foreign = await fetch(`${base}/api/chats/c1/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: 'x' }),
      headers: { ...cookie(ALICE), origin: 'https://evil.example', 'Content-Type': 'application/json' },
    });
    expect(foreign.status).toBe(403);
    expect(models.requests).toEqual([]);
  });
});

describe('агенты и чаты', () => {
  it('агент по умолчанию создаётся при первом запросе, список не пуст', async () => {
    const r = await get(ALICE, '/api/agents');
    expect(r.status).toBe(200);
    const { agents } = (await r.json()) as { agents: { isDefault: boolean; connectionId: unknown; model: unknown }[] };
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ isDefault: true, connectionId: null, model: null });
    await get(ALICE, '/api/agents');
    expect(store.agents).toHaveLength(1);
  });

  it('создание, чтение, список новых сверху с курсором', async () => {
    const r = await post(ALICE, '/api/chats', { title: '  План  ' });
    expect(r.status).toBe(201);
    const { chat } = (await r.json()) as { chat: Record<string, unknown> };
    expect(chat).toMatchObject({ title: 'План', personal: true, lastMessageAt: null, runningMessageId: null });
    expect(typeof chat['createdAt']).toBe('string');
    const one = await get(ALICE, `/api/chats/${String(chat['id'])}`);
    expect(((await one.json()) as { chat: unknown }).chat).toEqual(chat);

    const second = await newChat();
    const page = (await (await get(ALICE, '/api/chats?limit=1')).json()) as { chats: { id: string }[]; nextCursor: string; titlesLocked: boolean };
    expect(page.chats.map((c) => c.id)).toEqual([second]);
    expect(page.titlesLocked).toBe(false);
    const rest = (await (await get(ALICE, `/api/chats?limit=1&cursor=${page.nextCursor}`)).json()) as { chats: { id: string }[]; nextCursor: null };
    expect(rest.chats.map((c) => c.id)).toEqual([chat['id']]);
    expect(rest.nextCursor).toBeNull();
  });

  it('неверные поля — 400 с field', async () => {
    for (const [body, field] of [
      [{ title: '' }, 'title'],
      [{ title: 'x'.repeat(201) }, 'title'],
      [{ agentId: 5 }, 'agentId'],
      [{ agentId: '../x' }, 'agentId'],
    ] as const) {
      const r = await post(ALICE, '/api/chats', body);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: 'bad-request', field });
    }
    expect((await get(ALICE, '/api/chats?limit=0')).status).toBe(400);
    expect((await get(ALICE, '/api/chats?limit=abc')).status).toBe(400);
    expect((await post(ALICE, '/api/chats', { agentId: 'agent-404' })).status).toBe(404);
  });

  it('при запертом хранилище — названий нет, titlesLocked; новый чат — 423', async () => {
    await post(ALICE, '/api/chats', { title: 'Тайна' });
    store.locked = true;
    const page = (await (await get(ALICE, '/api/chats')).json()) as { chats: { title: unknown }[]; titlesLocked: boolean };
    expect(page.titlesLocked).toBe(true);
    expect(page.chats.every((c) => c.title === null)).toBe(true);
    const r = await post(ALICE, '/api/chats', {});
    expect(r.status).toBe(423);
    expect(await r.json()).toEqual({ error: 'personal-closed' });
  });
});

describe('Т11.04, Т08.22: чужой чат отвечает как несуществующий', () => {
  it('другой человек и Мастер получают тот же 404 на все адреса чужого чата', async () => {
    const chatId = await newChat(ALICE);
    const sent = await send(chatId);
    await readAll(chatId, sent.agent.id);
    const missing = 'chat-404';
    for (const who of [BOB, MASTER]) {
      for (const id of [chatId, missing]) {
        for (const r of [
          await get(who, `/api/chats/${id}`),
          await get(who, `/api/chats/${id}/messages`),
          await post(who, `/api/chats/${id}/messages`, { text: 'чужое' }),
          await get(who, `/api/chats/${id}/messages/${sent.agent.id}/updates?after=0`),
          await post(who, `/api/chats/${id}/stop`),
        ]) {
          expect(r.status).toBe(404);
          expect(await r.json()).toEqual({ error: 'not-found' });
        }
      }
      const list = (await (await get(who, '/api/chats')).json()) as { chats: unknown[] };
      expect(list.chats).toEqual([]);
    }
    expect(models.requests).toHaveLength(1);
  });

  it('чужой идущий ответ: «что нового» и «стоп» чужим не отвечают и ответ не останавливают', async () => {
    models.delayMs = 40;
    models.chunks = Array.from({ length: 10 }, (_, i) => `w${i} `);
    const chatId = await newChat(ALICE);
    const sent = await send(chatId);
    expect((await get(BOB, `/api/chats/${chatId}/messages/${sent.agent.id}/updates?after=0`)).status).toBe(404);
    expect((await post(BOB, `/api/chats/${chatId}/stop`)).status).toBe(404);
    const { last } = await readAll(chatId, sent.agent.id);
    expect(last.status).toBe('done');
  });
});

describe('отправка и доставка ответа', () => {
  it('Т01.06: 202 сразу, ответ по кускам, итог done, расход и модель записаны', async () => {
    const chatId = await newChat();
    const sent = await send(chatId, 'Как дела?');
    expect(sent.person.seq).toBe(1);
    expect(sent.agent).toMatchObject({ seq: 2, status: 'streaming', provider: 'openai-compatible', model: 'stub-fast' });
    const { text, last } = await readAll(chatId, sent.agent.id);
    expect(text).toBe('Привет!');
    expect(last).toMatchObject({ status: 'done', errorReason: null, provider: 'openai-compatible', model: 'stub-fast', position: 7 });
    await chats.idle();
    const stored = must(store.messages.find((m) => m.id === sent.agent.id));
    expect(stored.status).toBe('done');
    expect(textOf(stored.parts)).toBe('Привет!');
    const final = must(store.updates.filter((u) => u.id === sent.agent.id).at(-1));
    expect(final.patch).toMatchObject({ status: 'done', usage: { input: 10, output: 3, extra: null } });
  });

  it('Т07.05, Т07.06: запрос к модели — общая подсказка и история чата по порядку, без инструментов', async () => {
    const chatId = await newChat();
    await readAll(chatId, (await send(chatId, 'Первое')).agent.id);
    await chats.idle();
    await readAll(chatId, (await send(chatId, 'Второе')).agent.id);
    const req = must(models.requests[1]);
    expect(req.system).toBe(CHAT_SYSTEM_PROMPT);
    expect(Object.keys(req).sort()).toEqual(['messages', 'system']);
    expect(req.messages.map((m) => [m.role, textOf(m.parts)])).toEqual([
      ['person', 'Первое'],
      ['agent', 'Привет!'],
      ['person', 'Второе'],
    ]);
  });

  it('пустой ответ с ошибкой в историю модели не идёт', async () => {
    const chatId = await newChat();
    models.chunks = [];
    models.end = { type: 'error', reason: 'rate-limited' };
    await readAll(chatId, (await send(chatId, 'Раз')).agent.id);
    await chats.idle();
    models.chunks = ['ок'];
    models.end = { type: 'done' };
    await readAll(chatId, (await send(chatId, 'Два')).agent.id);
    expect(must(models.requests[1]).messages.map((m) => textOf(m.parts))).toEqual(['Раз', 'Два']);
  });

  it('Т02.03: нет подключения или модели — 409, ничего не сохранено, к поставщику не ушло', async () => {
    const chatId = await newChat();
    for (const error of ['no-connection', 'no-model'] as const) {
      models.pickError = error;
      const r = await post(ALICE, `/api/chats/${chatId}/messages`, { text: 'Привет' });
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error });
    }
    expect(store.messages).toEqual([]);
    expect(models.requests).toEqual([]);
    // Чат не остался занятым.
    models.pickError = null;
    await readAll(chatId, (await send(chatId)).agent.id);
  });

  it('запертое хранилище — 423 personal-closed, ничего не сохранено', async () => {
    const chatId = await newChat();
    store.locked = true;
    const r = await post(ALICE, `/api/chats/${chatId}/messages`, { text: 'Привет' });
    expect(r.status).toBe(423);
    expect(await r.json()).toEqual({ error: 'personal-closed' });
    expect(store.messages).toEqual([]);
    expect(models.requests).toEqual([]);
  });

  it('неверный текст — 400 field text', async () => {
    const chatId = await newChat();
    for (const body of [{}, { text: '' }, { text: '   ' }, { text: 7 }, { text: 'я'.repeat(CHAT_LIMITS.textMax + 1) }]) {
      const r = await post(ALICE, `/api/chats/${chatId}/messages`, body);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: 'bad-request', field: 'text' });
    }
    // Предельная длина проходит.
    await readAll(chatId, (await send(chatId, 'я'.repeat(CHAT_LIMITS.textMax))).agent.id);
  });

  it('ошибка поставщика — status error с причиной; неизвестная причина и обрыв сети — other', async () => {
    const chatId = await newChat();
    models.end = { type: 'error', reason: 'bad-key' };
    let r = await readAll(chatId, (await send(chatId)).agent.id);
    expect(r.last).toMatchObject({ status: 'error', errorReason: 'bad-key' });
    expect(r.text).toBe('Привет!');
    await chats.idle();
    models.end = { type: 'error', reason: 'что-то своё' as never };
    r = await readAll(chatId, (await send(chatId)).agent.id);
    expect(r.last.errorReason).toBe('other');
    await chats.idle();
    models.end = { type: 'done' };
    models.throwAt = 1;
    r = await readAll(chatId, (await send(chatId)).agent.id);
    expect(r.last).toMatchObject({ status: 'error', errorReason: 'other' });
    expect(r.text).toBe('При');
  });
});

describe('пределы', () => {
  it('в чате один идущий ответ (409 busy), у человека не больше четырёх (429)', async () => {
    models.delayMs = 50;
    models.chunks = Array.from({ length: 20 }, () => '.');
    const ids = [await newChat(), await newChat(), await newChat(), await newChat(), await newChat()];
    const first = await send(must(ids[0]));
    const busy = await post(ALICE, `/api/chats/${ids[0]}/messages`, { text: 'ещё' });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: 'busy' });
    for (const id of ids.slice(1, 4)) await send(id);
    const fifth = await post(ALICE, `/api/chats/${ids[4]}/messages`, { text: 'пятый' });
    expect(fifth.status).toBe(429);
    expect(fifth.headers.get('retry-after')).toBe('5');
    // У другого человека свой счёт.
    await send(await newChat(BOB), 'Привет', BOB);
    // Стоп освобождает место: пятый чат проходит.
    expect(await (await post(ALICE, `/api/chats/${ids[0]}/stop`)).json()).toEqual({ stopped: true, messageId: first.agent.id });
    await send(must(ids[4]));
  });

  it('две одновременные отправки в один чат — одна 202, другая 409', async () => {
    models.delayMs = 30;
    const chatId = await newChat();
    const [a, b] = await Promise.all([post(ALICE, `/api/chats/${chatId}/messages`, { text: 'a' }), post(ALICE, `/api/chats/${chatId}/messages`, { text: 'b' })]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    expect(store.messages.filter((m) => m.role === 'person')).toHaveLength(1);
  });
});

describe('Т05.24: стоп', () => {
  it('обрывает запрос к поставщику, сказанное остаётся, ждущий запрос сразу получает stopped', async () => {
    models.delayMs = 60;
    models.chunks = Array.from({ length: 50 }, (_, i) => `слово ${i} `);
    const chatId = await newChat();
    const sent = await send(chatId);
    let u = await poll(chatId, sent.agent.id, 0);
    while (u.position < 10) u = await poll(chatId, sent.agent.id, u.position);
    const waiting = poll(chatId, sent.agent.id, u.position);
    const started = Date.now();
    const r = await post(ALICE, `/api/chats/${chatId}/stop`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ stopped: true, messageId: sent.agent.id });
    const w = await waiting;
    expect(w.status).toBe('stopped');
    expect(Date.now() - started).toBeLessThan(POLL_MS);
    await chats.idle();
    expect(models.aborted).toBe(1);
    expect(models.closed).toBe(1);
    const stored = must(store.messages.find((m) => m.id === sent.agent.id));
    expect(stored.status).toBe('stopped');
    const said = textOf(stored.parts);
    expect(said.length).toBeGreaterThanOrEqual(10);
    expect(said).toBe((await readAll(chatId, sent.agent.id)).text);
    expect(said.length).toBeLessThan(models.chunks.join('').length);
    // Повторный стоп — без ошибки; чат снова свободен.
    expect(await (await post(ALICE, `/api/chats/${chatId}/stop`)).json()).toEqual({ stopped: false, messageId: null });
    models.delayMs = 0;
    models.chunks = ['ок'];
    expect((await readAll(chatId, (await send(chatId)).agent.id)).text).toBe('ок');
  });
});

describe('Т05.05: «что нового» и продолжение после перезагрузки', () => {
  it('пустой запрос ждёт и отвечает пустым; новый кусок приходит сразу', async () => {
    models.delayMs = POLL_MS * 2;
    models.chunks = ['a', 'b'];
    const chatId = await newChat();
    const sent = await send(chatId);
    const t0 = Date.now();
    const empty = await poll(chatId, sent.agent.id, 0);
    expect(empty).toMatchObject({ text: '', position: 0, status: 'streaming', reset: false });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(POLL_MS - 20);
    const t1 = Date.now();
    const first = await poll(chatId, sent.agent.id, 0);
    expect(first.text).toBe('a');
    expect(Date.now() - t1).toBeLessThan(POLL_MS * 2);
    await post(ALICE, `/api/chats/${chatId}/stop`);
  });

  it('после «перезагрузки»: история отдаёт идущий ответ из памяти, показ продолжается с его позиции', async () => {
    models.delayMs = 40;
    models.chunks = Array.from({ length: 12 }, (_, i) => `${i};`);
    const chatId = await newChat();
    const sent = await send(chatId);
    let u = await poll(chatId, sent.agent.id, 0);
    while (u.position < 6) u = await poll(chatId, sent.agent.id, u.position);
    // Перезагрузка: экран берёт чат и историю заново.
    const chat = ((await (await get(ALICE, `/api/chats/${chatId}`)).json()) as { chat: { runningMessageId: string } }).chat;
    expect(chat.runningMessageId).toBe(sent.agent.id);
    const hist = (await (await get(ALICE, `/api/chats/${chatId}/messages`)).json()) as {
      messages: { id: string; role: string; status: string; parts: { text: string }[]; position: number; provider: string; model: string }[];
      nextBefore: null;
    };
    const live = must(hist.messages[0]);
    expect(live).toMatchObject({ id: sent.agent.id, role: 'agent', status: 'streaming', provider: 'openai-compatible', model: 'stub-fast' });
    expect(live.position).toBeGreaterThanOrEqual(6);
    expect(hist.messages[1]).toMatchObject({ role: 'person', status: 'done', position: 6 });
    let text = live.parts.map((p) => p.text).join('');
    let pos = live.position;
    for (;;) {
      const n = await poll(chatId, sent.agent.id, pos);
      text = n.reset ? n.text : text + n.text;
      pos = n.position;
      if (n.status !== 'streaming') break;
    }
    expect(text).toBe(models.chunks.join(''));
    const after = ((await (await get(ALICE, `/api/chats/${chatId}`)).json()) as { chat: { runningMessageId: unknown; lastMessageAt: unknown } }).chat;
    expect(after.runningMessageId).toBeNull();
  });

  it('позиция больше известной — reset и весь текст; неверная позиция — 400', async () => {
    const chatId = await newChat();
    const sent = await send(chatId);
    await readAll(chatId, sent.agent.id);
    const r = await poll(chatId, sent.agent.id, 999);
    expect(r).toMatchObject({ reset: true, text: 'Привет!', position: 7, status: 'done' });
    for (const bad of ['-1', 'x', '1.5']) {
      const b = await get(ALICE, `/api/chats/${chatId}/messages/${sent.agent.id}/updates?after=${bad}`);
      expect(b.status).toBe(400);
      expect(await b.json()).toEqual({ error: 'bad-request', field: 'after' });
    }
  });

  it('законченный ответ, которого уже нет в памяти, читается из базы', async () => {
    const chatId = await newChat();
    const sent = await send(chatId);
    await readAll(chatId, sent.agent.id);
    await chats.idle();
    // Новый экземпляр сервера (как после перезапуска): памяти о ходе ответа нет.
    const fresh = createChatRoutes({ whoAmI: stubWhoAmI, store, models, pollWaitMs: POLL_MS, flushMs: FLUSH_MS });
    const s2 = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, chats: fresh }));
    await new Promise<void>((r) => s2.listen(0, '127.0.0.1', r));
    const b2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    const r = (await (await get(ALICE, `/api/chats/${chatId}/messages/${sent.agent.id}/updates?after=3`, b2)).json()) as Update;
    expect(r).toMatchObject({ text: 'вет!', position: 7, status: 'done', model: 'stub-fast' });
    expect((await get(BOB, `/api/chats/${chatId}/messages/${sent.agent.id}/updates?after=0`, b2)).status).toBe(404);
    await new Promise<void>((r2) => s2.close(() => r2()));
  });
});

describe('запись в базу и перезапуск', () => {
  it('идущий ответ пишется не чаще раза в интервал и один раз в конце', async () => {
    models.delayMs = 20;
    models.chunks = Array.from({ length: 40 }, () => 'x');
    const chatId = await newChat();
    const sent = await send(chatId);
    const started = Date.now();
    await readAll(chatId, sent.agent.id);
    await chats.idle();
    const elapsed = Date.now() - started;
    const writes = store.updates.filter((u) => u.id === sent.agent.id);
    const mid = writes.filter((w) => w.patch.status === undefined);
    expect(mid.length).toBeGreaterThanOrEqual(1);
    expect(mid.length).toBeLessThanOrEqual(Math.ceil(elapsed / FLUSH_MS) + 1);
    for (let i = 1; i < mid.length; i++) expect(must(mid[i]).at - must(mid[i - 1]).at).toBeGreaterThanOrEqual(FLUSH_MS - 30);
    expect(writes.filter((w) => w.patch.status !== undefined)).toHaveLength(1);
    expect(must(writes.at(-1)).patch.status).toBe('done');
  });

  it('при старте оборванные ответы получают interrupted, сказанное до записи остаётся', async () => {
    models.delayMs = 30;
    models.chunks = Array.from({ length: 30 }, () => 'y');
    const chatId = await newChat();
    const sent = await send(chatId);
    await new Promise((r) => setTimeout(r, FLUSH_MS + 150));
    const saved = textOf(must(store.messages.find((m) => m.id === sent.agent.id)).parts);
    expect(saved.length).toBeGreaterThan(0);
    // «Перезапуск»: новый сервер видит то, что в базе.
    await interruptLeftovers(store);
    expect(store.interrupted).toBe(1);
    const m = must(store.messages.find((x) => x.id === sent.agent.id));
    expect(m).toMatchObject({ status: 'error', errorReason: 'interrupted' });
    expect(textOf(m.parts)).toBe(saved);
    await post(ALICE, `/api/chats/${chatId}/stop`);
    await chats.idle();
  });

  it('отметка при старте не бросает, даже если шов упал', async () => {
    const broken = { interruptStreaming: () => Promise.reject(new Error('база недоступна')) } as unknown as Pick<Chats, 'interruptStreaming'>;
    await expect(interruptLeftovers(broken)).resolves.toBeUndefined();
  });
});

describe('Т05.03: история листается страницами', () => {
  it('before и nextBefore доходят до первого сообщения', async () => {
    const chatId = await newChat();
    for (let i = 0; i < 4; i++) {
      await readAll(chatId, (await send(chatId, `m${i}`)).agent.id);
      await chats.idle();
    }
    const seqs: number[] = [];
    let before: number | null = null;
    for (;;) {
      const q: string = before === null ? '?limit=3' : `?limit=3&before=${before}`;
      const page = (await (await get(ALICE, `/api/chats/${chatId}/messages${q}`)).json()) as { messages: { seq: number }[]; nextBefore: number | null };
      seqs.push(...page.messages.map((m) => m.seq));
      before = page.nextBefore;
      if (before === null) break;
    }
    expect(seqs).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    for (const q of ['?limit=201', '?limit=0', '?before=0', '?before=x']) {
      expect((await get(ALICE, `/api/chats/${chatId}/messages${q}`)).status).toBe(400);
    }
  });
});
