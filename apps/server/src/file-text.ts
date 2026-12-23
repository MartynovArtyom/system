// Текст файлов для поиска (карточка 5.6, договор #268 7947819782, п. 4): одно задание очереди разбирает всё, что ещё не
// разобрано, по одному файлу. Файл попадает сюда после проверки (state = ready), поэтому 5.8 встаёт раньше сама собой.
import { BASE_LIMITS, type Base, type JobQueue } from '@system/db';
import { openBytes, sealedSize } from './file-cipher.js';
import type { FileStore } from './file-store.js';
import { EXTRACTABLE, type Extractor } from './text-extractor.js';

export const TEXT_JOB = 'files.text';

export interface TextWork {
  /** Появился новый файл: поставить задание, если оно ещё не стоит. */
  kick(): void;
  /** Поставить задание, только если есть что разбирать: после старта, отпирания личного, ночной уборки. */
  catchUp(): Promise<void>;
}

/** Разобрать всё неразобранное; возвращает число разобранных файлов. */
export async function extractPending(base: Base, store: FileStore, extract: Extractor, signal: AbortSignal): Promise<number> {
  let total = 0;
  // Заперто для одного личного файла — заперто для всех: дальше берём только неличные.
  let sealed = true;
  for (;;) {
    let done = 0;
    let after: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const next = await base.nextPendingText(after, sealed);
      if (next === null) break;
      after = next.id;
      if (next.source === 'locked') {
        sealed = false;
        // Неличные с меньшим id уже пройдены, с большим — дальше.
        continue;
      }
      const { id, mime, sizeBytes, key } = next.source;
      let found: Awaited<ReturnType<Extractor>> = null;
      if (EXTRACTABLE.has(mime)) {
        if ((await store.size(id)) !== (key === null ? sizeBytes : sealedSize(sizeBytes))) {
          // Байтов нет или они не те: файл остаётся неразобранным, вернутся из копии — разберётся.
          console.error(`текст файла: байты ${id} не читаются`);
          continue;
        }
        let broken = false;
        const bytes = async function* (): AsyncGenerator<Uint8Array> {
          try {
            yield* key === null ? store.read(id) : openBytes(store.read(id), key, id);
          } catch {
            broken = true;
          }
        };
        found = await extract(mime, bytes(), BASE_LIMITS.fileChars, signal);
        if (broken) {
          console.error(`текст файла: байты ${id} не читаются`);
          continue;
        }
      }
      await base.saveText(id, found?.text ?? null, found?.truncated ?? false, key);
      done += 1;
    }
    total += done;
    // Пока шёл проход, могли загрузить ещё; ничего не разобрано — остальное ждёт ключа или байтов.
    if (done === 0) return total;
  }
}

export function createTextWork(queue: JobQueue, base: Base, store: FileStore, extract: Extractor): TextWork {
  let queued = false;
  queue.define({
    name: TEXT_JOB,
    retryLimit: 3,
    retryDelaySeconds: 60,
    handler: async (run) => {
      queued = false;
      await extractPending(base, store, extract, run.signal);
    },
  });
  const kick = (): void => {
    if (queued) return;
    queued = true;
    queue.enqueue(TEXT_JOB, null, { kind: 'system' }).catch(() => {
      // Не поставилось — файл всё равно найдёт следующее задание или следующий старт.
      queued = false;
      console.error('текст файлов: задание не поставлено');
    });
  };
  return {
    kick,
    async catchUp() {
      try {
        if (await base.hasPendingText()) kick();
      } catch {
        console.error('текст файлов: не удалось узнать, что не разобрано');
      }
    },
  };
}
