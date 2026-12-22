// Общие помощники HTTP маршрутов сервера (вынесены из routes.ts в карточке 1.4, чтобы people.ts и routes.ts
// не импортировали друг друга по кругу).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { JOURNAL_UNAVAILABLE, KEYS_UNAVAILABLE, PERSONAL_ABSENT, PERSONAL_CLOSED } from '@system/db';

const MAX_BODY = 16 * 1024;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
    readonly headers: Record<string, string> = {},
  ) {
    super(String(body['error'] ?? status));
  }
}

/** Ошибки хранилища ключей и журнала (бросает шов) → HTTP; прочее, включая HttpError, — дальше как есть. */
export function seamThrown(err: unknown): never {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === PERSONAL_CLOSED) throw new HttpError(423, { error: 'personal-closed' });
  if (code === PERSONAL_ABSENT) throw new HttpError(409, { error: 'not-created' });
  if (code === KEYS_UNAVAILABLE) throw new HttpError(503, { error: 'keys-unavailable' });
  if (code === JOURNAL_UNAVAILABLE) throw new HttpError(503, { error: 'journal-unavailable' });
  throw err;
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

/** Пришёл ли запрос по https: за туннелем — по X-Forwarded-Proto (сервер слушает только туннель). */
export function isHttps(req: IncomingMessage): boolean {
  return req.headers['x-forwarded-proto'] === 'https';
}

/** Адрес Системы, каким его видит браузер (за туннелем — https по X-Forwarded-Proto). */
export function requestOrigin(req: IncomingMessage): string {
  const proto = isHttps(req) ? 'https' : 'http';
  const host = req.headers.host ?? 'localhost';
  return `${proto}://${host}`;
}

export async function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new HttpError(413, { error: 'too-large' });
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Тело JSON своего API. Только application/json (кросс-сайтовая форма так не отправит без предварительного
 * запроса CORS) и, если браузер прислал Origin, только с адреса самой Системы.
 */
export async function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== requestOrigin(req)) throw new HttpError(403, { error: 'origin' });
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) throw new HttpError(415, { error: 'json-only' });
  const raw = await readBody(req, limit);
  try {
    const value: unknown = JSON.parse(raw.toString('utf8'));
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // ниже — общий ответ
  }
  throw new HttpError(400, { error: 'bad-json' });
}

export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Почта из тела входа для ключа предела (без учёта регистра); тело не JSON или без почты — пустая строка. */
export function emailOf(raw: Buffer): string {
  try {
    const value: unknown = JSON.parse(raw.toString('utf8'));
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return str((value as Record<string, unknown>)['email']).trim().toLowerCase().slice(0, 320);
    }
  } catch {
    // ниже — пустая строка
  }
  return '';
}

/** Запрос Node → Request для Better Auth; `raw` — уже прочитанное тело (вход по паролю читает его сам для предела). */
export async function toRequest(req: IncomingMessage, method: string, raw?: Buffer): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, value);
  }
  const body = method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(raw ?? (await readBody(req)));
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
