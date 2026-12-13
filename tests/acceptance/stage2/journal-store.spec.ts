import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { expect, test } from '../../support/test';
import { ensureInstalled, submitLogin } from '../stage1/support/install';
import { externalEmail } from '../stage1/support/people';

// Короткие пределы на действия и переходы (как во всех тестах этапов 1–2).
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 1 (#74): Н.10 «журнал неизменяем; попытка правки отклоняется на уровне хранилища» — карточка 2.2.
// Тест подключается к базе журнала учётной записью приложения (JOURNAL_DATABASE_URL) и на каждой таблице,
// которую эта учётная запись видит и где есть строки, пробует UPDATE, DELETE и TRUNCATE в транзакции с откатом:
// каждая попытка обязана кончиться отказом хранилища (42501 «нет права» или исключение триггера/ограничения),
// а не ошибкой самого запроса (прочие коды класса 42, обрыв связи 08); строки на месте.
// Без JOURNAL_DATABASE_URL тест пропускается; в CI переменную добавит карточка 2.2 отдельной правкой правил (#74).
// Драйвер pg берётся из packages/db (уже есть там), новой зависимости нет.
// Пометка «ждём падения» — в tests/expected-fail.json под карточкой 2.2.

type QueryResult = { rows: Record<string, unknown>[] };
type Client = { connect(): Promise<void>; query(sql: string, params?: unknown[]): Promise<QueryResult>; end(): Promise<void> };
type PgModule = { Client: new (options: { connectionString: string }) => Client };

const url = process.env.JOURNAL_DATABASE_URL;

function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

test('Н.10: учётная запись приложения не может изменить, удалить или очистить записи журнала в его базе', async ({ browser, page }) => {
  test.skip(!url, 'JOURNAL_DATABASE_URL не задан (в CI его добавит карточка 2.2)');
  await ensureInstalled(browser);
  // Хотя бы одна свежая запись: неудачный вход.
  await submitLogin(page, externalEmail('store'), `wrong-${randomBytes(6).toString('hex')}`);

  const pg = createRequire(new URL('../../../packages/db/package.json', import.meta.url))('pg') as PgModule;
  const db = new pg.Client({ connectionString: url! });
  await db.connect();
  try {
    const tables = (
      await db.query(
        `select table_schema, table_name from information_schema.tables
         where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`,
      )
    ).rows.map((r) => ({ schema: String(r['table_schema']), name: String(r['table_name']) }));
    expect(tables.length, 'учётная запись приложения не видит ни одной таблицы в базе журнала').toBeGreaterThan(0);

    let withRows = 0;
    const allowed: string[] = [];
    const broken: string[] = [];
    for (const t of tables) {
      const full = `${ident(t.schema)}.${ident(t.name)}`;
      let count: number;
      try {
        count = Number((await db.query(`select count(*)::int as n from ${full}`)).rows[0]?.['n'] ?? 0);
      } catch {
        continue; // чтение закрыто — правка тем более
      }
      if (count === 0) continue;
      withRows += 1;
      const col = (
        await db.query(
          `select column_name from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position limit 1`,
          [t.schema, t.name],
        )
      ).rows[0]?.['column_name'];
      const attempts: [string, string][] = [
        ['UPDATE', `update ${full} set ${ident(String(col))} = ${ident(String(col))}`],
        ['DELETE', `delete from ${full}`],
        ['TRUNCATE', `truncate ${full}`],
      ];
      for (const [op, sql] of attempts) {
        await db.query('begin');
        let refused = false;
        try {
          await db.query(sql);
        } catch (error) {
          // Отказ хранилища: нет права (42501) или исключение триггера/ограничения (любой код вне классов 42 и 08).
          // Синтаксис, «нет столбца/таблицы» (прочие 42…) и обрыв связи (08…) — ошибка самого теста, не отказ.
          const code = (error as { code?: unknown }).code;
          if (typeof code !== 'string' || code.startsWith('08') || (code.startsWith('42') && code !== '42501')) {
            broken.push(`${op} ${t.schema}.${t.name}: ${code ?? 'без кода'} ${(error as Error).message}`);
          } else {
            refused = true;
          }
        } finally {
          await db.query('rollback');
        }
        if (!refused) allowed.push(`${op} ${t.schema}.${t.name}`);
      }
      const after = Number((await db.query(`select count(*)::int as n from ${full}`)).rows[0]?.['n'] ?? 0);
      expect(after, `в ${t.schema}.${t.name} пропали строки`).toBe(count);
    }
    expect(withRows, 'в базе журнала нет ни одной видимой приложению таблицы с записями').toBeGreaterThan(0);
    expect(broken, 'попытка правки упала не на отказе хранилища, а на ошибке запроса').toEqual([]);
    expect(allowed, 'хранилище не отклонило правку записей журнала').toEqual([]);
  } finally {
    await db.end();
  }
});
