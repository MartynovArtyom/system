// Карточка 2.14 (#161): заголовки защиты на всех ответах и проверка Origin на всех изменяющих адресах API.
// Основание: модель угроз этапа 2, раздел 4, пункт 12 (ASVS 5.0: 3.4.1, 3.4.4, 3.5.1). Строк ТЗ нет.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHttps, requestOrigin } from './http.js';

/** HSTS: год, без preload и без поддоменов (адрес Системы ещё не выбран). */
export const HSTS_VALUE = 'max-age=31536000';

/** Изменяющие методы: их запросы к API проходят проверку Origin. */
export const MUTATING_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

/**
 * Заголовки на любой ответ: ставятся до обработчика, writeHead обработчика их дополняет.
 * HSTS — только когда запрос пришёл по https: признак тот же, по которому сервер строит свой адрес (requestOrigin)
 * и адрес для библиотеки входа.
 */
export function setSecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', HSTS_VALUE);
}

/** Адрес, который проверяется: весь API, включая вход, установку и восстановление (/api/auth, /api/install, /api/recover). */
export function isGuardedPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

/**
 * Пришёл ли изменяющий запрос со своего адреса. Свой адрес — requestOrigin(req): из него же берёт адрес вход
 * (trustedOrigins библиотеки входа — адрес запроса, переданного ей сервером).
 * - Есть Origin — только свой адрес («null» и чужой — нет).
 * - Нет Origin, есть Referer — адрес Referer должен быть своим.
 * - Нет ни того, ни другого — допустимо только без cookie: браузер с cookie шлёт Origin на изменяющие запросы,
 *   а запрос без cookie не несёт ни сессии, ни признака установщика (как и в проверке библиотеки входа).
 */
export function isSameOrigin(req: IncomingMessage): boolean {
  const own = requestOrigin(req);
  const origin = header(req, 'origin');
  if (origin !== undefined) return origin === own;
  const referer = header(req, 'referer');
  if (referer !== undefined) {
    try {
      return new URL(referer).origin === own;
    } catch {
      return false;
    }
  }
  return req.headers.cookie === undefined;
}

/** Отказ по Origin: 403 до обработчика. Возвращает true, если ответ отправлен. */
export function refuseForeignOrigin(req: IncomingMessage, res: ServerResponse, path: string, method: string): boolean {
  if (!(MUTATING_METHODS as readonly string[]).includes(method) || !isGuardedPath(path) || isSameOrigin(req)) return false;
  res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'origin' }));
  req.resume();
  return true;
}
