// Слой моделей (карточка 3.2): общий вид запроса и ответа, адаптеры поставщиков, причины отказов.
import { createAnthropicAdapter } from './anthropic.js';
import { createGoogleAdapter } from './google.js';
import { ModelError } from './errors.js';
import { createOpenAIAdapter } from './openai.js';
import type { AdapterOptions, ConnectionSecret, ModelAdapter, Provider } from './types.js';

export * from './types.js';
export { IMAGE_MIMES, PDF_MIME, attachable, attachmentsRefused, isImageMime, type AttachmentMime, type ImageMime } from './attachments.js';
export { MODEL_ERROR, MODEL_ERROR_REASONS, ModelError, isModelError, type ModelErrorReason } from './errors.js';
export { toAnthropicMessages, anthropicReason } from './anthropic.js';
export { toOpenAIMessages, openaiReason } from './openai.js';
export { toGoogleContents, googleReason, GOOGLE_BASE_URL } from './google.js';

/** Поставщики, чьи адаптеры есть (google — карточка 3.6). Допустимость адреса openai-compatible проверяет вызывающий. */
export const SUPPORTED_PROVIDERS: readonly Provider[] = ['anthropic', 'openai', 'google', 'openai-compatible'];

export function isSupportedProvider(p: string): p is Provider {
  return (SUPPORTED_PROVIDERS as readonly string[]).includes(p);
}

/** Адаптер для подключения. Ключ уже расшифрован вызывающим; адаптер держит его только в памяти клиента. */
export function createAdapter(connection: ConnectionSecret, options: AdapterOptions = {}): ModelAdapter {
  switch (connection.provider) {
    case 'anthropic':
      return createAnthropicAdapter(connection.key, options);
    case 'openai':
      return createOpenAIAdapter(connection.key, options);
    case 'google':
      return createGoogleAdapter(connection.key, options);
    case 'openai-compatible':
      // Адрес обязателен; допустимость адреса проверяет вызывающий и при сохранении, и в своём fetch при каждом запросе.
      if (!connection.baseUrl) throw new ModelError('other');
      return createOpenAIAdapter(connection.key, { ...options, baseUrl: connection.baseUrl, provider: 'openai-compatible' });
    default:
      throw new ModelError('other');
  }
}
