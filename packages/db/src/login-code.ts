// Шаг «код из приложения» при входе (карточка 1.8, Т03.10) — свой маленький плагин Better Auth.
// Встроенный плагин twoFactor Better Auth включается каждым человеком сам (с паролем, уже войдя), а в ТЗ
// один переключатель на всю установку и показ секрета при следующем входе — поэтому свой код на node:crypto.
// Устроено как у twoFactor: после входа паролем (или через Google/Microsoft) сессия сразу гасится,
// вместо неё — подписанный cookie ожидания кода; сессия создаётся только после верного кода.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware } from 'better-auth/api';
import { deleteSessionCookie, expireCookie, setSessionCookie } from 'better-auth/cookies';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp.js';

/** Сколько живёт ожидание кода после пароля. */
export const LOGIN_CODE_TTL_SECONDS = 10 * 60;
/** Неверных кодов на одно ожидание; дальше — снова пароль. */
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
const COOKIE = 'login_code';
const PREFIX = 'login-code:';
/** Куда браузер попадает после пароля, если вход шёл через поставщика (редирект, а не ответ JSON). */
export const LOGIN_CODE_PAGE = '/login?step=code';

export const totpSecretName = (userId: string): string => `totp.${userId}`;

/** Пути входа, после которых нужен код: пароль и возврат от Google/Microsoft. */
function isSignIn(path: string | undefined): boolean {
  return path === '/sign-in/email' || path === '/callback/:id';
}

export type LoginCodeMode = 'enroll' | 'code';

export interface LoginCodeState {
  readonly mode: LoginCodeMode;
  /** Только пока секрет не подтверждён (первый вход после включения). */
  readonly secret?: string;
  readonly otpauth?: string;
}

export async function totpEnabled(pool: pg.Pool): Promise<boolean> {
  const r = await pool.query<{ totpEnabled: boolean }>('SELECT "totpEnabled" FROM "login_settings"');
  return r.rows[0]?.totpEnabled ?? false;
}

/** Состояние шага кода для человека: подтверждён — просто код; нет — показать (и при надобности завести) секрет. */
async function stateFor(pool: pg.Pool, userId: string, email: string, fresh: boolean): Promise<LoginCodeState> {
  const t = await pool.query<{ confirmedAt: Date | null }>('SELECT "confirmedAt" FROM "user_totp" WHERE "userId" = $1', [userId]);
  if (t.rows[0]?.confirmedAt) return { mode: 'code' };
  let secret: string | undefined;
  if (!fresh) {
    const s = await pool.query<{ value: string }>('SELECT "value" FROM "system_secret" WHERE "name" = $1', [totpSecretName(userId)]);
    secret = s.rows[0]?.value;
  }
  if (secret === undefined) {
    // Новый неподтверждённый секрет на каждое ожидание после пароля: прежний неподтверждённый больше не годится.
    secret = generateTotpSecret();
    await pool.query(
      `INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2) ON CONFLICT ("name") DO UPDATE SET "value" = EXCLUDED."value"`,
      [totpSecretName(userId), secret],
    );
    await pool.query(
      `INSERT INTO "user_totp" ("userId") VALUES ($1) ON CONFLICT ("userId") DO UPDATE SET "confirmedAt" = NULL, "lastStep" = NULL`,
      [userId],
    );
  }
  return { mode: 'enroll', secret, otpauth: otpauthUri(secret, email) };
}

interface Pending {
  readonly userId: string;
  readonly attempts: number;
}

/** Неверный код при входе (или попытки кончились) — для записи в журнал (карточка 2.2); бросает — вход отклонён. */
export type OnBadLoginCode = (userId: string, reason: 'wrong-login-code' | 'too-many-attempts') => Promise<void>;

export function loginCodePlugin(pool: pg.Pool, now: () => number = Date.now, onBadCode?: OnBadLoginCode): BetterAuthPlugin {
  async function reportBadCode(userId: string, reason: 'wrong-login-code' | 'too-many-attempts'): Promise<void> {
    if (!onBadCode) return;
    try {
      await onBadCode(userId, reason);
    } catch {
      // Журнал недоступен — попытка не проходит молча: отказ «служба недоступна» (Т13.02).
      throw new APIError('SERVICE_UNAVAILABLE', { message: 'journal unavailable', code: 'JOURNAL_UNAVAILABLE' });
    }
  }

  async function readPending(identifier: string): Promise<Pending | null> {
    const r = await pool.query<{ value: string }>('SELECT "value" FROM "verification" WHERE "identifier" = $1 AND "expiresAt" > now()', [
      PREFIX + identifier,
    ]);
    const raw = r.rows[0]?.value;
    if (raw === undefined) return null;
    try {
      const v = JSON.parse(raw) as Partial<Pending>;
      if (typeof v.userId === 'string' && typeof v.attempts === 'number') return { userId: v.userId, attempts: v.attempts };
    } catch {
      // ниже — null
    }
    return null;
  }

  /**
   * Занимает одну попытку ввода кода одной операцией в базе, до проверки кода: одновременные запросы с одним
   * cookie не обходят предел — каждый либо получает свою попытку (номер в ответе), либо ничего.
   * null — ожидания нет, оно истекло или попытки кончились.
   */
  async function reserveAttempt(identifier: string): Promise<Pending | null> {
    const r = await pool.query<{ value: string }>(
      `UPDATE "verification"
       SET "value" = jsonb_set("value"::jsonb, '{attempts}', to_jsonb(("value"::jsonb->>'attempts')::int + 1))::text
       WHERE "identifier" = $1 AND "expiresAt" > now()
         -- CASE: разбор JSON только у строки этого ожидания (в verification лежат и чужие, не-JSON значения).
         AND CASE WHEN "identifier" = $1 THEN ("value"::jsonb->>'attempts')::int < $2 ELSE false END
       RETURNING "value"`,
      [PREFIX + identifier, LOGIN_CODE_MAX_ATTEMPTS],
    );
    const raw = r.rows[0]?.value;
    if (raw === undefined) return null;
    const v = JSON.parse(raw) as Partial<Pending>;
    return typeof v.userId === 'string' && typeof v.attempts === 'number' ? { userId: v.userId, attempts: v.attempts } : null;
  }

  return {
    id: 'login-code',
    hooks: {
      after: [
        {
          matcher: (ctx) => isSignIn(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const data = ctx.context.newSession;
            if (!data) return;
            if (!(await totpEnabled(pool))) return;
            // Пароль (или поставщик) верен, но без кода сессии нет: гасим только что созданную.
            deleteSessionCookie(ctx, true);
            await ctx.context.internalAdapter.deleteSession(data.session.token);
            ctx.context.setNewSession(null);
            const identifier = randomBytes(24).toString('base64url');
            await pool.query('INSERT INTO "verification" ("identifier", "value", "expiresAt") VALUES ($1, $2, $3)', [
              PREFIX + identifier,
              JSON.stringify({ userId: data.user.id, attempts: 0 } satisfies Pending),
              new Date(now() + LOGIN_CODE_TTL_SECONDS * 1000),
            ]);
            const cookie = ctx.context.createAuthCookie(COOKIE, { maxAge: LOGIN_CODE_TTL_SECONDS });
            await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes);
            const state = await stateFor(pool, data.user.id, data.user.email, true);
            if (ctx.path === '/callback/:id') {
              // Возврат от поставщика — переход браузера, не запрос интерфейса: ведём на шаг кода.
              ctx.setHeader('Location', LOGIN_CODE_PAGE);
              return ctx.json(null, { status: 302 });
            }
            return ctx.json({ loginCode: state });
          }),
        },
      ],
    },
    endpoints: {
      loginCodeState: createAuthEndpoint('/login-code/state', { method: 'GET' }, async (ctx) => {
        const cookie = ctx.context.createAuthCookie(COOKIE);
        const identifier = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
        const pending = identifier ? await readPending(identifier) : null;
        if (!pending) throw new APIError('UNAUTHORIZED', { message: 'no pending login', code: 'NO_PENDING_LOGIN' });
        const user = await ctx.context.internalAdapter.findUserById(pending.userId);
        if (!user) throw new APIError('UNAUTHORIZED', { message: 'no pending login', code: 'NO_PENDING_LOGIN' });
        return ctx.json({ loginCode: await stateFor(pool, user.id, user.email, false) });
      }),

      loginCodeVerify: createAuthEndpoint('/login-code/verify', { method: 'POST' }, async (ctx) => {
        const body = (ctx.body ?? {}) as { code?: unknown };
        const code = typeof body.code === 'string' ? body.code : '';
        const cookie = ctx.context.createAuthCookie(COOKIE);
        const identifier = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
        if (!identifier) {
          expireCookie(ctx, cookie);
          throw new APIError('UNAUTHORIZED', { message: 'no pending login', code: 'NO_PENDING_LOGIN' });
        }
        const pending = await reserveAttempt(identifier);
        if (!pending) {
          // Попыток не осталось (или ожидание истекло): ожидание гасим, дальше — снова пароль.
          const exhausted = (await readPending(identifier)) !== null;
          await pool.query('DELETE FROM "verification" WHERE "identifier" = $1', [PREFIX + identifier]);
          expireCookie(ctx, cookie);
          if (exhausted) throw new APIError('UNAUTHORIZED', { message: 'too many attempts', code: 'TOO_MANY_ATTEMPTS' });
          throw new APIError('UNAUTHORIZED', { message: 'no pending login', code: 'NO_PENDING_LOGIN' });
        }
        const s = await pool.query<{ value: string }>('SELECT "value" FROM "system_secret" WHERE "name" = $1', [totpSecretName(pending.userId)]);
        const t = await pool.query<{ lastStep: string | null }>('SELECT "lastStep" FROM "user_totp" WHERE "userId" = $1', [pending.userId]);
        const secret = s.rows[0]?.value;
        const lastStep = t.rows[0]?.lastStep ?? null;
        const step = secret === undefined || t.rowCount === 0 ? null : verifyTotp(secret, code, now(), lastStep === null ? null : Number(lastStep));
        // Шаг засчитывается одним запросом: два одновременных входа одним кодом — проходит только один.
        const accepted =
          step !== null &&
          (
            await pool.query(
              `UPDATE "user_totp" SET "lastStep" = $2, "confirmedAt" = COALESCE("confirmedAt", now())
               WHERE "userId" = $1 AND ("lastStep" IS NULL OR "lastStep" < $2)`,
              [pending.userId, step],
            )
          ).rowCount === 1;
        if (!accepted) {
          // Попытка уже засчитана в reserveAttempt; последняя гасит ожидание.
          if (pending.attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
            await pool.query('DELETE FROM "verification" WHERE "identifier" = $1', [PREFIX + identifier]);
            expireCookie(ctx, cookie);
            await reportBadCode(pending.userId, 'too-many-attempts');
            throw new APIError('UNAUTHORIZED', { message: 'too many attempts', code: 'TOO_MANY_ATTEMPTS' });
          }
          await reportBadCode(pending.userId, 'wrong-login-code');
          throw new APIError('UNAUTHORIZED', { message: 'bad code', code: 'BAD_CODE' });
        }
        // Ожидание одноразовое: удалено — значит, этим cookie второй сеанс не создать.
        const consumed = await pool.query('DELETE FROM "verification" WHERE "identifier" = $1', [PREFIX + identifier]);
        if (consumed.rowCount !== 1) throw new APIError('UNAUTHORIZED', { message: 'no pending login', code: 'NO_PENDING_LOGIN' });
        const user = await ctx.context.internalAdapter.findUserById(pending.userId);
        if (!user) throw new APIError('UNAUTHORIZED', { message: 'no pending login', code: 'NO_PENDING_LOGIN' });
        const session = await ctx.context.internalAdapter.createSession(user.id);
        if (!session) throw new APIError('INTERNAL_SERVER_ERROR', { message: 'failed to create session' });
        await setSessionCookie(ctx, { session, user });
        expireCookie(ctx, cookie);
        return ctx.json({ ok: true });
      }),
    },
  } satisfies BetterAuthPlugin;
}
