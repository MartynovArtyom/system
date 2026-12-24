// Сравнение строк (карточка 6.3): применённые к прежнему тексту изменения дают новый.
import { describe, expect, it } from 'vitest';
import { lineDiff, MAX_LINE_EDITS, type LineChange } from './line-diff.js';

/** Собрать новый текст из прежнего и изменений; заодно проверяет, что убраны именно те строки, что там стояли. */
function apply(before: string, changes: readonly LineChange[]): string {
  const old = before === '' ? [] : before.split('\n');
  const out: string[] = [];
  let x = 0;
  for (const c of changes) {
    while (out.length < c.line - 1) out.push(old[x++] as string);
    expect(old.slice(x, x + c.removed.length)).toEqual(c.removed);
    x += c.removed.length;
    out.push(...c.added);
  }
  return [...out, ...old.slice(x)].join('\n');
}

describe('сравнение строк', () => {
  it('показывает только изменённые места', () => {
    expect(lineDiff('а\nб\nв', 'а\nб\nв')).toEqual([]);
    expect(lineDiff('а\nб\nв\nг', 'а\nБ\nв\nг\nд')).toEqual([
      { line: 2, removed: ['б'], added: ['Б'] },
      { line: 5, removed: [], added: ['д'] },
    ]);
    expect(lineDiff('а\nб\nв', 'а\nв')).toEqual([{ line: 2, removed: ['б'], added: [] }]);
    expect(lineDiff('', 'а')).toEqual([{ line: 1, removed: [], added: ['а'] }]);
    expect(lineDiff('а', '')).toEqual([{ line: 1, removed: ['а'], added: [] }]);
  });

  it('на случайных текстах изменения переводят прежний в новый, и лишнего в них нет', () => {
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const text = (): string => Array.from({ length: 1 + random(30) }, () => 'абвг'[random(4)]).join('\n');
    /** Длина наибольшей общей подпоследовательности — простым перебором таблицы. */
    const lcs = (a: string[], b: string[]): number => {
      let row = new Array<number>(b.length + 1).fill(0);
      for (const x of a) {
        const next = [0];
        b.forEach((y, j) => next.push(x === y ? (row[j] as number) + 1 : Math.max(row[j + 1] as number, next[j] as number)));
        row = next;
      }
      return row[b.length] as number;
    };
    for (let i = 0; i < 2000; i += 1) {
      const [a, b] = [text(), text()];
      const changes = lineDiff(a, b);
      expect(apply(a, changes)).toBe(b);
      const removed = changes.reduce((n, c) => n + c.removed.length, 0);
      expect(removed).toBe(a.split('\n').length - lcs(a.split('\n'), b.split('\n')));
    }
  });

  it('слишком разные тексты — одна замена между общими началом и концом, без долгого счёта', () => {
    const lines = (mark: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${mark}${i}`);
    const [a, b] = [['общее', ...lines('а', 40_000), 'конец'], ['общее', ...lines('б', 40_000), 'конец']];
    const changes = lineDiff(a.join('\n'), b.join('\n'));
    expect(changes.map((c) => [c.line, c.removed.length, c.added.length])).toEqual([[2, 40_000, 40_000]]);
    // Ровно на пределе — ещё построчно.
    const half = MAX_LINE_EDITS / 2;
    const [c, d] = [lines('а', half).flatMap((l) => [l, 'та же']), lines('б', half).flatMap((l) => [l, 'та же'])];
    expect(lineDiff(c.join('\n'), d.join('\n'))).toHaveLength(half);
  });
});
