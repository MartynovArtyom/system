// Тип файла по содержимому (карточка 5.2, договор #250 7944301976, п. 5): заявленному браузером не верим.
// Двоичные — по первым байтам; текст — только если весь файл читается как UTF-8 без нулевых знаков.

const starts = (b: Buffer, sig: readonly number[], at = 0): boolean => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (b: Buffer, text: string, at = 0): boolean => b.length >= at + text.length && b.toString('latin1', at, at + text.length) === text;

export const UNKNOWN_TYPE = 'application/octet-stream';

/** Типы, которые можно показать в браузере; HTML и SVG сюда не входят: они только скачиваются. */
export const VIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);

/** Текстовые типы: их содержимое может уйти модели (Т16.12). */
export const TEXTUAL = new Set(['text/plain', 'text/html', 'image/svg+xml']);

function binaryType(b: Buffer): string | null {
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (ascii(b, 'GIF87a') || ascii(b, 'GIF89a')) return 'image/gif';
  if (ascii(b, 'RIFF') && ascii(b, 'WEBP', 8)) return 'image/webp';
  if (ascii(b, '%PDF-')) return 'application/pdf';
  if (starts(b, [0x50, 0x4b, 0x03, 0x04]) || starts(b, [0x50, 0x4b, 0x05, 0x06])) return 'application/zip';
  if (starts(b, [0x1f, 0x8b])) return 'application/gzip';
  return null;
}

/** Разметка в начале текста: HTML и SVG браузер исполняет, поэтому они не «простой текст». */
function markupType(head: string): string {
  // Впереди могут стоять метка порядка байтов, объявление XML, комментарии и DOCTYPE.
  let t = head.replace(/^\ufeff/, '').trimStart();
  for (let i = 0; i < 20; i += 1) {
    const skip = /^(?:<\?[^>]*\?>|<!--[\s\S]*?-->|<!doctype\s+svg[^>]*>)\s*/i.exec(t);
    if (!skip) break;
    t = t.slice(skip[0].length);
  }
  if (/^<svg[\s>/]/i.test(t)) return 'image/svg+xml';
  if (/^<(?:!doctype\s+html|html|head|body|script|iframe|title|style|meta|link|img|div|p|a|table|h[1-6])[\s>/]/i.test(t)) return 'text/html';
  return 'text/plain';
}

const HEAD = 4096;

/** Определитель: байты подаются по мере чтения, итог — в конце. */
export function typeDetector(): { feed(chunk: Uint8Array): void; type(): string } {
  let head = Buffer.alloc(0);
  let text = '';
  let isText = true;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  return {
    feed(chunk) {
      if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16)]);
      if (!isText) return;
      try {
        const part = decoder.decode(chunk, { stream: true });
        if (part.includes('\0')) isText = false;
        if (text.length < HEAD) text += part.slice(0, HEAD);
      } catch {
        isText = false;
      }
    },
    type() {
      const known = binaryType(head);
      if (known !== null) return known;
      if (isText) {
        try {
          decoder.decode();
        } catch {
          isText = false;
        }
      }
      return isText ? markupType(text) : UNKNOWN_TYPE;
    },
  };
}
