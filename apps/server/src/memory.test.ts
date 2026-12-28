// Память чата на сервере (карточка 3.13, #222; договор 7926545440, правки 7926566815): отбор в индекс, строки индекса,
// окно истории и порог сжатия, разбор результата get_record.
import { describe, expect, it } from 'vitest';
import type { IndexCandidate } from '@system/db';
import {
  clipSummary,
  COMPRESS,
  INDEX_LIMITS,
  historyAfter,
  historyFrom,
  overThreshold,
  refreshUpto,
  recordResult,
  renderIndex,
  selectIndex,
  significantWords,
  usedRecord,
  windowStart,
  wordFinder,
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
    name: 'другая форма слова совпадает (3.25), похожее начало — нет',
    message: 'Напомни про бюджета проекта',
    candidates: [cand(1, 'Бюджет'), cand(2, 'Проектирование')],
    expected: [1],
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

describe('прежние чаты в индексе (3.25; Т07.01, Т07.02)', () => {
  const chat = (n: number, title: string, line = '', text?: string): IndexCandidate => ({
    ref: `chat:${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`,
    title,
    line,
    ...(text !== undefined ? { text } : {}),
    at: `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z`,
  });

  it('одно слово в разных формах — украинские, английские, русские; номера и короткие слова — только целиком', () => {
    const sameWord = (a: string, b: string) => {
      const both = [wordFinder(new Set([a]))(b).size, wordFinder(new Set([b]))(a).size];
      expect(both[0]).toBe(both[1]);
      return both[0] === 1;
    };
    const same = [
      ['постачальник', 'постачальника'], ['договір', 'договору'], ['рахунок', 'рахунку'], ['зустріч', 'зустрічі'], ['команда', 'командою'], ['проєкт', 'проєктів'],
      ['supplier', 'suppliers'], ['company', 'companies'], ['invoice', 'invoiced'], ['meeting', 'meetings'],
      ['поставщик', 'поставщике'], ['бюджет', 'бюджета'],
    ];
    for (const [a, b] of same) expect([a, b, sameWord(a ?? '', b ?? '')]).toEqual([a, b, true]);
    const other = [['проект', 'проектирование'], ['deploy', 'deployment'], ['ціна', 'ціни'], ['10000001', '10000002'], ['supply', 'support'], ['компанія', 'команда']];
    for (const [a, b] of other) expect([a, b, sameWord(a ?? '', b ?? '')]).toEqual([a, b, false]);
  });

  it('слово из середины пересказа, другой формой: в индексе строка, где оно нашлось, а не начало', () => {
    const text = ['Планували ремонт офісу.', ...Array.from({ length: 20 }, (_, i) => `- пункт номер ${i}`), `- ${'довгий вступ '.repeat(20)}постачальник меблів — Nordwind, оплата після доставки`].join('\n');
    const [got] = selectIndex('Хто у нас був постачальником?', [chat(1, 'Ремонт', 'Планували ремонт офісу.', text), chat(2, 'a'), chat(3, 'b'), chat(4, 'c')]);
    expect(got?.ref).toBe(chat(1, '').ref);
    expect(got?.line).toMatch(/^….*постачальник меблів — Nordwind/);
    expect([...(got?.line ?? '')].length).toBeLessThanOrEqual(INDEX_LIMITS.line);
  });

  it(`${INDEX_LIMITS.recentChats} последних чата в индексе всегда, совпавшие записи их не вытесняют`, () => {
    const chats = [chat(1, 'Первый'), chat(2, 'Второй'), chat(3, 'Третий'), chat(4, 'Четвёртый')];
    expect(selectIndex('О чём мы говорили?', chats).map((c) => c.title)).toEqual(['Четвёртый', 'Третий', 'Второй']);
    const many = Array.from({ length: 40 }, (_, i) => cand(i + 1, 'Бюджет'));
    const picked = selectIndex('бюджет', [...many, ...chats]);
    expect(picked).toHaveLength(INDEX_LIMITS.entries);
    expect(picked.slice(-3).map((c) => c.title)).toEqual(['Четвёртый', 'Третий', 'Второй']);
  });

  it('Т05.44: от личного чата — только дата: по словам не отбирается, порядок от вопроса не зависит, совпавшие записи не вытесняет', () => {
    const fact = (n: number): IndexCandidate => ({ ref: chat(n, '').ref, title: 'personal chat', line: `2026-12-${String(n).padStart(2, '0')}`, fact: true, at: `2026-12-${String(n).padStart(2, '0')}T00:00:00.000Z` });
    const facts = Array.from({ length: 10 }, (_, i) => fact(i + 1));
    const newest = [...facts].reverse().map((c) => c.ref);
    for (const question of ['Привіт!', 'personal chat 2026-12-01', '']) expect(selectIndex(question, facts).map((c) => c.ref)).toEqual(newest);
    expect(renderIndex([fact(3)])).toContain('- chat:00000003-1111-4111-8111-111111111111 — personal chat — 2026-12-03');
    const picked = selectIndex('бюджет', [...Array.from({ length: 8 }, (_, i) => cand(i + 1, 'Бюджет')), ...facts]);
    expect(picked.map((c) => c.fact === true)).toEqual([...Array<boolean>(8).fill(false), ...Array<boolean>(4).fill(true)]);
  });

  it('длинный вопрос и сотня полных пересказов отбираются быстро', () => {
    const words = (n: number, from: number) => Array.from({ length: n }, (_, i) => `слово${String.fromCharCode(1072 + ((i + from) % 32), 1072 + (((i + from) >> 5) % 32))}`).join(' ');
    const list = Array.from({ length: 100 }, (_, i) => chat(1 + (i % 28), `Чат ${i}`, '', words(900, i)));
    const at = performance.now();
    selectIndex(words(12_000, 7), list.map((c, i) => ({ ...c, ref: `chat:${String(i).padStart(8, '0')}-1111-4111-8111-111111111111` as const })));
    expect(performance.now() - at).toBeLessThan(2_000);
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

  it('пересказ дошёл до конца чата (3.25): окно перед ним остаётся и не сдвигается, пока после него не наберётся своё', () => {
    expect(historyFrom(items(30, 3_000), 10)).toBe(11);
    expect(historyFrom(items(30, 3_000), 30)).toBe(18);
    expect(historyFrom(items(34, 3_000), 30)).toBe(18);
    expect(historyFrom(items(43, 3_000), 30)).toBe(31);
    expect(historyFrom([], 5)).toBe(6);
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
