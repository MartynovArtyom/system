// Слой моделей (карточка 3.2): общий вид запроса и ответа, адаптеры поставщиков, причины отказов.
import { createAnthropicAdapter } from './anthropic.js';
import { ModelError } from './errors.js';
import { createOpenAIAdapter } from './openai.js';
import type { AdapterOptions, ConnectionSecret, ModelAdapter, Provider } from './types.js';

export * from './types.js';
export { MODEL_ERROR, MODEL_ERROR_REASONS, ModelError, isModelError, type ModelErrorReason } from './errors.js';
export { toAnthropicMessages, anthropicReason } from './anthropic.js';
export { toOpenAIMessages, openaiReason } from './openai.js';

/** Поставщики, чьи адаптеры есть сейчас. google — карточка 3.6; openai-compatible пока только в частной сети (#184 7904862055). */
export const SUPPORTED_PROVIDERS: readonly Provider[] = ['anthropic', 'openai', 'openai-compatible'];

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
    case 'openai-compatible':
      // Адрес обязателен; допустимость адреса (частная сеть числом) проверяет вызывающий до сохранения подключения.
      if (!connection.baseUrl) throw new ModelError('other');
      return createOpenAIAdapter(connection.key, { ...options, baseUrl: connection.baseUrl, provider: 'openai-compatible' });
    default:
      throw new ModelError('other');
  }
}
