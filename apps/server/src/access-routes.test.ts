// Адреса ролей и категорий (карточка 5.1, договор #249): вход, методы, тело запроса, перевод отказов шва в HTTP.
// Права и правила проверяются на настоящей базе в packages/db (roles.integration.test.ts).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Auth, People, Roles, Things } from '@system/db';
import { beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { createRoutes } from './routes.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const ID = '00000000-0000-4000-8000-0000000000aa';
const OTHER = '00000000-0000-4000-8000-0000000000bb';
const USER = { cookie: 'who=user' };
const ACTOR = { id: USER_ID, email: 'user@example.com' };

const auth = new Proxy({} as Auth, {
  get: () => async (headers: Headers) => (headers.get('cookie') === 'who=user' ? { ...ACTOR, isMaster: false } : null),
});

/** Шов, который запоминает вызовы и отвечает тем, что ему дали. */
function recorder<T extends object>() {
  const calls: unknown[][] = [];
  const state: { answer: unknown } = { answer: { ok: true, value: { id: ID } } };
  const seam = new Proxy({} as T, {
    get: (_t, op) => async (...args: unknown[]) => {
      calls.push([op, ...args]);
      return state.answer;
    },
  });
  return { seam, calls, state };
}

type Case = [method: string, path: string, body: unknown, status: number, call: unknown[]];

const ROLES = '/api/system/roles';
const CATS = '/api/categories';
const roleCases: Case[] = [
  ['POST', ROLES, { name: 'HR', builtin: 'master' }, 201, ['createRole', ACTOR, { name: 'HR' }]],
  ['PATCH', `${ROLES}/${ID}`, { name: 'HR', rights: { grantAccess: true } }, 200, ['changeRole', ACTOR, ID, { name: 'HR', rights: { grantAccess: true } }]],
  ['DELETE', `${ROLES}/${ID}`, undefined, 204, ['deleteRole', ACTOR, ID]],
  [
    'PUT',
    `${ROLES}/${ID}/access`,
    { categoryIds: [OTHER], upload: ['file'], uploadCategoryIds: [], name: 'x' },
    200,
    ['setRoleAccess', ACTOR, ID, { categoryIds: [OTHER], upload: ['file'], uploadCategoryIds: [] }],
  ],
  ['PUT', `/api/people/${OTHER}/role`, { roleId: ID }, 204, ['assignRole', ACTOR, OTHER, ID]],
];
const categoryCases: Case[] = [
  ['POST', CATS, { name: 'Кадры', parentId: ID, visibility: 'hidden', authorId: OTHER }, 201, ['createCategory', ACTOR, { name: 'Кадры', parentId: ID, visibility: 'hidden' }]],
  ['PATCH', `${CATS}/${ID}`, { parentId: null }, 200, ['changeCategory', ACTOR, ID, { name: undefined, parentId: null, visibility: undefined }]],
  ['DELETE', `${CATS}/${ID}?things=3`, undefined, 204, ['deleteCategory', ACTOR, ID, 3]],
  ['DELETE', `${CATS}/${ID}?things=3x`, undefined, 204, ['deleteCategory', ACTOR, ID, undefined]],
  ['PUT', `${CATS}/${ID}/people/${OTHER}`, { assign: true, createSub: false }, 204, ['grantCategory', ACTOR, ID, OTHER, { assign: true, createSub: false }]],
  ['DELETE', `${CATS}/${ID}/people/${OTHER}`, undefined, 204, ['revokeCategory', ACTOR, ID, OTHER]],
];

describe('адреса ролей и категорий', () => {
  let server: Server;
  let base: string;
  let roles: ReturnType<typeof recorder<Roles>>;
  let things: ReturnType<typeof recorder<Things>>;

  async function listen(withSeams: boolean): Promise<void> {
    const seams = withSeams ? { things: things.seam, roles: roles.seam } : {};
    server = createServer(createHandler(SHA, async () => true, createRoutes({ auth, people: {} as People, webRoot: '/nonexistent', ...seams })));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));

  beforeEach(async () => {
    roles = recorder<Roles>();
    things = recorder<Things>();
    await listen(true);
    return close;
  });

  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = USER) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', origin: base, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('каждый адрес зовёт свою операцию шва только с известными полями', async () => {
    for (const [cases, seam] of [[roleCases, roles], [categoryCases, things]] as const) {
      for (const [method, path, body, status, expected] of cases) {
        const res = await call(method, path, body);
        expect(res.status, `${method} ${path}`).toBe(status);
        expect(await res.text(), `${method} ${path}`).toBe(status === 204 ? '' : JSON.stringify({ id: ID }));
        expect(seam.calls.at(-1), `${method} ${path}`).toEqual(expected);
      }
    }
  });

  it('списки: { items }', async () => {
    roles.state.answer = { ok: true, value: [{ id: ID }] };
    expect(await (await call('GET', ROLES)).json()).toEqual({ items: [{ id: ID }] });
    things.state.answer = [{ id: ID }];
    expect(await (await call('GET', CATS)).json()).toEqual({ items: [{ id: ID }] });
    things.state.answer = { ok: true, value: [{ id: OTHER }] };
    expect(await (await call('GET', `${CATS}/${ID}/people`)).json()).toEqual({ items: [{ id: OTHER }] });
  });

  it('без входа — 401 на всех адресах, шов не вызывается (Т11.03)', async () => {
    const all = [...roleCases, ...categoryCases].map(([m, p, b]) => [m, p, b] as const);
    for (const [method, path, body] of [...all, ['GET', ROLES, undefined], ['GET', CATS, undefined], ['GET', `${CATS}/${ID}/people`, undefined], ['GET', `${ROLES}/x/y/z`, undefined]] as const) {
      expect((await call(method, path, body, {})).status, `${method} ${path}`).toBe(401);
    }
    expect([...roles.calls, ...things.calls]).toEqual([]);
  });

  it('другой метод — 405 с Allow; неизвестный адрес под своими — 404', async () => {
    for (const [method, path, allow] of [
      ['PUT', ROLES, 'GET, POST'],
      ['GET', `${ROLES}/${ID}`, 'PATCH, DELETE'],
      ['GET', `${ROLES}/${ID}/access`, 'PUT'],
      ['GET', `/api/people/${ID}/role`, 'PUT'],
      ['PATCH', CATS, 'GET, POST'],
      ['GET', `${CATS}/${ID}`, 'PATCH, DELETE'],
      ['POST', `${CATS}/${ID}/people`, 'GET'],
      ['GET', `${CATS}/${ID}/people/${OTHER}`, 'PUT, DELETE'],
    ] as const) {
      const res = await call(method, path);
      expect([res.status, res.headers.get('allow')], `${method} ${path}`).toEqual([405, allow]);
    }
    expect((await call('GET', `${ROLES}/${ID}/other`)).status).toBe(404);
    expect((await call('GET', `${CATS}/${ID}/other`)).status).toBe(404);
  });

  it('отказы шва: свой код HTTP, число — только когда шов его дал', async () => {
    for (const [error, status, count] of [
      ['bad-name', 400], ['bad-rights', 400], ['bad-upload', 400], ['bad-category', 400], ['bad-role', 400],
      ['forbidden', 403], ['own-role', 403], ['builtin-role', 403], ['not-found', 404], ['role-in-use', 409, 2],
    ] as const) {
      roles.state.answer = { ok: false, error, ...(count === undefined ? {} : { count }) };
      const res = await call('PATCH', `${ROLES}/${ID}`, {});
      expect([res.status, await res.json()]).toEqual([status, { error, ...(count === undefined ? {} : { count }) }]);
    }
    for (const [error, status, count] of [
      ['bad-parent', 400], ['bad-visibility', 400], ['bad-person', 400], ['forbidden', 403], ['own-role', 403],
      ['not-found', 404], ['cycle', 409], ['has-children', 409], ['has-things', 409, 7],
    ] as const) {
      things.state.answer = { ok: false, error, ...(count === undefined ? {} : { count }) };
      const res = await call('DELETE', `${CATS}/${ID}`);
      expect([res.status, await res.json()]).toEqual([status, { error, ...(count === undefined ? {} : { count }) }]);
    }
  });

  it('роль с правом задавать доступ видит плитку «Система», но остальной раздел ей закрыт; без права плитки нет (Т11.16–Т11.18)', async () => {
    await close();
    let grantAccess = true;
    let backupKeep = false;
    server = createServer(
      createHandler(SHA, async () => true, createRoutes({ auth, people: {} as People, webRoot: '/nonexistent', things: things.seam, roles: roles.seam }), {
        whoAmI: async () => ({ id: USER_ID, role: 'employee' }),
        rightsOf: async () => ({ roleId: OTHER, createCategories: false, assignCategories: false, grantAccess, createSkills: true, backupKeep, upload: [] }),
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const tiles = async (): Promise<string[]> => ((await (await call('GET', '/api/tiles')).json()) as { tiles: { id: string }[] }).tiles.map((t) => t.id);
    expect(await tiles()).toEqual(['cabinet', 'knowledge', 'system']);
    expect(await (await call('GET', '/api/me')).json()).toEqual({
      user: { id: USER_ID, role: 'employee' },
      canOpenSystem: false,
      language: 'en',
      roleId: OTHER,
      rights: { createCategories: false, assignCategories: false, grantAccess: true, createSkills: true, backupKeep: false, upload: [] },
    });
    for (const path of ['/api/appearance', '/api/system/jobs', '/api/system/backups', '/api/system/backups/target', '/api/system/personal-key', '/api/system/login-settings', '/api/people']) {
      expect((await call('GET', path)).status, path).toBe(403);
    }
    expect((await call('GET', ROLES)).status).toBe(200);
    // Сохранить порядок с «Системой» роль с правом может; право сняли — плитка пропала.
    expect((await call('PUT', '/api/tiles', { order: ['system', 'cabinet', 'knowledge'] })).status).toBe(200);
    expect(await tiles()).toEqual(['system', 'cabinet', 'knowledge']);
    grantAccess = false;
    expect(await tiles()).toEqual(['cabinet', 'knowledge']);
    // Права от роли до плитки доходят и у срока хранения копий (Т01.21); остальной раздел по-прежнему закрыт.
    backupKeep = true;
    expect(await tiles()).toEqual(['system', 'cabinet', 'knowledge']);
    expect((await call('GET', '/api/system/backups')).status).toBe(403);
  });

  it('без шва — 503', async () => {
    await close();
    await listen(false);
    expect((await call('GET', ROLES)).status).toBe(503);
    expect((await call('GET', CATS)).status).toBe(503);
  });
});
