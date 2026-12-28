// Вход людей при возврате базы из копии (карточка 7.11, #652; Т01.23–Т01.25). Обе функции работают в транзакции вызывающего на поднятой
// базе, до того как сайт откроется людям, и после миграций. Отпечатки, секреты и коды отсюда никуда не выходят: в ответе только числа.
import type pg from 'pg';
import { generateRecoveryCode, hashRecoveryCode, LOGIN_PROVIDERS, providerSecretName, type LoginProvider } from './auth.js';
import { totpSecretName } from './login-code.js';

/** Одно соединение: у пула транзакции нет. */
type Client = Pick<pg.ClientBase, 'query'>;

/** Что в копии уже не так, как было у человека: вид строки «вход сменён» в списке действий. */
export const LOGIN_PARTS = ['password', 'recovery-code', 'totp', ...LOGIN_PROVIDERS] as const;
export type LoginPart = (typeof LOGIN_PARTS)[number];

/** Почта человека из работающей Системы в копии записана за другим: решать это угадыванием нельзя, возврат останавливается. */
export class LoginEmailTakenError extends Error {
  readonly code = 'LOGIN_EMAIL_TAKEN';
  constructor() {
    super('возврат: почта человека в копии принадлежит другой записи');
    this.name = 'LoginEmailTakenError';
  }
}

export interface CarriedLogin {
  /** Сколько людей входит, как входили перед возвратом. */
  readonly carried: number;
  /** Пришли после копии: записи нет, приглашаются заново. */
  readonly missing: number;
}

export interface ClosedLogins {
  /** Войдут только по ссылке. */
  readonly closed: number;
  /** Пароль погашен, но жива неизменная привязка Google или Microsoft: ссылка не нужна. */
  readonly byProvider: number;
}

/** Таблицы входа и столбец человека в них. */
const LOGIN_TABLES = [
  ['account', 'userId'],
  ['recovery_code', 'userId'],
  ['user_totp', 'userId'],
  ['login_closed', 'personId'],
  ['login_kept', 'personId'],
  // Закрытое личное переживает возврат: копия, снятая до ссылки, его не открывает.
  ['personal_seal', 'personId'],
] as const;

const TOTP_PREFIX = totpSecretName('');

/** Строки таблицы как есть: состав столбцов у обеих баз один, миграции уже прошли. */
async function rowsOf(q: Client, table: string, where = '', params: unknown[] = []): Promise<unknown[]> {
  return (await q.query<{ row: unknown }>(`SELECT to_jsonb(x) AS "row" FROM "${table}" x ${where}`, params)).rows.map((r) => r.row);
}
async function put(q: Client, table: string, rows: readonly unknown[]): Promise<void> {
  if (rows.length > 0) await q.query(`INSERT INTO "${table}" SELECT * FROM jsonb_populate_recordset(NULL::"${table}", $1::jsonb)`, [JSON.stringify(rows)]);
}

/** Все входят заново: сеансы, ссылки, разрешения и ожидания кода из копии не действуют. */
async function endSessions(to: Client): Promise<void> {
  await to.query('DELETE FROM "session"');
  await to.query('DELETE FROM "verification"');
}

/**
 * Возврат в работающей Системе: вход берётся из живой базы целиком. from — живая (только чтение, сайт уже остановлен), to — поднятая из
 * копии. Кого в живой нет, тому в поднятой входить нечем. Нынешний Мастер остаётся им, даже если его записи в копии нет.
 */
export async function carryLogin(from: Client, to: Client): Promise<CarriedLogin> {
  type Person = { id: string; email: string; emailVerified: boolean };
  const PEOPLE = 'SELECT "id", "email", "emailVerified" FROM "user"';
  const live = (await from.query<Person>(PEOPLE)).rows;
  const copy = new Map((await to.query<Person>(PEOPLE)).rows.map((p) => [p.id, p]));
  const master = (await from.query<{ id: string }>('SELECT "masterUserId" AS "id" FROM "installation"')).rows[0]?.id;
  if (master === undefined) throw new Error('возврат: в работающей базе нет Мастера');

  const here = live.filter((p) => copy.has(p.id) || p.id === master);
  // Почта — часть входа: берётся последняя. Занятая тем, кого в живой нет или чья почта не меняется, — отказ.
  const wanted = new Map(here.map((p) => [p.email, p.id]));
  const moving = new Set(here.filter((p) => copy.has(p.id) && copy.get(p.id)?.email !== p.email).map((p) => p.id));
  for (const p of copy.values()) if (!moving.has(p.id) && (wanted.get(p.email) ?? p.id) !== p.id) throw new LoginEmailTakenError();
  // Двое могли обменяться почтой: столбец уникален, поэтому сначала освободить.
  await to.query(`UPDATE "user" SET "email" = "id"::text WHERE "id" = ANY($1::uuid[])`, [[...moving]]);
  await to.query(
    `UPDATE "user" u SET "email" = x."email", "emailVerified" = x."emailVerified"
     FROM jsonb_to_recordset($1::jsonb) AS x("id" uuid, "email" text, "emailVerified" boolean) WHERE u."id" = x."id"`,
    [JSON.stringify(here)],
  );
  if (!copy.has(master)) await put(to, 'user', await rowsOf(from, 'user', 'WHERE x."id" = $1', [master]));

  const ids = here.map((p) => p.id);
  for (const [table, person] of LOGIN_TABLES) {
    await to.query(`DELETE FROM "${table}"`);
    await put(to, table, await rowsOf(from, table, `WHERE x."${person}" = ANY($1::uuid[])`, [ids]));
  }
  // Ключ подписи сеансов, секреты служб входа и секреты кодов из приложения: сначала прочь все прежние, и чужих людей тоже.
  const common = ['auth', ...LOGIN_PROVIDERS.map(providerSecretName)];
  await to.query('DELETE FROM "system_secret" WHERE "name" = ANY($1) OR starts_with("name", $2)', [common, TOTP_PREFIX]);
  await put(to, 'system_secret', await rowsOf(from, 'system_secret', 'WHERE x."name" = ANY($1)', [[...common, ...ids.map(totpSecretName)]]));
  await to.query('DELETE FROM "login_settings"');
  await put(to, 'login_settings', await rowsOf(from, 'login_settings'));

  await to.query('DELETE FROM "installation"');
  await put(to, 'installation', await rowsOf(from, 'installation'));
  // Кого в живой нет, тому одной пустой записи мало: Google или Microsoft с той же почтой завёл бы привязку заново.
  await to.query('INSERT INTO "login_closed" ("personId") SELECT "id" FROM "user" WHERE NOT "id" = ANY($1::uuid[])', [ids]);
  await endSessions(to);
  return { carried: here.length, missing: live.length - here.length };
}

/**
 * Подъём после гибели сервера: последнего состояния взять неоткуда. changes — кто и что менял во входе после копии; 'all' — список
 * потерян, не известно ничего, вход закрыт всем. Прежние способы откладываются, а не стираются: ими человек потом откроет прежнее личное.
 */
export async function closeLogins(to: Client, changes: ReadonlyMap<string, ReadonlySet<LoginPart>> | 'all'): Promise<ClosedLogins> {
  const people = (await to.query<{ id: string }>('SELECT "id" FROM "user" ORDER BY "id"')).rows.map((r) => r.id).filter((id) => changes === 'all' || (changes.get(id)?.size ?? 0) > 0);
  const ids = await to.query<Record<LoginProvider, string>>('SELECT "googleClientId" AS "google", "microsoftClientId" AS "microsoft" FROM "login_settings"');
  const secrets = new Set((await to.query<{ name: string }>(`SELECT "name" FROM "system_secret" WHERE "value" <> ''`)).rows.map((r) => r.name));
  // Поставщик впускает, только когда есть и номер приложения, и его секрет.
  const working = LOGIN_PROVIDERS.filter((p) => (ids.rows[0]?.[p] ?? '') !== '' && secrets.has(providerSecretName(p)));
  let closed = 0;
  for (const id of people) {
    const changed = changes === 'all' ? new Set<LoginPart>() : (changes.get(id) as ReadonlySet<LoginPart>);
    // Вошёл по ссылке и ещё ничего не доказал: заведённое после неё прежним не считается, его только гасят.
    const keep = (await to.query('SELECT 1 FROM "personal_seal" WHERE "personId" = $1 AND "closedAt" IS NOT NULL', [id])).rowCount === 0;
    await dropPassword(to, id, keep, changed.has('password'));
    for (const p of LOGIN_PROVIDERS) if (changed.has(p)) await dropProvider(to, id, p, keep);
    // Код не менялся (или это неизвестно) — остаётся на месте: его спросят и у вошедшего по ссылке.
    if (changed.has('totp')) await dropTotp(to, id, keep);
    // Строка остаётся, код из копии не подходит: выданный после неё неизвестен.
    await to.query('UPDATE "recovery_code" SET "codeHash" = $2 WHERE "userId" = $1', [id, hashRecoveryCode(generateRecoveryCode())]);
    const alive = await to.query('SELECT 1 FROM "account" WHERE "userId" = $1 AND "providerId" = ANY($2)', [id, working]);
    if (changes !== 'all' && alive.rowCount !== 0) continue;
    await to.query('INSERT INTO "login_closed" ("personId") VALUES ($1) ON CONFLICT ("personId") DO NOTHING', [id]);
    closed += 1;
  }
  await endSessions(to);
  return { closed, byProvider: people.length - closed };
}

/** Отложенное раньше не перезаписывается: прежнее — то, что было до первого закрытия. */
const KEEP = 'INSERT INTO "login_kept" ("personId", "kind", "value", "changed")';
const ONCE = 'ON CONFLICT ("personId", "kind") DO NOTHING';

async function dropPassword(to: Client, id: string, keep: boolean, changed: boolean): Promise<void> {
  if (keep) await to.query(`${KEEP} SELECT "userId", 'password', "password", $2 FROM "account" WHERE "userId" = $1 AND "providerId" = 'credential' AND "password" IS NOT NULL ${ONCE}`, [id, changed]);
  await to.query(`UPDATE "account" SET "password" = NULL, "updatedAt" = now() WHERE "userId" = $1 AND "providerId" = 'credential'`, [id]);
}

async function dropProvider(to: Client, id: string, provider: LoginProvider, keep: boolean): Promise<void> {
  if (keep) await to.query(`${KEEP} SELECT "userId", "providerId", "accountId", true FROM "account" WHERE "userId" = $1 AND "providerId" = $2 ORDER BY "createdAt" LIMIT 1 ${ONCE}`, [id, provider]);
  await to.query('DELETE FROM "account" WHERE "userId" = $1 AND "providerId" = $2', [id, provider]);
}

async function dropTotp(to: Client, id: string, keep: boolean): Promise<void> {
  // Неподтверждённый секрет никто ещё не ввёл: откладывать нечего.
  if (keep) await to.query(
    `${KEEP} SELECT t."userId", 'totp', s."value", true FROM "user_totp" t JOIN "system_secret" s ON s."name" = $2 WHERE t."userId" = $1 AND t."confirmedAt" IS NOT NULL ${ONCE}`,
    [id, totpSecretName(id)],
  );
  await to.query('DELETE FROM "user_totp" WHERE "userId" = $1', [id]);
  await to.query('DELETE FROM "system_secret" WHERE "name" = $1', [totpSecretName(id)]);
}
