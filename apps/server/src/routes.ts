// Маршруты входа, установщика и восстановления кодом (карточка 1.3) и статика интерфейса apps/web.
// Логика и хранение — в @system/db (интерфейс Auth); здесь только HTTP: разбор запроса, ограничение
// частоты, ответы. Экраны: Э04 /install, Э01 /login, Э03 /recover.
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { AUTH_BASE_PATH, INSTALL_PENDING_TTL_MS, LOGIN_PROVIDERS, SOCIAL_CALLBACK, SOCIAL_ERROR_CALLBACK, type AccessRequests, type Auth, type LoginProvider, type People, type Roles, type SignInLimitKind, type Skills, type ThingPropertiesStore, type Things, type PersonalChats, type PersonalFiles, type PersonSkills } from '@system/db';
import {
  clientIp,
  HttpError,
  readJson,
  requestHeaders,
  requestOrigin,
  sendJson,
  sendResponse,
  str,
  toRequest,
  emailOf,
  readBody,
} from './http.js';
import { createPeopleRoutes, INVITE_PAGE_PREFIX, isPeoplePath, type SendInviteMail } from './people.js';
import { createSkillRoutes, isSkillsPath } from './skills.js';
import { createThingRoutes, isThingsPath } from './things.js';
import { createCategoryRoutes, isCategoriesPath } from './categories.js';
import { createAccessRequestRoutes, isAccessRequestsPath } from './access-requests.js';
import { createRoleRoutes, isRolesPath } from './roles.js';
import { RateLimiter, RULES } from './rate-limit.js';
import { withPageLanguage } from './static.js';

export { clientIp, HttpError, readJson, requestHeaders, requestOrigin, sendJson, sendResponse, str } from './http.js';

/** Адреса экранов, которые отдают страницу интерфейса (совпадают с tests/acceptance/stage1/support/paths.ts). */
export const PAGES = ['/install', '/login', '/recover'] as const;

/** Из Better Auth наружу открыты только эти адреса; регистрация и всё прочее — 404. */
export const AUTH_ALLOWED = new Set([
  `${AUTH_BASE_PATH}/sign-in/email`,
  `${AUTH_BASE_PATH}/sign-out`,
  `${AUTH_BASE_PATH}/get-session`,
  // Карточка 1.8: вход через Google и Microsoft и шаг кода из приложения.
  `${AUTH_BASE_PATH}/sign-in/social`,
  ...LOGIN_PROVIDERS.map((p) => `${AUTH_BASE_PATH}/callback/${p}`),
  `${AUTH_BASE_PATH}/login-code/state`,
  `${AUTH_BASE_PATH}/login-code/verify`,
]);

/** Настройки входа для Мастера (Э88 «Вход», Э84 службы входа) и кнопки поставщиков на Э01. */
export const LOGIN_PROVIDERS_PATH = '/api/login/providers';
export const LOGIN_SETTINGS_PATH = '/api/system/login-settings';
/** Т03.16 (карточка 2.22): смена своего пароля в настройках кабинета. */
export const OWN_PASSWORD_PATH = '/api/me/password';
/** Э88, вкладка «Вход»: отзыв запасного кода Мастера (Т03.12) — `${LOGIN_SETTINGS_PATH}/recovery-code`. */
const RECOVERY_CODE_NAME = 'recovery-code';

const isProvider = (v: unknown): v is LoginProvider => typeof v === 'string' && (LOGIN_PROVIDERS as readonly string[]).includes(v);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

export interface RoutesOptions {
  readonly auth: Auth;
  /** Люди, приглашения и почта (карточка 1.4). */
  readonly people: People;
  /** Вещи и категории (карточка 2.1); без них /api/things и /api/categories отвечают 503. */
  readonly things?: Things;
  /** Роли (карточка 5.1); без шва адреса ролей отвечают 503. */
  readonly roles?: Roles;
  /** Запросы доступа к вещам (карточка 5.5). */
  readonly accessRequests?: AccessRequests;
  /** Свойства вещи и предложения категорий (карточка 5.14). */
  readonly thingProperties?: ThingPropertiesStore;
  /** Скиллы (карточка 6.1). */
  readonly skills?: Skills;
  /** Личный чат: открыть с подтверждением и вернуть «личное» (карточка 5.15). */
  readonly personalChats?: PersonalChats;
  /** Личный файл: поделиться с подтверждением и вернуть «личное» (карточка 5.26). */
  readonly personalFiles?: PersonalFiles;
  /** Отметки «всегда» (6.61). */
  readonly personSkills?: PersonSkills;
  /** Отправка письма; подменяется только в тестах. */
  readonly send?: SendInviteMail;
  /** Папка собранного интерфейса (apps/web/dist): index.html и assets/. */
  readonly webRoot: string;
  readonly now?: () => number;
  /** Язык экранов входа — язык встречи установки (Т04.22, карточка 1.6). Без него страница отдаётся как собрана. */
  readonly pageLanguage?: () => Promise<string>;
  /** Сработал предел попыток входа (карточка 4.1): какой и для какой введённой почты. */
  readonly onSignInLimit?: (kind: SignInLimitKind, email: string | null) => void;
}

/** Обработчик маршрутов: true — запрос обработан (или обрабатывается), false — не наш адрес. */
export type Routes = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => boolean;

/** Страница приглашения: /invite/<код>, код — 43 знака base64url (Э02). */
const INVITE_PAGE_RE = new RegExp(`^${INVITE_PAGE_PREFIX}[A-Za-z0-9_-]{1,64}$`);

/**
 * Cookie неподтверждённого шага «запасной код» установщика (карточка 1.12): только для адресов установщика,
 * недоступна скриптам страницы и чужим сайтам. В ней случайный токен; в базе — только его хеш.
 */
export const INSTALL_COOKIE = 'system_install';
const INSTALL_PATH_PREFIX = '/api/install';

function installCookie(value: string, maxAgeSeconds: number): string {
  return `${INSTALL_COOKIE}=${value}; Path=${INSTALL_PATH_PREFIX}; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Strict`;
}

function installToken(req: IncomingMessage): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === INSTALL_COOKIE) {
      const value = rest.join('=');
      return /^[A-Za-z0-9_-]{20,100}$/.test(value) ? value : '';
    }
  }
  return '';
}

function isPage(path: string): boolean {
  return (PAGES as readonly string[]).includes(path) || INVITE_PAGE_RE.test(path);
}

export function createRoutes(options: RoutesOptions): Routes {
  const { auth, webRoot } = options;
  const now = options.now ?? Date.now;
  const signInLimit = new RateLimiter(RULES.signIn, now);
  const signInIpLimit = new RateLimiter(RULES.signInPerIp, now);
  const signInCodeLimit = new RateLimiter(RULES.signInCode, now);
  const recoverIpLimit = new RateLimiter(RULES.recoverPerIp, now);
  const recoverGlobalLimit = new RateLimiter(RULES.recoverGlobal, now);
  const webRootNorm = normalize(webRoot.endsWith(sep) ? webRoot : webRoot + sep);
  const peopleRoute = createPeopleRoutes({
    auth,
    people: options.people,
    clientIp,
    now,
    ...(options.send ? { send: options.send } : {}),
  });

  const thingRoute = createThingRoutes({
    auth,
    ...(options.things ? { things: options.things } : {}),
    ...(options.accessRequests ? { requests: options.accessRequests } : {}),
    ...(options.thingProperties ? { properties: options.thingProperties } : {}),
    ...(options.personalChats ? { personalChats: options.personalChats } : {}),
    ...(options.personalFiles ? { personalFiles: options.personalFiles } : {}),
  });
  const skillRoute = createSkillRoutes({
    auth,
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.personSkills ? { personSkills: options.personSkills } : {}),
    ...(options.accessRequests ? { requests: options.accessRequests } : {}),
  });
  const accessRequestRoute = createAccessRequestRoutes({ auth, ...(options.accessRequests ? { requests: options.accessRequests } : {}), ...(options.personalFiles ? { personalFiles: options.personalFiles } : {}) });
  const categoryRoute = createCategoryRoutes({ auth, ...(options.things ? { categories: options.things } : {}) });
  const roleRoute = createRoleRoutes({ auth, ...(options.roles ? { roles: options.roles } : {}) });

  function limit(limiter: RateLimiter, key: string, kind: SignInLimitKind, email: string | null = null): void {
    if (!limiter.take(key)) {
      // Слишком много попыток входа — событие Мастеру (Т14.06, 4.1).
      options.onSignInLimit?.(kind, email);
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(limiter.retryAfterSeconds(key)) });
    }
  }

  async function serveFile(res: ServerResponse, file: string, method: string, cache: string, lang?: string): Promise<boolean> {
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      return false;
    }
    if (extname(file) === '.html') body = withPageLanguage(body, lang);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
      ...(extname(file) === '.html' ? { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } : {}),
    });
    res.end(method === 'HEAD' ? undefined : body);
    return true;
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
    // Экраны входа: одна страница интерфейса, экран выбирает сам интерфейс по адресу.
    if (isPage(path)) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD' });
      const lang = options.pageLanguage ? await options.pageLanguage() : undefined;
      if (!(await serveFile(res, join(webRootNorm, 'index.html'), method, 'no-store', lang))) throw new HttpError(503, { error: 'web-not-built' });
      return;
    }

    if (path.startsWith('/assets/')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(path);
      } catch {
        throw new HttpError(404, { error: 'not-found' });
      }
      const file = normalize(join(webRootNorm, decoded));
      if (!file.startsWith(webRootNorm) || (method !== 'GET' && method !== 'HEAD')) throw new HttpError(404, { error: 'not-found' });
      // Имена собранных файлов содержат хеш содержимого — их можно кешировать надолго.
      if (!(await serveFile(res, file, method, 'public, max-age=31536000, immutable'))) throw new HttpError(404, { error: 'not-found' });
      return;
    }

    if (path === '/api/install') {
      if (method === 'GET') {
        // Э04: открыт ли установщик (только пока нет ни одного Мастера). pending — этот браузер создал Мастера
        // и ещё не подтвердил «код сохранён»: установщик вернёт его на шаг с кодом (карточка 1.12).
        const open = !(await auth.hasMaster());
        sendJson(res, 200, !open && (await auth.installPending(installToken(req))) ? { open, pending: true } : { open });
        return;
      }
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'GET, POST' });
      const body = await readJson(req);
      const result = await auth.createMaster(str(body['email']), str(body['password']));
      if (!result.ok) throw new HttpError(result.error === 'installed' ? 409 : 400, { error: result.error });
      // Код уходит в ответ один раз и больше нигде не выводится (Т03.08); в базе — только хеш.
      sendJson(res, 201, { recoveryCode: result.recoveryCode }, {
        'Set-Cookie': installCookie(result.installToken, Math.floor(INSTALL_PENDING_TTL_MS / 1000)),
      });
      return;
    }

    if (path === '/api/install/code') {
      // Возврат на шаг с кодом тем же браузером: выпускается новый код, прежний гаснет (показанный не хранится).
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
      await readJson(req);
      const code = await auth.reissueInstallCode(installToken(req));
      if (code === null) throw new HttpError(409, { error: 'installed' });
      sendJson(res, 200, { recoveryCode: code });
      return;
    }

    if (path === '/api/install/saved') {
      // «Я сохранил код»: шаг подтверждён, cookie установщика гаснет.
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
      await readJson(req);
      await auth.confirmInstallCode(installToken(req));
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': installCookie('', 0) });
      return;
    }

    if (path === '/api/recover/check') {
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
      const body = await readJson(req);
      limit(recoverIpLimit, clientIp(req), 'recovery');
      limit(recoverGlobalLimit, 'all', 'recovery');
      const result = await auth.redeemRecoveryCode(str(body['code']));
      if (!result.ok) throw new HttpError(400, { error: 'bad-code' });
      sendJson(res, 200, { newCode: result.newCode, resetToken: result.resetToken });
      return;
    }

    if (path === '/api/recover/password') {
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
      const body = await readJson(req);
      limit(recoverIpLimit, clientIp(req), 'recovery');
      const result = await auth.setPasswordWithResetToken(str(body['resetToken']), str(body['password']), requestHeaders(req));
      if (result === 'bad-password') throw new HttpError(400, { error: 'bad-password' });
      if (result === null) throw new HttpError(400, { error: 'bad-token' });
      await sendResponse(res, result);
      return;
    }

    if (await peopleRoute(req, res, path, method)) return;
    if (await thingRoute(req, res, path, method)) return;
    if (await skillRoute(req, res, path, method)) return;
    if (await categoryRoute(req, res, path, method)) return;
    if (await roleRoute(req, res, path, method)) return;
    if (await accessRequestRoute(req, res, path, method)) return;
    if (path === LOGIN_PROVIDERS_PATH) {
      if (method !== 'GET') throw new HttpError(405, { error: 'method' }, { Allow: 'GET' });
      // Э01: кнопки только настроенных служб входа (Т03.02).
      sendJson(res, 200, await auth.loginProviders());
      return;
    }

    if (path === OWN_PASSWORD_PATH) {
      // Т03.16: свой пароль меняет сам человек, введя текущий. Попытки считаются теми же счётчиками, что вход
      // по паролю (решение тимлида в #178): с адреса и на пару «адрес + почта».
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
      const body = await readJson(req);
      const user = await auth.currentUser(requestHeaders(req));
      if (user === null) throw new HttpError(401, { error: 'unauthorized' });
      limit(signInIpLimit, clientIp(req), 'address');
      limit(signInLimit, `${clientIp(req)}\n${user.email.trim().toLowerCase().slice(0, 320)}`, 'password', user.email);
      const result = await auth.changeOwnPassword(user.id, str(body['currentPassword']), str(body['newPassword']));
      if (result !== 'ok') throw new HttpError(400, { error: result });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (path === LOGIN_SETTINGS_PATH || path.startsWith(`${LOGIN_SETTINGS_PATH}/`)) {
      // Настройки входа меняет Мастер (право раздела «Система»; права ролей — этап 10).
      const user = await auth.currentUser(requestHeaders(req));
      if (user === null) throw new HttpError(401, { error: 'unauthorized' });
      if (!user.isMaster) throw new HttpError(403, { error: 'forbidden' });
      if (path === LOGIN_SETTINGS_PATH) {
        if (method !== 'GET') throw new HttpError(405, { error: 'method' }, { Allow: 'GET' });
        // Без секретов: только client id и «secret задан».
        sendJson(res, 200, await auth.loginSettings());
        return;
      }
      const name = path.slice(LOGIN_SETTINGS_PATH.length + 1);
      if (name === RECOVERY_CODE_NAME) {
        // Т03.12: отзыв запасного кода Мастера — прежний гаснет, новый показывается один раз (только в этом ответе).
        if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
        await readJson(req);
        const recoveryCode = await auth.revokeRecoveryCode({ id: user.id, email: user.email });
        if (recoveryCode === null) throw new HttpError(409, { error: 'not-installed' });
        sendJson(res, 200, { recoveryCode });
        return;
      }
      if (method !== 'PUT') throw new HttpError(405, { error: 'method' }, { Allow: 'PUT' });
      const body = await readJson(req);
      if (name === 'totp') {
        if (typeof body['on'] !== 'boolean') throw new HttpError(400, { error: 'bad-on' });
        await auth.setTotpEnabled(body['on'], { id: user.id, email: user.email });
      } else if (isProvider(name)) {
        const result = await auth.setProvider(name, str(body['clientId']), str(body['clientSecret']), { id: user.id, email: user.email });
        if (result !== 'ok') throw new HttpError(400, { error: result });
      } else {
        throw new HttpError(404, { error: 'not-found' });
      }
      sendJson(res, 200, await auth.loginSettings());
      return;
    }

    if (path === AUTH_BASE_PATH || path.startsWith(`${AUTH_BASE_PATH}/`)) {
      // Регистрации нет (Т03.07): адреса Better Auth, кроме входа, выхода, сессии, поставщиков и шага кода, закрыты.
      if (!AUTH_ALLOWED.has(path)) throw new HttpError(404, { error: 'not-found' });
      const signInEmail = method === 'POST' && path === `${AUTH_BASE_PATH}/sign-in/email`;
      const signInCode =
        method === 'POST' && (path === `${AUTH_BASE_PATH}/sign-in/social` || path === `${AUTH_BASE_PATH}/login-code/verify`);
      if (signInEmail || signInCode) limit(signInIpLimit, clientIp(req), 'address');
      // Код из приложения и поставщик — 20 в минуту с адреса (карточка 1.8).
      if (signInCode) limit(signInCodeLimit, clientIp(req), 'code');
      if (signInEmail) {
        // Пароль — 20 в минуту на пару «адрес + почта»; тело читается один раз и уходит в Better Auth как есть.
        const raw = await readBody(req);
        const email = emailOf(raw);
        limit(signInLimit, `${clientIp(req)}\n${email}`, 'password', email === '' ? null : email);
        await sendResponse(res, await auth.handle(await toRequest(req, method, raw)));
        return;
      }
      if (path === `${AUTH_BASE_PATH}/sign-in/social`) {
        if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
        // От интерфейса берётся только поставщик; куда вернуть браузер, задаёт сервер.
        const body = await readJson(req);
        if (!isProvider(body['provider'])) throw new HttpError(400, { error: 'bad-provider' });
        const fixed = JSON.stringify({ provider: body['provider'], callbackURL: SOCIAL_CALLBACK, errorCallbackURL: SOCIAL_ERROR_CALLBACK });
        const headers = new Headers(requestHeaders(req));
        headers.set('content-type', 'application/json');
        headers.delete('content-length');
        headers.delete('transfer-encoding');
        const request = new Request(new URL(req.url ?? '/', requestOrigin(req)), { method, headers, body: fixed });
        await sendResponse(res, await auth.handle(request));
        return;
      }
      await sendResponse(res, await auth.handle(await toRequest(req, method)));
      return;
    }

    throw new HttpError(404, { error: 'not-found' });
  }

  return (req, res, path, method) => {
    // Только свои адреса; прочие /api/* (каркас 1.5 и др.) идут дальше.
    const ours =
      isPage(path) ||
      path.startsWith('/assets/') ||
      path === '/api/install' ||
      path === '/api/install/code' ||
      path === '/api/install/saved' ||
      path.startsWith('/api/recover/') ||
      isPeoplePath(path) ||
      isThingsPath(path) ||
      isSkillsPath(path) ||
      isCategoriesPath(path) ||
      isRolesPath(path) ||
      isAccessRequestsPath(path) ||
      path === LOGIN_PROVIDERS_PATH ||
      path === OWN_PASSWORD_PATH ||
      path === LOGIN_SETTINGS_PATH ||
      path.startsWith(`${LOGIN_SETTINGS_PATH}/`) ||
      path === AUTH_BASE_PATH ||
      path.startsWith(`${AUTH_BASE_PATH}/`);
    if (!ours) return false;
    route(req, res, path, method).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, err.body, err.headers);
        return;
      }
      // Журнал недоступен — действие отклонено (карточка 2.2): не «внутренняя ошибка», а «служба недоступна».
      if ((err as { code?: unknown } | null)?.code === 'JOURNAL_UNAVAILABLE') {
        sendJson(res, 503, { error: 'journal-unavailable' });
        return;
      }
      console.error('вход: ошибка обработки запроса', err instanceof Error ? err.message : err);
      sendJson(res, 500, { error: 'internal' });
    });
    return true;
  };
}
