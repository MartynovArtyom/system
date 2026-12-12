import type { IncomingMessage, ServerResponse } from 'node:http';

/** Значение версии, когда при сборке не передали SYSTEM_VERSION. */
export const UNKNOWN_VERSION = 'unknown';

/** Версия Системы: полный хеш правки, переданный при сборке (Т01.18). */
export function resolveVersion(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env['SYSTEM_VERSION']?.trim();
  return raw !== undefined && raw !== '' ? raw : UNKNOWN_VERSION;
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
