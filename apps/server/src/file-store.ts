// Где лежат байты файлов (карточка 5.2; Т16.03; решение #250 7944321067, п. 1). Доступ — только через FileStore: другое
// место (том, S3) — другая реализация, база не меняется. Сейчас это папка files в томе backups: SYSTEM_FILES_DIR.
// Имени файла человека в пути нет: папка — первые два знака id, имя — id. Уборка и ротация копий эту папку не трогают:
// список копий (backup-store.ts) берёт только имена копий в самой папке копий.
import { createReadStream } from 'node:fs';
import { access, mkdir, open, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openBytes, sealedSize } from './file-cipher.js';

export const DEFAULT_FILES_DIR = '/var/lib/system/backups/files';

const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TMP = '.tmp';

export interface StoredBlob {
  readonly id: string;
  readonly changedAt: number;
}

export interface FileStore {
  /** Записать целиком: под своим id файл появляется только полным и сброшенным на диск. Сбой — следов нет. */
  put(id: string, source: AsyncIterable<Uint8Array>): Promise<void>;
  /** Поток байтов. */
  read(id: string): AsyncIterable<Uint8Array>;
  /** Размер на диске; null — файла нет. */
  size(id: string): Promise<number | null>;
  /** Что лежит в хранилище. */
  list(): Promise<StoredBlob[]>;
  remove(id: string): Promise<void>;
  /** Убрать недописанные файлы старше срока; возвращает число. */
  dropUnfinished(olderThanMs: number): Promise<number>;
  /** Свободное место, байты. */
  freeBytes(): Promise<number>;
  /** Путь файла — чтобы дослать его в место копий потоком. */
  pathOf(id: string): string;
}

const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** Место файла внутри папки файлов: <первые два знака>/<id>. */
export function blobPath(dir: string, id: string): string {
  if (!FILE_ID.test(id)) throw new Error('файл: id не UUID');
  return join(dir, id.slice(0, 2), id);
}

/** id всех файлов папки. */
export async function listBlobs(dir: string): Promise<StoredBlob[]> {
  const out: StoredBlob[] = [];
  let groups: string[];
  try {
    groups = await readdir(dir);
  } catch (err) {
    if (missing(err)) return out;
    throw err;
  }
  for (const group of groups.filter((g) => /^[0-9a-f]{2}$/.test(g))) {
    for (const id of (await readdir(join(dir, group))).filter((n) => FILE_ID.test(n) && n.startsWith(group))) {
      try {
        out.push({ id, changedAt: (await stat(join(dir, group, id))).mtimeMs });
      } catch (err) {
        if (!missing(err)) throw err;
      }
    }
  }
  return out;
}

async function syncDir(path: string): Promise<void> {
  const h = await open(path, 'r');
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

/** Записать поток в файл path через временное имя в папке dir: сбросить на диск и переименовать. */
export async function writeBlob(dir: string, id: string, source: AsyncIterable<Uint8Array>): Promise<void> {
  const target = blobPath(dir, id);
  const tmp = join(dir, TMP, `${id}.${randomBytes(4).toString('hex')}`);
  // Папки создаются при записи, а не при старте: сервер без тома (проверка новой версии при выкатке) стартует как раньше.
  await mkdir(join(dir, TMP), { recursive: true, mode: 0o700 });
  await mkdir(join(dir, id.slice(0, 2)), { recursive: true, mode: 0o700 });
  try {
    const h = await open(tmp, 'wx', 0o600);
    try {
      for await (const chunk of source) {
        let at = 0;
        while (at < chunk.length) at += (await h.write(chunk, at)).bytesWritten;
      }
      await h.sync();
    } finally {
      await h.close();
    }
    await rename(tmp, target);
    await syncDir(join(dir, id.slice(0, 2)));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function folderFileStore(dir: string): FileStore {
  return {
    put: (id, source) => writeBlob(dir, id, source),
    read: (id) => createReadStream(blobPath(dir, id), { highWaterMark: 256 * 1024 }),
    async size(id) {
      try {
        return (await stat(blobPath(dir, id))).size;
      } catch (err) {
        if (missing(err)) return null;
        throw err;
      }
    },
    list: () => listBlobs(dir),
    remove: (id) => rm(blobPath(dir, id), { force: true }),
    async dropUnfinished(olderThanMs) {
      let n = 0;
      let names: string[];
      try {
        names = await readdir(join(dir, TMP));
      } catch (err) {
        if (missing(err)) return 0;
        throw err;
      }
      for (const name of names) {
        const path = join(dir, TMP, name);
        const s = await stat(path).catch(() => null);
        if (s === null || Date.now() - s.mtimeMs < olderThanMs) continue;
        await rm(path, { force: true });
        n += 1;
      }
      return n;
    },
    async freeBytes() {
      // Папки может ещё не быть: место считается по ближайшей существующей папке над ней.
      for (let at = dir; ; at = join(at, '..')) {
        try {
          await access(at);
        } catch (err) {
          if (missing(err) && at !== join(at, '..')) continue;
          throw err;
        }
        const s = await statfs(at);
        return s.bavail * s.bsize;
      }
    },
    pathOf: (id) => blobPath(dir, id),
  };
}

/** Байты файла открытым текстом; файла нет или размер не тот — null. */
export async function plainBytes(store: FileStore, file: { readonly id: string; readonly sizeBytes: number }, key: Buffer | null): Promise<AsyncIterable<Uint8Array> | null> {
  if ((await store.size(file.id)) !== (key === null ? file.sizeBytes : sealedSize(file.sizeBytes))) return null;
  return key === null ? store.read(file.id) : openBytes(store.read(file.id), key, file.id);
}
