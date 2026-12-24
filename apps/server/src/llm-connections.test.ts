// Адреса подключений к моделям (карточка 3.2, договор #184 7904653327 + 7904795878 + 7904862055;
// карточка 3.6, договор #194 7908541601: google, «совместимый» с публичным адресом, основная и вторая).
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
  type LlmPrice,
  type LlmPrices,
  type LlmProvider,
  type LlmRole,
  type LlmShare,
  type LimitPeriod,
  type LimitStatus,
  type PersonalKeyState,
  type PersonalKeys,
  periodOf,
} from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import { compatibleUrlAllowed, createLlmService } from './llm-connections.js';
import type { Resolve } from './model-address.js';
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

/**
 * Шов подключений в памяти: та же видимость (только владелец), тот же отказ «совместимого» в частной сети не Мастеру,
 * те же правила ролей (первое — основное, удалили основную — вторая или самое раннее). Настоящие правила в SQL
 * проверяет packages/db/src/llm-connections.integration.test.ts.
 */
interface Stored extends LlmConnection {
  ownerId: string;
  key: string;
}
let rows: Stored[] = [];
let seq = 0;
/** Выдачи (3.10): почта человека в подмене — id@example.test; в установке — только те, кто в people. */
interface StoredShare {
  connectionId: string;
  granteeId: string;
  role: LlmRole | null;
  limitAmount: number | null;
  limitPeriod: LimitPeriod;
}
let shareRows: StoredShare[] = [];
const people = new Set(['master', 'anna', 'boris', 'dina']);
const emailOf = (id: string) => `${id}@example.test`;
const toShare = (s: StoredShare): LlmShare => ({
  person: { id: s.granteeId, email: emailOf(s.granteeId) },
  role: s.role,
  limitAmount: s.limitAmount,
  limitPeriod: s.limitPeriod,
  createdAt: new Date('2026-12-21T08:00:00Z'),
});
/** Как шов: выданное получателю — без кусков ключа и адреса, роль и лимит из выдачи, «от кого». */
const asShared = (r: Stored, s: StoredShare): LlmConnection => ({
  id: r.id,
  provider: r.provider,
  name: r.name,
  baseUrl: null,
  keyLast4: null,
  defaultModel: r.defaultModel,
  role: s.role,
  limitAmount: s.limitAmount,
  limitPeriod: s.limitPeriod,
  shared: { from: { id: r.ownerId, email: emailOf(r.ownerId) } },
  createdAt: new Date('2026-12-21T08:00:00Z'),
});
const sharedOf = (actorId: string, id: string): LlmConnection | null => {
  const s = shareRows.find((x) => x.connectionId === id && x.granteeId === actorId);
  const r = s && rows.find((x) => x.id === id);
  return s && r ? asShared(r, s) : null;
};
const notOwn = (actorId: string, id: string) => ({ ok: false as const, error: sharedOf(actorId, id) ? ('forbidden' as const) : ('not-found' as const) });
function limitOf(limit: { amount: unknown; period?: unknown } | null): { amount: number | null; period: LimitPeriod } | 'bad-amount' | 'bad-period' {
  if (limit === null) return { amount: null, period: 'month' };
  const amount = limit.amount;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1 || amount > 1e12) return 'bad-amount';
  const period = limit.period ?? 'month';
  if (period !== 'day' && period !== 'month') return 'bad-period';
  return { amount, period };
}
const memory: LlmConnections = {
  async list(actor) {
    const own: LlmConnection[] = rows.filter((r) => r.ownerId === actor.id).reverse();
    const shared = shareRows.filter((s) => s.granteeId === actor.id).map((s) => sharedOf(actor.id, s.connectionId) as LlmConnection);
    return [...shared, ...own];
  },
  async get(actor, id) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id) ?? sharedOf(actor.id, id);
    return r ? { ok: true, value: r } : { ok: false, error: 'not-found' };
  },
  async create(actor, input) {
    if (typeof input.name !== 'string' || input.name.trim() === '') return { ok: false, error: 'bad-name' };
    const key = input.key ?? (input.provider === 'openai-compatible' ? '' : null);
    if (key !== '' && (typeof key !== 'string' || key.length < 8 || /\s/.test(key))) return { ok: false, error: 'bad-key' };
    if (input.provider === 'openai-compatible' && input.privateNetwork !== false && actor.id !== 'master') return { ok: false, error: 'forbidden' };
    guard();
    if (input.verify) await input.verify();
    seq += 1;
    const row: Stored = {
      id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      ownerId: actor.id,
      provider: input.provider as LlmProvider,
      name: input.name.trim(),
      baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl : null,
      keyLast4: key === '' ? null : key.slice(-4),
      defaultModel: null,
      role: rows.some((x) => x.ownerId === actor.id) ? null : 'main',
      limitAmount: null,
      limitPeriod: 'month',
      shared: null,
      createdAt: new Date('2026-12-21T07:00:00Z'),
      key,
    };
    rows.push(row);
    return { ok: true, value: row };
  },
  async remove(actor, id) {
    const gone = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!gone) return notOwn(actor.id, id);
    shareRows = shareRows.filter((s) => s.connectionId !== id);
    rows = rows.filter((x) => x !== gone);
    if (gone.role === 'main') {
      const mine = rows.filter((x) => x.ownerId === actor.id);
      const next = mine.find((x) => x.role === 'secondary') ?? mine[0];
      if (next) rows = rows.map((x) => (x === next ? { ...x, role: 'main' } : x));
    }
    return { ok: true, value: undefined };
  },
  async setRole(actor, id, role) {
    if (role !== null && role !== 'main' && role !== 'secondary') return { ok: false, error: 'bad-role' };
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return { ok: false, error: 'not-found' };
    if (r.role !== role) {
      if (r.role === 'main') return { ok: false, error: 'main-required' };
      const was = r.role;
      rows = rows.map((x) => {
        if (x.ownerId !== actor.id) return x;
        if (x === r) return { ...x, role };
        if (role !== null && x.role === role) return { ...x, role: role === 'main' && was === 'secondary' ? 'secondary' : null };
        return x;
      });
    }
    return { ok: true, value: rows.filter((x) => x.ownerId === actor.id).reverse() };
  },
  async main(actor) {
    return rows.find((x) => x.ownerId === actor.id && x.role === 'main') ?? null;
  },
  async setDefaultModel(actor, id, model, options) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return notOwn(actor.id, id);
    if (model !== null && (typeof model !== 'string' || model === '')) return { ok: false, error: 'bad-model' };
    if (model !== null && r.limitAmount !== null && !priceTable.has(`${r.provider}/${model}`)) return { ok: false, error: 'no-price' };
    if (options?.ifEmpty && r.defaultModel !== null) return { ok: true, value: r };
    const next = { ...r, defaultModel: model };
    rows = rows.map((x) => (x === r ? next : x));
    return { ok: true, value: next };
  },
  async secret(actor, id) {
    const r = rows.find((x) => x.id === id && (x.ownerId === actor.id || sharedOf(actor.id, id) !== null));
    if (!r) return { ok: false, error: 'not-found' };
    guard();
    return { ok: true, value: { provider: r.provider, key: r.key, baseUrl: r.baseUrl } };
  },
  // Лимит (3.9) — те же правила, что в шве: целое 1..10¹² µUSD, day|month, модель по умолчанию с ценой.
  async setLimit(actor, id, limit) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return notOwn(actor.id, id);
    if (limit === null) {
      const next = { ...r, limitAmount: null };
      rows = rows.map((x) => (x === r ? next : x));
      return { ok: true, value: next };
    }
    const amount = limit.amount;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1 || amount > 1e12) return { ok: false, error: 'bad-amount' };
    const period = limit.period ?? 'month';
    if (period !== 'day' && period !== 'month') return { ok: false, error: 'bad-period' };
    if (r.defaultModel !== null && !priceTable.has(`${r.provider}/${r.defaultModel}`)) return { ok: false, error: 'no-price' };
    const next: Stored = { ...r, limitAmount: amount, limitPeriod: period };
    rows = rows.map((x) => (x === r ? next : x));
    return { ok: true, value: next };
  },
  async limits(actor, at) {
    const out = new Map<string, LimitStatus>();
    for (const s of shareRows) {
      if (s.granteeId !== actor.id || s.limitAmount === null) continue;
      const { start, end } = periodOf(at, s.limitPeriod, 'UTC');
      const spent = spends.filter((x) => x.connectionId === s.connectionId && x.spenderId === actor.id && x.at >= start && x.at < end).reduce((n, x) => n + x.amount, 0);
      out.set(s.connectionId, { amount: s.limitAmount, period: s.limitPeriod, currency: 'USD', spent, periodStart: start, resetsAt: end, reached: spent >= s.limitAmount });
    }
    for (const r of rows) {
      if (r.ownerId !== actor.id || r.limitAmount === null) continue;
      const { start, end } = periodOf(at, r.limitPeriod, 'UTC');
      const spent = spends.filter((x) => x.connectionId === r.id && x.at >= start && x.at < end).reduce((n, x) => n + x.amount, 0);
      out.set(r.id, { amount: r.limitAmount, period: r.limitPeriod, currency: 'USD', spent, periodStart: start, resetsAt: end, reached: spent >= r.limitAmount });
    }
    return out;
  },
  async spendStatus() {
    throw new Error('не нужно адресам подключений');
  },
  async recordSpend() {
    throw new Error('не нужно адресам подключений');
  },
  async openSpend() {
    throw new Error('не нужно адресам подключений');
  },
  async spendLeftovers() {
    throw new Error('не нужно адресам подключений');
  },
  // Выдача (3.10) — те же правила, что в шве; настоящие — packages/db/src/llm-shares.integration.test.ts.
  async shares(actor, id, at) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return notOwn(actor.id, id);
    const { start, end } = periodOf(at, r.limitPeriod, 'UTC');
    const spentBy = (who: string) =>
      spends.filter((x) => x.connectionId === r.id && (x.spenderId ?? r.ownerId) === who && x.at >= start && x.at < end).reduce((n, x) => n + x.amount, 0);
    return {
      ok: true,
      value: {
        period: { period: r.limitPeriod, start, end },
        own: { spent: spentBy(r.ownerId) },
        shares: shareRows
          .filter((s) => s.connectionId === r.id)
          .map((s) => {
            let limit: LimitStatus | null = null;
            if (s.limitAmount !== null) {
              const p = periodOf(at, s.limitPeriod, 'UTC');
              const spent = spends.filter((x) => x.connectionId === r.id && x.spenderId === s.granteeId && x.at >= p.start && x.at < p.end).reduce((n, x) => n + x.amount, 0);
              limit = { amount: s.limitAmount, period: s.limitPeriod, currency: 'USD', spent, periodStart: p.start, resetsAt: p.end, reached: spent >= s.limitAmount };
            }
            return { share: toShare(s), limit, spent: spentBy(s.granteeId) };
          }),
      },
    };
  },
  async grant(actor, id, email) {
    if (typeof email !== 'string' || !email.includes('@')) return { ok: false, error: 'bad-email' };
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return notOwn(actor.id, id);
    const who = [...people].find((p) => emailOf(p) === email.trim().toLowerCase());
    if (!who) return { ok: false, error: 'unknown-person' };
    if (who === actor.id) return { ok: false, error: 'bad-email' };
    const was = shareRows.find((s) => s.connectionId === id && s.granteeId === who);
    if (was) return { ok: true, value: { share: toShare(was), created: false } };
    const hasMain = rows.some((x) => x.ownerId === who && x.role === 'main') || shareRows.some((s) => s.granteeId === who && s.role === 'main');
    const s: StoredShare = { connectionId: id, granteeId: who, role: hasMain ? null : 'main', limitAmount: null, limitPeriod: 'month' };
    shareRows.push(s);
    return { ok: true, value: { share: toShare(s), created: true } };
  },
  async revoke(actor, id, personId) {
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return notOwn(actor.id, id);
    const s = shareRows.find((x) => x.connectionId === id && x.granteeId === personId);
    if (!s) return { ok: false, error: 'not-found' };
    shareRows = shareRows.filter((x) => x !== s);
    return { ok: true, value: undefined };
  },
  async setPersonLimit(actor, id, personId, limit) {
    const clean = limitOf(limit);
    if (typeof clean === 'string') return { ok: false, error: clean };
    const r = rows.find((x) => x.id === id && x.ownerId === actor.id);
    if (!r) return notOwn(actor.id, id);
    const s = shareRows.find((x) => x.connectionId === id && x.granteeId === personId);
    if (!s) return { ok: false, error: 'not-found' };
    if (clean.amount !== null && r.defaultModel !== null && !priceTable.has(`${r.provider}/${r.defaultModel}`)) return { ok: false, error: 'no-price' };
    s.limitAmount = clean.amount;
    if (clean.amount !== null) s.limitPeriod = clean.period;
    return { ok: true, value: toShare(s) };
  },
};

/** Расход по подключениям (пишет тест) и таблица цен в памяти (только Мастер правит, как в шве). */
let spends: { connectionId: string; amount: number; at: Date; spenderId?: string }[] = [];
const priceTable = new Map<string, LlmPrice>();
const prices: LlmPrices = {
  async canEdit(actor) {
    return actor.id === 'master';
  },
  async list() {
    return [...priceTable.values()];
  },
  async get(provider, model) {
    return priceTable.get(`${provider}/${model}`) ?? null;
  },
  async put(actor, input) {
    if (actor.id !== 'master') return { ok: false, error: 'forbidden' };
    if (typeof input['model'] !== 'string' || input['model'] === '') return { ok: false, error: 'bad-model' };
    if (typeof input['input'] !== 'number' || input['input'] < 0) return { ok: false, error: 'bad-input' };
    const p: LlmPrice = {
      provider: input['provider'] as LlmProvider,
      model: input['model'],
      input: input['input'],
      output: Number(input['output']),
      cachedInput: null,
      cacheWrite: null,
      tierThreshold: null,
      tierInput: null,
      tierOutput: null,
      tierCachedInput: null,
      tierCacheWrite: null,
      updatedAt: new Date('2026-12-21T07:00:00Z'),
    };
    priceTable.set(`${p.provider}/${p.model}`, p);
    return { ok: true, value: p };
  },
  async remove(actor, provider, model) {
    if (actor.id !== 'master') return { ok: false, error: 'forbidden' };
    priceTable.delete(`${String(provider)}/${String(model)}`);
    return { ok: true, value: undefined };
  },
};

/** Поставщик: ответ задаёт тест; запросы копятся. */
let providerReply: () => Response = () => new Response('{}', { status: 500 });
const providerSeen: { url: string; headers: Headers }[] = [];
const providerFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  providerSeen.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, headers: new Headers(init?.headers) });
  return providerReply();
}) as typeof fetch;
/** fetch «совместимого» вне частной сети (в Системе — с проверкой адреса соединения): свой, чтобы видеть, что выбран он. */
const publicSeen: string[] = [];
const publicHeaders: Headers[] = [];
let publicModels: Record<string, unknown>[] = [];
const publicFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  publicHeaders.push(new Headers(init?.headers));
  publicSeen.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  return new Response(JSON.stringify({ object: 'list', data: publicModels }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}) as typeof fetch;
/** DNS для проверки адреса при сохранении. */
const resolve: Resolve = async (host) => {
  const table: Record<string, string[]> = {
    'api.example.com': ['93.184.216.34'],
    'inner.example.com': ['10.0.0.7'],
    'mixed.example.com': ['8.8.8.8', '169.254.169.254'],
    'v6inner.example.com': ['fd00:ec2::254'],
    localhost: ['127.0.0.1', '::1'],
  };
  const found = table[host];
  if (!found) throw Object.assign(new Error('нет имени'), { code: 'ENOTFOUND' });
  return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};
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
      llmPrices: prices,
      modelAdapterOptions: { fetch: providerFetch, publicCompatibleFetch: publicFetch },
      modelResolve: resolve,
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
  shareRows = [];
  providerSeen.length = 0;
  publicSeen.length = 0;
  publicHeaders.length = 0;
  publicModels = [{ id: 'own-model', object: 'model', created: 0, owned_by: 'me' }];
  providerReply = ANTHROPIC_MODELS;
  spends = [];
  priceTable.clear();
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
      ['PUT', `${API}/x/role`],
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
      ['PUT', `${API}/${id}/role`, { role: 'secondary' }],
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
    const r6 = await call('employee:anna', 'POST', `${API}/${id}/role`, {});
    expect([r6.status, r6.headers.get('allow')]).toEqual([405, 'PUT']);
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
        defaultModelTools: null,
        role: 'main',
        // Лимита трат нет (3.9).
        limit: null,
        // Своё, не выданное (3.10).
        shared: null,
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
    const shown = (await (await call('employee:anna', 'GET', API)).json()) as { connections: { defaultModel: string | null; defaultModelTools: boolean | null }[] };
    expect(shown.connections.find((c) => c.defaultModel === 'claude-test-a')?.defaultModelTools).toBe(true);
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

describe('поставщик по ключу и адресу (карточка 3.31, Т02.45, Т02.46)', () => {
  type Conn = { id: string; provider: string; name: string; baseUrl: string | null; keyLast4: string | null; defaultModel: string | null };
  const connect = async (body: Record<string, unknown>, who = 'employee:anna'): Promise<Conn> => {
    const r = await add(who, body);
    expect(r.status, JSON.stringify(body)).toBe(201);
    return ((await r.json()) as { connection: Conn }).connection;
  };

  it('вид ключа → поставщик и адрес; имя ставит Система; никуда не звоним', async () => {
    // Метка OpenAI собирается на ходу: выдуманный ключ с ней целиком GitHub принимает за настоящий.
    const marked = `sk-notreal${['T3Blbk', 'FJ'].join('')}notreal4`;
    const cases: [string, string, string | null, string][] = [
      ['sk-ant-api03-not-real-0001', 'anthropic', null, 'Anthropic'],
      ['sk-proj-not-real-0002', 'openai', null, 'OpenAI'],
      ['sk-svcacct-not-real-0003', 'openai', null, 'OpenAI 2'],
      [marked, 'openai', null, 'OpenAI 3'],
      ['AIzaNotReal0005', 'google', null, 'Google Gemini'],
      ['AQ.NotReal0006', 'google', null, 'Google Gemini 2'],
      ['sk-or-v1-not-real-0007', 'openai-compatible', 'https://openrouter.ai/api/v1', 'OpenRouter'],
      ['gsk_NotReal0008', 'openai-compatible', 'https://api.groq.com/openai/v1', 'Groq'],
    ];
    for (const [key, provider, baseUrl, name] of cases) {
      expect(await connect({ key }), key).toMatchObject({ provider, baseUrl, name, keyLast4: key.slice(-4), defaultModel: null });
    }
    expect([providerSeen.length, publicSeen.length]).toEqual([0, 0]);
  });

  it('вид не узнан — вопрос «чей ключ»: ничего не сохранено, не отправлено, ключа в ответе нет', async () => {
    for (const key of [KEY, 'sk-0123456789abcdef0123456789abcdef']) {
      const r = await add('employee:anna', { key });
      const text = await r.text();
      expect(r.status).toBe(400);
      expect(text).not.toContain(key);
      const body = JSON.parse(text) as { error: string; field: string; providers: { id: string; name: string }[] };
      expect([body.error, body.field]).toEqual(['provider-unknown', 'provider']);
      expect(body.providers.map((p) => p.id)).toEqual(['anthropic', 'openai', 'google', 'openrouter', 'groq', 'deepseek', 'mistral']);
    }
    expect(rows).toHaveLength(0);
    expect([providerSeen.length, publicSeen.length]).toEqual([0, 0]);
  });

  it('ответ человека: названный поставщик; «другой» — с адресом, без адреса address-needed', async () => {
    expect(await connect({ key: KEY, provider: 'deepseek' })).toMatchObject({ provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com', name: 'DeepSeek' });
    expect(await connect({ key: KEY, provider: 'mistral' })).toMatchObject({ baseUrl: 'https://api.mistral.ai/v1', name: 'Mistral' });
    expect(await connect({ key: KEY, provider: 'openai' })).toMatchObject({ provider: 'openai', baseUrl: null });
    const none = await add('employee:anna', { key: KEY, provider: 'other' });
    expect([none.status, await none.json()]).toEqual([400, { error: 'address-needed', field: 'baseUrl' }]);
    expect(await connect({ key: KEY, provider: 'other', baseUrl: 'https://api.example.com/v1' })).toMatchObject({ provider: 'openai-compatible', name: 'api.example.com' });
  });

  it('адрес важнее вида ключа: ключ уходит только туда', async () => {
    const c = await connect({ key: 'sk-ant-api03-not-real-0001', baseUrl: 'https://api.example.com/v1' });
    expect(c).toMatchObject({ provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1' });
    await call('employee:anna', 'GET', `${API}/${c.id}/models`);
    expect(publicSeen).toEqual(['https://api.example.com/v1/models']);
    expect(providerSeen).toHaveLength(0);
    // Свой формат — только у точного имени хоста поставщика.
    expect(await connect({ key: KEY, baseUrl: 'https://api.anthropic.com/' })).toMatchObject({ provider: 'anthropic', baseUrl: null });
    const like = await add('employee:anna', { key: KEY, baseUrl: 'https://api.anthropic.com.example.com' });
    expect(await like.json()).toEqual({ error: 'address-unresolved', field: 'baseUrl' });
    const inner = await add('employee:anna', { key: KEY, baseUrl: 'https://inner.example.com/v1' });
    expect(await inner.json()).toEqual({ error: 'address-refused', field: 'baseUrl' });
    const own = await add('employee:anna', { key: KEY, baseUrl: 'http://10.0.0.5:8080/v1' });
    expect(own.status).toBe(403);
  });

  it('без ключа: хватает адреса, заголовка с ключом нет; ни ключа, ни адреса или свой формат без ключа — 400 key', async () => {
    const c = await connect({ baseUrl: 'https://api.example.com/v1', key: ' ' });
    expect(c.keyLast4).toBeNull();
    await call('employee:anna', 'GET', `${API}/${c.id}/models`);
    expect(publicHeaders[0]?.has('authorization')).toBe(false);
    for (const body of [{}, { provider: 'anthropic' }, { provider: 'groq' }, { baseUrl: 'https://api.openai.com/v1' }, { key: 'short' }]) {
      const r = await add('employee:anna', body);
      expect([r.status, await r.json()], JSON.stringify(body)).toEqual([400, { error: 'bad-request', field: 'key' }]);
    }
  });
});

describe('средняя модель сразу после ключа (карточка 3.31, слова владельца 22.12)', () => {
  // Свои люди: предел обращений к поставщику — на человека, общий на весь файл.
  const auto = (id: string, who = 'employee:vera', body: Record<string, unknown> = { auto: true }): Promise<Response> => call(who, 'PUT', `${API}/${id}/default-model`, body);
  const claude = (...ids: string[]) => json(200, { data: ids.map((id) => ({ type: 'model', id, display_name: id, created_at: '2026-09-01T00:00:00Z' })), has_more: false, first_id: ids[0], last_id: ids.at(-1) });
  const price = (model: string, input: number, output: number): Promise<unknown> => prices.put({ id: 'master', email: '' }, { provider: 'anthropic', model, input, output });
  type Body = { connection: { defaultModel: string | null }; models: { id: string; name: string }[] };

  it('один запрос: ключ проверен, список отдан, стоит средняя по цене и новая в своём уровне', async () => {
    for (const [m, i, o] of [['c-small-4', 1, 5], ['c-mid-4-5', 3, 15], ['c-mid-4-10', 3, 15], ['c-big-5', 5, 25], ['c-top-5', 10, 50]] as const) await price(m, i, o);
    providerReply = claude('c-top-5', 'c-big-5', 'c-mid-4-10', 'c-mid-4-5', 'c-small-4', 'c-unpriced');
    const id = await addOk('employee:vera');
    const r = await auto(id);
    const body = (await r.json()) as Body;
    expect([r.status, body.connection.defaultModel]).toEqual([200, 'c-mid-4-10']);
    expect(body.models).toHaveLength(6);
    expect(providerSeen).toHaveLength(1);
  });

  it('выбранную человеком не трогает, список отдаёт', async () => {
    const id = await addOk('employee:vera');
    await auto(id, 'employee:vera', { model: 'my-own' });
    const body = (await (await auto(id)).json()) as Body;
    expect([body.connection.defaultModel, body.models.map((m) => m.id)]).toEqual(['my-own', ['claude-test-a']]);
  });

  it('из двух средних — дешёвая; цен нет — первая в списке поставщика, на экран список по именам; пустой список — null', async () => {
    for (const [m, i] of [['a', 40], ['b', 30], ['c', 20], ['d', 10]] as const) await price(m, i, i);
    providerReply = claude('a', 'b', 'c', 'd');
    expect(((await (await auto(await addOk('employee:vera'))).json()) as Body).connection.defaultModel).toBe('c');
    const body = { key: KEY, baseUrl: 'https://api.example.com/v1' };
    const own = async (): Promise<string> => ((await (await add('employee:vera', body)).json()) as { connection: { id: string } }).connection.id;
    publicModels = ['m-2', 'm-3', 'm-1'].map((id) => ({ id, object: 'model' }));
    const first = (await (await auto(await own())).json()) as Body;
    expect([first.connection.defaultModel, first.models.map((m) => m.id)]).toEqual(['m-2', ['m-1', 'm-2', 'm-3']]);
    publicModels = [];
    const empty = await auto(await own());
    expect([empty.status, await empty.json()]).toMatchObject([200, { connection: { defaultModel: null }, models: [] }]);
  });

  it('с лимитом — только модель с ценой в таблице', async () => {
    const id = await addOk('employee:vera');
    expect((await call('employee:vera', 'PUT', `${API}/${id}/limit`, { amount: 1000 })).status).toBe(200);
    providerReply = claude('a', 'b', 'c');
    expect(((await (await auto(id)).json()) as Body).connection.defaultModel).toBeNull();
    await price('c', 1, 2);
    expect(((await (await auto(id)).json()) as Body).connection.defaultModel).toBe('c');
  });

  it('добавить с auto: проверка до записи; годен — подключение, список и средняя одним ответом и одним запросом', async () => {
    const r = await add('employee:vera', { key: 'sk-ant-api03-not-real-0001', auto: true });
    expect([r.status, await r.json()]).toMatchObject([201, { connection: { provider: 'anthropic', defaultModel: 'claude-test-a' }, models: [{ id: 'claude-test-a', name: 'Claude Test A' }] }]);
    expect(providerSeen.map((x) => x.headers.get('x-api-key'))).toEqual(['sk-ant-api03-not-real-0001']);
  });

  it('добавить с auto: неверный ключ — 502, ничего не сохранено; другой отказ и предел — сохранено с причиной', async () => {
    const body = { key: 'sk-ant-api03-not-real-0001', auto: true };
    providerReply = ANTHROPIC_401;
    const bad = await add('employee:vera', body);
    expect([bad.status, await bad.json()]).toEqual([502, { error: 'bad-key' }]);
    expect(rows).toHaveLength(0);
    providerReply = json(500, {});
    const down = await add('employee:vera', body);
    expect([down.status, await down.json()]).toMatchObject([201, { connection: { defaultModel: null }, models: null, reason: 'provider-unavailable' }]);
    const wrong = await add('employee:vera', { ...body, auto: 'yes' });
    expect([wrong.status, await wrong.json()]).toEqual([400, { error: 'bad-request', field: 'auto' }]);
    let last = down;
    for (let i = 0; i < 25 && !last.headers.has('retry-after'); i += 1) last = await add('employee:flood', body);
    expect([last.status, await last.json()]).toMatchObject([201, { models: null, reason: 'too-many' }]);
  });

  it('добавить с auto: чужая частная сеть и запертое хранилище — отказ раньше запроса к поставщику', async () => {
    const own = await add('employee:vera', { key: KEY, baseUrl: 'http://10.0.0.5:8080/v1', auto: true });
    expect(own.status).toBe(403);
    keyState = 'locked' as PersonalKeyState;
    expect((await add('employee:vera', { key: 'sk-ant-api03-not-real-0001', auto: true })).status).toBe(423);
    expect([providerSeen.length, publicSeen.length, rows.length]).toEqual([0, 0, 0]);
  });

  it('удачная проверка ключа ставит среднюю, если её ещё нет; выбор человека не трогает', async () => {
    const id = await addOk('employee:vera');
    const check = async () => (await call('employee:vera', 'POST', `${API}/${id}/check`, {})).json() as Promise<unknown>;
    expect(await check()).toMatchObject({ ok: true, connection: { defaultModel: 'claude-test-a' } });
    await auto(id, 'employee:vera', { model: 'my-own' });
    expect(await check()).toEqual({ ok: true });
    expect(rows[0]?.defaultModel).toBe('my-own');
  });

  it('ключ неверный — 502 с причиной, умолчания нет, подключение осталось; чужое — 404; auto не true или с model — 400', async () => {
    const id = await addOk('employee:vera');
    providerReply = ANTHROPIC_401;
    const bad = await auto(id);
    expect([bad.status, await bad.json()]).toEqual([502, { error: 'bad-key' }]);
    expect(rows[0]?.defaultModel).toBeNull();
    expect((await auto(id, 'employee:boris')).status).toBe(404);
    for (const body of [{ auto: false }, { auto: true, model: 'x' }]) {
      const r = await auto(id, 'employee:vera', body);
      expect([r.status, await r.json()]).toEqual([400, { error: 'bad-request', field: 'auto' }]);
    }
  });
});

describe('поставщики: google и «совместимый» (карточка 3.6)', () => {
  it('google — 201 для любого человека; проверка ключа идёт к Google с ключом в x-goog-api-key', async () => {
    const r = await add('employee:anna', { provider: 'google', name: 'Gemini', key: KEY });
    expect(r.status).toBe(201);
    const id = ((await r.json()) as { connection: { id: string } }).connection.id;
    providerReply = json(200, { models: [{ name: 'models/gemini-test', displayName: 'Gemini Test', supportedGenerationMethods: ['generateContent'] }] });
    const c = await call('employee:anna', 'POST', `${API}/${id}/check`, {});
    expect([c.status, await c.json()]).toMatchObject([200, { ok: true, connection: { defaultModel: 'gemini-test' } }]);
    expect(providerSeen[0]?.url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')).toBe(true);
    expect(providerSeen[0]?.headers.get('x-goog-api-key')).toBe(KEY);
  });

  it('«совместимый» с публичным адресом по https — 201 для любого человека; запросы идут через fetch с проверкой адреса', async () => {
    const r = await add('employee:anna', { provider: 'openai-compatible', name: 'Внешний', key: KEY, baseUrl: 'https://api.example.com/v1' });
    expect(r.status).toBe(201);
    const id = ((await r.json()) as { connection: { id: string } }).connection.id;
    const m = await call('employee:anna', 'GET', `${API}/${id}/models`);
    expect([m.status, await m.json()]).toEqual([200, { models: [{ id: 'own-model', name: 'own-model', tools: false }] }]);
    expect(publicSeen).toEqual(['https://api.example.com/v1/models']);
    expect(providerSeen).toHaveLength(0);
  });

  it('публичный адрес: только https; внутренние адреса и имена, что в них смотрят, — отказ, Мастеру тоже', async () => {
    const cases: [unknown, { error: string; field?: string }][] = [
      ['http://api.example.com/v1', { error: 'bad-request', field: 'baseUrl' }],
      ['https://user:pw@api.example.com/v1', { error: 'bad-request', field: 'baseUrl' }],
      ['https://api.example.com/v1?x=1', { error: 'bad-request', field: 'baseUrl' }],
      ['https://inner.example.com/v1', { error: 'address-refused', field: 'baseUrl' }],
      ['https://mixed.example.com/v1', { error: 'address-refused', field: 'baseUrl' }],
      ['https://v6inner.example.com/v1', { error: 'address-refused', field: 'baseUrl' }],
      ['https://169.254.169.254/latest', { error: 'address-refused', field: 'baseUrl' }],
      ['https://100.64.0.1/v1', { error: 'address-refused', field: 'baseUrl' }],
      ['https://[::ffff:169.254.169.254]/', { error: 'address-refused', field: 'baseUrl' }],
      ['https://nx.example.com/v1', { error: 'address-unresolved', field: 'baseUrl' }],
      // localhost — имя, а не число: разрешается в петлю и отклоняется (договор #194 7908541601, п. 2).
      ['https://localhost:8443/v1', { error: 'address-refused', field: 'baseUrl' }],
      ['http://localhost:8080/v1', { error: 'bad-request', field: 'baseUrl' }],
      ['ftp://api.example.com', { error: 'bad-request', field: 'baseUrl' }],
      [undefined, { error: 'bad-request', field: 'baseUrl' }],
    ];
    for (const who of ['employee:anna', 'master']) {
      for (const [baseUrl, body] of cases) {
        const r = await add(who, { provider: 'openai-compatible', name: 'x', key: KEY, baseUrl });
        expect([r.status, await r.json()], `${who} ${String(baseUrl)}`).toEqual([400, body]);
      }
    }
  });

  it('«совместимый» в частной сети числом: Мастер — 201, остальные — 403 (решение #184 7904862055)', async () => {
    const r = await add('master', { provider: 'openai-compatible', name: 'Своя', key: KEY, baseUrl: 'http://10.0.0.5:8080/v1' });
    expect(r.status).toBe(201);
    const e = await add('employee:anna', { provider: 'openai-compatible', name: 'Своя', key: KEY, baseUrl: 'http://10.0.0.5:8080/v1' });
    expect([e.status, await e.json()]).toEqual([403, { error: 'forbidden' }]);
  });

  it('правило частного адреса: петля и частные сети числом, http и https; localhost по имени — нет', () => {
    for (const ok of ['http://127.0.0.1:11434/v1', 'https://10.1.2.3/v1', 'http://172.16.0.1', 'http://192.168.1.10:8000', 'http://[::1]:8080', 'http://[fd00::1]/']) {
      expect(compatibleUrlAllowed(ok), ok).toBe(true);
    }
    for (const no of ['https://8.8.8.8/v1', 'http://172.32.0.1', 'http://[::ffff:10.0.0.1]/', 'ftp://10.0.0.1', 'http://localhost:8080', 'not a url', 42]) {
      expect(compatibleUrlAllowed(no), String(no)).toBe(false);
    }
  });
});

describe('основная и вторая (Т02.21, Т02.30, Т02.31)', () => {
  type ListBody = { store: string; connections: { id: string; name: string; role: string | null }[] };
  const roles = async (who: string): Promise<Record<string, string | null>> => {
    const body = (await (await call(who, 'GET', API)).json()) as ListBody;
    return Object.fromEntries(body.connections.map((c) => [c.name, c.role]));
  };
  const setRole = (who: string, id: string, role: unknown): Promise<Response> => call(who, 'PUT', `${API}/${id}/role`, { role });

  it('первое подключение — основное само; остальные без роли', async () => {
    await addOk('employee:anna', { name: 'A' });
    await addOk('employee:anna', { name: 'B' });
    expect(await roles('employee:anna')).toEqual({ A: 'main', B: null });
  });

  it('вторая, смена основной, обмен местами; ответ — весь список и store', async () => {
    const a = await addOk('employee:anna', { name: 'A' });
    const b = await addOk('employee:anna', { name: 'B' });
    const c = await addOk('employee:anna', { name: 'C' });
    const r = await setRole('employee:anna', b, 'secondary');
    const body = (await r.json()) as ListBody;
    expect([r.status, body.store, body.connections.map((x) => [x.name, x.role])]).toEqual([
      200,
      'open',
      [
        ['C', null],
        ['B', 'secondary'],
        ['A', 'main'],
      ],
    ]);
    // main на второй — меняются местами.
    expect((await setRole('employee:anna', b, 'main')).status).toBe(200);
    expect(await roles('employee:anna')).toEqual({ A: 'secondary', B: 'main', C: null });
    // main на подключении без роли — прежняя основная без роли, вторая остаётся.
    expect((await setRole('employee:anna', c, 'main')).status).toBe(200);
    expect(await roles('employee:anna')).toEqual({ A: 'secondary', B: null, C: 'main' });
    // secondary на другом — прежняя вторая без роли.
    expect((await setRole('employee:anna', b, 'secondary')).status).toBe(200);
    expect(await roles('employee:anna')).toEqual({ A: null, B: 'secondary', C: 'main' });
    // снять вторую.
    expect((await setRole('employee:anna', b, null)).status).toBe(200);
    expect(await roles('employee:anna')).toEqual({ A: null, B: null, C: 'main' });
    void a;
  });

  it('основную нельзя снять или сделать второй — 409 main-required; поля и чужое — 400 и 404', async () => {
    const a = await addOk('employee:anna', { name: 'A' });
    for (const role of [null, 'secondary']) {
      const r = await setRole('employee:anna', a, role);
      expect([r.status, await r.json()], String(role)).toEqual([409, { error: 'main-required' }]);
    }
    for (const role of ['first', 1, '']) {
      const r = await setRole('employee:anna', a, role);
      expect([r.status, await r.json()], String(role)).toEqual([400, { error: 'bad-request', field: 'role' }]);
    }
    const none = await call('employee:anna', 'PUT', `${API}/${a}/role`, {});
    expect([none.status, await none.json()]).toEqual([400, { error: 'bad-request', field: 'role' }]);
    const foreign = await setRole('employee:boris', a, 'main');
    expect([foreign.status, await foreign.json()]).toEqual([404, { error: 'not-found' }]);
    expect(providerSeen).toHaveLength(0);
  });

  it('удалили основную — основной становится вторая, без второй — самое раннее из оставшихся', async () => {
    const a = await addOk('employee:anna', { name: 'A' });
    await addOk('employee:anna', { name: 'B' });
    const c = await addOk('employee:anna', { name: 'C' });
    await setRole('employee:anna', c, 'secondary');
    expect((await call('employee:anna', 'DELETE', `${API}/${a}`)).status).toBe(204);
    expect(await roles('employee:anna')).toEqual({ B: null, C: 'main' });
    expect((await call('employee:anna', 'DELETE', `${API}/${c}`)).status).toBe(204);
    expect(await roles('employee:anna')).toEqual({ B: 'main' });
  });

  it('роль меняется и при запертом хранилище: ключ не нужен', async () => {
    await addOk('employee:anna', { name: 'A' });
    const b = await addOk('employee:anna', { name: 'B' });
    keyState = 'closed';
    const r = await setRole('employee:anna', b, 'main');
    expect([r.status, ((await r.json()) as ListBody).store]).toEqual([200, 'closed']);
  });

  it('что отвечает новому чату: основное подключение и его модель; нет подключений — no-connection; нет модели — no-model', async () => {
    const service = createLlmService(memory, { fetch: providerFetch });
    const anna: JournalActor = { id: 'anna', email: 'anna' };
    await expect(service.defaultFor(anna)).rejects.toMatchObject({ reason: 'no-connection' });
    const a = await addOk('employee:anna', { name: 'A' });
    await expect(service.defaultFor(anna)).rejects.toMatchObject({ reason: 'no-model' });
    const g = await addOk('employee:anna', { name: 'G', provider: 'google' });
    await call('employee:anna', 'PUT', `${API}/${a}/default-model`, { model: 'claude-test-a' });
    await call('employee:anna', 'PUT', `${API}/${g}/default-model`, { model: 'gemini-test' });
    let d = await service.defaultFor(anna);
    expect([d.connectionId, d.provider, d.model, d.adapter.provider]).toEqual([a, 'anthropic', 'claude-test-a', 'anthropic']);
    // Сменили основную — новый чат отвечает её моделью по умолчанию (у каждого подключения своя).
    await setRole('employee:anna', g, 'main');
    d = await service.defaultFor(anna);
    expect([d.connectionId, d.provider, d.model, d.adapter.provider]).toEqual([g, 'google', 'gemini-test', 'google']);
  });
});

describe('проверка ключа и список моделей', () => {
  it('проверка: 200 ok; ключ уходит поставщику только в заголовке', async () => {
    const id = await addOk('employee:anna');
    const r = await call('employee:anna', 'POST', `${API}/${id}/check`, {});
    expect([r.status, await r.json()]).toMatchObject([200, { ok: true, connection: { id, defaultModel: 'claude-test-a' } }]);
    expect(providerSeen).toHaveLength(1);
    expect(providerSeen[0]?.url.startsWith('https://api.anthropic.com/v1/models')).toBe(true);
    expect(providerSeen[0]?.headers.get('x-api-key')).toBe(KEY);
  });

  it('список моделей: id, имя и признак tools (3.24)', async () => {
    const id = await addOk('employee:anna');
    const r = await call('employee:anna', 'GET', `${API}/${id}/models`);
    expect([r.status, await r.json()]).toEqual([200, { models: [{ id: 'claude-test-a', name: 'Claude Test A', tools: true }] }]);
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

  // Карточка 3.8 (#206, договор 7914465941): причина проверки ключа на вкладке «Модели» по каждому поставщику.
  // Метка в тексте поставщика не доходит ни до ответа сервера, ни до лога.
  const RAW_TEXT = 'ТЕКСТ-ПОСТАВЩИКА-3-8';
  it.each([
    ['anthropic', 402, { type: 'error', error: { type: 'billing_error', message: RAW_TEXT } }, 'no-funds'],
    ['anthropic', 429, { type: 'error', error: { type: 'rate_limit_error', message: RAW_TEXT, details: { error_code: 'enforced_spend_limit_reached' } } }, 'no-funds'],
    ['anthropic', 429, { type: 'error', error: { type: 'rate_limit_error', message: RAW_TEXT } }, 'rate-limited'],
    ['anthropic', 404, { type: 'error', error: { type: 'not_found_error', message: RAW_TEXT } }, 'model-unavailable'],
    ['anthropic', 529, { type: 'error', error: { type: 'overloaded_error', message: RAW_TEXT } }, 'provider-unavailable'],
    ['openai', 429, { error: { type: 'insufficient_quota', code: 'credit_balance_exhausted', message: RAW_TEXT } }, 'no-funds'],
    ['openai', 429, { error: { type: 'insufficient_quota', code: 'project_spend_limit_exceeded', message: RAW_TEXT } }, 'no-funds'],
    ['openai', 429, { error: { type: 'requests', code: 'rate_limit_exceeded', message: RAW_TEXT } }, 'rate-limited'],
    ['openai', 401, { error: { type: 'invalid_request_error', code: 'invalid_api_key', message: RAW_TEXT } }, 'bad-key'],
    ['openai', 403, { error: { type: 'invalid_request_error', code: 'unsupported_country_region_territory', message: RAW_TEXT } }, 'other'],
    ['google', 402, { error: { code: 402, status: 'RESOURCE_EXHAUSTED', message: RAW_TEXT } }, 'no-funds'],
    ['google', 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: RAW_TEXT } }, 'rate-limited'],
    ['google', 400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: RAW_TEXT, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } }, 'bad-key'],
    ['google', 503, { error: { code: 503, status: 'UNAVAILABLE', message: RAW_TEXT } }, 'provider-unavailable'],
  ] as const)('проверка ключа %s: %i → 502 %s', async (provider, status, body, reason) => {
    const id = await addOk('employee:olga', { provider, name: provider });
    providerReply = json(status, body);
    logged.length = 0;
    const r = await call('employee:olga', 'POST', `${API}/${id}/check`, {});
    const text = await r.text();
    expect([r.status, JSON.parse(text)]).toEqual([502, { error: reason }]);
    expect(text).not.toContain(RAW_TEXT);
    expect(logged.join('\n')).not.toContain(RAW_TEXT);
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

  it('обращения к несуществующему или чужому подключению — 404 и предел не тратят (замечание ревьюера 3.2)', async () => {
    const id = await addOk('employee:dina');
    const foreign = await addOk('employee:boris');
    for (let i = 0; i < 25; i += 1) {
      const r = await call('employee:dina', 'POST', `${API}/${i % 2 === 0 ? '00000000-0000-4000-8000-999999999999' : foreign}/check`, {});
      expect(r.status).toBe(404);
    }
    expect((await call('employee:dina', 'POST', `${API}/${id}/check`, {})).status).toBe(200);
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

describe('лимит трат на подключение (3.9, договор #214 7919982824, п. 4)', () => {
  const limit = (who: string, id: string, body?: unknown, method = 'PUT'): Promise<Response> => call(who, method, `${API}/${id}/limit`, body);
  type Listed = { store: string; connections: { id: string; limit: Record<string, unknown> | null }[] };

  it('поставить, поменять, снять: 200 {store, connections}; в списке поле limit с периодом и границами по UTC', async () => {
    const id = await addOk('employee:anna');
    const listed = (await (await call('employee:anna', 'GET', API)).json()) as Listed;
    expect(listed.connections[0]?.limit).toBeNull();

    const r = await limit('employee:anna', id, { amount: 5_000_000 });
    expect(r.status).toBe(200);
    const body = (await r.json()) as Listed;
    expect(body.store).toBe('open');
    const now = new Date();
    const { start, end } = periodOf(now, 'month', 'UTC');
    expect(body.connections[0]?.limit).toEqual({
      amount: 5_000_000,
      period: 'month',
      currency: 'USD',
      spent: 0,
      periodStart: start.toISOString(),
      resetsAt: end.toISOString(),
      reached: false,
    });

    spends.push({ connectionId: id, amount: 5_000_000, at: now });
    const day = (await (await limit('employee:anna', id, { amount: 7, period: 'day' })).json()) as Listed;
    expect(day.connections[0]?.limit).toMatchObject({ amount: 7, period: 'day', spent: 5_000_000, reached: true, periodStart: periodOf(now, 'day').start.toISOString() });

    const off = await limit('employee:anna', id, undefined, 'DELETE');
    expect(off.status).toBe(200);
    expect(((await off.json()) as Listed).connections[0]?.limit).toBeNull();
    // Повтор снятия — без ошибки.
    expect((await limit('employee:anna', id, undefined, 'DELETE')).status).toBe(200);
  });

  it('неверная сумма или период — 400 с полем; чужое и несуществующее — 404; метод — 405', async () => {
    const id = await addOk('employee:anna');
    for (const amount of [0, -1, 1.5, '5', null, 1e12 + 1]) {
      const r = await limit('employee:anna', id, { amount });
      expect([r.status, await r.json()]).toEqual([400, { error: 'bad-request', field: 'amount' }]);
    }
    const p = await limit('employee:anna', id, { amount: 1, period: 'week' });
    expect([p.status, await p.json()]).toEqual([400, { error: 'bad-request', field: 'period' }]);
    const foreign = await limit('employee:boris', id, { amount: 1 });
    expect([foreign.status, await foreign.json()]).toEqual([404, { error: 'not-found' }]);
    const none = await limit('employee:anna', '00000000-0000-4000-8000-999999999999', { amount: 1 });
    expect(none.status).toBe(404);
    const get = await call('employee:anna', 'GET', `${API}/${id}/limit`);
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('PUT, DELETE');
  });

  it('модель по умолчанию без цены: лимит не поставить (409 no-price, поле defaultModel); с лимитом не выбрать такую модель', async () => {
    const id = await addOk('employee:anna');
    expect((await call('employee:anna', 'PUT', `${API}/${id}/default-model`, { model: 'claude-test-a' })).status).toBe(200);
    const r = await limit('employee:anna', id, { amount: 100 });
    expect([r.status, await r.json()]).toEqual([409, { error: 'no-price', field: 'defaultModel' }]);

    priceTable.set('anthropic/claude-test-a', { ...PRICE, model: 'claude-test-a' });
    expect((await limit('employee:anna', id, { amount: 100 })).status).toBe(200);
    const other = await call('employee:anna', 'PUT', `${API}/${id}/default-model`, { model: 'claude-test-b' });
    expect([other.status, await other.json()]).toEqual([409, { error: 'no-price' }]);
  });
});

const PRICE: LlmPrice = {
  provider: 'anthropic',
  model: 'm',
  input: 1_000_000,
  output: 5_000_000,
  cachedInput: null,
  cacheWrite: null,
  tierThreshold: null,
  tierInput: null,
  tierOutput: null,
  tierCachedInput: null,
  tierCacheWrite: null,
  updatedAt: new Date('2026-12-21T07:00:00Z'),
};

describe('таблица цен /api/llm-prices (3.9, договор #214 7919982824, пп. 2, 9)', () => {
  const PRICES = '/api/llm-prices';

  it('читает любой, кто вошёл: валюта, единица и строки; без входа — 401', async () => {
    priceTable.set('anthropic/m', PRICE);
    const r = await call('employee:anna', 'GET', PRICES);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      currency: 'USD',
      unit: 'micro-usd-per-million',
      prices: [{ ...PRICE, updatedAt: PRICE.updatedAt.toISOString() }],
    });
    expect((await call(null, 'GET', PRICES)).status).toBe(401);
  });

  it('правит и убирает только Мастер: не Мастеру — 403 forbidden; неверное поле — 400 с полем', async () => {
    const put = await call('master', 'PUT', PRICES, { provider: 'anthropic', model: 'm', input: 1, output: 2 });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { price: { input: number } }).price).toMatchObject({ provider: 'anthropic', model: 'm', input: 1, output: 2 });
    const bad = await call('master', 'PUT', PRICES, { provider: 'anthropic', model: 'm', input: -1, output: 2 });
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'bad-request', field: 'input' }]);
    const no = await call('employee:anna', 'PUT', PRICES, { provider: 'anthropic', model: 'm', input: 1, output: 2 });
    expect([no.status, await no.json()]).toEqual([403, { error: 'forbidden' }]);
    const del = await call('employee:anna', 'DELETE', PRICES, { provider: 'anthropic', model: 'm' });
    expect([del.status, await del.json()]).toEqual([403, { error: 'forbidden' }]);
    expect((await call('master', 'DELETE', PRICES, { provider: 'anthropic', model: 'm' })).status).toBe(200);
    expect((await call('master', 'DELETE', PRICES, { provider: 'anthropic', model: 'm' })).status).toBe(200);
    expect(priceTable.size).toBe(0);
  });

  it('не Мастеру — 403 до чтения тела: битый JSON и слишком большое тело тоже 403 (замечание ревьюера PR 219)', async () => {
    const raw = (method: string, body: string): Promise<Response> =>
      fetch(base + PRICES, { method, body, headers: { ...cookie('employee:anna'), origin: base, 'Content-Type': 'application/json' } });
    for (const method of ['PUT', 'DELETE']) {
      for (const body of ['{не json', 'x'.repeat(2 * 1024 * 1024)]) {
        const r = await raw(method, body);
        expect([method, r.status, await r.json()]).toEqual([method, 403, { error: 'forbidden' }]);
      }
    }
    // Мастеру битое тело — 400.
    const bad = await fetch(base + PRICES, { method: 'PUT', body: '{не json', headers: { ...cookie('master'), origin: base, 'Content-Type': 'application/json' } });
    expect(bad.status).toBe(400);
  });

  it('без таблицы — 503; чужой метод — 405; к поставщику не ходит', async () => {
    expect((await call('employee:anna', 'GET', PRICES, undefined, baseNoDb)).status).toBe(503);
    const r = await call('master', 'POST', PRICES, {});
    expect(r.status).toBe(405);
    expect(providerSeen).toHaveLength(0);
  });
});

describe('выдача своего подключения другому (карточка 3.10, договор #220 7926529460)', () => {
  const shareOk = async (owner: string, email: string) => {
    const id = await addOk(owner);
    const r = await call(owner, 'POST', `${API}/${id}/shares`, { email });
    expect(r.status).toBe(201);
    return id;
  };

  it('выдать по почте: 201, второй раз — 200 та же выдача; нет такого — 404 unknown-person; себе и не почта — 400 email', async () => {
    const id = await addOk('employee:anna');
    const r = await call('employee:anna', 'POST', `${API}/${id}/shares`, { email: ' Boris@Example.test ' });
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({
      share: { person: { id: 'boris', email: 'boris@example.test' }, role: 'main', limit: null, createdAt: '2026-12-21T08:00:00.000Z' },
    });
    const again = await call('employee:anna', 'POST', `${API}/${id}/shares`, { email: 'boris@example.test' });
    expect([again.status, ((await again.json()) as { share: { person: { id: string } } }).share.person.id]).toEqual([200, 'boris']);
    const unknown = await call('employee:anna', 'POST', `${API}/${id}/shares`, { email: 'nobody@example.test' });
    expect([unknown.status, await unknown.json()]).toEqual([404, { error: 'unknown-person' }]);
    for (const email of ['anna@example.test', 42, '', 'без-собаки']) {
      const bad = await call('employee:anna', 'POST', `${API}/${id}/shares`, { email });
      expect([bad.status, await bad.json()], String(email)).toEqual([400, { error: 'bad-request', field: 'email' }]);
    }
    expect((await call('employee:anna', 'PUT', `${API}/${id}/shares`, {})).status).toBe(405);
  });

  it('получатель видит выданное с пометкой «от кого», без кусков ключа и адреса; ключа нет ни в одном ответе', async () => {
    const id = await shareOk('employee:anna', 'boris@example.test');
    const list = await call('employee:boris', 'GET', API);
    const text = await list.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(KEY.slice(-4));
    expect(JSON.parse(text)).toMatchObject({
      connections: [{ id, keyLast4: null, baseUrl: null, role: 'main', limit: null, shared: { from: { id: 'anna', email: 'anna@example.test' } } }],
    });
    // Список моделей — можно (выбор модели в чате, 3.7); ключ уходит поставщику только в заголовке.
    const models = await call('employee:boris', 'GET', `${API}/${id}/models`);
    expect(models.status).toBe(200);
    expect(await models.text()).not.toContain(KEY);
    // У владельца своё — с последними знаками и без пометки.
    expect(await (await call('employee:anna', 'GET', API)).json()).toMatchObject({ connections: [{ id, keyLast4: 'x8Qw', shared: null }] });
  });

  it('получатель не меняет чужое: удалить, модель, лимит, проверка, выдачи — 403 до чтения тела; посторонний — 404', async () => {
    const id = await shareOk('employee:anna', 'boris@example.test');
    const routes: [string, string][] = [
      ['DELETE', `${API}/${id}`],
      ['PUT', `${API}/${id}/default-model`],
      ['PUT', `${API}/${id}/limit`],
      ['DELETE', `${API}/${id}/limit`],
      ['POST', `${API}/${id}/check`],
      ['GET', `${API}/${id}/shares`],
      ['POST', `${API}/${id}/shares`],
      ['DELETE', `${API}/${id}/shares/boris`],
      ['PUT', `${API}/${id}/shares/boris/limit`],
      ['DELETE', `${API}/${id}/shares/boris/limit`],
    ];
    for (const [method, path] of routes) {
      // Сломанное тело: право проверяется раньше, ответ — 403, не 400.
      const r = await fetch(base + path, {
        method,
        headers: { ...cookie('employee:boris'), origin: base, 'Content-Type': 'application/json' },
        ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{не json' }),
      });
      expect([r.status, await r.json()], `${method} ${path}`).toEqual([403, { error: 'forbidden' }]);
    }
    for (const [method, path] of routes) {
      const r = await call('employee:dina', method, path, method === 'GET' || method === 'DELETE' ? undefined : { email: 'x@example.test', amount: 1, model: 'm' });
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    expect((await call('employee:anna', 'GET', API)).status).toBe(200);
    expect(rows).toHaveLength(1);
  });

  it('забрать право: 204, второй раз — 404; получатель больше не видит подключение', async () => {
    const id = await shareOk('employee:anna', 'boris@example.test');
    expect((await call('employee:anna', 'DELETE', `${API}/${id}/shares/boris`)).status).toBe(204);
    expect((await call('employee:anna', 'DELETE', `${API}/${id}/shares/boris`)).status).toBe(404);
    expect(await (await call('employee:boris', 'GET', API)).json()).toMatchObject({ connections: [] });
    expect((await call('employee:boris', 'GET', `${API}/${id}/models`)).status).toBe(404);
  });

  it('лимит человеку: поставить, поменять период, снять; неверная сумма и неделя — 400; нет выдачи — 404; модель без цены — 409', async () => {
    const id = await shareOk('employee:anna', 'boris@example.test');
    const put = await call('employee:anna', 'PUT', `${API}/${id}/shares/boris/limit`, { amount: 5_000_000, period: 'day' });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ share: { person: { id: 'boris' }, limit: { amount: 5_000_000, period: 'day', currency: 'USD', spent: 0, reached: false } } });
    // Получатель видит свой лимит в своём списке.
    expect(await (await call('employee:boris', 'GET', API)).json()).toMatchObject({ connections: [{ id, limit: { amount: 5_000_000, period: 'day' } }] });
    for (const [body, field] of [
      [{ amount: 0 }, 'amount'],
      [{ amount: 1.5 }, 'amount'],
      [{ amount: '5' }, 'amount'],
      [{ amount: 5, period: 'week' }, 'period'],
    ] as const) {
      const r = await call('employee:anna', 'PUT', `${API}/${id}/shares/boris/limit`, body);
      expect([r.status, await r.json()], JSON.stringify(body)).toEqual([400, { error: 'bad-request', field }]);
    }
    expect((await call('employee:anna', 'PUT', `${API}/${id}/shares/dina/limit`, { amount: 5 })).status).toBe(404);
    const off = await call('employee:anna', 'DELETE', `${API}/${id}/shares/boris/limit`);
    expect([off.status, ((await off.json()) as { share: { limit: unknown } }).share.limit]).toEqual([200, null]);
    rows = rows.map((r) => (r.id === id ? { ...r, defaultModel: 'claude-no-price' } : r));
    const noPrice = await call('employee:anna', 'PUT', `${API}/${id}/shares/boris/limit`, { amount: 5 });
    expect([noPrice.status, await noPrice.json()]).toEqual([409, { error: 'no-price', field: 'defaultModel' }]);
  });

  it('расход по каждому за текущий период: владелец и каждый получатель отдельно (Т02.15)', async () => {
    const id = await shareOk('employee:anna', 'boris@example.test');
    expect((await call('employee:anna', 'POST', `${API}/${id}/shares`, { email: 'dina@example.test' })).status).toBe(201);
    const now = new Date();
    spends = [
      { connectionId: id, amount: 7, at: now },
      { connectionId: id, amount: 3, at: now, spenderId: 'anna' },
      { connectionId: id, amount: 11, at: now, spenderId: 'boris' },
      { connectionId: id, amount: 100, at: new Date(now.getTime() - 400 * 86_400_000), spenderId: 'boris' },
    ];
    const r = await call('employee:anna', 'GET', `${API}/${id}/shares`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { period: { period: string; start: string; end: string }; own: { spent: number }; shares: { person: { id: string }; spent: number }[] };
    expect(body.period.period).toBe('month');
    expect(typeof body.period.start).toBe('string');
    expect(body.own).toEqual({ spent: 10 });
    expect(body.shares.map((s) => [s.person.id, s.spent])).toEqual([
      ['boris', 11],
      ['dina', 0],
    ]);
  });

  it('предел выдач по почте: 30 в час на владельца, дальше 429 с Retry-After; другого владельца не трогает', async () => {
    // Свой владелец: предел в памяти сервера общий на весь файл.
    const id = await addOk('employee:rate1');
    for (let i = 0; i < 30; i++) expect((await call('employee:rate1', 'POST', `${API}/${id}/shares`, { email: 'nobody@example.test' })).status).toBe(404);
    const over = await call('employee:rate1', 'POST', `${API}/${id}/shares`, { email: 'boris@example.test' });
    expect([over.status, await over.json()]).toEqual([429, { error: 'too-many' }]);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    const other = await addOk('employee:rate2');
    expect((await call('employee:rate2', 'POST', `${API}/${other}/shares`, { email: 'boris@example.test' })).status).toBe(201);
  });
});
