// Подключение репозитория (карточка 7.1): проверка прав без следов в репозитории, ключ не выходит наружу, адрес заглушки
// только из частной сети, чужому адреса нет. GitHub поддельный, живой не вызывается.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Repository, RepositoryInput, RepositoryView } from '@system/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import type { CurrentUser } from './auth.js';
import { createRepoApi, repoServerFromEnv, RepoError, seg } from './repo-api.js';
import { expiryOf } from './repository.js';

const KEY = `test_${randomBytes(20).toString('hex')}`;
const MASTER: CurrentUser = { id: 'm', role: 'master', email: 'master@example.invalid' };
const DAY = 86_400_000;

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
interface Seen {
  readonly method: string;
  readonly url: string;
  readonly auth: string | null;
  readonly redirect: string | undefined;
  readonly body: string | undefined;
}

/** GitHub с полными правами; over меняет ответ на «МЕТОД путь». */
function github(over: Record<string, Reply | 'down'> = {}) {
  const seen: Seen[] = [];
  const all: Record<string, Reply | 'down'> = {
    'GET ': { status: 200, body: { private: false, default_branch: 'main', permissions: { push: true } } },
    'POST /git/refs': { status: 422, body: { message: 'Invalid request' } },
    'POST /pulls': { status: 422 },
    'POST /issues': { status: 422 },
    'POST /actions/runs/1/rerun-failed-jobs': { status: 404 },
    'GET /commits/main/status': { status: 200, body: {} },
    ...over,
  };
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = /^https:\/\/api\.github\.com\/repos\/acme\/system(.*)$/.exec(url)?.[1];
    seen.push({ method: init.method ?? 'GET', url, auth: new Headers(init.headers).get('authorization'), redirect: init.redirect, body: init.body as string | undefined });
    const reply = path === undefined ? undefined : all[`${init.method} ${path}`];
    if (reply === undefined) throw new Error(`неожиданный запрос ${init.method} ${url}`);
    if (reply === 'down') throw new TypeError(`fetch failed ${KEY}`);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers: reply.headers ?? {} });
  }) as unknown as typeof fetch;
  return { seen, server: repoServerFromEnv({}, fetcher) };
}

/** Хранилище в памяти: что записали, то и видно. */
function store() {
  let row: (RepositoryInput & { stamp: string }) | null = null;
  let readable = true;
  const repository: Repository = {
    view: async () => (row === null ? null : ({ ...row, kind: 'key', keyLast4: row.key.slice(-4), readable } satisfies RepositoryView)),
    save: async (_actor, input) => {
      row = { ...input, stamp: 's' };
      return true;
    },
    remove: async () => {
      row = null;
      return true;
    },
    access: async () => (row === null ? { ok: false, error: 'none' } : readable ? { ok: true, value: { ownerId: 'm', owner: row.owner, name: row.name, token: row.key, stamp: row.stamp } } : { ok: false, error: 'reconnect' }),
    noteCheck: async (_stamp, check) => {
      if (row) row = { ...row, state: check.state, missingRights: check.missingRights, ...(check.keyExpiresAt !== undefined ? { keyExpiresAt: check.keyExpiresAt } : {}) };
    },
  };
  return { repository, get row() { return row; }, lock: () => void (readable = false) };
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  vi.restoreAllMocks();
});

async function start(gh: ReturnType<typeof github>, s = store(), user: CurrentUser | null = MASTER) {
  server?.close();
  server = createServer(createHandler('a'.repeat(40), async () => true, undefined, { whoAmI: async () => user, repository: { repository: s.repository, server: gh.server } }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/system/repository`;
  return async (method: string, body?: unknown) => {
    const res = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    const text = await res.text();
    expect(text).not.toContain(KEY);
    return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
  };
}
const PUT = { owner: 'acme', name: 'system', key: KEY };

describe('подключение репозитория', () => {
  it('ключ со всеми правами: подключено; проверка ничего не создаёт и ходит только в этот репозиторий', async () => {
    const gh = github();
    const call = await start(gh);
    expect((await call('GET')).body).toMatchObject({ state: 'none', kind: null });
    const put = await call('PUT', PUT);
    expect(put).toEqual({
      status: 200,
      body: { state: 'connected', kind: 'key', owner: 'acme', name: 'system', missingRights: [], keyLast4: KEY.slice(-4), keyExpiresAt: null, keyExpiresSoon: false, oldKind: false, public: true, training: false },
    });
    expect((await call('GET')).body).toEqual(put.body);
    expect(gh.seen).toHaveLength(6);
    for (const s of gh.seen) {
      expect(s.auth).toBe(`Bearer ${KEY}`);
      expect(s.redirect).toBe('manual');
      if (s.method !== 'GET') expect(s.body).toBe('{}');
    }
  });

  it('прав не хватает: сохранено, названо каждое', async () => {
    const no = { status: 403, body: { message: 'Resource not accessible by personal access token' } };
    const call = await start(github({ 'POST /git/refs': no, 'POST /pulls': no, 'POST /issues': { status: 404 }, 'POST /actions/runs/1/rerun-failed-jobs': no, 'GET /commits/main/status': no }));
    expect((await call('PUT', PUT)).body).toMatchObject({ state: 'missing-rights', missingRights: ['contents', 'pull-requests', 'issues', 'actions', 'statuses'] });
  });

  it('ключ прежнего вида: предупреждение, права на workflows — по его списку', async () => {
    const repo = (scopes: string): Reply => ({ status: 200, body: { private: true, default_branch: 'main' }, headers: { 'x-oauth-scopes': scopes } });
    expect((await (await start(github({ 'GET ': repo('repo, workflow') })))('PUT', PUT)).body).toMatchObject({ state: 'connected', oldKind: true, public: false });
    expect((await (await start(github({ 'GET ': repo('repo') })))('PUT', PUT)).body).toMatchObject({ state: 'missing-rights', missingRights: ['workflows'] });
  });

  it('срок: за неделю предупреждает, прошёл — expired', async () => {
    const until = (ms: number): Reply => ({
      status: 200,
      body: { private: false, default_branch: 'main' },
      headers: { 'github-authentication-token-expiration': new Date(Date.now() + ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') },
    });
    expect((await (await start(github({ 'GET ': until(8 * DAY) })))('PUT', PUT)).body).toMatchObject({ state: 'connected', keyExpiresSoon: false });
    expect((await (await start(github({ 'GET ': until(6 * DAY) })))('PUT', PUT)).body).toMatchObject({ state: 'connected', keyExpiresSoon: true });
    expect((await (await start(github({ 'GET ': until(-DAY) })))('PUT', PUT)).body).toMatchObject({ state: 'expired', keyExpiresSoon: false });
  });

  it.each([
    ['bad-key', { status: 401, body: { message: `Bad credentials ${KEY}` } }],
    ['not-found', { status: 404 }],
    ['not-found', { status: 301, headers: { location: 'http://evil.example/' } }],
    ['unreachable', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }],
    ['unreachable', { status: 502 }],
    ['unreachable', 'down' as const],
  ])('новый ключ отклонён (%s): прежнее подключение цело, ключа нет в ответе и в логе', async (error, reply) => {
    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'log')].map((l) => l.mockImplementation(() => undefined));
    const s = store();
    await (await start(github(), s))('PUT', PUT);
    const before = s.row;
    expect(await (await start(github({ 'GET ': reply }), s))('PUT', PUT)).toEqual({ status: 409, body: { error } });
    expect(s.row).toBe(before);
    expect(JSON.stringify(logs.flatMap((l) => l.mock.calls))).not.toContain(KEY);
  });

  it('без ключа — повторная проверка того же репозитория; к другому прежний ключ не идёт', async () => {
    const s = store();
    await (await start(github(), s))('PUT', PUT);
    const gone = github({ 'GET ': { status: 401 } });
    const call = await start(gone, s);
    expect((await call('PUT', { owner: 'acme', name: 'other' })).body).toEqual({ error: 'key-required' });
    expect(gone.seen).toHaveLength(0);
    expect((await call('PUT', { owner: 'Acme', name: 'system' })).body).toMatchObject({ state: 'expired', keyLast4: KEY.slice(-4) });
    expect((await (await start(github(), s))('PUT', { owner: 'acme', name: 'system' })).body).toMatchObject({ state: 'connected' });
    expect((await (await start(github({ 'GET ': 'down' }), s))('PUT', { owner: 'acme', name: 'system' })).body).toMatchObject({ state: 'unreachable' });
  });

  it('ключ не открывается на этом сервере: reconnect, запросов нет', async () => {
    const s = store();
    await (await start(github(), s))('PUT', PUT);
    s.lock();
    const gh = github();
    const call = await start(gh, s);
    expect((await call('GET')).body).toMatchObject({ state: 'reconnect', owner: 'acme' });
    expect(await call('PUT', { owner: 'acme', name: 'system' })).toEqual({ status: 409, body: { error: 'reconnect' } });
    expect(gh.seen).toHaveLength(0);
  });

  it('отключить доступ — строки нет', async () => {
    const s = store();
    const call = await start(github(), s);
    await call('PUT', PUT);
    expect((await call('DELETE', {})).body).toMatchObject({ state: 'none' });
    expect(s.row).toBeNull();
  });

  it('негодный ввод — 400 до любого запроса; чужой сайт — 403', async () => {
    const gh = github();
    const call = await start(gh);
    for (const bad of [{ ...PUT, owner: 'a/b' }, { ...PUT, name: '..' }, { ...PUT, name: 'x/../y' }, { ...PUT, name: '' }, { ...PUT, key: 'short' }, { ...PUT, key: `${KEY}\nX: 1` }]) {
      expect((await call('PUT', bad)).status).toBe(400);
    }
    const res = await fetch(`http://127.0.0.1:${(server?.address() as AddressInfo).port}/api/system/repository`, { method: 'DELETE', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
    expect(res.status).toBe(403);
    expect(gh.seen).toHaveLength(0);
  });

  it('не Мастеру адреса нет, без входа — 401', async () => {
    const gh = github();
    for (const [user, status] of [[{ id: 'a', role: 'employee' } as CurrentUser, 404], [null, 401]] as const) {
      const call = await start(gh, store(), user);
      for (const method of ['GET', 'PUT', 'DELETE']) expect((await call(method, method === 'GET' ? undefined : PUT)).status).toBe(status);
    }
    expect(gh.seen).toHaveLength(0);
  });
});

describe('адрес репозитория', () => {
  it('без настройки — GitHub; учебный — только числовой адрес частной сети', () => {
    expect(repoServerFromEnv({})).toMatchObject({ baseUrl: 'https://api.github.com', training: false });
    for (const ok of ['http://127.0.0.1:9000', 'http://10.1.2.3', 'http://172.16.0.1:80/', 'http://192.168.1.1:8080', 'http://[::1]:9000', 'http://[fd00::5]:1']) {
      expect(repoServerFromEnv({ REPO_API_URL: ok })).toMatchObject({ training: true });
    }
    for (const bad of [
      'http://localhost:9000', 'http://github-stub:9000', 'https://api.github.com', 'http://8.8.8.8', 'http://172.32.0.1', 'http://169.254.169.254', 'http://0.0.0.0', 'http://127.1:9000', 'http://2130706433',
      'http://127.0.0.1.evil.example', 'http://a:b@127.0.0.1', 'http://127.0.0.1/path', 'http://127.0.0.1?x=1', 'ftp://127.0.0.1', 'http://[2001:db8::1]', 'http://[::ffff:8.8.8.8]', '127.0.0.1:9000',
    ]) expect(() => repoServerFromEnv({ REPO_API_URL: bad }), bad).toThrow('REPO_API_URL');
  });

  it('части пути экранируются, выйти из репозитория нельзя', async () => {
    expect(seg('a/../b?c#d')).toBe('a%2F..%2Fb%3Fc%23d');
    for (const bad of ['', '.', '..']) expect(() => seg(bad)).toThrow(RepoError);
    expect(() => createRepoApi(github().server, { owner: '..', name: 'x', token: KEY })).toThrow(RepoError);
  });

  it('ошибка не несёт ни ключа, ни текста GitHub', async () => {
    const err = await createRepoApi(github({ 'GET ': 'down' }).server, { owner: 'acme', name: 'system', token: KEY }).get('').catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(RepoError);
    expect(`${String((err as Error).stack)} ${JSON.stringify(err)} ${String((err as Error).cause)}`).not.toContain(KEY);
  });

  it('срок ключа: UTC, сдвиг, непонятное', () => {
    expect(expiryOf('2027-01-31 10:00:00 UTC')?.toISOString()).toBe('2027-01-31T10:00:00.000Z');
    expect(expiryOf('2027-01-31 10:00:00 +0200')?.toISOString()).toBe('2027-01-31T08:00:00.000Z');
    for (const bad of [null, '', 'завтра', '2027-13-31 10:00:00 UTC']) expect(expiryOf(bad)).toBeNull();
  });
});
