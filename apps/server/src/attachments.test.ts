// Вложения запроса (карточка 5.4; Т16.12): оценка в знаках, место в тексте, запрос без вложений.
import { describe, expect, it } from 'vitest';
import { attachedIds, attachmentChars, partsWithFiles, withoutAttachments, type AttachmentPart } from './attachments.js';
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
