// Интеграционные тесты входа на настоящем PostgreSQL (карточка 1.3): отказ повторного установщика,
// одноразовость запасного кода, отказ регистрации, UUID записей. Адрес базы — TEST_DATABASE_URL, как у шва (1.1).
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Auth, type Database } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGIN = 'http://system.test';
const quiet = () => undefined;

function json(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}

/** Cookie сессии из ответа на вход — для следующего запроса. */
function cookieOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

/** Своя база для этого файла: тесты шва (db.integration.test.ts) идут параллельно и пересоздают схему в общей. */
const OWN_DB = 'system_auth_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

describe.skipIf(url === '')('вход на настоящем PostgreSQL', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let auth: Auth;
  let journal: ReturnType<typeof memoryJournal>;

  async function signIn(email: string, password: string): Promise<Response> {
    return auth.handle(json('/api/auth/sign-in/email', { email, password }));
  }

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    auth = await db.openAuth(journal);
    return async () => {
      await db.close();
    };
  });

  it('свежая установка: Мастера нет, учётных записей нет (Т01.01)', async () => {
    expect(await auth.hasMaster()).toBe(false);
    expect((await admin.query('SELECT 1 FROM "user"')).rowCount).toBe(0);
  });

  it('установщик создаёт Мастера, повторный установщик — отказ (Т03.08)', async () => {
    const first = await auth.createMaster('Master@Example.com', 'p'.repeat(16));
    expect(first.ok).toBe(true);
    expect(await auth.hasMaster()).toBe(true);
    expect(await auth.createMaster('other@example.com', 'q'.repeat(16))).toEqual({ ok: false, error: 'installed' });
    expect((await admin.query('SELECT 1 FROM "user"')).rowCount).toBe(1);
  });

  it('два установщика одновременно: Мастер один', async () => {
    const results = await Promise.all([1, 2, 3].map((n) => auth.createMaster(`m${n}@example.com`, 'p'.repeat(16))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await admin.query('SELECT 1 FROM "user"')).rowCount).toBe(1);
  });

  it('установщик не берёт короткий пароль и кривую почту', async () => {
    expect(await auth.createMaster('master@example.com', 'short')).toEqual({ ok: false, error: 'bad-password' });
    expect(await auth.createMaster('no-at-sign', 'p'.repeat(16))).toEqual({ ok: false, error: 'bad-email' });
    expect(await auth.hasMaster()).toBe(false);
  });

  it('запасной код хранится только хешем', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    const stored = await admin.query<{ codeHash: string }>('SELECT "codeHash" FROM "recovery_code"');
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.codeHash).not.toContain(r.recoveryCode.replaceAll('-', ''));
    const dump = JSON.stringify((await admin.query('SELECT * FROM "recovery_code"')).rows);
    expect(dump).not.toContain(r.recoveryCode);
  });

  it('установщик (карточка 1.12): до «код сохранён» тот же браузер получает новый код, прежний гаснет', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    expect(await auth.installPending(r.installToken)).toBe(true);
    expect(await auth.installPending('forged-token-0123456789')).toBe(false);
    expect(await auth.installPending('')).toBe(false);
    expect(await auth.reissueInstallCode('forged-token-0123456789')).toBeNull();
    const next = await auth.reissueInstallCode(r.installToken);
    expect(next).not.toBeNull();
    if (next === null) return;
    expect(next).not.toBe(r.recoveryCode);
    // Журнал (карточка 2.2): перевыпуск записан ровно раз, без самого кода; поддельный токен записи не даёт.
    const reissued = journal.records.filter((e) => e.action === 'install.recovery-code-reissued');
    expect(reissued).toHaveLength(1);
    expect(reissued[0]?.person.label).toBe('master@example.com');
    expect(reissued[0]?.change).toEqual({ backup: { before: 'valid', after: 'replaced' } });
    expect(JSON.stringify(journal.records)).not.toContain(next);
    // В базе ни токена, ни кода открытым текстом.
    const dump = JSON.stringify([
      ...(await admin.query('SELECT * FROM "verification"')).rows,
      ...(await admin.query('SELECT * FROM "recovery_code"')).rows,
    ]);
    expect(dump).not.toContain(r.installToken);
    expect(dump).not.toContain(next);
    // Прежний код не работает, новый — работает.
    expect((await auth.redeemRecoveryCode(r.recoveryCode)).ok).toBe(false);
    await auth.confirmInstallCode(r.installToken);
    expect(await auth.installPending(r.installToken)).toBe(false);
    expect(await auth.reissueInstallCode(r.installToken)).toBeNull();
    expect((await auth.redeemRecoveryCode(next)).ok).toBe(true);
  });

  it('журнал недоступен — запасной код не перевыпускается, прежний в силе (карточка 2.2)', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    journal.down = true;
    await expect(auth.reissueInstallCode(r.installToken)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    journal.down = false;
    await auth.confirmInstallCode(r.installToken);
    expect((await auth.redeemRecoveryCode(r.recoveryCode)).ok).toBe(true);
  });

  it('отзыв запасного кода Мастером (Т03.12, карточка 1.15): прежний и выданное по нему гаснут, новый работает', async () => {
    expect(await auth.revokeRecoveryCode({ id: 'nobody', email: 'n@example.com' })).toBeNull();
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    // Выданное по прежнему коду: шаг установщика и разрешение задать пароль после восстановления.
    const redeemed = await auth.redeemRecoveryCode(r.recoveryCode);
    if (!redeemed.ok) throw new Error('восстановление не прошло');
    const by = { id: r.userId, email: 'master@example.com' };
    const fresh = await auth.revokeRecoveryCode(by);
    expect(fresh).not.toBeNull();
    if (fresh === null) return;
    expect(fresh).not.toBe(redeemed.newCode);
    expect((await auth.redeemRecoveryCode(redeemed.newCode)).ok).toBe(false);
    expect(await auth.setPasswordWithResetToken(redeemed.resetToken, 'n'.repeat(16), new Headers())).toBeNull();
    expect(await auth.installPending(r.installToken)).toBe(false);
    expect(await auth.reissueInstallCode(r.installToken)).toBeNull();
    // Журнал: кто, чей код, «действовал → заменён»; самого кода нет ни в журнале, ни в базе.
    const revoked = journal.records.filter((e) => e.action === 'auth.recovery-code-revoked');
    expect(revoked).toHaveLength(1);
    expect(revoked[0]?.person).toEqual({ id: r.userId, label: 'master@example.com' });
    expect(revoked[0]?.object).toEqual({ type: 'user', id: r.userId });
    expect(revoked[0]?.change).toEqual({ backup: { before: 'valid', after: 'replaced' } });
    expect(JSON.stringify(journal.records)).not.toContain(fresh);
    expect(JSON.stringify((await admin.query('SELECT * FROM "recovery_code"')).rows)).not.toContain(fresh);
    // Новый код один и работает.
    expect((await admin.query('SELECT count(*)::int AS n FROM "recovery_code"')).rows[0]).toEqual({ n: 1 });
    expect((await auth.redeemRecoveryCode(fresh)).ok).toBe(true);
  });

  it('журнал недоступен — запасной код не отзывается, прежний в силе (карточка 1.15)', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    journal.down = true;
    await expect(auth.revokeRecoveryCode({ id: r.userId, email: 'master@example.com' })).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    journal.down = false;
    expect((await auth.redeemRecoveryCode(r.recoveryCode)).ok).toBe(true);
  });

  it('установщик (карточка 1.12): шаг с кодом помнится не дольше часа', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    const left = await admin.query<{ s: number }>(
      `SELECT EXTRACT(EPOCH FROM ("expiresAt" - now()))::int AS s FROM "verification" WHERE "identifier" LIKE 'install-pending:%'`,
    );
    expect(left.rows[0]?.s).toBeGreaterThan(3500);
    expect(left.rows[0]?.s).toBeLessThanOrEqual(3600);
    await admin.query(`UPDATE "verification" SET "expiresAt" = now() - interval '1 second' WHERE "identifier" LIKE 'install-pending:%'`);
    expect(await auth.installPending(r.installToken)).toBe(false);
    expect(await auth.reissueInstallCode(r.installToken)).toBeNull();
  });

  it('Мастер входит по почте и паролю (Т03.01); неверный пароль не пускает; сессия знает Мастера', async () => {
    await auth.createMaster('master@example.com', 'p'.repeat(16));
    expect((await signIn('master@example.com', 'x'.repeat(16))).status).toBe(401);
    const ok = await signIn('Master@example.com', 'p'.repeat(16));
    expect(ok.status).toBe(200);
    const me = await auth.currentUser(new Headers({ cookie: cookieOf(ok) }));
    expect(me?.email).toBe('master@example.com');
    expect(me?.isMaster).toBe(true);
    expect(await auth.currentUser(new Headers())).toBeNull();
  });

  it('регистрация отказывает и через Better Auth напрямую (Т03.07)', async () => {
    const res = await auth.handle(json('/api/auth/sign-up/email', { email: 'stranger@example.com', password: 'p'.repeat(16), name: 'S' }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await admin.query('SELECT 1 FROM "user"')).rowCount).toBe(0);
    expect((await signIn('stranger@example.com', 'p'.repeat(16))).status).toBe(401);
  });

  it('запасной код одноразовый: верный гасится и выдаётся новый; новый работает (Т03.06)', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');

    expect(await auth.redeemRecoveryCode(`${r.recoveryCode}X`)).toEqual({ ok: false });
    const first = await auth.redeemRecoveryCode(r.recoveryCode);
    if (!first.ok) throw new Error('верный код не принят');
    expect(first.newCode).not.toBe(r.recoveryCode);
    // Старый код больше не работает.
    expect(await auth.redeemRecoveryCode(r.recoveryCode)).toEqual({ ok: false });
    // Новый — работает, и тоже один раз.
    const second = await auth.redeemRecoveryCode(first.newCode);
    expect(second.ok).toBe(true);
    expect(await auth.redeemRecoveryCode(first.newCode)).toEqual({ ok: false });
  });

  it('восстановление целиком: код → новый пароль → вход; старый пароль и старая сессия не действуют', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    const oldCookie = cookieOf(await signIn('master@example.com', 'p'.repeat(16)));

    const redeemed = await auth.redeemRecoveryCode(r.recoveryCode);
    if (!redeemed.ok) throw new Error('верный код не принят');
    const headers = new Headers({ origin: ORIGIN });
    expect(await auth.setPasswordWithResetToken(redeemed.resetToken, 'short', headers)).toBe('bad-password');
    const res = await auth.setPasswordWithResetToken(redeemed.resetToken, 'n'.repeat(16), headers);
    if (!(res instanceof Response)) throw new Error(`пароль не задан: ${String(res)}`);
    expect(res.status).toBe(200);
    const me = await auth.currentUser(new Headers({ cookie: cookieOf(res) }));
    expect(me?.isMaster).toBe(true);

    // Разрешение одноразовое.
    expect(await auth.setPasswordWithResetToken(redeemed.resetToken, 'm'.repeat(16), headers)).toBeNull();
    // Старая сессия погашена, старый пароль не пускает, новый пускает.
    expect(await auth.currentUser(new Headers({ cookie: oldCookie }))).toBeNull();
    expect((await signIn('master@example.com', 'p'.repeat(16))).status).toBe(401);
    expect((await signIn('master@example.com', 'n'.repeat(16))).status).toBe(200);
  });

  it('смена своего пароля (Т03.16, карточка 2.22): без верного текущего нет; после — старый не пускает, новый пускает, запись в журнале без пароля', async () => {
    await auth.createMaster('master@example.com', 'p'.repeat(16));
    const me = await auth.currentUser(new Headers({ cookie: cookieOf(await signIn('master@example.com', 'p'.repeat(16))) }));
    if (!me) throw new Error('вход не прошёл');
    const before = journal.records.length;

    expect(await auth.changeOwnPassword(me.id, 'x'.repeat(16), 'n'.repeat(16))).toBe('wrong-current');
    expect(await auth.changeOwnPassword(me.id, '', 'n'.repeat(16))).toBe('wrong-current');
    expect(await auth.changeOwnPassword(me.id, 'p'.repeat(16), 'short')).toBe('bad-password');
    expect(journal.records.length).toBe(before);
    expect((await signIn('master@example.com', 'p'.repeat(16))).status).toBe(200);

    expect(await auth.changeOwnPassword(me.id, 'p'.repeat(16), 'n'.repeat(16))).toBe('ok');
    expect((await signIn('master@example.com', 'p'.repeat(16))).status).toBe(401);
    expect((await signIn('master@example.com', 'n'.repeat(16))).status).toBe(200);
    // Старый пароль как текущий больше не годится.
    expect(await auth.changeOwnPassword(me.id, 'p'.repeat(16), 'm'.repeat(16))).toBe('wrong-current');

    const rec = journal.records.filter((r) => r.action === 'auth.password-changed');
    expect(rec).toHaveLength(1);
    expect(rec[0]?.person.id).toBe(me.id);
    expect(rec[0]?.object).toEqual({ type: 'user', id: me.id });
    const dump = JSON.stringify(rec);
    expect(dump).not.toContain('p'.repeat(16));
    expect(dump).not.toContain('n'.repeat(16));
  });

  it('смена своего пароля: журнал недоступен — пароль прежний', async () => {
    await auth.createMaster('master@example.com', 'p'.repeat(16));
    const me = await auth.currentUser(new Headers({ cookie: cookieOf(await signIn('master@example.com', 'p'.repeat(16))) }));
    if (!me) throw new Error('вход не прошёл');
    journal.down = true;
    await expect(auth.changeOwnPassword(me.id, 'p'.repeat(16), 'n'.repeat(16))).rejects.toThrow();
    journal.down = false;
    expect((await signIn('master@example.com', 'p'.repeat(16))).status).toBe(200);
    expect((await signIn('master@example.com', 'n'.repeat(16))).status).toBe(401);
  });

  it('идентификаторы людей, учёток и сессий — UUID (правило тимлида в #31)', async () => {
    const r = await auth.createMaster('master@example.com', 'p'.repeat(16));
    if (!r.ok) throw new Error('установщик не прошёл');
    expect(r.userId).toMatch(UUID);
    await signIn('master@example.com', 'p'.repeat(16));
    for (const table of ['user', 'account', 'session', 'installation', 'system_secret']) {
      const rows = await admin.query<{ id: string }>(`SELECT "id"::text AS id FROM "${table}"`);
      expect(rows.rowCount, table).toBeGreaterThan(0);
      for (const row of rows.rows) expect(row.id, table).toMatch(UUID);
    }
    const types = await admin.query<{ table_name: string; data_type: string }>(
      `SELECT table_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'id'`,
    );
    for (const row of types.rows) if (row.table_name !== 'pgmigrations') expect(row.data_type, row.table_name).toBe('uuid');
  });

  it('ключ подписи сессий создаётся один раз и переживает перезапуск', async () => {
    const before = await admin.query<{ value: string }>('SELECT "value" FROM "system_secret"');
    expect(before.rowCount).toBe(1);
    await db.openAuth(journal);
    const after = await admin.query<{ value: string }>('SELECT "value" FROM "system_secret"');
    expect(after.rows).toEqual(before.rows);
  });
  describe('каждое действие входа пишется в журнал (карточка 2.2, Т13.02, Т13.01)', () => {
    const PASSWORD = 'p'.repeat(16);
    const signOut = (cookie: string): Promise<Response> =>
      auth.handle(json('/api/auth/sign-out', {}, { cookie }));
    const actions = (): string[] => journal.records.map((r) => r.action);

    it('установка, вход, неудачный вход, выход и восстановление дают записи; секретов в записях нет', async () => {
      const r = await auth.createMaster('master@example.com', PASSWORD);
      if (!r.ok) throw new Error('установщик не прошёл');
      expect(journal.records[0]).toMatchObject({ action: 'install.completed', person: { id: r.userId, label: 'master@example.com' } });

      expect((await signIn(' Typed@Example.com ', 'x'.repeat(16))).status).toBeGreaterThanOrEqual(400);
      const failed = journal.records.at(-1);
      expect(failed).toMatchObject({ action: 'auth.sign-in-failed', person: { id: null, label: 'Typed@Example.com' } });

      const ok = await signIn('master@example.com', PASSWORD);
      expect(ok.status).toBe(200);
      expect(journal.records.at(-1)).toMatchObject({ action: 'auth.sign-in', person: { id: r.userId, label: 'master@example.com' } });

      expect((await signOut(cookieOf(ok))).status).toBe(200);
      expect(journal.records.at(-1)).toMatchObject({ action: 'auth.sign-out', person: { id: r.userId, label: 'master@example.com' } });

      const redeemed = await auth.redeemRecoveryCode(r.recoveryCode);
      if (!redeemed.ok) throw new Error('код не принят');
      const res = await auth.setPasswordWithResetToken(redeemed.resetToken, 'n'.repeat(16), new Headers({ origin: ORIGIN }));
      expect(res).toBeInstanceOf(Response);
      expect(actions()).toEqual([
        'install.completed',
        'auth.sign-in-failed',
        // Агент уведомлений и его чат — с первого входа (4.1); при втором входе они уже есть.
        'thing.created',
        'thing.created',
        'auth.sign-in',
        'auth.sign-out',
        'auth.recovered',
        'auth.recovered',
        'auth.sign-in',
      ]);
      // Пароли, коды и токены не попадают в записи (#76 п. 3).
      const dump = JSON.stringify(journal.records);
      for (const secret of [PASSWORD, 'x'.repeat(16), 'n'.repeat(16), r.recoveryCode, redeemed.newCode, redeemed.resetToken]) {
        expect(dump).not.toContain(secret);
      }
    });

    it('журнал недоступен — установка не проходит', async () => {
      journal.down = true;
      await expect(auth.createMaster('master@example.com', PASSWORD)).rejects.toThrow();
      expect(await auth.hasMaster()).toBe(false);
      expect((await admin.query('SELECT 1 FROM "user"')).rowCount).toBe(0);
    });

    it('журнал недоступен — вход, неудачный вход и выход отклоняются, сессия не меняется', async () => {
      await auth.createMaster('master@example.com', PASSWORD);
      const ok = await signIn('master@example.com', PASSWORD);
      expect(ok.status).toBe(200);
      const sessions = async (): Promise<number> => (await admin.query('SELECT 1 FROM "session"')).rowCount ?? 0;
      expect(await sessions()).toBe(1);

      journal.down = true;
      expect((await signIn('master@example.com', PASSWORD)).status).toBe(503);
      expect(await sessions()).toBe(1);
      expect((await signIn('master@example.com', 'x'.repeat(16))).status).toBe(503);
      expect((await signOut(cookieOf(ok))).status).toBe(503);
      expect(await sessions()).toBe(1);
      expect(await auth.currentUser(new Headers({ cookie: cookieOf(ok) }))).not.toBeNull();
    });

    it('журнал недоступен — запасной код не тратится', async () => {
      const r = await auth.createMaster('master@example.com', PASSWORD);
      if (!r.ok) throw new Error('установщик не прошёл');
      journal.down = true;
      await expect(auth.redeemRecoveryCode(r.recoveryCode)).rejects.toThrow();
      journal.down = false;
      expect((await auth.redeemRecoveryCode(r.recoveryCode)).ok).toBe(true);
    });
  });
});
