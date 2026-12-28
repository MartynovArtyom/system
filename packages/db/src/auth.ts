// Вход по почте и паролю, установщик, запасной код Мастера (карточка 1.3; Т03.01, Т03.05–Т03.08).
// Better Auth получает соединение с базой, поэтому по правилу шва он собирается здесь, в packages/db;
// наружу — только функции интерфейса Auth. SQL установщика и запасного кода — тоже здесь.
import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import type { FieldChange, Journal, JournalActor } from './journal.js';
import { ensureNotifications, notifySystem } from './notifications.js';
import { loginCodePlugin, totpEnabled, type OnBadLoginCode } from './login-code.js';

/** Пароль: не короче 12 знаков, без правил состава (ASVS 5.0, уровень 2; решение тимлида в 1.3). */
export const MIN_PASSWORD_LENGTH = 12;
/** Верхняя граница — как у Better Auth по умолчанию. */
export const MAX_PASSWORD_LENGTH = 128;
/** Сколько живёт разрешение задать новый пароль после верного запасного кода. */
export const RESET_TTL_MS = 15 * 60 * 1000;
/** Сколько установщик помнит неподтверждённый шаг «запасной код» (карточка 1.12). */
export const INSTALL_PENDING_TTL_MS = 60 * 60 * 1000;
/** Путь обработчика Better Auth. */
export const AUTH_BASE_PATH = '/api/auth';

/** Кто вошёл. Роли и права — позже (этап 10); пока Мастер — тот, кого создал установщик. */
export interface SignedInUser {
  readonly id: string;
  readonly email: string;
  readonly isMaster: boolean;
}

export type CreateMasterResult =
  | { readonly ok: true; readonly userId: string; readonly recoveryCode: string; readonly installToken: string }
  | { readonly ok: false; readonly error: 'installed' | 'bad-email' | 'bad-password' };

export type RedeemResult = { readonly ok: true; readonly resetToken: string; readonly newCode: string } | { readonly ok: false };

export interface Auth {
  /** Обработчик Better Auth для /api/auth/* (вход, выход, сессия). Регистрацию сервер отсекает до него. */
  handle(request: Request): Promise<Response>;
  /** Есть ли уже Мастер (установка пройдена). */
  hasMaster(): Promise<boolean>;
  /** Установщик: создать первого Мастера и выдать запасной код. Второй раз — отказ 'installed'. */
  createMaster(email: string, password: string): Promise<CreateMasterResult>;
  /**
   * Карточка 1.12: шаг «запасной код» установщика ещё не подтверждён в этом браузере (по installToken из createMaster).
   * Пока не подтверждён и токен жив (INSTALL_PENDING_TTL_MS), установщик возвращает на шаг с кодом.
   */
  installPending(installToken: string): Promise<boolean>;
  /** Возврат на шаг: выпускает новый запасной код, прежний гаснет. null — токен неверен, истёк или шаг подтверждён. */
  reissueInstallCode(installToken: string): Promise<string | null>;
  /** «Я сохранил код»: шаг подтверждён, токен гаснет. */
  confirmInstallCode(installToken: string): Promise<void>;
  /**
   * Запасной код: верный код гасится, сразу выдаётся новый (показывается один раз) и разрешение
   * задать новый пароль. Неверный — { ok: false }.
   */
  redeemRecoveryCode(code: string): Promise<RedeemResult>;
  /**
   * Новый пароль по разрешению из redeemRecoveryCode: разрешение одноразовое, старые сессии гаснут,
   * человек входит — ответ Better Auth на вход, с cookie сессии. null — разрешение неверное или истекло.
   * 'bad-password' — пароль не подходит по длине (разрешение при этом не тратится).
   */
  setPasswordWithResetToken(token: string, password: string, headers: Headers): Promise<Response | null | 'bad-password'>;
  /** Кто вошёл по cookie запроса; null — никто. */
  currentUser(headers: Headers): Promise<SignedInUser | null>;
  /** Вход по почте и паролю тем же путём, что с формы: ответ Better Auth с cookie сессии (после приглашения, 1.4). */
  signIn(email: string, password: string, headers: Headers): Promise<Response>;
  /** Какие кнопки поставщиков показать на входе (Э01): только настроенные (карточка 1.8). */
  loginProviders(): Promise<Record<LoginProvider, boolean>>;
  /** Настройки входа для Э88/Э84 — без секретов: только «секрет задан». */
  loginSettings(): Promise<LoginSettings>;
  /**
   * Отзыв запасного кода Мастера (Т03.12, Э88): прежний код и всё, что из него выдано (разрешение задать пароль,
   * повторная выдача кода установщиком), гаснут сразу; новый код возвращается один раз и хранится только хешем.
   * Действие пишется в журнал (кто, чей код, «действовал → заменён»; самого кода в записи нет).
   * null — установки ещё нет.
   */
  revokeRecoveryCode(by: JournalActor): Promise<string | null>;
  /**
   * Т03.16 (карточка 2.22): смена своего пароля с вводом текущего. Новый пароль проверяется теми же правилами, что
   * при установке, приглашении и восстановлении (длина 12–128). Без верного текущего смены нет.
   * Действие пишется в журнал до фиксации (кто, чья учётная запись; пароля в записи нет). Прочие сессии здесь не гаснут.
   */
  changeOwnPassword(userId: string, currentPassword: string, newPassword: string): Promise<'ok' | 'wrong-current' | 'bad-password'>;
  /** Переключатель «код из приложения» на всю установку (Э88, вкладка «Вход»); изменение пишется в журнал. */
  setTotpEnabled(on: boolean, by: JournalActor): Promise<void>;
  /**
   * Client id и secret поставщика (Э84). Пустой client id — служба выключена, секрет удаляется.
   * Изменение пишется в журнал (client id — как есть, секрет — только «задан / заменён»).
   */
  setProvider(
    provider: LoginProvider,
    clientId: string,
    clientSecret: string,
    by: JournalActor,
  ): Promise<'ok' | 'bad-client-id' | 'bad-secret'>;
}

/** Поставщики входа (Т03.02, Т03.03). */
export const LOGIN_PROVIDERS = ['google', 'microsoft'] as const;
export type LoginProvider = (typeof LOGIN_PROVIDERS)[number];

export interface LoginSettings {
  readonly totp: boolean;
  readonly google: { readonly clientId: string; readonly hasSecret: boolean };
  readonly microsoft: { readonly clientId: string; readonly hasSecret: boolean };
}

/** Client id и secret поставщика: непустые, без пробелов и управляющих знаков, разумной длины. */
const CREDENTIAL = /^[\x21-\x7e]{1,512}$/;

export const providerSecretName = (p: LoginProvider): string => `${p}.client_secret`;

/** Настроенные службы входа: client id из таблицы настроек, secret — за швом секретов. */
export interface ProviderCredentials {
  readonly google?: { readonly clientId: string; readonly clientSecret: string };
  readonly microsoft?: { readonly clientId: string; readonly clientSecret: string };
}

/** Код: 20 случайных байт (160 бит) в base32 Крокфорда, группами по 4 через дефис. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateRecoveryCode(): string {
  const bytes = randomBytes(20);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return (out.match(/.{4}/g) ?? []).join('-');
}

/** Код как его ввёл человек → каноническая форма: без пробелов и дефисов, заглавными, O→0, I/L→1. */
export function normalizeRecoveryCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

/** В базе — только хеш. Код несёт 160 бит случайности, медленный хеш не нужен. */
export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Простая проверка вида почты: одна «@», есть точка в домене, без пробелов. */
export function isValidEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function isValidPassword(password: string): boolean {
  const length = [...password].length;
  return length >= MIN_PASSWORD_LENGTH && length <= MAX_PASSWORD_LENGTH;
}

const SECRET_NAME = 'auth';
const RESET_PREFIX = 'master-recovery-reset:';
/** Неподтверждённый шаг «запасной код» установщика: в базе только хеш токена браузера, сам код — только хешем. */
const INSTALL_PENDING_PREFIX = 'install-pending:';
/** Замок установщика: два одновременных запроса не создают двух Мастеров. */
const INSTALL_LOCK_KEY = 1_797_090_001;

/** Ключ подписи сессий: создаётся при первом старте и хранится только в базе. */
async function loadSecret(pool: pg.Pool): Promise<string> {
  await pool.query('INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2) ON CONFLICT ("name") DO NOTHING', [
    SECRET_NAME,
    randomBytes(32).toString('base64url'),
  ]);
  const r = await pool.query<{ value: string }>('SELECT "value" FROM "system_secret" WHERE "name" = $1', [SECRET_NAME]);
  const value = r.rows[0]?.value;
  if (value === undefined) throw new Error('вход: нет ключа подписи сессий в базе');
  return value;
}

/**
 * Что делать при открытии сессии (вход): запись в журнал до создания сессии (карточка 2.2).
 * path — адрес Better Auth, на котором создаётся сессия (вход паролем, возврат от поставщика, шаг кода).
 */
export type BeforeSessionCreate = (session: { readonly userId: string }, path: string | undefined) => Promise<void>;
/** Перед записью привязки: вход через поставщика с подтверждённой почтой заводит её сам, раньше сеанса. Бросило — привязки нет. */
export type BeforeAccountCreate = (account: { readonly userId: string }) => Promise<void>;

/** Вход закрыт после подъёма базы из копии (карточка 7.11, Т01.24): человек входит только по ссылке. */
export const LOGIN_CLOSED = 'LOGIN_CLOSED';
class LoginClosedError extends Error {}
const refused = (err: unknown): APIError =>
  err instanceof LoginClosedError ? new APIError('FORBIDDEN', { message: 'login closed', code: LOGIN_CLOSED }) : new APIError('SERVICE_UNAVAILABLE', { message: 'journal-unavailable' });

/** Куда Better Auth ведёт браузер после входа через поставщика и при отказе. */
export const SOCIAL_CALLBACK = '/home';
export const SOCIAL_ERROR_CALLBACK = '/login?error=provider';

/**
 * Службы входа для Better Auth. Войти через поставщика может только тот, у кого уже есть учётная запись
 * (приглашён): disableSignUp. Привязка к записи — по почте, и только если поставщик подтвердил почту
 * (email_verified): без trustedProviders, иначе чужой тенант Microsoft мог бы назвать себя чужой почтой.
 * Google — без ограничения домена (hd), Microsoft — тенант common (личные аккаунты тоже, Т03.03).
 */
export function socialProvidersOptions(creds: ProviderCredentials) {
  return {
    ...(creds.google ? { google: { clientId: creds.google.clientId, clientSecret: creds.google.clientSecret, disableSignUp: true } } : {}),
    ...(creds.microsoft
      ? { microsoft: { clientId: creds.microsoft.clientId, clientSecret: creds.microsoft.clientSecret, tenantId: 'common', disableSignUp: true } }
      : {}),
  };
}

/** Настройки Better Auth. Отдельно — чтобы модульный тест проверял их без базы. */
export function betterAuthOptions(
  pool: pg.Pool,
  secret: string,
  creds: ProviderCredentials = {},
  beforeSessionCreate?: BeforeSessionCreate,
  onBadLoginCode?: OnBadLoginCode,
  beforeAccountCreate?: BeforeAccountCreate,
) {
  return {
    database: pool,
    secret,
    basePath: AUTH_BASE_PATH,
    // Адрес Системы берётся из запроса (временный адрес туннеля меняется); чужой Origin отсекается
    // проверкой Better Auth: доверен только адрес самого запроса.
    trustedOrigins: (request?: Request) => (request ? [new URL(request.url).origin] : []),
    emailAndPassword: {
      enabled: true,
      // Свободной регистрации нет (Т03.07): учётку создаёт только установщик (и приглашение в 1.4).
      disableSignUp: true,
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
      autoSignIn: false,
      revokeSessionsOnPasswordReset: true,
    },
    socialProviders: socialProvidersOptions(creds),
    account: { accountLinking: { enabled: true, trustedProviders: [] as string[] } },
    // Шаг «код из приложения» после пароля и после поставщика (карточка 1.8).
    plugins: [loginCodePlugin(pool, Date.now, onBadLoginCode)],
    // Частоту попыток ограничивает сервер (apps/server, свой учёт по адресу человека).
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    // Вход без записи в журнал невозможен (Т13.02, #76 п. 2): запись идёт до создания сессии; не записалось —
    // сессия не создаётся, вход отклонён.
    ...(beforeSessionCreate
      ? {
          databaseHooks: {
            ...(beforeAccountCreate
              ? {
                  account: {
                    create: {
                      before: async (account: { userId: string }) => {
                        try {
                          await beforeAccountCreate(account);
                        } catch (err) {
                          throw refused(err);
                        }
                      },
                    },
                  },
                }
              : {}),
            session: {
              create: {
                before: async (session: { userId: string }, context: { path?: string } | null) => {
                  try {
                    await beforeSessionCreate(session, context?.path);
                  } catch (err) {
                    throw refused(err);
                  }
                },
              },
            },
          },
        }
      : {}),
    advanced: {
      // Идентификаторы записей — UUID (правило тимлида в #31): Better Auth отдаёт их выдачу базе.
      database: { generateId: 'uuid' as const },
      // Cookie сессии: httpOnly, Secure, SameSite=Lax (решение тимлида в 1.3).
      useSecureCookies: true,
      defaultCookieAttributes: { httpOnly: true, secure: true, sameSite: 'lax' as const },
    },
  };
}

const SIGN_IN_PATH = `${AUTH_BASE_PATH}/sign-in/email`;
const SIGN_OUT_PATH = `${AUTH_BASE_PATH}/sign-out`;

/** Ответ «журнал недоступен — действие отклонено». */
function journalDown(): Response {
  return new Response(JSON.stringify({ error: 'journal-unavailable' }), {
    status: 503,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** Введённый адрес из тела запроса входа (для записи о неудачном входе, Т13.01). */
async function enteredEmail(request: Request): Promise<string> {
  try {
    const body = (await request.json()) as { email?: unknown } | null;
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    return email === '' ? '(empty)' : email;
  } catch {
    return '(unreadable)';
  }
}

/**
 * Собрать вход поверх пула шва. Вызывается после миграций. Каждое действие входа пишется в журнал
 * в той же операции (карточка 2.2): журнал недоступен — действие отклоняется.
 */
export async function createAuth(pool: pg.Pool, journal: Journal): Promise<Auth> {
  const secret = await loadSecret(pool);

  async function emailOf(userId: string, client: pg.Pool | pg.PoolClient = pool): Promise<string> {
    const r = await client.query<{ email: string }>('SELECT "email" FROM "user" WHERE "id" = $1', [userId]);
    return r.rows[0]?.email ?? userId;
  }

  /**
   * Вход закрыт (7.11): одно место на все способы — пароль, Google, Microsoft, код из приложения. Спрашивают его и перед сеансом, и перед
   * новой привязкой: заведённая при закрытом входе, она потом сошла бы за прежнюю.
   */
  const refuseClosed: BeforeAccountCreate = async ({ userId }) => {
    if ((await pool.query('SELECT 1 FROM "login_closed" WHERE "personId" = $1', [userId])).rowCount === 0) return;
    await journal.record({
      action: 'auth.sign-in-failed',
      person: { id: userId, label: await emailOf(userId) },
      object: { type: 'session', id: userId },
      change: { reason: { after: 'login-closed' } },
    });
    throw new LoginClosedError();
  };

  /**
   * Вход пишется в журнал до создания сессии (карточка 2.2). Когда включён шаг кода (1.8), сессия после
   * пароля или поставщика тут же гасится и создаётся снова после верного кода: записываем только её.
   */
  const recordSignIn: BeforeSessionCreate = async ({ userId }, path) => {
    await refuseClosed({ userId });
    if ((path === '/sign-in/email' || path === '/callback/:id') && (await totpEnabled(pool))) return;
    // Агент уведомлений есть с первого входа (Т14.04). Не создался — вход идёт: его создаст первое обращение.
    try {
      await ensureNotifications(pool, journal, { id: userId, email: await emailOf(userId) });
    } catch {
      console.error('уведомления: агент при входе не создан');
    }
    await journal.record({
      action: 'auth.sign-in',
      person: { id: userId, label: await emailOf(userId) },
      object: { type: 'session', id: userId },
      change: { session: { before: 'none', after: 'open' } },
    });
  };

  await pool.query('INSERT INTO "login_settings" DEFAULT VALUES ON CONFLICT ("single") DO NOTHING');

  async function loadCredentials(): Promise<ProviderCredentials> {
    const r = await pool.query<{ googleClientId: string; microsoftClientId: string }>(
      'SELECT "googleClientId", "microsoftClientId" FROM "login_settings"',
    );
    const ids = r.rows[0];
    const secrets = await pool.query<{ name: string; value: string }>('SELECT "name", "value" FROM "system_secret" WHERE "name" = ANY($1)', [
      LOGIN_PROVIDERS.map(providerSecretName),
    ]);
    const secretOf = (p: LoginProvider) => secrets.rows.find((x) => x.name === providerSecretName(p))?.value ?? '';
    const creds: { google?: { clientId: string; clientSecret: string }; microsoft?: { clientId: string; clientSecret: string } } = {};
    if (ids?.googleClientId && secretOf('google')) creds.google = { clientId: ids.googleClientId, clientSecret: secretOf('google') };
    if (ids?.microsoftClientId && secretOf('microsoft')) creds.microsoft = { clientId: ids.microsoftClientId, clientSecret: secretOf('microsoft') };
    return creds;
  }

  // Службы входа задаёт Мастер на ходу (Э84), а Better Auth берёт их при сборке: после изменения — пересборка.
  /** Неверный код второго шага (или попытки кончились): неудачный вход того, кто прошёл пароль (карточка 2.2). */
  const recordBadCode: OnBadLoginCode = async (userId, reason) => {
    await journal.record({
      action: 'auth.sign-in-failed',
      person: { id: userId, label: await emailOf(userId) },
      object: { type: 'session', id: userId },
      change: { reason: { after: reason } },
    });
  };

  const build = async () => betterAuth(betterAuthOptions(pool, secret, await loadCredentials(), recordSignIn, recordBadCode, refuseClosed));
  let auth = await build();

  async function masterUserId(): Promise<string | null> {
    const r = await pool.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId ?? null;
  }

  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T | undefined>): Promise<T | undefined> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query(result === undefined ? 'ROLLBACK' : 'COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    async handle(request) {
      const path = new URL(request.url).pathname;
      if (request.method === 'POST' && path === SIGN_OUT_PATH) {
        // Выход: запись до закрытия сессии; не записалось — сессия остаётся, выход отклонён.
        const session = await auth.api.getSession({ headers: request.headers });
        if (session) {
          try {
            await journal.record({
              action: 'auth.sign-out',
              person: { id: session.user.id, label: session.user.email },
              object: { type: 'session', id: session.user.id },
              change: { session: { before: 'open', after: 'closed' } },
            });
          } catch {
            return journalDown();
          }
        }
        return auth.handler(request);
      }
      if (request.method === 'POST' && path === SIGN_IN_PATH) {
        const copy = request.clone();
        const response = await auth.handler(request);
        if (response.status === 401 || response.status === 400) {
          // Неудачный вход: человек не вошёл, в записи — введённый адрес (Т13.01). Пароль не пишется.
          try {
            await journal.record({
              action: 'auth.sign-in-failed',
              person: { id: null, label: await enteredEmail(copy) },
              change: { reason: { after: 'wrong-email-or-password' } },
            });
          } catch {
            return journalDown();
          }
        }
        return response;
      }
      return auth.handler(request);
    },

    async hasMaster() {
      return (await masterUserId()) !== null;
    },

    async createMaster(rawEmail, password) {
      const email = normalizeEmail(rawEmail);
      if (!isValidEmail(email)) return { ok: false, error: 'bad-email' };
      if (!isValidPassword(password)) return { ok: false, error: 'bad-password' };
      // Хеш — средствами Better Auth (тем же, которым он проверяет пароль при входе).
      const passwordHash = await hashPassword(password);
      const recoveryCode = generateRecoveryCode();
      const installToken = randomBytes(32).toString('base64url');
      const userId = await inTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [INSTALL_LOCK_KEY]);
        const installed = await client.query('SELECT 1 FROM "installation"');
        if (installed.rowCount !== 0) return undefined;
        const u = await client.query<{ id: string }>(
          'INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, false) RETURNING "id"',
          [email],
        );
        const id = u.rows[0]?.id;
        if (id === undefined) throw new Error('вход: база не вернула id нового человека');
        // Учётка пароля — как её заводит Better Auth: accountId = id человека, провайдер credential.
        await client.query(
          'INSERT INTO "account" ("accountId", "providerId", "userId", "password", "updatedAt") VALUES ($1, $2, $3, $4, now())',
          [id, 'credential', id, passwordHash],
        );
        await client.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [id]);
        await client.query('INSERT INTO "recovery_code" ("userId", "codeHash") VALUES ($1, $2)', [id, hashRecoveryCode(recoveryCode)]);
        await client.query('INSERT INTO "verification" ("identifier", "value", "expiresAt") VALUES ($1, $2, $3)', [
          INSTALL_PENDING_PREFIX + hashToken(installToken),
          id,
          new Date(Date.now() + INSTALL_PENDING_TTL_MS),
        ]);
        // Запись в журнал — до фиксации установки: не записалось — установка откатывается (Т13.18).
        await journal.record({
          action: 'install.completed',
          person: { id, label: email },
          object: { type: 'installation', id },
          change: { master: { before: null, after: email }, installer: { before: 'open', after: 'closed' } },
        });
        return id;
      });
      if (userId === undefined) return { ok: false, error: 'installed' };
      return { ok: true, userId, recoveryCode, installToken };
    },

    async installPending(installToken) {
      if (installToken === '') return false;
      const r = await pool.query('SELECT 1 FROM "verification" WHERE "identifier" = $1 AND "expiresAt" > now()', [
        INSTALL_PENDING_PREFIX + hashToken(installToken),
      ]);
      return r.rowCount === 1;
    },

    async reissueInstallCode(installToken) {
      if (installToken === '') return null;
      const code = generateRecoveryCode();
      const userId = await inTransaction(async (client) => {
        // Одним запросом: код меняется только у Мастера этой установки и только при живом неподтверждённом шаге.
        const r = await client.query<{ userId: string }>(
          `UPDATE "recovery_code" AS rc SET "codeHash" = $2, "createdAt" = now()
           FROM "verification" AS v, "installation" AS i
           WHERE v."identifier" = $1 AND v."expiresAt" > now() AND rc."userId" = i."masterUserId" AND v."value" = rc."userId"::text
           RETURNING rc."userId"`,
          [INSTALL_PENDING_PREFIX + hashToken(installToken), hashRecoveryCode(code)],
        );
        const id = r.rows[0]?.userId;
        if (id === undefined) return undefined;
        // Перевыпуск запасного кода — в журнал до фиксации (сам код — нет): не записалось — прежний код в силе.
        await journal.record({
          action: 'install.recovery-code-reissued',
          person: { id, label: await emailOf(id, client) },
          object: { type: 'user', id },
          change: { backup: { before: 'valid', after: 'replaced' } },
        });
        return id;
      });
      return userId === undefined ? null : code;
    },

    async confirmInstallCode(installToken) {
      if (installToken === '') return;
      await pool.query('DELETE FROM "verification" WHERE "identifier" = $1', [INSTALL_PENDING_PREFIX + hashToken(installToken)]);
    },

    async redeemRecoveryCode(code) {
      if (normalizeRecoveryCode(code) === '') return { ok: false };
      const newCode = generateRecoveryCode();
      const resetToken = randomBytes(32).toString('base64url');
      const userId = await inTransaction(async (client) => {
        // Одним запросом: верный код Мастера гасится и заменяется новым — второй раз им не войти.
        const r = await client.query<{ userId: string }>(
          `UPDATE "recovery_code" AS rc SET "codeHash" = $2, "createdAt" = now()
           FROM "installation" AS i WHERE rc."codeHash" = $1 AND rc."userId" = i."masterUserId" RETURNING rc."userId"`,
          [hashRecoveryCode(code), hashRecoveryCode(newCode)],
        );
        const id = r.rows[0]?.userId;
        if (id === undefined) return undefined;
        await client.query('INSERT INTO "verification" ("identifier", "value", "expiresAt") VALUES ($1, $2, $3)', [
          RESET_PREFIX + hashToken(resetToken),
          id,
          new Date(Date.now() + RESET_TTL_MS),
        ]);
        // Код потрачен и заменён новым — это действие пишется в журнал до фиксации (сам код — нет).
        await journal.record({
          action: 'auth.recovered',
          person: { id, label: await emailOf(id, client) },
          object: { type: 'user', id },
          change: { access: { before: 'lost', after: 'recovering' }, backup: { before: 'valid', after: 'replaced' } },
        });
        await notifySystem(client, journal, { id, email: await emailOf(id, client) }, 'security.recovery-code', { cause: 'recovered' });
        return id;
      });
      if (userId === undefined) return { ok: false };
      return { ok: true, resetToken, newCode };
    },

    async changeOwnPassword(userId, currentPassword, newPassword) {
      if (!isValidPassword(newPassword)) return 'bad-password';
      const r = await pool.query<{ password: string | null }>(
        'SELECT "password" FROM "account" WHERE "userId" = $1 AND "providerId" = $2',
        [userId, 'credential'],
      );
      const hash = r.rows[0]?.password ?? null;
      // Нет пароля (вход только через поставщика) — сменить «свой» нечего: как неверный текущий.
      if (hash === null || currentPassword === '' || !(await verifyPassword({ hash, password: currentPassword }))) return 'wrong-current';
      const passwordHash = await hashPassword(newPassword);
      const changed = await inTransaction(async (client) => {
        // Хеш тот же, что прочитан: параллельная смена не перезаписывается молча.
        const u = await client.query(
          'UPDATE "account" SET "password" = $1, "updatedAt" = now() WHERE "userId" = $2 AND "providerId" = $3 AND "password" = $4',
          [passwordHash, userId, 'credential', hash],
        );
        if (u.rowCount === 0) return false;
        await journal.record({
          action: 'auth.password-changed',
          person: { id: userId, label: await emailOf(userId, client) },
          object: { type: 'user', id: userId },
          change: { password: { before: 'previous', after: 'changed' } },
        });
        return true;
      });
      return changed ? 'ok' : 'wrong-current';
    },

    async setPasswordWithResetToken(token, password, headers) {
      if (!isValidPassword(password)) return 'bad-password';
      // Дорогой хеш пароля — только при живом разрешении (иначе запрос с выдуманным разрешением грузит CPU).
      const alive = await pool.query('SELECT 1 FROM "verification" WHERE "identifier" = $1 AND "expiresAt" > now()', [
        RESET_PREFIX + hashToken(token),
      ]);
      if (alive.rowCount === 0) return null;
      const passwordHash = await hashPassword(password);
      const email = await inTransaction(async (client) => {
        const r = await client.query<{ value: string }>(
          'DELETE FROM "verification" WHERE "identifier" = $1 AND "expiresAt" > now() RETURNING "value"',
          [RESET_PREFIX + hashToken(token)],
        );
        const userId = r.rows[0]?.value;
        if (userId === undefined) return undefined;
        await client.query('UPDATE "account" SET "password" = $1, "updatedAt" = now() WHERE "userId" = $2 AND "providerId" = $3', [
          passwordHash,
          userId,
          'credential',
        ]);
        // Пароль утрачен — значит, все прежние сессии гаснут.
        await client.query('DELETE FROM "session" WHERE "userId" = $1', [userId]);
        const u = await client.query<{ email: string }>('SELECT "email" FROM "user" WHERE "id" = $1', [userId]);
        const found = u.rows[0]?.email;
        if (found !== undefined) {
          await journal.record({
            action: 'auth.recovered',
            person: { id: userId, label: found },
            object: { type: 'user', id: userId },
            change: { access: { before: 'recovering', after: 'restored' }, sessions: { before: 'open', after: 'closed' } },
          });
        }
        return found;
      });
      if (email === undefined) return null;
      // Вход тем же путём, что и с формы: Better Auth проверяет пароль и ставит cookie сессии.
      return auth.api.signInEmail({ body: { email, password }, headers, asResponse: true });
    },

    async currentUser(headers) {
      const session = await auth.api.getSession({ headers });
      if (!session) return null;
      const master = await masterUserId();
      return { id: session.user.id, email: session.user.email, isMaster: master === session.user.id };
    },

    signIn(email, password, headers) {
      return auth.api.signInEmail({ body: { email, password }, headers, asResponse: true });
    },

    async loginProviders() {
      const creds = await loadCredentials();
      return { google: creds.google !== undefined, microsoft: creds.microsoft !== undefined };
    },

    async loginSettings() {
      const r = await pool.query<{ googleClientId: string; microsoftClientId: string }>(
        'SELECT "googleClientId", "microsoftClientId" FROM "login_settings"',
      );
      const creds = await loadCredentials();
      return {
        totp: await totpEnabled(pool),
        google: { clientId: r.rows[0]?.googleClientId ?? '', hasSecret: creds.google !== undefined },
        microsoft: { clientId: r.rows[0]?.microsoftClientId ?? '', hasSecret: creds.microsoft !== undefined },
      };
    },

    async revokeRecoveryCode(by) {
      const code = generateRecoveryCode();
      const masterId = await inTransaction(async (client) => {
        // Одним запросом: код Мастера этой установки заменяется новым — прежний перестаёт действовать сразу.
        const r = await client.query<{ userId: string }>(
          `UPDATE "recovery_code" AS rc SET "codeHash" = $1, "createdAt" = now()
           FROM "installation" AS i WHERE rc."userId" = i."masterUserId" RETURNING rc."userId"`,
          [hashRecoveryCode(code)],
        );
        const id = r.rows[0]?.userId;
        if (id === undefined) return undefined;
        // Выданное по прежнему коду тоже гаснет: разрешение задать пароль и повторная выдача кода установщиком.
        await client.query('DELETE FROM "verification" WHERE "value" = $1 AND ("identifier" LIKE $2 OR "identifier" LIKE $3)', [
          id,
          `${RESET_PREFIX}%`,
          `${INSTALL_PENDING_PREFIX}%`,
        ]);
        // Запись до фиксации (самого кода в ней нет): не записалось — прежний код в силе.
        await journal.record({
          action: 'auth.recovery-code-revoked',
          person: { id: by.id, label: by.email },
          object: { type: 'user', id },
          change: { backup: { before: 'valid', after: 'replaced' } },
        });
        await notifySystem(client, journal, { id, email: await emailOf(id, client) }, 'security.recovery-code', { cause: 'revoked' });
        return id;
      });
      return masterId === undefined ? null : code;
    },

    async setTotpEnabled(on, by) {
      // Выключение секреты людей не удаляет: включили снова — подтверждённым секрет не показывается.
      await inTransaction(async (client) => {
        const r = await client.query<{ totpEnabled: boolean }>('SELECT "totpEnabled" FROM "login_settings" FOR UPDATE');
        const was = r.rows[0]?.totpEnabled ?? false;
        await client.query('UPDATE "login_settings" SET "totpEnabled" = $1, "updatedAt" = now()', [on]);
        // Запись до фиксации; повторное нажатие без изменения записи не даёт.
        if (was !== on) {
          await journal.record({
            action: 'settings.changed',
            person: { id: by.id, label: by.email },
            object: { type: 'setting', id: 'login' },
            change: { 'second-step': { before: was ? 'on' : 'off', after: on ? 'on' : 'off' } },
          });
        }
        return true;
      });
    },

    async setProvider(provider, rawClientId, clientSecret, by) {
      const clientId = rawClientId.trim();
      if (clientId !== '' && !CREDENTIAL.test(clientId)) return 'bad-client-id';
      // Пустой secret при заданном client id — оставить прежний (поле секрета на экране не показывает сохранённый).
      const keepSecret = clientId !== '' && clientSecret === '';
      if (keepSecret && (await loadCredentials())[provider] === undefined) return 'bad-secret';
      if (clientId !== '' && !keepSecret && !CREDENTIAL.test(clientSecret)) return 'bad-secret';
      const column = provider === 'google' ? '"googleClientId"' : '"microsoftClientId"';
      await inTransaction(async (client) => {
        const prev = await client.query<{ clientId: string }>(`SELECT ${column} AS "clientId" FROM "login_settings" FOR UPDATE`);
        const hadSecret = await client.query('SELECT 1 FROM "system_secret" WHERE "name" = $1 AND "value" <> \'\'', [providerSecretName(provider)]);
        await client.query(`UPDATE "login_settings" SET ${column} = $1, "updatedAt" = now()`, [clientId]);
        if (clientId === '') {
          await client.query('DELETE FROM "system_secret" WHERE "name" = $1', [providerSecretName(provider)]);
        } else if (!keepSecret) {
          await client.query(
            `INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2) ON CONFLICT ("name") DO UPDATE SET "value" = EXCLUDED."value"`,
            [providerSecretName(provider), clientSecret],
          );
        }
        // Журнал: client id — как ввёл Мастер, секрет — только «задан / заменён / удалён» (имя поля журнал скрывает).
        const before = prev.rows[0]?.clientId ?? '';
        const change: Record<string, FieldChange> = {};
        if (before !== clientId) change[`${provider}-client-id`] = { before: before === '' ? null : before, after: clientId === '' ? null : clientId };
        const secretBefore = (hadSecret.rowCount ?? 0) > 0 ? 'set' : 'none';
        const secretAfter: string = clientId === '' ? 'none' : keepSecret ? secretBefore : 'replaced';
        if (secretAfter === 'replaced' || secretAfter !== secretBefore) change[`${provider}-secret`] = { before: secretBefore, after: secretAfter };
        if (Object.keys(change).length > 0) {
          await journal.record({
            action: 'settings.changed',
            person: { id: by.id, label: by.email },
            object: { type: 'setting', id: `login-${provider}` },
            change,
          });
        }
        return true;
      });
      auth = await build();
      return 'ok';
    },
  };
}
