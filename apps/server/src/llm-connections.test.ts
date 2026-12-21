// Адреса подключений к моделям (карточка 3.2, договор #184 7904653327 + 7904795878 + 7904862055).
// Шов базы и хранилище подменены памятью; настоящие PostgreSQL и OpenBao — packages/db/src/llm-connections.integration.test.ts.
// Поставщик подменён fetch-ом с ответами в виде документов поставщика; живых запросов нет.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  KeysUnavailableError,
  PersonalAbsentError,
  PersonalClosedError,
  type JournalActor,
  type LlmConnection,
  type LlmConnections,
  type LlmProvider,
  type PersonalKeyState,
  type PersonalKeys,
} from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import { compatibleUrlAllowed, createLlmService } from './llm-connections.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
// Не ключ поставщика: метка, которую ищем в ответах и логах.
const KEY = 'test-provider-key-Hk3Vx8Qw';
const API = '/api/me/llm-connections';

/** Хранилище: состояние задаёт тест. */
let keyState: PersonalKeyState | 'unavailable' = 'open';
const keys = {
  async state() {
    if (keyState === 'unavailable') throw new KeysUnavailableError('не отвечает');
    return keyState;
  },
} as unknown as PersonalKeys;
function guard(): void {
  if (keyState === 'absent') throw new PersonalAbsentError();
  if (keyState === 'unavailable') throw new KeysUnavailableError('не отвечает');
  if (keyState !== 'open') throw new PersonalClosedError();
}

/** Шов подключений в памяти: та же видимость (только владелец), тот же отказ «совместимого» не Мастеру. */
interface Stored extends LlmConnection {
  ownerId: string;
  key: string;
}
let rows: Stored[] = [];
let seq = 0;
const memory: LlmConnections = {
  async list(actor) {
    return rows.filter((r) => r.ownerId === actor.id).reverse();
  },
  async get(actor, id) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    return r ? { ok: true, value: r } : { ok: false, error: 'not-found' };
  },
  async create(actor, input) {
    if (typeof input.name !== 'string' || input.name.trim() === '') return { ok: false, error: 'bad-name' };
    if (typeof input.key !== 'string' || input.key.length < 8 || /\s/.test(input.key)) return { ok: false, error: 'bad-key' };
    if (input.provider === 'openai-compatible' && actor.id !== 'master') return { ok: false, error: 'forbidden' };
    guard();
    seq += 1;
    const row: Stored = {
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      ownerId: actor.id,
      provider: input.provider as LlmProvider,
      name: input.name.trim(),
      baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl : null,
      keyLast4: input.key.slice(-4),
      defaultModel: null,
      createdAt: new Date('2026-12-21T07:00:00Z'),
      key: input.key,
    };
    rows.push(row);
    return { ok: true, value: row };
  },
  async remove(actor, id) {
    const n = rows.length;
    rows = rows.filter((x) => !(x.id === id && x.ownerId === actor.id));
    return rows.length < n ? { ok: true, value: undefined } : { ok: false, error: 'not-found' };
  },
  async setDefaultModel(actor, id, model) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return { ok: false, error: 'not-found' };
    if (model !== null && (typeof model !== 'string' || model === '')) return { ok: false, error: 'bad-model' };
    const next = { ...r, defaultModel: model };
    rows = rows.map((x) => (x === r ? next : x));
    return { ok: true, value: next };
  },
  async secret(actor, id) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return { ok: false, error: 'not-found' };
    guard();
    return { ok: true, value: { provider: r.provider, key: r.key, baseUrl: r.baseUrl } };
  },
};

/** Поставщик: ответ задаёт тест; запросы копятся. */
let providerReply: () => Response = () => new Response('{}', { status: 500 });
const providerSeen: { url: string; headers: Headers }[] = [];
const providerFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  providerSeen.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, headers: new Headers(init?.headers) });
  return providerReply();
}) as typeof fetch;
const json = (status: number, body: unknown): (() => Response) => () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ANTHROPIC_MODELS = json(200, {
  data: [{ type: 'model', id: 'claude-test-a', display_name: 'Claude Test A', created_at: '2026-09-01T00:00:00Z' }],
  has_more: false,
  first_id: 'claude-test-a',
  last_id: 'claude-test-a',
});
// Вид ошибки — по документу поставщика (https://docs.claude.com/en/api/errors).
const ANTHROPIC_401 = json(401, { type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` } });

let server: Server;
let base: string;
let noDb: Server;
let baseNoDb: string;
const logged: string[] = [];

beforeAll(async () => {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
  }
  server = createServer(
    createHandler(SHA, async () => true, undefined, {
      whoAmI: stubWhoAmI,
      personalKeys: keys,
      llmConnections: memory,
      modelAdapterOptions: { fetch: providerFetch },
    }),
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  noDb = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => noDb.listen(0, '127.0.0.1', r));
  baseNoDb = `http://127.0.0.1:${(noDb.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => noDb.close(() => r()));
  vi.restoreAllMocks();
});
beforeEach(() => {
  keyState = 'open';
  rows = [];
  providerSeen.length = 0;
  providerReply = ANTHROPIC_MODELS;
});

const cookie = (who: string | null): Record<string, string> => ({ cookie: `system-stub-user=${who ?? 'nobody!'}` });
const call = (who: string | null, method: string, path: string, body?: unknown, at = base): Promise<Response> =>
  fetch(at + path, {
    method,
    headers: { ...cookie(who), origin: at, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const add = (who: string, body: Record<string, unknown>): Promise<Response> => call(who, 'POST', API, body);
async function addOk(who: string, body: Record<string, unknown> = {}): Promise<string> {
  const r = await add(who, { provider: 'anthropic', name: 'Рабочий', key: KEY, ...body });
  expect(r.status).toBe(201);
  return ((await r.json()) as { connection: { id: string } }).connection.id;
}

describe('подключения: вход и право', () => {
  it('без входа — 401 на все адреса', async () => {
    for (const [m, p] of [
      ['GET', API],
      ['POST', API],
      ['DELETE', `${API}/x`],
      ['POST', `${API}/x/check`],
      ['GET', `${API}/x/models`],
      ['PUT', `${API}/x/default-model`],
    ] as const) {
      const r = await call(null, m, p, m === 'GET' || m === 'DELETE' ? undefined : {});
      expect(r.status, `${m} ${p}`).toBe(401);
      expect(await r.json()).toEqual({ error: 'not-signed-in' });
    }
  });

  it('любая роль заводит свои; чужое подключение — 404 not-found для всех адресов, Мастеру тоже', async () => {
    const id = await addOk('employee:anna');
    expect((await (await call('master', 'GET', API)).json()) as unknown).toEqual({ store: 'open', connections: [] });
    for (const [m, p, b] of [
      ['DELETE', `${API}/${id}`, undefined],
      ['POST', `${API}/${id}/check`, {}],
      ['GET', `${API}/${id}/models`, undefined],
      ['PUT', `${API}/${id}/default-model`, { model: 'x' }],
    ] as const) {
      const r = await call('master', m, p, b);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(await r.json()).toEqual({ error: 'not-found' });
    }
    expect(providerSeen).toHaveLength(0);
  });

  it('чужие методы — 405 с Allow; неизвестный адрес — 404', async () => {
    const id = await addOk('employee:anna');
    const r1 = await call('employee:anna', 'PUT', API, {});
    expect([r1.status, r1.headers.get('allow')]).toEqual([405, 'GET, HEAD, POST']);
    const r2 = await call('employee:anna', 'GET', `${API}/${id}`);
    expect([r2.status, r2.headers.get('allow')]).toEqual([405, 'DELETE']);
    const r3 = await call('employee:anna', 'GET', `${API}/${id}/check`);
    expect([r3.status, r3.headers.get('allow')]).toEqual([405, 'POST']);
    const r4 = await call('employee:anna', 'POST', `${API}/${id}/models`, {});
    expect([r4.status, r4.headers.get('allow')]).toEqual([405, 'GET, HEAD']);
    const r5 = await call('employee:anna', 'POST', `${API}/${id}/default-model`, {});
    expect([r5.status, r5.headers.get('allow')]).toEqual([405, 'PUT']);
    expect((await call('employee:anna', 'GET', `${API}/${id}/other`)).status).toBe(404);
  });

  it('без шва (база не подключена) — 503 keys-unavailable', async () => {
    const r = await call('employee:anna', 'GET', API, undefined, baseNoDb);
    expect([r.status, await r.json()]).toEqual([503, { error: 'keys-unavailable' }]);
  });
});

describe('подключения: добавить, список, удалить, модель по умолчанию', () => {
  it('ответ без ключа: только последние 4 знака; no-store', async () => {
    const r = await add('employee:anna', { provider: 'anthropic', name: 'Рабочий', key: KEY });
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const text = await r.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toEqual({
      connection: {
        id: expect.any(String),
        provider: 'anthropic',
        name: 'Рабочий',
        baseUrl: null,
        keyLast4: 'x8Qw',
        defaultModel: null,
        createdAt: '2026-12-21T07:00:00.000Z',
      },
    });
    const list = await call('employee:anna', 'GET', API);
    const listText = await list.text();
    expect(listText).not.toContain(KEY);
    expect(JSON.parse(listText)).toMatchObject({ store: 'open', connections: [{ name: 'Рабочий', keyLast4: 'x8Qw' }] });
    // Поставщику при добавлении не звоним.
    expect(providerSeen).toHaveLength(0);
  });

  it('сколько угодно подключений; удаление — 204, второй раз — 404', async () => {
    for (let i = 0; i < 5; i += 1) await addOk('employee:anna', { name: `П${i}` });
    const list = (await (await call('employee:anna', 'GET', API)).json()) as { connections: { id: string; name: string }[] };
    expect(list.connections.map((c) => c.name)).toEqual(['П4', 'П3', 'П2', 'П1', 'П0']);
    const id = list.connections[0]?.id as string;
    const del = await call('employee:anna', 'DELETE', `${API}/${id}`);
    expect([del.status, await del.text()]).toEqual([204, '']);
    expect((await call('employee:anna', 'DELETE', `${API}/${id}`)).status).toBe(404);
  });

  it('модель по умолчанию: строка или null; поставщику не звоним; без поля — 400', async () => {
    const id = await addOk('employee:anna');
    const set = await call('employee:anna', 'PUT', `${API}/${id}/default-model`, { model: 'claude-test-a' });
    expect([set.status, ((await set.json()) as { connection: { defaultModel: string } }).connection.defaultModel]).toEqual([200, 'claude-test-a']);
    const clear = await call('employee:anna', 'PUT', `${API}/${id}/default-model`, { model: null });
    expect(((await clear.json()) as { connection: { defaultModel: null } }).connection.defaultModel).toBeNull();
    const none = await call('employee:anna', 'PUT', `${API}/${id}/default-model`, {});
    expect([none.status, await none.json()]).toEqual([400, { error: 'bad-request', field: 'model' }]);
    const bad = await call('employee:anna', 'PUT', `${API}/${id}/default-model`, { model: '' });
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'bad-request', field: 'model' }]);
    expect(providerSeen).toHaveLength(0);
  });

  it('поля: 400 bad-request с полем', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ name: 'x', key: KEY }, 'provider'],
      [{ provider: 'yandex', name: 'x', key: KEY }, 'provider'],
      [{ provider: 'anthropic', name: ' ', key: KEY }, 'name'],
      [{ provider: 'anthropic', name: 'x', key: 'short' }, 'key'],
    ];
    for (const [body, field] of cases) {
      const r = await add('employee:anna', body);
      expect([r.status, await r.json()], JSON.stringify(body)).toEqual([400, { error: 'bad-request', field }]);
    }
  });
});

describe('поставщики до карточки 3.6 и «совместимый» в частной сети', () => {
  it('google — 400 provider-not-supported', async () => {
    const r = await add('master', { provider: 'google', name: 'x', key: KEY });
    expect([r.status, await r.json()]).toEqual([400, { error: 'provider-not-supported' }]);
  });

  it('«совместимый» с адресом в интернете или по имени — provider-not-supported, даже Мастеру', async () => {
    for (const baseUrl of ['https://api.example.com/v1', 'http://model.internal/v1', 'http://169.254.169.254/', 'http://0.0.0.0/', undefined]) {
      const r = await add('master', { provider: 'openai-compatible', name: 'x', key: KEY, baseUrl });
      expect([r.status, await r.json()], String(baseUrl)).toEqual([400, { error: 'provider-not-supported' }]);
    }
  });

  it('«совместимый» в частной сети: Мастер — 201, остальные — 403', async () => {
    const r = await add('master', { provider: 'openai-compatible', name: 'Своя', key: KEY, baseUrl: 'http://10.0.0.5:8080/v1' });
    expect(r.status).toBe(201);
    const e = await add('employee:anna', { provider: 'openai-compatible', name: 'Своя', key: KEY, baseUrl: 'http://10.0.0.5:8080/v1' });
    expect([e.status, await e.json()]).toEqual([403, { error: 'forbidden' }]);
  });

  it('правило адреса: localhost и частные сети числом, http и https', () => {
    for (const ok of ['http://127.0.0.1:11434/v1', 'https://10.1.2.3/v1', 'http://172.16.0.1', 'http://192.168.1.10:8000', 'http://[::1]:8080', 'http://[fd00::1]/', 'http://localhost:8080']) {
      expect(compatibleUrlAllowed(ok), ok).toBe(true);
    }
    for (const no of ['https://8.8.8.8/v1', 'http://172.32.0.1', 'http://[::ffff:10.0.0.1]/', 'ftp://10.0.0.1', 'not a url', 42]) {
      expect(compatibleUrlAllowed(no), String(no)).toBe(false);
    }
  });
});

describe('проверка ключа и список моделей', () => {
  it('проверка: 200 ok; ключ уходит поставщику только в заголовке', async () => {
    const id = await addOk('employee:anna');
    const r = await call('employee:anna', 'POST', `${API}/${id}/check`, {});
    expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
    expect(providerSeen).toHaveLength(1);
    expect(providerSeen[0]?.url.startsWith('https://api.anthropic.com/v1/models')).toBe(true);
    expect(providerSeen[0]?.headers.get('x-api-key')).toBe(KEY);
  });

  it('список моделей: id и имя', async () => {
    const id = await addOk('employee:anna');
    const r = await call('employee:anna', 'GET', `${API}/${id}/models`);
    expect([r.status, await r.json()]).toEqual([200, { models: [{ id: 'claude-test-a', name: 'Claude Test A' }] }]);
  });

  it('отказ поставщика — 502 с причиной; ни ключа, ни текста поставщика в ответе и логе', async () => {
    const id = await addOk('employee:anna');
    providerReply = ANTHROPIC_401;
    logged.length = 0;
    const r = await call('employee:anna', 'POST', `${API}/${id}/check`, {});
    const text = await r.text();
    expect([r.status, JSON.parse(text)]).toEqual([502, { error: 'bad-key' }]);
    expect(text).not.toContain(KEY);
    expect(logged.join('\n')).not.toContain(KEY);
    expect(logged.join('\n')).not.toContain('invalid x-api-key');
  });

  it('поставщик не отвечает — 502 provider-unavailable', async () => {
    const id = await addOk('employee:anna');
    providerReply = () => {
      throw new TypeError('fetch failed');
    };
    const r = await call('employee:anna', 'GET', `${API}/${id}/models`);
    expect([r.status, await r.json()]).toEqual([502, { error: 'provider-unavailable' }]);
  });

  it('предел: 20 обращений к поставщикам в минуту на человека, дальше 429 с Retry-After; другого человека не трогает', async () => {
    // Свой человек: обращения других тестов предел не делят.
    const id = await addOk('employee:carl');
    for (let i = 0; i < 20; i += 1) expect((await call('employee:carl', 'POST', `${API}/${id}/check`, {})).status).toBe(200);
    const r = await call('employee:carl', 'GET', `${API}/${id}/models`);
    expect([r.status, await r.json()]).toEqual([429, { error: 'too-many' }]);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    const other = await addOk('employee:boris');
    expect((await call('employee:boris', 'POST', `${API}/${other}/check`, {})).status).toBe(200);
  });
});

describe('хранилище ключей', () => {
  it('поле store: open, closed (и чужое хранилище), absent, unavailable; список при этом отдаётся', async () => {
    await addOk('employee:anna');
    for (const [state, store] of [
      ['open', 'open'],
      ['closed', 'closed'],
      ['foreign', 'closed'],
      ['absent', 'absent'],
      ['unavailable', 'unavailable'],
    ] as const) {
      keyState = state;
      const r = await call('employee:anna', 'GET', API);
      const body = (await r.json()) as { store: string; connections: unknown[] };
      expect([r.status, body.store, body.connections.length], state).toEqual([200, store, 1]);
    }
  });

  it('заперто: добавление, проверка, модели — 423 personal-closed; поставщику не звоним', async () => {
    const id = await addOk('employee:anna');
    keyState = 'closed';
    for (const r of [
      await add('employee:anna', { provider: 'anthropic', name: 'x', key: KEY }),
      await call('employee:anna', 'POST', `${API}/${id}/check`, {}),
      await call('employee:anna', 'GET', `${API}/${id}/models`),
    ]) {
      expect([r.status, await r.json()]).toEqual([423, { error: 'personal-closed' }]);
    }
    expect(providerSeen).toHaveLength(0);
  });

  it('код личного не создан — 409 not-created; хранилище не отвечает — 503 keys-unavailable', async () => {
    keyState = 'absent';
    const a = await add('employee:anna', { provider: 'anthropic', name: 'x', key: KEY });
    expect([a.status, await a.json()]).toEqual([409, { error: 'not-created' }]);
    keyState = 'unavailable';
    const u = await add('employee:anna', { provider: 'anthropic', name: 'x', key: KEY });
    expect([u.status, await u.json()]).toEqual([503, { error: 'keys-unavailable' }]);
  });
});

describe('адаптер для потока (3.4)', () => {
  it('adapterFor: своё — адаптер поставщика; чужое — HttpError 404; заперто — ошибка шва', async () => {
    const id = await addOk('employee:anna');
    const service = createLlmService(memory, { fetch: providerFetch });
    const anna: JournalActor = { id: 'anna', email: 'anna' };
    expect((await service.adapterFor(anna, id)).provider).toBe('anthropic');
    await expect(service.adapterFor({ id: 'boris', email: 'boris' }, id)).rejects.toMatchObject({ status: 404 });
    keyState = 'closed';
    await expect(service.adapterFor(anna, id)).rejects.toBeInstanceOf(PersonalClosedError);
  });
});
