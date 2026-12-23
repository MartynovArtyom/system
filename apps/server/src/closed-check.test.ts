import type { ChatMessage, Forbidden } from '@system/db';
import { describe, expect, it } from 'vitest';
import { checkMaterial, retoldRanges, taskRanges, usedIn, withTasks } from './closed-check.js';

const file = (fileId: string) => ({ type: 'file' as const, fileId, name: 'a.txt', mime: 'text/plain', sizeBytes: 1 });
const message = (seq: number, parts: ChatMessage['parts']) => ({ seq, parts }) as ChatMessage;
const forbidden: Forbidden = {
  sources: [{ kind: 'file', id: 'f', title: null }, { kind: 'file', id: 'g', title: null }],
  answers: [{ id: 'm2', seq: 2, sources: ['f'] }, { id: 'm4', seq: 4, sources: ['f', 'g'] }],
  opened: [],
};
const history = [
  { seq: 1, role: 'person' as const, text: 'Код объекта QX-417\n\nпосмотри договор 5512' },
  { seq: 2, role: 'agent' as const, text: 'Аванс 48 300.' },
  { seq: 3, role: 'person' as const, text: 'а срок 90210?' },
  { seq: 4, role: 'agent' as const, text: 'Неустойка 7 125.' },
];
const page = [message(1, [file('f'), { type: 'text', text: 'посмотри договор 5512' }]), message(3, [{ type: 'text', text: 'а срок 90210?' }])];
const ids = (answer: string, summary: { text: string; uptoSeq: number; omitted: number[] } | null = null, asked = 'и что?'): string[] =>
  usedIn(answer, checkMaterial({ forbidden, history, page, asked, summary })).map((s) => s.id);

describe('закрытое из запроса в ответе (5.25, Т05.46)', () => {
  it('совпало с закрытым ответом — его источники; с файлом, который ушёл текстом, — этот файл', () => {
    expect(ids('Аванс был 48 300.')).toEqual(['f']);
    expect(ids('Неустойка 7 125.')).toEqual(['f', 'g']);
    expect(ids('Объект QX-417.')).toEqual(['f']);
  });
  it('слова людей не закрыты: ни рядом с закрытым файлом, ни в новом вопросе', () => {
    expect(ids('Договор 5512, срок 90210.')).toEqual([]);
    expect(ids('Аванс 48 300.', null, 'аванс 48 300 верный?')).toEqual([]);
  });
  it('пересказ с закрытым ответом внутри закрыт, без него — открыт', () => {
    const text = 'Обсудили тариф 61 450.';
    expect(ids('Тариф 61 450.', { text, uptoSeq: 1, omitted: [] })).toEqual([]);
    expect(ids('Тариф 61 450.', { text, uptoSeq: 2, omitted: [] })).toEqual(['f']);
    expect(ids('Тариф 61 450.', { text, uptoSeq: 2, omitted: [2] })).toEqual([]);
  });
  it.each<[number, number[], [number, number][]]>([
    [5, [], [[1, 5]]],
    [5, [2, 5, 9], [[1, 1], [3, 4]]],
    [2, [2, 1], []],
  ])('что вошло в пересказ до %i без %j', (uptoSeq, omitted, ranges) => {
    expect(retoldRanges({ uptoSeq, omitted })).toEqual(ranges);
  });
  it('записанное в задачах закрыто вместе со своим ответом; неизвестно, в каком записано, — как в любом закрытом', () => {
    const used = (seq: number | null): string[] =>
      usedIn('Тариф 61 450.', withTasks(checkMaterial({ forbidden, history, page, asked: 'и что?', summary: null }), [{ seq, text: 'Тариф 61 450.' }])).map((s) => s.id);
    expect([used(1), used(2), used(null)]).toEqual([[], ['f'], ['f', 'g']]);
    expect(taskRanges([{ seq: 4, text: 'a' }, { seq: 2, text: 'b' }, { seq: 4, text: 'c' }])).toEqual([[4, 4], [2, 2]]);
    expect(taskRanges([{ seq: 4, text: 'a' }, { seq: null, text: 'b' }])).toEqual([[1, Number.MAX_SAFE_INTEGER - 1]]);
    expect(taskRanges([])).toEqual([]);
  });
  it('ничего не совпало — пусто', () => {
    expect(ids('Хорошо, сделаю к вечеру.')).toEqual([]);
  });
});
