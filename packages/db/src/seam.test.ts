// Тест проверки шва (карточка 1.1, п. 3): сама проверка — scripts/check-db-seam.mjs.
// Первый тест прогоняет её по всему репозиторию: нарушение шва валит «Модульные тесты» в CI.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkFiles, checkRepo, codeViolations, isClientPackage, looksLikeSql, migrationViolations } from '../../../scripts/check-db-seam.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

describe('репозиторий', () => {
  it('шов к базе не нарушен', () => {
    expect(checkRepo(ROOT)).toEqual([]);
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
    ['смена типа', '-- Up Migration\nALTER TABLE t ALTER COLUMN a TYPE text;'],
    ['SET NOT NULL', '-- Up Migration\nALTER TABLE t ALTER COLUMN a SET NOT NULL;'],
    ['нет отметки Up', 'CREATE TABLE t (id integer);'],
  ])('ловит: %s', (_n, src) => {
    expect(migrationViolations(p, src).length).toBeGreaterThan(0);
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
