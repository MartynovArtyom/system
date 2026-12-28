// Интеграционные тесты шва на настоящем PostgreSQL (карточка 1.1, п. 6).
// Адрес тестовой базы — TEST_DATABASE_URL (в CI — сервис postgres задачи ci). В CI без него тесты
// падают, а не пропускаются; локально без него пропускаются с пометкой.
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DB_UNAVAILABLE, DEFAULT_MIGRATIONS_DIR, listMigrations, listQueueMigrations, openDatabase } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const quiet = () => undefined;

/** Список слияния миграций (migration-order.txt): по нему тест обновления проходит каждое прежнее состояние. */
const MIGRATION_ORDER = readFileSync(fileURLToPath(new URL('../migration-order.txt', import.meta.url)), 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l !== '' && !l.startsWith('#'));
/**
 * Предел теста обновления (карточка 2.11, #142). Тест на каждое из N−1 прежних состояний пересоздаёт схему и
 * дважды прогоняет миграции, то есть его время растёт с числом миграций. Общий предел 5 с он уже перерос:
 * 12 состояний шли 4,5 с при сборке рядом и 5,4 с при полной загрузке машины (около 0,45 с на состояние).
 * Поэтому предел считается на состояние: 5 с на каждое (запас больше 10 раз) плюс 10 с на подъём.
 */
const UPGRADE_TIMEOUT_MS = 10_000 + 5_000 * MIGRATION_ORDER.length;

describe.skipIf(url === '')('шов к базе на настоящем PostgreSQL', () => {
  const admin = new pg.Client({ connectionString: url });

  async function resetSchema(): Promise<void> {
    // Схема очереди (pg-boss, карточка 2.3) живёт рядом с public и ставится той же migrate().
    await admin.query('DROP SCHEMA IF EXISTS pgboss CASCADE');
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
  }

  async function tables(): Promise<string[]> {
    const r = await admin.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
    return r.rows.map((x) => x.tablename);
  }

  beforeAll(async () => {
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
  });
  beforeEach(resetSchema);

  it('пустая база: не готова, после миграций готова, все таблицы, кроме учёта миграций, пусты', async () => {
    const db = openDatabase({ connectionString: url }, { log: quiet });
    try {
      expect(await db.isReady()).toBe(false);
      const applied = await db.migrate();
      // Сначала основные миграции, затем схема очереди (pg-boss).
      expect(applied).toEqual([...(await listMigrations(DEFAULT_MIGRATIONS_DIR)), ...(await listQueueMigrations())]);
      expect(await db.isReady()).toBe(true);
      // Т01.01: после установки нет ни одного пользовательского документа, подключения и чужой настройки.
      // С карточки 1.3 схема содержит таблицы входа; записей в них после миграций нет.
      expect(await tables()).toContain('pgmigrations');
      for (const table of await tables()) {
        // Учёт миграций: основных и схемы очереди.
        if (table === 'pgmigrations' || table === 'queue_migration') continue;
        // Таблица цен моделей приходит с коробкой (карточка 3.9, договор #214 7919982824, п. 2): это справочник
        // Системы, а не документ, подключение или настройка человека.
        if (table === 'llm_price') {
          expect((await admin.query('SELECT 1 FROM "llm_price" WHERE "provider" = \'openai-compatible\'')).rowCount).toBe(0);
          continue;
        }
        // Пять подтипов документа приходят с миграцией (карточка 5.10, Т16.36): справочник Системы.
        if (table === 'thing_subtype') {
          expect((await admin.query('SELECT "code", "builtin" FROM "thing_subtype" ORDER BY "position"')).rows).toEqual(['report', 'regulation', 'procedure', 'book', 'article'].map((code) => ({ code, builtin: true })));
          continue;
        }
        // Две роли коробки приходят с миграцией (карточка 5.1, Т11.26); прав, категорий и людей у них нет.
        if (table === 'role') {
          const roles = await admin.query('SELECT "builtin", "canCreateCategories" OR "canAssignCategories" OR "canGrantAccess" AS "rights", "uploadKinds" FROM "role" ORDER BY 1');
          expect(roles.rows).toEqual([
            { builtin: 'master', rights: false, uploadKinds: [] },
            { builtin: 'user', rights: false, uploadKinds: [] },
          ]);
          continue;
        }
        const rows = await admin.query(`SELECT 1 FROM "${table}"`);
        expect(rows.rowCount, table).toBe(0);
      }
    } finally {
      await db.close();
    }
  });

  it('повторный запуск миграций ничего не меняет', async () => {
    const db = openDatabase({ connectionString: url }, { log: quiet });
    try {
      await db.migrate();
      const before = await admin.query('SELECT name, run_on FROM pgmigrations ORDER BY id');
      expect(await db.migrate()).toEqual([]);
      const after = await admin.query('SELECT name, run_on FROM pgmigrations ORDER BY id');
      expect(after.rows).toEqual(before.rows);
    } finally {
      await db.close();
    }
  });

  it('две миграции одновременно (два экземпляра при выкатке) не ломают учёт', async () => {
    const a = openDatabase({ connectionString: url }, { log: quiet });
    const b = openDatabase({ connectionString: url }, { log: quiet });
    try {
      const [ra, rb] = await Promise.all([a.migrate(), b.migrate()]);
      expect([...ra, ...rb].sort()).toEqual([...(await listMigrations(DEFAULT_MIGRATIONS_DIR)), ...(await listQueueMigrations())].sort());
      expect(await a.isReady()).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }
  });

  // Карточка 1.13: живая установка обновляется. Порядок — как миграции сливались в main (packages/db/migration-order.txt):
  // база на каждом прежнем состоянии списка (в том числе «все, кроме последней») поднимается на текущей сборке.
  it('обновление живой установки: с каждого прежнего состояния списка слияния применяются только новые миграции', async () => {
    const order = MIGRATION_ORDER;
    expect(order.length).toBeGreaterThan(1);
    for (let k = order.length - 1; k >= 1; k--) {
      await resetSchema();
      const dir = await mkdtemp(join(tmpdir(), 'system-upgrade-'));
      try {
        for (const name of order.slice(0, k)) await copyFile(join(DEFAULT_MIGRATIONS_DIR, `${name}.sql`), join(dir, `${name}.sql`));
        const before = openDatabase({ connectionString: url }, { migrationsDir: dir, log: quiet });
        try {
          expect(await before.migrate()).toEqual(order.slice(0, k));
        } finally {
          await before.close();
        }
        const after = openDatabase({ connectionString: url }, { log: quiet });
        try {
          // Схема очереди ставится, если её ещё нет (до карточки 2.3 её не было).
          expect(await after.migrate(), `обновление со списка из ${k}`).toEqual([...order.slice(k), ...(await listQueueMigrations())]);
          expect(await after.isReady()).toBe(true);
        } finally {
          await after.close();
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }, UPGRADE_TIMEOUT_MS);

  describe('новая миграция в папке', () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'system-migrations-'));
      await writeFile(join(dir, '1000_first.sql'), '-- Up Migration\nCREATE TABLE probe_one (id integer);\n');
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('готовность ложна, пока миграция не применена; применяется только новая', async () => {
      const db = openDatabase({ connectionString: url }, { migrationsDir: dir, log: quiet });
      try {
        expect(await db.migrate()).toEqual(['1000_first']);
        expect(await db.isReady()).toBe(true);
        await writeFile(join(dir, '2000_second.sql'), '-- Up Migration\nCREATE TABLE probe_two (id integer);\n');
        expect(await db.isReady()).toBe(false);
        expect(await db.migrate()).toEqual(['2000_second']);
        expect(await db.isReady()).toBe(true);
        expect(await tables()).toEqual(['pgmigrations', 'probe_one', 'probe_two']);
      } finally {
        await db.close();
      }
    });

    it('сломанная миграция откатывается целиком и готовности нет', async () => {
      await writeFile(join(dir, '3000_broken.sql'), '-- Up Migration\nCREATE TABLE probe_three (id integer);\nSELECT nope_no_such_fn();\n');
      const db = openDatabase({ connectionString: url }, { migrationsDir: dir, log: quiet });
      try {
        const err: unknown = await db.migrate().then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        // Ошибка миграции — не «база недоступна»: сервер не будет её повторять.
        expect((err as { code?: unknown }).code).not.toBe(DB_UNAVAILABLE);
        expect(await db.isReady()).toBe(false);
        expect(await tables()).not.toContain('probe_three');
      } finally {
        await db.close();
      }
    });
  });

  it('база недоступна: готовность false без исключения, миграции — ошибка DB_UNAVAILABLE', async () => {
    const db = openDatabase({ host: '127.0.0.1', port: 1, user: 'x', password: 'x', database: 'x' }, { log: quiet });
    try {
      expect(await db.isReady()).toBe(false);
      await expect(db.migrate()).rejects.toMatchObject({ code: DB_UNAVAILABLE });
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(url === '')('плитки главного экрана в базе (карточка 1.5)', () => {
  const admin = new pg.Client({ connectionString: url });
  beforeAll(async () => {
    await admin.connect();
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
  });
  afterAll(async () => {
    await admin.end();
  });

  it('порядок плиток сохраняется у своего человека и перезаписывается целиком', async () => {
    const db = openDatabase({ connectionString: url }, { log: quiet });
    try {
      await db.migrate();
      const a = '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d01';
      const b = '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d02';
      const person = (id: string, email: string) =>
        admin.query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $2, false)`, [id, email]);
      await person(a, 'a@example.test');
      await person(b, 'b@example.test');
      expect(await db.tiles.get(a)).toBeUndefined();
      await db.tiles.set(a, ['cabinet', 'knowledge', 'comp']);
      await db.tiles.set(a, ['knowledge', 'cabinet']);
      expect(await db.tiles.get(a)).toEqual(['knowledge', 'cabinet']);
      expect(await db.tiles.get(b)).toBeUndefined();
      // Плитки — только у существующего человека (внешний ключ на "user").
      await expect(db.tiles.set('6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d03', ['cabinet'])).rejects.toThrow();
      await admin.query(`DELETE FROM "user" WHERE id = $1`, [a]);
      expect(await db.tiles.get(a)).toBeUndefined();
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(url === '')('язык и оформление в базе (карточка 1.6)', () => {
  const admin = new pg.Client({ connectionString: url });
  beforeAll(async () => {
    await admin.connect();
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
  });
  afterAll(async () => {
    await admin.end();
  });

  it('язык человека и оформление установки сохраняются; база не берёт чужой язык и большой логотип', async () => {
    const db = openDatabase({ connectionString: url }, { log: quiet });
    try {
      await db.migrate();
      const id = '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d03';
      await admin.query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $2, false)`, [id, 'l@example.test']);
      expect(await db.userLanguage.get(id)).toBeUndefined();
      await db.userLanguage.set(id, 'uk');
      expect(await db.userLanguage.get(id)).toBe('uk');
      await expect(db.userLanguage.set(id, 'ru')).rejects.toThrow();
      // Язык — только у существующего человека (внешний ключ на "user"), уходит вместе с ним.
      await expect(db.userLanguage.set('6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d05', 'uk')).rejects.toThrow();
      await admin.query(`DELETE FROM "user" WHERE id = $1`, [id]);
      expect(await db.userLanguage.get(id)).toBeUndefined();

      // Т04.32 (карточка 1.14): выбор на входе записывается, только если своего языка ещё нет.
      const fresh = '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d07';
      await admin.query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $2, false)`, [fresh, 'f@example.test']);
      expect(await db.userLanguage.setIfAbsent(fresh, 'uk')).toBe('uk');
      expect(await db.userLanguage.get(fresh)).toBe('uk');
      expect(await db.userLanguage.setIfAbsent(fresh, 'en')).toBe('uk');
      expect(await db.userLanguage.get(fresh)).toBe('uk');
      await expect(db.userLanguage.setIfAbsent(fresh, 'ru')).rejects.toThrow();
      await admin.query(`DELETE FROM "user" WHERE id = $1`, [fresh]);

      const journal = memoryJournal();
      const appearance = db.openAppearance(journal);
      const master = { id: '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d06', email: 'm@example.test' };
      expect(await appearance.get()).toBeUndefined();
      const logo = { type: 'image/png', bytes: Buffer.from([137, 80, 78, 71]), version: '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d04' };
      await appearance.set({ language: 'en', primary: '#1f6f5c', logo }, master);
      expect(await appearance.get()).toEqual({ language: 'en', primary: '#1f6f5c', logo });
      await appearance.set({ language: 'uk', primary: null, logo: null }, master);
      expect(await appearance.get()).toEqual({ language: 'uk', primary: null, logo: null });
      // Оформление одно на установку: повторное сохранение перезаписывает ту же запись.
      expect((await admin.query('SELECT count(*)::int AS n FROM installation_appearance')).rows[0]).toEqual({ n: 1 });
      await expect(appearance.set({ language: 'en', primary: null, logo: { ...logo, bytes: Buffer.alloc(524289) } }, master)).rejects.toThrow();
      // Журнал (2.2, Т13.02, Т13.04): settings.changed, кто — Мастер, только изменённые поля, самого файла нет.
      const entry = (change: object) => ({ action: 'settings.changed', person: { id: master.id, label: master.email }, object: { type: 'setting', id: 'appearance' }, change });
      expect(journal.records).toEqual([
        entry({ 'meeting-language': { before: null, after: 'en' }, 'brand-color': { before: null, after: '#1f6f5c' }, logo: { before: 'none', after: 'set' } }),
        entry({ 'meeting-language': { before: 'en', after: 'uk' }, 'brand-color': { before: '#1f6f5c', after: null }, logo: { before: 'set', after: 'none' } }),
      ]);
      // То же самое ещё раз — ничего не изменилось, записи нет.
      await appearance.set({ language: 'uk', primary: null, logo: null }, master);
      expect(journal.records).toHaveLength(2);
      // Журнал недоступен — оформление не сохраняется (действие отклоняется).
      journal.down = true;
      await expect(appearance.set({ language: 'en', primary: null, logo: null }, master)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
      expect(await appearance.get()).toEqual({ language: 'uk', primary: null, logo: null });
    } finally {
      await db.close();
    }
  });

  it('два одновременных первых выбора языка: оба получают один сохранённый язык, ошибки нет (Т04.32, карточка 6.134)', async () => {
    const db = openDatabase({ connectionString: url }, { log: quiet });
    const newPerson = async (id: string): Promise<string> => {
      await admin.query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $2, false)`, [id, `${id}@example.test`]);
      return id;
    };
    try {
      await db.migrate();
      // Порядок задан: сосед вставил язык и ещё не закончил, второй запрос ждёт его на строке.
      const id = await newPerson('6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d08');
      await admin.query('BEGIN');
      await admin.query(`INSERT INTO user_language (user_id, language) VALUES ($1, 'uk')`, [id]);
      const second = db.userLanguage.setIfAbsent(id, 'en');
      second.catch(quiet);
      try {
        await expect.poll(async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]?.n).toBe(1);
      } finally {
        await admin.query('COMMIT');
      }
      expect(await second).toBe('uk');
      expect(await db.userLanguage.get(id)).toBe('uk');

      // Два настоящих вызова сразу, кто первый — неизвестно.
      for (let n = 10; n < 30; n++) {
        const both = await newPerson(`6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2e${n}`);
        const got = await Promise.all([db.userLanguage.setIfAbsent(both, 'uk'), db.userLanguage.setIfAbsent(both, 'en')]);
        const saved = await db.userLanguage.get(both);
        expect(got).toEqual([saved, saved]);
      }
    } finally {
      await db.close();
    }
  });
});
