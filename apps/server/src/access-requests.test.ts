// Адреса запросов доступа (карточка 5.5, договор #253): вход, методы, разбор запроса, перевод отказов шва в HTTP.
// Права, пределы и гонки проверяются на настоящей базе в packages/db (access-requests.integration.test.ts).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AccessRequests, Auth, People, PersonalFiles, Things } from '@system/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { createRoutes } from './routes.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ID = '00000000-0000-4000-8000-0000000000aa';
const ACTOR = { id: '00000000-0000-4000-8000-000000000002', email: 'user@example.com' };
const auth = new Proxy({} as Auth, {
  get: () => async (headers: Headers) => (headers.get('cookie') === 'who=user' ? { ...ACTOR, isMaster: false } : null),
});
const AT = new Date('2026-12-22T10:00:00.000Z');
const REQUEST = {
  id: ID,
  thing: { id: ID, kind: 'file', title: 'Отчёт' },
  requester: ACTOR,
  state: 'granted',
  createdAt: AT,
  decidedAt: AT,
  decidedBy: ACTOR,
};
const JSON_REQUEST = { ...REQUEST, createdAt: AT.toISOString(), decidedAt: AT.toISOString() };
const LIST = '/api/access-requests';
const ASK = `/api/things/${ID}/access-requests`;
const GRANTS = `/api/things/${ID}/access`;

describe('адреса запросов доступа', () => {
  let server: Server;
  let base: string;
  let calls: unknown[][];
  let answer: unknown;
  let thing: unknown;
  let grant: unknown;

  async function listen(withSeam = true): Promise<void> {
    const requests = new Proxy({} as AccessRequests, {
      get: (_t, op) => async (...args: unknown[]) => {
        calls.push([op, ...args]);
        return answer;
      },
    });
    const personalFiles = { grant: async (...args: unknown[]) => (grant === null ? null : (calls.push(['grant', ...args]), grant)) } as unknown as PersonalFiles;
    const things = new Proxy({} as Things, { get: () => async () => thing });
    server = createServer(
      createHandler(SHA, async () => true, createRoutes({ auth, people: {} as People, webRoot: '/nonexistent', things, ...(withSeam ? { accessRequests: requests, personalFiles } : {}) })),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  beforeEach(async () => {
    calls = [];
    answer = { ok: true, value: REQUEST };
    thing = { ok: false, error: 'forbidden' };
    grant = null;
    await listen();
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  async function call(method: string, path: string, { cookie = 'who=user', type = 'application/json', body = {} as unknown } = {}) {
    const res = await fetch(base + path, { method, headers: { cookie, Origin: base, ...(method === 'GET' ? {} : { 'Content-Type': type }) }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text === '' ? null : (JSON.parse(text) as unknown) };
  }

  const all: [string, string][] = [
    ['POST', ASK],
    ['GET', GRANTS],
    ['GET', LIST],
    ['GET', `${LIST}/${ID}`],
    ['POST', `${LIST}/${ID}/grant`],
    ['POST', `${LIST}/${ID}/deny`],
  ];

  it.each(all)('%s %s: без входа — 401, без шва — 503, чужой метод — 405', async (method, path) => {
    expect((await call(method, path, { cookie: 'x=y' })).status).toBe(401);
    const wrong = await call('DELETE', path);
    expect([wrong.status, wrong.headers.get('allow')]).toEqual([405, path === GRANTS ? 'GET, POST' : method]);
    expect(calls).toEqual([]);
    await new Promise((resolve) => server.close(resolve));
    await listen(false);
    expect((await call(method, path)).status).toBe(503);
  });

  it('попросить: новый — 201, уже есть открытый — 200', async () => {
    for (const [created, status] of [[true, 201], [false, 200]] as const) {
      answer = { ok: true, value: { request: REQUEST, created } };
      expect(await call('POST', ASK)).toMatchObject({ status, body: { request: JSON_REQUEST } });
    }
    expect(calls).toEqual([['create', ACTOR, ID], ['create', ACTOR, ID]]);
  });

  it('изменяющие адреса принимают только JSON', async () => {
    for (const path of [ASK, `${LIST}/${ID}/grant`, `${LIST}/${ID}/deny`]) expect((await call('POST', path, { type: 'text/plain' })).status, path).toBe(415);
    expect(calls).toEqual([]);
  });

  it('один запрос и ответы', async () => {
    for (const [method, path] of all.slice(3)) expect(await call(method, path)).toMatchObject({ status: 200, body: { request: JSON_REQUEST } });
    expect(calls).toEqual([['get', ACTOR, ID], ['answer', ACTOR, ID, 'granted'], ['answer', ACTOR, ID, 'denied']]);
  });

  it('личный файл, у которого открыто только название: доступ — с подтверждением, отказ — сразу (5.26, Т16.69)', async () => {
    const path = `${LIST}/${ID}/grant`;
    const notice = { visibility: 'public', titleForAll: true, named: [ACTOR], confirm: 'строка' };
    grant = { ok: false, error: 'confirm-required', notice };
    expect(await call('POST', path)).toMatchObject({ status: 409, body: { error: 'confirm-required', ...notice } });
    grant = { ok: false, error: 'bad-person' };
    expect(await call('POST', path)).toMatchObject({ status: 400, body: { error: 'bad-person' } });
    grant = { ok: true, value: undefined };
    expect(await call('POST', path, { body: { confirm: 'строка' } })).toMatchObject({ status: 200, body: { request: JSON_REQUEST } });
    await call('POST', `${LIST}/${ID}/deny`);
    expect(calls).toEqual([['grant', ACTOR, ID, undefined], ['grant', ACTOR, ID, undefined], ['grant', ACTOR, ID, 'строка'], ['get', ACTOR, ID], ['answer', ACTOR, ID, 'denied']]);
  });

  it('список: условия доходят до шва, неверные — 400', async () => {
    answer = { ok: true, value: { requests: [REQUEST], nextCursor: 'дальше' } };
    expect(await call('GET', LIST)).toMatchObject({ status: 200, body: { requests: [JSON_REQUEST], nextCursor: 'дальше' } });
    await call('GET', `${LIST}?mine=1&state=open&limit=10&cursor=abc`);
    expect(calls).toEqual([['list', ACTOR, { mine: false }], ['list', ACTOR, { mine: true, state: 'open', limit: 10, cursor: 'abc' }]]);
    for (const field of ['mine=0', 'state=closed', 'limit=0', 'limit=101', 'cursor=']) {
      expect(await call('GET', `${LIST}?${field}`), field).toMatchObject({ status: 400, body: { error: 'bad-request', field: field.split('=')[0] } });
    }
  });

  it('кому выдано', async () => {
    answer = { ok: true, value: [{ person: ACTOR, grantedAt: AT, grantedBy: null, byRequest: true }] };
    expect(await call('GET', GRANTS)).toMatchObject({ status: 200, body: { items: [{ person: ACTOR, grantedAt: AT.toISOString(), grantedBy: null, byRequest: true }] } });
  });

  it('отказы шва', async () => {
    const retryAt = new Date(Date.now() + 90_000);
    const cases: [object, number, object][] = [
      [{ error: 'not-found' }, 404, { error: 'not-found' }],
      [{ error: 'forbidden' }, 403, { error: 'forbidden' }],
      [{ error: 'already-open' }, 409, { error: 'already-open' }],
      [{ error: 'bad-cursor' }, 400, { error: 'bad-request', field: 'cursor' }],
      [{ error: 'recently-denied', retryAt }, 409, { error: 'recently-denied', retryAt: retryAt.toISOString() }],
      [{ error: 'already-decided', request: REQUEST }, 409, { error: 'already-decided', request: JSON_REQUEST }],
      [{ error: 'too-many', retryAt }, 429, { error: 'too-many' }],
    ];
    for (const [refusal, status, body] of cases) {
      answer = { ok: false, ...refusal };
      for (const [method, path] of all) expect(await call(method, path), `${method} ${path}`).toMatchObject({ status, body });
    }
    expect(Number((await call('POST', ASK)).headers.get('retry-after'))).toBeGreaterThan(80);
  });

  it('закрытая вещь по адресу: 403 с названием и моим запросом; перестала быть видна — без названия; скрытая — прежний 404', async () => {
    const shown = { id: ID, kind: 'file', title: 'Отчёт', type: 'file', subtype: null };
    answer = { thing: shown, request: null };
    expect(await call('GET', `/api/things/${ID}`)).toMatchObject({ status: 403, body: { error: 'forbidden', thing: shown, request: null } });
    answer = { thing: shown, request: REQUEST };
    expect((await call('GET', `/api/things/${ID}`)).body).toEqual({ error: 'forbidden', thing: shown, request: JSON_REQUEST });
    answer = null;
    expect(await call('GET', `/api/things/${ID}`)).toMatchObject({ status: 403, body: { error: 'forbidden' } });
    calls = [];
    thing = { ok: false, error: 'not-found' };
    const hidden = await call('GET', `/api/things/${ID}`);
    expect([hidden.status, hidden.body]).toEqual([404, { error: 'not-found' }]);
    expect(calls).toEqual([]);
  });

  it('неизвестный адрес — 404', async () => {
    expect((await call('GET', `${LIST}/${ID}/чужое`)).status).toBe(404);
    expect(calls).toEqual([]);
  });
});
