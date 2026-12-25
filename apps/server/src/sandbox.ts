// Запустить код в песочнице и получить итог (карточка 6.64, #369; Т16.61–Т16.63, Т09.97; договор 7995159580).
// Песочница — отдельный контейнер под gVisor без сети (sandbox/, ops/server/README.md). Общее у нас две папки в памяти:
//   in  — пишем только мы:    job-<id>/{code.py, files/<имя>, answers/<n>.json}
//   out — пишет она, мы читаем: r/ready, r/<id>/{claimed, requests/<n>.json, f<n>, result.json}
// Вход пишем, только пока есть ready: чистый контейнер ставит её при старте и снимает перед запуском кода. Иначе код
// прошлого запуска, который ещё не остановлен, прочёл бы чужой вход.
// Всё из out — недоверенные данные: код мог подменить что угодно. Поэтому папки не перечисляем, имена строим сами, по
// ссылкам не идём, размер ограничен. Прав здесь нет: что можно отдать коду, решает вызвавший до запуска.
import { randomUUID } from 'node:crypto';
import { constants, existsSync, realpathSync } from 'node:fs';
import { access, mkdir, open, readdir, readlink, rename, rm, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_SANDBOX_DIR = '/var/lib/system/sandbox';

const MB = 1024 * 1024;

/** Пределы исполнителя (договор #369, п. 4), не строки ТЗ. Время, память и процессы кода считает sandbox/runner.py. */
export const SANDBOX = {
  /** Код, файлы и ответы на запросы вместе; папка обмена — 64 МБ. */
  inputBytes: 60 * MB,
  inputFiles: 50,
  outputBytes: 60 * MB,
  outputFiles: 50,
  /** Байт вывода и столько же ошибок. */
  textBytes: 200_000,
  requests: 200,
  requestBytes: 64 * 1024,
  /** Ответов готовится сразу. */
  requestsAtOnce: 32,
  answerBytes: 8 * MB,
  /** Ждущих запусков; у одного человека — вместе с идущим. */
  queue: 20,
  perPerson: 2,
  /** Байт в имени файла: предел файловой системы 255. */
  nameBytes: 200,
} as const;

export interface SandboxTimes {
  /** Сколько ждать чистую песочницу и потом столько же — пока она возьмёт задание. */
  readonly claimMs: number;
  /** Сколько писать вход: источник может оказаться медленным, а очередь одна. */
  readonly inputMs: number;
  /** Сколько ждать итога от «взято»: коду 60 с, остальное — собрать итог. */
  readonly runMs: number;
  readonly pollMs: number;
}
const TIMES: SandboxTimes = { claimMs: 30_000, inputMs: 60_000, runMs: 90_000, pollMs: 20 };

/**
 * - `ok` — код завершился без ошибки; `error` — с ошибкой, она в stderr;
 * - `time`, `memory`, `output` — не уложился в пределы, `input` — вход больше предела;
 * - `stopped` — отменил вызвавший; `failed` — сбой самой песочницы;
 * - `busy` — нет места в очереди; `unavailable` — песочницы нет или она не берёт задание.
 */
export type SandboxStatus =
  | 'ok' | 'error' | 'time' | 'memory' | 'output' | 'input' | 'stopped' | 'failed' | 'busy' | 'unavailable';

export interface SandboxText {
  readonly text: string;
  /** Вывод длиннее предела, отдано начало. */
  readonly cut: boolean;
}

export type SandboxResult =
  | {
      readonly status: 'ok';
      readonly ms: number;
      readonly stdout: SandboxText;
      readonly stderr: SandboxText;
      /** Имена придумал код: годятся показать, но не как путь. */
      readonly files: readonly { readonly name: string; readonly data: Buffer }[];
      /** Папок, ссылок и прочего не-файла в out. */
      readonly skipped: number;
    }
  | { readonly status: 'error'; readonly ms: number; readonly stdout: SandboxText; readonly stderr: SandboxText }
  // Ни вывода, ни файлов: по половине подсчёта агент назвал бы число (Т16.63).
  | { readonly status: Exclude<SandboxStatus, 'ok' | 'error'> };

export interface SandboxRequest {
  readonly name: string;
  readonly params: unknown;
}

export interface SandboxJob {
  readonly personId: string;
  readonly code: string;
  /** Код видит их в папке in под именем safeFileName(name). */
  readonly files?: readonly { readonly name: string; readonly data: Uint8Array | AsyncIterable<Uint8Array> }[];
  /** Запрос данных из кода (Т09.97). Права запустившего проверяет вызвавший; ошибка коду уходит без подробностей. */
  readonly onRequest?: (request: SandboxRequest, signal: AbortSignal) => Promise<unknown>;
  readonly signal?: AbortSignal;
  /** Очередь дошла. */
  readonly onStart?: () => void;
}

export interface Sandbox {
  /** Есть ли песочница на этой установке: папки обмена появляются вместе с её сервисом. */
  available(): boolean;
  run(job: SandboxJob): Promise<SandboxResult>;
}

/** Содержимое папки итога не такое, каким его пишет исполнитель. */
class Untrusted extends Error {}
class TooLarge extends Error {}
class Stopped extends Error {}

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | null)?.code;

/** Имя файла без пути и управляющих знаков; длинное укорачивается, расширение остаётся. */
export function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex -- управляющие знаки здесь и убираются
  const last = (name.split(/[/\\]/).at(-1) ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (last === '' || last === '.' || last === '..') return 'file';
  if (Buffer.byteLength(last) <= SANDBOX.nameBytes) return last;
  const ext = /\.[A-Za-z0-9]{1,10}$/.exec(last)?.[0] ?? '';
  let stem = '';
  let left = SANDBOX.nameBytes - ext.length;
  for (const char of last.slice(0, last.length - ext.length)) {
    left -= Buffer.byteLength(char);
    if (left < 0) break;
    stem += char;
  }
  return stem + ext;
}

/** Файл из папки итога; null — его ещё нет. dir — настоящий путь папки, без ссылок. */
export async function readUntrusted(dir: string, name: string, maxBytes: number): Promise<Buffer | null> {
  const path = join(dir, name);
  let file;
  try {
    // NONBLOCK: открытие канала (FIFO) иначе ждало бы второй стороны.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return null;
    throw new Untrusted(`${name}: не открывается (${codeOf(err) ?? '?'})`);
  }
  try {
    // NOFOLLOW смотрит только на последнюю часть пути. Папка по дороге тоже могла стать ссылкой — на наши же файлы.
    if ((await readlink(`/proc/self/fd/${file.fd}`)) !== path) throw new Untrusted(`${name}: путь ведёт по ссылке`);
    if (!(await file.stat()).isFile()) throw new Untrusted(`${name}: не обычный файл`);
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(Math.min(MB, maxBytes - size + 1)));
      if (bytesRead === 0) return Buffer.concat(chunks, size);
      size += bytesRead;
      if (size > maxBytes) throw new Untrusted(`${name}: больше предела`);
      chunks.push(buffer.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}

/** Части источника; отмена прерывает и ожидание следующей части. */
async function* until(source: AsyncIterable<Uint8Array>, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const parts = source[Symbol.asyncIterator]();
  let cancel = (): void => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new Stopped());
    signal.addEventListener('abort', cancel, { once: true });
  });
  cancelled.catch(() => undefined);
  try {
    for (;;) {
      if (signal.aborted) throw new Stopped();
      const part = await Promise.race([parts.next(), cancelled]);
      if (part.done) return;
      yield part.value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    // Не ждём: источник, застрявший на чтении, ответил бы только вместе с ним.
    parts.return?.().catch(() => undefined);
  }
}

/** Убрать всё из папки входа. Сначала обрезать: стёртый файл держит место, пока песочница жива. */
async function clear(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) await truncate(join(entry.parentPath, entry.name), 0);
  }
  for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true, force: true });
}

const RESULT_BYTES = 4 * MB;
const STATUSES = ['ok', 'error', 'time', 'memory', 'output', 'failed'] as const;

interface RawResult {
  readonly status: (typeof STATUSES)[number];
  readonly ms: number;
  readonly stdout: SandboxText;
  readonly stderr: SandboxText;
  readonly files: readonly { readonly name: string; readonly size: number }[];
  readonly skipped: number;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function parseObject(body: Buffer, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    throw new Untrusted(`${what}: не JSON`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Untrusted(`${what}: не объект`);
  return value as Record<string, unknown>;
}

function parseResult(body: Buffer): RawResult {
  const raw = parseObject(body, 'итог');
  const status = STATUSES.find((known) => known === raw.status);
  if (raw.v !== 1 || status === undefined) throw new Untrusted('итог: неизвестный вид');
  const none: SandboxText = { text: '', cut: false };
  const base = { status, ms: 0, stdout: none, stderr: none, files: [], skipped: 0 };
  if (status !== 'ok' && status !== 'error') return base;
  const text = (value: unknown, cut: unknown): SandboxText => {
    if (typeof value !== 'string' || typeof cut !== 'boolean' || value.length > SANDBOX.textBytes) throw new Untrusted('итог: вывод');
    return { text: value, cut };
  };
  if (!isCount(raw.ms)) throw new Untrusted('итог: время');
  const ended = { ...base, ms: raw.ms, stdout: text(raw.stdout, raw.stdoutCut), stderr: text(raw.stderr, raw.stderrCut) };
  if (status === 'error') return ended;
  if (!Array.isArray(raw.files) || raw.files.length > SANDBOX.outputFiles || !isCount(raw.skipped)) throw new Untrusted('итог: файлы');
  let total = 0;
  const files = raw.files.map((item: unknown) => {
    const { name, size } = (item ?? {}) as { name?: unknown; size?: unknown };
    if (typeof name !== 'string' || !isCount(size)) throw new Untrusted('итог: файл');
    total += size;
    return { name: safeFileName(name), size };
  });
  if (total > SANDBOX.outputBytes) throw new Untrusted('итог: файлы больше предела');
  return { ...ended, files, skipped: raw.skipped };
}

export interface SandboxOptions {
  /** Папка с in и out. */
  readonly dir?: string;
  readonly times?: Partial<SandboxTimes>;
  readonly log?: (message: string) => void;
}

export function createSandbox(options: SandboxOptions = {}): Sandbox {
  const root = options.dir ?? DEFAULT_SANDBOX_DIR;
  const times = { ...TIMES, ...options.times };
  const log = options.log ?? ((message: string) => console.error(message));
  const waiting: (() => void)[] = [];
  const places = new Map<string, number>();
  let running = false;

  async function run(job: SandboxJob): Promise<SandboxResult> {
    if (job.signal?.aborted) return { status: 'stopped' };
    const mine = places.get(job.personId) ?? 0;
    if (mine >= SANDBOX.perPerson || (running && waiting.length >= SANDBOX.queue)) return { status: 'busy' };
    places.set(job.personId, mine + 1);
    try {
      if (!(await turn(job.signal))) return { status: 'stopped' };
      try {
        job.onStart?.();
        return await runNow(job);
      } finally {
        running = false;
        waiting.shift()?.();
      }
    } finally {
      const left = (places.get(job.personId) ?? 1) - 1;
      if (left > 0) places.set(job.personId, left);
      else places.delete(job.personId);
    }
  }

  /** Дождаться своей очереди; false — отменили раньше. */
  async function turn(signal: AbortSignal | undefined): Promise<boolean> {
    if (!running) {
      running = true;
      return true;
    }
    return new Promise((resolve) => {
      const go = (): void => {
        signal?.removeEventListener('abort', cancel);
        running = true;
        resolve(true);
      };
      const cancel = (): void => {
        waiting.splice(waiting.indexOf(go), 1);
        resolve(false);
      };
      waiting.push(go);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  async function runNow(job: SandboxJob): Promise<SandboxResult> {
    let dirs: { input: string; output: string };
    try {
      dirs = { input: realpathSync(join(root, 'in')), output: realpathSync(join(root, 'out')) };
      await access(dirs.input, constants.W_OK);
    } catch {
      return { status: 'unavailable' };
    }
    const id = randomUUID();
    const folder = join(dirs.input, `job-${id}`);
    const ended = new AbortController();
    try {
      // Сначала убрать прежнее задание, потом смотреть на отметку: исполнитель, который ещё его берёт, кода уже не найдёт.
      await clear(dirs.input);
      const ready = await waitReady(dirs.output, job.signal);
      if (ready !== 'ready') return { status: ready };
      const used = await writeJob(join(dirs.input, `.new-${id}`), job);
      await rename(join(dirs.input, `.new-${id}`), folder);
      return await follow(job, join(dirs.output, 'r', id), folder, used, ended.signal);
    } catch (err) {
      if (err instanceof TooLarge) return { status: 'input' };
      if (err instanceof Stopped && job.signal?.aborted) return { status: 'stopped' };
      // Содержимого в журнале нет: только что именно не так.
      const reason = err instanceof Stopped ? 'вход пишется слишком долго' : err instanceof Untrusted ? err.message : undefined;
      log(`песочница: ${reason ?? codeOf(err) ?? (err instanceof Error ? err.name : 'сбой')}`);
      return { status: 'failed' };
    } finally {
      ended.abort();
      // Задания больше нет — исполнитель останавливает код, если тот ещё идёт. Убираем с глаз сразу, стираем потом.
      await rename(folder, join(dirs.input, `.old-${id}`)).catch(() => undefined);
      await clear(dirs.input).catch((err: unknown) => log(`песочница: вход не стёрт (${codeOf(err) ?? 'сбой'})`));
    }
  }

  async function waitReady(output: string, signal: AbortSignal | undefined): Promise<'ready' | 'stopped' | 'unavailable'> {
    const deadline = Date.now() + times.claimMs;
    for (;;) {
      if (signal?.aborted) return 'stopped';
      if ((await readUntrusted(join(output, 'r'), 'ready', 0)) !== null) return 'ready';
      if (Date.now() > deadline) return 'unavailable';
      await sleep(times.pollMs);
    }
  }

  /** Возвращает, сколько байт входа занято. */
  async function writeJob(folder: string, job: SandboxJob): Promise<number> {
    let used = 0;
    const late = AbortSignal.timeout(times.inputMs);
    const signal = job.signal === undefined ? late : AbortSignal.any([job.signal, late]);
    const write = async (path: string, source: Uint8Array | AsyncIterable<Uint8Array>): Promise<void> => {
      // wx: два файла с одним именем — ошибка вызвавшего, а не тихая замена. Права 0644: читает другой пользователь.
      const file = await open(path, 'wx', 0o644);
      try {
        for await (const chunk of source instanceof Uint8Array ? [source] : until(source, signal)) {
          used += chunk.byteLength;
          if (used > SANDBOX.inputBytes) throw new TooLarge();
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
    };
    const files = job.files ?? [];
    if (files.length > SANDBOX.inputFiles) throw new TooLarge();
    await mkdir(join(folder, 'files'), { recursive: true, mode: 0o755 });
    await mkdir(join(folder, 'answers'), { mode: 0o755 });
    await write(join(folder, 'code.py'), Buffer.from(job.code, 'utf8'));
    for (const file of files) await write(join(folder, 'files', safeFileName(file.name)), file.data);
    return used;
  }

  async function follow(job: SandboxJob, out: string, folder: string, used: number, ended: AbortSignal): Promise<SandboxResult> {
    const answer = answers(job, folder, used, ended);
    let deadline = Date.now() + times.claimMs;
    let claimed = false;
    let next = 0;
    for (;;) {
      if (job.signal?.aborted) return { status: 'stopped' };
      if (!claimed && (await readUntrusted(out, 'claimed', 0)) !== null) {
        claimed = true;
        deadline = Date.now() + times.runMs;
      }
      if (claimed) {
        while (next < SANDBOX.requests && answer.pending() < SANDBOX.requestsAtOnce) {
          const request = await readUntrusted(join(out, 'requests'), `${next}.json`, SANDBOX.requestBytes);
          if (request === null) break;
          answer.start(next++, request);
        }
        const body = await readUntrusted(out, 'result.json', RESULT_BYTES);
        if (body !== null) return await take(out, parseResult(body));
      }
      if (Date.now() > deadline) {
        if (!claimed) return { status: 'unavailable' };
        throw new Untrusted('исполнитель не ответил');
      }
      await sleep(times.pollMs);
    }
  }

  async function take(out: string, raw: RawResult): Promise<SandboxResult> {
    const { status, ms, stdout, stderr, skipped } = raw;
    if (status === 'error') return { status, ms, stdout, stderr };
    if (status !== 'ok') return { status };
    const files: { name: string; data: Buffer }[] = [];
    for (const [index, { name, size }] of raw.files.entries()) {
      const data = await readUntrusted(out, `f${index}`, size);
      if (data?.byteLength !== size) throw new Untrusted('итог: файл не того размера');
      files.push({ name, data });
    }
    return { status, ms, stdout, stderr, files, skipped };
  }

  function answers(job: SandboxJob, folder: string, used: number, ended: AbortSignal): { pending: () => number; start: (number: number, body: Buffer) => void } {
    let pending = 0;
    const reply = async (number: number, value: { data: unknown } | { error: string }): Promise<void> => {
      let body = Buffer.from(JSON.stringify(value), 'utf8');
      if (body.byteLength > SANDBOX.answerBytes) body = Buffer.from('{"error":"the answer is too large"}');
      else if (used + body.byteLength > SANDBOX.inputBytes) body = Buffer.from('{"error":"no room left for answers in this run"}');
      used += body.byteLength;
      if (ended.aborted) return;
      const path = join(folder, 'answers', `${number}.json`);
      const file = await open(`${path}.new`, 'wx', 0o644);
      try {
        await file.writeFile(body);
      } finally {
        await file.close();
      }
      await rename(`${path}.new`, path);
    };
    const handle = async (number: number, body: Buffer): Promise<void> => {
      let request: SandboxRequest;
      try {
        const { name, params } = parseObject(body, 'запрос');
        if (typeof name !== 'string' || name === '' || name.length > 200) throw new Untrusted('запрос: имя');
        request = { name, params: params ?? null };
      } catch {
        return reply(number, { error: 'bad request' });
      }
      if (job.onRequest === undefined) return reply(number, { error: 'no connections are available' });
      let data: unknown;
      try {
        data = (await job.onRequest(request, ended)) ?? null;
      } catch {
        return reply(number, { error: 'the System could not get this data' });
      }
      return reply(number, { data });
    };
    return {
      pending: () => pending,
      start: (number, body) => {
        pending++;
        handle(number, body)
          .catch((err: unknown) => {
            if (!ended.aborted) log(`песочница: ответ не записан (${codeOf(err) ?? 'сбой'})`);
          })
          .finally(() => pending--);
      },
    };
  }

  return { run, available: () => existsSync(join(root, 'in')) && existsSync(join(root, 'out')) };
}
