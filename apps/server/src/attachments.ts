// Картинки и PDF в запросе к модели (карточка 5.4; Т16.12; договор #255 7945481294, решение 7945492734): пределы, оценка
// в знаках и запрос без вложений, когда поставщик их не принял. Что какой поставщик берёт — attachable (@system/models).
import { MODEL_PROVIDERS, type FilePart, type FileUnread, type FileUnreadReason, type ModelProvider } from '@system/db';
import { attachable, isImageMime, type AttachmentMime, type FilePart as ModelFilePart } from '@system/models';
import { TEXTUAL } from './file-type.js';
import { FILE_ATTACHED, FILE_REFUSED, type RequestPart } from './prompt.js';

/** Пределы исполнителя, общие для всех поставщиков (договор, п. 2), не строки ТЗ. */
export const ATTACH_LIMITS = {
  /** Байтов в одной картинке: в base64 меньше 10 МБ. */
  imageMax: 7 * 1024 * 1024,
  /** Байтов всех вложений одного запроса; он же предел одного PDF. */
  totalMax: 14 * 1024 * 1024,
  /** Вложений в одном запросе. */
  filesMax: 20,
} as const;

/** Вложение запроса: байты для поставщика и id файла — чтобы назвать непринятое. */
export interface AttachmentPart extends ModelFilePart {
  readonly fileId: string;
}

export const fitsAlone = (mime: string, sizeBytes: number): boolean => sizeBytes <= (isImageMime(mime) ? ATTACH_LIMITS.imageMax : ATTACH_LIMITS.totalMax);

/** Что из файлов сообщения вошло в запрос. */
export interface Included {
  readonly texts: ReadonlyMap<string, string>;
  readonly attached: ReadonlyMap<string, AttachmentPart>;
}

/**
 * Файлы сообщения, содержимого которых модель не получила и прочитать не может (5.18, Т16.53). tools — есть ли у неё инструменты
 * чтения: тогда любой текст ей доступен. Решение уже принято в texts и attachments, здесь только его причина.
 */
export function unreadFiles(parts: readonly FilePart[], provider: ModelProvider, tools: boolean, { texts, attached }: Included, textChars: { readonly file: number; readonly total: number }): FileUnread[] {
  // Счёт — как при отборе: файлы сообщения занимают общий предел по порядку, раньше файлов истории.
  let bytes = 0;
  let count = 0;
  let chars = 0;
  const reasonOf = (p: FilePart): FileUnreadReason | null => {
    if (TEXTUAL.has(p.mime)) {
      if (tools) return null;
      // Знаков не больше, чем байтов: такой текст точно вошёл бы, значит, он не прочитался.
      return p.sizeBytes <= Math.min(textChars.file, textChars.total - chars) ? 'unavailable' : 'no-tools';
    }
    if (!attachable(provider, p.mime)) return MODEL_PROVIDERS.some((x) => attachable(x, p.mime)) ? 'kind' : 'kind-any';
    if (!fitsAlone(p.mime, p.sizeBytes)) return 'too-large';
    return count >= ATTACH_LIMITS.filesMax || bytes + p.sizeBytes > ATTACH_LIMITS.totalMax ? 'no-room' : 'unavailable';
  };
  const out: FileUnread[] = [];
  const met = new Set<string>();
  for (const p of parts) {
    if (met.has(p.fileId)) continue;
    met.add(p.fileId);
    const text = texts.get(p.fileId);
    const file = attached.get(p.fileId);
    if (text !== undefined) chars += text.length;
    else if (file !== undefined) {
      bytes += file.data.length;
      count += 1;
    } else {
      const reason = reasonOf(p);
      if (reason !== null) out.push({ fileId: p.fileId, reason });
    }
  }
  return out;
}

/** Имя для поставщика: настоящее уже стоит в пометке, экранированное. */
export const neutralName = (mime: AttachmentMime): string => (isImageMime(mime) ? `image.${mime.slice('image/'.length)}` : 'file.pdf');

// ---- Оценка в знаках (договор, п. 4): порог сжатия и расход, когда поставщик его не отдал. Оценка сверху. ----

const IMAGE_CHARS = 19_000;
const PDF_PAGE_CHARS = 18_000;
const PAGES_MAX = 1_000;
/** Байтов на страницу, когда число страниц из файла не прочесть. */
const PAGE_BYTES = 50 * 1024;

const known = new WeakMap<Uint8Array, number>();

/** Страниц в PDF: наибольший /Count; сжатый или чужой вид — по размеру, от 1 до 100. */
function pdfPages(data: Uint8Array): number {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let pages = 0;
  for (let i = b.indexOf('/Count'); i >= 0; i = b.indexOf('/Count', i + 6)) {
    const m = /^\/Count\s+(\d{1,9})/.exec(b.toString('latin1', i, i + 24));
    if (m) pages = Math.max(pages, Number(m[1]));
  }
  return pages > 0 ? Math.min(pages, PAGES_MAX) : Math.min(100, Math.max(1, Math.ceil(data.byteLength / PAGE_BYTES)));
}

/** Сколько знаков стоит вложение; число страниц одного и того же файла за запрос считается один раз. */
export function attachmentChars(part: ModelFilePart): number {
  if (isImageMime(part.mime)) return IMAGE_CHARS;
  let n = known.get(part.data);
  if (n === undefined) {
    n = pdfPages(part.data) * PDF_PAGE_CHARS;
    known.set(part.data, n);
  }
  return n;
}

// ---- Вложения в тексте сообщения ----

/** Вложение и место в тексте сообщения, сразу после своей пометки. */
export interface PlacedFile {
  readonly at: number;
  readonly part: AttachmentPart;
}

/** Части сообщения: текст, разрезанный вложениями. */
export function partsWithFiles(text: string, files: readonly PlacedFile[]): RequestPart[] {
  const out: RequestPart[] = [];
  let from = 0;
  for (const f of files) {
    if (f.at > from) out.push({ type: 'text', text: text.slice(from, f.at) });
    out.push(f.part);
    from = f.at;
  }
  if (from < text.length) out.push({ type: 'text', text: text.slice(from) });
  return out;
}

export const isAttachment = (p: RequestPart): p is AttachmentPart => p.type === 'file' && 'data' in p;

interface WithParts {
  readonly role: 'person' | 'agent' | 'tool';
  readonly parts: readonly RequestPart[];
}

/** id вложений запроса, без повторов. */
export const attachedIds = (messages: readonly WithParts[]): string[] => [...new Set(messages.flatMap((m) => m.parts.filter(isAttachment).map((p) => p.fileId)))];

/** Тот же запрос без вложений: пометка каждого прямо говорит, что поставщик файл не принял. */
export function withoutAttachments<T extends WithParts>(messages: readonly T[]): T[] {
  return messages.map((m) => {
    if (!m.parts.some(isAttachment)) return m;
    const parts = m.parts.flatMap((p, i): RequestPart[] => {
      if (isAttachment(p)) return [];
      const next = m.parts[i + 1];
      if (p.type !== 'text' || next === undefined || !isAttachment(next) || !p.text.endsWith(FILE_ATTACHED)) return [p];
      return [{ ...p, text: p.text.slice(0, -FILE_ATTACHED.length) + FILE_REFUSED }];
    });
    return { ...m, parts };
  });
}
