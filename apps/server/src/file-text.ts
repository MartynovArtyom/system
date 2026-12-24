// Текст файлов для поиска (карточка 5.6, договор #268 7947819782, п. 4): одно задание очереди разбирает всё, что ещё не
// разобрано, по одному файлу. Файл попадает сюда после проверки (state = ready), поэтому 5.8 встаёт раньше сама собой.
import { BASE_LIMITS, type Base, type JobQueue, type TextSource } from '@system/db';
import { openBytes, sealedSize } from './file-cipher.js';
import type { FileStore } from './file-store.js';
import { UNKNOWN_TYPE } from './file-type.js';
import { EXTRACTABLE, OLE_START, type Extractor } from './text-extractor.js';

export const TEXT_JOB = 'files.text';

export interface TextWork {
  /** Появился новый файл: поставить задание, если оно ещё не стоит. */
  kick(): void;
  /** Поставить задание, только если есть что разбирать: после старта, отпирания личного, ночной уборки. */
  catchUp(): Promise<void>;
  /**
   * Этих файлов ждёт ответ агента (5.20, для 5.21): разобрать вне очереди. Ничего не ждёт и не падает; что вышло — видно по
   * Files.textInfo. Файл ещё на проверке или личное заперто — просьба остаётся до следующего kick или catchUp.
   */
  want(ids: readonly string[]): void;
}

/** Просьб в памяти; дальше старые уступают новым — эти файлы возьмёт обычный проход. */
const WANTED_MAX = 1000;

/** Разобрать один файл. false — байтов нет или они не те: остаётся неразобранным, вернутся из копии — разберётся. */
async function extractFile(base: Base, store: FileStore, extract: Extractor, source: TextSource, signal?: AbortSignal): Promise<boolean> {
  const { id, mime, sizeBytes, key, sealed } = source;
  // Файл, названный рабочим (5.15), лежит шифротекстом, а его текст — открыто.
  const textKey = sealed ? key : null;
  let found: Awaited<ReturnType<Extractor>> = 'not-document';
  if (EXTRACTABLE.has(mime) || mime === UNKNOWN_TYPE) {
    if ((await store.size(id)) !== (key === null ? sizeBytes : sealedSize(sizeBytes))) {
      console.error(`текст файла: байты ${id} не читаются`);
      return false;
    }
    let broken = false;
    const bytes = async function* (): AsyncGenerator<Uint8Array> {
      try {
        yield* key === null ? store.read(id) : openBytes(store.read(id), key, id);
      } catch {
        broken = true;
      }
    };
    if (mime !== UNKNOWN_TYPE || (await startsAs(bytes(), OLE_START))) found = await extract(mime, bytes(), BASE_LIMITS.fileChars, signal);
    if (broken) {
      console.error(`текст файла: байты ${id} не читаются`);
      return false;
    }
  }
  if (typeof found === 'string') await base.saveText(id, null, false, textKey, { why: found });
  else await base.saveText(id, found.text, found.truncated, textKey, { table: found.table });
  return true;
}

async function startsAs(bytes: AsyncIterable<Uint8Array>, start: Buffer): Promise<boolean> {
  let head = Buffer.alloc(0);
  for await (const chunk of bytes) {
    head = Buffer.concat([head, chunk.subarray(0, start.length)]);
    if (head.length >= start.length) break;
  }
  return head.subarray(0, start.length).equals(start);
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
      if (await extractFile(base, store, extract, next.source, signal)) done += 1;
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
  // Срочные идут своим рядом, по одному: вместе с обычным проходом это не больше двух процессов разбора.
  const wanted = new Set<string>();
  let running = false;
  let again = false;
  const hurry = async (): Promise<void> => {
    again = true;
    if (running) return;
    running = true;
    try {
      while (again) {
        again = false;
        for (const id of wanted) {
          try {
            const source = await base.pendingText(id);
            if (source === 'waiting') continue;
            if (source !== 'done') await extractFile(base, store, extract, source);
          } catch {
            // База или запуск процесса подвели: файл остаётся обычному проходу.
            console.error(`текст файла: срочный разбор ${id} не вышел`);
          }
          wanted.delete(id);
        }
      }
    } finally {
      running = false;
    }
  };
  const kick = (): void => {
    if (wanted.size > 0) void hurry();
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
    want(ids) {
      for (const id of ids) {
        wanted.delete(id);
        wanted.add(id);
      }
      for (const id of wanted) {
        if (wanted.size <= WANTED_MAX) break;
        wanted.delete(id);
      }
      if (wanted.size > 0) void hurry();
    },
    async catchUp() {
      if (wanted.size > 0) void hurry();
      try {
        if (await base.hasPendingText()) kick();
      } catch {
        console.error('текст файлов: не удалось узнать, что не разобрано');
      }
    },
  };
}
