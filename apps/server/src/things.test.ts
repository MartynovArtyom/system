// Адреса вещей (карточка 2.1): вход, методы, разбор тела, перевод ответа шва в HTTP.
// Само правило «кто открывает» проверяется на настоящей базе в packages/db (things.integration.test.ts).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccessRequests, Auth, CategoryProposal, CategoryProposalResult, FileOpeningNotice, OpeningNotice, People, PersonalChatFailure, PersonalChats, PersonalFileFailure, PersonalFiles, Seen, Thing, ThingListItem, ThingProperties, ThingPropertiesStore, ThingResult, Things } from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { createRoutes } from './routes.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const MASTER_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const THING_ID = '00000000-0000-4000-8000-0000000000aa';
const TITLE_ONLY_ID = '00000000-0000-4000-8000-0000000000bb';
const CAT_ID = '00000000-0000-4000-8000-0000000000cc';
const USER = { cookie: 'who=user' };

const unusedPeople = new Proxy({} as People, {
  get: () => () => Promise.reject(new Error('люди в этом тесте не используются')),
});

const auth = new Proxy({} as Auth, {
  get: (_t, name) => {
    if (name === 'currentUser') {
      return async (headers: Headers) => {
        const who = headers.get('cookie');
        if (who === 'who=master') return { id: MASTER_ID, email: 'master@example.com', isMaster: true };
        if (who === 'who=user') return { id: USER_ID, email: 'user@example.com', isMaster: false };
        return null;
      };
    }
    return () => Promise.reject(new Error(`вход в этом тесте не используется: ${String(name)}`));
  },
});

const THING: Thing = {
  id: THING_ID,
  kind: 'record',
  title: 'Отчёт',
  authorId: USER_ID,
  type: 'record',
  subtype: null,
  visibility: 'hidden',
  categoryIds: [CAT_ID],
  createdAt: new Date(0),
};

const unused = () => Promise.reject(new Error('категории в этом тесте не используются'));

function fakeThings() {
  const calls: { op: string; actor: string; args: unknown[] }[] = [];
  const log = (op: string, actor: { id: string }, ...args: unknown[]) => calls.push({ op, actor: actor.id, args });
  /** Чужой не видит вовсе THING_ID; TITLE_ONLY_ID видит только названием; автор — USER, Мастер открывает THING_ID. */
  const lookup = (actorId: string, id: string): ThingResult<Thing> => {
    if (id === TITLE_ONLY_ID) return { ok: false, error: 'forbidden' };
    if (id === THING_ID && (actorId === USER_ID || actorId === MASTER_ID)) return { ok: true, value: THING };
    return { ok: false, error: 'not-found' };
  };
  const things: Things = {
    async create(actor, input, marks) {
      log('create', actor, input, marks);
      if (input.kind === 'secret') return { ok: false, error: 'bad-kind' };
      return { ok: true, value: { ...THING, authorId: actor.id, title: String(input.title) } };
    },
    async get(actor, id) {
      log('get', actor, id);
      return lookup(actor.id, id);
    },
    async list(actor, query) {
      log('list', actor, query);
      const items: ThingListItem[] = [
        { access: true, ...THING },
        { access: false, id: TITLE_ONLY_ID, kind: 'file', title: 'Открытая', type: 'file', subtype: null },
      ];
      return items;
    },
    async update(actor, id, patch) {
      log('update', actor, id, patch);
      const r = lookup(actor.id, id);
      if (!r.ok) return r;
      if (actor.id !== USER_ID && actor.id !== MASTER_ID) return { ok: false, error: 'forbidden' };
      return { ok: true, value: { ...THING, ...(typeof patch.title === 'string' ? { title: patch.title } : {}) } };
    },
    async share(actor, id, personId) {
      log('share', actor, id, personId);
      const r = lookup(actor.id, id);
      return r.ok ? { ok: true, value: undefined } : r;
    },
    async grantee(actor, id, email) {
      log('grantee', actor, id, email);
      const r = lookup(actor.id, id);
      if (!r.ok) return r;
      if (typeof email !== 'string') return { ok: false, error: 'bad-email' };
      if (email === 'me@example.invalid') return { ok: false, error: 'self' };
      if (!email.startsWith('master')) return { ok: false, error: 'unknown-person' };
      return { ok: true, value: { person: { id: MASTER_ID, email: 'master@example.invalid' }, granted: email === 'master-again@example.invalid' } };
    },
    async unshare(actor, id, personId) {
      log('unshare', actor, id, personId);
      const r = lookup(actor.id, id);
      return r.ok ? { ok: true, value: { offerPersonal: false } } : r;
    },
    canOpen: async () => false,
    uploadRule: async () => ({ allowed: false, categoryIds: [] }),
    // Категории — свои адреса и свой тест (access-routes.test.ts).
    listCategories: unused,
    createCategory: unused,
    changeCategory: unused,
    deleteCategory: unused,
    categoryPeople: unused,
    grantCategory: unused,
    revokeCategory: unused,
  };
  return { things, calls };
}

describe('адреса вещей', () => {
  let server: Server;
  let base: string;
  let webRoot: string;
  let fake: ReturnType<typeof fakeThings>;

  beforeAll(async () => {
    webRoot = await mkdtemp(join(tmpdir(), 'web-'));
    await writeFile(join(webRoot, 'index.html'), '<!DOCTYPE html><div id="root"></div>');
  });
  afterAll(async () => {
    await rm(webRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    fake = fakeThings();
    server = createServer(createHandler(SHA, async () => true, createRoutes({ auth, people: unusedPeople, things: fake.things, webRoot })));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', origin: base, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('без входа — 401 на всех адресах, шов не вызывается (Т11.03)', async () => {
    const paths: [string, string, unknown?][] = [
      ['GET', '/api/things'],
      ['POST', '/api/things', { kind: 'record', title: 'x' }],
      ['GET', `/api/things/${THING_ID}`],
      ['PATCH', `/api/things/${THING_ID}`, { title: 'x' }],
      ['PUT', `/api/things/${THING_ID}/access/${USER_ID}`],
      ['POST', `/api/things/${THING_ID}/access`, { email: 'x@example.invalid' }],
      ['DELETE', `/api/things/${THING_ID}/access/${USER_ID}`],
      ['GET', `/api/things/${THING_ID}/other`],
    ];
    for (const [method, path, body] of paths) {
      const res = await call(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    expect(fake.calls).toEqual([]);
  });

  it('другой метод — 405 с Allow', async () => {
    const cases: [string, string, string][] = [
      ['DELETE', '/api/things', 'GET, POST'],
      ['PUT', `/api/things/${THING_ID}`, 'GET, PATCH'],
      ['DELETE', `/api/things/${THING_ID}`, 'GET, PATCH'],
      ['GET', `/api/things/${THING_ID}/access/${USER_ID}`, 'PUT, DELETE'],
      ['PUT', `/api/things/${THING_ID}/access`, 'GET, POST'],
    ];
    for (const [method, path, allow] of cases) {
      const res = await call(method, path, undefined, USER);
      expect(res.status, `${method} ${path}`).toBe(405);
      expect(res.headers.get('allow')).toBe(allow);
    }
  });

  it('создать: 201 с записью; «личное по происхождению» и лишние поля из тела в ядро не идут; ошибка шва — 400', async () => {
    const res = await call('POST', '/api/things', { kind: 'record', title: 'Отчёт', personalOrigin: true, authorId: MASTER_ID, visibility: 'public' }, USER);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      id: THING_ID,
      kind: 'record',
      title: 'Отчёт',
      authorId: USER_ID,
      type: 'record',
      subtype: null,
      visibility: 'hidden',
      categoryIds: [CAT_ID],
      createdAt: new Date(0).toISOString(),
    });
    expect(fake.calls[0]).toEqual({ op: 'create', actor: USER_ID, args: [{ kind: 'record', title: 'Отчёт', visibility: 'public' }, undefined] });
    const bad = await call('POST', '/api/things', { kind: 'secret', title: 'x' }, USER);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'bad-kind' });
  });

  it('одна вещь: открывает — 200; не видит и нет такой — 404 с одинаковым телом; видит названием — 403', async () => {
    const ok = await call('GET', `/api/things/${THING_ID}`, undefined, USER);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { id: string }).id).toBe(THING_ID);
    const missing = await call('GET', '/api/things/00000000-0000-4000-8000-0000000000ff', undefined, USER);
    expect(missing.status).toBe(404);
    const strangerBody = await missing.text();
    const notUuid = await call('GET', '/api/things/abc', undefined, USER);
    expect(notUuid.status).toBe(404);
    expect(await notUuid.text()).toBe(strangerBody);
    const titleOnly = await call('GET', `/api/things/${TITLE_ONLY_ID}`, undefined, USER);
    expect(titleOnly.status).toBe(403);
    // Адреса глубже /api/things/:id — тоже как несуществующая.
    const deeper = await call('GET', `/api/things/${THING_ID}/history`, undefined, USER);
    expect(deeper.status).toBe(404);
    expect(await deeper.text()).toBe(strangerBody);
  });

  it('список и поиск: q уходит в шов; открытая — целиком с access: true, public без доступа — только название', async () => {
    const res = await call('GET', '/api/things?q=%D0%9E%D1%82', undefined, USER);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [
        { id: THING_ID, kind: 'record', title: 'Отчёт', authorId: USER_ID, type: 'record', subtype: null, visibility: 'hidden', categoryIds: [CAT_ID], createdAt: new Date(0).toISOString(), access: true },
        { id: TITLE_ONLY_ID, kind: 'file', title: 'Открытая', type: 'file', subtype: null, access: false },
      ],
    });
    expect(fake.calls[0]).toEqual({ op: 'list', actor: USER_ID, args: ['От'] });
  });

  it('изменить: 200; не видит — 404; видит названием — 403; только title, visibility, categoryIds уходят в ядро', async () => {
    const ok = await call('PATCH', `/api/things/${THING_ID}`, { title: 'Новое', personalOrigin: false, authorId: MASTER_ID }, USER);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { title: string }).title).toBe('Новое');
    expect(fake.calls[0]?.args).toEqual([THING_ID, { title: 'Новое' }]);
    expect((await call('PATCH', '/api/things/00000000-0000-4000-8000-0000000000ff', { title: 'x' }, USER)).status).toBe(404);
    expect((await call('PATCH', `/api/things/${TITLE_ONLY_ID}`, { title: 'x' }, USER)).status).toBe(403);
  });

  it('отказы 5.1: роль не грузит этот вид, категория расширяет круг видящих — 403 со своим кодом', async () => {
    fake.things.create = async () => ({ ok: false, error: 'upload-forbidden' });
    fake.things.update = async () => ({ ok: false, error: 'widens-access' });
    const create = await call('POST', '/api/things', { kind: 'file', title: 'x' }, USER);
    expect([create.status, await create.json()]).toEqual([403, { error: 'upload-forbidden' }]);
    const update = await call('PATCH', `/api/things/${THING_ID}`, { categoryIds: [CAT_ID] }, USER);
    expect([update.status, await update.json()]).toEqual([403, { error: 'widens-access' }]);
  });

  it('поделиться и забрать: 204; права как у изменения', async () => {
    const put = await call('PUT', `/api/things/${THING_ID}/access/${MASTER_ID}`, undefined, USER);
    expect(put.status).toBe(204);
    expect(await put.text()).toBe('');
    expect((await call('DELETE', `/api/things/${THING_ID}/access/${MASTER_ID}`, undefined, USER)).status).toBe(204);
    expect(fake.calls.map((c) => [c.op, c.args])).toEqual([
      ['share', [THING_ID, MASTER_ID]],
      ['unshare', [THING_ID, MASTER_ID]],
    ]);
    expect((await call('PUT', `/api/things/${TITLE_ONLY_ID}/access/${MASTER_ID}`, undefined, USER)).status).toBe(403);
    expect((await call('PUT', `/api/things/00000000-0000-4000-8000-0000000000ff/access/${MASTER_ID}`, undefined, USER)).status).toBe(404);
  });
});

describe('адреса свойств и предложений (карточка 5.14)', () => {
  const PROPOSAL_ID = '00000000-0000-4000-8000-0000000000dd';
  const seen: Seen = { author: { id: USER_ID, email: 'user@example.com' }, master: true, roles: [], people: 0, title: false, everyone: false };
  const PROPOSAL: CategoryProposal = {
    id: PROPOSAL_ID, source: 'person', by: { id: USER_ID, email: 'user@example.com' }, state: 'open', thing: { id: THING_ID, kind: 'record', title: 'Отчёт' },
    categories: [{ id: CAT_ID, path: 'Продажі' }], visibility: 'hidden', seenNow: seen, seenAfter: seen, createdAt: new Date(0), expiresAt: new Date(1000),
    decidedAt: null, decidedBy: null, canAnswer: true,
  };
  const PROPOSAL_JSON = { ...PROPOSAL, createdAt: new Date(0).toISOString(), expiresAt: new Date(1000).toISOString() };
  const PROPERTIES: ThingProperties = {
    thing: THING, categories: [], visibility: { value: 'hidden', from: 'own', category: null }, seen,
    can: { addCategories: 'no', removeCategories: false, visibility: true, title: true, share: true, propose: true, askType: false },
    proposals: [PROPOSAL],
  };
  let server: Server;
  let base: string;
  let calls: unknown[];
  let answer: CategoryProposalResult<CategoryProposal>;
  let created: boolean;

  beforeEach(async () => {
    calls = [];
    answer = { ok: true, value: PROPOSAL };
    created = true;
    const store: ThingPropertiesStore = {
      get: async (actor, id) => {
        calls.push(['get', actor.id, id]);
        return id === THING_ID ? { ok: true, value: PROPERTIES } : { ok: false, error: id === TITLE_ONLY_ID ? 'forbidden' : 'not-found' };
      },
      update: async (_actor, _id, patch) => ({ ok: true, value: { thing: { ...THING, title: String(patch.title) }, circle: { change: 'same', before: seen, after: seen } } }),
      propose: async (actor, id, categoryIds) => {
        calls.push(['propose', actor.id, id, categoryIds]);
        return answer.ok ? { ok: true, value: { proposal: answer.value, created } } : answer;
      },
      proposal: async (actor, id, proposalId) => {
        calls.push(['proposal', actor.id, id, proposalId]);
        return answer;
      },
      answer: async (actor, id, proposalId, yes) => {
        calls.push(['answer', actor.id, id, proposalId, yes]);
        return answer;
      },
      assignBySystem: () => Promise.reject(new Error('адреса нет')),
    };
    const requests = {
      closed: async () => ({ thing: { id: TITLE_ONLY_ID, kind: 'file', title: 'Открытая', type: 'file', subtype: null }, request: null }),
    } as unknown as AccessRequests;
    server = createServer(createHandler(SHA, async () => true, createRoutes({ auth, people: unusedPeople, things: fakeThings().things, thingProperties: store, accessRequests: requests, webRoot: '/nowhere' })));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (method: string, path: string, body?: unknown, who = 'user'): Promise<{ status: number; body: unknown; headers: Headers }> => {
    const res = await fetch(`${base}/api/things/${path}`, {
      method,
      headers: { 'content-type': 'application/json', origin: base, cookie: `who=${who}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };

  it('свойства: 200; видна названием — 403 с названием и запросом, как у самой вещи; не видна — 404; правка отвечает кругом', async () => {
    expect(await call('GET', `${THING_ID}/properties`)).toMatchObject({
      status: 200,
      body: { ...PROPERTIES, thing: { ...THING, createdAt: new Date(0).toISOString() }, proposals: [PROPOSAL_JSON] },
    });
    expect(await call('GET', `${TITLE_ONLY_ID}/properties`)).toMatchObject({ status: 403, body: { error: 'forbidden', thing: { title: 'Открытая' }, request: null } });
    expect(await call('GET', `${CAT_ID}/properties`)).toMatchObject({ status: 404, body: { error: 'not-found' } });
    expect(await call('PATCH', THING_ID, { title: 'Новое' })).toMatchObject({ status: 200, body: { id: THING_ID, title: 'Новое', circle: { change: 'same', before: seen, after: seen } } });
  });

  it('предложить: 201, повтор — 200; посмотреть и ответить; чужие поля в ядро не идут; неверный ответ — 400', async () => {
    expect(await call('POST', `${THING_ID}/proposals`, { categoryIds: [CAT_ID], source: 'system' })).toMatchObject({ status: 201, body: { proposal: PROPOSAL_JSON } });
    created = false;
    expect((await call('POST', `${THING_ID}/proposals`, { categoryIds: [CAT_ID] })).status).toBe(200);
    expect(await call('GET', `${THING_ID}/proposals/${PROPOSAL_ID}`)).toMatchObject({ status: 200, body: { proposal: PROPOSAL_JSON } });
    expect((await call('POST', `${THING_ID}/proposals/${PROPOSAL_ID}`, { answer: 'no' })).status).toBe(200);
    expect(calls).toEqual([
      ['propose', USER_ID, THING_ID, [CAT_ID]],
      ['propose', USER_ID, THING_ID, [CAT_ID]],
      ['proposal', USER_ID, THING_ID, PROPOSAL_ID],
      ['answer', USER_ID, THING_ID, PROPOSAL_ID, 'no'],
    ]);
    expect(await call('POST', `${THING_ID}/proposals/${PROPOSAL_ID}`, { answer: true })).toMatchObject({ status: 400, body: { error: 'bad-request', field: 'answer' } });
  });

  it('отказы предложения — своими кодами; 401 и 405', async () => {
    const at = new Date(Date.now() + 90_000);
    const cases: [CategoryProposalResult<CategoryProposal>, number, object][] = [
      [{ ok: false, error: 'not-found' }, 404, { error: 'not-found' }],
      [{ ok: false, error: 'forbidden' }, 403, { error: 'forbidden' }],
      [{ ok: false, error: 'bad-category' }, 400, { error: 'bad-category' }],
      [{ ok: false, error: 'not-needed' }, 409, { error: 'not-needed' }],
      [{ ok: false, error: 'too-many' }, 409, { error: 'too-many' }],
      [{ ok: false, error: 'recently-denied', retryAt: at }, 409, { error: 'recently-denied', retryAt: at.toISOString() }],
      [{ ok: false, error: 'too-often', retryAt: at }, 429, { error: 'too-many' }],
      [{ ok: false, error: 'answered', proposal: PROPOSAL }, 409, { error: 'answered', proposal: PROPOSAL_JSON }],
      [{ ok: false, error: 'changed', proposal: PROPOSAL }, 409, { error: 'changed', proposal: PROPOSAL_JSON }],
      [{ ok: false, error: 'expired', proposal: PROPOSAL }, 410, { error: 'expired', proposal: PROPOSAL_JSON }],
    ];
    for (const [result, status, body] of cases) {
      answer = result;
      const r = await call('POST', `${THING_ID}/proposals/${PROPOSAL_ID}`, { answer: 'yes' });
      expect([r.status, r.body]).toEqual([status, body]);
      if (status === 429) expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(80);
    }
    calls = [];
    for (const [method, path] of [['GET', 'properties'], ['POST', 'proposals'], ['GET', `proposals/${PROPOSAL_ID}`]] as const) {
      expect((await call(method, `${THING_ID}/${path}`, method === 'POST' ? {} : undefined, 'nobody')).status).toBe(401);
    }
    for (const [path, allow] of [['properties', 'GET'], ['proposals', 'POST'], [`proposals/${PROPOSAL_ID}`, 'GET, POST']] as const) {
      const r = await call('DELETE', `${THING_ID}/${path}`);
      expect([r.status, r.headers.get('allow')]).toEqual([405, allow]);
    }
    expect(calls).toEqual([]);
  });
});

describe('адреса личного чата (карточка 5.15)', () => {
  const CHAT_ID = '00000000-0000-4000-8000-0000000000c1';
  const after: Seen = { author: { id: USER_ID, email: 'user@example.com' }, master: true, roles: [], people: 0, title: true, everyone: true };
  const notice: OpeningNotice = { visibility: 'public', history: 'all', seenAfter: after, named: [], messages: 12, files: 1, personalFiles: 2, hide: 'read', answers: { total: 6, hidden: { read: 2, any: 4 }, unknown: 1 }, mentioned: { files: 1, chats: 2 }, confirm: 'строка' };
  let fake: ReturnType<typeof fakeThings>;
  let calls: unknown[];
  let said: PersonalChatFailure | null;
  let server: Server;
  let base: string;

  beforeEach(async () => {
    calls = [];
    said = null;
    fake = fakeThings();
    fake.things.get = async () => ({ ok: true, value: { ...THING, id: CHAT_ID, kind: 'chat', visibility: 'public' } });
    const personalChats: PersonalChats = {
      handles: async (_actor, id, visibility) => id === CHAT_ID && visibility !== undefined,
      setVisibility: async (actor, id, visibility, confirm, history, hide) => {
        calls.push(['visibility', actor.id, id, visibility, confirm, history, ...(hide === undefined ? [] : [hide])]);
        return said ?? (confirm === 'строка' ? { ok: true, value: { change: 'wider', before: after, after } } : { ok: false, error: 'confirm-required', notice });
      },
      share: async (actor, id, personId, confirm, hide) => {
        if (id !== CHAT_ID) return null;
        calls.push(['share', actor.id, id, personId, confirm, ...(hide === undefined ? [] : [hide])]);
        return said ?? (confirm === 'строка' ? { ok: true, value: undefined } : { ok: false, error: 'confirm-required', notice });
      },
      setHide: async (actor, id, hide, confirm) => {
        if (id !== CHAT_ID) return null;
        calls.push(['hide', actor.id, id, hide, confirm]);
        return said ?? (hide === 'any' || confirm === 'строка' ? { ok: true, value: undefined } : { ok: false, error: 'confirm-required', notice });
      },
    };
    server = createServer(createHandler(SHA, async () => true, createRoutes({ auth, people: unusedPeople, things: fake.things, personalChats, webRoot: '/nowhere' })));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const res = await fetch(`${base}/api/things/${path}`, {
      method,
      headers: { origin: base, cookie: 'who=user', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  };

  it('видимость: без подтверждения — 409 с тем, что откроется; со строкой — 200 с кругом; другие поля тем же запросом — 400', async () => {
    expect(await call('PATCH', CHAT_ID, { visibility: 'public' })).toEqual({ status: 409, body: { error: 'confirm-required', ...notice } });
    expect(await call('PATCH', CHAT_ID, { visibility: 'public', history: 'new', confirm: 'строка' })).toMatchObject({ status: 200, body: { id: CHAT_ID, visibility: 'public', circle: { change: 'wider', after } } });
    expect(calls).toEqual([
      ['visibility', USER_ID, CHAT_ID, 'public', undefined, undefined],
      ['visibility', USER_ID, CHAT_ID, 'public', 'строка', 'new'],
    ]);
    expect(await call('PATCH', CHAT_ID, { visibility: 'public', title: 'x', confirm: 'строка' })).toEqual({ status: 400, body: { error: 'bad-request', field: 'visibility' } });
    expect(calls).toHaveLength(2);
    // Выбор — только из двух и только при «публичном»; «всё» годится и при «скрытом».
    for (const bad of [{ visibility: 'public', history: 'половина' }, { visibility: 'hidden', history: 'new' }, { history: 'all' }]) {
      expect(await call('PATCH', CHAT_ID, bad)).toEqual({ status: 400, body: { error: 'bad-request', field: 'history' } });
    }
    expect(calls).toHaveLength(2);
    // Правка без видимости идёт обычным путём.
    await call('PATCH', CHAT_ID, { title: 'x' });
    expect([calls.length, fake.calls.at(-1)?.op]).toEqual([2, 'update']);
  });

  it('какие ответы закрыть: вместе с открытием, при «поделиться» и отдельно; у чужого выбору вещи и рядом с другими полями — 400', async () => {
    const access = `${CHAT_ID}/access/${MASTER_ID}`;
    const refused = { status: 400, body: { error: 'bad-request', field: 'hide' } };
    const unconfirmed = { status: 409, body: { error: 'confirm-required', ...notice } };
    expect(await call('PATCH', CHAT_ID, { visibility: 'public', history: 'all', hide: 'any' })).toEqual(unconfirmed);
    expect(await call('PUT', access, { hide: 'any', confirm: 'строка' })).toEqual({ status: 204, body: null });
    expect(await call('PATCH', CHAT_ID, { hide: 'any' })).toMatchObject({ status: 200, body: { id: CHAT_ID } });
    expect(await call('PATCH', CHAT_ID, { hide: 'read' })).toEqual(unconfirmed);
    expect(await call('PATCH', CHAT_ID, { hide: 'read', confirm: 'строка' })).toMatchObject({ status: 200 });
    fake.things.grantee = async () => ({ ok: true, value: { person: { id: MASTER_ID, email: 'm@example.invalid' }, granted: true } });
    expect(await call('POST', `${CHAT_ID}/access`, { email: 'm@example.invalid', hide: 'read', confirm: 'строка' })).toMatchObject({ status: 200 });
    expect(calls).toEqual([
      ['visibility', USER_ID, CHAT_ID, 'public', undefined, 'all', 'any'],
      ['share', USER_ID, CHAT_ID, MASTER_ID, 'строка', 'any'],
      ['hide', USER_ID, CHAT_ID, 'any', undefined],
      ['hide', USER_ID, CHAT_ID, 'read', undefined],
      ['hide', USER_ID, CHAT_ID, 'read', 'строка'],
      ['share', USER_ID, CHAT_ID, MASTER_ID, 'строка', 'read'],
    ]);
    calls = [];
    expect(await call('PATCH', CHAT_ID, { hide: 'any', title: 'x' })).toEqual(refused);
    expect(calls).toEqual([]);
    // Вещь открывается, но личным чатом не была.
    expect(await call('PATCH', THING_ID, { hide: 'any' })).toEqual(refused);
    expect(await call('PATCH', THING_ID, { visibility: 'public', hide: 'any' })).toEqual(refused);
    expect(await call('PUT', `${THING_ID}/access/${MASTER_ID}`, { hide: 'any' })).toEqual(refused);
    expect(fake.calls.map((c) => c.op)).not.toContain('update');
    said = { ok: false, error: 'bad-hide' };
    for (const body of [{ visibility: 'public', hide: 'всё' }, { hide: 'всё' }]) expect(await call('PATCH', CHAT_ID, body)).toEqual(refused);
    expect(await call('PUT', access, { hide: 7 })).toEqual(refused);
  });

  it('поделиться: тело необязательно; подтверждение — 204; прочие вещи — обычным путём', async () => {
    expect(await call('PUT', `${CHAT_ID}/access/${MASTER_ID}`)).toEqual({ status: 409, body: { error: 'confirm-required', ...notice } });
    expect(await call('PUT', `${CHAT_ID}/access/${MASTER_ID}`, { confirm: 'строка' })).toEqual({ status: 204, body: null });
    expect(calls).toEqual([
      ['share', USER_ID, CHAT_ID, MASTER_ID, undefined],
      ['share', USER_ID, CHAT_ID, MASTER_ID, 'строка'],
    ]);
    expect((await call('PUT', `${THING_ID}/access/${MASTER_ID}`)).status).toBe(204);
    expect(fake.calls.map((c) => c.op)).toEqual(['share']);
  });

  it('поделиться по почте: 201 и человек, уже выдан — 200; личный чат — с подтверждением; отказы; больше 60 в час — 429', async () => {
    const post = (id: string, body: unknown) => call('POST', `${id}/access`, body);
    const person = { id: MASTER_ID, email: 'master@example.invalid' };
    expect(await post(THING_ID, { email: 'master@example.invalid' })).toEqual({ status: 201, body: { person } });
    expect(await post(THING_ID, { email: 'master-again@example.invalid' })).toEqual({ status: 200, body: { person } });
    expect(fake.calls.map((c) => c.op)).toEqual(['grantee', 'share', 'grantee', 'share']);
    fake.things.grantee = async () => ({ ok: true, value: { person, granted: false } });
    expect(await post(CHAT_ID, { email: person.email })).toEqual({ status: 409, body: { error: 'confirm-required', ...notice } });
    expect(await post(CHAT_ID, { email: person.email, confirm: 'строка' })).toEqual({ status: 201, body: { person } });
    expect(calls).toEqual([
      ['share', USER_ID, CHAT_ID, MASTER_ID, undefined],
      ['share', USER_ID, CHAT_ID, MASTER_ID, 'строка'],
    ]);
    for (const [error, status, body] of [
      ['bad-email', 400, { error: 'bad-request', field: 'email' }],
      ['self', 400, { error: 'self' }],
      ['unknown-person', 404, { error: 'unknown-person' }],
      ['not-found', 404, { error: 'not-found' }],
      ['forbidden', 403, { error: 'forbidden' }],
    ] as const) {
      fake.things.grantee = async () => ({ ok: false, error });
      expect(await post(CHAT_ID, { email: 'x@example.invalid' })).toEqual({ status, body });
    }
    expect(calls).toHaveLength(2);
    for (let i = 9; i < 60; i += 1) expect((await post(CHAT_ID, {})).status).toBe(403);
    expect(await post(CHAT_ID, {})).toEqual({ status: 429, body: { error: 'too-many' } });
    // По id предела нет: он ничего не говорит о почтах.
    expect((await call('PUT', `${THING_ID}/access/${MASTER_ID}`)).status).toBe(204);
  });

  it('забрали доступ у последнего — 200 с предложением вернуть «личное» (Т05.31)', async () => {
    fake.things.unshare = async () => ({ ok: true, value: { offerPersonal: true } });
    expect(await call('DELETE', `${CHAT_ID}/access/${MASTER_ID}`)).toEqual({ status: 200, body: { offer: 'personal' } });
  });

  it('отказы — своими кодами', async () => {
    for (const [error, status] of [['answer-running', 409], ['forbidden', 403], ['bad-person', 400], ['not-found', 404]] as const) {
      said = { ok: false, error };
      expect(await call('PATCH', CHAT_ID, { visibility: 'personal' })).toEqual({ status, body: { error } });
      expect(await call('PUT', `${CHAT_ID}/access/${MASTER_ID}`, {})).toEqual({ status, body: { error } });
    }
  });
});

describe('адреса личного файла (карточка 5.26)', () => {
  const FILE_ID = '00000000-0000-4000-8000-0000000000f1';
  const after: Seen = { author: { id: USER_ID, email: 'user@example.com' }, master: true, roles: [], people: 1, title: false, everyone: false };
  const notice: FileOpeningNotice = { visibility: 'hidden', titleForAll: false, seenAfter: after, named: [{ id: MASTER_ID, email: 'm@example.invalid' }], confirm: 'строка' };
  const unconfirmed = { status: 409, body: { error: 'confirm-required', ...notice } };
  let fake: ReturnType<typeof fakeThings>;
  let calls: unknown[];
  let said: PersonalFileFailure | null;
  let server: Server;
  let base: string;

  beforeEach(async () => {
    calls = [];
    said = null;
    fake = fakeThings();
    fake.things.get = async () => ({ ok: true, value: { ...THING, id: FILE_ID, kind: 'file', visibility: 'personal' } });
    const personalFiles: PersonalFiles = {
      handles: async (_actor, id, visibility) => id === FILE_ID && (visibility === 'personal' || visibility === 'public'),
      grant: async () => null,
      share: async (actor, id, personId, confirm) => {
        if (id !== FILE_ID) return null;
        calls.push(['share', actor.id, id, personId, confirm]);
        return said ?? (confirm === 'строка' ? { ok: true, value: undefined } : { ok: false, error: 'confirm-required', notice });
      },
      setVisibility: async (actor, id, visibility, confirm) => {
        calls.push(['visibility', actor.id, id, visibility, confirm]);
        const agreed = visibility === 'personal' || confirm === 'строка';
        return said ?? (agreed ? { ok: true, value: { change: 'narrower', before: after, after } } : { ok: false, error: 'confirm-required', notice: { ...notice, visibility: 'public', titleForAll: true } });
      },
    };
    server = createServer(createHandler(SHA, async () => true, createRoutes({ auth, people: unusedPeople, things: fake.things, personalFiles, webRoot: '/nowhere' })));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const res = await fetch(`${base}/api/things/${path}`, {
      method,
      headers: { origin: base, cookie: 'who=user', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  };

  it('поделиться: без подтверждения 409 с кругом, со строкой 204, по почте 201; обычная вещь — обычным путём', async () => {
    const access = `${FILE_ID}/access/${MASTER_ID}`;
    const person = { id: MASTER_ID, email: 'm@example.invalid' };
    expect(await call('PUT', access)).toEqual(unconfirmed);
    expect(await call('PUT', access, { confirm: 'строка' })).toEqual({ status: 204, body: null });
    fake.things.grantee = async () => ({ ok: true, value: { person, granted: false } });
    expect(await call('POST', `${FILE_ID}/access`, { email: person.email })).toEqual(unconfirmed);
    expect(await call('POST', `${FILE_ID}/access`, { email: person.email, confirm: 'строка' })).toEqual({ status: 201, body: { person } });
    expect(calls.map((c) => (c as unknown[])[4])).toEqual([undefined, 'строка', undefined, 'строка']);
    // «Какие ответы закрыть» — выбор чата, у файла его нет.
    expect(await call('PUT', access, { confirm: 'строка', hide: 'any' })).toEqual({ status: 400, body: { error: 'bad-request', field: 'hide' } });
    expect([calls.length, fake.calls.map((c) => c.op)]).toEqual([4, []]);
    expect((await call('PUT', `${THING_ID}/access/${MASTER_ID}`)).status).toBe(204);
    expect(fake.calls.map((c) => c.op)).toEqual(['share']);
  });

  it('вернуть «личное» — 200 с кругом; «публичное» — 409 с тем, что название увидят все, и 200 со строкой; прочее — обычной правкой', async () => {
    expect(await call('PATCH', FILE_ID, { visibility: 'personal' })).toMatchObject({ status: 200, body: { id: FILE_ID, visibility: 'personal', circle: { change: 'narrower' } } });
    expect(await call('PATCH', FILE_ID, { visibility: 'personal', title: 'x' })).toEqual({ status: 400, body: { error: 'bad-request', field: 'visibility' } });
    expect(await call('PATCH', FILE_ID, { visibility: 'public' })).toEqual({ status: 409, body: { error: 'confirm-required', ...notice, visibility: 'public', titleForAll: true } });
    expect((await call('PATCH', FILE_ID, { visibility: 'public', confirm: 'строка' })).status).toBe(200);
    expect(calls).toEqual([
      ['visibility', USER_ID, FILE_ID, 'personal', undefined],
      ['visibility', USER_ID, FILE_ID, 'public', undefined],
      ['visibility', USER_ID, FILE_ID, 'public', 'строка'],
    ]);
    await call('PATCH', FILE_ID, { visibility: 'hidden' });
    expect([calls.length, fake.calls.at(-1)?.op]).toEqual([3, 'update']);
  });

  it('отказы — своими кодами', async () => {
    for (const [error, status] of [['origin-unanswered', 409], ['forbidden', 403], ['bad-person', 400]] as const) {
      said = { ok: false, error };
      expect(await call('PUT', `${FILE_ID}/access/${MASTER_ID}`, {})).toEqual({ status, body: { error } });
      expect(await call('PATCH', FILE_ID, { visibility: 'personal' })).toEqual({ status, body: { error } });
    }
  });
});
