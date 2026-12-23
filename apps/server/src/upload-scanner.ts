// Известные вирусы: ClamAV отдельным процессом на время проверки (карточка 5.8; Т17.01, Т17.22; договор #265
// 7947521175, пп. 1 и 7). Постоянного сервиса нет: память занята, только пока идёт проверка. Окружение у процесса
// пустое: паролей Системы в нём нет. «Не проверен» и «чист» — разные ответы: ошибка, срок и нехватка памяти — первое.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setPriority } from 'node:os';

export type ScanVerdict = { readonly clean: true } | { readonly clean: false; readonly signature: string };

export interface ScanResult {
  /** Итог по путям; пути, которого здесь нет, проверка не осилила. */
  readonly verdicts: Map<string, ScanVerdict>;
  /** Пик памяти процесса, КБ; null — система его не показывает. */
  readonly peakKb: number | null;
}

export const SCAN_LIMITS = {
  /** Срок одного запуска. */
  timeoutMs: 120_000,
  /** Распакованного из одного файла смотрится не больше; остальное не проверяется (бомбы). */
  unpackedMb: 200,
  /** Файл целиком — чуть больше предела загрузки (50 МБ). */
  fileMb: 60,
  entries: 5_000,
} as const;

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly peakKb: number | null;
}

const OUTPUT_MAX = 1024 * 1024;

/** Запустить программу без окружения Системы; срок или остановка сервера — процесс убит, code null. */
export function runTool(command: string, args: readonly string[], options: { readonly timeoutMs: number; readonly signal?: AbortSignal | undefined; readonly cwd?: string }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new Error('прервано'));
    const child = spawn(command, args, {
      env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    let stdout = '';
    let peakKb: number | null = null;
    const watch = setInterval(() => {
      if (child.pid === undefined) return;
      readFile(`/proc/${child.pid}/status`, 'utf8').then(
        (s) => {
          const m = /^VmHWM:\s+(\d+) kB$/m.exec(s);
          if (m) peakKb = Math.max(peakKb ?? 0, Number(m[1]));
        },
        () => undefined,
      );
    }, 100);
    const kill = (): void => void child.kill('SIGKILL');
    const timer = setTimeout(kill, options.timeoutMs);
    options.signal?.addEventListener('abort', kill, { once: true });
    const done = (): void => {
      clearInterval(watch);
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', kill);
    };
    child.once('spawn', () => {
      try {
        // Ответы людям важнее проверки.
        if (child.pid !== undefined) setPriority(child.pid, 10);
      } catch {
        // Процесс уже закончился.
      }
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (part: string) => {
      if (stdout.length < OUTPUT_MAX) stdout += part;
    });
    child.once('error', (err) => {
      done();
      reject(err);
    });
    child.once('close', (code) => {
      done();
      resolve({ code, stdout, peakKb });
    });
  });
}

export interface Scanner {
  /**
   * Проверить файлы одним запуском. memoryDir — распаковывать только сюда (личное: память, а не диск). unpack: false —
   * не распаковывать вовсе. Запуск не удался — исключение.
   */
  scan(paths: readonly string[], options: { readonly tempDir: string; readonly unpack?: boolean; readonly signal?: AbortSignal | undefined }): Promise<ScanResult>;
}

/** Строки clamscan «путь: OK» и «путь: Имя FOUND»; прочее (ошибки, предупреждения) — не итог. */
export function parseScan(stdout: string, paths: readonly string[]): Map<string, ScanVerdict> {
  const out = new Map<string, ScanVerdict>();
  const known = new Set(paths);
  for (const line of stdout.split('\n')) {
    const cut = line.lastIndexOf(': ');
    if (cut < 0) continue;
    const path = line.slice(0, cut);
    const rest = line.slice(cut + 2).trim();
    if (!known.has(path)) continue;
    const found = /^(\S+) FOUND$/.exec(rest);
    if (found) out.set(path, { clean: false, signature: (found[1] as string).replace(/\.UNOFFICIAL$/, '') });
    else if (rest === 'OK' && !out.has(path)) out.set(path, { clean: true });
  }
  return out;
}

export function clamScanner(databaseDir: string, command = 'clamscan', timeoutMs: number = SCAN_LIMITS.timeoutMs): Scanner {
  return {
    async scan(paths, { tempDir, unpack = true, signal }) {
      if (paths.length === 0) return { verdicts: new Map(), peakKb: null };
      const r = await runTool(
        command,
        [
          `--database=${databaseDir}`,
          `--tempdir=${tempDir}`,
          '--stdout',
          '--no-summary',
          `--max-filesize=${SCAN_LIMITS.fileMb}M`,
          `--max-scansize=${SCAN_LIMITS.unpackedMb}M`,
          `--max-files=${SCAN_LIMITS.entries}`,
          '--max-scantime=60000',
          ...(unpack ? [] : ['--scan-archive=no']),
          '--',
          ...paths,
        ],
        { timeoutMs, signal },
      );
      // 0 — чисто, 1 — найдено, 2 — часть файлов с ошибкой (их строк OK нет). Остальное и убитый процесс — не проверено.
      if (r.code !== 0 && r.code !== 1 && r.code !== 2) throw new Error(`clamscan: ${r.code === null ? 'убит (срок, память или остановка)' : `код ${r.code}`}`);
      const verdicts = parseScan(r.stdout, paths);
      if (r.code === 2 && verdicts.size === 0) throw new Error('clamscan: код 2, ни один файл не проверен');
      return { verdicts, peakKb: r.peakKb };
    },
  };
}
