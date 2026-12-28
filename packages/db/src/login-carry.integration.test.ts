// Вход людей при возврате базы из копии (карточка 7.11, #652; Т01.23–Т01.25) на настоящем PostgreSQL: две базы, живая и поднятая.
// Адрес — TEST_DATABASE_URL, свои базы файла.
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from 'better-auth/crypto';
import { carryLogin, closeLogins, LoginEmailTakenError, openDatabase, type Auth, type Database, type LoginPart } from './index.js';
import { hashRecoveryCode } from './auth.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const ORIGIN = 'http://system.test';
const MASTER = 'master@example.com';
const OLD = 'old-password-0001';
const NEW = 'new-password-0002';
const LIVE = 'system_login_live_test';
const COPY = 'system_login_copy_test';
const urlOf = (name: string): string => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};

describe.skipIf(url === '')('вход после возврата базы из копии на настоящем PostgreSQL (7.11)', () => {
  const server = new pg.Client({ connectionString: url });
  let live: pg.Client;
  let copy: pg.Client;
  const opened: Database[] = [];
  let hashes: { old: string; fresh: string };
  /** Код Мастера из копии. */
  let oldCode = '';
  let masterId = '';

  const base = async (name: string): Promise<{ db: Database; auth: Auth; journal: ReturnType<typeof memoryJournal> }> => {
    const db = openDatabase({ connectionString: urlOf(name) }, { log: () => undefined });
    opened.push(db);
    await db.migrate();
    const journal = memoryJournal();
    return { db, auth: await db.openAuth(journal), journal };
  };
  const addPerson = async (q: pg.Client, email: string, password: string | null = hashes.old, id?: string): Promise<string> => {
    const r = await q.query<{ id: string }>('INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES (coalesce($2::uuid, gen_random_uuid()), $1, $1, true) RETURNING "id"', [email, id ?? null]);
    const person = r.rows[0]?.id as string;
    if (password !== null) await q.query(`INSERT INTO "account" ("accountId", "providerId", "userId", "password", "updatedAt") VALUES ($1::text, 'credential', $1::text::uuid, $2, now())`, [person, password]);
    return person;
  };
  const bind = (q: pg.Client, id: string, provider: string, account: string) =>
    q.query('INSERT INTO "account" ("accountId", "providerId", "userId", "updatedAt") VALUES ($1, $2, $3, now())', [account, provider, id]);
  const withTotp = async (q: pg.Client, id: string, secret: string): Promise<void> => {
    await q.query('INSERT INTO "user_totp" ("userId", "confirmedAt", "lastStep") VALUES ($1, now(), 7) ON CONFLICT ("userId") DO UPDATE SET "confirmedAt" = now()', [id]);
    await q.query('INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2) ON CONFLICT ("name") DO UPDATE SET "value" = EXCLUDED."value"', [`totp.${id}`, secret]);
  };
  const setPassword = (q: pg.Client, id: string, hash: string) => q.query(`UPDATE "account" SET "password" = $2 WHERE "userId" = $1 AND "providerId" = 'credential'`, [id, hash]);
  const signIn = async (auth: Auth, email: string, password: string): Promise<number> =>
    (await auth.handle(new Request(`${ORIGIN}/api/auth/sign-in/email`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ email, password }) }))).status;
  /** Вход через Google целиком; вместо Google отвечает заглушка: почта подтверждена, учётная запись новая. Куда привёл браузер и дан ли сеанс. */
  const viaGoogle = async (auth: Auth, email: string): Promise<{ to: string | null; session: boolean }> => {
    const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
    const idToken = `${b64({ alg: 'none' })}.${b64({ sub: `g-${email}`, email, email_verified: true, name: email })}.x`;
    vi.stubGlobal('fetch', async () => Response.json({ access_token: 'a', token_type: 'Bearer', expires_in: 60, id_token: idToken }));
    const start = await auth.handle(
      new Request(`${ORIGIN}/api/auth/sign-in/social`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ provider: 'google', callbackURL: '/home', errorCallbackURL: '/login?error=provider' }) }),
    );
    const { url: there } = (await start.json()) as { url: string };
    const cookie = start.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const back = await auth.handle(new Request(`${ORIGIN}/api/auth/callback/google?code=c&state=${encodeURIComponent(new URL(there).searchParams.get('state') ?? '')}`, { headers: { cookie } }));
    return { to: back.headers.get('location'), session: back.headers.getSetCookie().some((c) => /session_token=[^;]/.test(c)) };
  };
  afterEach(() => void vi.unstubAllGlobals());
  const rows = async (q: pg.Client, sql: string, params: unknown[] = []): Promise<unknown[]> => (await q.query(sql, params)).rows as unknown[];
  /** Как возврат: в транзакции поднятой базы. */
  const inCopy = async <T>(work: () => Promise<T>): Promise<T> => {
    await copy.query('BEGIN');
    try {
      const r = await work();
      await copy.query('COMMIT');
      return r;
    } catch (err) {
      await copy.query('ROLLBACK');
      throw err;
    }
  };

  beforeAll(async () => {
    await server.connect();
    hashes = { old: await hashPassword(OLD), fresh: await hashPassword(NEW) };
  });
  /** Живая база с Мастером; copyNow снимает с неё копию. */
  const drop = async (): Promise<void> => {
    await live?.end();
    await copy?.end();
    for (const db of opened.splice(0)) await db.close();
    for (const name of [COPY, LIVE]) await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  };
  let auth: Auth;
  beforeEach(async () => {
    await drop();
    await server.query(`CREATE DATABASE ${LIVE}`);
    live = new pg.Client({ connectionString: urlOf(LIVE) });
    await live.connect();
    auth = (await base(LIVE)).auth;
    const made = await auth.createMaster(MASTER, OLD);
    if (!made.ok) throw new Error(made.error);
    [masterId, oldCode] = [made.userId, made.recoveryCode];
  });
  async function copyNow(): Promise<void> {
    await live.end();
    for (const db of opened.splice(0)) await db.close();
    await server.query(`CREATE DATABASE ${COPY} TEMPLATE ${LIVE}`);
    live = new pg.Client({ connectionString: urlOf(LIVE) });
    copy = new pg.Client({ connectionString: urlOf(COPY) });
    await live.connect();
    await copy.connect();
    auth = (await base(LIVE)).auth;
  }
  afterAll(async () => {
    await drop();
    await server.end();
  });

  describe('возврат в работающей Системе: carryLogin', () => {
    it('пароль, код из приложения, привязки, запасной код и настройки входа — последние; старые из копии не действуют; все входят заново', async () => {
      const [anna, boris] = [await addPerson(live, 'anna@example.com'), await addPerson(live, 'boris@example.com')];
      await withTotp(live, anna, 'OLDSECRET');
      await bind(live, boris, 'google', 'g-old');
      await signIn(auth, MASTER, OLD);
      await copyNow();
      await setPassword(live, anna, hashes.fresh);
      await withTotp(live, anna, 'NEWSECRET');
      await live.query(`DELETE FROM "account" WHERE "userId" = $1 AND "providerId" = 'google'`, [boris]);
      await bind(live, boris, 'microsoft', 'm-new');
      const newCode = await auth.revokeRecoveryCode({ id: masterId, email: MASTER });
      await auth.setProvider('microsoft', 'client-ms', 'secret-ms', { id: masterId, email: MASTER });
      expect((await rows(copy, 'SELECT 1 FROM "session"')).length).toBe(1);

      expect(await inCopy(() => carryLogin(live, copy))).toEqual({ carried: 3, missing: 0 });

      expect(await rows(copy, 'SELECT 1 FROM "session" UNION ALL SELECT 1 FROM "verification"')).toEqual([]);
      for (const table of ['account', 'user_totp', 'recovery_code', 'login_settings', 'installation', 'system_secret']) {
        const all = `SELECT to_jsonb(x) AS r FROM "${table}" x ORDER BY to_jsonb(x)::text`;
        expect(await rows(copy, all), table).toEqual(await rows(live, all));
      }
      const { auth: restored } = await base(COPY);
      expect([await signIn(restored, 'anna@example.com', OLD), await signIn(restored, 'anna@example.com', NEW), await signIn(restored, 'boris@example.com', OLD)]).toEqual([401, 200, 200]);
      expect(await restored.loginProviders()).toEqual({ google: false, microsoft: true });
      expect((await restored.redeemRecoveryCode(oldCode)).ok).toBe(false);
      expect((await restored.redeemRecoveryCode(newCode as string)).ok).toBe(true);
    });

    it('Мастер, назначенный после копии, переносится вместе с записью; пришедшие после копии только посчитаны; кого в живой нет — войти нечем', async () => {
      const gone = await addPerson(live, 'gone@example.com');
      await withTotp(live, gone, 'GONE');
      await copyNow();
      await live.query('DELETE FROM "user" WHERE "id" = $1', [gone]);
      const next = await addPerson(live, 'next@example.com', hashes.fresh);
      const late = await addPerson(live, 'late@example.com');
      await withTotp(live, late, 'LATE');
      await live.query('UPDATE "installation" SET "masterUserId" = $1', [next]);

      expect(await inCopy(() => carryLogin(live, copy))).toEqual({ carried: 2, missing: 1 });
      expect(await rows(copy, 'SELECT "email" FROM "user" ORDER BY "email"')).toEqual([{ email: 'gone@example.com' }, { email: MASTER }, { email: 'next@example.com' }]);
      expect(await rows(copy, 'SELECT "masterUserId" AS id FROM "installation"')).toEqual([{ id: next }]);
      expect(await rows(copy, 'SELECT 1 FROM "account" WHERE "userId" = $1', [gone])).toEqual([]);
      expect(await rows(copy, `SELECT "name" FROM "system_secret" WHERE "name" LIKE 'totp.%'`)).toEqual([]);
      const { auth: restored } = await base(COPY);
      expect(await signIn(restored, 'next@example.com', NEW)).toBe(200);
      expect(await signIn(restored, 'gone@example.com', OLD)).toBe(401);
      // И через Google по той же почте тоже: вход закрыт ему одному.
      expect(await rows(copy, 'SELECT "personId" AS id FROM "login_closed"')).toEqual([{ id: gone }]);
      await restored.setProvider('google', 'client-g', 'secret-g', { id: next, email: 'next@example.com' });
      expect((await viaGoogle(restored, 'gone@example.com')).session).toBe(false);
      expect((await viaGoogle(restored, 'next@example.com')).session).toBe(true);
    });

    it('личное, закрытое до возврата, остаётся закрытым: дата, номер ключа и отложенное — из живой базы; доказанное снова не закрывается', async () => {
      const anna = await addPerson(live, 'anna@example.com');
      const boris = await addPerson(live, 'boris@example.com');
      // Борис на день копии ещё не доказал, а потом доказал.
      await live.query(`INSERT INTO "personal_seal" ("personId", "generation", "closedAt") VALUES ($1, 2, now())`, [boris]);
      await copyNow();
      await live.query(`INSERT INTO "personal_seal" ("personId", "generation", "closedAt") VALUES ($1, 3, '2026-12-01T10:00:00Z')`, [anna]);
      await live.query(`INSERT INTO "login_kept" ("personId", "kind", "value", "changed") VALUES ($1, 'password', $2, false)`, [anna, hashes.old]);
      await setPassword(live, anna, hashes.fresh);
      await live.query('UPDATE "personal_seal" SET "closedAt" = NULL WHERE "personId" = $1', [boris]);

      await inCopy(() => carryLogin(live, copy));
      const seals = 'SELECT "personId", "generation", "closedAt" FROM "personal_seal" ORDER BY "generation"';
      expect(await rows(copy, seals)).toEqual([
        { personId: boris, generation: 2, closedAt: null },
        { personId: anna, generation: 3, closedAt: new Date('2026-12-01T10:00:00Z') },
      ]);
      expect(await rows(copy, 'SELECT "personId", "kind", "value" FROM "login_kept"')).toEqual([{ personId: anna, kind: 'password', value: hashes.old }]);
    });

    it('почта — последняя, и двое могли ею обменяться; занята другой записью копии — отказ, поднятая база прежняя', async () => {
      const [anna, boris] = [await addPerson(live, 'anna@example.com'), await addPerson(live, 'boris@example.com', hashes.fresh)];
      await copyNow();
      await live.query(`UPDATE "user" SET "email" = 'x' WHERE "id" = $1`, [anna]);
      await live.query(`UPDATE "user" SET "email" = 'anna@example.com' WHERE "id" = $1`, [boris]);
      await live.query(`UPDATE "user" SET "email" = 'boris@example.com' WHERE "id" = $1`, [anna]);
      await inCopy(() => carryLogin(live, copy));
      expect(await rows(copy, 'SELECT "id", "email" FROM "user" WHERE "id" <> $1 ORDER BY "email"', [masterId])).toEqual([{ id: boris, email: 'anna@example.com' }, { id: anna, email: 'boris@example.com' }]);

      // Мастером стал новый человек с почтой того, кого в живой базе уже нет.
      await live.query('DELETE FROM "user" WHERE "id" = $1', [anna]);
      const heir = await addPerson(live, 'boris@example.com');
      await live.query('UPDATE "installation" SET "masterUserId" = $1', [heir]);
      const before = await rows(copy, 'SELECT "id", "email" FROM "user" ORDER BY "id"');
      await expect(inCopy(() => carryLogin(live, copy))).rejects.toBeInstanceOf(LoginEmailTakenError);
      expect(await rows(copy, 'SELECT "id", "email" FROM "user" ORDER BY "id"')).toEqual(before);
    });
  });

  describe('подъём после гибели сервера: closeLogins', () => {
    const changes = (...list: [string, ...LoginPart[]][]) => new Map(list.map(([id, ...parts]) => [id, new Set(parts)] as const));
    const kept = () => rows(copy, 'SELECT "personId" AS id, "kind", "value", "changed" FROM "login_kept" ORDER BY "personId", "kind"');

    it('менял вход — не подходит ни пароль, ни запасной код из копии, прежнее отложено, а не стёрто; остальные входят как раньше', async () => {
      const anna = await addPerson(live, 'anna@example.com');
      await addPerson(live, 'boris@example.com');
      await withTotp(live, anna, 'OLDSECRET');
      await copyNow();
      expect(await inCopy(() => closeLogins(copy, changes([anna, 'totp'], [masterId, 'recovery-code'])))).toEqual({ closed: 2, byProvider: 0 });
      const { auth: restored, journal } = await base(COPY);
      expect([await signIn(restored, 'anna@example.com', OLD), await signIn(restored, MASTER, OLD), await signIn(restored, 'boris@example.com', OLD)]).toEqual([401, 401, 200]);
      expect((await restored.redeemRecoveryCode(oldCode)).ok).toBe(false);
      expect(await rows(copy, 'SELECT 1 FROM "recovery_code"')).toHaveLength(1);
      expect(await kept()).toEqual(
        expect.arrayContaining([
          { id: anna, kind: 'password', value: hashes.old, changed: false },
          { id: anna, kind: 'totp', value: 'OLDSECRET', changed: true },
          { id: masterId, kind: 'password', value: expect.any(String), changed: false },
        ]),
      );
      expect(await kept()).toHaveLength(3);
      expect(await rows(copy, 'SELECT "personId" AS id FROM "login_closed" ORDER BY 1')).toEqual([anna, masterId].sort().map((id) => ({ id })));
      expect(JSON.stringify(journal.records)).not.toMatch(/OLDSECRET|scrypt/);
      expect(await rows(copy, 'SELECT 1 FROM "user_totp"')).toEqual([]);
    });

    it.each([['менял вход'], ['список потерян']])('копия снята после входа по ссылке без доказательства, %s: заведённое по ссылке доказательством не становится, отложенное и закрытое на месте', async (how) => {
      const anna = await addPerson(live, 'anna@example.com', hashes.fresh);
      const vera = await addPerson(live, 'vera@example.com', hashes.fresh);
      for (const id of [anna, vera]) {
        await live.query(`INSERT INTO "personal_seal" ("personId", "generation", "closedAt") VALUES ($1, 2, '2026-12-01T10:00:00Z')`, [id]);
        await withTotp(live, id, 'AFTERLINK');
        await bind(live, id, 'google', `after-${id}`);
      }
      // У Веры до ссылки пароля не было: отложенного нет, и пароль со страницы ссылки его не заменит.
      await live.query(`INSERT INTO "login_kept" ("personId", "kind", "value", "changed") VALUES ($1, 'password', $2, false)`, [anna, hashes.old]);
      await copyNow();
      const all = new Set<LoginPart>(['password', 'totp', 'google']);
      await inCopy(() => closeLogins(copy, how === 'список потерян' ? 'all' : new Map([[anna, all], [vera, all]])));

      expect(await rows(copy, 'SELECT "personId", "kind", "value" FROM "login_kept" WHERE "personId" = ANY($1)', [[anna, vera]])).toEqual([{ personId: anna, kind: 'password', value: hashes.old }]);
      expect(await rows(copy, `SELECT 1 AS "x" FROM "account" WHERE "providerId" = 'credential' AND "password" IS NOT NULL AND "userId" = ANY($1)`, [[anna, vera]])).toEqual([]);
      expect(await rows(copy, 'SELECT "generation", "closedAt" FROM "personal_seal"')).toEqual(Array.from({ length: 2 }, () => ({ generation: 2, closedAt: new Date('2026-12-01T10:00:00Z') })));
      expect(await rows(copy, 'SELECT count(*)::int AS "n" FROM "login_closed" WHERE "personId" = ANY($1)', [[anna, vera]])).toEqual([{ n: 2 }]);
    });

    it('жива неизменная привязка к настроенному поставщику — ссылка не нужна; снятая после копии не оживает', async () => {
      const [anna, boris, dina] = [await addPerson(live, 'anna@example.com'), await addPerson(live, 'boris@example.com'), await addPerson(live, 'dina@example.com')];
      await bind(live, anna, 'google', 'g-anna');
      await bind(live, boris, 'google', 'g-boris');
      await bind(live, dina, 'microsoft', 'm-dina');
      await auth.setProvider('google', 'client-g', 'secret-g', { id: masterId, email: MASTER });
      await copyNow();
      expect(await inCopy(() => closeLogins(copy, changes([anna, 'password'], [boris, 'google'], [dina, 'password'])))).toEqual({ closed: 2, byProvider: 1 });
      expect(await rows(copy, `SELECT "userId" AS id FROM "account" WHERE "providerId" = 'google'`)).toEqual([{ id: anna }]);
      expect(await rows(copy, `SELECT "value", "changed" FROM "login_kept" WHERE "kind" = 'google'`)).toEqual([{ value: 'g-boris', changed: true }]);
      const { auth: restored } = await base(COPY);
      expect(await signIn(restored, 'anna@example.com', OLD)).toBe(401);
    });

    it('номер приложения есть, а секрета в копии нет: такой поставщик никого не впустит — вход закрыт', async () => {
      const anna = await addPerson(live, 'anna@example.com');
      await bind(live, anna, 'google', 'g-anna');
      await auth.setProvider('google', 'client-g', 'secret-g', { id: masterId, email: MASTER });
      await live.query(`DELETE FROM "system_secret" WHERE "name" = 'google.client_secret'`);
      await copyNow();
      expect(await inCopy(() => closeLogins(copy, changes([anna, 'password'])))).toEqual({ closed: 1, byProvider: 0 });
    });

    it('список потерян — вход закрыт всем, и с живой привязкой; привязка и код из приложения на месте; повтор ничего не теряет', async () => {
      const anna = await addPerson(live, 'anna@example.com');
      await bind(live, anna, 'google', 'g-anna');
      await withTotp(live, anna, 'SECRET');
      await auth.setProvider('google', 'client-g', 'secret-g', { id: masterId, email: MASTER });
      await copyNow();
      expect(await inCopy(() => closeLogins(copy, 'all'))).toEqual({ closed: 2, byProvider: 0 });
      const first = await kept();
      expect(await inCopy(() => closeLogins(copy, 'all'))).toEqual({ closed: 2, byProvider: 0 });
      expect(await kept()).toEqual(first);
      expect(await rows(copy, `SELECT "accountId" FROM "account" WHERE "providerId" = 'google'`)).toEqual([{ accountId: 'g-anna' }]);
      expect(await rows(copy, `SELECT "value" FROM "system_secret" WHERE "name" = $1`, [`totp.${anna}`])).toEqual([{ value: 'SECRET' }]);
    });

    it('отметка закрывает любой вход, даже верный пароль: 403 LOGIN_CLOSED, сеанса нет, в журнале причина; сняли — входит', async () => {
      const { auth: restored, journal } = await base(LIVE);
      await live.query('INSERT INTO "login_closed" ("personId") VALUES ($1)', [masterId]);
      const r = await restored.signIn(MASTER, OLD, new Headers({ origin: ORIGIN }));
      expect([r.status, await r.json()]).toEqual([403, expect.objectContaining({ code: 'LOGIN_CLOSED' })]);
      expect(await rows(live, 'SELECT 1 FROM "session"')).toEqual([]);
      expect(journal.records.map((x) => [x.action, x.change])).toContainEqual(['auth.sign-in-failed', { reason: { after: 'login-closed' } }]);
      // Со вторым шагом то же: до кода дело не доходит.
      await live.query('UPDATE "login_settings" SET "totpEnabled" = true');
      expect((await restored.signIn(MASTER, OLD, new Headers({ origin: ORIGIN }))).status).toBe(403);
      await live.query('DELETE FROM "login_closed"');
      await live.query('UPDATE "login_settings" SET "totpEnabled" = false');
      expect(await signIn(restored, MASTER, OLD)).toBe(200);
    });

    it('закрытый вход через Google не заводит и привязки: потом она сошла бы за прежнюю; сняли отметку — заводит и впускает', async () => {
      const anna = await addPerson(live, 'anna@example.com');
      await auth.setProvider('google', 'client-g', 'secret-g', { id: masterId, email: MASTER });
      const { auth: restored, journal } = await base(LIVE);
      await live.query('INSERT INTO "login_closed" ("personId") VALUES ($1)', [anna]);
      const google = `SELECT "accountId" FROM "account" WHERE "providerId" = 'google'`;
      const shut = await viaGoogle(restored, 'anna@example.com');
      expect([shut.session, shut.to]).toEqual([false, expect.stringMatching(/^\/login\?error=/)]);
      expect(await rows(live, google)).toEqual([]);
      expect(journal.records.map((x) => [x.action, x.change])).toContainEqual(['auth.sign-in-failed', { reason: { after: 'login-closed' } }]);
      await live.query('DELETE FROM "login_closed"');
      expect(await viaGoogle(restored, 'anna@example.com')).toEqual({ to: '/home', session: true });
      expect(await rows(live, google)).toEqual([{ accountId: 'g-anna@example.com' }]);
      // Привязка уже есть, вход закрыт: сеанса тоже нет.
      await live.query('INSERT INTO "login_closed" ("personId") VALUES ($1)', [anna]);
      expect(await viaGoogle(restored, 'anna@example.com')).toEqual({ to: expect.stringMatching(/^\/login\?error=provider&error=LOGIN_CLOSED/), session: false });
    });

    it('никто не менял вход — ничего не закрыто, но сеансы из копии не действуют', async () => {
      await signIn(auth, MASTER, OLD);
      await copyNow();
      expect(await inCopy(() => closeLogins(copy, new Map()))).toEqual({ closed: 0, byProvider: 0 });
      expect(await rows(copy, 'SELECT 1 FROM "session"')).toEqual([]);
      expect(await rows(copy, 'SELECT "codeHash" FROM "recovery_code"')).toEqual([{ codeHash: hashRecoveryCode(oldCode) }]);
    });
  });
});
