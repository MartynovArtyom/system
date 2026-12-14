// Интеграционные тесты приглашений и почтового сервиса на настоящем PostgreSQL (карточка 1.4):
// в базе только хеш ссылки, повторное приглашение гасит прежнее, одноразовость, срок, ключ почты за швом секретов.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAIL_KEY_SECRET, openDatabase, type Auth, type Database, type People } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGIN = 'http://system.test';
const PASSWORD = 'p'.repeat(16);
const quiet = () => undefined;

/** Своя база для этого файла: другие интеграционные тесты идут параллельно и пересоздают схему в своих. */
const OWN_DB = 'system_people_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

describe.skipIf(url === '')('приглашения и почта на настоящем PostgreSQL', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let auth: Auth;
  let people: People;
  let masterId: string;
  let master: { id: string; email: string };
  let journal: ReturnType<typeof memoryJournal>;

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
    people = db.openPeople(journal);
    const m = await auth.createMaster('master@example.com', PASSWORD);
    if (!m.ok) throw new Error('установщик не прошёл');
    masterId = m.userId;
    master = { id: masterId, email: 'master@example.com' };
    return async () => {
      await db.close();
    };
  });

  async function invite(email: string): Promise<string> {
    const r = await people.createInvitation(email, master);
    if (!r.ok) throw new Error(`приглашение не создано: ${r.error}`);
    return r.token;
  }

  it('в базе только хеш кода ссылки; запись с UUID; срок 7 дней', async () => {
    const r = await people.createInvitation('Guest@Gmail.com', master);
    if (!r.ok) throw new Error('приглашение не создано');
    expect(r.email).toBe('guest@gmail.com');
    const rows = await admin.query<{ id: string; tokenHash: string; createdAt: Date }>('SELECT * FROM "invitation"');
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.id).toMatch(UUID);
    expect(JSON.stringify(rows.rows)).not.toContain(r.token);
    expect(rows.rows[0]?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const created = rows.rows[0]?.createdAt.getTime() ?? 0;
    expect(r.expiresAt.getTime() - created).toBe(7 * 24 * 60 * 60 * 1000);
    expect(await people.lookupInvitation(r.token)).toEqual({ state: 'valid', email: 'guest@gmail.com' });
  });

  it('по ссылке человек задаёт пароль и входит; ссылка одноразовая (Т03.04, Т03.07)', async () => {
    const token = await invite('guest@gmail.com');
    expect(await people.acceptInvitation(token, 'short')).toEqual({ ok: false, error: 'bad-password' });
    // Короткий пароль ссылку не тратит.
    expect((await people.lookupInvitation(token)).state).toBe('valid');
    const ok = await people.acceptInvitation(token, PASSWORD);
    if (!ok.ok) throw new Error('приглашение не принято');
    expect(ok.userId).toMatch(UUID);
    const signIn = await auth.signIn('guest@gmail.com', PASSWORD, new Headers({ origin: ORIGIN }));
    expect(signIn.status).toBe(200);
    expect(await people.acceptInvitation(token, PASSWORD)).toEqual({ ok: false, error: 'invalid' });
    expect((await people.lookupInvitation(token)).state).toBe('used');
    const list = await people.list();
    expect(list.map((p) => [p.email, p.isMaster])).toEqual([
      ['master@example.com', true],
      ['guest@gmail.com', false],
    ]);
    expect(await people.pendingInvitations()).toEqual([]);
  });

  it('два одновременных принятия одной ссылки: учётка одна', async () => {
    const token = await invite('guest@gmail.com');
    const results = await Promise.all([1, 2, 3].map(() => people.acceptInvitation(token, PASSWORD)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await admin.query(`SELECT 1 FROM "user" WHERE "email" = 'guest@gmail.com'`)).rowCount).toBe(1);
  });

  it('повторное приглашение на тот же адрес гасит прежнюю ссылку', async () => {
    const first = await invite('guest@gmail.com');
    const second = await invite('GUEST@gmail.com');
    expect((await people.lookupInvitation(first)).state).toBe('revoked');
    expect(await people.acceptInvitation(first, PASSWORD)).toEqual({ ok: false, error: 'invalid' });
    expect((await people.acceptInvitation(second, PASSWORD)).ok).toBe(true);
  });

  it('одновременные приглашения на один адрес: действующая ссылка одна', async () => {
    await Promise.all([1, 2, 3, 4].map(() => invite('guest@gmail.com')));
    expect((await people.pendingInvitations()).map((p) => p.email)).toEqual(['guest@gmail.com']);
  });

  it('просроченная ссылка не работает', async () => {
    const token = await invite('guest@gmail.com');
    await admin.query(`UPDATE "invitation" SET "createdAt" = now() - interval '7 days 1 second'`);
    expect((await people.lookupInvitation(token)).state).toBe('expired');
    expect(await people.acceptInvitation(token, PASSWORD)).toEqual({ ok: false, error: 'invalid' });
    expect(await people.pendingInvitations()).toEqual([]);
    expect((await admin.query(`SELECT 1 FROM "user" WHERE "email" = 'guest@gmail.com'`)).rowCount).toBe(0);
  });

  it('выдуманная или испорченная ссылка — unknown/invalid', async () => {
    const token = await invite('guest@gmail.com');
    const forged = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
    expect(await people.lookupInvitation(forged)).toEqual({ state: 'unknown' });
    expect(await people.lookupInvitation('../../etc')).toEqual({ state: 'unknown' });
    expect(await people.acceptInvitation(forged, PASSWORD)).toEqual({ ok: false, error: 'invalid' });
  });

  it('журнал: приглашение создано (кто пригласил, кого) и принято (кто принял); ссылка и пароль не пишутся (карточка 2.2)', async () => {
    const first = await invite('guest@example.net');
    const token = await invite('guest@example.net');
    const accepted = await people.acceptInvitation(token, PASSWORD);
    if (!accepted.ok) throw new Error('приглашение не принято');
    const created = journal.records.filter((r) => r.action === 'invite.created');
    expect(created).toHaveLength(2);
    expect(created[0]?.person).toEqual({ id: masterId, label: 'master@example.com' });
    expect(created[0]?.change).toEqual({ invitee: { after: 'guest@example.net' }, invitation: { before: 'none', after: 'valid' } });
    expect(created[1]?.change?.['previous-invitation']).toEqual({ before: 'valid', after: 'revoked' });
    const acc = journal.records.filter((r) => r.action === 'invite.accepted');
    expect(acc).toHaveLength(1);
    expect(acc[0]?.person).toEqual({ id: accepted.userId, label: 'guest@example.net' });
    const dump = JSON.stringify(journal.records);
    expect(dump).not.toContain(first);
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(PASSWORD);
  });

  it('журнал недоступен — приглашения нет и человек не заводится (карточка 2.2)', async () => {
    journal.down = true;
    await expect(people.createInvitation('nobody@example.net', master)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    expect((await admin.query('SELECT 1 FROM "invitation"')).rowCount).toBe(0);
    journal.down = false;
    const token = await invite('late@example.net');
    journal.down = true;
    await expect(people.acceptInvitation(token, PASSWORD)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    journal.down = false;
    expect((await admin.query(`SELECT 1 FROM "user" WHERE "email" = 'late@example.net'`)).rowCount).toBe(0);
    expect((await people.lookupInvitation(token)).state).toBe('valid');
  });

  it('журнал: настройки почты — только изменённые поля, ключ без значения, без изменений записи нет (карточка 2.2)', async () => {
    const settings = () => journal.records.filter((r) => r.action === 'settings.changed');
    await people.saveMailSettings({ host: 'a.example.com', port: 465, user: 'u', from: 's@example.com', ca: '', key: 'secret-k1' }, master);
    await people.saveMailSettings({ host: 'a.example.com', port: 587, user: 'u', from: 's@example.com', ca: 'PEM', key: '' }, master);
    await people.saveMailSettings({ host: 'a.example.com', port: 587, user: 'u', from: 's@example.com', ca: 'PEM', key: '' }, master);
    expect(settings()).toHaveLength(2);
    expect(settings()[0]?.change).toEqual({
      'mail-host': { before: null, after: 'a.example.com' },
      'mail-port': { before: null, after: 465 },
      'mail-user': { before: null, after: 'u' },
      'mail-from': { before: null, after: 's@example.com' },
      'mail-key': { before: 'none', after: 'replaced' },
    });
    expect(settings()[1]?.change).toEqual({ 'mail-port': { before: 465, after: 587 }, 'mail-certificate': { before: 'none', after: 'set' } });
    expect(settings().every((r) => r.person.label === 'master@example.com' && r.object?.id === 'mail')).toBe(true);
    expect(JSON.stringify(journal.records)).not.toContain('secret-k1');
  });

  it('адрес, который уже есть среди людей, не приглашается; кривой адрес — отказ', async () => {
    expect(await people.createInvitation('Master@Example.com', master)).toEqual({ ok: false, error: 'exists' });
    expect(await people.createInvitation('no-at-sign', master)).toEqual({ ok: false, error: 'bad-email' });
  });

  it('почта: пока не подключена — null; ключ хранится за швом секретов и не отдаётся на экран (Т01.13, Т01.15)', async () => {
    expect(await people.mailSettings()).toBeNull();
    expect(await people.mailSettingsForSend()).toBeNull();
    await people.saveMailSettings({ host: 'smtp.example.com', port: 587, user: 'robot', from: 'system@example.com', ca: '', key: 'k-1' }, master);
    const view = await people.mailSettings();
    expect(view).toEqual({ host: 'smtp.example.com', port: 587, user: 'robot', from: 'system@example.com', ca: '', hasKey: true });
    expect(JSON.stringify(view)).not.toContain('k-1');
    expect(JSON.stringify((await admin.query('SELECT * FROM "mail_settings"')).rows)).not.toContain('k-1');
    const secret = await admin.query<{ value: string }>('SELECT "value" FROM "system_secret" WHERE "name" = $1', [MAIL_KEY_SECRET]);
    expect(secret.rows[0]?.value).toBe('k-1');
    expect((await people.mailSettingsForSend())?.key).toBe('k-1');
  });

  it('почта: пустой ключ оставляет прежний, новый ключ заменяет его сразу (Т01.14)', async () => {
    await people.saveMailSettings({ host: 'a.example.com', port: 465, user: 'u', from: 's@example.com', ca: '', key: 'old' }, master);
    await people.saveMailSettings({ host: 'b.example.com', port: 587, user: 'u2', from: 's2@example.com', ca: 'PEM', key: '' }, master);
    expect(await people.mailSettingsForSend()).toEqual({
      host: 'b.example.com',
      port: 587,
      user: 'u2',
      from: 's2@example.com',
      ca: 'PEM',
      key: 'old',
    });
    await people.saveMailSettings({ host: 'b.example.com', port: 587, user: 'u2', from: 's2@example.com', ca: 'PEM', key: 'new' }, master);
    expect((await people.mailSettingsForSend())?.key).toBe('new');
    expect((await admin.query('SELECT 1 FROM "mail_settings"')).rowCount).toBe(1);
  });
});
