// Учёт прочитанного (карточка 6.44; Т07.28).
import { describe, expect, it } from 'vitest';
import { describeRead, isRead, mergeRead, type FileRead } from './task-reading.js';
import { applyTaskChanges, TaskRefused, type TaskDoc, type TaskRead } from './task-rules.js';

const spans = (total: number, ...s: [number, number][]): FileRead => ({ spans: s, total });

describe('прочитанное из файла', () => {
  it('куски складываются: внахлёст, встык, в любом порядке; целое перекрывает всё', () => {
    expect(mergeRead(spans(100, [50, 100]), spans(100, [0, 20]))).toEqual(spans(100, [0, 20], [50, 100]));
    expect(mergeRead(spans(100, [0, 20], [50, 100]), spans(100, [20, 55]))).toEqual(spans(100, [0, 100]));
    expect(mergeRead(spans(100, [0, 90]), spans(100, [10, 20]))).toEqual(spans(100, [0, 90]));
    expect(mergeRead(spans(100, [0, 1]), { whole: true })).toEqual({ whole: true });
    expect(mergeRead(undefined, undefined)).toBeUndefined();
  });

  it('прочитано — только без дыр в нужном объёме', () => {
    expect(isRead('all', undefined)).toBe(false);
    expect(isRead('all', spans(100, [0, 99]))).toBe(false);
    expect(isRead('all', spans(100, [0, 40], [41, 100]))).toBe(false);
    expect(isRead('all', spans(100, [0, 100]))).toBe(true);
    expect(isRead({ from: 10, to: 30 }, spans(100, [5, 30]))).toBe(true);
    expect(isRead({ from: 10, to: 30 }, spans(100, [11, 30]))).toBe(false);
    expect(isRead({ from: 90, to: 500 }, spans(100, [90, 100]))).toBe(true);
    expect(isRead({ from: 200, to: 300 }, spans(100, [0, 100]))).toBe(false);
    expect(isRead('all', spans(0, [0, 0]))).toBe(true);
    expect(isRead('all', { whole: true })).toBe(true);
  });

  it('объём не назван: сейчас не проверяется, включается одним значением', () => {
    expect(isRead(undefined, undefined, false)).toBe(true);
    expect(isRead(undefined, spans(100, [0, 50]), true)).toBe(false);
    expect(isRead(undefined, spans(100, [0, 100]), true)).toBe(true);
  });

  it('словами', () => {
    expect([undefined, { whole: true } as const, spans(9, [0, 2], [4, 5])].map(describeRead)).toEqual(['nothing read yet', 'read in full', 'read 0-2, 4-5 of 9']);
  });
});

describe('«готово» при недочитанном материале', () => {
  const F = '00000000-0000-4000-8000-0000000000f1';
  const reading = (read?: FileRead, unreadable: string[] = []): TaskRead => ({ read: new Map(read ? [[F, read]] : []), unreadable: new Set(unreadable) });
  const run = (tasks: Map<number, TaskDoc>, changes: unknown, r = reading(), answerId = 'a1', warnOnly = false) =>
    new Map([...tasks, ...applyTaskChanges(tasks, tasks.size + 1, changes, { answerId, message: { id: 'm1', text: 'x' }, fileIds: new Set([F]), answerSeq: 1, reading: r, warnOnly })]);
  const to = (node: string, ...statuses: string[]) => statuses.map((status) => ({ op: 'status', node, status }));
  const open = (extra: object) => ({ op: 'open', materials: [{ file: F, scope: 'весь', ...extra }], aim: 'a', deliverable: 'b' });
  const code = (fn: () => unknown): string => {
    try {
      fn();
    } catch (err) {
      if (err instanceof TaskRefused) return `${err.code}|${err.detail}`;
      throw err;
    }
    return 'ok';
  };

  it('одна задача: не прочитано — отказ, прочитано за два ответа — принято', () => {
    const t = run(new Map(), [open({ whole: true }), ...to('new', 'awaiting-ok', 'working')], reading(spans(100, [0, 50])));
    expect(code(() => run(t, to('T1', 'done')))).toBe(`not-read|file ${F}: read 0-50 of 100`);
    expect(run(t, to('T1', 'done'), reading(spans(100, [50, 100]))).get(1)?.status).toBe('done');
    expect(run(t, to('T1', 'done'), reading({ whole: true })).get(1)?.status).toBe('done');
  });

  it('спрашивает Мастер: недочитанное закрыть не мешает (Т07.61), остальные правила те же', () => {
    const t = run(new Map(), [open({ whole: true }), { op: 'plan', node: 'new', items: [{ deliverable: 'x' }, { deliverable: 'y' }] }, ...to('new', 'awaiting-ok')]);
    const work = run(t, to('T1', 'working'), reading(), 'a2');
    expect(code(() => run(work, to('T1', 'done'), reading(), 'a2', true))).toContain('items-open|');
    expect(run(work, [...to('T1.1', 'awaiting-ok', 'working', 'done'), ...to('T1.2', 'awaiting-ok', 'working', 'done')], reading(), 'a2', true).get(1)?.status).toBe('done');
  });

  it('последний пункт закрывает задачу — та же проверка; не последний — нет', () => {
    const shown = run(new Map(), [open({ whole: true }), { op: 'plan', node: 'new', items: [{ deliverable: 'x' }, { deliverable: 'y' }] }, ...to('new', 'awaiting-ok')]);
    const work = run(shown, [...to('T1', 'working'), ...to('T1.1', 'awaiting-ok', 'working', 'done'), ...to('T1.2', 'awaiting-ok', 'working')], reading(), 'a2');
    expect(code(() => run(work, to('T1.2', 'done'), reading(), 'a2'))).toContain('not-read|');
    expect(run(work, to('T1.2', 'done'), reading({ whole: true }), 'a2').get(1)?.status).toBe('done');
  });

  it('объём не назван или файл не открыть — не проверяется; негодный объём — отказ', () => {
    const all = to('new', 'awaiting-ok', 'working', 'done');
    expect(run(new Map(), [open({}), ...all]).get(1)?.status).toBe('done');
    expect(run(new Map(), [open({ whole: true }), ...all], reading(undefined, [F])).get(1)?.status).toBe('done');
    for (const bad of [{ whole: 'да' }, { from: 1 }, { from: 5, to: 5 }, { from: -1, to: 5 }, { whole: true, from: 0, to: 5 }]) expect(code(() => run(new Map(), [open(bad)]))).toContain('bad-change|');
  });
});
