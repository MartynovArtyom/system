// Модульные тесты адресов людей, приглашений и почты (карточка 1.4) с подставными Auth, People и отправкой письма:
// право только у Мастера (Т03.09), ссылка без почты (Т03.13), письмо с ключом из настроек (Т01.13, Т01.14),
// ключ не уходит на экран, лишнее поле настроек — отказ (Т01.19), страница приглашения (Э02).
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcceptInvitationResult,
  Auth,
  CreateInvitationResult,
  InvitationLookup,
  MailSettingsForSend,
  MailSettingsInput,
  People,
} from '@system/db';
import type { MailMessage, SendOptions, SmtpSettings } from '@system/mail';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { RULES } from './rate-limit.js';
import { createRoutes } from './routes.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const TOKEN = 'A'.repeat(43);
const MASTER_ID = '00000000-0000-4000-8000-000000000001';
const MASTER = { cookie: 'who=master' };
const USER = { cookie: 'who=user' };

function fakeAuth(): Auth & { signIns: string[] } {
  const signIns: string[] = [];
  return {
    signIns,
    handle: async () => new Response(null, { status: 404 }),
    hasMaster: async () => true,
    createMaster: async () => ({ ok: false, error: 'installed' }),
    installPending: async () => false,
    reissueInstallCode: async () => null,
    confirmInstallCode: async () => undefined,
    redeemRecoveryCode: async () => ({ ok: false }),
    setPasswordWithResetToken: async () => null,
    async currentUser(headers) {
      const who = headers.get('cookie');
      if (who === 'who=master') return { id: MASTER_ID, email: 'master@example.com', isMaster: true };
      if (who === 'who=user') return { id: '00000000-0000-4000-8000-000000000002', email: 'user@example.com', isMaster: false };
      return null;
    },
    loginProviders: async () => ({ google: false, microsoft: false }),
    loginSettings: async () => ({ totp: false, google: { clientId: '', hasSecret: false }, microsoft: { clientId: '', hasSecret: false } }),
    revokeRecoveryCode: async () => null,
    changeOwnPassword: async () => 'wrong-current',
    setTotpEnabled: async () => undefined,
    setProvider: async () => 'ok' as const,
    async signIn(email, password) {
      signIns.push(`${email} ${password}`);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'session=1; HttpOnly' } });
    },
  };
}

function fakePeople() {
  const calls: string[] = [];
  let mail: MailSettingsForSend | null = null;
  const saved: MailSettingsInput[] = [];
  const people: People = {
    list: async () => [{ id: MASTER_ID, email: 'master@example.com', isMaster: true, createdAt: new Date(0), role: { id: '00000000-0000-4000-8000-0000000000a1', builtin: 'master', name: 'Master' } }],
    pendingInvitations: async () => [
      { id: 'i1', email: 'guest@example.net', createdAt: new Date(0), expiresAt: new Date(7 * 86_400_000) },
    ],
    async createInvitation(email, invitedBy): Promise<CreateInvitationResult> {
      calls.push(`invite ${email} by ${invitedBy.id}`);
      if (email === 'master@example.com') return { ok: false, error: 'exists' };
      if (!email.includes('@')) return { ok: false, error: 'bad-email' };
      return { ok: true, token: TOKEN, email: email.toLowerCase(), expiresAt: new Date(0) };
    },
    async lookupInvitation(token): Promise<InvitationLookup> {
      if (token === TOKEN) return { state: 'valid', email: 'guest@example.net' };
      if (token === 'U'.repeat(43)) return { state: 'used' };
      if (token === 'R'.repeat(43)) return { state: 'revoked' };
      if (token === 'E'.repeat(43)) return { state: 'expired' };
      return { state: 'unknown' };
    },
    async acceptInvitation(token, password): Promise<AcceptInvitationResult> {
      calls.push('accept');
      if (password.length < 12) return { ok: false, error: 'bad-password' };
      return token === TOKEN ? { ok: true, userId: 'u', email: 'guest@example.net' } : { ok: false, error: 'invalid' };
    },
    async mailSettings() {
      if (mail === null) return null;
      const { key, ...rest } = mail;
      return { ...rest, hasKey: key !== '' };
    },
    mailSettingsForSend: async () => mail,
    async saveMailSettings(input) {
      saved.push(input);
      const key = input.key !== undefined && input.key !== '' ? input.key : (mail?.key ?? '');
      mail = { host: input.host, port: input.port, user: input.user, from: input.from, ca: input.ca, key };
    },
  };
  return {
    people,
    calls,
    saved,
    setMail(m: MailSettingsForSend | null) {
      mail = m;
    },
  };
}

type Sent = { settings: SmtpSettings; message: MailMessage; options: SendOptions };

describe('адреса людей, приглашений и почты', () => {
  let server: Server;
  let base: string;
  let webRoot: string;
  let auth: ReturnType<typeof fakeAuth>;
  let fake: ReturnType<typeof fakePeople>;
  let sent: Sent[];
  let sendError: Error | null;

  beforeAll(async () => {
    webRoot = await mkdtemp(join(tmpdir(), 'web-'));
    await writeFile(join(webRoot, 'index.html'), '<!DOCTYPE html><div id="root"></div>');
  });
  afterAll(async () => {
    await rm(webRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    auth = fakeAuth();
    fake = fakePeople();
    sent = [];
    sendError = null;
    const send = async (settings: SmtpSettings, message: MailMessage, options: SendOptions = {}) => {
      if (sendError) throw sendError;
      sent.push({ settings, message, options });
    };
    server = createServer(createHandler(SHA, async () => true, createRoutes({ auth, people: fake.people, webRoot, send })));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => send('POST', path, body, headers);

  const mailSettings: MailSettingsForSend = { host: 'smtp.example.com', port: 587, user: 'robot', key: 'secret-key-1', from: 'system@example.com', ca: '' };

  it('список людей — только Мастеру: не вошёл 401, без права 403 (Т03.09)', async () => {
    expect((await fetch(`${base}/api/people`)).status).toBe(401);
    expect((await fetch(`${base}/api/people`, { headers: USER })).status).toBe(403);
    const ok = await fetch(`${base}/api/people`, { headers: MASTER });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      people: [{ id: MASTER_ID, email: 'master@example.com', isMaster: true, role: { id: '00000000-0000-4000-8000-0000000000a1', builtin: 'master', name: 'Master' } }],
      invitations: [{ id: 'i1', email: 'guest@example.net', expiresAt: new Date(7 * 86_400_000).toISOString() }],
    });
  });

  it('пригласить без права — 403, приглашение не создаётся (Т03.09)', async () => {
    expect((await post('/api/people/invite', { email: 'guest@example.net' }, USER)).status).toBe(403);
    expect((await post('/api/people/invite', { email: 'guest@example.net' })).status).toBe(401);
    expect(fake.calls).toEqual([]);
  });

  it('почта не подключена — Мастер получает ссылку /invite/<код> (Т03.13)', async () => {
    const res = await post('/api/people/invite', { email: 'Guest@Example.net' }, { ...MASTER, 'x-forwarded-proto': 'https', origin: base.replace('http:', 'https:') });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ sent: false, link: `${base.replace('http:', 'https:')}/invite/${TOKEN}` });
    expect(fake.calls).toEqual([`invite Guest@Example.net by ${MASTER_ID}`]);
    expect(sent).toEqual([]);
  });

  it('почта подключена — письмо уходит с именем и ключом из настроек, ссылки в ответе нет (Т01.13)', async () => {
    fake.setMail(mailSettings);
    const res = await post('/api/people/invite', { email: 'guest@example.net', language: 'uk' }, MASTER);
    expect(res.status).toBe(201);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ sent: true });
    expect(body).not.toContain(TOKEN);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.settings).toEqual({ host: 'smtp.example.com', port: 587, from: 'system@example.com', user: 'robot', key: 'secret-key-1' });
    expect(sent[0]?.options).toEqual({});
    expect(sent[0]?.message.to).toBe('guest@example.net');
    expect(sent[0]?.message.subject).toBe('Запрошення до Системи');
    expect(sent[0]?.message.text).toContain(`/invite/${TOKEN}`);
  });

  it('язык письма по умолчанию английский; сертификат сервера уходит в соединение как ca (Т01.19); без имени ключ не шлётся', async () => {
    fake.setMail({ ...mailSettings, user: '', ca: 'PEM' });
    await post('/api/people/invite', { email: 'guest@example.net' }, MASTER);
    expect(sent[0]?.message.subject).toBe('Invitation to the System');
    expect(sent[0]?.options).toEqual({ ca: 'PEM' });
    expect(sent[0]?.settings).toEqual({ host: 'smtp.example.com', port: 587, from: 'system@example.com' });
  });

  it('письмо не ушло — 502 с причиной, без кода ссылки', async () => {
    fake.setMail(mailSettings);
    sendError = new Error('сервер не предлагает шифрование (STARTTLS): имя и ключ не отправлены');
    const res = await post('/api/people/invite', { email: 'guest@example.net' }, MASTER);
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ error: 'mail-failed', detail: sendError.message });
    expect(body).not.toContain(TOKEN);
    expect(body).not.toContain('secret-key-1');
  });

  it('кривой адрес — 400; адрес уже среди людей — 409; чужой Origin — 403; не JSON — 415', async () => {
    expect((await post('/api/people/invite', { email: 'nope' }, MASTER)).status).toBe(400);
    expect((await post('/api/people/invite', { email: 'master@example.com' }, MASTER)).status).toBe(409);
    expect((await post('/api/people/invite', { email: 'g@example.net' }, { ...MASTER, origin: 'https://evil.example' })).status).toBe(403);
    const form = await fetch(`${base}/api/people/invite`, { method: 'POST', headers: { ...MASTER, origin: base, 'content-type': 'text/plain' }, body: '{}' });
    expect(form.status).toBe(415);
  });

  it('страница приглашения отдаёт интерфейс; чужие пути под /invite/ — нет (Э02)', async () => {
    const page = await fetch(`${base}/invite/${TOKEN}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('id="root"');
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect((await fetch(`${base}/invite/`)).status).toBe(404);
    expect((await fetch(`${base}/invite/a/b`)).status).toBe(404);
  });

  it('проверка ссылки: действующая — адрес; нет такой, использована, погашена, просрочена — один и тот же ответ', async () => {
    expect(await (await post('/api/invite/check', { token: TOKEN })).json()).toEqual({ valid: true, email: 'guest@example.net' });
    const answers = new Set<string>();
    for (const token of ['B'.repeat(43), 'U'.repeat(43), 'R'.repeat(43), 'E'.repeat(43)]) {
      const res = await post('/api/invite/check', { token });
      answers.add(`${res.status} ${await res.text()}`);
    }
    expect([...answers]).toEqual(['200 {"valid":false}']);
  });

  it('приглашения упираются в предел частоты на приглашающего', async () => {
    for (let i = 0; i < RULES.invite.max; i++) {
      expect((await post('/api/people/invite', { email: `g${i}@example.net` }, MASTER)).status).toBe(201);
    }
    const over = await post('/api/people/invite', { email: 'over@example.net' }, MASTER);
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(fake.calls).toHaveLength(RULES.invite.max);
  });

  it('принятие: пароль задан — человек входит (cookie сессии); неверная ссылка — 400; короткий пароль — 400', async () => {
    const ok = await post('/api/invite/accept', { token: TOKEN, password: 'p'.repeat(16) });
    expect(ok.status).toBe(200);
    expect(ok.headers.getSetCookie()).toEqual(['session=1; HttpOnly']);
    expect(auth.signIns).toEqual([`guest@example.net ${'p'.repeat(16)}`]);
    expect(await (await post('/api/invite/accept', { token: 'B'.repeat(43), password: 'p'.repeat(16) })).json()).toEqual({ error: 'invalid' });
    expect((await post('/api/invite/accept', { token: TOKEN, password: 'short' })).status).toBe(400);
    expect(auth.signIns).toHaveLength(1);
  });

  it('перебор ссылок упирается в предел частоты', async () => {
    for (let i = 0; i < RULES.inviteLink.max; i++) expect((await post('/api/invite/check', { token: 'x' })).status).toBe(200);
    expect((await post('/api/invite/check', { token: TOKEN })).status).toBe(429);
    expect((await post('/api/invite/accept', { token: TOKEN, password: 'p'.repeat(16) })).status).toBe(429);
  });

  it('настройки почты — только Мастеру; ключ на экран не отдаётся (Т01.14, Т01.15)', async () => {
    expect((await fetch(`${base}/api/mail`, { headers: USER })).status).toBe(403);
    expect((await send('PUT', '/api/mail', mailSettings, USER)).status).toBe(403);
    expect(await (await fetch(`${base}/api/mail`, { headers: MASTER })).json()).toEqual({ settings: null });
    const put = await send('PUT', '/api/mail', mailSettings, MASTER);
    expect(put.status).toBe(200);
    const body = await put.text();
    expect(body).not.toContain('secret-key-1');
    const got = await (await fetch(`${base}/api/mail`, { headers: MASTER })).text();
    expect(got).not.toContain('secret-key-1');
    expect(JSON.parse(got)).toEqual({
      settings: { host: 'smtp.example.com', port: 587, user: 'robot', from: 'system@example.com', ca: '', hasKey: true },
    });
  });

  it('замена одного ключа: прочие поля прежние, новый ключ идёт в следующее письмо (Т01.14)', async () => {
    await send('PUT', '/api/mail', mailSettings, MASTER);
    await send('PUT', '/api/mail', { ...mailSettings, key: '' }, MASTER);
    expect(fake.saved.at(-1)?.key).toBe('');
    await send('PUT', '/api/mail', { ...mailSettings, key: 'secret-key-2' }, MASTER);
    await post('/api/people/invite', { email: 'guest@example.net' }, MASTER);
    expect(sent[0]?.settings.key).toBe('secret-key-2');
  });

  it('выключателя проверки сертификата нет: лишнее поле — 400 (Т01.19); имя без ключа при пустом хранилище — 400', async () => {
    const res = await send('PUT', '/api/mail', { ...mailSettings, rejectUnauthorized: false }, MASTER);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'unknown-field' });
    expect((await send('PUT', '/api/mail', { ...mailSettings, key: '' }, MASTER)).status).toBe(400);
    expect((await send('PUT', '/api/mail', { ...mailSettings, ca: 'not a pem' }, MASTER)).status).toBe(400);
    expect(fake.saved).toEqual([]);
  });
});
