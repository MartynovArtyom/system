import type { ChatMessage, Forbidden } from '@system/db';
import { describe, expect, it } from 'vitest';
import { closedAnswerLine, closedFileLine, closedParts, hasClosedLine, heldRanges, hidePlace, parseRecall, RECALL, recalledAnswer, summaryHoldsClosed, withoutClosedLines } from './closed-recall.js';

const file = (fileId: string) => ({ type: 'file' as const, fileId, name: 'a.txt', mime: 'text/plain', sizeBytes: 1 });
const m = (seq: number, role: 'person' | 'agent', o: Partial<ChatMessage> = {}) => ({ id: `m${seq}`, seq, role, parts: [], ...o }) as unknown as ChatMessage;
const forbid = (o: Partial<Forbidden>): Forbidden => ({ sources: [], answers: [], opened: [], ...o });
const list = (c: ReturnType<typeof closedParts>) => c && { answers: [...c.answers], files: [...c.files].sort() };

describe('закрытое части читателей: правила (5.27, Т05.46, Т05.50)', () => {
  it('ничего не закрыто — null; закрытый, раскрытый и закрытый самому спросившему ответ — закрыты', () => {
    expect(closedParts(null, [m(1, 'person'), m(2, 'agent')])).toBeNull();
    expect(closedParts(forbid({}), [])).toBeNull();
    expect(list(closedParts(forbid({ answers: [{ id: 'm2', seq: 2, sources: [] }], opened: [{ id: 'm4', seq: 4 }] }), [m(6, 'agent', { closed: true })]))).toEqual({ answers: [[2, 'm2'], [4, 'm4'], [6, 'm6']], files: [] });
  });
  it('файл закрыт сам или вместе с ответом на своё сообщение; файл сообщения, ответ на которое открыт, — нет', () => {
    const page = [m(4, 'agent'), m(3, 'person', { parts: [file('c')] }), m(2, 'agent'), m(1, 'person', { parts: [file('b')] })];
    expect(list(closedParts(forbid({ sources: [{ kind: 'file', id: 'a', title: null }, { kind: 'chat', id: 'x', title: null }], answers: [{ id: 'm2', seq: 2, sources: ['a'] }] }), page))?.files).toEqual(['a', 'b']);
  });
  it('номера в запросе: всё показанное, кроме закрытого', () => {
    const closed = closedParts(forbid({ answers: [2, 5, 6, 9].map((seq) => ({ id: `m${seq}`, seq, sources: [] })) }), []);
    expect(heldRanges(1, 8, closed)).toEqual([[1, 1], [3, 4], [7, 8]]);
    expect(heldRanges(6, 9, closed)).toEqual([[7, 8]]);
    expect(heldRanges(2, 2, closed)).toEqual([]);
    expect(heldRanges(3, 7, null)).toEqual([[3, 7]]);
    expect(heldRanges(undefined, 7, null)).toEqual([]);
  });
  it('пересказ негоден, если закрытый ответ вошёл; не вошедший или более поздний не мешает', () => {
    const closed = closedParts(forbid({ answers: [{ id: 'm4', seq: 4, sources: [] }] }), []);
    expect([[4, []], [4, [4]], [3, []]].map(([uptoSeq, omitted]) => summaryHoldsClosed({ uptoSeq: uptoSeq as number, omitted: omitted as number[] }, closed))).toEqual([true, false, false]);
    expect(summaryHoldsClosed({ uptoSeq: 9, omitted: [] }, null)).toBe(false);
  });
  it('место поля задачи: строка с номером ответа; открытый в этом ответе — само поле; ответ не известен — строка без номера', () => {
    const closed = closedParts(forbid({ answers: [{ id: 'm4', seq: 4, sources: [] }] }), []);
    expect([4, 3].map(hidePlace(closed, new Set()))).toEqual([closedAnswerLine('m4'), null]);
    expect(hidePlace(closed, new Set([4]))(4)).toBeNull();
    expect(hidePlace(closed, new Set())(null)).toMatch(/^\[Closed to some readers: /);
    expect(hidePlace(null, new Set())(null)).toBeNull();
  });
  it('строки: начало по договору, чем открыть; из текста они вычёркиваются целиком', () => {
    expect(closedAnswerLine('m4')).toMatch(/^\[Closed to some readers: answer m4\. .*recall_closed/);
    expect(closedFileLine('f', 'read')).toMatch(/^\[Closed to some readers: file f\. .*read_file/);
    expect(closedFileLine('f', 'recall')).toContain('recall_closed');
    expect(closedFileLine('f', null)).not.toMatch(/recall_closed|read_file/);
    expect(withoutClosedLines(`${closedFileLine('f', 'read')}\n\nслова\n${closedAnswerLine('m')}`)).toBe('слова');
    expect([hasClosedLine(undefined), hasClosedLine('слова'), hasClosedLine(`a\n${closedAnswerLine('m')}`)]).toEqual([false, false, true]);
  });
  it('поля вызова: id — строка, from — целое от 0', () => {
    expect(parseRecall({ id: 'AB' })).toEqual({ id: 'ab', from: 0 });
    expect(parseRecall({ id: 'a', from: 7 })).toEqual({ id: 'a', from: 7 });
    for (const bad of [{}, { id: 5 }, { id: 'a', from: -1 }, { id: 'a', from: 1.5 }, { id: 'a', from: '1' }]) expect(parseRecall(bad)).toBeNull();
  });
  it('ответ отдаётся кусками; в сообщении чата — только какой кусок; пара суррогатов цела, за концом — пусто', () => {
    const long = `${'а'.repeat(RECALL.chars - 1)}😀${'б'.repeat(10)}`;
    const first = recalledAnswer('m', long, 0);
    expect(first.kept).toBe(`Answer m\nCharacters: 0-${RECALL.chars + 1} of ${long.length}`);
    expect(first.text).toBe(`${first.kept}\n\n${long.slice(0, RECALL.chars + 1)}`);
    expect(recalledAnswer('m', long, RECALL.chars).text.endsWith(`\n\n😀${'б'.repeat(10)}`)).toBe(true);
    expect(recalledAnswer('m', 'абв', 99).text).toBe('Answer m\nCharacters: 3-3 of 3\n\n');
  });
});
