import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
// Клиент базы и SQL живут в @system/db (шов, карточка 1.1); здесь — функции и типы, которые он отдаёт.
import { journalOptionsFromEnv, type Database } from '@system/db';
import { canOpenSystem, nobody, whoAmIFromSession, type WhoAmI } from './auth.js';
import { createRoutes, type Routes } from './routes.js';
import { isSpaPath, serveStatic, serveSpaIndex } from './static.js';
import { dbTileStore, memoryTileStore, saveTiles, tilesFor, type TileStore } from './tiles.js';
import { handleJournal, isJournalPath, type JournalReader } from './journal.js';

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

export type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** Готова ли Система принимать запросы: база отвечает и миграции применены. Не бросает. */
export type Readiness = () => Promise<boolean>;

export interface HandlerOptions {
  /** Папка собранного интерфейса (apps/web/dist). Без неё интерфейс не отдаётся (404). */
  webDir?: string | undefined;
  /** «Кто вошёл и какая у него роль» (карточка 1.3). Без неё никто не вошёл. */
  whoAmI?: WhoAmI;
  /** Набор и порядок плиток: на сервере — в базе через шов; в модульных тестах — в памяти. */
  tileStore?: TileStore;
  /** Чтение журнала (карточка 2.2); без него /api/journal отвечает 503. */
  journal?: JournalReader;
  /** Прошла ли установка (есть Мастер). Без неё установка считается прошедшей. */
  installed?: () => Promise<boolean>;
}

const MAX_BODY = 16 * 1024;

/** Адреса API каркаса (карточка 1.5). */
const API_PATHS = new Set(['/api/me', '/api/tiles']);

function sendJson(res: ServerResponse, status: number, body: unknown, head: boolean): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(head ? undefined : JSON.stringify(body));
}

class BodyTooLarge extends Error {}

/** Тело JSON до MAX_BODY. Больше — BodyTooLarge: дальше не читаем, отвечает вызывающий (413). */
function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.off('data', onData);
        req.off('end', onEnd);
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };
    req.on('data', onData);
    req.on('end', onEnd);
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
  const user = await whoAmI(req);
  if (!user) {
    sendJson(res, 401, { error: 'not-signed-in' }, head);
    return;
  }
  if (path === '/api/me' && (method === 'GET' || head)) {
    // Версию работающей сборки видит только тот, кому открыт раздел «Система» (Т01.18, карточка 1.11).
    const system = canOpenSystem(user);
    sendJson(res, 200, { user: { id: user.id, role: user.role }, canOpenSystem: system, ...(system ? { version } : {}) }, head);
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
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        // Ответ уходит до закрытия соединения; остаток тела не читаем.
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(JSON.stringify({ error: 'too-large' }), () => req.destroy());
        return;
      }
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
  res.writeHead(405, { Allow: path === '/api/tiles' ? 'GET, HEAD, PUT' : 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
}

async function rootTarget(req: IncomingMessage, installed: () => Promise<boolean>, whoAmI: WhoAmI): Promise<'/install' | '/home' | '/login'> {
  if (!(await installed())) return '/install';
  return (await whoAmI(req)) ? '/home' : '/login';
}

export function createHandler(version: string, isReady: Readiness, routes?: Routes, options: HandlerOptions = {}): Handler {
  const whoAmI = options.whoAmI ?? nobody;
  const store = options.tileStore ?? memoryTileStore();
  const webDir = options.webDir;
  const installed = options.installed ?? (async () => true);
  return (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? 'GET';

    // Вход, установщик, восстановление и статика интерфейса (карточка 1.3).
    if (routes?.(req, res, path, method)) return;

    // Журнал: только чтение и только по праву (карточка 2.2).
    if (isJournalPath(path)) {
      handleJournal(req, res, path, method, whoAmI, options.journal).catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Только свои адреса API; прочих адресов нет вовсе (POST — 405, GET — 404 ниже), вход для этого не нужен.
    if (API_PATHS.has(path)) {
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
      // Открытой страницы версии больше нет (карточка 1.11): версия — в /health и в разделе «Система».
      // Свежая установка — на установщик, вошедший — на главный экран, остальные — на вход. Адрес ровно один из трёх.
      rootTarget(req, installed, whoAmI)
        .then((location) => {
          res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
          res.end();
        })
        .catch((err: unknown) => {
          console.error(err);
          if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
          else res.end();
        });
      return;
    }

    if (webDir !== undefined && isSpaPath(path)) {
      // Разделы — только после входа: без сессии сразу на экран входа (Э01), адрес ровно /login.
      whoAmI(req)
        .then((user) => {
          if (user) {
            serveSpaIndex(webDir, res, method === 'HEAD');
            return;
          }
          res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
          res.end();
        })
        .catch((err: unknown) => {
          console.error(err);
          if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
          else res.end();
        });
      return;
    }

    if (webDir !== undefined && path.startsWith('/assets/') && serveStatic(webDir, path, res, method === 'HEAD')) {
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
  // Журнал — до входа: действие входа без записи в журнал невозможно (карточка 2.2).
  const journal = await db.openJournal(journalOptionsFromEnv(env));
  const auth = await db.openAuth(journal);
  const webRoot = options.webRoot ?? resolveWebRoot(env);
  const routes = createRoutes({ auth, people: db.openPeople(journal), webRoot });
  const port = Number(env['PORT'] ?? 3000);
  const server = createServer(
    createHandler(version, async () => (await db.isReady()) && (await journal.isReady()), routes, {
      webDir: webRoot,
      whoAmI: whoAmIFromSession(auth),
      tileStore: dbTileStore(db),
      journal,
      installed: () => auth.hasMaster(),
    }),
  );
  server.listen(port, env['HOST']);
  await once(server, 'listening');
  return { server, version };
}
