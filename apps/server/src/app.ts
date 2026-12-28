import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  dbAppearanceStore,
  dbUserLanguageStore,
  isLanguage,
  languageFor,
  memoryAppearanceStore,
  memoryUserLanguageStore,
  parseBrand,
  type AppearanceStore,
  type UserLanguageStore,
} from './appearance.js';
// Клиент базы и SQL живут в @system/db (шов, карточка 1.1); здесь — функции и типы, которые он отдаёт.
import { isPersonalChatsMemory, journalOptionsFromEnv, type AgentMemorySettings, type Database, type JobQueue, type LlmConnections, type LlmPrices, type PersonalKeys, type PersonRights } from '@system/db';
import { canOpenSystem, nobody, whoAmIFromSession, type WhoAmI } from './auth.js';
import { createRoutes, type Routes } from './routes.js';
import { DEFAULT_BRAND, sendManifest, sendServiceWorker } from './pwa.js';
import { createSpendDebts, type SpendDebts } from './spend-debts.js';
import { isSpaPath, serveStatic, serveSpaIndex } from './static.js';
import { dbTileStore, memoryTileStore, saveTiles, tilesFor, type TileStore } from './tiles.js';
import { handleJournal, isJournalPath, type JournalReader } from './journal.js';
import { defineSelftest, handleJobs, isJobsPath } from './jobs.js';
import { createPersonalKeyRoutes, isPersonalKeyPath, notifyIfPersonalClosed } from './personal-key.js';
import { createLlmConnectionRoutes, createLlmService, isLlmConnectionsPath, type LlmServiceOptions } from './llm-connections.js';
import type { Resolve } from './model-address.js';
import { sendMail } from '@system/mail';
import { DEFAULT_BACKUP_DIR } from './backup-store.js';
import { createRepositoryRoute, REPOSITORY_API, type RepositoryDeps } from './repository.js';
import { repoServerFromEnv } from './repo-api.js';
import { defineBackupJob, handleBackups, isBackupsPath, scheduleBackups, type BackupDeps } from './backups.js';
import { refuseForeignOrigin, setSecurityHeaders } from './security.js';
import { createChatRoutes, createModelGateway, definePreviousChatsJob, interruptLeftovers, isChatsPath, PREVIOUS_CHATS_JOB, type ChatRoutes } from './chats.js';
import { createNotificationRoutes, isNotificationsPath, signInLimitReporter, type NotificationRoutes } from './notifications.js';
import { createRemovalFiles } from './removal-files.js';
import { createChatFiles, createFileRoutes, defineFileCleanup, isFilesPath, scheduleFileCleanup, type FileRoutes } from './files.js';
import { DEFAULT_FILES_DIR, folderFileStore } from './file-store.js';
import { createSandbox, DEFAULT_SANDBOX_DIR } from './sandbox.js';
import { createUploadCheck } from './upload-check.js';
import { DEFAULT_QUARANTINE_DIR, folderQuarantine } from './upload-quarantine.js';
import { createSignatures, DEFAULT_SCAN_BASE_DIR, DEFAULT_SCAN_DIR } from './upload-signatures.js';
import { createBaseRoutes, isBasePath, type BaseRoutes } from './base.js';
import { copyBytes } from './base-tools.js';
import { createTypeRoutes, isTypesPath, type TypeRoutes } from './types.js';
import { createTextWork } from './file-text.js';
import { createExtractor } from './text-extractor.js';
import { HttpError } from './http.js';
import { RateLimiter, RULES } from './rate-limit.js';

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
  /** Язык встречи и оформление установки (карточка 1.6). */
  appearanceStore?: AppearanceStore;
  /** Язык, выбранный человеком (карточка 1.6). */
  userLanguageStore?: UserLanguageStore;
  /** Чтение журнала (карточка 2.2); без него /api/journal отвечает 503. */
  journal?: JournalReader;
  /** Очередь заданий (карточка 2.3); без неё /api/system/jobs отвечает 503. */
  jobs?: JobQueue;
  /** Ключ личного (карточка 2.4); без него /api/system/personal-key отвечает 503. */
  personalKeys?: PersonalKeys;
  /** Резервные копии (карточка 2.5); без них /api/system/backups отвечает 503. */
  backups?: BackupDeps;
  /** Подключения к моделям (карточка 3.2); без них /api/me/llm-connections отвечает 503. */
  llmConnections?: LlmConnections;
  /** Таблица цен моделей (карточка 3.9); без неё /api/llm-prices отвечает 503. */
  llmPrices?: LlmPrices;
  /** Запросы к поставщикам моделей: в модульных тестах — записанные ответы. */
  modelAdapterOptions?: LlmServiceOptions;
  /** Разрешение имён для проверки адреса «совместимого» (карточка 3.6): в модульных тестах — подмена. */
  modelResolve?: Resolve;
  /** Общий предел обращений к поставщику (адреса подключений и выбор модели чата). */
  providerLimit?: RateLimiter;
  /** Прошла ли установка (есть Мастер). Без неё установка считается прошедшей. */
  installed?: () => Promise<boolean>;
  /** Права человека по роли (карточка 5.1) для /api/me: что показывать; решает всё равно ядро. */
  rightsOf?: (personId: string) => Promise<PersonRights>;
  /** Личная настройка памяти агента (карточка 5.37); без неё /api/me/agent-memory отвечает 503. */
  agentMemory?: AgentMemorySettings;
  /** Подключение репозитория Системы (карточка 7.1); без него /api/system/repository отвечает 503. */
  repository?: RepositoryDeps;
  /** Чат с агентом (карточка 3.4); без него /api/agents и /api/chats отвечают 503. */
  chats?: ChatRoutes;
  /** Уведомления (карточка 4.1); без них /api/notifications отвечает 503. */
  notifications?: NotificationRoutes;
  /** Файлы (карточка 5.2); без них /api/files и загрузка в чат отвечают 503. */
  files?: FileRoutes;
  /** База знаний (карточка 5.6); без неё /api/base отвечает 503. */
  base?: BaseRoutes;
  /** Типы и подтипы (карточка 5.10); без них /api/types отвечает 503. */
  types?: TypeRoutes;
}

/** Отказ поставщика модели: его подробности в лог не идут. */
const isModelErrorLike = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 'MODEL_ERROR';

/** Адреса, которыми меняют права на вещи; после своей вещи в адресе — её id. */
const RIGHTS_PATHS = /^\/api\/(?:(?:things|skills|base)\/([0-9A-Za-z-]{1,64})|files|categories|people|access-requests|system\/roles|chats\/[^/]+\/proposals|chats\/([0-9A-Za-z-]{1,64})\/archive)(?:\/|$)/;

/** Чьи права мог изменить запрос (5.35): id вещи; null — чьи угодно; undefined — ничьи. */
export function rightsTouched(path: string, method: string): readonly string[] | null | undefined {
  const m = method === 'GET' || method === 'HEAD' ? null : RIGHTS_PATHS.exec(path);
  return m === null ? undefined : (m[1] ?? m[2]) === undefined ? null : [(m[1] ?? m[2]) as string];
}

interface Ctx {
  version: string;
  whoAmI: WhoAmI;
  tiles: TileStore;
  appearance: AppearanceStore;
  languages: UserLanguageStore;
  rightsOf: ((personId: string) => Promise<PersonRights>) | undefined;
  agentMemory: AgentMemorySettings | undefined;
}

const MAX_BODY = 16 * 1024;
/** Оформление с логотипом до 512 КБ в base64 (+⅓) и полями. */
const MAX_BRAND_BODY = 720 * 1024;

/** Адреса API каркаса (карточка 1.5) и языка и оформления (карточка 1.6). */
const API_PATHS = new Set(['/api/me', '/api/tiles', '/api/brand', '/api/me/language', '/api/me/language/initial', '/api/me/agent-memory', '/api/appearance']);

function sendJson(res: ServerResponse, status: number, body: unknown, head: boolean): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(head ? undefined : JSON.stringify(body));
}

class BodyTooLarge extends Error {}

/** Тело JSON до limit. Больше — BodyTooLarge: дальше не читаем, отвечает вызывающий (413). */
function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > limit) {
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

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.writeHead(405, { Allow: allow, 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
}

/** Тело JSON или ответ с ошибкой (415/413/400) и undefined. Форма с чужого сайта не пришлёт application/json без CORS. */
async function jsonBody(req: IncomingMessage, res: ServerResponse, limit = MAX_BODY): Promise<Record<string, unknown> | undefined> {
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    sendJson(res, 415, { error: 'json-only' }, false);
    return undefined;
  }
  try {
    const body = await readJson(req, limit);
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch (err) {
    if (err instanceof BodyTooLarge) {
      // Ответ уходит до закрытия соединения; остаток тела не читаем.
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(JSON.stringify({ error: 'too-large' }), () => req.destroy());
      return undefined;
    }
    // ниже: 400
  }
  sendJson(res, 400, { error: 'bad-json' }, false);
  return undefined;
}

/** Публичное: язык встречи и оформление нужны и экрану входа (Т04.19, Т04.22). Логотип — отдельным адресом. */
async function brandInfo(ctx: Ctx): Promise<{ language: string; primary: string | null; logo: string | null }> {
  const a = await ctx.appearance.get();
  return { language: a.language, primary: a.primary, logo: a.logo ? `/brand/logo?v=${a.logo.version}` : null };
}

async function serveLogo(ctx: Ctx, res: ServerResponse, head: boolean): Promise<void> {
  const { logo } = await ctx.appearance.get();
  if (!logo) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': logo.type,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // SVG открыт напрямую — ничего не исполняет и никуда не ходит.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Content-Disposition': 'inline; filename="logo"',
  });
  res.end(head ? undefined : logo.bytes);
}

async function handleApi(req: IncomingMessage, res: ServerResponse, path: string, method: string, ctx: Ctx): Promise<void> {
  const head = method === 'HEAD';
  const read = method === 'GET' || head;

  if (path === '/api/brand') {
    if (!read) return methodNotAllowed(res, 'GET, HEAD');
    return sendJson(res, 200, await brandInfo(ctx), head);
  }

  const user = await ctx.whoAmI(req);
  if (!user) return sendJson(res, 401, { error: 'not-signed-in' }, head);

  switch (path) {
    case '/api/me': {
      if (!read) return methodNotAllowed(res, 'GET, HEAD');
      const language = await languageFor(ctx.languages, ctx.appearance, user.id);
      const system = canOpenSystem(user);
      // Роль — рядом с правами (5.3): роль с правом задавать доступ не меняет его самой себе, экран запирает её столбец.
      const { roleId, ...rights } = (await ctx.rightsOf?.(user.id)) ?? {};
      return sendJson(
        res,
        200,
        // Версию работающей сборки видит только тот, кому открыт раздел «Система» (Т01.18, карточка 1.11).
        { user: { id: user.id, role: user.role }, canOpenSystem: system, ...(system ? { version: ctx.version } : {}), language, ...(ctx.rightsOf ? { roleId, rights } : {}) },
        head,
      );
    }
    case '/api/me/language': {
      if (method !== 'PUT') return methodNotAllowed(res, 'PUT');
      const body = await jsonBody(req, res);
      if (!body) return;
      if (!isLanguage(body['language'])) return sendJson(res, 400, { error: 'bad-language' }, false);
      await ctx.languages.set(user.id, body['language']);
      return sendJson(res, 200, { language: body['language'] }, false);
    }
    case '/api/me/language/initial': {
      // Т04.32: язык, выбранный на экране входа, становится языком человека, только если своего у него ещё нет.
      if (method !== 'POST') return methodNotAllowed(res, 'POST');
      const body = await jsonBody(req, res);
      if (!body) return;
      if (!isLanguage(body['language'])) return sendJson(res, 400, { error: 'bad-language' }, false);
      return sendJson(res, 200, { language: await ctx.languages.setIfAbsent(user.id, body['language']) }, false);
    }
    case '/api/me/agent-memory': {
      // Т05.44: что агент сам помнит о личных чатах человека. Только своя настройка.
      if (!read && method !== 'PUT') return methodNotAllowed(res, 'GET, HEAD, PUT');
      if (!ctx.agentMemory) return sendJson(res, 503, { error: 'unavailable' }, head);
      const me = { id: user.id, email: user.email ?? user.id };
      if (read) return sendJson(res, 200, { personalChats: await ctx.agentMemory.get(me) }, head);
      const body = await jsonBody(req, res);
      if (!body) return;
      const value = body['personalChats'];
      if (!isPersonalChatsMemory(value)) return sendJson(res, 400, { error: 'bad-request', field: 'personalChats' }, false);
      await ctx.agentMemory.set(me, value);
      return sendJson(res, 200, { personalChats: value }, false);
    }
    case '/api/tiles': {
      if (read) return sendJson(res, 200, { tiles: await tilesFor(ctx.tiles, user, await ctx.rightsOf?.(user.id)) }, head);
      if (method !== 'PUT') return methodNotAllowed(res, 'GET, HEAD, PUT');
      const body = await jsonBody(req, res);
      if (!body) return;
      const order = body['order'];
      if (!Array.isArray(order)) return sendJson(res, 400, { error: 'order-required' }, false);
      return sendJson(res, 200, { tiles: await saveTiles(ctx.tiles, user, order, await ctx.rightsOf?.(user.id)) }, false);
    }
    case '/api/appearance': {
      // Э89: язык встречи и оформление задаёт Мастер (Т04.22); у остальных — отказ.
      if (!canOpenSystem(user)) return sendJson(res, 403, { error: 'forbidden' }, head);
      if (read) return sendJson(res, 200, await brandInfo(ctx), head);
      if (method !== 'PUT') return methodNotAllowed(res, 'GET, HEAD, PUT');
      const body = await jsonBody(req, res, MAX_BRAND_BODY);
      if (!body) return;
      const current = await ctx.appearance.get();
      let language = current.language;
      if (body['language'] !== undefined) {
        if (!isLanguage(body['language'])) return sendJson(res, 400, { error: 'bad-language' }, false);
        language = body['language'];
      }
      const brand = parseBrand({ primary: body['primary'], logo: body['logo'] }, current, randomUUID());
      if (!brand.ok) return sendJson(res, 400, { error: brand.error }, false);
      await ctx.appearance.set({ language, primary: brand.primary, logo: brand.logo }, { id: user.id, email: user.email ?? user.id });
      return sendJson(res, 200, await brandInfo(ctx), false);
    }
  }
  sendJson(res, 404, { error: 'not-found' }, head);
}

async function rootTarget(req: IncomingMessage, installed: () => Promise<boolean>, whoAmI: WhoAmI): Promise<'/install' | '/home' | '/login'> {
  if (!(await installed())) return '/install';
  return (await whoAmI(req)) ? '/home' : '/login';
}

export function createHandler(version: string, isReady: Readiness, routes?: Routes, options: HandlerOptions = {}): Handler {
  const ctx: Ctx = {
    version,
    whoAmI: options.whoAmI ?? nobody,
    tiles: options.tileStore ?? memoryTileStore(),
    appearance: options.appearanceStore ?? memoryAppearanceStore(),
    languages: options.userLanguageStore ?? memoryUserLanguageStore(),
    rightsOf: options.rightsOf,
    agentMemory: options.agentMemory,
  };
  const webDir = options.webDir;
  const repositoryRoute = options.repository ? createRepositoryRoute(ctx.whoAmI, options.repository) : undefined;
  const installed = options.installed ?? (async () => true);
  const personalKeyRoute = createPersonalKeyRoutes({ keys: options.personalKeys, whoAmI: ctx.whoAmI });
  // Без шва чата и слоя моделей адреса чата отвечают 503 (после проверки входа).
  const chatRoute = options.chats ?? createChatRoutes({ whoAmI: ctx.whoAmI });
  const notificationRoute = options.notifications ?? createNotificationRoutes({ whoAmI: ctx.whoAmI });
  const baseRoute = options.base ?? createBaseRoutes({ whoAmI: ctx.whoAmI });
  const typeRoute = options.types ?? createTypeRoutes({ whoAmI: ctx.whoAmI });
  const fileRoute = options.files ?? createFileRoutes({ whoAmI: ctx.whoAmI });
  const llmRoute = createLlmConnectionRoutes({
    llm: options.llmConnections,
    ...(options.llmPrices ? { prices: options.llmPrices } : {}),
    keys: options.personalKeys,
    whoAmI: ctx.whoAmI,
    ...(options.modelAdapterOptions ? { adapterOptions: options.modelAdapterOptions } : {}),
    ...(options.modelResolve ? { resolve: options.modelResolve } : {}),
    ...(options.providerLimit ? { providerLimit: options.providerLimit } : {}),
  });
  return (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const method = req.method ?? 'GET';

    // Карточка 2.14: заголовки защиты на любой ответ и проверка Origin изменяющих запросов к API — до всех обработчиков.
    setSecurityHeaders(req, res);
    if (refuseForeignOrigin(req, res, path, method)) return;

    // Права изменились — открытые страницы чатов узнают об этом сразу (5.35). Не вышло — узнают следующим своим запросом.
    const touched = rightsTouched(path, method);
    if (touched !== undefined) {
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) chatRoute.rightsChanged(touched).catch(() => console.error('чат: открытым страницам не сказано о перемене прав'));
      });
    }

    // Вход, установщик, восстановление и статика интерфейса (карточка 1.3).
    if (routes?.(req, res, path, method)) return;

    // Журнал: только чтение и только по праву (карточка 2.2).
    if (isJournalPath(path)) {
      handleJournal(req, res, path, method, ctx.whoAmI, options.journal).catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Очередь заданий: список и тестовое задание, только Мастер (карточка 2.3).
    if (isJobsPath(path)) {
      handleJobs(req, res, path, method, ctx.whoAmI, options.jobs).catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Ключ личного: состояние, создание, ввод кода, пробное шифрование; только Мастер (карточка 2.4).
    if (isPersonalKeyPath(path)) {
      personalKeyRoute(req, res, path, method).catch((err: unknown) => {
        console.error(err instanceof Error ? err.message : 'ключ личного: ошибка');
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Подключения к моделям: свои у каждого вошедшего (карточка 3.2). В лог — только факт, без подробностей запроса.
    if (isLlmConnectionsPath(path)) {
      llmRoute(req, res, path, method).catch((err: unknown) => {
        console.error(isModelErrorLike(err) ? 'подключения к моделям: отказ поставщика' : 'подключения к моделям: ошибка');
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Репозиторий Системы: ключ, права, отключение, только Мастер (карточка 7.1). В лог — только факт.
    if (path === REPOSITORY_API) {
      if (!repositoryRoute) return sendJson(res, 503, { error: 'unavailable' }, method === 'HEAD');
      repositoryRoute(req, res, method).catch((err: unknown) => {
        const refused = err instanceof HttpError ? err : null;
        if (!refused) console.error('репозиторий Системы: ошибка');
        if (!res.headersSent) sendJson(res, refused?.status ?? 500, refused?.body ?? { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Резервные копии: место, итог, «сделать сейчас», только Мастер (карточка 2.5).
    if (isBackupsPath(path)) {
      handleBackups(req, res, path, method, ctx.whoAmI, options.backups, options.jobs).catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Файлы (карточка 5.2) — раньше чата: загрузка живёт под адресом чата. Чат с агентом: агенты, чаты, история,
    // отправка, «что нового», стоп (карточка 3.4).
    const files = isFilesPath(path);
    if (files || isChatsPath(path)) {
      (files ? fileRoute : chatRoute)(req, res, path, method).catch((err: unknown) => {
        if (err instanceof HttpError) {
          if (!res.headersSent) {
            res.writeHead(err.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...err.headers });
            res.end(JSON.stringify(err.body));
          } else res.end();
          return;
        }
        console.error(err instanceof Error ? err.message : files ? 'файлы: ошибка' : 'чат: ошибка');
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // База знаний: список, поиск, карточка (карточка 5.6); типы и подтипы (5.10). Слова запроса в лог не идут.
    const types = isTypesPath(path);
    if (types || isBasePath(path)) {
      (types ? typeRoute : baseRoute)(req, res, path, method).catch((err: unknown) => {
        if (err instanceof HttpError) {
          if (!res.headersSent) {
            res.writeHead(err.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...err.headers });
            res.end(JSON.stringify(err.body));
          } else res.end();
          return;
        }
        const code = (err as { code?: unknown } | null)?.code;
        console.error(`${types ? 'типы' : 'база знаний'}: ошибка${typeof code === 'string' ? ` ${code}` : ''}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Уведомления: список, счётчики, «прочитано» (карточка 4.1).
    if (isNotificationsPath(path)) {
      notificationRoute(req, res, path, method).catch((err: unknown) => {
        if (err instanceof HttpError) {
          if (!res.headersSent) {
            res.writeHead(err.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...err.headers });
            res.end(JSON.stringify(err.body));
          } else res.end();
          return;
        }
        const journalDown = (err as { code?: unknown } | null)?.code === 'JOURNAL_UNAVAILABLE';
        console.error('уведомления: ошибка обработки запроса');
        if (!res.headersSent) sendJson(res, journalDown ? 503 : 500, { error: journalDown ? 'journal-unavailable' : 'internal' }, false);
        else res.end();
      });
      return;
    }

    // Только свои адреса API; прочих адресов нет вовсе (POST — 405, GET — 404 ниже), вход для этого не нужен.
    if (API_PATHS.has(path)) {
      handleApi(req, res, path, method, ctx).catch((err: unknown) => {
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

    if (path === '/brand/logo') {
      serveLogo(ctx, res, method === 'HEAD').catch((err: unknown) => {
        console.error(err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
        else res.end();
      });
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

    if (path === '/manifest.webmanifest') {
      // Установка как приложение (карточка 1.7, Н.02): манифест открыт и до входа — его читает и экран входа.
      // Имя на языке встречи, цвет и логотип компании — из оформления установки (карточка 1.6).
      ctx.appearance
        .get()
        .then((a) =>
          sendManifest(
            res,
            { language: a.language, primary: a.primary, logo: a.logo ? { src: `/brand/logo?v=${a.logo.version}`, type: a.logo.type } : null },
            method === 'HEAD',
          ),
        )
        .catch((err: unknown) => {
          console.error(err);
          sendManifest(res, DEFAULT_BRAND, method === 'HEAD');
        });
      return;
    }

    if (path === '/sw.js' && webDir !== undefined) {
      sendServiceWorker(webDir, version, res, method === 'HEAD')
        .then((sent) => {
          if (sent) return;
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
        })
        .catch((err: unknown) => {
          console.error(err);
          if (!res.headersSent) sendJson(res, 500, { error: 'internal' }, false);
          else res.end();
        });
      return;
    }

    if (path === '/') {
      // Открытой страницы версии больше нет (карточка 1.11): версия — в /health и в разделе «Система».
      // Свежая установка — на установщик, вошедший — на главный экран, остальные — на вход. Адрес ровно один из трёх.
      rootTarget(req, installed, ctx.whoAmI)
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
      ctx.whoAmI(req)
        .then(async (user) => {
          if (user) {
            // Страница сразу на языке человека (Т04.23), ещё до запросов интерфейса.
            serveSpaIndex(webDir, res, method === 'HEAD', await languageFor(ctx.languages, ctx.appearance, user.id));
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
  /** Запросы к GitHub (карточка 7.1); подмена — только в тестах. */
  readonly repoFetch?: typeof fetch;
  /** Папка собранного интерфейса; по умолчанию SYSTEM_WEB_DIR, иначе ../web рядом с dist сервера. */
  readonly webRoot?: string;
}

/** Где лежит собранный интерфейс apps/web: в образе — /app/web, рядом с /app/dist. */
export function resolveWebRoot(env: NodeJS.ProcessEnv): string {
  const fromEnv = env['SYSTEM_WEB_DIR']?.trim();
  return fromEnv ? fromEnv : fileURLToPath(new URL('../web/', import.meta.url));
}

/** Личное отперли — файлы, ждавшие ключа, можно разобрать (карточка 5.6). */
function afterOpen(keys: PersonalKeys, then: () => Promise<void>): PersonalKeys {
  return {
    ...keys,
    async open(code, actor) {
      const opened = await keys.open(code, actor);
      if (opened.ok) void then();
      return opened;
    },
  };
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
): Promise<{ server: Server; version: string; jobs: JobQueue; spendDebts: SpendDebts }> {
  const version = resolveVersion(env);
  // Негодный REPO_API_URL — отказ сразу, до базы: ключ репозитория не должен уйти на чужой адрес (карточка 7.1).
  const repoServer = repoServerFromEnv(env, options.repoFetch);
  if (repoServer.training) (options.log ?? console.log)(`репозиторий Системы: учебный адрес ${repoServer.baseUrl}, это не GitHub`);
  await migrateWithRetry(db, options);
  // Журнал — до входа: действие входа без записи в журнал невозможно (карточка 2.2).
  const journal = await db.openJournal(journalOptionsFromEnv(env));
  const auth = await db.openAuth(journal);
  const webRoot = options.webRoot ?? resolveWebRoot(env);
  const appearanceStore = dbAppearanceStore(db.openAppearance(journal));
  const events = db.openNotifications(journal);
  const roles = db.openRoles(journal);
  // Ключ личного (карточка 2.4): хранилище — сервис keys по адресу из SYSTEM_KEYS_ADDR. /health от него не зависит
  // (#133 п. 6): запертое или недоступное хранилище версию негодной не делает.
  const keysAddress = env['SYSTEM_KEYS_ADDR']?.trim() ?? '';
  const personalKeys = keysAddress !== '' ? db.openPersonalKeys(journal, { address: keysAddress }) : undefined;
  // Экраны входа сразу на языке встречи (Т04.22).
  const routes = createRoutes({ auth, people: db.openPeople(journal), things: db.openThings(journal, personalKeys), thingProperties: db.openThingProperties(journal, personalKeys), personalChats: db.openPersonalChats(journal, personalKeys), personalFiles: db.openPersonalFiles(journal, personalKeys), skills: db.openSkills(journal), personSkills: db.openPersonSkills(journal), roles, accessRequests: db.openAccessRequests(journal), webRoot, onSignInLimit: signInLimitReporter(events), pageLanguage: async () => (await appearanceStore.get()).language });
  // Очередь заданий (карточка 2.3): схема уже стоит (migrate), задания берутся с момента старта.
  const jobs = db.openJobs(journal);
  defineSelftest(jobs);
  // Файлы (карточка 5.2): байты — в папке тома backups; папка создаётся при первой загрузке, не при старте.
  const fileStore = folderFileStore(env['SYSTEM_FILES_DIR']?.trim() || DEFAULT_FILES_DIR);
  const fileSeam = db.openFiles(journal, personalKeys);
  // Проверка загруженного (карточка 5.8): карантин и сигнатуры — рядом с файлами, в том же томе.
  const quarantine = folderQuarantine(env['SYSTEM_QUARANTINE_DIR']?.trim() || DEFAULT_QUARANTINE_DIR, fileStore);
  // База знаний (карточка 5.6): текст файлов достаётся заданием очереди, отдельным процессом.
  const base = db.openBase(personalKeys);
  const textWork = createTextWork(jobs, base, fileStore, createExtractor());
  defineFileCleanup(jobs, fileSeam, fileStore, quarantine, () => textWork.catchUp());
  const uploadCheck = createUploadCheck({
    files: fileSeam,
    store: fileStore,
    quarantine,
    signatures: createSignatures({
      dir: env['SYSTEM_SCAN_DIR']?.trim() || DEFAULT_SCAN_DIR,
      baseDir: env['SYSTEM_SCAN_BASE_DIR']?.trim() || DEFAULT_SCAN_BASE_DIR,
    }),
    queue: jobs,
    notifications: events,
    keys: personalKeys,
    onReady: (answer) => {
      textWork.kick();
      if (answer !== null) chats.answerChanged(answer.chatId, answer.messageId);
    },
  });
  uploadCheck.define();
  // Резервные копии (карточка 2.5): задание очереди и расписание раз в сутки; папка места server — том backups.
  // Снимок хранилища ключей — рядом с копией (карточка 2.13).
  const backups: BackupDeps = {
    backups: db.openBackups(journal),
    version,
    dir: env['SYSTEM_BACKUP_DIR']?.trim() || DEFAULT_BACKUP_DIR,
    ...(personalKeys ? { keys: personalKeys } : {}),
    files: { ids: () => fileSeam.backupIds(), store: fileStore },
    notify: events,
  };
  defineBackupJob(jobs, backups);
  // Список стёртого и снятых прав (карточка 7.11): из основной базы — в базу журнала и в файлы рядом с копиями.
  const removalFiles = createRemovalFiles({ removals: db.openRemovals(journal), target: () => backups.backups.loadTarget(), dir: backups.dir });
  // Пересказ прежних чатов (карточка 3.25): чат собирается ниже, поэтому задания берутся после него.
  definePreviousChatsJob(jobs, async () => chats);
  if (personalKeys) {
    const people = db.openPeople(journal);
    const languages = dbUserLanguageStore(db);
    void notifyIfPersonalClosed({
      keys: personalKeys,
      master: async () => {
        const m = (await people.list()).find((p) => p.isMaster);
        return m ? { email: m.email, language: await languageFor(languages, appearanceStore, m.id) } : null;
      },
      mail: () => people.mailSettingsForSend(),
      send: sendMail,
    }).catch(() => console.error('ключ личного: проверка после старта оборвалась, письма не будет'));
  }
  // Чат с агентом (карточка 3.4): ответы, оборванные прошлым перезапуском, — interrupted до приёма запросов.
  const llmConnections = db.openLlmConnections(journal, personalKeys);
  const llmPrices = db.openLlmPrices(journal);
  const chatStore = db.openChats(journal, personalKeys);
  await interruptLeftovers(chatStore);
  // Один предел обращений к поставщику на человека для адресов подключений и выбора модели чата (3.2, 3.7).
  const providerLimit = new RateLimiter(RULES.modelProvider);
  // Уведомления и непрочитанное (карточка 4.1): один предел на человека для списка и отметки чата.
  const notifications = db.openNotifications(journal, personalKeys);
  const notificationsLimit = new RateLimiter(RULES.notifications);
  // Память чата (3.13): пересказ, индекс, get_record и открытие файла инструментами (5.4) — права и журнал в шве.
  const memory = db.openMemory(journal, personalKeys);
  // Расход, который не записался, ждёт записи и держит лимит (карточка 3.34).
  const spendDebts = createSpendDebts(llmConnections, db.openSpendRecovery(), { onStuck: (since, requests, recorded) => events.spendUnrecorded(since, requests, recorded) });
  // Ответы, оборванные падением сервера, — в учёт оценкой, тоже до приёма запросов (карточка 3.36, Т02.50).
  await spendDebts.recover();
  const chats = createChatRoutes({
    whoAmI: whoAmIFromSession(auth),
    isMaster: (personId) => roles.isMaster(personId),
    store: chatStore,
    models: createModelGateway({ ...llmConnections, ...spendDebts }, createLlmService(llmConnections), { providerLimit }),
    memory,
    tasks: db.openTasks(journal, personalKeys),
    skills: db.openSkillUse(journal),
    personSkills: db.openPersonSkills(journal),
    notifications,
    notificationsLimit,
    files: createChatFiles(fileSeam, fileStore, memory),
    queuePrevious: async (actor, since) => {
      await jobs.enqueue(PREVIOUS_CHATS_JOB, { since: since.toISOString() }, { kind: 'person', id: actor.id, email: actor.email });
    },
    agentBase: db.openAgentBase(journal, personalKeys),
    copies: copyBytes(fileStore),
    // Агент считает кодом (карточка 6.67): инструмент появится, когда на установке есть сервис песочницы.
    code: { sandbox: createSandbox({ dir: env['SYSTEM_SANDBOX_DIR']?.trim() || DEFAULT_SANDBOX_DIR }), runs: db.openCodeRuns(journal, personalKeys), memory, store: fileStore, onMade: () => uploadCheck.kick() },
    onCopied: () => textWork.kick(),
  });
  await jobs.start();
  removalFiles.start();
  await scheduleBackups(jobs);
  await scheduleFileCleanup(jobs);
  await uploadCheck.start();
  // Файлы, загруженные до 5.6 или не разобранные до перезапуска.
  await textWork.catchUp();
  // Файлы, загруженные до 5.10, получают тип один раз, фоном: ни старт, ни отпирание личного его не ждут.
  const typeOld = (): void => {
    fileSeam.typeOld().catch((err: unknown) => console.error(`файлы: тип старых файлов не проставлен (${String((err as { code?: unknown } | null)?.code ?? 'ошибка')})`));
  };
  typeOld();
  const port = Number(env['PORT'] ?? 3000);
  const server = createServer(
    createHandler(version, async () => (await db.isReady()) && (await journal.isReady()), routes, {
      webDir: webRoot,
      whoAmI: whoAmIFromSession(auth),
      tileStore: dbTileStore(db),
      appearanceStore,
      userLanguageStore: dbUserLanguageStore(db),
      journal,
      jobs,
      ...(personalKeys ? { personalKeys: afterOpen(personalKeys, async () => {
              typeOld();
              await textWork.catchUp();
            }) } : {}),
      backups,
      llmConnections,
      llmPrices,
      providerLimit,
      chats,
      notifications: createNotificationRoutes({ whoAmI: whoAmIFromSession(auth), notifications, limit: notificationsLimit }),
      files: createFileRoutes({ whoAmI: whoAmIFromSession(auth), files: fileSeam, store: fileStore, onUploaded: uploadCheck.kick, onWork: () => textWork.kick() }),
      base: createBaseRoutes({ whoAmI: whoAmIFromSession(auth), base, files: fileSeam, answersSaved: chats.answersSaved }),
      types: createTypeRoutes({ whoAmI: whoAmIFromSession(auth), types: db.openThingTypes(journal) }),
      installed: () => auth.hasMaster(),
      rightsOf: (personId) => roles.rightsOf(personId),
      agentMemory: db.openAgentMemorySettings(journal),
      repository: { repository: db.openRepository(journal), server: repoServer },
    }),
  );
  server.listen(port, env['HOST']);
  await once(server, 'listening');
  server.once('close', () => removalFiles.stop());
  void chats.resumeWaiting();
  return { server, version, jobs, spendDebts };
}
