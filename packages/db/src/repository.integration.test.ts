// Подключение репозитория (карточка 7.1; #633 8148207572, 8148262653, 8148289720) на настоящем PostgreSQL. Хранилища ключей
// здесь нет вовсе: ключ GitHub открывается без него, иначе после перезагрузки агент не прочёл бы код.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database, type Repository, type RepositoryInput } from './index.js';
import { createRepository, openAccess, sealAccess } from './repository.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}
const OWN_DB = 'system_repository_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const KEY = `test_${randomBytes(20).toString('hex')}`;
const PASSWORD = randomBytes(16).toString('hex');

describe('шифротекст ключа репозитория', () => {
  const k = randomBytes(32);
  const sealed = sealAccess(k, 'key', 'acme', 'system', KEY);

  it('открывается только там, где закрыт', () => {
    expect(openAccess(k, 'key', 'acme', 'system', sealed)).toBe(KEY);
    expect(openAccess(randomBytes(32), 'key', 'acme', 'system', sealed)).toBeNull();
    expect(openAccess(k, 'key', 'acme', 'other', sealed)).toBeNull();
    expect(openAccess(k, 'app', 'acme', 'system', sealed)).toBeNull();
  });

  it('переставленная отметка, подмена и обрезок — отказ; каждый раз новое начало', () => {
    const marked = Buffer.from(sealed);
    marked.write('f1', 0, 'latin1');
    expect(openAccess(k, 'key', 'acme', 'system', marked)).toBeNull();
    const flipped = Buffer.from(sealed);
    flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 1;
    expect(openAccess(k, 'key', 'acme', 'system', flipped)).toBeNull();
    for (const n of [0, 2, 20, 30]) expect(openAccess(k, 'key', 'acme', 'system', sealed.subarray(0, n))).toBeNull();
    const again = sealAccess(k, 'key', 'acme', 'system', KEY);
    expect(again.subarray(2, 14).equals(sealed.subarray(2, 14))).toBe(false);
  });
});

describe.skipIf(url === '')('подключение репозитория на настоящем PostgreSQL (7.1)', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let pool: pg.Pool;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let repo: Repository;
  let MASTER = { id: '', email: 'master@example.invalid' };
  let ANNA = { id: '', email: 'anna@example.invalid' };
  const INPUT: RepositoryInput = { owner: 'acme', name: 'system', key: KEY, keyExpiresAt: null, oldKind: false, public: true, state: 'connected', missingRights: [] };
  /** Тот же сервер базы, но пароль свой: ключ сервера выводится из него. */
  const withPassword = (password: string): Repository => createRepository(pool, journal, { host: '', port: 0, user: '', database: '', password });
  const rows = async () => (await admin.query('SELECT * FROM "repository"')).rows as Record<string, unknown>[];

  async function user(email: string): Promise<{ id: string; email: string }> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id as string, email };
  }

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    pool = new pg.Pool({ connectionString: ownUrl() });
    db = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    await db.migrate();
    MASTER = await user(MASTER.email);
    ANNA = await user(ANNA.email);
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [MASTER.id]);
  }, 120_000);

  beforeEach(async () => {
    await admin.query('DELETE FROM "repository"');
    await admin.query('UPDATE "installation" SET "masterUserId" = $1', [MASTER.id]);
    journal = memoryJournal();
    repo = withPassword(PASSWORD);
  });

  afterAll(async () => {
    await db?.close();
    await pool?.end();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  it('записан: открывается новым запуском сервера; в базе и журнале нет ни ключа, ни пароля', async () => {
    expect(await repo.save(MASTER, INPUT)).toBe(true);
    expect(await withPassword(PASSWORD).access()).toMatchObject({ ok: true, value: { owner: 'acme', name: 'system', token: KEY, ownerId: MASTER.id } });
    const all = JSON.stringify(await rows()) + ((await rows())[0]?.['keySealed'] as Buffer).toString('latin1') + JSON.stringify(journal.records);
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(PASSWORD);
    expect(await repo.view(MASTER)).toMatchObject({ kind: 'key', keyLast4: KEY.slice(-4), readable: true, state: 'connected' });
  });

  it('другой пароль базы: ключ не открывается, остальное видно', async () => {
    await repo.save(MASTER, INPUT);
    const other = withPassword('другой');
    expect(await other.access()).toEqual({ ok: false, error: 'reconnect' });
    expect(await other.view(MASTER)).toMatchObject({ owner: 'acme', readable: false });
  });

  it('у базы нет пароля: ключ не записывается, прежний не открывается', async () => {
    await repo.save(MASTER, INPUT);
    for (const bare of [withPassword(''), db.openRepository(journal)]) {
      expect(await bare.access()).toEqual({ ok: false, error: 'reconnect' });
      await expect(bare.save(MASTER, INPUT)).rejects.toThrow('нет пароля');
    }
    expect(await repo.access()).toMatchObject({ ok: true });
  });

  it('строка, переставленная к другому репозиторию прямо в базе, не открывается', async () => {
    await repo.save(MASTER, INPUT);
    await admin.query(`UPDATE "repository" SET "name" = 'other'`);
    expect(await repo.access()).toEqual({ ok: false, error: 'reconnect' });
  });

  it('только Мастер: чужой не видит, не пишет и не стирает', async () => {
    expect(await repo.save(ANNA, INPUT)).toBe(false);
    expect(await rows()).toEqual([]);
    await repo.save(MASTER, INPUT);
    expect(await repo.view(ANNA)).toBeNull();
    expect(await repo.remove(ANNA)).toBe(false);
    expect(await rows()).toHaveLength(1);
  });

  it('Мастер сменился: первое же обращение стирает подключение и пишет в журнал', async () => {
    await repo.save(MASTER, INPUT);
    await admin.query('UPDATE "installation" SET "masterUserId" = $1', [ANNA.id]);
    expect(await repo.view(ANNA)).toBeNull();
    expect(await repo.access()).toEqual({ ok: false, error: 'none' });
    expect(await rows()).toEqual([]);
    expect(journal.records.at(-1)).toMatchObject({ action: 'repository.disconnected', via: { kind: 'system' }, change: { repository: { before: 'acme/system' } } });
  });

  it('журнал: подключён, ключ заменён, другой репозиторий, отключён; строка одна', async () => {
    await repo.save(MASTER, INPUT);
    await repo.save(MASTER, { ...INPUT, key: `${KEY}new` });
    await repo.save(MASTER, { ...INPUT, name: 'fork' });
    expect(await rows()).toHaveLength(1);
    expect(await repo.remove(MASTER)).toBe(true);
    expect(await repo.remove(MASTER)).toBe(true);
    expect(await repo.access()).toEqual({ ok: false, error: 'none' });
    expect(journal.records.map((e) => [e.action, e.change])).toEqual([
      ['repository.connected', { repository: { after: 'acme/system' } }],
      ['repository.key-replaced', { repository: { before: 'acme/system', after: 'acme/system' } }],
      ['repository.connected', { repository: { before: 'acme/system', after: 'acme/fork' } }],
      ['repository.disconnected', { repository: { before: 'acme/fork' } }],
    ]);
  });

  it('журнал недоступен — ключ не записан и не стёрт', async () => {
    const broken = createRepository(pool, { ...journal, record: async () => { throw new Error('журнал'); } }, { host: '', port: 0, user: '', database: '', password: PASSWORD });
    await expect(broken.save(MASTER, INPUT)).rejects.toThrow();
    expect(await rows()).toEqual([]);
    await repo.save(MASTER, INPUT);
    await expect(broken.remove(MASTER)).rejects.toThrow();
    expect(await rows()).toHaveLength(1);
  });

  it('срок и отказ GitHub: ключ не выдаётся, для новой проверки — выдаётся', async () => {
    await repo.save(MASTER, { ...INPUT, keyExpiresAt: new Date(Date.now() - 1000) });
    expect(await repo.access()).toEqual({ ok: false, error: 'expired' });
    expect(await repo.access(true)).toMatchObject({ ok: true });
  });

  it('итог проверки прежнего ключа новому не достаётся', async () => {
    await repo.save(MASTER, INPUT);
    const old = await repo.access();
    await repo.save(MASTER, { ...INPUT, key: `${KEY}new` });
    if (!old.ok) throw new Error('нет доступа');
    await repo.noteCheck(old.value.stamp, { state: 'expired', missingRights: [] });
    expect(await repo.view(MASTER)).toMatchObject({ state: 'connected' });
    const now = await repo.access();
    if (!now.ok) throw new Error('нет доступа');
    await repo.noteCheck(now.value.stamp, { state: 'missing-rights', missingRights: ['issues'] });
    expect(await repo.view(MASTER)).toMatchObject({ state: 'missing-rights', missingRights: ['issues'], public: true });
  });
});
