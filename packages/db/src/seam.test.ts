// Тест проверки шва (карточка 1.1, п. 3): сама проверка — scripts/check-db-seam.mjs.
// Первый тест прогоняет её по всему репозиторию: нарушение шва валит «Модульные тесты» в CI.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkFiles, checkRepo, codeViolations, isClientPackage, KNOWN_EXCEPTIONS, looksLikeSql, migrationViolations } from '../../../scripts/check-db-seam.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('репозиторий', () => {
  it('шов к базе не нарушен', () => {
    expect(checkRepo(ROOT)).toEqual([]);
    // Разбор всего кода: обычно 2–3 с, на медленной машине робота бывало 6,5 с (карточка 0.18).
  }, 20_000);

  it('файл, которого в рабочей копии нет или который не читается, пропускается, остальные проверяются (карточка 0.18)', () => {
    const root = mkdtempSync(join(tmpdir(), 'seam-'));
    try {
      const bad = "import pg from 'pg';\n";
      mkdirSync(join(root, 'apps'));
      for (const name of ['ok.ts', 'gone.ts']) writeFileSync(join(root, 'apps', name), bad);
      for (const name of ['ok.sql', 'gone.sql']) writeFileSync(join(root, 'apps', name), 'SELECT 1;\n');
      // Ссылка в никуда: под git файл есть, прочитать его нельзя.
      for (const name of ['broken.ts', 'broken.sql']) symlinkSync('nowhere', join(root, 'apps', name));
      execFileSync('git', ['init', '-q'], { cwd: root });
      execFileSync('git', ['add', '.'], { cwd: root });
      for (const name of ['gone.ts', 'gone.sql']) rmSync(join(root, 'apps', name));
      expect(checkRepo(root)).toEqual([expect.stringMatching(/^apps\/ok\.sql: файл SQL/), expect.stringMatching(/^apps\/ok\.ts:1: клиент базы «pg»/)]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('читает только то, что проверяет, и по одному разу (карточка 0.18)', () => {
    const read: string[] = [];
    const file = (path: string, source: string) => ({
      path,
      read: () => {
        read.push(path);
        return source;
      },
    });
    const migration = 'packages/db/migrations/1000_x.sql';
    const files = [
      file('packages/db/src/pool.ts', "import pg from 'pg';"),
      file('scripts/check-db-seam.mjs', "import pg from 'pg';"),
      file('apps/web/logo.png', 'x'),
      file('apps/server/src/x.d.ts', "import pg from 'pg';"),
      file('apps/server/src/x.ts', 'export const a = 1;'),
      file(migration, '-- Up Migration\nCREATE TABLE t (a int);\n'),
    ];
    expect(checkFiles(files)).toEqual([]);
    expect(read).toEqual(['apps/server/src/x.ts', migration]);
  });
});

describe('клиент базы вне packages/db', () => {
  it.each([
    ["import pg from 'pg';"],
    ["import { Pool } from 'pg';"],
    ["import * as pool from 'pg-pool';"],
    ["export { Client } from 'pg';"],
    ["const pg = require('pg');"],
    ["const m = await import('node-pg-migrate');"],
    ["import postgres from 'postgres';"],
    ["import { drizzle } from 'drizzle-orm/node-postgres';"],
    ["import knex from 'knex';"],
    ["import { DatabaseSync } from 'node:sqlite';"],
    ["import pg = require('pg');"],
  ])('ловит: %s', (src) => {
    expect(codeViolations('apps/server/src/x.ts', src)).toHaveLength(1);
  });

  it('пропускает шов и обычные пакеты', () => {
    expect(codeViolations('apps/server/src/x.ts', "import { openDatabase } from '@system/db';\nimport http from 'node:http';")).toEqual([]);
    expect(isClientPackage('pgp-signature')).toBe(false);
    expect(isClientPackage('postgres-array')).toBe(false);
  });

  it('внутри packages/db всё можно', () => {
    expect(codeViolations('packages/db/src/index.ts', "import pg from 'pg'; q('SELECT name FROM t');")).toEqual([]);
  });
});

describe('строки SQL вне packages/db', () => {
  it.each([
    ["q('SELECT name FROM pgmigrations');"],
    ['q("select * from users where id = 1");'],
    ['q(`INSERT INTO t (a) VALUES (${a})`);'],
    ["q('update users set name = 1');"],
    ["q('DELETE FROM t');"],
    ["q('CREATE TABLE t (id int)');"],
    ["q('drop table t');"],
    ["q('TRUNCATE t');"],
    ['const s = `SELECT ${cols} FROM ${table}`;'],
  ])('ловит: %s', (src) => {
    expect(codeViolations('apps/server/src/x.ts', src)).toHaveLength(1);
  });

  it('не путает с обычным текстом и комментариями', () => {
    expect(codeViolations('apps/server/src/x.ts', "// SELECT name FROM t — пример в комментарии\nconst a = 'Выберите файл';\nconst b = 'select a file from your computer';")).toEqual([]);
    expect(looksLikeSql('Система, версия')).toBe(false);
    expect(looksLikeSql('please update the page')).toBe(false);
  });

  it('файл .sql вне packages/db', () => {
    expect(checkFiles([{ path: 'apps/server/x.sql', read: () => 'SELECT 1' }])).toHaveLength(1);
  });
});

describe('миграции только добавляющие', () => {
  const ok = '-- Up Migration\nCREATE TABLE t (id integer);\n';
  const p = 'packages/db/migrations/1000_x.sql';

  it('пропускает добавляющую миграцию, комментарии не считаются', () => {
    expect(migrationViolations(p, ok)).toEqual([]);
    expect(migrationViolations(p, '-- Up Migration\n-- без DROP и RENAME\n/* drop */ CREATE INDEX i ON t (id);\n')).toEqual([]);
  });

  it.each([
    ['обратная миграция', `${ok}-- Down Migration\nDROP TABLE t;\n`],
    ['DROP', '-- Up Migration\nDROP TABLE t;'],
    ['ALTER … DROP COLUMN', '-- Up Migration\nALTER TABLE t DROP COLUMN a;'],
    ['RENAME', '-- Up Migration\nALTER TABLE t RENAME TO u;'],
    ['TRUNCATE', '-- Up Migration\nTRUNCATE t;'],
    ['DELETE', '-- Up Migration\nDELETE FROM t;'],
    ['UPDATE', '-- Up Migration\nUPDATE t SET a = 1;'],
    // Карточка 3.22: псевдоним таблицы и ONLY.
    ['UPDATE с псевдонимом', '-- Up Migration\nUPDATE t x SET a = 1;'],
    ['UPDATE … AS псевдоним', '-- Up Migration\nUPDATE t AS x SET a = 1;'],
    ['UPDATE схема, кавычки, AS', '-- Up Migration\nUPDATE "s"."t" AS "x" SET "a" = 1;'],
    ['UPDATE ONLY', '-- Up Migration\nUPDATE ONLY t SET a = 1;'],
    ['UPDATE ONLY с псевдонимом', '-- Up Migration\nupdate only "t" c set a = 1;'],
    ['UPDATE многострочный', '-- Up Migration\nUPDATE\n  "llm_connection"\n  c\nSET "role" = \'main\';'],
    ['смена типа', '-- Up Migration\nALTER TABLE t ALTER COLUMN a TYPE text;'],
    ['SET NOT NULL', '-- Up Migration\nALTER TABLE t ALTER COLUMN a SET NOT NULL;'],
    ['нет отметки Up', 'CREATE TABLE t (id integer);'],
  ])('ловит: %s', (_n, src) => {
    expect(migrationViolations(p, src).length).toBeGreaterThan(0);
  });

  it.each([
    ['ON UPDATE SET NULL', 'CREATE TABLE u (t_id uuid REFERENCES t (id) ON UPDATE SET NULL ON DELETE CASCADE);'],
    ['ON UPDATE SET DEFAULT', 'CREATE TABLE u (t_id uuid REFERENCES t (id) ON UPDATE SET DEFAULT);'],
    ['ON UPDATE CASCADE', 'CREATE TABLE u (t_id uuid REFERENCES t (id) ON UPDATE CASCADE, a text);'],
  ])('не ловит внешний ключ: %s (карточка 3.22)', (_n, sql) => {
    expect(migrationViolations(p, `-- Up Migration\n${sql}\n`)).toEqual([]);
  });

  describe('известные исключения (карточка 3.22)', () => {
    const roles = 'packages/db/migrations/1797230000000_llm_connection_roles.sql';
    const source = readFileSync(join(ROOT, roles), 'utf8');

    it('одно исключение: миграция 3.6, только UPDATE, с причиной и sha256', () => {
      expect(KNOWN_EXCEPTIONS.map((e) => [e.path, e.rule])).toEqual([[roles, 'UPDATE']]);
      expect(KNOWN_EXCEPTIONS[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(KNOWN_EXCEPTIONS[0]?.reason).toContain('3.6');
    });

    it('миграция 3.6 нарушает правило по новому шаблону, но снята исключением', () => {
      expect(migrationViolations('packages/db/migrations/1000_x.sql', source)).toEqual([
        'packages/db/migrations/1000_x.sql: только добавляющие миграции, а здесь UPDATE',
      ]);
      expect(migrationViolations(roles, source)).toEqual([]);
    });

    it('изменённый на байт файл снова падает; другое нарушение в нём исключением не снимается', () => {
      expect(migrationViolations(roles, `${source} `)).toEqual([`${roles}: только добавляющие миграции, а здесь UPDATE`]);
      expect(migrationViolations(roles, `${source}\nDROP TABLE t;\n`)).toEqual([
        `${roles}: только добавляющие миграции, а здесь DROP`,
        `${roles}: только добавляющие миграции, а здесь UPDATE`,
      ]);
    });
  });

  it.each([
    ['не .sql', 'packages/db/migrations/1000_x.js'],
    ['плохое имя', 'packages/db/migrations/First.sql'],
    ['подпапка', 'packages/db/migrations/a/1000_x.sql'],
  ])('ловит файл: %s', (_n, path) => {
    expect(migrationViolations(path, ok)).toHaveLength(1);
  });

  it('миграции журнала — то же правило; события триггера правкой не считаются (карточка 2.2)', () => {
    const j = 'packages/db/journal-migrations/1000_x.sql';
    expect(migrationViolations(j, ok)).toEqual([]);
    expect(migrationViolations(j, '-- Up Migration\nDELETE FROM t;').length).toBeGreaterThan(0);
    expect(migrationViolations(j, '-- Up Migration\nTRUNCATE t;').length).toBeGreaterThan(0);
    const trigger =
      '-- Up Migration\nCREATE TRIGGER a BEFORE UPDATE OR DELETE ON t FOR EACH ROW EXECUTE FUNCTION f();\n' +
      'CREATE TRIGGER b BEFORE TRUNCATE ON t FOR EACH STATEMENT EXECUTE FUNCTION f();\n';
    expect(migrationViolations(j, trigger)).toEqual([]);
    expect(migrationViolations('packages/db/journal-migrations/a/1000_x.sql', ok)).toHaveLength(1);
  });
});
