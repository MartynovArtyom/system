// Память чата на сервере (карточка 3.13, #222; договор 7926545440, правки 7926566815): отбор в индекс, строки индекса,
// окно истории и порог сжатия, разбор результата get_record.
import { describe, expect, it } from 'vitest';
import type { IndexCandidate } from '@system/db';
import {
  clipSummary,
  COMPRESS,
  INDEX_LIMITS,
  historyAfter,
  overThreshold,
  refreshUpto,
  recordResult,
  renderIndex,
  selectIndex,
  significantWords,
  usedRecord,
  windowStart,
  type HistoryItem,
} from './memory.js';

const ref = (n: number): IndexCandidate['ref'] => `thing:${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const cand = (n: number, title: string, line = '', at = '2026-12-01T00:00:00.000Z'): IndexCandidate => ({ ref: ref(n), title, line, at });

/**
 * Размеченный набор Т07.04 («в индекс — только нужное; при сомнении не класть»): сообщение, кандидаты, какие записи
 * должны попасть в индекс. Совпадение — по значимому слову целиком, без поиска по смыслу (договор, п. 3).
 */
const LABELLED: { name: string; message: string; candidates: IndexCandidate[]; expected: number[] }[] = [
  {
    name: 'прямое совпадение по названию',
    message: 'Сколько стоит проект Альфа по смете?',
    candidates: [cand(1, 'Смета проекта Альфа'), cand(2, 'График отпусков')],
    expected: [1],
  },
  {
    name: 'совпадение по строке описания',
    message: 'Когда дедлайн по миграции базы?',
    candidates: [cand(1, 'Заметка', 'дедлайн миграции 15 января'), cand(2, 'Обед', 'пицца по пятницам')],
    expected: [1],
  },
  {
    // Служебные слова — только EN и UK (договор #222; решение тимлида 7935940226).
    name: 'только служебные слова — ничего',
    message: 'Скажи, що це було і коли?',
    candidates: [cand(1, 'Це було колись'), cand(2, 'Що треба знати')],
    expected: [],
  },
  {
    name: 'короткие слова не считаются',
    message: 'Где мой CV и ТЗ?',
    candidates: [cand(1, 'Мой CV'), cand(2, 'ТЗ продукта')],
    expected: [],
  },
  {
    name: 'другая форма слова — при сомнении не класть',
    message: 'Напомни про бюджета проекта',
    candidates: [cand(1, 'Бюджет')],
    expected: [],
  },
  {
    name: 'больше совпавших слов — выше; при равенстве новее первой',
    message: 'договор поставки серверов для Киева',
    candidates: [
      cand(1, 'Договор', '', '2026-12-05T00:00:00.000Z'),
      cand(2, 'Договор поставки серверов', '', '2026-11-01T00:00:00.000Z'),
      cand(3, 'Договор аренды', '', '2026-12-06T00:00:00.000Z'),
    ],
    expected: [2, 3, 1],
  },
  {
    name: 'английский и украинский',
    message: 'What is the quarterly revenue? Який квартальний звіт?',
    candidates: [cand(1, 'Quarterly revenue Q3'), cand(2, 'Квартальний звіт'), cand(3, 'Office plants')],
    expected: [1, 2],
  },
  {
    name: 'регистр и Unicode-нормализация не мешают',
    message: 'ОТЧЁТ по продажам',
    candidates: [cand(1, 'отчёт'.normalize('NFD')), cand(2, 'Продажам и не только')],
    expected: [1, 2],
  },
];

describe('отбор в индекс памяти (Т07.04)', () => {
  for (const c of LABELLED) {
    it(c.name, () => {
      expect(selectIndex(c.message, c.candidates).map((x) => x.ref)).toEqual(c.expected.map(ref));
    });
  }

  it(`не больше ${INDEX_LIMITS.entries} строк и ${INDEX_LIMITS.chars} знаков`, () => {
    const many = Array.from({ length: 40 }, (_, i) => cand(i + 1, `Бюджет ${'з'.repeat(300)}`));
    const picked = selectIndex('бюджет', many);
    expect(picked.length).toBeLessThanOrEqual(INDEX_LIMITS.entries);
    expect(renderIndex(picked).length).toBeLessThanOrEqual(INDEX_LIMITS.chars);
    const short = Array.from({ length: 40 }, (_, i) => cand(i + 1, 'Бюджет'));
    expect(selectIndex('бюджет', short)).toHaveLength(INDEX_LIMITS.entries);
  });

  it('значимые слова: от 4 знаков, без служебных, нижний регистр', () => {
    expect([...significantWords('Який Бюджет у ПРОЕКТА, а?')].sort()).toEqual(['бюджет', 'проекта']);
  });
});

describe('строки индекса', () => {
  it('ссылка, название, описание в одну строку; без текста записи', () => {
    const text = renderIndex([cand(1, 'Смета\nпроекта', 'строка\tописания')]);
    expect(text.split('\n')).toEqual([
      'Records you can fetch with the get_record tool by their id (the first field of a line):',
      `- ${ref(1)} — Смета проекта — строка описания`,
    ]);
    expect(renderIndex([])).toBe('');
  });
});

describe('окно истории и порог сжатия (Т05.06)', () => {
  const items = (n: number, size: number): HistoryItem[] =>
    Array.from({ length: n }, (_, i) => ({ seq: i + 1, role: i % 2 === 0 ? 'person' : 'agent', text: 'x'.repeat(size) }));

  it('порог: знаки, число сообщений или есть ещё страница', () => {
    expect(overThreshold(items(10, 1_000), false)).toBe(false);
    expect(overThreshold(items(30, 3_000), false)).toBe(true);
    expect(overThreshold(items(COMPRESS.thresholdMessages + 1, 1), false)).toBe(true);
    expect(overThreshold(items(2, 1), true)).toBe(true);
  });

  it(`окно: последние сообщения до ${COMPRESS.windowChars} знаков, но не меньше ${COMPRESS.windowMin}`, () => {
    expect(windowStart(items(30, 3_000))).toBe(30 - 13 + 1);
    expect(windowStart(items(30, 10_000))).toBe(30 - COMPRESS.windowMin + 1);
    // Короткие сообщения: в окне не больше windowMax (3.24).
    expect(windowStart(items(230, 100))).toBe(230 - COMPRESS.windowMax + 1);
    expect(windowStart([])).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('готовый пересказ обновляется, когда после него накопился порог и из окна вышло достаточно (3.24)', () => {
    expect(refreshUpto(items(20, 3_000))).toBeNull();
    expect(refreshUpto(items(21, 3_000))).toBe(21 - 13);
    // 11 сообщений по 7 000: порог пройден, но из окна вышло одно — рано; ещё два — пора.
    expect(refreshUpto(items(11, 7_000))).toBeNull();
    expect(refreshUpto(items(13, 7_000))).toBe(3);
    expect(refreshUpto(items(200, 100))).toBeNull();
    expect(refreshUpto(items(201, 100))).toBe(201 - COMPRESS.windowMax);
    expect(refreshUpto([])).toBeNull();
  });

  it('после пересказа — всё до inputChars, больше — только окно (3.24)', () => {
    expect(historyAfter(items(40, 3_000))).toHaveLength(40);
    expect(historyAfter(items(41, 3_000))).toHaveLength(13);
  });

  it('пересказ обрезается по границе знаков', () => {
    expect(clipSummary(`  ${'я'.repeat(COMPRESS.summaryChars + 5)}  `)).toHaveLength(COMPRESS.summaryChars);
    expect(clipSummary('  коротко ')).toBe('коротко');
  });
});

describe('результат get_record', () => {
  it('ссылка и название достаются обратно; чужой текст — нет', () => {
    const text = recordResult({ ref: ref(1), title: 'Смета', text: 'Title: Смета\nKind: note' });
    expect(usedRecord(text)).toEqual({ ref: ref(1), title: 'Смета' });
    expect(usedRecord('record not found')).toBeNull();
    expect(usedRecord('Record: thing:not-a-uuid\nTitle: x')).toBeNull();
  });
});
