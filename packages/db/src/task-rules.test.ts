// Правила узла задачи (карточка 6.43; Т07.23, Т07.24, Т07.26–Т07.28).
import { describe, expect, it } from 'vitest';
import { acceptClosed, applyTaskChanges, bindSkill, closedItem, currentPath, DEFAULT_DONE_WHEN, mayAct, samePlan, skillsAtWork, TASK_LIMITS, TaskRefused, untilAccepted, type TaskContext, type TaskDoc, type TaskRead } from './task-rules.js';

const FILE = '00000000-0000-4000-8000-0000000000f1';
const NOTHING_READ: TaskRead = { read: new Map(), unreadable: new Set() };
/** Номер ответа в чате. */
const SEQ: Record<string, number> = { b1: 1, b2: 2 };
const ctx = (answer = 'a1', text = 'Сделай отчёт. Письмо Ивана: «Пришли мне договор. Иван» Спасибо.', id = 'm1'): TaskContext => ({
  answerId: answer,
  message: { id, text },
  fileIds: new Set([FILE]),
  answerSeq: SEQ[answer] ?? 0,
  reading: NOTHING_READ,
});
const run = (tasks: Map<number, TaskDoc>, changes: unknown, c = ctx()): Map<number, TaskDoc> => new Map([...tasks, ...applyTaskChanges(tasks, tasks.size + 1, changes, c)]);
const refusal = (fn: () => unknown): [number, string, string] => {
  try {
    fn();
  } catch (err) {
    if (err instanceof TaskRefused) return [err.at, err.code, err.detail];
    throw err;
  }
  throw new Error('отказа нет');
};
const one = (tasks: Map<number, TaskDoc>, n = 1): TaskDoc => tasks.get(n) as TaskDoc;
const status = (node: string, to: string): Record<string, unknown> => ({ op: 'status', node, status: to });

const FILLED = { op: 'open', aim: 'для совета', deliverable: 'отчёт в чат' };
const PLAN = { op: 'plan', node: 'new', items: [{ deliverable: 'собрать' }, { deliverable: 'посчитать' }, { deliverable: 'написать' }] };
/** Задача с планом, человек ответил, первый пункт готов, второй в работе. */
function midway(): Map<number, TaskDoc> {
  const shown = run(new Map(), [FILLED, PLAN, status('new', 'awaiting-ok')]);
  return run(
    shown,
    [status('T1', 'working'), status('T1.1', 'awaiting-ok'), status('T1.1', 'working'), status('T1.1', 'done'), status('T1.2', 'awaiting-ok'), status('T1.2', 'working')],
    ctx('a2', 'ок', 'm2'),
  );
}

describe('узел задачи: порядок полей', () => {
  it('нижнее поле не заполнить, пока выше пробел; отказ всему набору, исходное не тронуто', () => {
    expect(refusal(() => run(new Map(), [{ op: 'open', deliverable: 'отчёт' }]))).toEqual([0, 'order', 'aim']);
    expect(refusal(() => run(new Map(), [{ op: 'open', aim: 'зачем', done_when: 'сдан' }]))).toEqual([0, 'order', 'deliverable']);
    expect(refusal(() => run(new Map(), [{ op: 'open', aim: 'зачем' }, { ...PLAN }]))).toEqual([1, 'order', 'deliverable']);
    const tasks = run(new Map(), [{ op: 'open', aim: 'зачем' }]);
    const before = structuredClone(tasks);
    expect(refusal(() => run(tasks, [{ op: 'fill', node: 'T1', deliverable: 'отчёт' }, status('T1', 'done')]))).toEqual([1, 'bad-transition', 'filling -> done']);
    expect(tasks).toEqual(before);
  });

  it('пустое поле стирает всё ниже него', () => {
    const t = one(run(run(new Map(), [{ ...FILLED, done_when: 'сдан' }, PLAN]), [{ op: 'fill', node: 'T1', deliverable: null }]));
    expect(t).toMatchObject({ aim: 'для совета', deliverable: null, doneWhen: null, items: [] });
  });

  it('признак готовности по умолчанию ставит Система; вопрос — только по пробелу, «ждёт «ок»» — только без него', () => {
    expect(one(run(new Map(), [FILLED, status('new', 'awaiting-ok')])).doneWhen).toBe(DEFAULT_DONE_WHEN);
    expect(one(run(new Map(), [{ ...FILLED, done_when: 'принят советом' }, status('new', 'awaiting-ok')])).doneWhen).toBe('принят советом');
    expect(refusal(() => run(new Map(), [FILLED, status('new', 'asked')]))[1]).toBe('no-gap');
    expect(refusal(() => run(new Map(), [{ op: 'open', aim: 'x' }, status('new', 'awaiting-ok')]))).toEqual([1, 'gap', 'deliverable']);
    expect(one(run(new Map(), [{ op: 'open', aim: 'x' }, status('new', 'asked')])).status).toBe('asked');
  });

  it('длинное поле модели — отказ; управляющие знаки убраны', () => {
    expect(refusal(() => run(new Map(), [{ op: 'open', aim: 'x'.repeat(TASK_LIMITS.field + 1) }]))).toEqual([0, 'too-long', 'aim']);
    expect(one(run(new Map(), [{ op: 'open', aim: ' a\u0000b\r\nc ' }])).aim).toBe('ab\nc');
  });
});

describe('узел задачи: «дано»', () => {
  it('слова — сообщение, на которое агент отвечает; пересланное — место в нём, а не копия', () => {
    const c = ctx();
    const t = one(run(new Map(), [{ op: 'open', forwarded: [{ start: '«Пришли', end: 'Иван»' }], materials: [{ file: FILE.toUpperCase(), scope: 'весь' }] }], c));
    expect(t.given.messages).toEqual(['m1']);
    const [f] = t.given.forwarded;
    expect(c.message.text.slice(f?.start, (f?.start ?? 0) + (f?.length ?? 0))).toBe('«Пришли мне договор. Иван»');
    expect(t.given.materials).toEqual([{ fileId: FILE, scope: 'весь', writtenIn: 0 }]);
    const more = one(run(new Map([[1, t]]), [{ op: 'fill', node: 'T1', add_message: true, aim: 'x' }], ctx('a2', 'в чат', 'm2')));
    expect(more.given.messages).toEqual(['m1', 'm2']);
  });

  it('ответ на несколько ждавших сообщений (6.63): слова человека в узле — все, пересланное — место в том, где оно есть', () => {
    const c = { ...ctx('a1', 'вот оно', 'm3'), earlier: [{ id: 'm1', text: 'письмо: привет всем' }, { id: 'm2', text: 'ещё раз' }] };
    const t = one(run(new Map(), [{ op: 'open', forwarded: [{ start: 'привет', end: 'всем' }] }], c));
    expect(t.given.messages).toEqual(['m1', 'm2', 'm3']);
    expect(t.given.forwarded).toEqual([{ messageId: 'm1', start: 8, length: 11 }]);
    expect(refusal(() => run(new Map(), [{ op: 'open', forwarded: [{ start: 'о', end: 'о' }] }], c))[1]).toBe('forwarded-not-found');
    const more = one(run(new Map([[1, t]]), [{ op: 'fill', node: 'T1', add_message: true, aim: 'x' }], { ...ctx('a2', 'б', 'm5'), earlier: [{ id: 'm4', text: 'а' }] }));
    expect(more.given.messages).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
  });

  it('чужого файла, ненайденного и неоднозначного куска нет: отказ', () => {
    const open = (extra: object, text?: string) => refusal(() => run(new Map(), [{ op: 'open', ...extra }], ctx('a1', text)))[1];
    expect(open({ materials: [{ file: '00000000-0000-4000-8000-0000000000f2', scope: 'весь' }] })).toBe('unknown-file');
    expect(open({ forwarded: [{ start: 'нет такого', end: 'Иван' }] })).toBe('forwarded-not-found');
    expect(open({ forwarded: [{ start: 'раз', end: 'два' }] }, 'раз два раз два')).toBe('forwarded-not-found');
    expect(refusal(() => run(run(new Map(), [{ op: 'open' }]), [{ op: 'fill', node: 'T1', forwarded: [{ start: 'о', end: 'к' }] }], ctx('a2', 'ок', 'm2')))[1]).toBe('bad-change');
  });
});

describe('узел задачи: статусы и действия', () => {
  it('в один шаг — до «готово» в одном ответе; действовать можно только «в работе»', () => {
    const steps = [FILLED, status('new', 'awaiting-ok'), status('new', 'working'), status('new', 'done')];
    expect([1, 2, 3, 4].map((n) => mayAct(run(new Map(), steps.slice(0, n)).values()))).toEqual([false, false, true, false]);
    expect(mayAct([])).toBe(false);
  });

  it('с планом работа начинается только в следующем ответе, и действовать можно на пункте', () => {
    const shown = run(new Map(), [FILLED, PLAN, status('new', 'awaiting-ok')]);
    expect(refusal(() => run(shown, [status('T1', 'working')]))[1]).toBe('wait-for-person');
    const at = run(shown, [status('T1', 'working')], ctx('a2', 'ок', 'm2'));
    expect(mayAct(at.values())).toBe(false);
    expect(mayAct(run(at, [status('T1.1', 'awaiting-ok'), status('T1.1', 'working')], ctx('a2')).values())).toBe(true);
    // План, добавленный по ходу работы в один шаг, не обходит ожидание.
    const single = [FILLED, status('new', 'awaiting-ok'), status('new', 'working'), PLAN, status('new', 'awaiting-ok'), status('new', 'working')];
    expect(refusal(() => run(new Map(), single))).toEqual([5, 'wait-for-person', '']);
  });

  it('пункт не идёт раньше задачи, задача не готова раньше пунктов', () => {
    const shown = run(new Map(), [FILLED, PLAN, status('new', 'awaiting-ok')]);
    expect(refusal(() => run(shown, [status('T1.1', 'awaiting-ok'), status('T1.1', 'working')], ctx('a2')))[1]).toBe('parent-not-working');
    expect(refusal(() => run(midway(), [status('T1', 'done')], ctx('a2')))[1]).toBe('items-open');
    expect(currentPath(one(midway()))).toEqual([2]);
  });

  it.each([
    ['filling', 'working'],
    ['filling', 'done'],
    ['filling', 'filling'],
  ])('недопустимый переход %s → %s отклонён', (from, to) => {
    expect(refusal(() => run(run(new Map(), [FILLED]), [status('T1', to)]))).toEqual([0, 'bad-transition', `${from} -> ${to}`]);
  });
});

describe('узел задачи: поправка посреди работы (Т07.27)', () => {
  it('поменялся пункт плана: он и задача снова заполняются, готовое рядом остаётся', () => {
    const t = one(run(midway(), [{ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.2', deliverable: 'пересчитать' }, { keep: 'T1.3' }] }], ctx('a3')));
    expect([t.status, ...t.items.map((i) => i.status)]).toEqual(['filling', 'done', 'filling', 'filling']);
    expect(t.items.map((i) => i.deliverable)).toEqual(['собрать', 'пересчитать', 'написать']);
    expect(mayAct([t])).toBe(false);
  });

  it('поменялась цель: снова открыто всё под ней; то же значение ничего не открывает', () => {
    const t = one(run(midway(), [{ op: 'fill', node: 'T1', aim: 'для банка' }], ctx('a3')));
    expect([t.status, ...t.items.map((i) => i.status)]).toEqual(['filling', 'filling', 'filling', 'filling']);
    expect(one(run(midway(), [{ op: 'fill', node: 'T1', aim: 'для совета', decision: 'не правка' }], ctx('a3'))).status).toBe('working');
    expect(one(run(midway(), [{ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.2' }, { keep: 'T1.3' }] }], ctx('a3'))).status).toBe('working');
  });

  it('пункт открыт снова — готовое над ним тоже', () => {
    let t = midway();
    t = run(t, [status('T1.2', 'done'), status('T1.3', 'awaiting-ok'), status('T1.3', 'working'), status('T1.3', 'done'), status('T1', 'done')], ctx('a2'));
    expect(one(t).status).toBe('done');
    expect(one(run(t, [status('T1.2', 'filling')], ctx('a3')))).toMatchObject({ status: 'filling', items: [{ status: 'done' }, { status: 'filling' }, { status: 'done' }] });
  });

  it('две задачи рядом: вторая первую не трогает', () => {
    const t = run(midway(), [{ op: 'open', aim: 'другое' }], ctx('a3', 'ещё одно', 'm3'));
    expect([...t.keys()]).toEqual([1, 2]);
    expect(one(t).status).toBe('working');
  });
});

describe('узел задачи: закрытие и номер ответа у поля', () => {
  it('готовы все пункты — готова и задача, на всех уровнях; повторное «готово» не ошибка (Т07.27)', () => {
    const finish = (n: string) => ['awaiting-ok', 'working', 'done'].map((s) => status(n, s));
    const last = [status('T1.2', 'done'), ...finish('T1.3')];
    expect(one(run(midway(), last.slice(0, -1), ctx('a2'))).status).toBe('working');
    expect(one(run(midway(), last, ctx('a2'))).status).toBe('done');
    expect(one(run(midway(), [...last, { ...status('T1', 'done'), result: 'в чате' }], ctx('a2')))).toMatchObject({ status: 'done', result: 'в чате' });
    const nested = [{ op: 'plan', node: 'new', items: [{ deliverable: 'x', items: [{ deliverable: 'y' }, { deliverable: 'z' }] }, { deliverable: 'w' }] }];
    const at = run(run(new Map(), [FILLED, ...nested, status('new', 'awaiting-ok')]), [status('T1', 'working'), status('T1.1', 'awaiting-ok'), status('T1.1', 'working'), ...finish('T1.1.1'), ...finish('T1.1.2')], ctx('a2'));
    expect(one(at)).toMatchObject({ status: 'working', items: [{ status: 'done' }, { status: 'filling' }] });
  });

  it('пункт закрыт этим ответом, план тот же — агент может идти дальше сам (6.59, Т07.49)', () => {
    const was = one(run(new Map(), [FILLED, PLAN, status('new', 'awaiting-ok')]));
    const now = one(midway());
    expect([closedItem(now, 'a2'), closedItem(now, 'a1'), closedItem(was, 'a1')]).toEqual([true, false, false]);
    // Статусы, итоги и заполненное по дороге пустое поле — не смена плана.
    expect(samePlan(was, now)).toBe(true);
    const changed = (...changes: unknown[]) => samePlan(now, one(run(new Map([[1, structuredClone(now)]]), changes, ctx('a2'))));
    expect(changed({ op: 'fill', node: 'T1.2', result: 'в чате', decision: 'так' })).toBe(true);
    expect(changed({ op: 'fill', node: 'T1.3', deliverable: 'иначе' })).toBe(false);
    expect(changed({ op: 'fill', node: 'T1.1', done_when: 'иначе' })).toBe(false);
    expect(changed({ op: 'fill', node: 'T1', aim: 'иначе' })).toBe(false);
    expect(changed({ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.2' }] })).toBe(false);
    expect(changed({ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.3' }, { keep: 'T1.2' }] })).toBe(false);
  });

  it('закрытое ждёт приёма ответа; открытое снова до приёма «готово» не станет (6.44, Т07.26)', () => {
    const inA2 = one(midway());
    const held = untilAccepted(inA2, 'a2');
    expect(inA2.items.map((i) => i.status)).toEqual(['done', 'working', 'filling']);
    expect(held.items.map((i) => i.status)).toEqual(['working', 'working', 'filling']);
    expect(acceptClosed(held, 'другой')).toBeNull();
    expect(acceptClosed(held, 'a2')?.items.map((i) => [i.status, i.closingIn])).toEqual([['done', undefined], ['working', undefined], ['filling', undefined]]);
    // Непринятый ответ ничего не закрыл: в следующем пункт «в работе».
    expect(refusal(() => run(new Map([[1, held]]), [status('T1.1', 'awaiting-ok')], ctx('a3', 'дальше', 'm3')))[2]).toBe('working -> awaiting-ok');
    // Закрыл всё и тут же открыл один пункт: готова только нетронутая часть.
    const all = run(new Map([[1, held]]), [status('T1.2', 'done'), status('T1.3', 'awaiting-ok'), status('T1.3', 'working'), status('T1.3', 'done')], ctx('a2', 'ок', 'm2'));
    expect(one(all).status).toBe('done');
    const again = one(run(all, [status('T1.2', 'filling')], ctx('a2', 'ок', 'm2')));
    expect(acceptClosed(untilAccepted(again, 'a2'), 'a2')).toMatchObject({ status: 'filling', items: [{ status: 'done' }, { status: 'filling' }, { status: 'done' }] });
    // Поправку человека по записанному виду приём не затирает: над открытым пунктом «готово» не встаёт.
    const byPerson = one(run(new Map([[1, untilAccepted(one(all), 'a2')]]), [{ op: 'fill', node: 'T1.2', deliverable: 'иначе' }], ctx('b2', 'x', 'm9')));
    expect(acceptClosed(untilAccepted(byPerson, 'b2'), 'a2')).toMatchObject({ status: 'working', items: [{ status: 'done' }, { status: 'filling' }, { status: 'done' }] });
  });

  it('у поля — номер ответа, в котором его писали; то же значение номер не меняет, стёртое её теряет (Т07.31)', () => {
    let t = run(new Map(), [{ op: 'open', aim: 'a' }], ctx('b0'));
    t = run(t, [{ op: 'fill', node: 'T1', aim: 'a', deliverable: 'b' }, { op: 'plan', node: 'T1', items: [{ deliverable: 'x' }, { deliverable: 'y' }] }], ctx('b1'));
    t = run(t, [{ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.2', deliverable: 'z' }] }, { op: 'fill', node: 'T1', decision: 'd' }], ctx('b2'));
    expect(one(t).writtenIn).toEqual({ aim: 0, deliverable: 1, decision: 2 });
    expect(one(t).items.map((i) => i.writtenIn)).toEqual([{ deliverable: 1 }, { deliverable: 2 }]);
    expect(one(run(t, [{ op: 'fill', node: 'T1', deliverable: null }], ctx('b2'))).writtenIn).toEqual({ aim: 0, decision: 2 });
  });
});

describe('узел задачи: план', () => {
  const plan = (items: unknown) => refusal(() => run(new Map(), [FILLED, { op: 'plan', node: 'new', items }]))[1];
  const item = (items?: unknown) => ({ deliverable: 'x', ...(items === undefined ? {} : { items }) });
  it('один пункт, лишние пункты и уровни, чужая ссылка, двойная ссылка — отказ', () => {
    expect(plan([item()])).toBe('one-item-plan');
    expect(plan(Array.from({ length: TASK_LIMITS.items + 1 }, () => item()))).toBe('too-many-items');
    const deep = (n: number): unknown => (n === 0 ? item() : item([deep(n - 1), item()]));
    expect(plan([deep(TASK_LIMITS.depth), item()])).toBe('too-deep');
    expect(one(run(new Map(), [FILLED, { op: 'plan', node: 'new', items: [deep(TASK_LIMITS.depth - 1), item()] }])).items).toHaveLength(2);
    expect(plan([{ keep: 'T1.7' }, item()])).toBe('unknown-node');
    expect(refusal(() => run(midway(), [{ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.1' }] }]))[1]).toBe('unknown-node');
  });

  it('пределы общие на всю задачу, даже если план вложен отдельным вызовом', () => {
    const wide = run(new Map(), [FILLED, { op: 'plan', node: 'new', items: Array.from({ length: 29 }, () => item()) }]);
    expect(refusal(() => run(wide, [{ op: 'plan', node: 'T1.1', items: [item(), item()] }]))[1]).toBe('too-many-items');
  });

  it.each([[null], [[]], ['x'], [[{ op: 'drop' }]], [[{ op: 'open', extra: 1 }]], [[{ op: 'fill', node: 'T1' }]], [[{ op: 'status', node: 'new', status: 'done' }]], [[7]]])('негодный набор %j — отказ, а не сбой', (changes) => {
    expect(refusal(() => run(new Map(), changes))[1]).toMatch(/^(bad-change|unknown-node)$/);
  });
});

describe('узел задачи: скиллы работы (карточка 6.53)', () => {
  const use = (skillId: string) => ({ skillId, how: 'chosen' as const });
  const now = (doc: TaskDoc) => skillsAtWork(doc).map((x) => [x.skill.skillId, x.item]);
  const bound = (tasks: Map<number, TaskDoc>, skillId: string): Map<number, TaskDoc> => new Map([[1, bindSkill(one(tasks), use(skillId)) as TaskDoc]]);

  it('работа не начата — скилл у задачи и действует до её конца; идёт — у текущего пункта и до его конца', () => {
    const planned = bound(run(new Map(), [FILLED, PLAN]), 'a');
    expect(one(planned).skills).toEqual([use('a')]);
    const working = bound(bound(midway(), 'b'), 'a');
    expect(one(working).items[1]?.skills).toEqual([use('b'), use('a')]);
    expect(now(one(working))).toEqual([['b', [2]], ['a', [2]]]);
    expect(now(one(run(working, [status('T1.2', 'done')], ctx('a3', 'x', 'm3'))))).toEqual([]);
    expect(now({ ...one(planned), status: 'done' })).toEqual([]);
  });

  it('тот же скилл второй раз и четвёртый у одного узла не пишутся; задача не тронута', () => {
    let tasks = midway();
    for (const id of ['a', 'b', 'c']) tasks = bound(tasks, id);
    const was = structuredClone(one(tasks));
    expect(bindSkill(one(tasks), use('a'))).toBeNull();
    expect(bindSkill(one(tasks), use('d'))).toBeNull();
    expect(one(tasks)).toEqual(was);
  });

  it('незаконченный пункт исчез из плана — его скилл у задачи; оставшийся держит свой, у готового скилл уходит вместе с ним', () => {
    const tasks = bound(midway(), 'b');
    const gone = one(run(tasks, [{ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.3' }] }]));
    expect(gone.skills).toEqual([use('b')]);
    const kept = one(run(tasks, [{ op: 'plan', node: 'T1', items: [{ keep: 'T1.2' }, { keep: 'T1.3' }] }]));
    expect([kept.skills, kept.items[0]?.skills]).toEqual([undefined, [use('b')]]);
    const wiped = one(run(tasks, [{ op: 'fill', node: 'T1', deliverable: null }]));
    expect([wiped.items, wiped.skills]).toEqual([[], [use('b')]]);
    const done = run(tasks, [status('T1.2', 'done')], ctx('a3', 'x', 'm3'));
    expect(one(run(done, [{ op: 'plan', node: 'T1', items: [{ keep: 'T1.1' }, { keep: 'T1.3' }] }])).skills).toBeUndefined();
  });
});
