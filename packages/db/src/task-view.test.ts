// Узел для экрана и правка человеком (карточка 6.45; Т07.27, Т07.31).
import { describe, expect, it } from 'vitest';
import { applyTaskChanges, DEFAULT_DONE_WHEN, TaskRefused, type TaskContext, type TaskDoc } from './task-rules.js';
import { editedPlaces, EditMalformed, editReason, editToChanges, CLOSED_FIELD, viewTask, withoutClosed, type MaterialFiles, type TaskReader, type TaskView } from './task-view.js';

const [F, P, GONE] = ['f1', 'f2', 'f3'].map((x) => `00000000-0000-4000-8000-0000000000${x}`) as [string, string, string];
const ctx = (answerSeq: number, byPerson = false): TaskContext => ({
  answerId: `a${answerSeq}`,
  message: { id: 'm1', text: 'слова' },
  fileIds: new Set([F, P, GONE]),
  answerSeq,
  reading: { read: new Map([[F, { spans: [[0, 40], [60, 80]], total: 100 }]]), unreadable: new Set() },
  byPerson,
});
const agent = (doc: TaskDoc | null, seq: number, changes: unknown[]): TaskDoc => applyTaskChanges(new Map(doc ? [[1, doc]] : []), doc ? 2 : 1, changes, ctx(seq)).get(1) as TaskDoc;
const edit = (doc: TaskDoc, ...changes: unknown[]): TaskDoc => applyTaskChanges(new Map([[1, doc]]), 2, editToChanges(1, changes), ctx(0, true)).get(1) as TaskDoc;
const status = (node: string, ...to: string[]) => to.map((s) => ({ op: 'status', node, status: s }));
/** Закрыты все ответы с этого номера. */
const from = (n: number): Set<number> => new Set(Array.from({ length: 200 }, (_, i) => n + i));
const OWNER: TaskReader = { owner: true, readsFrom: 1, shut: new Set() };
const FILES: MaterialFiles = new Map([[F, { name: 'a.txt', personal: false }], [P, { name: 'b.txt', personal: true }]]);
const view = (doc: TaskDoc, reader = OWNER): TaskView => viewTask({ number: 1, version: 3, doc, messages: [{ id: 'm1', seq: 1, text: 'слова' }] }, reader, FILES);

/** План из трёх: первый готов, второй в работе. */
function midway(): TaskDoc {
  const shown = agent(null, 2, [
    { op: 'open', aim: 'зачем', deliverable: 'отчёт', materials: [{ file: F, scope: 'весь' }, { file: P, scope: 'глава' }, { file: GONE, scope: 'x' }] },
    { op: 'plan', node: 'new', items: [{ deliverable: 'раз' }, { deliverable: 'два' }, { deliverable: 'три' }] },
    ...status('new', 'awaiting-ok'),
  ]);
  return agent(shown, 4, [...status('T1', 'working'), ...status('T1.1', 'awaiting-ok', 'working', 'done'), { op: 'fill', node: 'T1.1', result: 'в чате' }, ...status('T1.2', 'awaiting-ok', 'working')]);
}
const items = (doc: TaskDoc) => doc.items.map((i) => [i.deliverable, i.status]);
const refused = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof TaskRefused) return `${err.at} ${editReason(err.code)}`;
    if (err instanceof EditMalformed) return `${err.at} malformed ${err.field}`;
    throw err;
  }
  return 'ok';
};

describe('вид узла', () => {
  it('владельцу — всё: текущий пункт, признак по умолчанию отдельно, прочитанное числом, заметки модели нет', () => {
    const doc = agent(midway(), 4, [{ op: 'fill', node: 'T1', decision: 'СЕКРЕТ МОДЕЛИ' }]);
    const v = view(doc);
    expect(v).toMatchObject({ number: 1, version: 3, status: 'working', current: '2', editable: ['aim', 'deliverable', 'doneWhen', 'plan'], aim: 'зачем', deliverable: 'отчёт', doneWhen: null, doneWhenDefault: true, closed: [], byPerson: [] });
    expect(v.items.map((i) => [i.path, i.status, i.doneWhenDefault, i.result])).toEqual([['1', 'done', true, 'в чате'], ['2', 'working', true, null], ['3', 'filling', false, null]]);
    expect(v.given.materials).toEqual([
      { closed: false, fileId: F, name: 'a.txt', scope: 'весь', need: null, read: { done: 60, total: 100 } },
      { closed: false, fileId: P, name: 'b.txt', scope: 'глава', need: null, read: null },
      { closed: false, fileId: GONE, name: null, scope: 'x', need: null, read: null },
    ]);
    expect(JSON.stringify(v)).not.toMatch(/СЕКРЕТ|writtenIn|handed over/);
  });

  it('чужому: поля с номером не раньше границы закрыты, прежние открыты; личный и исчезнувший файл — без имени и id', () => {
    const v = view(midway(), { owner: false, readsFrom: 1, shut: from(4) });
    expect([v.aim, v.deliverable, v.closed, v.editable]).toEqual(['зачем', 'отчёт', [], []]);
    expect(v.items[0]).toMatchObject({ deliverable: 'раз', result: null, closed: ['result'] });
    expect(v.given.materials.map((m) => m.closed)).toEqual([false, true, true]);
    const all = view(midway(), { owner: false, readsFrom: 1, shut: from(2) });
    expect([all.aim, all.deliverable, all.closed]).toEqual([null, null, ['aim', 'deliverable']]);
    expect(all.items.map((i) => i.closed)).toEqual([['deliverable', 'result'], ['deliverable'], ['deliverable']]);
    expect(all.given.materials).toEqual([{ closed: true }, { closed: true }, { closed: true }]);
    expect(JSON.stringify(all)).not.toMatch(/раз|отчёт|зачем|в чате|a\.txt|f1/);
    // Личного в чате нет — открыто всё, кроме личного файла.
    expect(view(midway(), { owner: false, readsFrom: 1, shut: new Set() }).closed).toEqual([]);
  });

  it('закрыт один ответ — закрыто записанное в нём; у спросившего, потерявшего доступ, — тоже, и модели этого не отдают', () => {
    const v = view(midway(), { owner: false, readsFrom: 1, shut: new Set([2]) });
    expect([v.closed, v.items[0]?.closed]).toEqual([['aim', 'deliverable'], ['deliverable']]);
    expect(view(midway(), { ...OWNER, shut: new Set([2]) })).toMatchObject({ aim: null, closed: ['aim', 'deliverable'], editable: ['aim', 'deliverable', 'doneWhen', 'plan'] });
    const kept = withoutClosed(midway(), new Set([2]));
    expect([kept.aim, kept.deliverable, kept.doneWhen, kept.items[0]?.deliverable, kept.items[0]?.result]).toEqual([CLOSED_FIELD, CLOSED_FIELD, DEFAULT_DONE_WHEN, CLOSED_FIELD, midway().items[0]?.result]);
    expect(withoutClosed(midway(), new Set())).toEqual(midway());
    // Закрытые места остаются заполненными: статусы и порядок полей у модели прежние.
    expect([kept.status, kept.items.map((i) => i.status), kept.writtenIn]).toEqual([midway().status, midway().items.map((i) => i.status), midway().writtenIn]);
  });

  it('у поля нет номера и человек его не писал — закрыто', () => {
    const doc = midway();
    doc.writtenIn = {};
    expect(view(doc, { owner: false, readsFrom: 1, shut: from(99) }).closed).toEqual(['aim', 'deliverable']);
  });
});

describe('правка человека', () => {
  it('пункт: он и под ним — «заполняется», соседний готовый остаётся; отмечено рукой человека', () => {
    const doc = edit(midway(), { op: 'set', path: '2', deliverable: 'иначе' });
    expect(items(doc)).toEqual([['раз', 'done'], ['иначе', 'filling'], ['три', 'filling']]);
    expect(view(doc).items[1]?.byPerson).toEqual(['deliverable']);
    // Агент переписал — отметки нет.
    expect(view(agent(doc, 6, [{ op: 'fill', node: 'T1.2', deliverable: 'по-своему' }])).items[1]?.byPerson).toEqual([]);
  });

  it('готовый пункт готовой задачи: снова открыта и задача', () => {
    const done = agent(midway(), 4, [...status('T1.2', 'done'), ...status('T1.3', 'awaiting-ok', 'working', 'done')]);
    expect(done.status).toBe('done');
    const doc = edit(done, { op: 'set', path: '1', deliverable: 'иначе' });
    expect([doc.status, items(doc).map((i) => i[1])]).toEqual(['filling', ['filling', 'done', 'done']]);
  });

  it('план: порядок, новый, убранный, один оставшийся; без отличий — без изменений', () => {
    const doc = edit(midway(), { op: 'plan', path: '', items: [{ keep: '3' }, { keep: '1' }, { deliverable: 'новый' }] });
    expect([doc.status, items(doc), doc.byPerson]).toEqual(['filling', [['три', 'filling'], ['раз', 'done'], ['новый', 'filling']], ['plan']]);
    expect(doc.items[2]?.byPerson).toEqual(['deliverable']);
    expect(items(edit(midway(), { op: 'plan', path: '', items: [{ keep: '1' }] }))).toEqual([['раз', 'done']]);
    expect(edit(midway(), { op: 'plan', path: '', items: [{ keep: '1' }, { keep: '2' }, { keep: '3' }] })).toEqual(midway());
    expect(edit(midway(), { op: 'set', path: '', aim: 'зачем' })).toEqual(midway());
  });
  it('признак готовности: свой и снова по умолчанию', () => {
    const doc = edit(midway(), { op: 'set', path: '', doneWhen: 'подписан' });
    expect([doc.status, view(doc).doneWhen, view(doc).doneWhenDefault]).toEqual(['filling', 'подписан', false]);
    expect(edit(doc, { op: 'set', path: '', doneWhen: null }).doneWhen).toBe(DEFAULT_DONE_WHEN);
  });

  it('правка не открывает закрытое: поле хранит прежний номер; новый пункт человека открыт', () => {
    const doc = edit(midway(), { op: 'set', path: '', deliverable: 'отчёт по личному, поправлен' }, { op: 'plan', path: '', items: [{ keep: '1', deliverable: 'раз!' }, { deliverable: 'мой' }] });
    const v = view(doc, { owner: false, readsFrom: 1, shut: from(2) });
    expect(v.closed).toContain('deliverable');
    expect(v.items.map((i) => [i.deliverable, i.closed.includes('deliverable')])).toEqual([[null, true], ['мой', false]]);
  });

  it('негодное отклонено целиком, причина — словами договора', () => {
    const doc = midway();
    const long = 'я'.repeat(2_001);
    const cases: [unknown[], string][] = [
      [[{ op: 'set', path: '', aim: 'ок' }, { op: 'set', path: '2', deliverable: long }], '1 too-long'],
      [[{ op: 'set', path: '9', deliverable: 'x' }], '0 unknown-item'],
      [[{ op: 'plan', path: '', items: [{ keep: '1' }, { keep: '1' }] }], '0 unknown-item'],
      [[{ op: 'plan', path: '', items: Array.from({ length: 31 }, () => ({ deliverable: 'x' })) }], '0 too-many-items'],
      [[{ op: 'plan', path: '1', items: [{ deliverable: 'a', items: [{ deliverable: 'b', items: [{ deliverable: 'c' }] }] }] }], '0 too-deep'],
      [[{ op: 'set', path: '2', aim: 'x' }], '0 malformed'],
      [[{ op: 'set', path: '', deliverable: '  ' }], '0 malformed'],
      [[{ op: 'set', path: '', deliverable: null }], '0 malformed deliverable'],
      [[{ op: 'set', path: '' }], '0 malformed op'],
      [[{ op: 'set', path: 'T1', aim: 'x' }], '0 malformed path'],
      [[{ op: 'set', path: '', result: 'x' }], '0 malformed result'],
      [[{ op: 'set', path: '', given: 'x' }], '0 malformed given'],
      [[{ op: 'status', path: '', status: 'done' }], '0 malformed op'],
      [[{ op: 'plan', path: '', items: [{ status: 'done', deliverable: 'x' }] }], '0 malformed status'],
      [[{ op: 'plan', path: '', items: [{ keep: '' }] }], '0 malformed keep'],
      [[], '0 malformed changes'],
    ];
    for (const [changes, why] of cases) expect([changes, refused(() => edit(doc, ...changes))]).toEqual([changes, why]);
    const empty = agent(null, 2, [{ op: 'open' }]);
    expect(refused(() => edit(empty, { op: 'set', path: '', deliverable: 'x' }))).toBe('0 order');
  });

  it('изменений в правке не больше 50', () => {
    const many = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ op: 'set', path: '', aim: `зачем ${i + 1}` }));
    expect(edit(midway(), ...many(50)).aim).toBe('зачем 50');
    expect(refused(() => edit(midway(), ...many(51)))).toBe('50 malformed');
  });

  it('в журнал — места без текста', () => {
    expect(editedPlaces(editToChanges(3, [{ op: 'set', path: '2', deliverable: 'СЕКРЕТ', doneWhen: 'x' }, { op: 'plan', path: '', items: [] }]))).toBe('T3.2 deliverable, T3.2 doneWhen, T3 plan');
  });
});
