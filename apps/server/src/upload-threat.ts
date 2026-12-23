// Программа под видом документа и документ с макросами (карточка 5.8; Т17.22; договор #265 7947521175, п. 2).
// Решает содержимое, а не расширение; имя нужно только чтобы отличить честный setup.exe от программы под чужим видом.
// Разбор без зависимостей. Известные вирусы ищет не он, а ClamAV (upload-scanner.ts).
// Сервер зовёт checkContent: разбор идёт в отдельном потоке, и чужой файл не занимает ответы Системы.
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { inflateRawSync } from 'node:zlib';

/** archive — архив собран так, что проверить его нельзя (ZIP_LIMITS). */
export type ContentThreat = 'program' | 'macro' | 'archive';

const at = (b: Buffer, sig: readonly number[], pos = 0): boolean => b.length >= pos + sig.length && sig.every((x, i) => b[pos + i] === x);

// ---- Программы ----

/** Расширения, с которыми программа названа честно. */
const PROGRAM_EXT = new Set(
  ('exe dll com scr sys cpl ocx drv efi msi msp mst mui lnk elf so o ko out run bin appimage dylib bundle app class jar node ' +
    'sh bash zsh ksh csh fish command py pyw pl pm rb js mjs cjs ts php lua tcl awk sed ps1 bat cmd vbs r jl').split(' '),
);
/** Расширения, которыми человек называет не программу: «отчёт.pdf.exe» — программа под видом документа. */
const PLAIN_EXT = new Set(
  ('pdf doc docx docm dot dotx dotm xls xlsx xlsm xlsb xlt xltx xltm ppt pptx pptm pps ppsx pot potx odt ods odp odg rtf txt md csv tsv log ' +
    'json xml html htm eml msg ics vcf epub pages numbers key jpg jpeg png gif webp bmp tif tiff svg heic ico mp3 wav m4a ogg flac mp4 mov avi mkv webm ' +
    'zip rar 7z tar gz tgz bz2 xz').split(' '),
);

/** Имя прямо говорит, что это программа. */
export function namedAsProgram(name: string): boolean {
  const parts = name.trim().toLowerCase().split('.').map((p) => p.trim());
  const ext = parts.at(-1) ?? '';
  if (parts.length < 2 || !PROGRAM_EXT.has(ext)) return false;
  return !(parts.length > 2 && PLAIN_EXT.has(parts.at(-2) ?? ''));
}

/** «Root Entry» установщика Windows: CLSID 000C108x-0000-0000-C000-000000000046 (msi, mst, msp). */
const MSI_CLSID_TAIL = [0x10, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46];

export function isProgram(b: Buffer): boolean {
  // Windows: MZ и двоичный заголовок. Текст, который начинается с букв «MZ», нулевых байтов в начале не содержит.
  if (at(b, [0x4d, 0x5a]) && b.subarray(2, 64).includes(0)) return true;
  if (at(b, [0x7f, 0x45, 0x4c, 0x46])) return true; // ELF
  // Mach-O (обе разрядности и оба порядка байтов); 0xCAFEBABE — и составной Mach-O, и класс Java.
  if (at(b, [0xfe, 0xed, 0xfa, 0xce]) || at(b, [0xfe, 0xed, 0xfa, 0xcf]) || at(b, [0xce, 0xfa, 0xed, 0xfe]) || at(b, [0xcf, 0xfa, 0xed, 0xfe])) return true;
  if (at(b, [0xca, 0xfe, 0xba, 0xbe])) return true;
  if (at(b, [0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) return true; // ярлык Windows
  // Скрипт: «#!» и путь к интерпретатору, в том числе после метки порядка байтов.
  if (/^(?:\u00ef\u00bb\u00bf)?#![ \t]*\//.test(b.toString('latin1', 0, 64))) return true;
  if (isOle(b)) {
    for (const pos of oleEntries(b, 'Root Entry')) {
      if ([0x82, 0x84, 0x86].includes(b[pos + 80] ?? 0) && at(b, MSI_CLSID_TAIL, pos + 81)) return true;
    }
  }
  return false;
}

// ---- Макросы: старые форматы Office (OLE2: DOC, XLS, PPT) ----

const isOle = (b: Buffer): boolean => at(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/**
 * Места записей каталога OLE2 с этим именем. Таблицы секторов не читаются: запись каталога всегда стоит на границе 128
 * байт, начинается именем в UTF-16LE, а длина имени лежит по смещению 64. Так находится и запись файла со сломанной
 * таблицей, который Office сумеет починить.
 */
function oleEntries(b: Buffer, name: string): number[] {
  const text = Buffer.from(`${name}\0`, 'utf16le');
  const out: number[] = [];
  for (let pos = b.indexOf(text); pos !== -1; pos = b.indexOf(text, pos + 2)) {
    if (pos % 128 === 0 && pos + 128 <= b.length && b.readUInt16LE(pos + 64) === text.length) out.push(pos);
  }
  return out;
}

/** Лист макросов Excel 4 в книге XLS: запись BOUNDSHEET8 с видом листа 1. */
function hasMacroSheet(b: Buffer): boolean {
  for (let pos = b.indexOf(0x85); pos !== -1; pos = b.indexOf(0x85, pos + 1)) {
    if (pos + 12 > b.length) return false;
    if (b[pos + 1] !== 0 || b[pos + 9] !== 1 || (b[pos + 8] as number) > 2) continue;
    const size = b.readUInt16LE(pos + 2);
    const chars = b[pos + 10] as number;
    if (chars === 0 || chars > 31 || b.readUInt32LE(pos + 4) >= b.length) continue;
    // Имя: BIFF8 — признак ширины знака и 1 или 2 байта на знак; BIFF5 — сразу по байту на знак.
    const wide = b[pos + 11];
    if ((wide === 0 && size === 8 + chars) || (wide === 1 && size === 8 + chars * 2) || size === 7 + chars) return true;
  }
  return false;
}

/** Презентация PPT: VBAInfoContainer с VBAInfoAtom, у которого fHasMacros не ноль. */
const PPT_VBA = Buffer.from([0x1f, 0x00, 0xff, 0x03, 0x14, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x04, 0x0c, 0x00, 0x00, 0x00]);

function oleHasMacros(b: Buffer): boolean {
  if (oleEntries(b, '_VBA_PROJECT').length > 0 || oleEntries(b, '_VBA_PROJECT_CUR').length > 0) return true;
  if ((oleEntries(b, 'Workbook').length > 0 || oleEntries(b, 'Book').length > 0) && hasMacroSheet(b)) return true;
  if (oleEntries(b, 'PowerPoint Document').length > 0) {
    for (let pos = b.indexOf(PPT_VBA); pos !== -1; pos = b.indexOf(PPT_VBA, pos + 1)) {
      if (pos + 24 <= b.length && b.readUInt32LE(pos + 20) !== 0) return true;
    }
  }
  return false;
}

// ---- Макросы: новые форматы Office (OOXML) и LibreOffice (ODF) — ZIP ----

/**
 * Пределы разбора ZIP. Честный файл до них не доходит: у документа один список типов на несколько килобайт. Файл сверх
 * предела собран, чтобы занять Систему или спрятать макрос среди записей, поэтому закрывается, а не пропускается.
 */
export const ZIP_LIMITS = {
  /** Записей оглавления и заголовков файлов вместе. */
  records: 200_000,
  /** Один список типов после распаковки. */
  typesBytes: 4 * 1024 * 1024,
  /** Все списки типов одного файла вместе. */
  unpackedBytes: 16 * 1024 * 1024,
} as const;

/** Имя длиннее берётся началом и концом: признаки макроса стоят только там. */
const NAME_HALF = 512;

interface ZipEntry {
  readonly name: string;
  /** Где начинаются данные; null — место не разобрано. */
  readonly from: number | null;
  /** Размер по записи: нужен только несжатым данным. */
  readonly size: number;
  readonly method: number;
}

const LOCAL = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const CENTRAL = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

function entryName(b: Buffer, from: number, length: number): string {
  const raw = b.subarray(from, from + length);
  const cut = raw.length <= NAME_HALF * 2 ? raw : Buffer.concat([raw.subarray(0, NAME_HALF), raw.subarray(raw.length - NAME_HALF)]);
  return cut.toString('utf8').replaceAll('\\', '/').replace(/^(?:\.?\/)+/, '').toLowerCase();
}

/**
 * Записи ZIP из оглавления и по заголовкам самих файлов: программы читают разное, а испорченное оглавление Office
 * чинит сам. Лишняя «запись» из сжатых данных не вредит: дальше смотрится только имя.
 */
function* zipEntries(b: Buffer): Generator<ZipEntry> {
  for (let pos = b.indexOf(CENTRAL); pos !== -1; pos = b.indexOf(CENTRAL, pos + 4)) {
    if (pos + 46 > b.length) break;
    const local = b.readUInt32LE(pos + 42);
    const found = local + 30 <= b.length && b.readUInt32LE(local) === 0x04034b50;
    yield {
      name: entryName(b, pos + 46, b.readUInt16LE(pos + 28)),
      from: found ? local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28) : null,
      size: b.readUInt32LE(pos + 20),
      method: b.readUInt16LE(pos + 10),
    };
  }
  for (let pos = b.indexOf(LOCAL); pos !== -1; pos = b.indexOf(LOCAL, pos + 4)) {
    if (pos + 30 > b.length) break;
    const length = b.readUInt16LE(pos + 26);
    // Размер в этом заголовке может быть нулевым: сжатому он не нужен, а у несжатого тогда берётся всё до предела.
    yield {
      name: entryName(b, pos + 30, length),
      from: pos + 30 + length + b.readUInt16LE(pos + 28),
      size: b.readUInt32LE(pos + 18) || ZIP_LIMITS.typesBytes,
      method: b.readUInt16LE(pos + 8),
    };
  }
}

/** Распакованный список типов; null — больше предела. Нечитаемые данные — пустая строка. */
function unpack(b: Buffer, from: number, size: number, method: number): Buffer | null {
  if (method === 0) return size > ZIP_LIMITS.typesBytes ? null : b.subarray(from, from + size);
  try {
    return inflateRawSync(b.subarray(from), { maxOutputLength: ZIP_LIMITS.typesBytes });
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' ? null : Buffer.alloc(0);
  }
}

function xmlText(raw: Buffer): string {
  const text = raw.includes(0) ? raw.toString('latin1').replaceAll('\0', '') : raw.toString('utf8');
  // Буква в XML может быть записана числом (&#118;): для Office это тот же текст.
  return text.replace(/&#(x[0-9a-f]{1,6}|\d{1,7});/gi, (_, n: string) => {
    const code = n[0] === 'x' || n[0] === 'X' ? Number.parseInt(n.slice(1), 16) : Number(n);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** Типы частей OOXML, которые бывают только у документа с макросами. У XLSB «macroEnabled» стоит всегда — не признак. */
const MACRO_TYPES = /vnd\.ms-office\.vbaproject|ms-excel\.(?:intl)?macrosheet|(?<!sheet\.binary\.)macroenabled/i;

function zipThreat(b: Buffer): 'macro' | 'archive' | null {
  let records = 0;
  let unpacked = 0;
  let odf: boolean | null = null;
  // На один список типов ссылается и оглавление, и заголовок файла: разбирается один раз.
  const seen = new Set<string>();
  for (const e of zipEntries(b)) {
    if (++records > ZIP_LIMITS.records) return 'archive';
    const n = e.name;
    if (/(?:^|\/)vbaproject\.bin$/.test(n) || /^xl\/(?:intl)?macrosheets\/./.test(n)) return 'macro';
    // LibreOffice: библиотеки Basic и скрипты; пустые папки не считаются.
    if (/^(?:basic|scripts)\/.*[^/]$/.test(n) && (odf ??= isOdf(b))) return 'macro';
    if (n !== '[content_types].xml' || e.from === null || e.from >= b.length) continue;
    // Сжатому размер из записи не нужен: поток кончается сам, а запись может врать.
    const key = e.method === 0 ? `${e.from}:${e.size}` : `${e.from}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const raw = unpack(b, e.from, e.size, e.method);
    // Нечитаемые данные тоже стоят работы: каждая попытка считается не меньше 64 КБ.
    unpacked += Math.max(raw?.length ?? 0, 64 * 1024);
    if (raw === null || unpacked > ZIP_LIMITS.unpackedBytes) return 'archive';
    if (MACRO_TYPES.test(xmlText(raw))) return 'macro';
  }
  return null;
}

/** Документ ODF: первой записью лежит mimetype без сжатия. */
const isOdf = (b: Buffer): boolean => b.subarray(0, 200).includes('mimetypeapplication/vnd.oasis.opendocument') || b.includes('META-INF/manifest.xml');

/** Что за угроза в файле; null — здесь не найдено (вирус ищет ClamAV). Работа ограничена, но не мгновенна: в сервере — через checkContent. */
export function contentThreat(bytes: Buffer, name: string): ContentThreat | null {
  if (isProgram(bytes) && !namedAsProgram(name)) return 'program';
  if (isOle(bytes)) return oleHasMacros(bytes) ? 'macro' : null;
  // ZIP с чужим началом Office тоже открывает, поэтому первые байты не проверяются — только есть ли внутри записи.
  return bytes.includes(LOCAL) ? zipThreat(bytes) : null;
}

// ---- Отдельный поток ----

const TASK = 'content-threat';
/** Дольше разбор не идёт: файл остаётся непроверенным и пробуется снова. */
export const CONTENT_CHECK_MS = 20_000;

/** contentThreat в отдельном потоке. Срок, остановка и сбой потока — ошибка, а не «чисто». */
export async function checkContent(bytes: Buffer, name: string, signal: AbortSignal, timeoutMs = CONTENT_CHECK_MS): Promise<ContentThreat | null> {
  signal.throwIfAborted();
  const copy = new Uint8Array(bytes);
  // Паролей из окружения сервера потоку не нужно.
  const worker = new Worker(new URL(import.meta.url), { workerData: { task: TASK, bytes: copy, name }, transferList: [copy.buffer], env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 } });
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    return await new Promise<ContentThreat | null>((resolve, reject) => {
      limit.addEventListener('abort', () => reject(new Error(signal.aborted ? 'прервано' : 'разбор файла не уложился в срок')), { once: true });
      worker.once('message', (threat: ContentThreat | null) => resolve(threat));
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('разбор файла прервался')));
    });
  } finally {
    await worker.terminate();
  }
}

const job = workerData as { readonly task?: unknown; readonly bytes: Uint8Array; readonly name: string } | null;
if (!isMainThread && job?.task === TASK) {
  parentPort?.postMessage(contentThreat(Buffer.from(job.bytes.buffer, job.bytes.byteOffset, job.bytes.byteLength), job.name));
}
