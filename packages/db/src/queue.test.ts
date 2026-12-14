// Схема очереди — только SQL от самой pg-boss (решение тимлида в #126, 7699443708): файл сверяется с выходом
// библиотеки байт в байт; версия схемы в имени файла — та, что пишет pg-boss; версия пакета закреплена точно.
import { readFile } from 'node:fs/promises';
import { getConstructionPlans } from 'pg-boss';
import { describe, expect, it } from 'vitest';
import { QUEUE_MIGRATIONS_DIR, QUEUE_SCHEMA, cronFor, listQueueMigrations } from './queue.js';

describe('схема очереди (pg-boss)', () => {
  it('первый файл — getConstructionPlans байт в байт, версия схемы в имени совпадает с той, что он ставит', async () => {
    const [first] = await listQueueMigrations();
    expect(first).toBe('1797160000000_pgboss_v49');
    const sql = await readFile(`${QUEUE_MIGRATIONS_DIR}/${first}.sql`, 'utf8');
    expect(sql).toBe(getConstructionPlans(QUEUE_SCHEMA));
    expect(sql).toContain("INSERT INTO pgboss.version(version) VALUES ('49')");
  });

  it('версия pg-boss закреплена точно', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies['pg-boss']).toBe('12.42.0');
  });
});

describe('расписание', () => {
  it('каждые N минут и раз в сутки в ЧЧ:ММ', () => {
    expect(cronFor({ everyMinutes: 1 })).toBe('* * * * *');
    expect(cronFor({ everyMinutes: 15 })).toBe('*/15 * * * *');
    expect(cronFor({ at: '03:05' })).toBe('5 3 * * *');
    expect(() => cronFor({ everyMinutes: 0 })).toThrow();
    expect(() => cronFor({ everyMinutes: 1.5 })).toThrow();
    expect(() => cronFor({ at: '24:00' })).toThrow();
    expect(() => cronFor({ at: '3:05' })).toThrow();
  });
});
