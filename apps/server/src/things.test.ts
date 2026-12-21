// Адреса вещей и категорий (карточка 2.1): вход, методы, разбор тела, перевод ответа шва в HTTP.
// Само правило «кто открывает» проверяется на настоящей базе в packages/db (things.integration.test.ts).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Auth, Category, People, Thing, ThingListItem, ThingResult, Things } from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { createRoutes } from './routes.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const MASTER_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const THING_ID = '00000000-0000-4000-8000-0000000000aa';
const TITLE_ONLY_ID = '00000000-0000-4000-8000-0000000000bb';
const CAT_ID = '00000000-0000-4000-8000-0000000000cc';
const MASTER = { cookie: 'who=master' };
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
    async unshare(actor, id, personId) {
      log('unshare', actor, id, personId);
      const r = lookup(actor.id, id);
      return r.ok ? { ok: true, value: undefined } : r;
    },
    canOpen: async () => false,
    listCategories: async (): Promise<Category[]> => [{ id: CAT_ID, name: 'Продажи', parentId: null }],
    async createCategory(actor, input) {
      log('createCategory', actor, input);
      if (actor.id !== MASTER_ID) return { ok: false, error: 'forbidden' };
      return { ok: true, value: { id: CAT_ID, name: String(input.name), parentId: null } };
    },
  };
  return { things, calls };
}

describe('адреса вещей и категорий', () => {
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
      ['DELETE', `/api/things/${THING_ID}/access/${USER_ID}`],
      ['GET', '/api/categories'],
      ['POST', '/api/categories', { name: 'x' }],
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
      ['PATCH', '/api/categories', 'GET, POST'],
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

  it('категории: список любому вошедшему; создать — Мастер 201, остальные 403', async () => {
    const list = await call('GET', '/api/categories', undefined, USER);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ items: [{ id: CAT_ID, name: 'Продажи', parentId: null }] });
    const denied = await call('POST', '/api/categories', { name: 'Кадры' }, USER);
    expect(denied.status).toBe(403);
    const created = await call('POST', '/api/categories', { name: 'Кадры' }, MASTER);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ id: CAT_ID, name: 'Кадры', parentId: null });
  });
});
