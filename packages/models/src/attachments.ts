// Картинки и PDF содержимым запроса (карточка 5.4; Т16.12; договор #255 7945481294, решение 7945492734).
// Источники по поставщикам — в договоре. Списка моделей нет: модель без зрения отвечает отказом до начала ответа, и
// вызывающий один раз повторяет запрос без вложений (attachmentsRefused).
import { isModelError } from './errors.js';
import type { Provider } from './types.js';

export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageMime = (typeof IMAGE_MIMES)[number];
export const PDF_MIME = 'application/pdf';
export type AttachmentMime = ImageMime | typeof PDF_MIME;

export function isImageMime(mime: string): mime is ImageMime {
  return (IMAGE_MIMES as readonly string[]).includes(mime);
}

/**
 * Принимает ли поставщик файл этого типа содержимым. За адресом «совместимого» может стоять что угодно — ему файлы не
 * уходят. GIF в списке Google нет.
 */
export function attachable(provider: Provider, mime: string): mime is AttachmentMime {
  if (provider === 'openai-compatible') return false;
  if (mime === PDF_MIME) return true;
  return isImageMime(mime) && !(provider === 'google' && mime === 'image/gif');
}

const REFUSED: ReadonlySet<number> = new Set([400, 413, 422]);

/**
 * Отказ, который мог вызвать сам файл: запрос не принят или слишком велик. Ключ, деньги, модель и частота имеют свои
 * причины, и повтор без вложений их не исправит.
 */
export function attachmentsRefused(err: unknown): boolean {
  return isModelError(err) && err.reason === 'other' && err.status !== null && REFUSED.has(err.status);
}

/** Байты в base64 без копии исходного буфера. */
export function base64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
}
