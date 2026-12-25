// Сигнатуры ClamAV (карточка 5.8; договор #265 7947521175, п. 1; решение 7947538156, п. 1). Стартовые базы лежат в
// образе, раз в сутки freshclam берёт обновления с database.clamav.net и проверяет их подпись. Из них собирается
// облегчённый набор: без образцов, нацеленных на программы Windows (Target 1), — они занимают две трети памяти.
// Хеши файлов и секций программ остаются все. Набор меняется, только если поймал проверочную строку EICAR.
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { clamScanner, runTool, type Scanner } from './upload-scanner.js';

export const DEFAULT_SCAN_DIR = '/var/lib/system/backups/scan';
export const DEFAULT_SCAN_BASE_DIR = '/app/scan-base';

/** Пороги тимлида (#265 7947538156, п. 1): выше — строка в лог, к владельцу идёт тимлид. */
export const SCAN_THRESHOLDS = { peakKb: 600 * 1024, dirBytes: 1024 * 1024 * 1024 } as const;

/** Правило отбора; меняется правило — меняется число, и набор собирается заново. */
const LIGHT_REVISION = 1;
const BASES = ['main', 'daily'] as const;
/** Что берётся как есть: хеши файлов и секций, исключения, архивы, типы файлов. */
const WHOLE = ['hdb', 'hsb', 'mdb', 'msb', 'fp', 'sfp', 'ign2', 'cdb', 'ftm'];

/** Проверочная строка EICAR по частям: целой в репозитории нет, иначе антивирусы ругаются на сам код. */
export const eicar = (): string => ['X5O!P%@AP[4\\PZX54(P^)7CC)7}', '$EICAR-STANDARD-', 'ANTIVIRUS-TEST-FILE!$H+H*'].join('');

export interface BaseInfo {
  readonly path: string;
  readonly version: number;
  readonly builtAt: Date;
}

/** Заголовок базы ClamAV (512 байт): «ClamAV-VDB:дата:версия:…:время сборки». Не база — null. */
export async function readBase(path: string): Promise<BaseInfo | null> {
  let h;
  try {
    h = await open(path, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const { buffer, bytesRead } = await h.read(Buffer.alloc(512), 0, 512, 0);
    const parts = buffer.toString('latin1', 0, bytesRead).trim().split(':');
    const [version, built] = [Number(parts[2]), Number(parts.at(-1))];
    if (parts[0] !== 'ClamAV-VDB' || !Number.isInteger(version) || !Number.isInteger(built)) return null;
    return { path, version, builtAt: new Date(built * 1000) };
  } finally {
    await h.close();
  }
}

/** Лежащая в папке база: после обновления freshclam держит .cld вместо .cvd. */
async function baseIn(dir: string, name: string): Promise<BaseInfo | null> {
  const all = await Promise.all(['cld', 'cvd'].map((ext) => readBase(join(dir, `${name}.${ext}`))));
  return all.reduce<BaseInfo | null>((best, x) => (x !== null && (best === null || x.version > best.version) ? x : best), null);
}

/** Оставить ли образец: всё, кроме нацеленного на программы Windows. */
export function keepsPattern(ext: 'ldb' | 'ndb', line: string): boolean {
  if (ext === 'ndb') return line.split(':', 2)[1] !== '1';
  return !/(?:^|,)Target:1(?:,|$)/.test(line.split(';', 2)[1] ?? '');
}

async function filterPatterns(from: string, to: string, ext: 'ldb' | 'ndb'): Promise<void> {
  const out = createWriteStream(to);
  const failed = finished(out);
  failed.catch(() => undefined);
  for await (const line of createInterface({ input: createReadStream(from), crlfDelay: Infinity })) {
    if (line !== '' && keepsPattern(ext, line) && !out.write(`${line}\n`)) await Promise.race([once(out, 'drain'), failed]);
  }
  out.end();
  await failed;
}

async function sizeOf(dir: string): Promise<number> {
  let n = 0;
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) n += (await stat(join(e.parentPath, e.name))).size;
  return n;
}

export interface Signatures {
  /** Проверка по собранному набору; набора ещё нет — собрать из стартовых баз. */
  scanner(signal?: AbortSignal): Promise<Scanner>;
  /** Скачать обновления и пересобрать набор. Возвращает, от какого времени самые свежие сигнатуры. */
  update(signal?: AbortSignal): Promise<Date>;
}

export interface SignatureOptions {
  readonly dir: string;
  readonly baseDir: string;
  readonly freshclam?: string;
  readonly sigtool?: string;
  readonly clamscan?: string;
  readonly log?: (message: string) => void;
}

export function createSignatures(options: SignatureOptions): Signatures {
  const { dir, baseDir } = options;
  const log = options.log ?? ((m: string) => console.log(m));
  const bases = join(dir, 'bases');
  const light = join(dir, 'light');
  const STAMP = 'made-of.txt';
  const scan = (at: string): Scanner => clamScanner(at, options.clamscan);
  /** Сборка и подмена набора — по очереди; идущая проверка подмены не ждёт, но и не начинается посреди неё. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const p = turn.then(work, work);
    turn = p.catch(() => undefined);
    return p;
  };

  async function current(): Promise<Record<(typeof BASES)[number], BaseInfo>> {
    const [main, daily] = await Promise.all(BASES.map((b) => baseIn(bases, b)));
    if (!main || !daily) throw new Error('сигнатур нет');
    return { main, daily };
  }

  /** Стартовые базы из образа — если своих нет. Более новые свои не трогаются. */
  async function seed(): Promise<void> {
    for (const name of BASES) {
      if ((await baseIn(bases, name)) !== null) continue;
      const from = await baseIn(baseDir, name);
      // Нет баз ни здесь, ни в образе (запуск без образа) — сборка набора скажет об этом сама.
      if (from === null) continue;
      await mkdir(bases, { recursive: true, mode: 0o700 });
      const tmp = join(bases, `${name}.part`);
      await copyFile(from.path, tmp);
      await rename(tmp, join(bases, `${name}.cvd`));
    }
  }

  const stampOf = (b: Awaited<ReturnType<typeof current>>): string => `${LIGHT_REVISION} main ${b.main.version} daily ${b.daily.version}`;

  /** Собрать набор, если он не от этих баз. */
  async function build(signal?: AbortSignal): Promise<void> {
    const now = await current();
    const stamp = stampOf(now);
    if ((await readFile(join(light, STAMP), 'utf8').catch(() => '')) === stamp) return;
    // Остатки оборванной сборки.
    for (const n of await readdir(dir)) if (n.startsWith('build-') || n === 'light.old') await rm(join(dir, n), { recursive: true, force: true });
    const work = await mkdtemp(join(dir, 'build-'));
    try {
      const made = join(work, 'light');
      await mkdir(made);
      for (const name of BASES) {
        const raw = join(work, 'raw');
        await mkdir(raw);
        const r = await runTool(options.sigtool ?? 'sigtool', ['--unpack', now[name].path], { timeoutMs: 120_000, signal, cwd: raw });
        if (r.code !== 0) throw new Error(`sigtool: ${name} не распакована`);
        for (const file of await readdir(raw)) {
          const ext = file.slice(file.lastIndexOf('.') + 1);
          if (WHOLE.includes(ext)) await rename(join(raw, file), join(made, file));
          else if (ext === 'ldb' || ext === 'ndb') await filterPatterns(join(raw, file), join(made, file), ext);
          signal?.throwIfAborted();
        }
        await rm(raw, { recursive: true });
      }
      // Набор обязан поймать EICAR: пустой или битый набор молча пропускал бы всё.
      const probe = join(work, 'probe');
      await writeFile(probe, eicar());
      const { verdicts, peakKb } = await scan(made).scan([probe], { tempDir: work, signal });
      if (verdicts.get(probe)?.clean !== false) throw new Error('новый набор не поймал EICAR');
      if (peakKb !== null && peakKb > SCAN_THRESHOLDS.peakKb) log(`проверка загрузок: ПОРОГ: набор занимает ${Math.round(peakKb / 1024)} МБ памяти, больше 600 — сообщить тимлиду`);
      await writeFile(join(made, STAMP), stamp);
      await rename(light, join(dir, 'light.old')).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
      await rename(made, light);
      log(`проверка загрузок: набор сигнатур собран (${stamp})`);
    } finally {
      await rm(work, { recursive: true, force: true });
      await rm(join(dir, 'light.old'), { recursive: true, force: true });
    }
    const bytes = await sizeOf(dir);
    if (bytes > SCAN_THRESHOLDS.dirBytes) log(`проверка загрузок: ПОРОГ: папка сигнатур ${Math.round(bytes / 1024 / 1024)} МБ, больше 1024 — сообщить тимлиду`);
  }

  async function download(signal?: AbortSignal): Promise<void> {
    const config = join(dir, 'freshclam.conf');
    await writeFile(
      config,
      // TestDatabases: пробная загрузка полной базы съела бы 1 ГБ памяти; наш набор проверяется EICAR.
      [`DatabaseDirectory ${bases}`, 'DatabaseMirror database.clamav.net', 'TestDatabases no', 'Bytecode no', 'MaxAttempts 3', ''].join('\n'),
      { mode: 0o600 },
    );
    const r = await runTool(options.freshclam ?? 'freshclam', [`--config-file=${config}`, '--stdout'], { timeoutMs: 15 * 60_000, signal });
    if (r.code !== 0) throw new Error(`freshclam: ${r.code === null ? 'срок' : `код ${r.code}`}`);
  }

  return {
    scanner(signal) {
      return inTurn(async () => {
        await seed();
        await build(signal);
        return {
          // Проверка — в той же очереди: набор под ней не подменится.
          scan: (paths, o) => inTurn(() => scan(light).scan(paths, o)),
        };
      });
    },

    async update(signal) {
      await inTurn(async () => {
        await seed();
        await mkdir(bases, { recursive: true, mode: 0o700 });
      });
      try {
        await download(signal);
      } catch (err) {
        log(`проверка загрузок: сигнатуры не обновлены: ${err instanceof Error ? err.message : String(err)}`);
      }
      return inTurn(async () => {
        await build(signal);
        return (await current()).daily.builtAt;
      });
    },
  };
}
