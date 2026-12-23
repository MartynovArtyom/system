// Прочитанное из материалов задачи (карточка 6.44; Т07.28). Чистые функции: куски складываются от ответа к ответу, «прочитан
// в записанном объёме» считает Система, а не модель. Смещения — как у read_file: единицы строки JavaScript.

/** Что прочитано из файла: ушёл модели содержимым или куски [с, до) из total знаков. */
export type FileRead = { readonly whole: true } | { readonly spans: readonly (readonly [number, number])[]; readonly total: number };

/** Сколько надо прочитать: весь файл или знаки [from, to). */
export type ReadNeed = 'all' | { readonly from: number; readonly to: number };

/**
 * Человек не сказал, сколько читать: считать ли это за «весь файл». Вопрос у владельца (#319); до ответа чтение такого материала
 * не проверяется, а в узле написано, что объём не назван. Включается здесь.
 */
export const UNSTATED_IS_WHOLE: boolean = false;

export function mergeRead(a: FileRead | undefined, b: FileRead | undefined): FileRead | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  if ('whole' in a) return a;
  if ('whole' in b) return b;
  const spans: [number, number][] = [];
  for (const [from, to] of [...a.spans, ...b.spans].sort((x, y) => x[0] - y[0])) {
    const last = spans[spans.length - 1];
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else if (to > from) spans.push([from, to]);
  }
  return { spans, total: b.total };
}

/** Прочитано ли нужное. need нет — объём не назван. */
export function isRead(need: ReadNeed | undefined, read: FileRead | undefined, unstatedIsWhole: boolean = UNSTATED_IS_WHOLE): boolean {
  if (need === undefined && !unstatedIsWhole) return true;
  if (read === undefined) return false;
  if ('whole' in read) return true;
  const range = need === undefined || need === 'all' ? { from: 0, to: read.total } : need;
  const to = Math.min(range.to, read.total);
  // Пустой файл прочитан первым же чтением; кусок целиком за концом файла не прочитать никогда — его надо назвать заново.
  if (range.from >= to) return read.total === 0;
  return read.spans.some(([a, b]) => a <= range.from && b >= to);
}

/** Прочитанное словами: модели и в отказ. */
export function describeRead(read: FileRead | undefined): string {
  if (read === undefined) return 'nothing read yet';
  if ('whole' in read) return 'read in full';
  return `read ${read.spans.length === 0 ? 'nothing' : read.spans.map(([a, b]) => `${a}-${b}`).join(', ')} of ${read.total}`;
}
