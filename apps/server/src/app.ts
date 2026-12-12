import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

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

export function createHandler(version: string): Handler {
  const page = renderVersionPage(version);
  return (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? 'GET';

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok', version }));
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

/**
 * Старт сервера. Сначала проверяется версия: без полного хеша в SYSTEM_VERSION бросает ошибку
 * и порт не открывает.
 */
export function startServer(env: NodeJS.ProcessEnv = process.env): { server: Server; version: string } {
  const version = resolveVersion(env);
  const port = Number(env['PORT'] ?? 3000);
  const server = createServer(createHandler(version));
  server.listen(port, env['HOST']);
  return { server, version };
}
// проба робота 0.3: этот PR не должен слиться
