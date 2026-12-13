// Маршруты входа, установщика и восстановления кодом (карточка 1.3) и статика интерфейса apps/web.
// Логика и хранение — в @system/db (интерфейс Auth); здесь только HTTP: разбор запроса, ограничение
// частоты, ответы. Экраны: Э04 /install, Э01 /login, Э03 /recover.
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { AUTH_BASE_PATH, type Auth, type People } from '@system/db';
import { createPeopleRoutes, INVITE_PAGE_PREFIX, isPeoplePath, type SendInviteMail } from './people.js';
import { RateLimiter, RULES } from './rate-limit.js';

/** Адреса экранов, которые отдают страницу интерфейса (совпадают с tests/acceptance/stage1/support/paths.ts). */
export const PAGES = ['/install', '/login', '/recover'] as const;

/** Из Better Auth наружу открыты только эти адреса; регистрация и всё прочее — 404. */
export const AUTH_ALLOWED = new Set([`${AUTH_BASE_PATH}/sign-in/email`, `${AUTH_BASE_PATH}/sign-out`, `${AUTH_BASE_PATH}/get-session`]);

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
  /** Люди, приглашения и почта (карточка 1.4). */
  readonly people: People;
  /** Отправка письма; подменяется только в тестах. */
  readonly send?: SendInviteMail;
  /** Папка собранного интерфейса (apps/web/dist): index.html и assets/. */
  readonly webRoot: string;
  readonly now?: () => number;
}

/** Обработчик маршрутов: true — запрос обработан (или обрабатывается), false — не наш адрес. */
export type Routes = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => boolean;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly headers: Record<string, string> = {},
  ) {
    super(String(body['error'] ?? status));
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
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
export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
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

export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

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
export async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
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

export function requestHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
  }
  return headers;
}

/** Страница приглашения: /invite/<код>, код — 43 знака base64url (Э02). */
const INVITE_PAGE_RE = new RegExp(`^${INVITE_PAGE_PREFIX}[A-Za-z0-9_-]{1,64}$`);

function isPage(path: string): boolean {
  return (PAGES as readonly string[]).includes(path) || INVITE_PAGE_RE.test(path);
}

export function createRoutes(options: RoutesOptions): Routes {
  const { auth, webRoot } = options;
  const now = options.now ?? Date.now;
  const signInLimit = new RateLimiter(RULES.signIn, now);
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
    if (isPage(path)) {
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
        // Э04: открыт ли установщик (только пока нет ни одного Мастера).
        sendJson(res, 200, { open: !(await auth.hasMaster()) });
        return;
      }
      if (method !== 'POST') throw new HttpError(405, { error: 'method' }, { Allow: 'GET, POST' });
      const body = await readJson(req);
      const result = await auth.createMaster(str(body['email']), str(body['password']));
      if (!result.ok) throw new HttpError(result.error === 'installed' ? 409 : 400, { error: result.error });
      // Код уходит в ответ один раз и больше нигде не выводится (Т03.08).
      sendJson(res, 201, { recoveryCode: result.recoveryCode });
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

    if (await peopleRoute(req, res, path, method)) return;

    if (path === AUTH_BASE_PATH || path.startsWith(`${AUTH_BASE_PATH}/`)) {
      // Регистрации нет (Т03.07): адреса Better Auth, кроме входа, выхода и сессии, закрыты.
      if (!AUTH_ALLOWED.has(path)) throw new HttpError(404, { error: 'not-found' });
      if (path === `${AUTH_BASE_PATH}/sign-in/email` && method === 'POST') limit(signInLimit, clientIp(req));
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
      path.startsWith('/api/recover/') ||
      isPeoplePath(path) ||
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
