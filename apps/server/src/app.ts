import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { canOpenSystem, nobody, type WhoAmI } from './auth.js';
import { isSpaPath, serveStatic, serveSpaIndex } from './static.js';
import { memoryTileStore, saveTiles, tilesFor, type TileStore } from './tiles.js';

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

export interface HandlerOptions {
  /** Папка собранного интерфейса (apps/web/dist). Без неё интерфейс не отдаётся (404). */
  webDir?: string | undefined;
  /** «Кто вошёл и какая у него роль» (карточка 1.3). Без неё никто не вошёл. */
  whoAmI?: WhoAmI;
  /** Набор и порядок плиток (до карточки 1.1 — в памяти). */
  tileStore?: TileStore;
}

const MAX_BODY = 16 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown, head: boolean): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(head ? undefined : JSON.stringify(body));
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  version: string,
  whoAmI: WhoAmI,
  store: TileStore,
): Promise<void> {
  const head = method === 'HEAD';
  const user = whoAmI(req);
  if (!user) {
    sendJson(res, 401, { error: 'not-signed-in' }, head);
    return;
  }
  if (path === '/api/me' && (method === 'GET' || head)) {
    sendJson(res, 200, { user: { id: user.id, role: user.role }, canOpenSystem: canOpenSystem(user), version }, head);
    return;
  }
  if (path === '/api/tiles' && (method === 'GET' || head)) {
    sendJson(res, 200, { tiles: await tilesFor(store, user) }, head);
    return;
  }
  if (path === '/api/tiles' && method === 'PUT') {
    // Только JSON: форма с чужого сайта не может прислать application/json без разрешения CORS.
    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      sendJson(res, 415, { error: 'json-only' }, false);
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'bad-json' }, false);
      return;
    }
    const order = (body as { order?: unknown } | null)?.order;
    if (!Array.isArray(order)) {
      sendJson(res, 400, { error: 'order-required' }, false);
      return;
    }
    sendJson(res, 200, { tiles: await saveTiles(store, user, order) }, false);
    return;
  }
  if (path === '/api/me' || path === '/api/tiles') {
    res.writeHead(405, { Allow: path === '/api/tiles' ? 'GET, HEAD, PUT' : 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  sendJson(res, 404, { error: 'not-found' }, head);
}

export function createHandler(version: string, options: HandlerOptions = {}): Handler {
  const page = renderVersionPage(version);
  const whoAmI = options.whoAmI ?? nobody;
  const store = options.tileStore ?? memoryTileStore();
  const webDir = options.webDir;
  return (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? 'GET';

    if (path.startsWith('/api/')) {
      handleApi(req, res, path, method, version, whoAmI, store).catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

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

    if (webDir !== undefined && isSpaPath(path)) {
      serveSpaIndex(webDir, res, method === 'HEAD');
      return;
    }

    if (webDir !== undefined && path.startsWith('/assets/') && serveStatic(webDir, path, res, method === 'HEAD')) {
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  };
}

/** Папка интерфейса по умолчанию: в репозитории apps/web/dist рядом с apps/server/dist. В образе задаётся SYSTEM_WEB_DIR. */
function defaultWebDir(): string {
  return fileURLToPath(new URL('../../web/dist', import.meta.url));
}

/**
 * Старт сервера. Сначала проверяется версия: без полного хеша в SYSTEM_VERSION бросает ошибку
 * и порт не открывает.
 */
export function startServer(env: NodeJS.ProcessEnv = process.env): { server: Server; version: string } {
  const version = resolveVersion(env);
  const port = Number(env['PORT'] ?? 3000);
  const server = createServer(
    createHandler(version, { webDir: env['SYSTEM_WEB_DIR'] ?? defaultWebDir() }),
  );
  server.listen(port, env['HOST']);
  return { server, version };
}
