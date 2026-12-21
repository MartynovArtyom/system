// Отказы поставщиков — закрытый список причин (договор в #184, 7904653327; errorReason в 3.1, #183).
// Наружу идёт только причина: текст поставщика, заголовки и тело ответа не попадают ни в сообщение ошибки, ни в лог —
// в них может оказаться часть запроса.

export const MODEL_ERROR_REASONS = [
  'bad-key',
  'no-funds',
  'model-unavailable',
  'rate-limited',
  'provider-unavailable',
  // Карточка 3.6 (#194): адрес «совместимого» поставщика ведёт во внутреннюю сеть; у человека нет подключений;
  // у основного подключения не выбрана модель по умолчанию.
  'address-refused',
  'no-connection',
  'no-model',
  'other',
] as const;
export type ModelErrorReason = (typeof MODEL_ERROR_REASONS)[number];

export const MODEL_ERROR = 'MODEL_ERROR';

export class ModelError extends Error {
  readonly code = MODEL_ERROR;
  constructor(
    readonly reason: ModelErrorReason,
    /** HTTP-код поставщика, если был: только для разбора, наружу не идёт. */
    readonly status: number | null = null,
  ) {
    super(`поставщик модели: ${reason}`);
  }
}

export function isModelError(err: unknown): err is ModelError {
  return err instanceof ModelError || (err as { code?: unknown } | null)?.code === MODEL_ERROR;
}

/** Общая часть разбора по HTTP-коду, когда тип ошибки поставщика не сказал больше. */
export function reasonByStatus(status: number | undefined): ModelErrorReason {
  if (status === undefined) return 'provider-unavailable';
  if (status === 401 || status === 403) return 'bad-key';
  if (status === 402) return 'no-funds';
  if (status === 404) return 'model-unavailable';
  if (status === 429) return 'rate-limited';
  if (status === 408 || status >= 500) return 'provider-unavailable';
  return 'other';
}

/** Аргументы вызова инструмента: объект JSON; пустая строка — пустой объект; иное — отказ поставщика. */
export function parseArgs(json: string): Record<string, unknown> {
  if (json.trim() === '') return {};
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    throw new ModelError('other');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new ModelError('other');
  return v as Record<string, unknown>;
}
