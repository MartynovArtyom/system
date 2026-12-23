// Вложения запроса (карточка 5.4; Т16.12): оценка в знаках, место в тексте, запрос без вложений.
import { describe, expect, it } from 'vitest';
import type { FilePart, ModelProvider } from '@system/db';
import { attachedIds, attachmentChars, partsWithFiles, unreadFiles, withoutAttachments, type AttachmentPart } from './attachments.js';
import { historyAfter, overThreshold, windowStart, type HistoryItem } from './memory.js';
import { FILE_ATTACHED, FILE_REFUSED } from './prompt.js';

const pdf = (text: string, size = 0): AttachmentPart => ({ type: 'file', fileId: 'f', mime: 'application/pdf', name: 'file.pdf', data: Buffer.concat([Buffer.from(text), Buffer.alloc(size)]) });

describe('оценка вложения в знаках', () => {
  it('картинка — 19 000; PDF — по наибольшему /Count, не больше 1000 страниц', () => {
    expect(attachmentChars({ type: 'file', mime: 'image/png', name: 'i', data: new Uint8Array(3) })).toBe(19_000);
    expect(attachmentChars(pdf('/Type /Pages /Count 3 ... /Count 12 >> /Count -4'))).toBe(12 * 18_000);
    expect(attachmentChars(pdf('/Count\n7'))).toBe(7 * 18_000);
    expect(attachmentChars(pdf('/Count 999999999'))).toBe(1_000 * 18_000);
  });

  it('число страниц не найдено — страница на каждые 50 КБ, от 1 до 100', () => {
    expect(attachmentChars(pdf('%PDF-'))).toBe(18_000);
    expect(attachmentChars(pdf('/Counter 5', 120 * 1024))).toBe(3 * 18_000);
    expect(attachmentChars(pdf('%PDF-', 9 * 1024 * 1024))).toBe(100 * 18_000);
  });
});

describe('место в тексте и запрос без вложений', () => {
  const a = { ...pdf('a'), fileId: 'a' };
  const b = { ...pdf('b'), fileId: 'b' };
  const one = `[file a]\n${FILE_ATTACHED}`;
  const two = `\n\n[file b]\n${FILE_ATTACHED}`;

  it('вложение стоит сразу после своей пометки; без вложений — одна часть текста', () => {
    const parts = partsWithFiles(`${one}${two}\n\nслова`, [
      { at: one.length, part: a },
      { at: one.length + two.length, part: b },
    ]);
    expect(parts).toEqual([{ type: 'text', text: one }, a, { type: 'text', text: two }, b, { type: 'text', text: '\n\nслова' }]);
    expect(partsWithFiles('слова', [])).toEqual([{ type: 'text', text: 'слова' }]);
    expect(partsWithFiles('', [])).toEqual([]);
  });

  it('без вложений: пометка каждого говорит об отказе, слова человека с тем же текстом не меняются', () => {
    const messages = [
      { role: 'person' as const, parts: partsWithFiles(`${one}\n\n${FILE_ATTACHED}`, [{ at: one.length, part: a }]) },
      { role: 'agent' as const, parts: [{ type: 'text' as const, text: 'ответ' }] },
      { role: 'person' as const, parts: partsWithFiles(two, [{ at: two.length, part: b }]) },
    ];
    expect(attachedIds(messages)).toEqual(['a', 'b']);
    const plain = withoutAttachments(messages);
    expect(attachedIds(plain)).toEqual([]);
    expect(plain[0]?.parts).toEqual([{ type: 'text', text: `[file a]\n${FILE_REFUSED}` }, { type: 'text', text: `\n\n${FILE_ATTACHED}` }]);
    expect(plain[1]).toBe(messages[1]);
    expect(plain[2]?.parts).toEqual([{ type: 'text', text: `\n\n[file b]\n${FILE_REFUSED}` }]);
  });
});

describe('вложения и сжатие', () => {
  const item = (seq: number, filesChars?: number): HistoryItem => ({ seq, role: 'person', text: 'слово', ...(filesChars !== undefined ? { filesChars } : {}) });

  it('входят в порог и окно, но не сдвигают начало истории после пересказа (З10)', () => {
    const list = [item(1, 200_000), ...Array.from({ length: 11 }, (_, i) => item(i + 2))];
    expect(overThreshold(list, false)).toBe(true);
    expect(overThreshold(list.slice(1), false)).toBe(false);
    expect(windowStart(list)).toBe(2);
    expect(historyAfter(list)).toBe(list);
  });
});

describe('чего модель не получила и почему (карточка 5.18, Т16.53, договор #326 7983768417)', () => {
  const MB = 1024 * 1024;
  const file = (fileId: string, mime: string, sizeBytes = 5): FilePart => ({ type: 'file', fileId, name: fileId, mime, sizeBytes });
  const sent = (...ids: [string, number][]) => new Map(ids.map(([id, size]) => [id, { type: 'file', fileId: id, mime: 'image/png', name: 'i', data: new Uint8Array(size) } as AttachmentPart]));
  const why = (parts: FilePart[], { provider = 'anthropic', tools = true, texts = new Map<string, string>(), attached = sent() }: { provider?: ModelProvider; tools?: boolean; texts?: Map<string, string>; attached?: Map<string, AttachmentPart> } = {}) =>
    unreadFiles(parts, provider, tools, { texts, attached }, { file: 100, total: 200 }).map((x) => `${x.fileId}:${x.reason}`);

  it('тип: не берёт этот поставщик — kind, никакой — kind-any', () => {
    expect(why([file('g', 'image/gif'), file('p', 'image/png'), file('z', 'application/zip'), file('u', 'application/octet-stream')], { provider: 'google', attached: sent(['p', 5]) })).toEqual(['g:kind', 'z:kind-any', 'u:kind-any']);
    expect(why([file('p', 'image/png'), file('d', 'application/pdf')], { provider: 'openai-compatible' })).toEqual(['p:kind', 'd:kind']);
  });

  it('размер: больше предела — too-large, не вошёл из-за соседей — no-room, место было — unavailable', () => {
    expect(why([file('a', 'image/png', 7 * MB + 1), file('b', 'application/pdf', 14 * MB + 1)])).toEqual(['a:too-large', 'b:too-large']);
    expect(why([file('a', 'image/png', 7 * MB), file('b', 'application/pdf', 8 * MB)], { attached: sent(['a', 7 * MB]) })).toEqual(['b:no-room']);
    const many = Array.from({ length: 21 }, (_, i) => file(`n${i}`, 'image/png'));
    expect(why(many, { attached: sent(...many.slice(0, 20).map((p): [string, number] => [p.fileId, 5])) })).toEqual(['n20:no-room']);
    // Место занято после него или файлами истории — не причина: он выбирался раньше.
    expect(why([file('a', 'image/png', 7 * MB), file('b', 'application/pdf', 8 * MB)], { attached: sent(['b', 8 * MB], ['old', 6 * MB]) })).toEqual(['a:unavailable']);
  });

  it('текст: с инструментами доступен всегда; без них не вошёл — no-tools, вошёл бы — unavailable', () => {
    const big = file('t', 'text/plain', 101);
    expect(why([big])).toEqual([]);
    expect(why([big], { tools: false })).toEqual(['t:no-tools']);
    expect(why([file('t', 'text/plain', 100)], { tools: false })).toEqual(['t:unavailable']);
    expect(why([file('a', 'text/plain', 100), file('b', 'text/html', 100), file('c', 'text/plain', 1)], { tools: false, texts: new Map([['a', 'x'.repeat(100)], ['b', 'x'.repeat(100)]]) })).toEqual(['c:no-tools']);
  });

  it('вошедшие не названы, повтор файла — один раз', () => {
    expect(why([file('a', 'image/png'), file('z', 'application/zip'), file('z', 'application/zip')], { attached: sent(['a', 5]) })).toEqual(['z:kind-any']);
  });
});
