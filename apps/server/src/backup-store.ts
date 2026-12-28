// Куда кладутся копии (карточка 2.5, Т01.11): папка на сервере установки или хранилище с интерфейсом S3.
// Подпись запросов S3 — aws4fetch (решение тимлида #130 7701152559), адресация всегда по пути: <адрес>/<корзина>/<ключ>.
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { AwsClient } from 'aws4fetch';
import type { BackupTarget } from '@system/db';
import { blobPath, listBlobs, writeBlob } from './file-store.js';

/** Папка копий на сервере (том backups в docker-compose.yml). */
export const DEFAULT_BACKUP_DIR = '/var/lib/system/backups';

/** Имя копии: YYYYMMDDTHHMMSSZ-<полный хеш версии: 40 или 64 знака, как FULL_SHA сервера>.dump (решение #130 7701152559, п. 8). */
export const BACKUP_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{40}(?:[0-9a-f]{24})?\.dump$/;

/** Снимок хранилища ключей к копии (карточка 2.13): то же имя с окончанием .keys.snap вместо .dump. Пара — одна копия. */
export const KEYS_SNAP_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{40}(?:[0-9a-f]{24})?\.keys\.snap$/;

/** Папка (префикс) файлов людей рядом с копиями базы (карточка 5.2). */
export const FILES_FOLDER = 'files';

/** Папка списка стёртого и снятых прав рядом с копиями (карточка 7.11): removals/<начало списка>/<номер файла>.jsonl. */
export const REMOVALS_FOLDER = 'removals';
export const removalFile = (origin: string, index: number): string => `${REMOVALS_FOLDER}/${origin}/${String(index).padStart(8, '0')}.jsonl`;
const removalFiles = (names: readonly string[]): number[] => names.flatMap((n) => (/^\d{8}\.jsonl$/.test(n) ? [Number(n.slice(0, 8))] : [])).sort((a, b) => a - b);

const FILE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function keysSnapName(backup: string): string {
  return backup.replace(/\.dump$/, '.keys.snap');
}

/** Файл Системы в месте копий: копия базы или снимок ключей к ней. */
export function isBackupFile(name: string): boolean {
  return BACKUP_NAME.test(name) || KEYS_SNAP_NAME.test(name);
}

export function backupName(at: Date, version: string): string {
  const iso = at.toISOString(); // 2026-12-14T03:00:00.123Z
  const stamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return `${stamp}-${version}.dump`;
}

export interface StoredBackup {
  readonly name: string;
  readonly sizeBytes: number;
}

export interface BackupStore {
  /** Положить файл целиком: копия появляется под своим именем только полной. */
  put(name: string, file: string, signal?: AbortSignal): Promise<void>;
  /** Файлы копий Системы в месте: копии базы (BACKUP_NAME) и снимки ключей к ним (KEYS_SNAP_NAME). */
  list(signal?: AbortSignal): Promise<StoredBackup[]>;
  remove(name: string, signal?: AbortSignal): Promise<void>;
  /** Пробная запись и чтение (Т01.11): бросает ошибку с понятной причиной. */
  probe(signal?: AbortSignal): Promise<void>;
  /** id файлов людей, которые уже лежат в месте копий: один набор на все копии (карточка 5.2). */
  listFiles(signal?: AbortSignal): Promise<Set<string>>;
  /** Дослать файл человека в набор. Файл после записи не меняется, поэтому второй раз не посылается. */
  putFile(id: string, path: string, signal?: AbortSignal): Promise<void>;
  /** Номера файлов списка стёртого, которые уже лежат в месте копий; кладёт их put. */
  listRemovals(origin: string, signal?: AbortSignal): Promise<number[]>;
  /** Содержимое одного файла списка стёртого. */
  readRemovals(origin: string, index: number, signal?: AbortSignal): Promise<string>;
}

/**
 * Коды причин, по которым место копий недоступно или копия не легла (карточка 2.12): экран показывает текст
 * на языке человека по коду, техническая подробность (код ошибки системы, ответ хранилища) — отдельным полем.
 */
export const TARGET_REASON_CODES = [
  'folder-not-writable',
  'folder-mismatch',
  'storage-no-answer',
  'storage-access-denied',
  'storage-no-bucket',
  'storage-refused',
  'storage-mismatch',
] as const;
export type TargetReasonCode = (typeof TARGET_REASON_CODES)[number];

/** Ошибка места копий: код причины, фраза для журнала (без секретов) и техническая подробность. */
export class TargetError extends Error {
  constructor(
    readonly reasonCode: TargetReasonCode,
    message: string,
    readonly detail?: string,
  ) {
    super(detail ? `${message} (${detail})` : message);
  }
}

const errnoOf = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? 'error';

/** Сбой файловой операции папки копий → TargetError folder-not-writable с кодом ошибки системы. */
function folderError(err: unknown, what: string): TargetError {
  return err instanceof TargetError ? err : new TargetError('folder-not-writable', what, errnoOf(err));
}

/** Отказ хранилища S3 по коду HTTP и коду S3 → код причины. */
export function storageRefusal(what: string, status: number, s3Code: string | undefined): TargetError {
  const detail = `${status}${s3Code ? ` ${s3Code}` : ''}`;
  if (s3Code === 'NoSuchBucket') return new TargetError('storage-no-bucket', what, detail);
  if (status === 401 || status === 403 || s3Code === 'AccessDenied' || s3Code === 'InvalidAccessKeyId' || s3Code === 'SignatureDoesNotMatch') {
    return new TargetError('storage-access-denied', what, detail);
  }
  return new TargetError('storage-refused', what, detail);
}

export function folderStore(dir: string): BackupStore {
  const files = join(dir, FILES_FOLDER);
  return {
    async put(name, file) {
      const part = join(dir, dirname(name), `.${basename(name)}.part`);
      try {
        await mkdir(dirname(part), { recursive: true });
        await pipeline(createReadStream(file), createWriteStream(part, { mode: 0o600 }));
        await rename(part, join(dir, name));
      } catch (err) {
        await rm(part, { force: true }).catch(() => undefined);
        throw folderError(err, 'копия не записана в папку');
      }
    },
    async list() {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw folderError(err, 'список копий в папке не прочитан');
      }
      const out: StoredBackup[] = [];
      try {
        for (const name of names.filter(isBackupFile)) {
          out.push({ name, sizeBytes: (await stat(join(dir, name))).size });
        }
      } catch (err) {
        throw folderError(err, 'список копий в папке не прочитан');
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    async remove(name) {
      await rm(join(dir, name), { force: true }).catch((err: unknown) => {
        throw folderError(err, 'старая копия не удалена из папки');
      });
    },
    async probe() {
      const probe = join(dir, `.probe-${randomBytes(6).toString('hex')}`);
      try {
        await mkdir(dir, { recursive: true });
        const body = randomBytes(16).toString('hex');
        await writeFile(probe, body, { mode: 0o600 });
        if ((await readFile(probe, 'utf8')) !== body) throw new TargetError('folder-mismatch', 'папка: прочитано не то, что записано');
      } catch (err) {
        throw folderError(err, 'папка недоступна для записи');
      } finally {
        await rm(probe, { force: true }).catch(() => undefined);
      }
    },
    // Обычно это сама папка оригиналов (она в том же томе): тогда всё уже на месте и второго набора нет.
    async listFiles() {
      try {
        return new Set((await listBlobs(files)).map((b) => b.id));
      } catch (err) {
        throw folderError(err, 'список файлов в папке копий не прочитан');
      }
    },
    async putFile(id, path) {
      if (blobPath(files, id) === path) return;
      try {
        await writeBlob(files, id, createReadStream(path));
      } catch (err) {
        throw folderError(err, 'файл не записан в папку копий');
      }
    },
    async listRemovals(origin) {
      try {
        return removalFiles(await readdir(join(dir, REMOVALS_FOLDER, origin)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw folderError(err, 'список стёртого в папке не прочитан');
      }
    },
    readRemovals: (origin, index) =>
      readFile(join(dir, removalFile(origin, index)), 'utf8').catch((err: unknown) => {
        throw folderError(err, 'список стёртого в папке не прочитан');
      }),
  };
}

/** Частный адрес числом: петля, частные сети IPv4 (10/8, 172.16/12, 192.168/16), IPv6 ::1 и fc00::/7. */
export function isPrivateLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  if (h === 'localhost') return true;
  if (isIP(h) === 4) {
    const [a = 0, b = 0] = h.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(h) === 6) return h === '::1' || /^f[cd][0-9a-f]{2}:/i.test(h);
  return false;
}

/**
 * Проверка адреса хранилища (решение #130 7701152559, п. 7): https — любой; http — только localhost и частные сети
 * числом. Без пользователя и пароля в адресе, без запроса и якоря. Ошибка — причина для 400.
 */
export type EndpointProblem = { readonly code: 'endpoint-unreadable' | 'endpoint-credentials' | 'endpoint-query' | 'endpoint-http-public' | 'endpoint-scheme'; readonly reason: string };

export function checkEndpoint(raw: string): EndpointProblem | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { code: 'endpoint-unreadable', reason: 'адрес хранилища не читается' };
  }
  if (url.username || url.password) return { code: 'endpoint-credentials', reason: 'в адресе хранилища не должно быть имени и пароля' };
  if (url.search || url.hash) return { code: 'endpoint-query', reason: 'в адресе хранилища не должно быть запроса и якоря' };
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:') {
    return isPrivateLiteral(url.hostname) ? null : { code: 'endpoint-http-public', reason: 'http допускается только для localhost и частной сети числом; нужен https' };
  }
  return { code: 'endpoint-scheme', reason: 'адрес хранилища должен начинаться с https://' };
}

/** Регион для подписи: из имени узла вида s3.<регион>.… или s3-<регион>.…, иначе us-east-1. */
export function regionOf(endpoint: string): string {
  const host = new URL(endpoint).hostname;
  const m = /(?:^|\.)s3[.-]([a-z]{2}(?:-[a-z]+)+-\d+)\./.exec(host);
  return m?.[1] ?? 'us-east-1';
}

const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '');

/** Ключ объекта: префикс без крайних слешей + / + имя (п. 8 решения). */
export function objectKey(prefix: string, name: string): string {
  const p = trimSlashes(prefix);
  return p === '' ? name : `${p}/${name}`;
}

const encodeKey = (key: string): string => key.split('/').map(encodeURIComponent).join('/');

const decodeXml = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Разбор ответа ListObjectsV2: ключи с размером и признак продолжения. */
export function parseListV2(xml: string): { items: { key: string; size: number }[]; next: string | null } {
  const items: { key: string; size: number }[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const body = m[1] ?? '';
    const key = /<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1];
    const size = /<Size>(\d+)<\/Size>/.exec(body)?.[1];
    if (key !== undefined) items.push({ key: decodeXml(key), size: Number(size ?? 0) });
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  const token = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
  return { items, next: truncated && token ? decodeXml(token) : null };
}

const TIMEOUT_MS = 15_000;

/** PUT файла потоком с точной длиной (node:http/https). Ответ — код и начало тела (для кода ошибки S3). */
function sendFile(url: string, headers: Record<string, string>, file: string, signal?: AbortSignal): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const send = u.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(u, { method: 'PUT', headers, timeout: 60_000, ...(signal ? { signal } : {}) }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (body.length < 2000) body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new TargetError('storage-no-answer', 'хранилище не отвечает', 'timeout')));
    req.on('error', (err) => reject(err instanceof TargetError ? err : new TargetError('storage-no-answer', 'хранилище не отвечает', errnoOf(err))));
    createReadStream(file).on('error', (err) => req.destroy(err)).pipe(req);
  });
}

export function s3Store(target: Extract<BackupTarget, { kind: 's3' }>, fetchImpl: typeof fetch = fetch): BackupStore {
  const base = `${target.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(target.bucket)}`;
  const client = new AwsClient({
    accessKeyId: target.accessKeyId,
    secretAccessKey: target.secretAccessKey,
    service: 's3',
    region: regionOf(target.endpoint),
    retries: 2,
  });

  async function call(method: string, url: string, init: { body?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const req = await client.sign(url, { method, ...(init.body !== undefined ? { body: init.body } : {}), headers: init.headers ?? {} });
    let res: Response;
    try {
      res = await fetchImpl(req, { signal });
    } catch (err) {
      const cause = (err as { cause?: { code?: string } }).cause?.code ?? (timeout.aborted ? 'timeout' : undefined);
      throw new TargetError('storage-no-answer', 'хранилище не отвечает', cause);
    }
    return res;
  }

  async function fail(res: Response, what: string): Promise<never> {
    const text = (await res.text().catch(() => '')).slice(0, 2000);
    const code = /<Code>([^<]{1,64})<\/Code>/.exec(text)?.[1];
    throw storageRefusal(`${what}: хранилище ответило`, res.status, code);
  }

  const urlOf = (name: string): string => `${base}/${encodeKey(objectKey(target.prefix, name))}`;

  async function put(name: string, file: string, signal?: AbortSignal): Promise<void> {
    // Объект S3 появляется под ключом только целиком (запись атомарна), временное имя не нужно.
    // Тело — поток файла с точной длиной: fetch шлёт поток кусками без длины, а S3 такой PUT не принимает.
    const size = (await stat(file)).size;
    const url = urlOf(name);
    const signed = await client.sign(url, {
      method: 'PUT',
      headers: { 'content-length': String(size), 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'content-type': 'application/octet-stream' },
    });
    const headers: Record<string, string> = { 'content-length': String(size) };
    signed.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const res = await sendFile(url, headers, file, signal);
    if (res.status < 200 || res.status >= 300) {
      const code = /<Code>([^<]{1,64})<\/Code>/.exec(res.body)?.[1];
      throw storageRefusal('копия не записана: хранилище ответило', res.status, code);
    }
  }

  /** Ключи под префиксом (со слешем на конце), не заходя глубже: копии и файлы людей лежат в разных «папках». */
  async function keysUnder(folder: string, what: string, signal?: AbortSignal): Promise<{ name: string; size: number }[]> {
    const out: { name: string; size: number }[] = [];
    let token: string | null = null;
    // Предел страниц — от сервера, который отдаёт продолжение без конца: миллион ключей больше любого набора файлов.
    for (let page = 0; page < 1000; page += 1) {
      const q = new URLSearchParams({ 'list-type': '2', delimiter: '/' });
      if (folder !== '') q.set('prefix', folder);
      if (token) q.set('continuation-token', token);
      const res = await call('GET', `${base}?${q.toString()}`, signal ? { signal } : {});
      if (!res.ok) await fail(res, what);
      const parsed = parseListV2(await res.text());
      for (const item of parsed.items) out.push({ name: item.key.slice(folder.length), size: item.size });
      token = parsed.next;
      if (!token) break;
    }
    return out;
  }

  const prefix = trimSlashes(target.prefix);
  const root = prefix === '' ? '' : `${prefix}/`;

  return {
    put,

    async list(signal) {
      return (await keysUnder(root, 'список копий не прочитан', signal))
        .filter((k) => isBackupFile(k.name))
        .map((k) => ({ name: k.name, sizeBytes: k.size }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    async listFiles(signal) {
      const keys = await keysUnder(`${root}${FILES_FOLDER}/`, 'список файлов в хранилище не прочитан', signal);
      return new Set(keys.map((k) => k.name).filter((n) => FILE_KEY.test(n)));
    },

    putFile: (id, path, signal) => put(`${FILES_FOLDER}/${id}`, path, signal),

    async listRemovals(origin, signal) {
      return removalFiles((await keysUnder(`${root}${REMOVALS_FOLDER}/${origin}/`, 'список стёртого в хранилище не прочитан', signal)).map((k) => k.name));
    },

    async readRemovals(origin, index, signal) {
      const res = await call('GET', urlOf(removalFile(origin, index)), signal ? { signal } : {});
      if (!res.ok) await fail(res, 'список стёртого в хранилище не прочитан');
      return res.text();
    },

    async remove(name, signal) {
      const res = await call('DELETE', urlOf(name), signal ? { signal } : {});
      if (!res.ok && res.status !== 404) await fail(res, 'старая копия не удалена');
      await res.body?.cancel();
    },

    async probe(signal) {
      const name = `.system-probe-${randomBytes(6).toString('hex')}`;
      const body = randomBytes(16).toString('hex');
      const put = await call('PUT', urlOf(name), { body, headers: { 'content-type': 'text/plain' }, ...(signal ? { signal } : {}) });
      if (!put.ok) await fail(put, 'пробная запись не прошла');
      await put.body?.cancel();
      try {
        const get = await call('GET', urlOf(name), signal ? { signal } : {});
        if (!get.ok) await fail(get, 'пробное чтение не прошло');
        if ((await get.text()) !== body) throw new TargetError('storage-mismatch', 'пробное чтение: прочитано не то, что записано');
      } finally {
        await call('DELETE', urlOf(name), signal ? { signal } : {})
          .then((r) => r.body?.cancel())
          .catch(() => undefined);
      }
    },
  };
}

export function storeFor(target: BackupTarget, dir: string): BackupStore {
  return target.kind === 's3' ? s3Store(target) : folderStore(dir);
}
