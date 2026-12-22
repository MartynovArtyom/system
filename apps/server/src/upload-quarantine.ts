// Карантин (карточка 5.8; решение #265 7947538156, п. 2): байты пойманного файла не удаляются, а переезжают в отдельную
// папку. Её не отдаёт ни один адрес, она не входит в копии, и уборка её не трогает; личный файл лежит в ней
// зашифрованным, как лежал. Что с файлом делать, решает Мастер (Т17.20, этап 12).
import { mkdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { blobPath, listBlobs, writeBlob, type FileStore } from './file-store.js';

export const DEFAULT_QUARANTINE_DIR = '/var/lib/system/backups/quarantine';
/** Больше этого в карантине не держим: дальше от пойманного остаётся запись, байты стираются. */
export const QUARANTINE_MAX = 500 * 1024 * 1024;

export interface Quarantine {
  /** Забрать байты из хранилища файлов. kept — переехали; dropped — места нет, стёрты; absent — их там уже нет. */
  take(id: string): Promise<'kept' | 'dropped' | 'absent'>;
}

export function folderQuarantine(dir: string, store: FileStore, options: { readonly max?: number; readonly log?: (m: string) => void } = {}): Quarantine {
  const max = options.max ?? QUARANTINE_MAX;
  const log = options.log ?? ((m: string) => console.log(m));

  async function used(): Promise<number> {
    let n = 0;
    for (const b of await listBlobs(dir)) n += (await stat(blobPath(dir, b.id))).size;
    return n;
  }

  return {
    async take(id) {
      const size = await store.size(id);
      if (size === null) return 'absent';
      if ((await used()) + size > max) {
        await store.remove(id);
        log(`проверка загрузок: карантин полон (${Math.round(max / 1024 / 1024)} МБ), от файла ${id} осталась только запись`);
        return 'dropped';
      }
      const target = blobPath(dir, id);
      await mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
      try {
        await rename(store.pathOf(id), target);
      } catch (err) {
        // Папки на разных дисках: переписать целиком и только потом стереть.
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        await writeBlob(dir, id, store.read(id));
        await store.remove(id);
      }
      return 'kept';
    },
  };
}
