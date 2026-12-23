// Адреса типов и подтипов (карточка 5.10; Т16.36, Т16.48; решение #272 7949241062). Шов подменён: право Мастера, занятые
// названия и предел проверяются в packages/db.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JournalActor, SubtypeResult, ThingTypes } from '@system/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { createTypeRoutes } from './types.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ONE = '/api/system/types/document/subtypes';
const report = { code: 'report', names: { en: 'Report', uk: 'Звіт' }, builtin: true };

describe('адреса типов', () => {
  let server: Server;
  let url = '';
  let answer: SubtypeResult;
  let asked: unknown[][] = [];
  const start = async (types?: ThingTypes): Promise<void> => {
    server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, types: createTypeRoutes({ whoAmI: stubWhoAmI, types }) }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const stop = (): Promise<void> => new Promise((r) => (server.closeAllConnections(), server.close(() => r())));
  beforeEach(async () => {
    asked = [];
    answer = { ok: true, value: { code: 'c1', names: { en: 'Act', uk: 'Акт' }, builtin: false } };
    await start({
      subtypes: async () => [report],
      add: async (actor: JournalActor, names) => (asked.push(['add', actor.id, names]), answer),
      rename: async (actor: JournalActor, code, names) => (asked.push(['rename', actor.id, code, names]), answer),
    });
  });
  afterEach(stop);
  const call = (method: string, path: string, body?: unknown, who: string | null = 'employee:alice'): Promise<Response> =>
    fetch(url + path, { method, headers: { cookie: `system-stub-user=${who ?? 'nobody!'}`, origin: url, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it('список — любому вошедшему: типы файлов первыми, подтипы только у документа, код не повторяется', async () => {
    const r = await call('GET', '/api/types');
    const { items } = (await r.json()) as { items: { code: string; subtypes: unknown[] }[] };
    expect(items.slice(0, 3)).toEqual([{ code: 'document', subtypes: [report] }, { code: 'image', subtypes: [] }, { code: 'file', subtypes: [] }]);
    const codes = items.map((i) => i.code);
    expect(codes).toContain('chat');
    expect(new Set(codes).size).toBe(codes.length);
    expect(items.slice(1).every((i) => i.subtypes.length === 0)).toBe(true);
    expect((await call('GET', '/api/types', undefined, null)).status).toBe(401);
  });

  it('добавить и переименовать: 201 и 200, названия доходят до шва; удаления нет', async () => {
    const a = await call('POST', ONE, { names: { en: 'Act', uk: 'Акт' } }, 'master');
    expect([a.status, await a.json()]).toEqual([201, { code: 'c1', names: { en: 'Act', uk: 'Акт' }, builtin: false }]);
    expect((await call('PATCH', `${ONE}/c1`, { names: { uk: 'Акт' } }, 'master')).status).toBe(200);
    expect(asked).toEqual([['add', expect.any(String), { en: 'Act', uk: 'Акт' }], ['rename', expect.any(String), 'c1', { uk: 'Акт' }]]);
    for (const [m, p] of [['DELETE', `${ONE}/c1`], ['GET', ONE], ['POST', '/api/types']] as const) expect((await call(m, p, m === 'POST' ? {} : undefined, 'master')).status).toBe(405);
    expect((await call('PATCH', `${ONE}/c1/x`, { names: {} }, 'master')).status).toBe(404);
    for (const names of [undefined, null, [], 'Act']) expect(await (await call('POST', ONE, { names }, 'master')).json()).toEqual({ error: 'bad-request', field: 'names' });
  });

  it.each([
    [{ ok: false, error: 'forbidden' }, 403, { error: 'forbidden' }],
    [{ ok: false, error: 'not-found' }, 404, { error: 'not-found' }],
    [{ ok: false, error: 'name-taken' }, 409, { error: 'name-taken' }],
    [{ ok: false, error: 'too-many' }, 409, { error: 'too-many' }],
    [{ ok: false, error: 'bad-name', field: 'uk' }, 400, { error: 'bad-name', field: 'uk' }],
  ] as const)('отказ %o — %i', async (refusal, status, body) => {
    answer = refusal;
    const r = await call('PATCH', `${ONE}/c1`, { names: { en: 'X' } });
    expect([r.status, await r.json()]).toEqual([status, body]);
  });

  it('без шва — 503', async () => {
    await stop();
    await start();
    expect((await call('GET', '/api/types')).status).toBe(503);
  });
});
