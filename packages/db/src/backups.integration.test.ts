// Интеграционные тесты резервных копий на настоящем PostgreSQL (карточка 2.5, #130 «Готово, когда»):
// копия и подъём на пустой базе дают те же данные; отказ restore на непустой базе без --force и при работающем
// сервере; копия прежней версии поднимается на новой и догоняется миграциями; место копий — только Мастер,
// секрет наружу не отдаётся, смена места и итог копии — в журнале. pg_dump и pg_restore — версии базы (pg-tools.test.ts).
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BACKUP_SECRET, RestoreRefusedError, restoreDatabase } from './backups.js';
import { DEFAULT_MIGRATIONS_DIR, openDatabase, type Database } from './index.js';
import { memoryJournal } from './memory-journal.test.js';
import { ensurePgTools } from './pg-tools.test.js';
import type { PgTools } from './backups.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const quiet = () => undefined;
const PASSWORD = 'p'.repeat(16);
const SOURCE = 'system_backup_src_test';
const TARGET = 'system_backup_dst_test';
const urlOf = (db: string): string => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};

/**
 * Предел каждого теста копий (карточка 2.11, #142). Тест поднимает установку (все миграции и Мастер с
 * хешированием пароля), снимает копию pg_dump и поднимает её pg_restore; без местных инструментов версии базы
 * каждый из них — отдельный docker run. Шёл до 2,1 с при сборке рядом и упирался в общий предел 5 с при полной
 * загрузке машины. 60 с — запас больше 10 раз именно на эти тяжёлые шаги.
 */
const BACKUP_TEST_TIMEOUT_MS = 60_000;

describe.skipIf(url === '')('резервные копии на настоящем PostgreSQL', { timeout: BACKUP_TEST_TIMEOUT_MS }, () => {
  const server = new pg.Client({ connectionString: url });
  let work: string;
  /** pg_dump и pg_restore версии базы — параметром, не окружением (карточка 2.16). */
  let pgTools: PgTools;

  async function fresh(name: string): Promise<void> {
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${name}`);
  }

  async function withDb<T>(name: string, fn: (db: Database) => Promise<T>, options: Parameters<typeof openDatabase>[1] = {}): Promise<T> {
    const db = openDatabase({ connectionString: urlOf(name) }, { log: quiet, pgTools, ...options });
    try {
      return await fn(db);
    } finally {
      await db.close();
    }
  }

  async function count(name: string, sql: string): Promise<number> {
    const c = new pg.Client({ connectionString: urlOf(name) });
    await c.connect();
    try {
      const r = await c.query<{ n: string }>(sql);
      return Number(r.rows[0]?.n ?? 0);
    } finally {
      await c.end();
    }
  }

  /** Источник: установка с Мастером и вторым человеком, снятая копия в файл. */
  async function sourceWithDump(file: string, migrationsDir?: string): Promise<{ masterId: string }> {
    await fresh(SOURCE);
    return withDb(
      SOURCE,
      async (db) => {
        await db.migrate();
        const auth = await db.openAuth(memoryJournal());
        const m = await auth.createMaster('master@example.com', PASSWORD);
        if (!m.ok) throw new Error('установщик не прошёл');
        await db.openBackups(memoryJournal()).dump(file);
        return { masterId: m.userId };
      },
      migrationsDir ? { migrationsDir } : {},
    );
  }

  beforeAll(async () => {
    await server.connect();
    work = await mkdtemp(join(tmpdir(), 'system-backup-test-'));
    // pg_dump/pg_restore той же основной версии, что база (#130 7707705218): иначе — из образа базы через docker.
    pgTools = (await ensurePgTools(url, work)).tools;
  }, 360_000);
  afterAll(async () => {
    await server.query(`DROP DATABASE IF EXISTS ${SOURCE} WITH (FORCE)`);
    await server.query(`DROP DATABASE IF EXISTS ${TARGET} WITH (FORCE)`);
    await server.end();
    await rm(work, { recursive: true, force: true });
  });

  it('копия поднимается на пустой базе без миграций: те же люди и установка, миграции догонять нечего', async () => {
    const file = join(work, 'a.dump');
    const { masterId } = await sourceWithDump(file);
    await fresh(TARGET);
    await restoreDatabase({ connectionString: urlOf(TARGET) }, file, { tools: pgTools });
    expect(await withDb(TARGET, (db) => db.migrate())).toEqual([]);
    expect(await count(TARGET, `SELECT count(*) AS n FROM "installation" WHERE "masterUserId" = '${masterId}'`)).toBe(1);
    expect(await count(TARGET, 'SELECT count(*) AS n FROM "user"')).toBe(await count(SOURCE, 'SELECT count(*) AS n FROM "user"'));
    // Вход прежним Мастером работает: пароль и ключи — из копии.
    const signedIn = await withDb(TARGET, async (db) => (await db.openAuth(memoryJournal())).signIn('master@example.com', PASSWORD, new Headers()));
    expect(signedIn.status).toBe(200);
    // Очередь поднята вместе с данными (схема pgboss и отметка её миграции).
    expect(await count(TARGET, 'SELECT count(*) AS n FROM queue_migration')).toBe(1);
  });

  it('пустая база после миграций (установка не завершена) тоже годится', async () => {
    const file = join(work, 'b.dump');
    await sourceWithDump(file);
    await fresh(TARGET);
    await withDb(TARGET, (db) => db.migrate());
    await restoreDatabase({ connectionString: urlOf(TARGET) }, file, { tools: pgTools });
    expect(await count(TARGET, 'SELECT count(*) AS n FROM "installation"')).toBe(1);
  });

  it('на непустой базе без --force отказ, с --force — подъём', async () => {
    const file = join(work, 'c.dump');
    await sourceWithDump(file);
    await fresh(TARGET);
    await withDb(TARGET, async (db) => {
      await db.migrate();
      const auth = await db.openAuth(memoryJournal());
      await auth.createMaster('other@example.com', PASSWORD);
    });
    const refused = await restoreDatabase({ connectionString: urlOf(TARGET) }, file, { tools: pgTools }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RestoreRefusedError);
    expect((refused as RestoreRefusedError).reason).toBe('not-empty');
    // Данные не тронуты.
    expect(await count(TARGET, `SELECT count(*) AS n FROM "user" WHERE "email" = 'other@example.com'`)).toBe(1);
    await restoreDatabase({ connectionString: urlOf(TARGET) }, file, { force: true, tools: pgTools });
    expect(await count(TARGET, `SELECT count(*) AS n FROM "user" WHERE "email" = 'other@example.com'`)).toBe(0);
    expect(await count(TARGET, `SELECT count(*) AS n FROM "user" WHERE "email" = 'master@example.com'`)).toBe(1);
  });

  it('пока к базе подключён работающий сервер — отказ даже с --force', async () => {
    const file = join(work, 'd.dump');
    await sourceWithDump(file);
    await fresh(TARGET);
    await withDb(TARGET, async (db) => {
      await db.migrate();
      // Пул Системы держит соединение (application_name system), как живой сервер.
      expect(await db.isReady()).toBe(true);
      const refused = await restoreDatabase({ connectionString: urlOf(TARGET) }, file, { force: true, tools: pgTools }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(RestoreRefusedError);
      expect((refused as RestoreRefusedError).reason).toBe('server-running');
    });
  });

  it('копия прежней версии поднимается на новой: миграции догоняют без ручных правок (Н.11)', async () => {
    // Прежняя версия — без миграций очереди и копий (до карточек 2.3 и 2.5).
    const old = join(work, 'old-migrations');
    await rm(old, { recursive: true, force: true });
    await import('node:fs/promises').then((fs) => fs.mkdir(old));
    for (const f of await readdir(DEFAULT_MIGRATIONS_DIR)) {
      if (f < '1797160000000') await copyFile(join(DEFAULT_MIGRATIONS_DIR, f), join(old, f));
    }
    const file = join(work, 'old.dump');
    await sourceWithDump(file, old);
    expect(await count(SOURCE, `SELECT count(*) AS n FROM pg_tables WHERE tablename = 'backup_target'`)).toBe(0);
    await fresh(TARGET);
    await restoreDatabase({ connectionString: urlOf(TARGET) }, file, { tools: pgTools });
    const applied = await withDb(TARGET, (db) => db.migrate());
    expect(applied).toEqual(['1797160000000_job_checkpoint', '1797170000000_backups', '1797180000000_personal_key', '1797190000000_backup_reason_codes', '1797200000000_backup_keys', '1797210000000_chats', '1797220000000_llm_connections', '1797230000000_llm_connection_roles', '1797240000000_chat_model_choice', '1797250000000_llm_spend', '1797260000000_llm_shares', '1797270000000_chat_memory', '1797280000000_agent_prompt', '1797285000000_llm_price_dec22', '1797290000000_notifications', '1797300000000_files', '1797320000000_roles', '1797330000000_message_outcome', '1797340000000_access_requests', '1797390000000_answer_sources', '1797395000000_chat_task', '1797396000000_chat_task_planned', '1797400000000_upload_check', '1797402000000_base_search', '1797404000000_agent_base', '1797405000000_message_replaced', '1797410000000_message_continued', '1797411000000_thing_properties', '1797411500000_skills', '1797411700000_file_text_view', '1797412900000_file_origin', '1797413000000_open_personal_chat', '1797414000000_shared_answers', '1797414500000_skill_versions', '1797414600000_master_versions', '1797414700000_answer_skills', '1797415000000_open_file_name', '1797416000000_llm_spend_open', '1797510000000_person_skills', '1797520000000_chat_waiting', '1797530000000_code_runs', '1797535000000_named_skills', '1797540000000_skill_users', '1797590000000_chat_archive', '1797591000000_skill_quote', '1797592000000_skill_lost', '1797600000000_agent_memory_setting', '1797640000000_skill_signs', '1797641000000_backup_keep', '1797642000000_removal', '1797643000000_login_closed', '1797710000000_repository', '1797160000000_pgboss_v49']);
    expect(await withDb(TARGET, (db) => db.isReady())).toBe(true);
    const signedIn = await withDb(TARGET, async (db) => (await db.openAuth(memoryJournal())).signIn('master@example.com', PASSWORD, new Headers()));
    expect(signedIn.status).toBe(200);
  });

  it('срок хранения копий: 10 дней, меняет Мастер или роль с правом, смена в журнале; последняя удачная переживает неудачу (6.154)', async () => {
    await fresh(TARGET);
    await withDb(TARGET, async (db) => {
      await db.migrate();
      const auth = await db.openAuth(memoryJournal());
      const m = await auth.createMaster('master@example.com', PASSWORD);
      if (!m.ok) throw new Error('установщик не прошёл');
      const journal = memoryJournal();
      const backups = db.openBackups(journal);
      const roles = db.openRoles(memoryJournal());
      const master = { id: m.userId, email: 'master@example.com' };
      const c = new pg.Client({ connectionString: urlOf(TARGET) });
      await c.connect();
      try {
        const keeper = { id: crypto.randomUUID(), email: 'keeper@example.com' };
        await c.query('INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, $2, $2, true)', [keeper.id, keeper.email]);
        expect([await backups.keepDays(), await backups.viewKeepDays(master)]).toEqual([10, 10]);
        for (const stranger of [keeper, { id: 'не-uuid', email: 'x' }]) {
          await expect(backups.viewKeepDays(stranger)).rejects.toMatchObject({ code: 'BACKUPS_FORBIDDEN' });
          await expect(backups.saveKeepDays(5, stranger)).rejects.toMatchObject({ code: 'BACKUPS_FORBIDDEN' });
        }
        const role = await roles.createRole(master, { name: 'Хранитель' });
        if (!role.ok) throw new Error('роль не создана');
        expect(role.value.rights.backupKeep).toBe(false);
        expect(await roles.changeRole(master, role.value.id, { rights: { backupKeep: true } })).toMatchObject({ ok: true, value: { rights: { backupKeep: true } } });
        await roles.assignRole(master, keeper.id, role.value.id);
        expect(await backups.saveKeepDays(30, keeper)).toBe(30);
        // То же значение — в журнал не пишется.
        expect(await backups.saveKeepDays(30, master)).toBe(30);
        expect(await backups.keepDays()).toBe(30);
        expect(journal.records.map((r) => [r.action, r.person.label, r.object, r.change])).toEqual([
          ['settings.changed', keeper.email, { type: 'setting', id: 'backup-keep' }, { 'backup-days': { before: 10, after: 30 } }],
        ]);
        for (const bad of [0, 366, 1.5]) await expect(backups.saveKeepDays(bad, master)).rejects.toThrow(/предел/);
        // Место копий и список копий роль с этим правом не видит.
        await expect(backups.viewTarget(keeper)).rejects.toMatchObject({ code: 'BACKUPS_FORBIDDEN' });

        // Копий ещё не было: счёт от установки.
        expect(await backups.lastOk()).toBeNull();
        expect((await backups.okSince())?.getTime()).toBeLessThanOrEqual(Date.now());
        await backups.recordResult({ name: 'a.dump', sizeBytes: 1, ok: true }, { kind: 'system' });
        const ok = await backups.lastOk();
        expect(ok).toMatchObject({ name: 'a.dump', sameTarget: true });
        await backups.recordResult({ name: 'b.dump', sizeBytes: null, ok: false, error: 'нет места' }, { kind: 'system' });
        expect(await backups.lastOk()).toEqual(ok);
        expect(await backups.okSince()).toEqual(ok?.at);
        // Итог записала прежняя версия, которая последнюю удачную отдельно не ведёт: до обновления или пока при нём ещё жива.
        const old = `INSERT INTO "backup_last" ("at", "name", "ok") VALUES ('2026-12-01T03:00:00Z', 'old.dump', true)
          ON CONFLICT ("single") DO UPDATE SET "at" = EXCLUDED."at", "name" = EXCLUDED."name", "ok" = true`;
        await c.query(old);
        const before = { name: 'old.dump', at: new Date('2026-12-01T03:00:00Z') };
        expect(await backups.lastOk()).toMatchObject(before);
        await c.query('DELETE FROM "backup_last"');
        await c.query(old);
        expect(await backups.okSince()).toEqual(before.at);
        await backups.recordResult({ name: 'c.dump', sizeBytes: null, ok: false, error: 'нет места' }, { kind: 'system' });
        expect(await backups.lastOk()).toMatchObject(before);
        expect(await backups.okSince()).toEqual(before.at);
        await backups.recordResult({ name: 'a.dump', sizeBytes: 1, ok: true }, { kind: 'system' });
        // Место сменили: файл остался в прежнем.
        await backups.saveTarget({ kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b1', prefix: '', accessKeyId: 'AK', secretAccessKey: 'S' }, master);
        expect(await backups.lastOk()).toMatchObject({ name: 'a.dump', sameTarget: false });
      } finally {
        await c.end();
      }
    });
  });

  it('место копий: только Мастер, секрет наружу не отдаётся, смена и итог — в журнале', async () => {
    await fresh(TARGET);
    await withDb(TARGET, async (db) => {
      await db.migrate();
      const auth = await db.openAuth(memoryJournal());
      const m = await auth.createMaster('master@example.com', PASSWORD);
      if (!m.ok) throw new Error('установщик не прошёл');
      const journal = memoryJournal();
      const backups = db.openBackups(journal);
      const master = { id: m.userId, email: 'master@example.com' };
      expect(await backups.viewTarget(master)).toEqual({ kind: 'server', hasSecret: false });
      expect(await backups.last(master)).toBeNull();
      await expect(backups.viewTarget({ id: crypto.randomUUID() })).rejects.toMatchObject({ code: 'BACKUPS_FORBIDDEN' });
      await expect(
        backups.saveTarget({ kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b1', prefix: 'p', accessKeyId: 'AK' }, master),
      ).rejects.toThrow(/секрет/);
      const saved = await backups.saveTarget(
        { kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b1', prefix: 'p', accessKeyId: 'AK', secretAccessKey: 'SECRET-1' },
        master,
      );
      expect(saved).toEqual({ kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b1', prefix: 'p', accessKeyId: 'AK', hasSecret: true });
      expect(JSON.stringify(saved)).not.toContain('SECRET-1');
      expect(await backups.loadTarget()).toMatchObject({ kind: 's3', secretAccessKey: 'SECRET-1' });
      // Без секрета остаётся прежний.
      await backups.saveTarget({ kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b2', prefix: 'p', accessKeyId: 'AK' }, master);
      expect(await backups.loadTarget()).toMatchObject({ bucket: 'b2', secretAccessKey: 'SECRET-1' });
      const changes = journal.records.filter((r) => r.action === 'settings.changed');
      expect(changes).toHaveLength(2);
      expect(changes[0]?.object).toEqual({ type: 'setting', id: 'backup-target' });
      expect(changes[0]?.change?.['backup-kind']).toEqual({ before: 'server', after: 's3' });
      expect(changes[0]?.change?.['backup-secret']).toEqual({ before: 'none', after: 'replaced' });
      expect(changes[1]?.change).toEqual({ 'backup-bucket': { before: 'b1', after: 'b2' } });
      expect(JSON.stringify(journal.records)).not.toContain('SECRET-1');
      // Обратно на сервер: секрет удаляется.
      expect(await backups.saveTarget({ kind: 'server' }, master)).toEqual({ kind: 'server', hasSecret: false });
      expect(await count(TARGET, `SELECT count(*) AS n FROM system_secret WHERE name = '${BACKUP_SECRET}'`)).toBe(0);
      // Итог копии: удача и неудача — в журнал и в «последнюю».
      await backups.recordResult({ name: 'x.dump', sizeBytes: 10, ok: true }, { kind: 'system' });
      await backups.recordResult({ name: 'y.dump', sizeBytes: null, ok: false, error: 'нет места' }, { kind: 'person', ...master });
      expect(await backups.last(master)).toMatchObject({ name: 'y.dump', ok: false, error: 'нет места', sizeBytes: null });
      const done = journal.records.filter((r) => r.action.startsWith('backup.'));
      expect(done.map((r) => [r.action, r.person.label])).toEqual([
        ['backup.completed', 'system'],
        ['backup.failed', 'master@example.com'],
      ]);
      expect(done[1]?.change?.['reason']).toEqual({ after: 'нет места' });
      expect(await backups.last(master)).toMatchObject({ cleanupError: null });
      // Копия записана, старые не удалились: удача с причиной очистки, error пуст (#130 7707133231).
      await backups.recordResult({ name: 'z.dump', sizeBytes: 7, ok: true, cleanupError: 'старые не удалены' }, { kind: 'system' });
      expect(await backups.last(master)).toMatchObject({ name: 'z.dump', ok: true, error: null, cleanupError: 'старые не удалены' });
      // Коды причин и подробности (карточка 2.12): у удачной копии кодов неудачи нет, у неудачной — нет кодов очистки.
      expect(await backups.last(master)).toMatchObject({ errorCode: null, errorDetail: null, cleanupErrorCode: 'failed', cleanupErrorDetail: null });
      await backups.recordResult(
        { name: 'w.dump', sizeBytes: null, ok: false, error: 'хранилище не отвечает', errorCode: 'storage-no-answer', errorDetail: 'ECONNREFUSED', cleanupErrorCode: 'x' },
        { kind: 'system' },
      );
      expect(await backups.last(master)).toMatchObject({ errorCode: 'storage-no-answer', errorDetail: 'ECONNREFUSED', cleanupError: null, cleanupErrorCode: null });
      await backups.recordResult(
        { name: 'v.dump', sizeBytes: 3, ok: true, cleanupError: 'старые не удалены', cleanupErrorCode: 'storage-access-denied', cleanupErrorDetail: '403 AccessDenied' },
        { kind: 'system' },
      );
      expect(await backups.last(master)).toMatchObject({ error: null, errorCode: null, cleanupErrorCode: 'storage-access-denied', cleanupErrorDetail: '403 AccessDenied' });
      const last = journal.records.at(-1);
      expect(last?.action).toBe('backup.completed');
      expect(last?.change?.['cleanup-error']).toEqual({ after: 'старые не удалены' });
    });
  });
});
