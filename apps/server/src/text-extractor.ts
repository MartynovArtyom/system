// Запуск разбора файла отдельным процессом (карточка 5.6, договор #268 7947819782, п. 4). В договоре — отдельный поток;
// процесс строже: у потока общая с сервером память и общие права, а здесь сервер не страдает, что бы файл ни вызвал.
import type { NoTextReason } from '@system/db';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Пределы одного разбора (приняты в #268 7947833253). */
export const EXTRACT_LIMITS = {
  ms: 60_000,
  /** Куча JavaScript, МБ. */
  heapMb: 256,
  /** Вся память процесса, байты: распакованное и байты файла лежат вне кучи. */
  rss: 512 * 1024 * 1024,
} as const;

/** Виды, из которых текст достаётся; остальное (картинка, архив, неизвестное) процесса не требует. */
export const EXTRACTABLE = new Set(['text/plain', 'text/html', 'image/svg+xml', 'application/pdf', 'application/zip']);
/** Начало обёртки OLE: в ней старые .doc, .xls и .ppt, и только ради них процессу отдаётся файл неизвестного вида. */
export const OLE_START = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
/** Коды выхода процесса, см. extract-child.ts. */
const REASONS: Readonly<Record<number, NoTextReason>> = { 4: 'not-document', 5: 'old-format' };

export interface Extracted {
  readonly text: string;
  readonly truncated: boolean;
  /** Excel или таблица OpenDocument. */
  readonly table: boolean;
}

export type Extractor = (mime: string, bytes: AsyncIterable<Uint8Array>, maxChars: number, signal?: AbortSignal) => Promise<Extracted | NoTextReason>;

// Рядом с собранным кодом лежит .js; в тестах — исходник, Node снимает с него типы сам.
const CHILD = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './extract-child.ts' : './extract-child.js', import.meta.url));
const PDF = createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs');

/** Память процесса по /proc; нет (не Linux) — 0: остаются предел кучи и срок. */
async function rssOf(pid: number): Promise<number> {
  try {
    return Number(/^VmRSS:\s+(\d+) kB/m.exec(await readFile(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
}

/** Текст файла или почему его нет: повреждён, пуст, вышел за пределы — unreadable. Сбой самого запуска — исключение. */
export function createExtractor(limits: { readonly ms: number; readonly heapMb: number; readonly rss: number } = EXTRACT_LIMITS, program: string = CHILD): Extractor {
  return async (mime, bytes, maxChars, signal) => {
    signal?.throwIfAborted();
    const child = spawn(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${program}`,
        `--allow-fs-read=${join(dirname(PDF), '..', '..', '*')}`,
        `--max-old-space-size=${limits.heapMb}`,
        program,
        mime,
        String(maxChars),
        pathToFileURL(PDF).href,
      ],
      { env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const out: Buffer[] = [];
    let size = 0;
    let over = false;
    const stop = (): void => {
      over = true;
      child.kill('SIGKILL');
    };
    const abort = (): void => void child.kill('SIGKILL');
    const deadline = setTimeout(stop, limits.ms);
    const watch = setInterval(() => {
      if (child.pid !== undefined) void rssOf(child.pid).then((n) => n > limits.rss && stop());
    }, 100);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (c: Buffer) => {
      size += c.length;
      // Знак в JSON — до 6 байт.
      if (size > maxChars * 6 + 100) stop();
      else out.push(c);
    });
    // Процесс мог закончиться раньше, чем дочитал файл.
    child.stdin.on('error', () => undefined);
    const done = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    // Отказ запуска не должен стать необработанным, пока пишутся байты.
    done.catch(() => undefined);
    try {
      for await (const chunk of bytes) {
        if (child.exitCode !== null || child.stdin.destroyed || over || signal?.aborted) break;
        if (!child.stdin.write(chunk)) {
          await Promise.race([new Promise((r) => child.stdin.once('drain', r)), done]);
        }
      }
      child.stdin.end();
      const code = await done;
      signal?.throwIfAborted();
      const answer = Buffer.concat(out);
      if (over) return 'unreadable';
      if (answer[0] !== 0x52) throw new Error(`разбор файла: процесс не запустился (код ${code})`);
      if (code !== 0) return REASONS[code ?? 0] ?? 'unreadable';
      const r = JSON.parse(answer.toString('utf8', 1)) as Extracted;
      return r.text.trim() === '' ? 'unreadable' : r;
    } finally {
      clearTimeout(deadline);
      clearInterval(watch);
      signal?.removeEventListener('abort', abort);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  };
}
