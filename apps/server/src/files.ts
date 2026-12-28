// Файлы: загрузка в чат, карточка, скачивание, удаление, файл в сообщении и у модели, уборка (карточка 5.2; Т16.03,
// Т16.09–Т16.12, Т04.05; договор #250 7944301976, решение 7944321067, уточнения 7944461665).
// Право, запись и журнал — шов files.ts (@system/db), байты — FileStore; здесь HTTP, порядок записи и пределы.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { FILE_LIMITS, ORIGIN_ANSWERS, type FileError, type FilePart, type Files, type JobQueue, type JournalActor, type FileState, type Memory, type MemoryReader, type ModelProvider, type StoredFile, type UploadPlace } from '@system/db';
import { attachable } from '@system/models';
import { ATTACH_LIMITS, fitsAlone, neutralName, type AttachmentPart } from './attachments.js';
import type { WhoAmI } from './auth.js';
import { sealBytes, sealedSize } from './file-cipher.js';
import { plainBytes, type FileStore } from './file-store.js';
import { TEXTUAL, VIEWABLE, typeDetector } from './file-type.js';
import { FILE_LIMIT, fileToolError, NOT_TEXT, runFileCall, type FileCall, type FileToolResult } from './file-tools.js';
import { HttpError, readJson, seamThrown, sendJson } from './http.js';
import { RECORD_NOT_FOUND } from './memory.js';
import { RateLimiter, RULES } from './rate-limit.js';
import type { Quarantine } from './upload-quarantine.js';

export const FILES_API = '/api/files';

const ID = '([0-9A-Za-z-]{1,64})';
const UPLOAD_RE = new RegExp(`^/api/chats/${ID}/files$`);
/** Ответ «личное или рабочее» на файлы одного сообщения (5.15). */
const ORIGIN_API = `${FILES_API}/origin`;
const FILE_RE = new RegExp(`^${FILES_API}/${ID}$`);
const CONTENT_RE = new RegExp(`^${FILES_API}/${ID}/content$`);

export function isFilesPath(path: string): boolean {
  return path === FILES_API || path.startsWith(`${FILES_API}/`) || UPLOAD_RE.test(path);
}

/** Пределы сервера (приняты в #250 7944321067); размеры файла и установки — FILE_LIMITS шва. */
export const UPLOAD_LIMITS = {
  /** Столько свободного места остаётся на диске после загрузки: база и копии живут на том же диске. */
  freeMin: 2 * 1024 * 1024 * 1024,
  /** Одновременных загрузок у одного человека. */
  parallel: 2,
  /** Знаков в файле, который уходит модели содержимым (Т16.12). */
  modelFileChars: 100_000,
  /** Знаков всех файлов в одном запросе к модели. */
  modelTotalChars: 200_000,
  /** Столько ответ агента ждёт проверку приложенного файла; дальше файл уходит ссылкой (5.8, решение #265 7947538156, п. 3). */
  checkWaitMs: 15_000,
} as const;

/** Задание уборки: файлы без записи и недописанные старше суток. */
export const CLEANUP_JOB = 'files.cleanup';
export const CLEANUP_AT_UTC = '04:30';
const DAY_MS = 24 * 60 * 60_000;

export interface FileRoutesOptions {
  readonly whoAmI: WhoAmI;
  /** Без шва и хранилища адреса отвечают 503. */
  readonly files?: Files | undefined;
  readonly store?: FileStore | undefined;
  /** Файл принят — проверить (5.8). */
  readonly onUploaded?: (() => void) | undefined;
  /** Файл назван рабочим — разобрать его текст заново, для общего поиска (5.15). */
  readonly onWork?: (() => void) | undefined;
}

export type FileRoutes = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<void>;

const NOT_FOUND = { error: 'not-found' } as const;

function fail(error: FileError): never {
  if (error === 'not-found') throw new HttpError(404, NOT_FOUND);
  if (error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
  // Чат уведомлений (4.1) файлов не принимает: решение #250 7947105688.
  if (error === 'files-not-here') throw new HttpError(409, { error: 'files-not-here' });
  if (error === 'answered' || error === 'archived') throw new HttpError(409, { error });
  if (error === 'no-space') throw new HttpError(507, { error: 'no-space' });
  if (error === 'upload-forbidden') throw new HttpError(403, { error });
  if (error === 'bad-visibility' || error === 'bad-category') throw new HttpError(400, { error });
  throw new HttpError(400, { error: 'bad-request', field: 'name' });
}

function allow(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
}

export type OutwardState = 'processing' | 'ready' | 'failed';
/**
 * Состояние наружу (5.8): загрузивший видит «обрабатывается» и «не загрузился» — о проверке ответ не говорит (Т17.24).
 */
const OUTWARD: Record<FileState, OutwardState> = { checking: 'processing', ready: 'ready', quarantined: 'failed' };
const uploadedJson = (f: StoredFile) => ({ id: f.id, name: f.name, sizeBytes: f.sizeBytes, mime: f.mime, state: OUTWARD[f.state], createdAt: f.createdAt.toISOString() });
/** personal, canMakePersonal и titleForAll (5.26, Т16.64, Т16.65, Т16.69) приходят только хозяину: личный файл другим не виден, а остальные шов ставит только ему. */
const fileJson = (f: StoredFile) => ({ ...uploadedJson(f), authorId: f.authorId, source: f.source, chatId: f.chatId, ask: f.ask, ...(f.personal ? { personal: true } : {}), ...(f.canMakePersonal ? { canMakePersonal: true } : {}), ...(f.titleForAll ? { titleForAll: true } : {}) });

/** Имя для Content-Disposition: ASCII-замена и точное имя по RFC 5987. */
export function disposition(kind: 'attachment' | 'inline', raw: string): string {
  // Непарная половина знака (её можно прислать при переименовании) уронила бы encodeURIComponent.
  const name = raw.toWellFormed();
  const plain = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%]/g, '_');
  const exact = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${plain}"; filename*=UTF-8''${exact}`;
}

/**
 * Отказ, когда тело ещё идёт: ответ уходит сразу, остаток тела читается и выбрасывается, чтобы браузер успел увидеть
 * ответ, но не дольше срока и не больше двух пределов файла — дальше соединение рвётся.
 */
function refuseEarly(req: IncomingMessage): void {
  if (req.readableEnded || req.destroyed) return;
  let left = FILE_LIMITS.fileMax * 2;
  const timer = setTimeout(() => req.destroy(), 10_000);
  timer.unref();
  req.on('data', (chunk: Buffer) => {
    left -= chunk.length;
    if (left < 0) req.destroy();
  });
  req.on('close', () => clearTimeout(timer));
  req.on('error', () => undefined);
  req.resume();
}

/** Видимость и категории загрузки в базу: ?visibility=…&categoryId=…&categoryId=…; не названы — решает роль. */
function placeOf(params: URLSearchParams): UploadPlace {
  const visibility = params.get('visibility');
  const categoryIds = params.getAll('categoryId');
  return { ...(visibility !== null ? { visibility } : {}), ...(categoryIds.length > 0 ? { categoryIds } : {}) };
}

export function createFileRoutes(options: FileRoutesOptions): FileRoutes {
  const limit = new RateLimiter(RULES.fileUpload);
  const uploading = new Map<string, number>();

  async function signedIn(req: IncomingMessage): Promise<JournalActor> {
    const user = await options.whoAmI(req);
    if (!user) throw new HttpError(401, { error: 'not-signed-in' });
    return { id: user.id, email: user.email ?? user.id };
  }

  function seam(): { files: Files; store: FileStore } {
    if (!options.files || !options.store) throw new HttpError(503, { error: 'unavailable' });
    return { files: options.files, store: options.store };
  }

  async function upload(req: IncomingMessage, res: ServerResponse, actor: JournalActor, chatId: string | null): Promise<void> {
    const { files, store } = seam();
    if ((req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') {
      throw new HttpError(415, { error: 'bytes-only' });
    }
    if ((uploading.get(actor.id) ?? 0) >= UPLOAD_LIMITS.parallel) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': '5' });
    if (!limit.take(actor.id)) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(limit.retryAfterSeconds(actor.id)) });
    uploading.set(actor.id, (uploading.get(actor.id) ?? 0) + 1);
    try {
      const declared = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
      if (declared !== null && declared > FILE_LIMITS.fileMax) throw new HttpError(413, { error: 'too-large' });
      if (declared === 0) throw new HttpError(400, { error: 'empty-file' });
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const begun = chatId === null ? await files.beginBaseUpload(actor, params.get('name'), placeOf(params)) : await files.beginUpload(actor, chatId, params.get('name'));
      if (!begun.ok) fail(begun.error);
      const ticket = begun.value;
      // Размер не заявлен (тело кусками) — считаем по наибольшему.
      const expected = declared ?? FILE_LIMITS.fileMax;
      if ((await files.usedBytes()) + (declared ?? 1) > FILE_LIMITS.totalMax) fail('no-space');
      if ((await store.freeBytes()) - sealedSize(expected) < UPLOAD_LIMITS.freeMin) fail('no-space');

      const detector = typeDetector();
      let sizeBytes = 0;
      async function* body(): AsyncGenerator<Uint8Array> {
        // destroyOnReturn: false — отказ посреди тела (413) не должен рвать соединение раньше ответа.
        for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          sizeBytes += chunk.length;
          if (sizeBytes > FILE_LIMITS.fileMax) throw new HttpError(413, { error: 'too-large' });
          detector.feed(chunk);
          yield chunk;
        }
        if (sizeBytes === 0) throw new HttpError(400, { error: 'empty-file' });
      }
      // Порядок (договор, п. 9): байты на диске целиком, затем запись и журнал. Обрыв между ними оставляет только файл
      // без записи — его уберёт ночное задание; обратного (записи без файла) не бывает.
      try {
        await store.put(ticket.id, ticket.key === null ? body() : sealBytes(body(), ticket.key, ticket.id));
      } catch (err) {
        if (['ENOSPC', 'EDQUOT'].includes(String((err as NodeJS.ErrnoException | null)?.code))) fail('no-space');
        throw err;
      }
      let file: StoredFile;
      try {
        const saved = await files.register(actor, ticket, { sizeBytes, mime: detector.type() });
        if (!saved.ok) fail(saved.error);
        file = saved.value;
      } catch (err) {
        await store.remove(ticket.id).catch(() => undefined);
        throw err;
      }
      // Файл уже на месте, но видит его только автор: другим и модели он откроется после проверки (Т17.14).
      options.onUploaded?.();
      sendJson(res, 201, uploadedJson(file));
    } finally {
      const n = (uploading.get(actor.id) ?? 1) - 1;
      if (n <= 0) uploading.delete(actor.id);
      else uploading.set(actor.id, n);
    }
  }

  async function content(req: IncomingMessage, res: ServerResponse, actor: JournalActor, id: string): Promise<void> {
    const { files, store } = seam();
    const got = await files.access(actor, id);
    if (!got.ok) fail(got.error);
    const { file } = got.value;
    const bytes = await plainBytes(store, file, got.value.key);
    if (bytes === null) throw new HttpError(503, { error: 'file-missing' });
    const it = bytes[Symbol.asyncIterator]();
    // Первый кусок — до заголовков: испорченный личный файл отвечает ошибкой, а не пустым «200».
    let next: IteratorResult<Uint8Array>;
    try {
      next = await it.next();
    } catch {
      console.error(`файлы: байты ${file.id} не читаются`);
      throw new HttpError(503, { error: 'file-missing' });
    }
    try {
      // Журнал — до байтов: не записалось — файл не отдаётся.
      await files.recordDownload(actor, file);
      const view = new URL(req.url ?? '/', 'http://localhost').searchParams.get('view') === '1' && VIEWABLE.has(file.mime);
      res.writeHead(200, {
        'Content-Type': file.mime.startsWith('text/') ? `${file.mime}; charset=utf-8` : file.mime,
        'Content-Length': file.sizeBytes,
        'Content-Disposition': disposition(view ? 'inline' : 'attachment', file.name),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      while (!next.done && !res.destroyed) {
        if (!res.write(next.value)) {
          await new Promise<void>((resolve) => {
            const go = (): void => {
              res.off('drain', go);
              res.off('close', go);
              resolve();
            };
            res.once('drain', go);
            res.once('close', go);
          });
        }
        if (!res.destroyed) next = await it.next();
      }
      if (!res.destroyed) res.end();
    } catch (err) {
      if (!res.headersSent) throw err;
      // Кусок в середине не читается или подменён: соединение рвётся, чтобы недокачанное не сошло за целый файл.
      console.error(`файлы: отдача ${file.id} оборвана`);
      res.destroy();
    } finally {
      await it.return?.();
    }
  }

  /** Личное это или рабочее — один ответ на все файлы сообщения (Т16.26, Т16.45). */
  async function answerOrigin(req: IncomingMessage, res: ServerResponse, actor: JournalActor): Promise<void> {
    const { ids, answer } = await readJson(req);
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > FILE_LIMITS.perMessage || !ids.every((x) => typeof x === 'string')) throw new HttpError(400, { error: 'bad-request', field: 'ids' });
    const said = ORIGIN_ANSWERS.find((a) => a === answer);
    if (said === undefined) throw new HttpError(400, { error: 'bad-request', field: 'answer' });
    const r = await seam().files.answerOrigin(actor, ids as string[], said);
    if (!r.ok) fail(r.error);
    if (said === 'work') options.onWork?.();
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
    const up = UPLOAD_RE.exec(path);
    if (up) {
      allow(method, ['POST']);
      return upload(req, res, await signedIn(req), up[1] ?? '');
    }
    if (path === FILES_API) {
      // Прямо в базу (Т16.09, карточка 5.6): право роли на загрузку, а не чат.
      allow(method, ['POST']);
      return upload(req, res, await signedIn(req), null);
    }
    if (path === ORIGIN_API) {
      allow(method, ['POST']);
      return answerOrigin(req, res, await signedIn(req));
    }
    const bytes = CONTENT_RE.exec(path);
    if (bytes) {
      allow(method, ['GET']);
      return content(req, res, await signedIn(req), bytes[1] ?? '');
    }
    const one = FILE_RE.exec(path);
    if (one) {
      allow(method, ['GET', 'DELETE']);
      const actor = await signedIn(req);
      const { files } = seam();
      if (method === 'DELETE') {
        const r = await files.remove(actor, one[1] ?? '');
        if (!r.ok) fail(r.error);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const r = await files.get(actor, one[1] ?? '');
      if (!r.ok) fail(r.error);
      sendJson(res, 200, fileJson(r.value));
      return;
    }
    // Прочие адреса под /api/files — как несуществующий файл (после входа).
    await signedIn(req);
    throw new HttpError(404, NOT_FOUND);
  }

  return async (req, res, path, method) => {
    try {
      await route(req, res, path, method);
    } catch (err) {
      // Человек закрыл вкладку посреди загрузки: отвечать некому, следов на диске уже нет.
      if (req.errored || res.destroyed) return;
      if (UPLOAD_RE.test(path) || path === FILES_API) refuseEarly(req);
      seamThrown(err);
    }
  };
}

// ---- Файл в сообщении и в запросе к модели (Т16.12) ----

/** Содержимое файла для запроса к модели; null — уходит только ссылкой. */
export interface ModelFile {
  readonly part: FilePart;
  readonly text: string | null;
}

/** Что нужно от файлов серверу чата. */
export interface ChatFiles {
  /** Части сообщения для этих файлов, в том же порядке; хоть один не из этого чата, закрыт или пойман — null.
   * Свой файл, который ещё проверяется, приложить можно. */
  attach(actor: JournalActor, chatId: string, ids: readonly string[]): Promise<FilePart[] | null>;
  /**
   * Содержимое малых текстовых файлов чата для запроса к модели. parts — от самых новых: они первыми занимают общий
   * предел. Права проверяются здесь, на каждый запрос: удалённый или закрытый файл содержимым не уходит.
   */
  texts(actor: JournalActor, chatId: string, parts: readonly FilePart[]): Promise<Map<string, string>>;
  /**
   * Картинки и PDF содержимым для этого поставщика (5.4). Порядок, общий предел и права — как у texts; что не вошло или
   * поставщик не берёт, уходит ссылкой.
   */
  attachments(actor: JournalActor, chatId: string, provider: ModelProvider, parts: readonly FilePart[]): Promise<Map<string, AttachmentPart>>;
  /** Инструменты read_file и search_file (5.4). allowed — сколько знаков из файлов ещё можно отдать в этом ответе. */
  run(reader: MemoryReader, call: FileCall, allowed: number): Promise<FileToolResult>;
  /** Состояния файлов ленты для этого человека (5.8); не открыт ему или удалён — id нет. */
  states(actor: JournalActor, ids: readonly string[]): Promise<Map<string, OutwardState>>;
  /** О каких из них этого человека ещё надо спросить «личное или рабочее» (5.15). */
  asks(actor: JournalActor, ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Какие из файлов личные: не автору на их месте видно «здесь личный файл» (Т05.32). */
  personalOf(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Какие из файлов сообщений — личные файлы самого человека: экран ставит на них отметку (5.26, Т16.64). */
  ownPersonal(actor: JournalActor, ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Какие из них пойманы проверкой (5.8): модели они не уходят вовсе, даже названием. */
  caught(parts: readonly FilePart[]): Promise<ReadonlySet<string>>;
  /** Подождать, пока файлы проверятся, но не дольше срока; остановка ответа — раньше. */
  checked(parts: readonly FilePart[], signal: AbortSignal): Promise<void>;
}

async function collect(bytes: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const c of bytes) chunks.push(c);
  return Buffer.concat(chunks);
}

export function createChatFiles(files: Files, store: FileStore, memory: Pick<Memory, 'openFile'>, waitMs: number = UPLOAD_LIMITS.checkWaitMs): ChatFiles {
  return {
    async attach(actor, chatId, ids) {
      const found = await files.ofChat(actor, chatId, ids, true);
      const out: FilePart[] = [];
      for (const id of ids) {
        const f = found.get(id.toLowerCase())?.file;
        if (!f) return null;
        out.push({ type: 'file', fileId: f.id, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes });
      }
      return out;
    },

    async texts(actor, chatId, parts) {
      const out = new Map<string, string>();
      // Знак (единица UTF-16, как у текста сообщения) — не больше 3 байт UTF-8: файл больше этого в предел не войдёт.
      const small = parts.filter((p) => TEXTUAL.has(p.mime) && p.sizeBytes <= UPLOAD_LIMITS.modelFileChars * 3);
      if (small.length === 0) return out;
      const open = await files.ofChat(actor, chatId, small.map((p) => p.fileId));
      let left: number = UPLOAD_LIMITS.modelTotalChars;
      for (const p of small) {
        const access = open.get(p.fileId);
        if (!access || out.has(p.fileId)) continue;
        // Та же граница для остатка общего предела — чтобы не читать файл зря.
        if (left <= 0 || access.file.sizeBytes > left * 3) continue;
        try {
          const bytes = await plainBytes(store, access.file, access.key);
          if (bytes === null) continue;
          const text = new TextDecoder('utf-8', { fatal: true }).decode(await collect(bytes));
          if (text.length > UPLOAD_LIMITS.modelFileChars || text.length > left) continue;
          left -= text.length;
          out.set(p.fileId, text);
        } catch {
          // Байты не читаются: модель получит ссылку с пометкой, что содержимого нет; ответ в чате идёт.
          console.error(`файлы: содержимое ${p.fileId} не прочитано для модели`);
        }
      }
      return out;
    },

    async attachments(actor, chatId, provider, parts) {
      const out = new Map<string, AttachmentPart>();
      const fit = parts.filter((p) => attachable(provider, p.mime) && fitsAlone(p.mime, p.sizeBytes));
      if (fit.length === 0) return out;
      const open = await files.ofChat(actor, chatId, fit.map((p) => p.fileId));
      let left: number = ATTACH_LIMITS.totalMax;
      for (const p of fit) {
        const access = open.get(p.fileId);
        // Тип и размер — из записи о файле: часть сообщения только называет файл.
        const mime = access?.file.mime ?? '';
        if (!access || out.has(p.fileId) || out.size >= ATTACH_LIMITS.filesMax || access.file.sizeBytes > left || !attachable(provider, mime)) continue;
        try {
          const bytes = await plainBytes(store, access.file, access.key);
          if (bytes === null) continue;
          const data = await collect(bytes);
          left -= data.length;
          out.set(p.fileId, { type: 'file', fileId: p.fileId, mime, name: neutralName(mime), data });
        } catch {
          console.error(`файлы: вложение ${p.fileId} не прочитано для модели`);
        }
      }
      return out;
    },

    async run(reader, call, allowed) {
      // Предел исчерпан — до прав и журнала: файл не открывается.
      if (allowed <= 0) return fileToolError(FILE_LIMIT);
      const access = await memory.openFile(reader, call.id);
      if (access === null) return fileToolError(RECORD_NOT_FOUND);
      if (!TEXTUAL.has(access.file.mime)) return fileToolError(NOT_TEXT);
      const bytes = await plainBytes(store, access.file, access.key);
      return bytes === null ? fileToolError(RECORD_NOT_FOUND) : runFileCall(call, bytes, allowed);
    },

    async states(actor, ids) {
      return new Map([...(await files.statesFor(actor, ids))].map(([id, s]) => [id, OUTWARD[s]]));
    },

    asks: (actor, ids) => files.asks(actor, ids),

    personalOf: (ids) => files.personalOf(ids),
    ownPersonal: (actor, ids) => files.ownPersonal(actor, ids),

    async caught(parts) {
      const states = await files.statesOf([...new Set(parts.map((p) => p.fileId))]);
      return new Set([...states].filter(([, s]) => s === 'quarantined').map(([id]) => id));
    },

    async checked(parts, signal) {
      const until = Date.now() + waitMs;
      const ids = parts.map((p) => p.fileId);
      while (!signal.aborted && ids.length > 0) {
        if (![...(await files.statesOf(ids)).values()].includes('checking') || Date.now() >= until) return;
        await pause(250, undefined, { signal }).catch(() => undefined);
      }
    },
  };
}

// ---- Уборка ----

/**
 * Ночная уборка: файлы без записи в базе старше суток (загрузка оборвалась между диском и базой) и недописанные;
 * байты пойманных, которые не успели переехать в карантин (5.8), переезжают. Удалённые человеком файлы запись имеют и не трогаются (этап 10).
 */
export async function cleanupFiles(files: Files, store: FileStore, quarantine?: Quarantine, signal?: AbortSignal): Promise<{ orphans: number; unfinished: number }> {
  if (quarantine) for (const id of await files.quarantinedIds()) await quarantine.take(id);
  // Список диска — раньше списка базы: файл, записанный между ними, в базе уже найдётся.
  const old = (await store.list()).filter((b) => Date.now() - b.changedAt > DAY_MS);
  const known = new Set(old.length > 0 ? await files.allIds() : []);
  let orphans = 0;
  for (const b of old) {
    if (signal?.aborted) break;
    if (known.has(b.id)) continue;
    await store.remove(b.id);
    orphans += 1;
  }
  return { orphans, unfinished: await store.dropUnfinished(DAY_MS) };
}

export function defineFileCleanup(queue: JobQueue, files: Files, store: FileStore, quarantine?: Quarantine, after?: () => Promise<void>): void {
  queue.define({
    name: CLEANUP_JOB,
    retryLimit: 1,
    handler: async (run) => {
      const r = await cleanupFiles(files, store, quarantine, run.signal);
      if (r.orphans + r.unfinished > 0) console.log(`файлы: убрано без записи ${r.orphans}, недописанных ${r.unfinished}`);
      // Дозревшие здесь файлы и те, чьи байты вернулись из копии, разбираются следом (5.6).
      await after?.();
    },
  });
}

export async function scheduleFileCleanup(queue: JobQueue): Promise<void> {
  await queue.schedule(CLEANUP_JOB, { at: CLEANUP_AT_UTC });
}
