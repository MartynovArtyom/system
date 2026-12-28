// Проверка загруженного (карточка 5.8; Т17.14, Т17.22, Т17.24, Т16.19; договор #265 7947521175, решение 7947538156).
// Загрузка отвечает сразу, файл до проверки видит только автор. Проверка — задание очереди: сначала вид файла
// (upload-threat.ts), затем ClamAV (upload-scanner.ts). Пойман — запись, уведомления и закрытие одной транзакцией в шве,
// потом байты уходят в карантин. Не проверился — остаётся «на проверке» и пробуется снова; «чистым» от сбоя не становится.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnswerPlace, Files, FileToCheck, JobQueue, Notifications, PersonalKeys } from '@system/db';
import { plainBytes, type FileStore } from './file-store.js';
import { SCAN_THRESHOLDS, type Signatures } from './upload-signatures.js';
import type { Quarantine } from './upload-quarantine.js';
import type { Scanner } from './upload-scanner.js';
import { checkContent, type ContentThreat } from './upload-threat.js';

export const CHECK_JOB = 'files.check';
export const SIGNATURES_JOB = 'files.signatures';
export const SIGNATURES_AT_UTC = '03:40';

const MINUTE = 60_000;
export const CHECK_LIMITS = {
  /** Один запуск ClamAV берёт столько файлов и байтов; загруженное до этой карточки — малыми порциями, чтобы новый файл не ждал. */
  batchFiles: 50,
  batchBytes: 60 * 1024 * 1024,
  oldBatchBytes: 10 * 1024 * 1024,
  /** Личное расшифровывается только в память (/dev/shm, 64 МБ у контейнера): столько за раз, больший файл — один. */
  personalBytes: 16 * 1024 * 1024,
  /** Одно задание работает не дольше: очередь считает зависшим то, что идёт больше 15 минут. */
  passMs: 8 * MINUTE,
  /** Повтор для непроверившегося: через минуту, дальше вдвое реже, но не реже раза в час. */
  retryFirstMs: MINUTE,
  retryMaxMs: 60 * MINUTE,
  /** Новый файл ждёт дольше — Мастеру и ролям с опцией уходит «проверка не работает». */
  overdueMs: 60 * MINUTE,
  /** Сигнатуры старше — то же. */
  signaturesAgeMs: 7 * 24 * 60 * MINUTE,
  /** Обновлять сигнатуры, только если на диске есть столько. */
  freeMin: 2 * 1024 * 1024 * 1024,
} as const;

export interface UploadCheckOptions {
  readonly files: Files;
  readonly store: FileStore;
  readonly quarantine: Quarantine;
  readonly signatures: Signatures;
  readonly queue: Pick<JobQueue, 'define' | 'enqueue' | 'schedule'>;
  readonly notifications: Pick<Notifications, 'checkUnavailable'>;
  /** Хранилище ключей: пока личное заперто, личные файлы ждут, и это не сбой проверки. */
  readonly keys?: Pick<PersonalKeys, 'state'> | undefined;
  /** Куда расшифровывать личное; по умолчанию /dev/shm — память, не диск. */
  readonly memoryDir?: string;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** Файл чист: пора достать из него текст (5.6). answer — ответ, под которым стоит готовый файл агента (6.67). */
  readonly onReady?: (answer: AnswerPlace | null) => void;
}

export interface UploadCheck {
  /** Есть что проверить: поставить задание, если оно ещё не стоит. */
  kick(): void;
  /** Виды заданий; до start() очереди. */
  define(): void;
  /** После start() очереди: расписание сигнатур, недопроверенное с прошлого раза и повторы. */
  start(): Promise<void>;
  stop(): void;
  /** Один проход; его зовёт задание. */
  run(signal: AbortSignal): Promise<void>;
  /** Обновить сигнатуры; зовёт задание. */
  refresh(signal: AbortSignal): Promise<void>;
  /** Раз в полминуты: пора ли повторить. */
  tick(): Promise<void>;
}

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createUploadCheck(options: UploadCheckOptions): UploadCheck {
  const { files, store, quarantine, signatures, queue } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((m: string) => console.log(m));
  const memoryDir = options.memoryDir ?? '/dev/shm';

  /** Не проверившиеся: когда пробовать снова. */
  const retry = new Map<string, { at: number; delay: number }>();
  /** Байтов нет на диске: до перезапуска не спрашиваем. */
  const gone = new Set<string>();
  let queued = false;
  /** Задание не поставилось (очередь или журнал недоступны) или проход прервался раньше конца. */
  let unfinished = false;
  let waitingForKeys = false;
  let timer: NodeJS.Timeout | undefined;

  function failed(id: string, why: string): void {
    const delay = Math.min((retry.get(id)?.delay ?? CHECK_LIMITS.retryFirstMs / 2) * 2, CHECK_LIMITS.retryMaxMs);
    retry.set(id, { at: now() + delay, delay });
    log(`проверка загрузок: файл ${id} не проверен, повтор через ${Math.round(delay / MINUTE)} мин: ${why}`);
  }

  const keysOpen = async (): Promise<boolean> => {
    if (!options.keys) return false;
    return options.keys.state().then((s) => s === 'open', () => false);
  };

  async function readAll(file: FileToCheck): Promise<Buffer | null> {
    const bytes = await plainBytes(store, file, file.key);
    if (bytes === null) return null;
    const chunks: Uint8Array[] = [];
    for await (const c of bytes) chunks.push(c);
    return Buffer.concat(chunks);
  }

  async function caught(id: string, threat: ContentThreat | 'virus', signature: string | null): Promise<void> {
    // Сначала запись: файл закрыт и без переезда. Не переехавшие байты заберёт ночная уборка.
    if (!(await files.block(id, threat, signature))) return;
    retry.delete(id);
    log(`проверка загрузок: файл ${id} закрыт (${threat})`);
    await quarantine.take(id).catch((err: unknown) => log(`проверка загрузок: байты ${id} не перенесены в карантин: ${text(err)}`));
  }

  /** Проверить ClamAV; итог по id, для непроверенных — причина. */
  async function scan(scanner: Scanner, batch: readonly FileToCheck[], signal: AbortSignal): Promise<Map<string, { readonly signature: string | null } | { readonly error: string }>> {
    const out = new Map<string, { readonly signature: string | null } | { readonly error: string }>();
    const secret = batch[0]?.key !== null;
    const work = await mkdtemp(join(secret ? memoryDir : tmpdir(), 'scan-'));
    try {
      const pathOf = new Map<string, string>();
      for (const f of batch) {
        if (f.key === null) {
          pathOf.set(f.id, store.pathOf(f.id));
          continue;
        }
        const plain = await readAll(f);
        if (plain === null) throw new Error('байтов нет');
        const path = join(work, f.id);
        await writeFile(path, plain, { mode: 0o600 });
        pathOf.set(f.id, path);
      }
      const once = async (list: readonly FileToCheck[], unpack: boolean): Promise<void> => {
        const paths = list.map((f) => pathOf.get(f.id) as string);
        const r = await scanner.scan(paths, { tempDir: work, unpack, signal });
        if (r.peakKb !== null && r.peakKb > SCAN_THRESHOLDS.peakKb) log(`проверка загрузок: ПОРОГ: проверка заняла ${Math.round(r.peakKb / 1024)} МБ памяти, больше 600 — сообщить тимлиду`);
        for (const f of list) {
          const v = r.verdicts.get(pathOf.get(f.id) as string);
          if (v) out.set(f.id, { signature: v.clean ? null : v.signature });
        }
      };
      await once(batch, true).catch((err: unknown) => {
        if (signal.aborted || batch.length === 1) for (const f of batch) out.set(f.id, { error: text(err) });
      });
      // Не осилили вместе — по одному: один плохой файл не держит остальные.
      for (const f of batch) {
        const got = out.get(f.id);
        if (signal.aborted || (got && 'signature' in got)) continue;
        if (batch.length > 1) await once([f], true).catch((err: unknown) => out.set(f.id, { error: text(err) }));
        // Личному архиву может не хватить памяти на распаковку, а на диск его класть нельзя: проверяется целиком.
        if (secret && !signal.aborted && !('signature' in (out.get(f.id) ?? {}))) await once([f], false).catch((err: unknown) => out.set(f.id, { error: text(err) }));
      }
      for (const f of batch) if (!out.has(f.id)) out.set(f.id, { error: signal.aborted ? 'прервано' : 'ClamAV не дал ответа' });
      return out;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    queued = false;
    unfinished = false;
    waitingForKeys = false;
    const until = now() + CHECK_LIMITS.passMs;
    const done = new Set<string>();
    const open = await keysOpen();
    let scanner: Scanner | null = null;
    let noScanner = '';

    for (;;) {
      if (signal.aborted || now() > until) {
        unfinished = true;
        break;
      }
      const notNow = [...retry].filter(([, r]) => r.at > now()).map(([id]) => id);
      const list = await files.unchecked(CHECK_LIMITS.batchFiles, [...done, ...gone, ...notNow]);
      if (list.length === 0) break;
      const batch: FileToCheck[] = [];
      let bytes = 0;
      for (const item of list) {
        if (item.personal && !open) {
          waitingForKeys = true;
          done.add(item.id);
          continue;
        }
        const first = batch[0];
        // Личное и неличное — разными запусками; новое не ждёт вместе со старым.
        if (first && first.personal !== item.personal) continue;
        const max = item.personal ? CHECK_LIMITS.personalBytes : item.fresh ? CHECK_LIMITS.batchBytes : CHECK_LIMITS.oldBatchBytes;
        try {
          const file = await files.toCheck(item.id);
          if (file === null) {
            done.add(item.id);
            continue;
          }
          if (first && bytes + file.sizeBytes > max) break;
          done.add(item.id);
          const plain = await readAll(file);
          if (plain === null) {
            // Байтов нет — так бывает после подъёма из копии, снятой до проверки. Отдавать тоже нечего.
            await files.lost(file.id);
            gone.add(file.id);
            log(`проверка загрузок: байтов файла ${file.id} нет на месте`);
            continue;
          }
          const threat = await checkContent(plain, file.name, signal);
          if (threat !== null) await caught(file.id, threat, null);
          else {
            batch.push(file);
            bytes += file.sizeBytes;
          }
        } catch (err) {
          done.add(item.id);
          failed(item.id, text(err));
        }
        if (signal.aborted) break;
      }
      if (batch.length === 0) continue;
      if (scanner === null && noScanner === '') {
        try {
          scanner = await signatures.scanner(signal);
        } catch (err) {
          noScanner = text(err);
        }
      }
      if (scanner === null) {
        for (const f of batch) failed(f.id, noScanner);
        continue;
      }
      let results: Awaited<ReturnType<typeof scan>>;
      try {
        results = await scan(scanner, batch, signal);
      } catch (err) {
        results = new Map(batch.map((f) => [f.id, { error: text(err) }]));
      }
      for (const [id, r] of results) {
        if (signal.aborted && 'error' in r) continue;
        if ('error' in r) failed(id, r.error);
        else if (r.signature !== null) await caught(id, 'virus', r.signature);
        else {
          const answer = await files.pass(id);
          options.onReady?.(answer);
          retry.delete(id);
        }
      }
    }

    const left = await files.unchecked(1000);
    // Удалённые и проверенные больше не повторяются.
    const still = new Set(left.map((f) => f.id));
    for (const id of retry.keys()) if (!still.has(id)) retry.delete(id);
    // Самый старый новый файл ждёт больше часа, и не потому, что личное заперто.
    const late = left.filter((f) => f.fresh && (!f.personal || open) && now() - f.createdAt.getTime() > CHECK_LIMITS.overdueMs);
    const oldest = late.reduce<Date | null>((m, f) => (m === null || f.createdAt < m ? f.createdAt : m), null);
    if (oldest !== null) await options.notifications.checkUnavailable('check', oldest);
  }

  function kick(): void {
    if (queued) return;
    queued = true;
    queue.enqueue(CHECK_JOB, {}, { kind: 'system' }).catch((err: unknown) => {
      queued = false;
      unfinished = true;
      log(`проверка загрузок: задание не поставлено: ${text(err)}`);
    });
  }

  async function tick(): Promise<void> {
    if (queued) return;
    const due = [...retry.values()].some((r) => r.at <= now());
    if (unfinished || due || (waitingForKeys && (await keysOpen()))) kick();
  }

  async function refresh(signal: AbortSignal): Promise<void> {
    if ((await store.freeBytes()) < CHECK_LIMITS.freeMin) {
      log('проверка загрузок: на диске меньше 2 ГБ, сигнатуры не обновляются');
      return;
    }
    const builtAt = await signatures.update(signal);
    if (now() - builtAt.getTime() > CHECK_LIMITS.signaturesAgeMs) await options.notifications.checkUnavailable('signatures', builtAt);
  }

  return {
    kick,
    run,
    refresh,
    tick,
    define() {
      // Свой повтор у каждого файла есть; второй раз очередь пробует только при сбое базы или журнала.
      queue.define({ name: CHECK_JOB, retryLimit: 1, retryDelaySeconds: 30, heartbeatSeconds: 60, handler: (r) => run(r.signal) });
      queue.define({ name: SIGNATURES_JOB, retryLimit: 1, retryDelaySeconds: 600, heartbeatSeconds: 60, handler: (r) => refresh(r.signal) });
    },
    async start() {
      await queue.schedule(SIGNATURES_JOB, { at: SIGNATURES_AT_UTC });
      timer = setInterval(() => void tick().catch(() => undefined), MINUTE / 2);
      timer.unref();
      if ((await files.unchecked(1)).length > 0) kick();
      // Набор собирается заранее, чтобы первый файл новой установки не ждал сборки.
      void signatures.scanner().catch((err: unknown) => log(`проверка загрузок: набор сигнатур не собран: ${text(err)}`));
    },
    stop() {
      clearInterval(timer);
    },
  };
}
