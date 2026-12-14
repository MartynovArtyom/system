// Интеграционные тесты журнала на настоящем PostgreSQL (карточка 2.2; Н.10, Т13.01–Т13.04, Т13.10, Т11.03).
// Н.10 принимается этим тестом (решение тимлида в #74, 7680642754, и в #76, 7680642924): учётная запись
// приложения в базе журнала получает отказ хранилища на UPDATE, DELETE и TRUNCATE по каждой таблице журнала,
// которую она видит; владелец таблицы — тоже (триггер). Адрес сервера — TEST_DATABASE_URL, как у шва (1.1).
// Свои базы и своя учётная запись: другие файлы тестов идут параллельно.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Значение есть — или тест падает с понятным текстом. */
function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`нет: ${what}`);
  return value;
}
import {
  JournalForbiddenError,
  openDatabase,
  type Auth,
  type Database,
  type Journal,
  type JournalEntry,
} from './index.js';
import { openJournalStore, withAccount, withDatabase } from './journal.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const MAIN_DB = 'system_journal_it_main';
const JOURNAL_DB = 'system_journal_it';
const APP_ROLE = 'system_journal_it_app';
const WEAK_ROLE = 'system_journal_it_weak';
const quiet = () => undefined;
const mainUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${MAIN_DB}`;
  return u.toString();
};

/** Ждём отказ хранилища: нет права (42501) — ровно та ошибка, которую дают и права роли, и триггер. */
async function expectRefused(client: pg.Client, sql: string, what: string): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(sql);
    throw new Error(`${what}: хранилище не отказало`);
  } catch (err) {
    expect((err as { code?: string }).code, `${what}: ${(err as Error).message}`).toBe('42501');
  } finally {
    await client.query('ROLLBACK');
  }
}

describe.skipIf(url === '')('журнал на настоящем PostgreSQL', () => {
  const server = new pg.Client({ connectionString: url });
  let db: Database;
  let journal: Journal;
  let auth: Auth;
  let masterId: string;

  async function dropAll(): Promise<void> {
    await server.query(`DROP DATABASE IF EXISTS ${JOURNAL_DB} WITH (FORCE)`);
    await server.query(`DROP DATABASE IF EXISTS ${MAIN_DB} WITH (FORCE)`);
    await server.query(`DROP DATABASE IF EXISTS ${JOURNAL_DB}_weak WITH (FORCE)`);
    await server.query(`DROP ROLE IF EXISTS ${APP_ROLE}`);
    await server.query(`DROP ROLE IF EXISTS ${WEAK_ROLE}`);
  }

  beforeAll(async () => {
    await server.connect();
    await dropAll();
    await server.query(`CREATE DATABASE ${MAIN_DB}`);
    db = openDatabase({ connectionString: mainUrl() }, { log: quiet });
    await db.migrate();
    journal = await db.openJournal({ database: JOURNAL_DB, appRole: APP_ROLE });
    auth = await db.openAuth(journal);
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    masterId = r.userId;
  });
  afterAll(async () => {
    await journal?.close();
    await db?.close();
    await dropAll();
    await server.end();
  });

  /** Подключение к базе журнала учётной записью приложения (пароль — из основной базы). */
  async function appClient(): Promise<pg.Client> {
    const main = new pg.Client({ connectionString: mainUrl() });
    await main.connect();
    const r = await main.query<{ value: string }>(`SELECT "value" FROM "system_secret" WHERE "name" = 'journal-app'`);
    await main.end();
    const cfg = withAccount({ connectionString: url }, JOURNAL_DB, APP_ROLE, must(r.rows[0], 'пароль журнала').value) as { connectionString: string };
    const client = new pg.Client({ connectionString: cfg.connectionString });
    await client.connect();
    return client;
  }

  async function ownerClient(): Promise<pg.Client> {
    const cfg = withDatabase({ connectionString: url }, JOURNAL_DB) as { connectionString: string };
    const client = new pg.Client({ connectionString: cfg.connectionString });
    await client.connect();
    return client;
  }

  it('база журнала отдельная: в основной базе таблицы журнала нет', async () => {
    const main = new pg.Client({ connectionString: mainUrl() });
    await main.connect();
    try {
      const r = await main.query(`SELECT to_regclass('journal_entry') AS t`);
      expect(r.rows[0].t).toBeNull();
    } finally {
      await main.end();
    }
    expect((await server.query('SELECT 1 FROM pg_database WHERE datname = $1', [JOURNAL_DB])).rowCount).toBe(1);
  });

  it('установка записана: человек, вид, когда, что изменилось (Т13.18, Т13.04, Т13.01)', async () => {
    const page = await journal.list({ id: masterId }, { action: 'install.completed' });
    expect(page.entries).toHaveLength(1);
    const e = must(page.entries[0], 'запись установки');
    expect(e.who).toBe('master@example.com');
    expect(e.whoId).toBe(masterId);
    expect(e.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(e.when))).toBe(false);
    expect(Object.keys(e.change).length).toBeGreaterThan(0);
    // Данные, а не фраза: поля и значения закрытого списка — кодами, введённая почта — как есть.
    expect(e.change).toEqual({ master: { before: null, after: 'master@example.com' }, installer: { before: 'open', after: 'closed' } });
  });

  it('Н.10: учётная запись приложения — отказ хранилища на UPDATE, DELETE и TRUNCATE по каждой видимой таблице', async () => {
    await journal.record({ action: 'auth.sign-in-failed', person: { id: null, label: 'n10@example.com' } });
    const app = await appClient();
    try {
      const tables = await app.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE'`,
      );
      expect(tables.rows.map((t) => t.table_name)).toContain('journal_entry');
      for (const { table_name: t } of tables.rows) {
        const col = await app.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position LIMIT 1`,
          [t],
        );
        const c = must(col.rows[0], `столбец ${t}`).column_name;
        await expectRefused(app, `UPDATE "${t}" SET "${c}" = "${c}"`, `UPDATE ${t}`);
        await expectRefused(app, `DELETE FROM "${t}"`, `DELETE ${t}`);
        await expectRefused(app, `TRUNCATE "${t}"`, `TRUNCATE ${t}`);
      }
      // Чтение и добавление — можно.
      expect((await app.query('SELECT 1 FROM journal_entry')).rowCount).toBeGreaterThan(0);
      // Учёт миграций журнала приложению не виден и не правится.
      await expectRefused(app, 'SELECT 1 FROM pgmigrations', 'чтение учёта миграций');
      await expectRefused(app, 'CREATE TABLE probe (id int)', 'создание таблицы');
    } finally {
      await app.end();
    }
  });

  it('Н.10: владелец таблицы тоже получает отказ — UPDATE, DELETE и TRUNCATE отклоняет триггер', async () => {
    const owner = await ownerClient();
    try {
      const before = await owner.query('SELECT id, at, action, person_label, change FROM journal_entry ORDER BY seq');
      expect(before.rowCount).toBeGreaterThan(0);
      await expectRefused(owner, `UPDATE journal_entry SET person_label = 'forged'`, 'UPDATE от владельца');
      await expectRefused(owner, 'DELETE FROM journal_entry', 'DELETE от владельца');
      await expectRefused(owner, 'TRUNCATE journal_entry', 'TRUNCATE от владельца');
      const after = await owner.query('SELECT id, at, action, person_label, change FROM journal_entry ORDER BY seq');
      expect(after.rows).toEqual(before.rows);
    } finally {
      await owner.end();
    }
  });

  it('чтение только Мастеру: другой человек и выдуманный id получают отказ (Т13.03, Т11.03)', async () => {
    const stranger = { id: '00000000-0000-4000-8000-000000000000' };
    await expect(journal.list(stranger)).rejects.toBeInstanceOf(JournalForbiddenError);
    const any = must((await journal.list({ id: masterId })).entries[0], 'запись');
    await expect(journal.get(stranger, any.id)).rejects.toBeInstanceOf(JournalForbiddenError);
    await expect(journal.list({ id: 'not-a-uuid' })).rejects.toBeInstanceOf(JournalForbiddenError);
    expect((await journal.get({ id: masterId }, any.id))?.id).toBe(any.id);
    expect(await journal.get({ id: masterId }, '00000000-0000-4000-8000-000000000000')).toBeNull();
    expect(await journal.get({ id: masterId }, 'bad')).toBeNull();
  });

  it('поиск и фильтры «кто», «что», «когда», постранично (Т13.03)', async () => {
    const t0 = new Date(Date.now() - 1000);
    await journal.record({ action: 'auth.sign-in-failed', person: { id: null, label: 'alice@example.com' } });
    await journal.record({ action: 'auth.sign-in-failed', person: { id: null, label: 'bob_100%@example.com' } });
    await journal.record({
      action: 'settings.changed',
      person: { id: masterId, label: 'master@example.com' },
      change: { defaultLanguage: { before: 'en', after: 'uk' } },
    });
    const m = { id: masterId };
    const whos = (es: JournalEntry[]): string[] => es.map((e) => e.who);

    expect(whos((await journal.list(m, { who: 'ALICE' })).entries)).toEqual(['alice@example.com']);
    // % и _ в строке поиска — буквально, а не шаблоном.
    expect(whos((await journal.list(m, { search: '100%' })).entries)).toEqual(['bob_100%@example.com']);
    expect((await journal.list(m, { search: 'uk' })).entries.map((e) => e.action)).toContain('settings.changed');
    const failed = (await journal.list(m, { action: 'auth.sign-in-failed' })).entries;
    expect(failed.every((e) => e.action === 'auth.sign-in-failed')).toBe(true);
    expect(failed.length).toBeGreaterThanOrEqual(2);
    // Новые сверху.
    expect(must(failed[0], 'запись').who).toBe('bob_100%@example.com');

    const past = await journal.list(m, { who: 'alice', from: new Date('2001-01-01'), to: new Date('2001-01-02') });
    expect(past.entries).toEqual([]);
    const now = await journal.list(m, { who: 'alice', from: t0, to: new Date(Date.now() + 60_000) });
    expect(now.total).toBe(1);

    const p1 = await journal.list(m, { pageSize: 2, page: 1 });
    const p2 = await journal.list(m, { pageSize: 2, page: 2 });
    expect(p1.entries).toHaveLength(2);
    expect(p1.total).toBe(p2.total);
    expect(p1.entries.map((e) => e.id)).not.toContain(p2.entries[0]?.id);
  });

  it('секреты в «было → стало» не пишутся, длинный текст обрезается', async () => {
    const { id } = await journal.record({
      action: 'settings.changed',
      person: { id: masterId, label: 'master@example.com' },
      change: { note: { after: 'x'.repeat(2000) }, smtpPassword: { before: 'old-secret', after: 'new-secret' }, host: { before: 'a', after: { apiKey: 'k-secret', port: 25 } } },
    });
    const e = await journal.get({ id: masterId }, id);
    const dump = JSON.stringify(e);
    expect(dump).not.toContain('secret');
    expect(String(e?.change['note']?.after).length).toBeLessThanOrEqual(501);
    expect(e?.change['host']).toEqual({ before: 'a', after: { apiKey: '[hidden]', port: 25 } });
  });

  it('повторный старт: журнал открывается снова, записи на месте, вторая учётная запись не заводится', async () => {
    const before = (await journal.list({ id: masterId })).total;
    const again = await db.openJournal({ database: JOURNAL_DB, appRole: APP_ROLE });
    try {
      expect((await again.list({ id: masterId })).total).toBe(before);
      expect(await again.isReady()).toBe(true);
    } finally {
      await again.close();
    }
    expect((await server.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_ROLE])).rowCount).toBe(1);
  });

  it('учётная запись приложения с правами суперпользователя — журнал не открывается', async () => {
    const pool = new pg.Pool({ connectionString: mainUrl() });
    try {
      const superUrl = (withDatabase({ connectionString: url }, JOURNAL_DB) as { connectionString: string }).connectionString;
      await expect(
        openJournalStore({ connectionString: mainUrl() }, pool, async () => true, { database: JOURNAL_DB, appConnectionString: superUrl }, quiet),
      ).rejects.toThrow(/суперпользователь или владелец/);
    } finally {
      await pool.end();
    }
  });

  it('нет базы журнала и нет прав создать её — понятная ошибка, журнал не открывается', async () => {
    await server.query(`CREATE ROLE ${WEAK_ROLE} LOGIN PASSWORD 'weak-pass-for-test'`);
    const weak = withAccount({ connectionString: url }, MAIN_DB, WEAK_ROLE, 'weak-pass-for-test');
    const pool = new pg.Pool({ connectionString: (weak as { connectionString: string }).connectionString });
    try {
      await expect(openJournalStore(weak, pool, async () => true, { database: `${JOURNAL_DB}_weak` }, quiet)).rejects.toThrow(
        /не хватает прав создать/,
      );
    } finally {
      await pool.end();
    }
  });

  it('база журнала недоступна — запись бросает, действие не проходит', async () => {
    const broken = await db.openJournal({ database: JOURNAL_DB, appRole: APP_ROLE });
    await broken.close();
    await expect(
      broken.record({ action: 'auth.sign-in-failed', person: { id: null, label: 'x@example.com' } }),
    ).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    expect(await broken.isReady()).toBe(false);
  });
});
