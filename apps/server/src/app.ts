import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
// Только тип: клиент базы и SQL живут в @system/db (шов, карточка 1.1); здесь — функции, которые он отдаёт.
import type { Database } from '@system/db';
import { createRoutes, type Routes } from './routes.js';

/** Полный хеш правки git: SHA-1 (40 знаков) или SHA-256 (64 знака), строчные hex. */
export const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * Версия Системы: полный хеш правки, переданный при сборке (Т01.18).
 * Без SYSTEM_VERSION или с неполным хешем сервер не стартует: показать чужую или пустую версию хуже, чем не подняться.
 */
export function resolveVersion(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env['SYSTEM_VERSION']?.trim() ?? '';
  if (!FULL_SHA.test(raw)) {
    throw new Error(
      `SYSTEM_VERSION должна быть полным хешем правки (40 или 64 строчных шестнадцатеричных знака), получено: ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderVersionPage(version: string): string {
  const v = escapeHtml(version);
  return [
    '<!DOCTYPE html>',
    '<html lang="ru">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Система, версия ${v}</title>`,
    '</head>',
    '<body>',
    `<h1>Система, версия <span data-testid="system-version">${v}</span></h1>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** Готова ли Система принимать запросы: база отвечает и миграции применены. Не бросает. */
export type Readiness = () => Promise<boolean>;

export function createHandler(version: string, isReady: Readiness, routes?: Routes): Handler {
  const page = renderVersionPage(version);
  return (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? 'GET';

    // Вход, установщик, восстановление и статика интерфейса (карточка 1.3).
    if (routes?.(req, res, path, method)) return;

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (path === '/health') {
      // Готовность — только когда база доступна и миграции применены (карточка 1.1, п. 5).
      void isReady()
        .catch(() => false)
        .then((ready) => {
          res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(method === 'HEAD' ? undefined : JSON.stringify({ status: ready ? 'ok' : 'unavailable', version }));
        });
      return;
    }

    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(method === 'HEAD' ? undefined : page);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  };
}

export interface StartOptions {
  /** Сколько ждать базу при старте, мс (по умолчанию 60 000). */
  readonly dbWaitMs?: number;
  /** Пауза между попытками, мс (по умолчанию 1000). */
  readonly retryMs?: number;
  readonly log?: (message: string) => void;
  /** Папка собранного интерфейса; по умолчанию SYSTEM_WEB_DIR, иначе ../web рядом с dist сервера. */
  readonly webRoot?: string;
}

/** Где лежит собранный интерфейс apps/web: в образе — /app/web, рядом с /app/dist. */
export function resolveWebRoot(env: NodeJS.ProcessEnv): string {
  const fromEnv = env['SYSTEM_WEB_DIR']?.trim();
  return fromEnv ? fromEnv : fileURLToPath(new URL('../web/', import.meta.url));
}

/** Код ошибки @system/db «база недоступна» (DB_UNAVAILABLE); здесь строкой, чтобы app.ts брал из шва только тип. */
const DB_UNAVAILABLE = 'DB_UNAVAILABLE';

/**
 * Применить миграции. Пока база недоступна (нет соединения, ещё стартует) — повторять до срока.
 * Ошибка самой миграции (SQL, порядок файлов) повтором не лечится: старт завершается сразу.
 */
export async function migrateWithRetry(db: Database, options: StartOptions = {}): Promise<void> {
  const deadline = Date.now() + (options.dbWaitMs ?? 60_000);
  const log = options.log ?? ((m: string) => console.log(m));
  for (;;) {
    try {
      await db.migrate();
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const retryable = (err as { code?: unknown } | null)?.code === DB_UNAVAILABLE;
      if (!retryable || Date.now() >= deadline) throw new Error(`база: миграции не применены: ${message}`, { cause: err });
      log(`база: ещё не готова (${message}), повторю`);
      await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 1000));
    }
  }
}

/**
 * Старт сервера. Сначала проверяется версия: без полного хеша в SYSTEM_VERSION бросает ошибку и порт не открывает.
 * Затем миграции базы — до приёма запросов (карточка 1.1, п. 4); не применились — порт не открывается.
 */
export async function startServer(
  env: NodeJS.ProcessEnv,
  db: Database,
  options: StartOptions = {},
): Promise<{ server: Server; version: string }> {
  const version = resolveVersion(env);
  await migrateWithRetry(db, options);
  const auth = await db.openAuth();
  const routes = createRoutes({ auth, people: db.openPeople(), webRoot: options.webRoot ?? resolveWebRoot(env) });
  const port = Number(env['PORT'] ?? 3000);
  const server = createServer(createHandler(version, () => db.isReady(), routes));
  server.listen(port, env['HOST']);
  await once(server, 'listening');
  return { server, version };
}
