// Слой моделей (карточка 3.2; Т02.01–03, Т02.19): общий вид запроса и ответа в формате Системы.
// Части сообщения — формат версии 1 из карточки 3.1 (#183): text, tool-call, tool-result, reasoning.
// Адаптер поставщика переводит этот вид в запрос своего API и обратно; история остаётся в формате Системы.

import type { AttachmentMime } from './attachments.js';

/** Поставщики общего вида (адаптеры всех четырёх — карточки 3.2 и 3.6). */
export const PROVIDERS = ['anthropic', 'openai', 'google', 'openai-compatible'] as const;
export type Provider = (typeof PROVIDERS)[number];

export interface TextPart {
  readonly type: 'text';
  readonly text: string;
  /**
   * Текст только этого запроса: в следующем его на этом месте не будет (3.24: индекс памяти в конце последнего
   * сообщения). Читает только адаптер anthropic: метка кэша встаёт перед таким хвостом.
   */
  readonly volatile?: true;
}

export interface ToolCallPart {
  readonly type: 'tool-call';
  /** id вызова у поставщика: внутри чата уникален. */
  readonly id: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface ToolResultPart {
  readonly type: 'tool-result';
  readonly callId: string;
  readonly isError: boolean;
  readonly parts: readonly TextPart[];
}

/** Рассуждение модели. opaque — данные одного поставщика (подпись и т. п.); адаптер другого поставщика часть пропускает. */
export interface ReasoningPart {
  readonly type: 'reasoning';
  readonly text: string;
  readonly opaque?: { readonly provider: Provider; readonly data: string };
}

/**
 * Файл содержимым запроса (карточка 5.4; Т16.12): картинка или PDF в сообщении человека. Живёт только в запросе: в базу
 * не пишется, байты читаются перед отправкой. Что можно отправить поставщику, говорит attachable().
 */
export interface FilePart {
  readonly type: 'file';
  readonly mime: AttachmentMime;
  /** Имя для поставщика. Имя, которое дал человек, стоит в тексте пометки, здесь — нейтральное. */
  readonly name: string;
  readonly data: Uint8Array;
}

export type Part = TextPart | ToolCallPart | ToolResultPart | ReasoningPart | FilePart;

/** Роли сообщений Системы (#183): person — человек, agent — модель, system — указания, tool — результаты инструментов. */
export type Role = 'person' | 'agent' | 'system' | 'tool';

export interface ModelMessage {
  readonly role: Role;
  readonly parts: readonly Part[];
}

/** Инструмент, который модель может вызвать: имя, описание и JSON Schema аргументов. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ModelRequest {
  /** id модели у поставщика. */
  readonly model: string;
  readonly messages: readonly ModelMessage[];
  readonly tools?: readonly ToolSpec[];
  /** Предел ответа в единицах поставщика (токенах). По умолчанию 8192. */
  readonly maxOutputUnits?: number;
  /** Остановка человеком: поток завершается событием stopped с тем, что успело прийти. */
  readonly signal?: AbortSignal;
  /**
   * Метка кэша подсказки (3.12). Сейчас её читает только адаптер anthropic: метка на последнем блоке последнего
   * сообщения, не считая хвоста volatile (3.24), поставщик кэширует весь префикс. Остальные адаптеры поле не читают.
   */
  readonly cache?: boolean;
}

/** Расход по ответу. extra — что поставщик отдал сверх входа и выхода (кеш и т. п.), как есть; ложится в usageExtra (3.1). */
export interface Usage {
  readonly inputUnits: number;
  readonly outputUnits: number;
  readonly extra: Readonly<Record<string, unknown>> | null;
}

/**
 * Почему модель закончила: end — сама, tool-calls — ждёт результатов инструментов, max-units — упёрлась в предел длины,
 * filter — ответ оборвал или не дал фильтр поставщика (3.24).
 */
export type FinishReason = 'end' | 'tool-calls' | 'max-units' | 'filter' | 'other';

export type StreamEvent =
  | { readonly type: 'text-delta'; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly text: string }
  | { readonly type: 'tool-call'; readonly part: ToolCallPart }
  /** Ответ завершён: части в формате Системы, расход, причина. */
  | { readonly type: 'done'; readonly parts: readonly Part[]; readonly usage: Usage; readonly finish: FinishReason }
  /** Остановлено человеком: то, что успело прийти; расход известен частично. */
  | { readonly type: 'stopped'; readonly parts: readonly Part[]; readonly usage: Usage };

export interface ModelInfo {
  readonly id: string;
  readonly name: string;
}

export interface ModelAdapter {
  readonly provider: Provider;
  /** Проверить ключ: успех — ничего, отказ — ModelError с причиной. */
  check(): Promise<void>;
  /** Модели, доступные по ключу, в порядке поставщика (первая нужна Т02.48); для экрана по id раскладывает сервер. */
  listModels(): Promise<readonly ModelInfo[]>;
  /** Потоковый ответ. Отказ поставщика — ModelError (и до первого события, и посреди потока). */
  stream(request: ModelRequest): AsyncIterable<StreamEvent>;
}

/** Подключение для адаптера: ключ уже расшифрован вызывающим и живёт только в памяти. */
export interface ConnectionSecret {
  readonly provider: Provider;
  /** Пустая строка — подключение без ключа, только openai-compatible (3.31): заголовка с ключом в запросе нет. */
  readonly key: string;
  readonly baseUrl?: string | null;
}

export interface AdapterOptions {
  /** fetch для запросов поставщику (в тестах — записанные ответы). */
  readonly fetch?: typeof fetch;
  /** Предел ожидания проверки ключа и списка моделей, мс (по умолчанию 15 с). */
  readonly timeoutMs?: number;
  /** Предел ожидания потокового ответа целиком, мс (по умолчанию 10 мин). */
  readonly streamTimeoutMs?: number;
}
