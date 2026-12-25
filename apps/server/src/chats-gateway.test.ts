// Слой моделей для сервера чата (карточки 3.4, 3.7): выбор модели и настоящий адаптер 3.2 (OpenAI-совместимый) против
// заглушки поставщика на этой машине — тот же вид, что у тестов 3.0 (#181 7904676096). Подключения и умолчание 3.6
// подменены (шов проверяется в packages/db); ключ и адрес идут через настоящий createLlmService.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Agent, Chat, LlmConnection, LlmConnections, OpenSpend, SpendGate, SpendInput } from '@system/db';
import { createModelGateway, type ModelEvent, type ModelGateway } from './chats.js';
import { createLlmService } from './llm-connections.js';
import { RateLimiter } from './rate-limit.js';
import type { ModelRequest as ModelAdapterRequest } from '@system/models';

interface StubLog {
  model: string;
  messages: { role: string; content: unknown }[];
  tools: unknown;
  closedEarly: boolean;
}

/** Отказы поставщика по ключу (карточка 3.8, #206): код ответа и тело в виде OpenAI. */
const REFUSALS: Record<string, [number, unknown]> = {
  'sk-stub-nofunds': [429, { error: { type: 'insufficient_quota', code: 'insufficient_quota', message: 'тайна поставщика' } }],
  'sk-stub-wait': [429, { error: { type: 'requests', code: 'rate_limit_exceeded', message: 'тайна поставщика' } }],
  'sk-stub-gone': [404, { error: { type: 'invalid_request_error', code: 'model_not_found', message: 'тайна поставщика' } }],
  'sk-stub-files': [400, { error: { type: 'invalid_request_error', message: 'тайна поставщика' } }],
  'sk-stub-down': [503, { error: { type: 'server_error', message: 'тайна поставщика' } }],
};

/**
 * stub-fast — три куска сразу, stub-slow — кусок раз в 50 мс; ключ sk-stub-bad… — 401, ключи REFUSALS — свой отказ,
 * sk-stub-cut… — два куска и поток закрыт без finish_reason. hits — ключ каждого запроса, в том числе отказанного.
 */
function providerStub(): { server: Server; log: StubLog[]; hits: string[] } {
  const log: StubLog[] = [];
  const hits: string[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const key = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      hits.push(key);
      const refusal = Object.entries(REFUSALS).find(([k]) => key.startsWith(k))?.[1];
      if (refusal) {
        res.writeHead(refusal[0], { 'content-type': 'application/json' });
        res.end(JSON.stringify(refusal[1]));
        return;
      }
      if ((req.headers.authorization ?? '').startsWith('Bearer sk-stub-bad')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'тайна поставщика' } }));
        return;
      }
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        modelLists.count += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: ['stub-fast', 'stub-slow'].map((id) => ({ id, object: 'model', created: 1, owned_by: 'stub' })) }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string; messages: StubLog['messages']; tools?: unknown };
      const entry: StubLog = { model: body.model, messages: body.messages, tools: body.tools, closedEarly: false };
      log.push(entry);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: unknown): void => void res.write(`data: ${JSON.stringify(o)}\n\n`);
      const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => ({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices, ...extra });
      const delta = (content: string) => chunk([{ index: 0, delta: { content }, finish_reason: null }]);
      const end = (): void => {
        send(chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]));
        send(chunk([], { usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } }));
        res.end('data: [DONE]\n\n');
      };
      if (body.model === 'stub-slow') {
        let i = 0;
        const timer = setInterval(() => {
          if (i >= 80) {
            clearInterval(timer);
            end();
            return;
          }
          send(delta(`слово ${i} `));
          i += 1;
        }, 50);
        res.on('close', () => {
          clearInterval(timer);
          if (!res.writableFinished) entry.closedEarly = true;
        });
        return;
      }
      if (key.startsWith('sk-stub-cut')) {
        for (const c of ['Начало ', 'ответа']) send(delta(c));
        res.end();
        return;
      }
      for (const c of ['Ответ ', 'заглушки', '!']) send(delta(c));
      end();
    });
  });
  return { server, log, hits };
}

const ACTOR = { id: 'alice', email: 'alice@example.invalid' };
/** Сколько раз спросили список моделей у заглушки. */
const modelLists = { count: 0 };
let stub: ReturnType<typeof providerStub>;
let stubBase = '';

function connection(id: string, defaultModel: string | null, createdAt: number, role: LlmConnection['role'] = null): LlmConnection {
  return { id, provider: 'openai-compatible', name: id, baseUrl: stubBase, keyLast4: '0000', defaultModel, role, limitAmount: null, limitPeriod: 'month', shared: null, createdAt: new Date(createdAt) };
}

/** Лимит и цена (3.9) — подмена шва: по подключению; записи расхода — как их передал слой моделей. */
const spend: { gate: (id: string, model: string) => SpendGate; recorded: SpendInput[]; opened: OpenSpend[]; openFails: boolean } = {
  gate: () => ({ limit: null, priced: true, scope: 'connection' as const, hidden: false }),
  recorded: [],
  opened: [],
  openFails: false,
};

type DefaultFor = () => Promise<{ connectionId: string; provider: 'openai-compatible'; model: string }>;

/**
 * Подключения человека (от новых к старым, как у шва); ключ по id. Умолчание — настоящий defaultFor 3.6 (основное
 * подключение по role), либо подмена, когда тест считает его вызовы.
 */
function gateway(list: LlmConnection[], keyOf: (id: string) => string = () => 'sk-stub-good-0000', defaultFor?: DefaultFor, providerLimit?: RateLimiter): ModelGateway {
  const llm = {
    list: async () => [...list].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    main: async () => list.find((c) => c.role === 'main') ?? null,
    secret: async (_actor: unknown, id: string) => {
      const c = list.find((x) => x.id === id);
      return c ? { ok: true as const, value: { provider: c.provider, key: keyOf(id), baseUrl: c.baseUrl } } : { ok: false as const, error: 'not-found' as const };
    },
    spendStatus: async (_actor: unknown, id: string, model: string) =>
      list.some((c) => c.id === id) ? { ok: true as const, value: spend.gate(id, model) } : { ok: false as const, error: 'not-found' as const },
    openSpend: async (_actor: unknown, input: OpenSpend) => {
      if (spend.openFails) throw Object.assign(new Error('нет места'), { code: '53100' });
      spend.opened.push(input);
    },
    recordSpend: async (_actor: unknown, input: SpendInput) => {
      spend.recorded.push(input);
      return { ok: true as const, value: { amount: 0, estimated: false } };
    },
  } as unknown as LlmConnections;
  const service = createLlmService(llm);
  return createModelGateway(llm, defaultFor ? { ...service, defaultFor } : service, providerLimit ? { providerLimit } : {});
}

const chat = (over: Partial<Chat> = {}): Chat => ({
  id: 'chat-1',
  ownerId: ACTOR.id,
  agentId: 'agent-1',
  personal: true,
  title: null,
  titleHidden: false,
  connectionId: null,
  model: null,
  createdAt: new Date(),
  lastMessageAt: null, system: null, unread: 0, openFrom: null, hide: null,
  ...over,
});
const agent = (over: Partial<Agent> = {}): Agent => ({ id: 'agent-1', ownerId: ACTOR.id, name: 'agent', connectionId: null, model: null, isDefault: true, hasPrompt: false, system: null, createdAt: new Date(), ...over });

async function collect(g: ModelGateway, target: { connectionId: string; provider: 'openai-compatible'; model: string }, signal = new AbortController().signal): Promise<ModelEvent[]> {
  const call = await g.open(ACTOR, target);
  const out: ModelEvent[] = [];
  for await (const ev of call({ system: 'Подсказка Системы', messages: [{ role: 'person', parts: [{ type: 'text', text: 'Привет' }] }], cache: false }, signal)) out.push(ev);
  return out;
}

beforeAll(async () => {
  stub = providerStub();
  await new Promise<void>((r) => stub.server.listen(0, '127.0.0.1', r));
  stubBase = `http://127.0.0.1:${(stub.server.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  await new Promise<void>((r) => stub.server.close(() => r()));
});

describe('выбор модели ответа (3.7: чат → агент → умолчание проекта → defaultFor 3.6)', () => {
  const fromDefault: DefaultFor = async () => ({ connectionId: 'main', provider: 'openai-compatible', model: 'stub-fast' });

  it('нет подключений — no-connection; у основной нет модели — no-model, даже если модель есть у другой (3.6)', async () => {
    expect(await gateway([]).pick(ACTOR, chat(), agent())).toEqual({ ok: false, error: 'no-connection' });
    expect(await gateway([connection('c1', null, 1, 'main')]).pick(ACTOR, chat(), agent())).toEqual({ ok: false, error: 'no-model' });
    expect(await gateway([connection('c1', null, 1, 'main'), connection('c2', 'stub-fast', 2)]).pick(ACTOR, chat(), agent())).toEqual({
      ok: false,
      error: 'no-model',
    });
  });

  it('без своего выбора у чата и агента — основное подключение и его модель (Т02.21, Т02.30), в момент каждого ответа', async () => {
    const g = gateway([connection('new', 'stub-slow', 3, 'main'), connection('old-empty', null, 1), connection('old', 'stub-fast', 2, 'secondary')]);
    expect(await g.pick(ACTOR, chat(), agent())).toEqual({ ok: true, target: { connectionId: 'new', provider: 'openai-compatible', model: 'stub-slow' } });
    let calls = 0;
    const counted = gateway([connection('main', 'stub-fast', 1, 'main')], undefined, async () => (calls++, fromDefault()));
    await counted.pick(ACTOR, chat(), agent());
    await counted.pick(ACTOR, chat(), agent());
    expect(calls).toBe(2);
  });

  it('прочие ошибки умолчания идут дальше (хранилище и т. п.)', async () => {
    const broken = gateway([], undefined, async () => {
      throw new Error('хранилище');
    });
    await expect(broken.pick(ACTOR, chat(), agent())).rejects.toThrow('хранилище');
  });

  it('свой выбор чата важнее агента, агент важнее умолчания', async () => {
    const g = gateway([connection('a', null, 1), connection('b', null, 2), connection('main', 'stub-fast', 3, 'main')]);
    expect(await g.pick(ACTOR, chat(), agent({ connectionId: 'b', model: 'stub-slow' }))).toEqual({
      ok: true,
      target: { connectionId: 'b', provider: 'openai-compatible', model: 'stub-slow' },
    });
    expect(await g.pick(ACTOR, chat({ connectionId: 'a', model: 'x' }), agent({ connectionId: 'b', model: 'stub-slow' }))).toEqual({
      ok: true,
      target: { connectionId: 'a', provider: 'openai-compatible', model: 'x' },
    });
  });

  it('подключение выбора удалено — no-connection, к умолчанию сама не уходит (у чата и у агента)', async () => {
    let calls = 0;
    const g = gateway([connection('main', 'stub-fast', 1, 'main')], undefined, async () => (calls++, fromDefault()));
    // Удалено базой (SET NULL): модель осталась, подключения нет.
    expect(await g.pick(ACTOR, chat({ connectionId: null, model: 'stub-slow' }), agent())).toEqual({ ok: false, error: 'no-connection' });
    // Ещё в чате, но в списке человека уже нет.
    expect(await g.pick(ACTOR, chat({ connectionId: 'gone', model: 'stub-slow' }), agent())).toEqual({ ok: false, error: 'no-connection' });
    expect(await g.pick(ACTOR, chat(), agent({ connectionId: null, model: 'stub-slow' }))).toEqual({ ok: false, error: 'no-connection' });
    expect(await g.pick(ACTOR, chat(), agent({ connectionId: 'gone', model: 'stub-slow' }))).toEqual({ ok: false, error: 'no-connection' });
    // Подключение агента без модели — no-model.
    expect(await g.pick(ACTOR, chat(), agent({ connectionId: 'main', model: null }))).toEqual({ ok: false, error: 'no-model' });
    expect(calls).toBe(0);
  });
});

describe('получит ли модель память и инструменты: tools чата (3.24)', () => {
  it('порядок как у выбора модели: чат → агент → умолчание; неизвестная модель — false, отвечать некому — null', async () => {
    const list = [connection('main', 'stub-fast', 1, 'main'), connection('second', null, 2, 'secondary')];
    const tools = await gateway(list).tools(ACTOR);
    expect(tools(chat(), agent())).toBe(false);
    expect(tools(chat(), undefined)).toBe(false);
    expect(tools(chat(), agent({ connectionId: 'second', model: 'gpt-stub' }))).toBe(true);
    expect(tools(chat({ connectionId: 'second', model: 'stub-fast' }), agent({ connectionId: 'second', model: 'gpt-stub' }))).toBe(false);
    expect(tools(chat({ connectionId: 'main', model: 'claude-stub' }), agent())).toBe(true);
    // Подключение выбора удалено или уже не видно, модели нет: к умолчанию Система сама не уходит.
    expect(tools(chat({ connectionId: null, model: 'gpt-stub' }), agent())).toBeNull();
    expect(tools(chat({ connectionId: 'gone', model: 'gpt-stub' }), agent())).toBeNull();
    expect((await gateway([]).tools(ACTOR))(chat(), agent())).toBeNull();
    expect((await gateway([connection('main', null, 1, 'main')]).tools(ACTOR))(chat(), agent())).toBeNull();
  });
});

describe('проверка выбора модели (3.7) через настоящий адаптер 3.2', () => {
  it('своё подключение и модель из списка поставщика — ok; модели нет — unknown-model', async () => {
    const g = gateway([connection('c1', null, 1)]);
    expect(await g.check(ACTOR, 'c1', 'stub-slow')).toBe('ok');
    expect(await g.check(ACTOR, 'c1', 'no-such-model')).toBe('unknown-model');
  });

  it('имя вписано руками (3.31) — ok без обращения к поставщику; чужое подключение и лимит без цены — отказ как всегда', async () => {
    const before = modelLists.count;
    const g = gateway([connection('c1', null, 1)]);
    expect(await g.check(ACTOR, 'c1', 'no-such-model', true)).toBe('ok');
    expect(await g.check(ACTOR, 'foreign', 'no-such-model', true)).toBe('unknown-connection');
    const saved = spend.gate;
    try {
      const at = new Date(0);
      spend.gate = () => ({ limit: { amount: 5, period: 'month', currency: 'USD', spent: 0, periodStart: at, resetsAt: at, reached: false }, priced: false, scope: 'connection', hidden: false });
      expect(await g.check(ACTOR, 'c1', 'no-such-model', true)).toBe('no-price');
    } finally {
      spend.gate = saved;
    }
    expect(modelLists.count).toBe(before);
  });

  it('чужое или несуществующее подключение — unknown-connection, без обращения к поставщику', async () => {
    const before = modelLists.count;
    expect(await gateway([connection('c1', null, 1)]).check(ACTOR, 'foreign', 'stub-fast')).toBe('unknown-connection');
    expect(modelLists.count).toBe(before);
  });

  it('отказ поставщика — 502 с причиной, без текста поставщика', async () => {
    const r = gateway([connection('c1', null, 1)], () => 'sk-stub-bad-0000').check(ACTOR, 'c1', 'stub-fast');
    await expect(r).rejects.toMatchObject({ status: 502, body: { error: 'bad-key' } });
  });

  it('предел обращений к поставщику общий с адресами подключений: исчерпан — 429 too-many', async () => {
    const limit = new RateLimiter({ max: 2, windowMs: 60_000 });
    const g = gateway([connection('c1', null, 1)], undefined, undefined, limit);
    expect(await g.check(ACTOR, 'c1', 'stub-fast')).toBe('ok');
    expect(limit.take(ACTOR.id)).toBe(true); // обращение адресов подключений тем же пределом
    await expect(g.check(ACTOR, 'c1', 'stub-fast')).rejects.toMatchObject({ status: 429, body: { error: 'too-many' } });
  });

  it('подключение с лимитом и модель без цены — no-price, без обращения к поставщику (3.9); без лимита цена не нужна', async () => {
    const LIMIT = { amount: 5, period: 'month' as const, currency: 'USD' as const, spent: 0, periodStart: new Date(0), resetsAt: new Date(0), reached: false };
    try {
      spend.gate = (id) => (id === 'c1' ? { limit: LIMIT, priced: false, scope: 'connection' as const, hidden: false } : { limit: null, priced: false, scope: 'connection' as const, hidden: false });
      const before = modelLists.count;
      const g = gateway([connection('c1', null, 1), connection('c2', null, 2)]);
      expect(await g.check(ACTOR, 'c1', 'stub-fast')).toBe('no-price');
      expect(modelLists.count).toBe(before);
      expect(await g.check(ACTOR, 'c2', 'stub-fast')).toBe('ok');
    } finally {
      spend.gate = () => ({ limit: null, priced: true, scope: 'connection' as const, hidden: false });
    }
  });
});

describe('лимит и учёт расхода через слой моделей (3.9, договор #214 7919982824)', () => {
  it('spend — состояние лимита и цена шва; удалённое подключение — 409 no-connection', async () => {
    const g = gateway([connection('c1', 'stub-fast', 1)]);
    expect(await g.spend(ACTOR, { connectionId: 'c1', provider: 'openai-compatible', model: 'stub-fast' }, new Date())).toEqual({ limit: null, priced: true, scope: 'connection' as const, hidden: false });
    await expect(g.spend(ACTOR, { connectionId: 'gone', provider: 'openai-compatible', model: 'stub-fast' }, new Date())).rejects.toMatchObject({
      status: 409,
      body: { error: 'no-connection' },
    });
  });

  it('start — отметка в базе с номером, record пишет с ним же; отметка не записалась — номер всё равно есть, запрос не держится (3.36)', async () => {
    spend.recorded.length = 0;
    const g = gateway([connection('c1', 'stub-fast', 1)]);
    const target = { connectionId: 'c1', provider: 'openai-compatible' as const, model: 'stub-fast' };
    const at = new Date('2026-12-24T10:00:00Z');
    const id = await g.start(ACTOR, { target, messageId: 'm1', inputChars: 30, at });
    expect(spend.opened).toEqual([{ id, connectionId: 'c1', provider: 'openai-compatible', model: 'stub-fast', messageId: 'm1', inputChars: 30, at }]);
    expect(await g.start(ACTOR, { id, target, messageId: 'm1', inputChars: 20, at })).toBe(id);
    await g.record(ACTOR, { id, target, messageId: 'm1', usage: null, inputChars: 20, outputChars: 1, refusedBeforeStream: false, at });
    expect(spend.recorded).toMatchObject([{ id }]);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    spend.openFails = true;
    try {
      expect(await g.start(ACTOR, { target, messageId: 'm1', inputChars: 30, at })).toMatch(/^[0-9a-f-]{36}$/);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('53100'));
    } finally {
      spend.openFails = false;
      log.mockRestore();
    }
  });

  it('record — расход поставщика как есть; частичный — недостающее 0 (шов оценит его); ни входа, ни выхода — null', async () => {
    spend.recorded.length = 0;
    const g = gateway([connection('c1', 'stub-fast', 1)]);
    const target = { connectionId: 'c1', provider: 'openai-compatible' as const, model: 'stub-fast' };
    const at = new Date('2026-12-21T10:00:00Z');
    const base = { target, messageId: 'm1', inputChars: 30, outputChars: 9, refusedBeforeStream: false, at };
    await g.record(ACTOR, { ...base, usage: { input: 12, output: 3, extra: { prompt_tokens_details: { cached_tokens: 2 } } } });
    await g.record(ACTOR, { ...base, usage: { input: null, output: 3, extra: null } });
    await g.record(ACTOR, { ...base, usage: { input: 40, output: null, extra: { cache_read_input_tokens: 5 } } });
    await g.record(ACTOR, { ...base, usage: { input: null, output: null, extra: null } });
    await g.record(ACTOR, { ...base, usage: null, refusedBeforeStream: true });
    expect(spend.recorded).toEqual([
      { connectionId: 'c1', messageId: 'm1', provider: 'openai-compatible', model: 'stub-fast', usage: { input: 12, output: 3, extra: { prompt_tokens_details: { cached_tokens: 2 } } }, inputChars: 30, outputChars: 9, refusedBeforeStream: false, at },
      { connectionId: 'c1', messageId: 'm1', provider: 'openai-compatible', model: 'stub-fast', usage: { input: 0, output: 3, extra: null }, inputChars: 30, outputChars: 9, refusedBeforeStream: false, at },
      { connectionId: 'c1', messageId: 'm1', provider: 'openai-compatible', model: 'stub-fast', usage: { input: 40, output: 0, extra: { cache_read_input_tokens: 5 } }, inputChars: 30, outputChars: 9, refusedBeforeStream: false, at },
      { connectionId: 'c1', messageId: 'm1', provider: 'openai-compatible', model: 'stub-fast', usage: null, inputChars: 30, outputChars: 9, refusedBeforeStream: false, at },
      { connectionId: 'c1', messageId: 'm1', provider: 'openai-compatible', model: 'stub-fast', usage: null, inputChars: 30, outputChars: 9, refusedBeforeStream: true, at },
    ]);
  });
});

describe('выданное подключение через слой моделей (3.10, договор #220 7926529460)', () => {
  // Шов отдаёт выданное в списке человека; ключ расшифрован ключом владельца (шов), сюда приходит как у своего.
  const shared = (): LlmConnection => ({ ...connection('s1', 'stub-fast', 5, 'main'), keyLast4: null, shared: { from: { id: 'owner', email: 'owner@example.invalid' } } });

  it('выбор чата выданным подключением, основное выданное — умолчание; проверка выбора идёт к поставщику', async () => {
    const g = gateway([shared()]);
    expect(await g.pick(ACTOR, chat({ connectionId: 's1', model: 'stub-fast' }), undefined)).toEqual({
      ok: true,
      target: { connectionId: 's1', provider: 'openai-compatible', model: 'stub-fast' },
    });
    expect(await g.pick(ACTOR, chat(), undefined)).toMatchObject({ ok: true, target: { connectionId: 's1', model: 'stub-fast' } });
    expect(await g.check(ACTOR, 's1', 'stub-fast')).toBe('ok');
  });

  it('забрали право — выбор чата с этим подключением: no-connection, к умолчанию Система сама не уходит', async () => {
    const g = gateway([connection('c1', 'stub-fast', 1, 'main')]);
    expect(await g.pick(ACTOR, chat({ connectionId: 's1', model: 'stub-fast' }), undefined)).toEqual({ ok: false, error: 'no-connection' });
    expect(await g.check(ACTOR, 's1', 'stub-fast')).toBe('unknown-connection');
  });

  it('spend отдаёт, чей лимит (scope) и скрыты ли суммы, как шов', async () => {
    const LIMIT = { amount: 5, period: 'day' as const, currency: 'USD' as const, spent: 5, periodStart: new Date(0), resetsAt: new Date(0), reached: true };
    try {
      spend.gate = () => ({ limit: LIMIT, priced: true, scope: 'connection' as const, hidden: true });
      const g = gateway([shared()]);
      expect(await g.spend(ACTOR, { connectionId: 's1', provider: 'openai-compatible', model: 'stub-fast' }, new Date())).toEqual({
        limit: LIMIT,
        priced: true,
        scope: 'connection',
        hidden: true,
      });
    } finally {
      spend.gate = () => ({ limit: null, priced: true, scope: 'connection' as const, hidden: false });
    }
  });
});

describe('поток через настоящий адаптер 3.2', () => {
  it('куски текста, итог done с частями и расходом; подсказка — сообщение system, инструментов нет', async () => {
    const events = await collect(gateway([connection('c1', 'stub-fast', 1)]), { connectionId: 'c1', provider: 'openai-compatible', model: 'stub-fast' });
    expect(events.filter((e) => e.type === 'text').map((e) => (e.type === 'text' ? e.text : '')).join('')).toBe('Ответ заглушки!');
    expect(events.at(-1)).toEqual({ type: 'done', parts: [{ type: 'text', text: 'Ответ заглушки!' }], usage: { input: 11, output: 5, extra: null }, finish: 'end' });
    const req = stub.log.at(-1);
    expect(req?.messages).toEqual([
      { role: 'system', content: 'Подсказка Системы' },
      { role: 'user', content: 'Привет' },
    ]);
    expect(req?.tools).toBeUndefined();
  });

  it('отказ, который мог вызвать файл, помечен (5.4): 400 — да, прочие причины — нет; текст поставщика не выходит', async () => {
    const target = { connectionId: 'c1', provider: 'openai-compatible' as const, model: 'stub-fast' };
    const ended = (key: string) => collect(gateway([connection('c1', 'stub-fast', 1)], () => key), target);
    expect(await ended('sk-stub-files-0000')).toEqual([{ type: 'error', reason: 'other', filesRefused: true }]);
    expect(await ended('sk-stub-wait-0000')).toEqual([{ type: 'error', reason: 'rate-limited' }]);
  });

  it('стоп: поток к поставщику оборван, последнее событие stopped с тем, что пришло', async () => {
    const abort = new AbortController();
    const g = gateway([connection('c1', 'stub-slow', 1)]);
    const call = await g.open(ACTOR, { connectionId: 'c1', provider: 'openai-compatible', model: 'stub-slow' });
    const events: ModelEvent[] = [];
    for await (const ev of call({ system: 's', messages: [{ role: 'person', parts: [{ type: 'text', text: 'Долго' }] }], cache: false }, abort.signal)) {
      events.push(ev);
      if (events.length === 3) abort.abort();
    }
    expect(events.at(-1)?.type).toBe('stopped');
    await new Promise((r) => setTimeout(r, 150));
    expect(stub.log.at(-1)?.closedEarly).toBe(true);
  });

  it('отказ поставщика — событие error с причиной, текста поставщика нет', async () => {
    const events = await collect(gateway([connection('c1', 'stub-fast', 1)], () => 'sk-stub-bad-0000'), { connectionId: 'c1', provider: 'openai-compatible', model: 'stub-fast' });
    expect(events).toEqual([{ type: 'error', reason: 'bad-key' }]);
    expect(JSON.stringify(events)).not.toContain('тайна');
  });

  it('чужое или удалённое подключение — 404 до запроса к поставщику', async () => {
    const before = stub.log.length;
    await expect(gateway([]).open(ACTOR, { connectionId: 'gone', provider: 'openai-compatible', model: 'stub-fast' })).rejects.toMatchObject({ status: 404 });
    expect(stub.log.length).toBe(before);
  });
});

describe('к другому поставщику Система сама не уходит (Т02.39, карточка 3.8, договор #206 7914465941)', () => {
  // Основная отказывает, вторая исправна: ответ — ошибка с причиной основной, ко второй ни одного запроса, повторов нет.
  it.each([
    ['sk-stub-nofunds-0000', 'no-funds'],
    ['sk-stub-wait-0000', 'rate-limited'],
    ['sk-stub-gone-0000', 'model-unavailable'],
    ['sk-stub-down-0000', 'provider-unavailable'],
    ['sk-stub-bad-0000', 'bad-key'],
  ] as const)('основная с ключом %s → error %s', async (mainKey, reason) => {
    const g = gateway([connection('main', 'stub-fast', 1, 'main'), connection('second', 'stub-fast', 2, 'secondary')], (id) =>
      id === 'main' ? mainKey : 'sk-stub-good-second',
    );
    const picked = await g.pick(ACTOR, chat(), agent());
    expect(picked).toEqual({ ok: true, target: { connectionId: 'main', provider: 'openai-compatible', model: 'stub-fast' } });
    stub.hits.length = 0;
    const events = await collect(g, { connectionId: 'main', provider: 'openai-compatible', model: 'stub-fast' });
    expect(events).toEqual([{ type: 'error', reason }]);
    expect(JSON.stringify(events)).not.toContain('тайна');
    expect(stub.hits).toEqual([mainKey]);
  });

  it('основная оборвала поток без конца → пришедший текст и error provider-unavailable; ко второй ни одного запроса', async () => {
    const g = gateway([connection('main', 'stub-fast', 1, 'main'), connection('second', 'stub-fast', 2, 'secondary')], (id) =>
      id === 'main' ? 'sk-stub-cut-0000' : 'sk-stub-good-second',
    );
    stub.hits.length = 0;
    const events = await collect(g, { connectionId: 'main', provider: 'openai-compatible', model: 'stub-fast' });
    expect(events).toEqual([
      { type: 'text', text: 'Начало ' },
      { type: 'text', text: 'ответа' },
      { type: 'error', reason: 'provider-unavailable' },
    ]);
    expect(stub.hits).toEqual(['sk-stub-cut-0000']);
  });

  it('человек сам выбрал вторую в чате — отвечает вторая, к основной запросов нет', async () => {
    const g = gateway([connection('main', 'stub-fast', 1, 'main'), connection('second', 'stub-fast', 2, 'secondary')], (id) =>
      id === 'main' ? 'sk-stub-down-0000' : 'sk-stub-good-second',
    );
    const picked = await g.pick(ACTOR, chat({ connectionId: 'second', model: 'stub-fast' }), agent());
    expect(picked).toEqual({ ok: true, target: { connectionId: 'second', provider: 'openai-compatible', model: 'stub-fast' } });
    stub.hits.length = 0;
    const events = await collect(g, { connectionId: 'second', provider: 'openai-compatible', model: 'stub-fast' });
    expect(events.at(-1)).toMatchObject({ type: 'done' });
    expect(stub.hits).toEqual(['sk-stub-good-second']);
  });
});

describe('метка кэша (3.12): сервер чата передаёт cache адаптеру как есть', () => {
  it('cache: true доходит до адаптера, cache: false — поля нет', async () => {
    const seen: ModelAdapterRequest[] = [];
    const adapter = {
      provider: 'anthropic',
      check: async () => undefined,
      listModels: async () => [],
      async *stream(r: ModelAdapterRequest) {
        seen.push(r);
        yield { type: 'done' as const, parts: [], usage: { inputUnits: 1, outputUnits: 1, extra: null }, finish: 'end' as const };
      },
    };
    const llm = { adapterFor: async () => adapter, defaultFor: async () => { throw new Error('not used'); } } as unknown as Parameters<typeof createModelGateway>[1];
    const g = createModelGateway({ list: async () => [] } as unknown as Parameters<typeof createModelGateway>[0], llm);
    const target = { connectionId: 'c1', provider: 'anthropic' as const, model: 'claude-test' };
    for (const cache of [true, false]) {
      const call = await g.open(ACTOR, target);
      for await (const ev of call({ system: 's', messages: [{ role: 'person', parts: [{ type: 'text', text: 'Привет' }] }], cache }, new AbortController().signal)) void ev;
    }
    expect(seen[0]?.cache).toBe(true);
    expect(seen[0]?.messages[0]).toEqual({ role: 'system', parts: [{ type: 'text', text: 's' }] });
    expect(seen[1] && 'cache' in seen[1]).toBe(false);
  });
});
