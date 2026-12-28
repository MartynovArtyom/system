// Адреса скиллов (карточка 6.1; договор #292 7960010007): разбор запроса, коды ответов, что уходит в ядро и что наружу.
// Ядро подменено: его правила проверяет packages/db/src/skills.integration.test.ts на настоящей базе.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccessRequests, Auth, OwnSkillsResult, People, PersonSkills, Skill, SkillFailure, SkillItem, Skills, SkillSign, SkillVersion } from '@system/db';
import { AGENT_TOOLS } from './agent-tools.js';
import { createHandler } from './app.js';
import { createRoutes } from './routes.js';
import { readSigns } from './sign-input.js';

const SHA = 'a'.repeat(40);
const ID = '00000000-0000-4000-8000-000000000001';
const USER = { id: '00000000-0000-4000-8000-000000000002', email: 'user@example.com' };
const CAT = '00000000-0000-4000-8000-000000000003';

const ITEM: SkillItem = {
  id: ID,
  kind: 'skill',
  title: 'Отчёт',
  authorId: USER.id,
  type: 'skill',
  subtype: null,
  visibility: 'hidden',
  categoryIds: [CAT],
  createdAt: new Date(0),
  author: USER,
  mine: true,
  canEdit: true,
  updatedAt: new Date(1000),
  whenToUse: 'Когда просят отчёт',
  updated: true,
  seenRevision: 2,
};
const SIGNS: SkillSign[] = [{ kind: 'max-words', value: 5, everyAnswer: true }, { kind: 'table', everyAnswer: false }, { kind: 'min-words', value: 10, everyAnswer: false }];
const SKILL: Skill = { ...ITEM, text: 'Шаг первый', signs: SIGNS, revision: 3 };
const ITEM_JSON = { ...ITEM, createdAt: '1970-01-01T00:00:00.000Z', updatedAt: '1970-01-01T00:00:01.000Z' };
const SKILL_JSON = { ...ITEM_JSON, text: 'Шаг первый', signs: SIGNS, conflicts: [[0, 2]], revision: 3 };
/** Карточка (6.61): с отметкой и её ценой. */
const CARD_JSON = { ...SKILL_JSON, always: true, chars: 10, words: 2, willFit: false, checks: [] };

const VERSION: SkillVersion = {
  number: 3,
  title: 'Отчёт',
  author: USER,
  createdAt: new Date(1000),
  whenToUse: 'Когда просят отчёт',
  changed: ['text', 'whenToUse'],
  restoredFrom: 1,
  text: 'Шаг первый',
  signs: SIGNS,
  diff: [{ line: 1, removed: ['Шаг'], added: ['Шаг первый'] }],
};
const VERSION_JSON = { ...VERSION, createdAt: '1970-01-01T00:00:01.000Z' };

const auth = {
  currentUser: async (headers: Headers) => (headers.get('cookie') === 'who=user' ? { ...USER, isMaster: false } : null),
} as unknown as Auth;

describe('адреса скиллов', () => {
  let server: Server | undefined;
  let base = '';
  let calls: unknown[][] = [];
  let failure: SkillFailure | null = null;

  const answer = () => Promise.resolve(failure ?? ({ ok: true, value: SKILL } as const));
  const skills: Skills = {
    list: async (actor, query) => {
      calls.push(['list', actor, query]);
      return query?.cursor === 'bad' ? { ok: false, error: 'bad-cursor' } : { ok: true, value: { items: [{ ...ITEM, chars: 7 }], next: 'дальше' } };
    },
    get: (...args) => (calls.push(['get', ...args]), answer()),
    create: (...args) => (calls.push(['create', ...args]), answer()),
    update: (...args) => (calls.push(['update', ...args]), answer()),
    versions: async (...args) => (calls.push(['versions', ...args]), failure ?? { ok: true, value: { items: [VERSION], next: 3 } }),
    version: async (...args) => (calls.push(['version', ...args]), failure ?? { ok: true, value: VERSION }),
    restore: (...args) => (calls.push(['restore', ...args]), answer()),
    seen: async (...args) => (calls.push(['seen', ...args]), failure ?? { ok: true, value: undefined }),
  };
  const ALWAYS = { items: [{ key: 'k', id: ID, title: 'Отчёт', state: 'on', chars: 10, words: 2 }], chars: 10, words: 2 } as const;
  let marking: OwnSkillsResult;
  const personSkills = {
    always: async (actor) => (calls.push(['always', actor.id]), ALWAYS),
    mark: async (actor, id) => (calls.push(['mark', actor.id, id]), marking),
    unmark: async (actor, id) => (calls.push(['unmark', actor.id, id]), marking),
    marked: async () => new Set([ID]),
    willFit: async () => false,
  } as Partial<PersonSkills> as PersonSkills;
  const requests = {
    closed: async () => ({ thing: { id: ID, kind: 'skill', title: 'Отчёт', type: 'skill', subtype: null }, request: null }),
  } as unknown as AccessRequests;

  async function start(withStore = true): Promise<void> {
    const routes = createRoutes({ auth, people: {} as People, webRoot: '/nowhere', accessRequests: requests, ...(withStore ? { skills, personSkills } : {}) });
    const s = createServer(createHandler(SHA, async () => true, routes));
    server = s;
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }
  const stop = () =>
    new Promise<void>((resolve) => {
      if (server === undefined) return resolve();
      server.close(() => resolve());
      // После 413 тело не дочитано, и соединение висело бы до своего срока.
      server.closeAllConnections();
    });
  beforeEach(async () => {
    calls = [];
    failure = null;
    marking = { ok: true, value: ALWAYS, noRoom: false };
    await start();
  });
  afterEach(stop);

  async function call(method: string, path: string, body?: unknown, cookie = 'who=user') {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', origin: base, cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, allow: res.headers.get('allow'), json: text === '' ? null : (JSON.parse(text) as unknown) };
  }

  it('без входа 401, чужой метод 405, глубже адреса 404, без шва 503', async () => {
    for (const [method, path] of [['GET', ''], ['POST', ''], ['GET', `/${ID}`], ['PATCH', `/${ID}`], ['GET', `/${ID}/versions`]] as const) {
      expect((await call(method, `/api/skills${path}`, method === 'GET' ? undefined : {}, '')).status).toBe(401);
    }
    expect(await call('DELETE', '/api/skills')).toMatchObject({ status: 405, allow: 'GET, POST' });
    expect(await call('DELETE', `/api/skills/${ID}`)).toMatchObject({ status: 405, allow: 'GET, PATCH' });
    expect((await call('GET', `/api/skills/${ID}/other`)).status).toBe(404);
    expect(calls).toEqual([]);
    await stop();
    await start(false);
    expect((await call('GET', '/api/skills')).status).toBe(503);
  });

  it('«всегда» (6.61): свои отметки, поставить, убрать; предупреждение, предел и отказ; признак в списке', async () => {
    const body = { ...ALWAYS, charsMax: 100_000 };
    expect(await call('GET', '/api/skills/always')).toMatchObject({ status: 200, json: body });
    expect((await call('PUT', `/api/skills/${ID}/always`)).json).toEqual(body);
    marking = { ok: true, value: ALWAYS, noRoom: true };
    expect((await call('PUT', `/api/skills/${ID}/always`)).json).toEqual({ ...body, warning: 'no-room' });
    marking = { ok: false, error: 'too-many', limit: 10 };
    expect(await call('PUT', `/api/skills/${ID}/always`)).toMatchObject({ status: 409, json: { error: 'too-many', limit: 10 } });
    marking = { ok: false, error: 'not-found' };
    expect(await call('DELETE', '/api/skills/always/k')).toMatchObject({ status: 404, json: { error: 'not-found' } });
    expect(calls).toEqual([['always', USER.id], ...[1, 2, 3].map(() => ['mark', USER.id, ID]), ['unmark', USER.id, 'k']]);
    for (const [method, path, allow] of [['POST', 'always', 'GET'], ['GET', 'always/k', 'DELETE'], ['GET', `${ID}/always`, 'PUT']] as const) expect(await call(method, `/api/skills/${path}`)).toMatchObject({ status: 405, allow });
    expect((await call('GET', '/api/skills/always', undefined, '')).status).toBe(401);
    expect((await call('GET', '/api/skills')).json).toMatchObject({ items: [{ always: true }] });
  });

  it('список: условия уходят в ядро, текста в ответе нет; неверные условия — 400', async () => {
    expect(await call('GET', '/api/skills')).toMatchObject({ status: 200, json: { items: [{ ...ITEM_JSON, chars: 7 }], next: 'дальше' } });
    await call('GET', '/api/skills?mine=true&q=%D0%BE%D1%82&limit=200&cursor=abc');
    expect(calls.map((c) => c[2])).toEqual([{ mine: false, query: '' }, { mine: true, query: 'от', limit: 200, cursor: 'abc' }]);
    for (const [query, field] of [['mine=1', 'mine'], ['limit=0', 'limit'], ['limit=201', 'limit'], ['q=%00', 'q'], [`q=${'x'.repeat(301)}`, 'q'], ['cursor=bad', 'cursor']]) {
      expect(await call('GET', `/api/skills?${query}`)).toMatchObject({ status: 400, json: { error: 'bad-request', field } });
    }
  });

  it('создание: 201 и скилл целиком; лишнее поле — 400; длинный текст проходит', async () => {
    const body = { title: 'Отчёт', text: 'я'.repeat(100_000), whenToUse: 'Просят отчёт', categoryIds: [CAT], visibility: 'hidden' };
    expect(await call('POST', '/api/skills', body)).toMatchObject({ status: 201, json: CARD_JSON });
    expect(calls).toEqual([['create', USER, body]]);
    expect(await call('POST', '/api/skills', { ...body, authorId: ID })).toMatchObject({ status: 400, json: { error: 'bad-request', field: 'authorId' } });
    expect(calls).toHaveLength(1);
    expect((await call('POST', '/api/skills', { text: 'я'.repeat(600_000) })).status).toBe(413);
  });

  it('правка: нужен номер правки и что менять; категории и видимость здесь не меняются', async () => {
    expect(await call('PATCH', `/api/skills/${ID}`, { revision: 3, text: 'Иначе' })).toMatchObject({ status: 200, json: CARD_JSON });
    // «Когда применять» (Т10.47) меняется и одно; null доходит до ядра: это «убрать», а не «не трогать».
    for (const whenToUse of ['Иначе', null]) expect((await call('PATCH', `/api/skills/${ID}`, { revision: 3, whenToUse })).status).toBe(200);
    expect(calls.splice(1)).toEqual([['update', USER, ID, { revision: 3, whenToUse: 'Иначе' }], ['update', USER, ID, { revision: 3, whenToUse: null }]]);
    expect(calls).toEqual([['update', USER, ID, { revision: 3, text: 'Иначе' }]]);
    for (const [body, field] of [
      [{ text: 'x' }, 'revision'],
      [{ revision: '3', text: 'x' }, 'revision'],
      [{ revision: -1, text: 'x' }, 'revision'],
      [{ revision: 3 }, 'body'],
      [{ revision: 3, text: 'x', categoryIds: [] }, 'categoryIds'],
      [{ revision: 3, text: 'x', visibility: 'public' }, 'visibility'],
    ] as const) {
      expect(await call('PATCH', `/api/skills/${ID}`, body)).toMatchObject({ status: 400, json: { error: 'bad-request', field } });
    }
    expect(calls).toHaveLength(1);
  });

  it('признаки (6.87): уходят в ядро проверенными и с everyAnswer; негодные — 400 bad-signs с местом, до ядра не доходят', async () => {
    const at = `/api/skills/${ID}`;
    const signs = [{ kind: 'heading', value: '  Итоги ' }, { kind: 'table', everyAnswer: true }];
    const kept = [{ kind: 'heading', value: 'Итоги', everyAnswer: false }, { kind: 'table', everyAnswer: true }];
    expect((await call('POST', '/api/skills', { title: 'а', text: 'б', categoryIds: [CAT], signs })).status).toBe(201);
    expect((await call('PATCH', at, { revision: 3, signs })).status).toBe(200);
    expect((await call('PATCH', at, { revision: 3, signs: [] })).status).toBe(200);
    expect(calls.splice(0)).toEqual([
      ['create', USER, { title: 'а', text: 'б', categoryIds: [CAT], signs: kept }],
      ['update', USER, ID, { revision: 3, signs: kept }],
      ['update', USER, ID, { revision: 3, signs: [] }],
    ]);
    for (const [method, path, body] of [['POST', '/api/skills', { title: 'а', text: 'б', categoryIds: [CAT] }], ['PATCH', at, { revision: 3 }]] as const) {
      const bad = async (value: unknown) => {
        const r = await call(method, path, { ...body, signs: value });
        return [r.status, r.json];
      };
      expect(await bad([{ kind: 'table' }, { kind: 'file' }])).toEqual([400, { error: 'bad-signs', index: 1 }]);
      expect(await bad(null)).toEqual([400, { error: 'bad-signs' }]);
    }
    expect(calls).toEqual([]);
  });

  it('признаки (6.87): список инструментов — каждому вошедшему; каждый из него годится в признак', async () => {
    const r = await call('GET', '/api/skills/sign-tools');
    expect([r.status, r.json]).toEqual([200, { items: AGENT_TOOLS }]);
    expect(readSigns(AGENT_TOOLS.slice(0, 10).map((value) => ({ kind: 'tool', value })))).toMatchObject({ ok: true });
    expect((await call('GET', '/api/skills/sign-tools', undefined, '')).status).toBe(401);
    expect(await call('PATCH', '/api/skills/sign-tools', {})).toMatchObject({ status: 405, allow: 'GET' });
    expect(calls).toEqual([]);
  });

  it('отказы ядра: коды и что рядом', async () => {
    const body = { revision: 3, title: 'Отчёт' };
    const cases: [SkillFailure, number, unknown][] = [
      [{ ok: false, error: 'bad-text' }, 400, { error: 'bad-text' }],
      [{ ok: false, error: 'bad-when-to-use' }, 400, { error: 'bad-when-to-use' }],
      [{ ok: false, error: 'bad-category' }, 400, { error: 'bad-category' }],
      [{ ok: false, error: 'not-found' }, 404, { error: 'not-found' }],
      [{ ok: false, error: 'forbidden' }, 403, { error: 'forbidden' }],
      [{ ok: false, error: 'name-taken', suggestion: 'Отчёт 2' }, 409, { error: 'name-taken', suggestion: 'Отчёт 2' }],
      [{ ok: false, error: 'changed', skill: SKILL }, 409, { error: 'changed', skill: CARD_JSON }],
    ];
    for (const [f, status, json] of cases) {
      failure = f;
      const r = await call('PATCH', `/api/skills/${ID}`, body);
      expect([r.status, r.json]).toEqual([status, json]);
    }
    // Закрытый скилл, видный названием: что закрыто и просил ли уже человек (Т11.24).
    failure = { ok: false, error: 'forbidden' };
    expect(await call('GET', `/api/skills/${ID}`)).toMatchObject({ status: 403, json: { error: 'forbidden', thing: { id: ID, title: 'Отчёт' }, request: null } });
  });

  it('версии (6.3): список без текста, одна с текстом и сравнением, откат, «видел»', async () => {
    const at = `/api/skills/${ID}`;
    const list = await call('GET', `${at}/versions?limit=1&cursor=4`);
    const { number, title, whenToUse, author, createdAt, changed, restoredFrom } = VERSION_JSON;
    expect([list.status, list.json]).toEqual([200, { items: [{ number, title, whenToUse, author, createdAt, changed, restoredFrom }], next: '3' }]);
    const one = await call('GET', `${at}/versions/3`);
    expect([one.status, one.json]).toEqual([200, VERSION_JSON]);
    expect(await call('POST', `${at}/versions/1/restore`, { revision: 3 })).toMatchObject({ status: 200, json: CARD_JSON });
    expect((await call('PUT', `${at}/seen`, { revision: 3 })).status).toBe(204);
    expect(calls).toEqual([
      ['versions', USER, ID, { limit: 1, before: 4 }],
      ['version', USER, ID, 3],
      ['restore', USER, ID, 1, 3],
      ['seen', USER, ID, 3],
    ]);
  });

  it('версии (6.3): неверные запросы, методы и отказы', async () => {
    const at = `/api/skills/${ID}`;
    for (const [method, path, body, field] of [
      ['GET', 'versions?limit=0', undefined, 'limit'],
      ['GET', 'versions?cursor=abc', undefined, 'cursor'],
      ['POST', 'versions/1/restore', {}, 'revision'],
      ['POST', 'versions/1/restore', { revision: 3, title: 'x' }, 'title'],
      ['PUT', 'seen', { revision: 2 ** 31 }, 'revision'],
    ] as const) {
      expect(await call(method, `${at}/${path}`, body)).toMatchObject({ status: 400, json: { error: 'bad-request', field } });
    }
    for (const path of ['versions/0', 'versions/x', 'versions/1/other', 'versions/9999999999']) expect((await call('GET', `${at}/${path}`)).status).toBe(404);
    expect(await call('DELETE', `${at}/versions/1`)).toMatchObject({ status: 405, allow: 'GET' });
    expect(await call('GET', `${at}/versions/1/restore`)).toMatchObject({ status: 405, allow: 'POST' });
    expect(await call('GET', `${at}/seen`)).toMatchObject({ status: 405, allow: 'PUT' });
    expect(calls).toEqual([]);
    failure = { ok: false, error: 'same' };
    expect(await call('POST', `${at}/versions/3/restore`, { revision: 3 })).toMatchObject({ status: 409, json: { error: 'same' } });
    failure = { ok: false, error: 'changed', skill: SKILL };
    expect(await call('POST', `${at}/versions/1/restore`, { revision: 1 })).toMatchObject({ status: 409, json: { error: 'changed', skill: CARD_JSON } });
    failure = { ok: false, error: 'forbidden' };
    expect(await call('GET', `${at}/versions`)).toMatchObject({ status: 403, json: { thing: { id: ID }, request: null } });
    failure = { ok: false, error: 'not-found' };
    expect((await call('GET', `${at}/versions/7`)).status).toBe(404);
  });
});
