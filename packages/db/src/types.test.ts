// Тип файла и подтип документа без базы (карточка 5.10; Т16.34, Т16.36; решение #272 7949186165, п. 7).
import { describe, expect, it } from 'vitest';
import { fileTypeOf, firstLine, recognizeSubtype, type Subtype } from './types.js';

const box: Subtype[] = [
  ['report', 'Report', 'Звіт'],
  ['regulation', 'Regulation', 'Регламент'],
  ['procedure', 'Procedure', 'Процедура'],
  ['book', 'Book', 'Книга'],
  ['article', 'Article', 'Стаття'],
].map(([code = '', en = '', uk = '']) => ({ code, names: { en, uk }, builtin: true }));

describe('тип файла', () => {
  it.each([
    ['image/png', 'a.pdf', 'image'],
    ['image/svg+xml', 'a', 'image'],
    ['text/plain', 'a.bin', 'document'],
    ['application/pdf', 'a', 'document'],
    ['application/zip', 'Звіт.DOCX', 'document'],
    ['application/zip', 'архів.zip', 'file'],
    ['application/octet-stream', 'old.doc', 'document'],
    ['application/octet-stream', 'a.docx', 'file'],
    ['video/mp4', 'a.pdf', 'file'],
  ])('%s «%s» — %s', (mime, name, want) => {
    expect(fileTypeOf(mime, name)).toBe(want);
  });
});

describe('подтип документа', () => {
  it.each([
    ['Звіт за квартал.pdf', null, 'report'],
    ['annual_REPORT_2026.pdf', null, 'report'],
    ['report2026.pdf', null, 'report'],
    ['scan.pdf', 'Регламенту роботи складу', 'regulation'],
    ['Статті про ринок.txt', 'Звіт', 'article'],
    // Слово внутри другого слова — не слово.
    ['reporting.pdf', null, null],
    ['bookkeeping.pdf', 'Notebook', null],
    // Два разных подтипа в одном имени — Система не угадывает.
    ['звіт про процедуру.pdf', null, null],
    ['scan.pdf', null, null],
    ['', '', null],
  ])('«%s», первая строка «%s» — %s', (name, line, want) => {
    expect(recognizeSubtype(box, name, line)).toBe(want);
  });

  it('добавленный подтип узнаётся по названию целиком на любом из двух языков; коробочный — по словарю и после переименования', () => {
    const list: Subtype[] = [...box.map((s) => (s.code === 'report' ? { ...s, names: { en: 'Summary', uk: 'Підсумок' } } : s)), { code: 'c1', names: { en: 'Service act', uk: 'Акт робіт' }, builtin: false }];
    expect(recognizeSubtype(list, 'акт робіт №5.pdf', null)).toBe('c1');
    expect(recognizeSubtype(list, 'service-act.pdf', null)).toBe('c1');
    expect(recognizeSubtype(list, 'акт.pdf', null)).toBe(null);
    expect(recognizeSubtype(list, 'звіт.pdf', null)).toBe('report');
  });

  it('первая строка — первая непустая', () => {
    expect(firstLine('\n  \n Звіт \nдалі')?.trim()).toBe('Звіт');
    expect(firstLine('')).toBe('');
  });
});
