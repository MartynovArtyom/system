// Маршруты входа, установщика и восстановления кодом (карточка 1.3) и статика интерфейса apps/web.
// Логика и хранение — в @system/db (интерфейс Auth); здесь только HTTP: разбор запроса, ограничение
// частоты, ответы. Экраны: Э04 /install, Э01 /login, Э03 /recover.
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { AUTH_BASE_PATH, INSTALL_PENDING_TTL_MS, LOGIN_PROVIDERS, SOCIAL_CALLBACK, SOCIAL_ERROR_CALLBACK, type Auth, type LoginProvider } from '@system/db';
import { RateLimiter, RULES } from './rate-limit.js';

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

const isProvider = (v: unknown): v is LoginProvider => typeof v === 'string' && (LOGIN_PROVIDERS as readonly string[]).includes(v);

const MAX_BODY = 16 * 1024;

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
  /** Папка собранного интерфейса (apps/web/dist): index.html и assets/. */
  readonly webRoot: string;
  readonly now?: () => number;
}

/** Обработчик маршрутов: true — запрос обработан (или обрабатывается), false — не наш адрес. */
export type Routes = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => boolean;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly headers: Record<string, string> = {},
  ) {
    super(String(body['error'] ?? status));
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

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

/** Адрес человека: из CF-Connecting-IP (сервер доступен только через туннель Cloudflare), иначе адрес соединения. */
export function clientIp(req: IncomingMessage): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim() !== '') return cf.trim();
  return req.socket.remoteAddress ?? 'unknown';
}

/** Адрес Системы, каким его видит браузер (за туннелем — https по X-Forwarded-Proto). */
export function requestOrigin(req: IncomingMessage): string {
  const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const host = req.headers.host ?? 'localhost';
  return `${proto}://${host}`;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY) throw new HttpError(413, { error: 'too-large' });
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Тело JSON своего API. Только application/json (кросс-сайтовая форма так не отправит без предварительного
 * запроса CORS) и, если браузер прислал Origin, только с адреса самой Системы.
 */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== requestOrigin(req)) throw new HttpError(403, { error: 'origin' });
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, { error: 'json-only' });
  const raw = await readBody(req);
  try {
    const value: unknown = JSON.parse(raw.toString('utf8'));
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // ниже — общий ответ
  }
  throw new HttpError(400, { error: 'bad-json' });
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Запрос Node → Request для Better Auth. */
async function toRequest(req: IncomingMessage, method: string): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, value);
  }
  const body = method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(await readBody(req));
  return new Request(new URL(req.url ?? '/', requestOrigin(req)), { method, headers, ...(body ? { body } : {}) });
}

/** Ответ Better Auth → ответ Node (с несколькими Set-Cookie). */
async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers['set-cookie'] = cookies;
  headers['cache-control'] = 'no-store';
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
  }
  return headers;
}

export function createRoutes(options: RoutesOptions): Routes {
  const { auth, webRoot } = options;
  const now = options.now ?? Date.now;
  const signInLimit = new RateLimiter(RULES.signIn, now);
  const recoverIpLimit = new RateLimiter(RULES.recoverPerIp, now);
  const recoverGlobalLimit = new RateLimiter(RULES.recoverGlobal, now);
  const webRootNorm = normalize(webRoot.endsWith(sep) ? webRoot : webRoot + sep);

  function limit(limiter: RateLimiter, key: string): void {
    if (!limiter.take(key)) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(limiter.retryAfterSeconds(key)) });
    }
  }

  async function serveFile(res: ServerResponse, file: string, method: string, cache: string): Promise<boolean> {
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      return false;
    }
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
    if ((PAGES as readonly string[]).includes(path)) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, { error: 'method' }, { Allow: 'GET, HEAD' });
      if (!(await serveFile(res, join(webRootNorm, 'index.html'), method, 'no-store'))) throw new HttpError(503, { error: 'web-not-built' });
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
      limit(recoverIpLimit, clientIp(req));
      limit(recoverGlobalLimit, 'all');
      const result = await auth.redeemRecoveryCode(str(body['code']));
      if (!result.ok) throw new HttpError(400, { error: 'bad-code' });
      sendJson(res, 200, { newCode: result.newCode, resetToken: result.resetToken });
      return;
    }

    if (path === '/api/recover/password') {
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'POST' });
      const body = await readJson(req);
      limit(recoverIpLimit, clientIp(req));
      const result = await auth.setPasswordWithResetToken(str(body['resetToken']), str(body['password']), requestHeaders(req));
      if (result === 'bad-password') throw new HttpError(400, { error: 'bad-password' });
      if (result === null) throw new HttpError(400, { error: 'bad-token' });
      await sendResponse(res, result);
      return;
    }

    if (path === LOGIN_PROVIDERS_PATH) {
      if (method !== 'GET') throw new HttpError(405, { error: 'method' }, { Allow: 'GET' });
      // Э01: кнопки только настроенных служб входа (Т03.02).
      sendJson(res, 200, await auth.loginProviders());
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
      if (method !== 'PUT') throw new HttpError(405, { error: 'method' }, { Allow: 'PUT' });
      const name = path.slice(LOGIN_SETTINGS_PATH.length + 1);
      const body = await readJson(req);
      if (name === 'totp') {
        if (typeof body['on'] !== 'boolean') throw new HttpError(400, { error: 'bad-on' });
        await auth.setTotpEnabled(body['on']);
      } else if (isProvider(name)) {
        const result = await auth.setProvider(name, str(body['clientId']), str(body['clientSecret']));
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
      const signInLike =
        method === 'POST' &&
        (path === `${AUTH_BASE_PATH}/sign-in/email` || path === `${AUTH_BASE_PATH}/sign-in/social` || path === `${AUTH_BASE_PATH}/login-code/verify`);
      // Код из приложения — с тем же пределом попыток, что пароль (карточка 1.8).
      if (signInLike) limit(signInLimit, clientIp(req));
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
      (PAGES as readonly string[]).includes(path) ||
      path.startsWith('/assets/') ||
      path === '/api/install' ||
      path === '/api/install/code' ||
      path === '/api/install/saved' ||
      path.startsWith('/api/recover/') ||
      path === LOGIN_PROVIDERS_PATH ||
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
      console.error('вход: ошибка обработки запроса', err instanceof Error ? err.message : err);
      sendJson(res, 500, { error: 'internal' });
    });
    return true;
  };
}
