// Формат сообщения версии 1 (карточка 3.1, схема #183): проверка частей без базы.
import { describe, expect, it } from 'vitest';
import { DEFAULT_PAGE, MAX_PAGE, MAX_PART_TEXT, MAX_PARTS, pageLimit, parseParts } from './chats.js';

describe('формат сообщения, версия 1', () => {
  it('четыре вида частей принимаются как есть', () => {
    const parts = [
      { type: 'text', text: 'a' },
      { type: 'tool-call', id: 'c1', name: 'n', args: { a: [1, 'x', null, { b: true }] } },
      { type: 'tool-result', callId: 'c1', isError: true, parts: [{ type: 'text', text: 'err' }] },
      { type: 'reasoning', text: 'r' },
      { type: 'reasoning', opaque: { provider: 'google', data: 'd' } },
    ];
    expect(parseParts(parts)).toEqual(parts);
    expect(parseParts([])).toEqual([]);
  });

  it.each([
    ['не список', { type: 'text', text: 'a' }],
    ['неизвестный вид', [{ type: 'file', thingId: 'x' }]],
    ['лишнее поле', [{ type: 'text', text: 'a', lang: 'en' }]],
    ['текст не строка', [{ type: 'text', text: 1 }]],
    ['аргументы не объект', [{ type: 'tool-call', id: 'c', name: 'n', args: [1] }]],
    ['пустое имя инструмента', [{ type: 'tool-call', id: 'c', name: '', args: {} }]],
    ['число не конечно', [{ type: 'tool-call', id: 'c', name: 'n', args: { x: Number.NaN } }]],
    ['в результате не текст', [{ type: 'tool-result', callId: 'c', isError: false, parts: [{ type: 'image' }] }]],
    ['isError не булево', [{ type: 'tool-result', callId: 'c', isError: 'no', parts: [] }]],
    ['пустое рассуждение', [{ type: 'reasoning' }]],
    ['чужой поставщик', [{ type: 'reasoning', opaque: { provider: 'x', data: 'd' } }]],
    ['текст больше предела', [{ type: 'text', text: 'a'.repeat(MAX_PART_TEXT + 1) }]],
    ['частей больше предела', Array.from({ length: MAX_PARTS + 1 }, () => ({ type: 'text', text: 'a' }))],
  ])('%s — отказ', (_name, value) => {
    expect(parseParts(value)).toBeNull();
  });
});

describe('размер страницы', () => {
  it.each([
    [undefined, DEFAULT_PAGE],
    [Number.NaN, DEFAULT_PAGE],
    [Number.POSITIVE_INFINITY, DEFAULT_PAGE],
    ['10', DEFAULT_PAGE],
    [0, 1],
    [-5, 1],
    [7.9, 7],
    [10_000, MAX_PAGE],
  ])('%s → %s', (value, expected) => {
    expect(pageLimit(value)).toBe(expected);
  });
});
