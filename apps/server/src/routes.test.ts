// Модульные тесты маршрутов входа (карточка 1.3) с подставным Auth: отказ регистрации, отказ повторного
// установщика, частота попыток, чужой Origin, статика интерфейса.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Auth, CreateMasterResult, People, SignedInUser } from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import { MAX_KEYS, RateLimiter, RULES } from './rate-limit.js';
import { createRoutes } from './routes.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

/** Люди этим тестам не нужны (их маршруты — в people.test.ts): любой вызов — ошибка. */
const unusedPeople = new Proxy({} as People, {
  get: () => () => Promise.reject(new Error('люди в этом тесте не используются')),
});

/** Подставной вход: помнит, что его спрашивали. */
function fakeAuth() {
  const calls: string[] = [];
  const bodies: string[] = [];
  let master = false;
  const pending = new Set<string>();
  let reissued = 0;
  let user: SignedInUser | null = null;
  let totp = false;
  let installed = true;
  const auth: Auth = {
    async handle(request) {
      calls.push(`handle ${new URL(request.url).pathname}`);
      if (request.method === 'POST') bodies.push(await request.text());
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: [
          ['content-type', 'application/json'],
          ['set-cookie', 'a=1; HttpOnly'],
          ['set-cookie', 'b=2; HttpOnly'],
        ],
      });
    },
    async hasMaster() {
      return master;
    },
    async createMaster(): Promise<CreateMasterResult> {
      calls.push('createMaster');
      if (master) return { ok: false, error: 'installed' };
      master = true;
      pending.add('install-token-0123456789abcdef');
      return { ok: true, userId: '00000000-0000-4000-8000-000000000000', recoveryCode: 'AAAA-BBBB', installToken: 'install-token-0123456789abcdef' };
    },
    async installPending(token) {
      return pending.has(token);
    },
    async reissueInstallCode(token) {
      calls.push('reissue');
      return pending.has(token) ? `CODE-${++reissued}` : null;
    },
    async confirmInstallCode(token) {
      pending.delete(token);
    },
    async redeemRecoveryCode(code) {
      calls.push('redeem');
      return code === 'GOOD' ? { ok: true, newCode: 'NEW', resetToken: 'T' } : { ok: false };
    },
    async setPasswordWithResetToken(token, password) {
      if (password.length < 12) return 'bad-password';
      return token === 'T' ? new Response('{}', { status: 200, headers: { 'set-cookie': 's=1' } }) : null;
    },
    async currentUser() {
      return user;
    },
    async loginProviders() {
      return { google: true, microsoft: false };
    },
    async loginSettings() {
      return { totp, google: { clientId: 'gid', hasSecret: true }, microsoft: { clientId: '', hasSecret: false } };
    },
    async revokeRecoveryCode(by) {
      calls.push(`revoke ${by.id} ${by.email}`);
      return installed ? 'NEW-RECOVERY-CODE' : null;
    },
    async changeOwnPassword(userId, current, next) {
      calls.push(`password ${userId}`);
      if (next.length < 12) return 'bad-password';
      return current === 'right-current-password' ? 'ok' : 'wrong-current';
    },
    async setTotpEnabled(on) {
      calls.push(`totp ${on}`);
      totp = on;
    },
    async setProvider(provider, clientId, clientSecret) {
      calls.push(`provider ${provider} ${clientId} ${clientSecret}`);
      return clientId.includes(' ') ? 'bad-client-id' : 'ok';
    },
    async signIn() {
      return new Response(null, { status: 401 });
    },
  };
  return {
    auth,
    calls,
    bodies,
    signIn(u: SignedInUser | null) {
      user = u;
    },
    setInstalled(v: boolean) {
      installed = v;
    },
  };
}

describe('маршруты входа', () => {
  let server: Server;
  let base: string;
  let webRoot: string;
  let fake: ReturnType<typeof fakeAuth>;

  beforeAll(async () => {
    webRoot = await mkdtemp(join(tmpdir(), 'web-'));
    await mkdir(join(webRoot, 'assets'));
    await writeFile(join(webRoot, 'index.html'), '<!DOCTYPE html><div id="root"></div>');
    await writeFile(join(webRoot, 'assets', 'app-1.js'), 'console.log(1)');
  });
  afterAll(async () => {
    await rm(webRoot, { recursive: true, force: true });
  });

  /** Сработавшие пределы попыток входа (4.1): вид и введённая почта. */
  let limited: [string, string | null][] = [];
  beforeEach(async () => {
    fake = fakeAuth();
    limited = [];
    server = createServer(
      createHandler(SHA, async () => true, createRoutes({ auth: fake.auth, people: unusedPeople, webRoot, onSignInLimit: (kind, email) => limited.push([kind, email]) })),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) });

  it('регистрации нет: адреса регистрации — 404, до Better Auth запрос не доходит (Т03.07)', async () => {
    for (const path of ['/api/auth/sign-up/email', '/api/auth/signup']) {
      expect((await post(path, { email: 'x@example.com', password: 'p'.repeat(16) })).status, path).toBe(404);
    }
    // Чужих адресов маршруты входа не забирают; таких адресов нет вовсе: POST туда — 405, GET — 404.
    for (const path of ['/api/register', '/api/signup', '/register', '/signup', '/sign-up']) {
      expect((await post(path, {})).status, path).toBe(405);
      expect((await fetch(`${base}${path}`)).status, path).toBe(404);
    }
    // Прочие адреса Better Auth (смена почты, удаление и т. п.) тоже закрыты.
    expect((await post('/api/auth/change-email', {})).status).toBe(404);
    expect((await post('/api/auth/request-password-reset', {})).status).toBe(404);
    expect(fake.calls.filter((c) => c.startsWith('handle'))).toEqual([]);
  });

  it('вход, выход и сессия идут в Better Auth; все Set-Cookie доходят', async () => {
    const res = await post('/api/auth/sign-in/email', { email: 'm@example.com', password: 'p'.repeat(16) });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual(['a=1; HttpOnly', 'b=2; HttpOnly']);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await fetch(`${base}/api/auth/get-session`)).status).toBe(200);
    expect((await post('/api/auth/sign-out', {})).status).toBe(200);
    expect(fake.calls).toEqual(['handle /api/auth/sign-in/email', 'handle /api/auth/get-session', 'handle /api/auth/sign-out']);
  });

  it('установщик: открыт до первого Мастера, повторный — 409 (Т03.08)', async () => {
    expect(await (await fetch(`${base}/api/install`)).json()).toEqual({ open: true });
    const first = await post('/api/install', { email: 'm@example.com', password: 'p'.repeat(16) });
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ recoveryCode: 'AAAA-BBBB' });
    expect(await (await fetch(`${base}/api/install`)).json()).toEqual({ open: false });
    const second = await post('/api/install', { email: 'other@example.com', password: 'p'.repeat(16) });
    expect(second.status).toBe(409);
    expect(JSON.stringify(await second.json())).not.toContain('AAAA');
  });

  it('установщик (карточка 1.12): тот же браузер до «код сохранён» получает новый код, другой — нет', async () => {
    const first = await post('/api/install', { email: 'm@example.com', password: 'p'.repeat(16) });
    expect(first.status).toBe(201);
    const setCookie = first.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^system_install=install-token-0123456789abcdef; Path=\/api\/install; Max-Age=3600; HttpOnly; Secure; SameSite=Strict$/);
    const cookie = { cookie: 'system_install=install-token-0123456789abcdef' };
    expect(await (await fetch(`${base}/api/install`, { headers: cookie })).json()).toEqual({ open: false, pending: true });
    expect(await (await fetch(`${base}/api/install`)).json()).toEqual({ open: false });
    // Без cookie и с чужой cookie — нового кода нет.
    expect((await post('/api/install/code', {})).status).toBe(409);
    expect((await post('/api/install/code', {}, { cookie: 'system_install=forged-token-0123456789abcdef' })).status).toBe(409);
    const again = await post('/api/install/code', {}, cookie);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ recoveryCode: 'CODE-1' });
    // Чужой сайт не может попросить новый код от имени браузера.
    expect((await post('/api/install/code', {}, { ...cookie, origin: 'https://evil.example' })).status).toBe(403);
    const saved = await post('/api/install/saved', {}, cookie);
    expect(saved.status).toBe(200);
    expect(saved.headers.get('set-cookie')).toContain('system_install=; Path=/api/install; Max-Age=0');
    expect(await (await fetch(`${base}/api/install`, { headers: cookie })).json()).toEqual({ open: false });
    expect((await post('/api/install/code', {}, cookie)).status).toBe(409);
  });

  it('свой API берёт только JSON и только со своего адреса', async () => {
    const form = await fetch(`${base}/api/install`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
    expect(form.status).toBe(415);
    expect((await post('/api/install', { email: 'm@example.com', password: 'p'.repeat(16) }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(fake.calls).not.toContain('createMaster');
    expect((await post('/api/install', { email: 'm@example.com', password: 'p'.repeat(16) }, { origin: base })).status).toBe(201);
  });

  it('запасной код: неверный — 400, верный — новый код и разрешение', async () => {
    expect((await post('/api/recover/check', { code: 'BAD' })).status).toBe(400);
    const ok = await post('/api/recover/check', { code: 'GOOD' });
    expect(await ok.json()).toEqual({ newCode: 'NEW', resetToken: 'T' });
    expect((await post('/api/recover/password', { resetToken: 'T', password: 'short' })).status).toBe(400);
    expect((await post('/api/recover/password', { resetToken: 'X', password: 'p'.repeat(16) })).status).toBe(400);
    const set = await post('/api/recover/password', { resetToken: 'T', password: 'p'.repeat(16) });
    expect(set.status).toBe(200);
    expect(set.headers.getSetCookie()).toEqual(['s=1']);
  });

  it('частота: ввод кода — 5 в минуту с адреса, дальше 429 без проверки кода', async () => {
    for (let i = 0; i < RULES.recoverPerIp.max; i++) expect((await post('/api/recover/check', { code: 'BAD' })).status).toBe(400);
    const limited = await post('/api/recover/check', { code: 'GOOD' });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(fake.calls.filter((c) => c === 'redeem')).toHaveLength(RULES.recoverPerIp.max);
  });

  it('частота: вход по паролю — 20 в минуту на пару «адрес + почта»; адрес человека берётся из CF-Connecting-IP', async () => {
    const body = { email: 'm@example.com', password: 'p'.repeat(16) };
    for (let i = 0; i < RULES.signIn.max; i++) expect((await post('/api/auth/sign-in/email', body)).status).toBe(200);
    const limited = await post('/api/auth/sign-in/email', body);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // Та же учётка в другом регистре — та же пара.
    expect((await post('/api/auth/sign-in/email', { ...body, email: ' M@Example.com ' })).status).toBe(429);
    // Другой человек с того же адреса входит.
    expect((await post('/api/auth/sign-in/email', { ...body, email: 'e@example.com' })).status).toBe(200);
    // Та же учётка с другого адреса входит.
    expect((await post('/api/auth/sign-in/email', body, { 'cf-connecting-ip': '203.0.113.7' })).status).toBe(200);
    // Тело уходит в Better Auth без изменений.
    expect(JSON.parse(fake.bodies.at(-1) ?? 'null')).toEqual(body);
  });

  it('вход по паролю: пустое и не-JSON тело уходят в Better Auth как есть и считаются по адресу с пустой почтой; слишком большое — 413', async () => {
    const raw = (body: string, headers: Record<string, string> = {}) =>
      fetch(`${base}/api/auth/sign-in/email`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    expect((await raw('')).status).toBe(200);
    expect(fake.bodies.at(-1)).toBe('');
    expect((await raw('not json')).status).toBe(200);
    expect(fake.bodies.at(-1)).toBe('not json');
    for (let i = 2; i < RULES.signIn.max; i++) expect((await raw('[1]')).status).toBe(200);
    expect((await raw('{"password":"x"}')).status).toBe(429);
    const calls = fake.bodies.length;
    expect((await raw(JSON.stringify({ email: 'm@example.com', password: 'p'.repeat(64 * 1024) }), { 'cf-connecting-ip': '203.0.113.9' })).status).toBe(413);
    expect(fake.bodies.length).toBe(calls);
  });

  it('частота: общий потолок входа с одного адреса — 120 в минуту на всех людей', async () => {
    const password = 'p'.repeat(16);
    for (let i = 0; i < RULES.signInPerIp.max; i++) {
      expect((await post('/api/auth/sign-in/email', { email: `u${i}@example.com`, password })).status).toBe(200);
    }
    expect((await post('/api/auth/sign-in/email', { email: 'new@example.com', password })).status).toBe(429);
    expect((await post('/api/auth/login-code/verify', { code: '000000' })).status).toBe(429);
    expect((await post('/api/auth/sign-in/email', { email: 'new@example.com', password }, { 'cf-connecting-ip': '203.0.113.7' })).status).toBe(200);
  });

  it('сработавший предел попыток — событие с видом и введённой почтой; до предела событий нет (4.1)', async () => {
    const at = (ip: string) => ({ 'cf-connecting-ip': ip });
    const password = 'p'.repeat(16);
    for (let i = 0; i < RULES.signIn.max; i++) await post('/api/auth/sign-in/email', { email: 'm@example.com', password }, at('203.0.113.1'));
    for (let i = 0; i < RULES.signInCode.max; i++) await post('/api/auth/login-code/verify', { code: '000000' }, at('203.0.113.2'));
    for (let i = 0; i < RULES.recoverPerIp.max; i++) await post('/api/recover/check', { code: 'BAD' }, at('203.0.113.3'));
    for (let i = 0; i < RULES.signInPerIp.max; i++) await post('/api/auth/sign-in/email', { email: `u${i}@example.com`, password }, at('203.0.113.4'));
    expect(limited).toEqual([]);
    await post('/api/auth/sign-in/email', { email: 'm@example.com', password }, at('203.0.113.1'));
    await post('/api/auth/login-code/verify', { code: '000000' }, at('203.0.113.2'));
    await post('/api/recover/check', { code: 'BAD' }, at('203.0.113.3'));
    await post('/api/auth/sign-in/email', { email: 'new@example.com', password }, at('203.0.113.4'));
    expect(limited).toEqual([
      ['password', 'm@example.com'],
      ['code', null],
      ['recovery', null],
      ['address', null],
    ]);
  });

  it('чужие адреса /api/* маршруты входа пропускают дальше', async () => {
    const seen: string[] = [];
    const routes = createRoutes({ auth: fake.auth, people: unusedPeople, webRoot });
    const res = { writeHead: () => undefined, end: () => undefined } as never;
    for (const path of ['/api/me', '/api/tiles', '/api/brand', '/api/recover']) {
      if (!routes({} as never, res, path, 'GET')) seen.push(path);
    }
    expect(seen).toEqual(['/api/me', '/api/tiles', '/api/brand', '/api/recover']);
  });

  it('вход через поставщика: сервер берёт от интерфейса только поставщика, адрес возврата задаёт сам (1.8)', async () => {
    const res = await post('/api/auth/sign-in/social', { provider: 'google', callbackURL: 'https://evil.example/x', errorCallbackURL: 'https://evil.example/e' });
    expect(res.status).toBe(200);
    expect(JSON.parse(fake.bodies.at(-1) ?? 'null')).toEqual({ provider: 'google', callbackURL: '/home', errorCallbackURL: '/login?error=provider' });
    expect((await post('/api/auth/sign-in/social', { provider: 'github' })).status).toBe(400);
    expect((await fetch(`${base}/api/auth/callback/google?code=x&state=y`)).status).toBe(200);
    expect((await fetch(`${base}/api/auth/callback/github?code=x&state=y`)).status).toBe(404);
    expect((await fetch(`${base}/api/auth/login-code/state`)).status).toBe(200);
    expect((await post('/api/auth/login-code/verify', { code: '123456' })).status).toBe(200);
  });

  it('код из приложения и вход через поставщика — 20 в минуту с адреса, общие на двоих', async () => {
    for (let i = 0; i < RULES.signInCode.max; i++) expect((await post('/api/auth/login-code/verify', { code: '000000' })).status).toBe(200);
    expect((await post('/api/auth/login-code/verify', { code: '000000' })).status).toBe(429);
    expect((await post('/api/auth/sign-in/social', { provider: 'google' })).status).toBe(429);
  });

  it('кнопки поставщиков на входе — без входа; настройки входа — только Мастеру и без секретов', async () => {
    expect(await (await fetch(`${base}/api/login/providers`)).json()).toEqual({ google: true, microsoft: false });
    const put = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await fetch(`${base}/api/system/login-settings`)).status).toBe(401);
    fake.signIn({ id: 'u1', email: 'e@example.com', isMaster: false });
    expect((await fetch(`${base}/api/system/login-settings`)).status).toBe(403);
    expect((await put('/api/system/login-settings/totp', { on: true })).status).toBe(403);
    fake.signIn({ id: 'm1', email: 'm@example.com', isMaster: true });
    const settings = await fetch(`${base}/api/system/login-settings`);
    expect(await settings.json()).toEqual({ totp: false, google: { clientId: 'gid', hasSecret: true }, microsoft: { clientId: '', hasSecret: false } });
    expect((await put('/api/system/login-settings/totp', { on: 'yes' })).status).toBe(400);
    const on = await put('/api/system/login-settings/totp', { on: true });
    expect(((await on.json()) as { totp: boolean }).totp).toBe(true);
    expect((await put('/api/system/login-settings/google', { clientId: 'g id', clientSecret: 's' })).status).toBe(400);
    expect((await put('/api/system/login-settings/microsoft', { clientId: 'mid', clientSecret: 'ms' })).status).toBe(200);
    expect((await put('/api/system/login-settings/github', {})).status).toBe(404);
    expect((await fetch(`${base}/api/system/login-settings/totp`)).status).toBe(405);
    expect(fake.calls).toContain('totp true');
    expect(fake.calls).toContain('provider microsoft mid ms');
  });

  it('смена своего пароля (Т03.16, карточка 2.22): только вошедший, POST; причины 400; общий предел со входом', async () => {
    const body = { currentPassword: 'right-current-password', newPassword: 'n'.repeat(16) };
    fake.signIn(null);
    expect((await post('/api/me/password', body)).status).toBe(401);
    expect(fake.calls.some((c) => c.startsWith('password'))).toBe(false);
    fake.signIn({ id: 'u1', email: 'e@example.com', isMaster: false });
    expect((await fetch(`${base}/api/me/password`)).status).toBe(405);
    const wrong = await post('/api/me/password', { ...body, currentPassword: 'nope' });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: 'wrong-current' });
    const short = await post('/api/me/password', { ...body, newPassword: 'short' });
    expect(await short.json()).toEqual({ error: 'bad-password' });
    const ok = await post('/api/me/password', body);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(fake.calls).toContain('password u1');
    // Счётчики общие со входом по паролю: пара «адрес + почта» уже потратила 3 попытки.
    for (let i = 3; i < RULES.signIn.max; i++) await post('/api/auth/sign-in/email', { email: 'e@example.com', password: 'p'.repeat(16) });
    const limited = await post('/api/me/password', body);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('отзыв запасного кода (Т03.12, карточка 1.15) — только Мастеру, POST с JSON своего источника; новый код без кеша', async () => {
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}/api/system/login-settings/recovery-code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    fake.signIn(null);
    expect((await post({})).status).toBe(401);
    fake.signIn({ id: 'u1', email: 'e@example.com', isMaster: false });
    expect((await post({})).status).toBe(403);
    expect(fake.calls.some((c) => c.startsWith('revoke'))).toBe(false);
    fake.signIn({ id: 'm1', email: 'm@example.com', isMaster: true });
    expect((await fetch(`${base}/api/system/login-settings/recovery-code`)).status).toBe(405);
    expect((await post({}, { origin: 'https://evil.example' })).status).toBe(403);
    expect(
      (await fetch(`${base}/api/system/login-settings/recovery-code`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status,
    ).toBe(415);
    expect(fake.calls.some((c) => c.startsWith('revoke'))).toBe(false);
    const res = await post({});
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ recoveryCode: 'NEW-RECOVERY-CODE' });
    expect(fake.calls).toContain('revoke m1 m@example.com');
    // Установки нет (кода Мастера нет) — 409, кода в ответе нет.
    fake.setInstalled(false);
    const none = await post({});
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: 'not-installed' });
    fake.setInstalled(true);
  });

  it('экраны входа и статика интерфейса', async () => {
    for (const path of ['/install', '/login', '/recover']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.text()).toContain('id="root"');
    }
    const asset = await fetch(`${base}/assets/app-1.js`);
    expect(asset.headers.get('content-type')).toContain('javascript');
    expect((await fetch(`${base}/assets/..%2F..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/assets/nope.js`)).status).toBe(404);
    expect((await fetch(`${base}/assets/%E0%A4%A.js`)).status).toBe(404);
    // Страницы версии этапа 0 больше нет (карточка 1.11): «/» не вошедшего ведёт на вход, без версии.
    const root = await fetch(`${base}/`, { redirect: 'manual' });
    expect(root.headers.get('location')).toBe('/login');
    expect(await root.text()).not.toContain(SHA);
  });

  it('экраны входа отдаются сразу на языке встречи (Т04.22, карточка 1.6)', async () => {
    await writeFile(join(webRoot, 'index.html'), '<!DOCTYPE html><html lang="en"><div id="root"></div></html>');
    let language = 'uk';
    const s = createServer(createHandler(SHA, async () => true, createRoutes({ auth: fake.auth, people: unusedPeople, webRoot, pageLanguage: async () => language })));
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    try {
      for (const path of ['/install', '/login', '/recover']) expect(await (await fetch(url + path)).text(), path).toContain('<html lang="uk">');
      // Значение не из словаря языков не подставляется.
      language = '"><script>';
      expect(await (await fetch(`${url}/login`)).text()).toContain('<html lang="en">');
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      await writeFile(join(webRoot, 'index.html'), '<!DOCTYPE html><div id="root"></div>');
    }
  });
});

describe('RateLimiter', () => {
  it('окно: после срока счёт начинается заново', () => {
    let now = 0;
    const limiter = new RateLimiter({ max: 2, windowMs: 1000 }, () => now);
    expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([true, true, false]);
    expect(limiter.take('b')).toBe(true);
    now = 1000;
    expect(limiter.take('a')).toBe(true);
  });

  it('ключей в учёте не больше MAX_KEYS, даже если окно у всех ещё не истекло (перебор разных почт)', () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 }, () => 0);
    for (let i = 0; i < MAX_KEYS * 3; i++) limiter.take(`k${i}`);
    expect(limiter.size).toBeLessThanOrEqual(MAX_KEYS);
    // Свежий ключ по-прежнему учитывается.
    expect(limiter.take(`k${MAX_KEYS * 3 - 1}`)).toBe(false);
  });

  it('полный учёт: новая запись стоит один шаг обхода, сколько бы записей ни было', () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 60_000 }, () => 0);
    for (let i = 0; i < MAX_KEYS; i++) limiter.take(`k${i}`);
    const steps = vi.spyOn(Object.getPrototypeOf(new Map().keys()) as Iterator<unknown>, 'next');
    let counted: number;
    try {
      for (let i = 0; i < 100; i++) limiter.take(`new${i}`);
      counted = steps.mock.calls.length;
    } finally {
      steps.mockRestore();
    }
    expect(counted).toBe(100);
    expect(limiter.size).toBe(MAX_KEYS);
  });

  it('полный учёт, истёкших нет: уходит одна самая старая запись, остальные помнят свои попытки', () => {
    const limiter = new RateLimiter({ max: 1, windowMs: 1000 }, () => 0);
    for (let i = 0; i < MAX_KEYS; i++) limiter.take(`k${i}`);
    expect(limiter.take('new')).toBe(true);
    expect(limiter.size).toBe(MAX_KEYS);
    // Живы все, кроме k0: отказ ничего в учёте не меняет, поэтому спросить можно каждую.
    const alive = ['new', ...Array.from({ length: MAX_KEYS - 1 }, (_, i) => `k${i + 1}`)];
    expect(alive.filter((key) => limiter.take(key))).toEqual([]);
    // k0 забыт; его новая попытка вытесняет следующего по старшинству — k1.
    expect([limiter.take('k0'), limiter.take('k2'), limiter.take('k1')]).toEqual([true, false, true]);
  });

  it('полный учёт, запись сама истекла: начинает окно заново и никого не вытесняет', () => {
    let now = 0;
    const limiter = new RateLimiter({ max: 1, windowMs: 1000 }, () => now);
    limiter.take('first');
    now = 500;
    for (let i = 1; i < MAX_KEYS; i++) limiter.take(`k${i}`);
    now = 1000;
    expect([limiter.take('first'), limiter.take('first')]).toEqual([true, false]);
    expect(limiter.size).toBe(MAX_KEYS);
    expect(limiter.take('k1')).toBe(false);
  });
});
