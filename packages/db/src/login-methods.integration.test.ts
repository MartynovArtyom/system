// Интеграционные тесты карточки 1.8 на настоящем PostgreSQL: код из приложения (Т03.10) и службы входа
// Google/Microsoft (Т03.02, Т03.03). Адрес базы — TEST_DATABASE_URL, своя база файла (как в auth.integration.test.ts).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Auth, type Database } from './index.js';
import { LOGIN_CODE_MAX_ATTEMPTS } from './login-code.js';
import { memoryJournal } from './memory-journal.test.js';
import { decodeBase32, totpCode, totpStep } from './totp.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const ORIGIN = 'http://system.test';
const EMAIL = 'master@example.com';
/** Кто меняет настройки в этих тестах (для записей журнала; журнал здесь в памяти). */
const MASTER = { id: '00000000-0000-4000-8000-000000000001', email: EMAIL };
const PASSWORD = 'p'.repeat(16);
const quiet = () => undefined;

function post(path: string, body: unknown, cookie = ''): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}
const get = (path: string, cookie = ''): Request => new Request(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} });

/** Живые cookie из ответа (имя=значение), без погашенных (Max-Age=0). */
function cookiesOf(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of res.headers.getSetCookie()) {
    const [pair = '', ...attrs] = c.split(';');
    const eq = pair.indexOf('=');
    const name = pair.slice(0, eq).trim();
    const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || pair.slice(eq + 1) === '';
    if (!expired) out.set(name, pair.slice(eq + 1));
  }
  return out;
}
const header = (m: Map<string, string>): string => [...m].map(([k, v]) => `${k}=${v}`).join('; ');
const hasSession = (m: Map<string, string>): boolean => [...m.keys()].some((k) => k.endsWith('session_token'));

const OWN_DB = 'system_login_methods_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

describe.skipIf(url === '')('код из приложения и службы входа на настоящем PostgreSQL', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let auth: Auth;
  let journal: ReturnType<typeof memoryJournal>;

  const signIn = (password = PASSWORD) => auth.handle(post('/api/auth/sign-in/email', { email: EMAIL, password }));

  /** Код текущего шага; если до смены шага меньше 3 с — код следующего (сервер принимает ±1 шаг). */
  function codeFor(secret: string, offsetSteps = 0): string {
    return totpCode(decodeBase32(secret), totpStep(Date.now()) + offsetSteps);
  }

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    auth = await db.openAuth(journal);
    expect((await auth.createMaster(EMAIL, PASSWORD)).ok).toBe(true);
    return async () => {
      await db.close();
    };
  });

  it('свежая установка: переключатель выключен, вход паролем сразу даёт сессию без шага кода', async () => {
    expect((await auth.loginSettings()).totp).toBe(false);
    const res = await signIn();
    expect(res.status).toBe(200);
    expect(hasSession(cookiesOf(res))).toBe(true);
    expect(await res.json()).not.toHaveProperty('loginCode');
  });

  it('после включения: первый вход показывает секрет, без верного кода сессии нет; с кодом — есть', async () => {
    await auth.setTotpEnabled(true, MASTER);
    const res = await signIn();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { loginCode: { mode: string; secret: string; otpauth: string } };
    expect(body.loginCode.mode).toBe('enroll');
    expect(body.loginCode.secret).toMatch(/^[A-Z2-7]{32}$/);
    const jar = cookiesOf(res);
    expect(hasSession(jar)).toBe(false);
    expect((await admin.query('SELECT 1 FROM "session"')).rowCount).toBe(0);

    // Состояние ожидания отдаёт тот же секрет (пока не подтверждён).
    const state = await auth.handle(get('/api/auth/login-code/state', header(jar)));
    expect(((await state.json()) as typeof body).loginCode.secret).toBe(body.loginCode.secret);

    const wrong = await auth.handle(post('/api/auth/login-code/verify', { code: '000000' === codeFor(body.loginCode.secret) ? '111111' : '000000' }, header(jar)));
    expect(wrong.status).toBe(401);
    expect(hasSession(cookiesOf(wrong))).toBe(false);

    // Журнал (карточка 2.2): пока кода нет, входа нет и записи о входе нет.
    const signIns = (): number => journal.records.filter((r) => r.action === 'auth.sign-in').length;
    expect(signIns()).toBe(0);
    // Неверный код — неудачный вход того, кто прошёл пароль, с причиной кодом (карточка 2.2).
    const failed = journal.records.filter((r) => r.action === 'auth.sign-in-failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]?.person.label).toBe(EMAIL);
    expect(failed[0]?.change).toEqual({ reason: { after: 'wrong-login-code' } });
    expect(JSON.stringify(failed)).not.toMatch(/\b\d{6}\b/);

    const ok = await auth.handle(post('/api/auth/login-code/verify', { code: codeFor(body.loginCode.secret) }, header(jar)));
    expect(ok.status).toBe(200);
    expect(hasSession(cookiesOf(ok))).toBe(true);
    expect(signIns()).toBe(1);
    const session = await auth.handle(get('/api/auth/get-session', header(cookiesOf(ok))));
    expect(((await session.json()) as { user: { email: string } }).user.email).toBe(EMAIL);

    // Ожидание одноразовое: тем же cookie второй сеанс не создать.
    const again = await auth.handle(post('/api/auth/login-code/verify', { code: codeFor(body.loginCode.secret, 1) }, header(jar)));
    expect(again.status).toBe(401);
  });

  it('подтверждённый секрет больше не показывается; использованный код второй раз не проходит', async () => {
    await auth.setTotpEnabled(true, MASTER);
    const first = (await (await signIn()).json()) as { loginCode: { secret: string } };
    const secret = first.loginCode.secret;
    // Подтверждение — по свежему ожиданию (первый ответ выдал секрет того же ожидания, берём его cookie).
    const enroll = await signIn();
    const enrollBody = (await enroll.json()) as { loginCode: { secret: string } };
    const code = codeFor(enrollBody.loginCode.secret);
    expect((await auth.handle(post('/api/auth/login-code/verify', { code }, header(cookiesOf(enroll))))).status).toBe(200);
    expect(enrollBody.loginCode.secret).not.toBe(secret); // каждое ожидание до подтверждения — новый секрет

    const next = await signIn();
    const nextBody = (await next.json()) as { loginCode: { mode: string; secret?: string } };
    expect(nextBody.loginCode).toEqual({ mode: 'code' });
    const replay = await auth.handle(post('/api/auth/login-code/verify', { code }, header(cookiesOf(next))));
    expect(replay.status).toBe(401);
    const fresh = await auth.handle(post('/api/auth/login-code/verify', { code: codeFor(enrollBody.loginCode.secret, 1) }, header(cookiesOf(next))));
    expect(fresh.status).toBe(200);
  });

  it(`после ${LOGIN_CODE_MAX_ATTEMPTS} неверных кодов ожидание гаснет — снова пароль`, async () => {
    await auth.setTotpEnabled(true, MASTER);
    const res = await signIn();
    const { loginCode } = (await res.json()) as { loginCode: { secret: string } };
    const jar = header(cookiesOf(res));
    const bad = codeFor(loginCode.secret) === '000000' ? '111111' : '000000';
    for (let i = 0; i < LOGIN_CODE_MAX_ATTEMPTS; i++) {
      expect((await auth.handle(post('/api/auth/login-code/verify', { code: bad }, jar))).status).toBe(401);
    }
    const late = await auth.handle(post('/api/auth/login-code/verify', { code: codeFor(loginCode.secret) }, jar));
    expect(late.status).toBe(401);
    expect(hasSession(cookiesOf(late))).toBe(false);
  });

  it(`одновременные попытки с одним cookie не обходят предел ${LOGIN_CODE_MAX_ATTEMPTS} кодов`, async () => {
    await auth.setTotpEnabled(true, MASTER);
    const res = await signIn();
    const { loginCode } = (await res.json()) as { loginCode: { secret: string } };
    const jar = header(cookiesOf(res));
    const bad = codeFor(loginCode.secret) === '000000' ? '111111' : '000000';
    const answers = await Promise.all(
      Array.from({ length: LOGIN_CODE_MAX_ATTEMPTS * 4 }, () => auth.handle(post('/api/auth/login-code/verify', { code: bad }, jar))),
    );
    const codes = await Promise.all(answers.map(async (r) => ((await r.json()) as { code?: string }).code));
    // Проверок кода ровно столько, сколько попыток: BAD_CODE у всех, кроме последней, остальные — отказ без проверки.
    expect(answers.every((r) => r.status === 401)).toBe(true);
    expect(codes.filter((c) => c === 'BAD_CODE')).toHaveLength(LOGIN_CODE_MAX_ATTEMPTS - 1);
    const late = await auth.handle(post('/api/auth/login-code/verify', { code: codeFor(loginCode.secret) }, jar));
    expect(late.status).toBe(401);
    expect(hasSession(cookiesOf(late))).toBe(false);
  });

  it('журнал: переключатель второго шага — запись на каждое изменение, повтор без изменения записи не даёт (карточка 2.2)', async () => {
    const settings = () => journal.records.filter((r) => r.action === 'settings.changed');
    await auth.setTotpEnabled(true, MASTER);
    await auth.setTotpEnabled(true, MASTER);
    await auth.setTotpEnabled(false, MASTER);
    expect(settings().map((r) => r.change)).toEqual([
      { 'second-step': { before: 'off', after: 'on' } },
      { 'second-step': { before: 'on', after: 'off' } },
    ]);
    expect(settings().every((r) => r.person.label === EMAIL && r.object?.id === 'login')).toBe(true);
  });

  it('журнал: службы входа — client id как есть, секрет только «задан / заменён» (карточка 2.2)', async () => {
    await auth.setProvider('google', 'gid', 'gsecret-value', MASTER);
    await auth.setProvider('google', 'gid2', '', MASTER);
    await auth.setProvider('google', '', '', MASTER);
    const changes = journal.records.filter((r) => r.action === 'settings.changed').map((r) => r.change);
    expect(changes).toEqual([
      { 'google-client-id': { before: null, after: 'gid' }, 'google-secret': { before: 'none', after: 'replaced' } },
      { 'google-client-id': { before: 'gid', after: 'gid2' } },
      { 'google-client-id': { before: 'gid2', after: null }, 'google-secret': { before: 'set', after: 'none' } },
    ]);
    expect(JSON.stringify(journal.records)).not.toContain('gsecret-value');
  });

  it('журнал недоступен — переключатель не меняется, ответ «недоступно» (карточка 2.2)', async () => {
    journal.down = true;
    await expect(auth.setTotpEnabled(true, MASTER)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    journal.down = false;
    expect((await auth.loginSettings()).totp).toBe(false);
  });

  it('после выключения вход снова без кода; секрет человека не удаляется', async () => {
    await auth.setTotpEnabled(true, MASTER);
    await signIn();
    await auth.setTotpEnabled(false, MASTER);
    const res = await signIn();
    expect(hasSession(cookiesOf(res))).toBe(true);
    expect((await admin.query(`SELECT 1 FROM "system_secret" WHERE "name" LIKE 'totp.%'`)).rowCount).toBe(1);
  });

  it('запасной код при включённом переключателе шаг кода не обходит', async () => {
    const master = await admin.query<{ id: string }>('SELECT "id" FROM "user"');
    const created = await admin.query('SELECT 1 FROM "recovery_code"');
    expect(created.rowCount).toBe(1);
    await auth.setTotpEnabled(true, MASTER);
    // Код Мастера неизвестен тесту: ставим свой через тот же путь, что установщик (хеш в базе).
    const { hashRecoveryCode } = await import('./auth.js');
    await admin.query('UPDATE "recovery_code" SET "codeHash" = $1 WHERE "userId" = $2', [hashRecoveryCode('AAAA-BBBB'), master.rows[0]?.id]);
    const redeemed = await auth.redeemRecoveryCode('AAAA-BBBB');
    expect(redeemed.ok).toBe(true);
    if (!redeemed.ok) return;
    const res = await auth.setPasswordWithResetToken(redeemed.resetToken, 'q'.repeat(16), new Headers({ origin: ORIGIN }));
    expect(res).toBeInstanceOf(Response);
    const r = res as Response;
    expect(hasSession(cookiesOf(r))).toBe(false);
    expect(((await r.json()) as { loginCode?: unknown }).loginCode).toBeDefined();
  });

  it('службы входа: без настройки кнопок нет; secret не отдаётся наружу; пустой client id выключает', async () => {
    expect(await auth.loginProviders()).toEqual({ google: false, microsoft: false });
    expect(await auth.setProvider('google', 'bad id', 's', MASTER)).toBe('bad-client-id');
    expect(await auth.setProvider('google', 'gid', '', MASTER)).toBe('bad-secret');
    expect(await auth.setProvider('google', 'gid', 'gsecret', MASTER)).toBe('ok');
    expect(await auth.loginProviders()).toEqual({ google: true, microsoft: false });
    const settings = await auth.loginSettings();
    expect(settings.google).toEqual({ clientId: 'gid', hasSecret: true });
    expect(JSON.stringify(settings)).not.toContain('gsecret');
    // Новый client id без secret — прежний secret остаётся.
    expect(await auth.setProvider('google', 'gid2', '', MASTER)).toBe('ok');
    expect((await auth.loginSettings()).google).toEqual({ clientId: 'gid2', hasSecret: true });
    expect(await auth.setProvider('google', '', '', MASTER)).toBe('ok');
    expect(await auth.loginProviders()).toEqual({ google: false, microsoft: false });
    expect((await admin.query(`SELECT 1 FROM "system_secret" WHERE "name" = 'google.client_secret'`)).rowCount).toBe(0);
  });

  it('кнопка поставщика ведёт на его вход: client_id, redirect_uri на Систему, state; Google без hd, Microsoft — common', async () => {
    await auth.setProvider('google', 'gid', 'gsecret', MASTER);
    await auth.setProvider('microsoft', 'mid', 'msecret', MASTER);
    for (const [provider, host] of [
      ['google', 'accounts.google.com'],
      ['microsoft', 'login.microsoftonline.com'],
    ] as const) {
      const res = await auth.handle(post('/api/auth/sign-in/social', { provider, callbackURL: '/home' }));
      expect(res.status).toBe(200);
      const u = new URL(((await res.json()) as { url: string }).url);
      expect(u.host).toBe(host);
      expect(u.searchParams.get('client_id')).toBe(provider === 'google' ? 'gid' : 'mid');
      expect(u.searchParams.get('response_type')).toBe('code');
      expect(u.searchParams.get('state')).toBeTruthy();
      expect(u.searchParams.get('scope')).toMatch(/\bopenid\b/);
      expect(new URL(u.searchParams.get('redirect_uri') ?? 'about:blank').origin).toBe(ORIGIN);
      if (provider === 'google') expect(u.searchParams.has('hd')).toBe(false);
      else expect(u.pathname.split('/')[1]).toBe('common');
    }
  });

  it('ответ поставщика с чужим state не впускает', async () => {
    await auth.setProvider('google', 'gid', 'gsecret', MASTER);
    const res = await auth.handle(get('/api/auth/callback/google?code=abc&state=forged'));
    expect(hasSession(cookiesOf(res))).toBe(false);
    expect([302, 400, 401, 403]).toContain(res.status);
    expect((await admin.query('SELECT 1 FROM "session"')).rowCount).toBe(0);
  });
});
