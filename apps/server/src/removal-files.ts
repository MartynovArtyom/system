// Третья копия списка стёртого и снятых прав (карточка 7.11, #652): файлы рядом с резервными копиями, по тысяче строк. Сервер погиб
// вместе с обеими базами — список остаётся там же, где копия, из которой их поднимут. Полный файл больше не меняется, дописывается
// только последний. Папка названа по первой строке списка: у другой установки и у списка, начатого заново, она своя, чужое не затирается.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackupTarget, Removal, Removals } from '@system/db';
import { removalFile, storeFor, type BackupStore } from './backup-store.js';

/** Строк в одном файле. */
export const REMOVALS_PER_FILE = 1000;
/** Как часто переносятся новые строки. */
export const REMOVALS_EVERY_MS = 5_000;
/** При выкатке прежняя версия ещё жива и может положить последний файл короче нашего: через минуту он сверяется и пишется ещё раз. */
export const REMOVALS_AGAIN_MS = 60_000;

export interface RemovalFilesDeps {
  readonly removals: Removals;
  readonly target: () => Promise<BackupTarget>;
  /** Папка места server. */
  readonly dir: string;
  readonly storeFor?: (target: BackupTarget, dir: string) => BackupStore;
}

export interface RemovalFiles {
  /** Перенести новые строки в базу журнала и в файлы. Сбой — в лог, следующий заход повторит с того же места. */
  sync(): Promise<void>;
  start(): void;
  stop(): void;
}

export function createRemovalFiles(deps: RemovalFilesDeps): RemovalFiles {
  // Что уже лежит в нынешнем месте: до какого номера. После перезапуска и смены места узнаётся по списку файлов.
  let place = '';
  let written = 0;
  let trouble = '';
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let again: NodeJS.Timeout | undefined;

  async function write(): Promise<void> {
    await deps.removals.carry();
    const last = await deps.removals.last();
    const origin = await deps.removals.origin();
    if (origin === null) return;
    const target = await deps.target();
    const now = JSON.stringify([target, origin]);
    if (now === place && written === last) return;
    const store = (deps.storeFor ?? storeFor)(target, deps.dir);
    if (now !== place) {
      const have = await store.listRemovals(origin);
      // Дальше нас список уйти не мог: база журнала поднята из прошлого, и запись поверх стёрла бы строки, которых в ней нет.
      if (have.some((i) => i > Math.ceil(last / REMOVALS_PER_FILE))) throw new Error('файлов больше, чем строк в базе журнала: не трогаю');
      // То же внутри последнего файла: после подъёма из копии в нём есть строки, которых у нас нет. Их сведёт применение списка (второй PR #652).
      const top = have.at(-1);
      if (top !== undefined) {
        const tail = JSON.parse((await store.readRemovals(origin, top)).trimEnd().split('\n').at(-1) ?? '') as Removal;
        if ((await deps.removals.range(tail.number, tail.number))[0]?.hash !== tail.hash) throw new Error('в файлах есть строки, которых нет в базе журнала: не трогаю');
      }
      // Последний из лежащих мог остаться неполным; пропуск в середине дописывается вместе со всем, что после него.
      let full = 0;
      while (have.includes(full + 1)) full += 1;
      place = now;
      written = Math.max(0, full - 1) * REMOVALS_PER_FILE;
    }
    const work = await mkdtemp(join(tmpdir(), 'system-removals-'));
    try {
      for (let index = Math.floor(written / REMOVALS_PER_FILE) + 1; written < last; index += 1) {
        const rows = await deps.removals.range((index - 1) * REMOVALS_PER_FILE + 1, Math.min(index * REMOVALS_PER_FILE, last));
        const file = join(work, 'part.jsonl');
        await writeFile(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
        await store.put(removalFile(origin, index), file);
        written = rows.at(-1)?.number ?? last;
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  function sync(): Promise<void> {
    running ??= write()
      .then(
        () => {
          if (trouble !== '') console.error('список стёртого: снова записывается');
          trouble = '';
        },
        (err: unknown) => {
          // Одна и та же причина раз в пять секунд лог не засыпает.
          const why = err instanceof Error ? err.message : String(err);
          if (why !== trouble) console.error(`список стёртого: не перенесён: ${why}`);
          trouble = why;
        },
      )
      .finally(() => {
        running = undefined;
      });
    return running;
  }

  return {
    sync,
    start() {
      timer ??= setInterval(() => void sync(), REMOVALS_EVERY_MS);
      timer.unref();
      again ??= setTimeout(() => {
        void sync().then(() => {
          place = '';
          return sync();
        });
      }, REMOVALS_AGAIN_MS);
      again.unref();
      void sync();
    },
    stop() {
      clearInterval(timer);
      clearTimeout(again);
      timer = again = undefined;
    },
  };
}
