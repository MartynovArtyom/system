import { describe, expect, it } from 'vitest';
import { CLOSING, closedAnswers, type AnswerRecord, type ClosingRule } from './answer-sources.js';

const by = (id: string, absent = false) => ({ absent, unknown: false, sources: [id] });
const a = (seq: number, held: AnswerRecord['held'], own: AnswerRecord['own'] = null, checking = false): AnswerRecord => ({ seq, held, opened: [], own, checking });
const shown = (x: AnswerRecord, ...opened: [number, number][]): AnswerRecord => ({ ...x, opened });

describe('какие ответы закрыты (5.25, Т05.14, Т05.50)', () => {
  // 2 прочитал закрытое; 4 видел 2; 6 видел только 4; 8 не видел ничего; 10 видел 8.
  const answers = [a(2, [], by('f')), a(4, [[1, 4]]), a(6, [[3, 6]]), a(8, []), a(10, [[7, 9]])];
  it.each<[ClosingRule, number[]]>([
    ['own', [2]],
    ['request', [2, 4]],
    ['chain', [2, 4, 6]],
  ])('правило %s', (rule, seqs) => {
    expect(closedAnswers(answers, [], rule).map((x) => x.seq)).toEqual(seqs);
  });

  it('обычным чатам цепочку включает 5.27', () => {
    expect(CLOSING.shared).toBe('own');
  });

  it.each<ClosingRule>(['own', 'request', 'chain'])('без записи о запросе закрыт после закрытого при любом правиле; до него — нет (%s)', (rule) => {
    expect(closedAnswers([a(1, null), a(3, null), a(5, [])], [{ seq: 2, ...by('f') }], rule).map((x) => x.seq)).toEqual([3]);
  });

  it('граница диапазона: последний номер не входит', () => {
    expect(closedAnswers([a(2, [], by('f')), a(4, [[1, 2]]), a(6, [[2, 3]])], [], 'chain').map((x) => x.seq)).toEqual([2, 6]);
  });

  it('раскрытый в момент запроса ответ не закрывает; прочитанное самим, другой закрытый и скрытая вещь — закрывают (Т05.52)', () => {
    const answers = [
      a(1, [], by('f')),
      a(2, [], by('g')),
      a(3, [], by('h', true)),
      shown(a(4, [[1, 2]]), [1, 2]),
      shown(a(5, [[1, 2]], by('f')), [1, 2]),
      shown(a(6, [[1, 3]]), [1, 2]),
      shown(a(7, [[3, 4]]), [3, 4]),
      a(8, [[1, 2]]),
      a(9, [[4, 5]]),
      shown(a(10, null), [1, 2]),
    ];
    expect(closedAnswers(answers, [{ seq: 1, ...by('f') }], 'chain').map((x) => [x.seq, x.sources])).toEqual([
      [1, ['f']],
      [2, ['g']],
      [3, ['h']],
      [5, ['f']],
      [6, ['g']],
      [7, ['h']],
      [8, ['f']],
      [10, ['f', 'g', 'h']],
    ]);
  });

  it('причины складываются и передаются по цепочке, скрытая вещь — тоже; незаконченная сверка закрывает без причины', () => {
    const got = closedAnswers([a(1, [], by('f')), a(2, [], by('g', true)), a(3, [[1, 3]]), a(4, [], null, true)], [], 'chain');
    expect(got.slice(2)).toEqual([
      { seq: 3, absent: true, unknown: false, sources: ['f', 'g'] },
      { seq: 4, absent: false, unknown: false, sources: [] },
    ]);
  });
});
