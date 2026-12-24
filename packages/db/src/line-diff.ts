// Сравнение двух текстов по строкам (карточка 6.3; Т10.19), для любой вещи с версиями: что убрали и что добавили. Алгоритм Майерса, без зависимостей.

/** Одно место правки: с какой строки нового текста (с единицы), что оттуда убрано и что там появилось. */
export interface LineChange {
  readonly line: number;
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

/** Больше стольких изменённых строк построчно не сравниваются: всё между общими началом и концом — одна замена. */
export const MAX_LINE_EDITS = 1000;

/** Пары совпавших строк по порядку; null — различий больше предела. */
function common(a: readonly string[], b: readonly string[]): [number, number][] | null {
  const max = Math.min(a.length + b.length, MAX_LINE_EDITS);
  // furthest[k + max + 1] — самая дальняя строка a на диагонали k = x − y; trace хранит состояние перед каждым шагом.
  const furthest = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(furthest.slice(max + 1 - d - 1, max + 1 + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const [below, above] = [furthest[max + k] as number, furthest[max + k + 2] as number];
      let x = k === -d || (k !== d && below < above) ? above : below + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      furthest[max + 1 + k] = x;
      if (x >= a.length && y >= b.length) return back(a.length, b.length, trace);
    }
  }
  return null;
}

/** Обратный проход: от конца обоих текстов к началу, по записанным шагам. */
function back(n: number, m: number, trace: readonly Int32Array[]): [number, number][] {
  const pairs: [number, number][] = [];
  let [x, y] = [n, m];
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const before = trace[d] as Int32Array;
    const at = (k: number): number => before[k + d + 1] as number;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const fromX = d === 0 ? 0 : down ? at(k + 1) : at(k - 1);
    const fromY = d === 0 ? 0 : fromX - (down ? k + 1 : k - 1);
    while (x > fromX && y > fromY) {
      x -= 1;
      y -= 1;
      pairs.push([x, y]);
    }
    [x, y] = [fromX, fromY];
  }
  return pairs.reverse();
}

export function lineDiff(before: string, after: string): LineChange[] {
  if (before === after) return [];
  // Пустой текст — ни одной строки, а не одна пустая.
  const [a, b] = [before, after].map((t) => (t === '' ? [] : t.split('\n'))) as [string[], string[]];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const [was, now] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  const out: LineChange[] = [];
  let [x, y] = [0, 0];
  for (const [i, j] of [...(common(was, now) ?? []), [was.length, now.length] as const]) {
    if (i > x || j > y) out.push({ line: head + y + 1, removed: was.slice(x, i), added: now.slice(y, j) });
    [x, y] = [i + 1, j + 1];
  }
  return out;
}
