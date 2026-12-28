// Правила узла задачи (карточка 6.43; Т07.23, Т07.24, Т07.26–Т07.28; решения #315 7980895738 и 7980951000). Чистые
// функции: без базы и часов. Порядок полей и переходы статусов проверяет Система, а не модель (Т07.28): набор изменений
// применяется по порядку и целиком или не применяется вовсе.

import type { SkillWay } from './skill-use.js';
import { describeRead, isRead, mergeRead, type FileRead, type ReadNeed } from './task-reading.js';

export const TASK_STATUSES = ['filling', 'asked', 'awaiting-ok', 'working', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Пределы исполнения (решение 7980895738, п. 6; не строки ТЗ). На слова человека предела нет. */
export const TASK_LIMITS = {
  /** Знаков в поле, которое пишет модель. */
  field: 2_000,
  /** Пунктов плана у задачи, со всеми вложенными. */
  items: 30,
  /** Уровней пунктов под задачей. */
  depth: 3,
  /** Скиллов у задачи или одного пункта (6.53). */
  skills: 3,
  /** Изменений в одном вызове, материалов и пересланных кусков у задачи. */
  changes: 50,
  materials: 50,
  forwarded: 50,
} as const;

/** Признак готовности, когда человек его не назвал (Т07.23). */
export const DEFAULT_DONE_WHEN = 'handed over in the stated form';

/** Пересланное внутри сообщения человека: место в тексте, а не копия (решение 7980895738, п. 4 и 6). */
export interface TaskForwarded {
  readonly messageId: string;
  readonly start: number;
  readonly length: number;
}

export interface TaskMaterial {
  readonly fileId: string;
  /** Объём, который надо прочитать, словами. */
  readonly scope: string;
  /** Номер ответа, в котором записано, как writtenIn у полей. */
  readonly writtenIn: number;
  /** Объём, который Система может проверить (6.44); нет — человек не сказал, сколько читать. */
  readonly need?: ReadNeed;
  /** Прочитанное копится от ответа к ответу (Т07.28). */
  readonly read?: FileRead;
}

export interface TaskGiven {
  /** Сообщения со словами человека; текст подставляет Система. */
  readonly messages: readonly string[];
  readonly forwarded: readonly TaskForwarded[];
  readonly materials: readonly TaskMaterial[];
}

/** Поля, которые пишет модель. */
export type TaskField = 'aim' | 'deliverable' | 'doneWhen' | 'result' | 'decision';

/** Что в узле мог поправить человек: поле или план. */
export type PersonField = TaskField | 'plan';

/** Общее у задачи и пункта. У пункта «дано» и «зачем» — от родителя (Т07.26). */
interface NodeFields {
  status: TaskStatus;
  deliverable: string | null;
  doneWhen: string | null;
  /** Где лежит отданное. */
  result: string | null;
  /** Решение модели там, где Система без понимания смысла не проверит (Т07.28). */
  decision: string | null;
  /** У заполненного поля — номер (seq) ответа агента, в котором оно записано. По нему решают, на что поле могло опереться, — тем же правилом, что у самих ответов (Т07.31, Т05.33). */
  writtenIn: Partial<Record<TaskField, number>>;
  /** Ответ, в котором модель закрыла узел. В базе он «в работе», пока Система не приняла этот ответ (6.44, Т07.26). */
  closingIn?: string;
  /** Что человек поправил руками (6.45, Т07.31); агент переписал поле — его здесь больше нет. */
  byPerson?: PersonField[];
  /** Скиллы, взятые для этого узла (6.53, Т07.14): Система ставит их в каждый ответ, пока узел не готов. */
  skills?: NodeSkill[];
  items: TaskItem[];
}

export interface NodeSkill {
  readonly skillId: string;
  readonly how: SkillWay;
}

export type TaskItem = NodeFields;

export interface TaskDoc extends NodeFields {
  given: { messages: string[]; forwarded: TaskForwarded[]; materials: TaskMaterial[] };
  aim: string | null;
  /** Ответ агента, в котором задача последний раз встала в «ждёт «ок»»: работа по плану — только после ответа человека (Т07.25). */
  awaitingIn: string | null;
  /** Номер последнего сообщения чата в миг последней правки человеком (6.45): пока он не написал новое, агент ждёт (Т07.48). */
  editedAfter?: number;
}

export type TaskRefusal =
  | 'bad-change'
  | 'unknown-node'
  | 'too-long'
  | 'order'
  | 'no-gap'
  | 'gap'
  | 'bad-transition'
  | 'wait-for-person'
  | 'parent-not-working'
  | 'items-open'
  | 'one-item-plan'
  | 'too-many-items'
  | 'too-deep'
  | 'unknown-file'
  | 'forwarded-not-found'
  | 'not-read'
  | 'too-many';

/** Отказ всему набору: какое изменение (с 0), что не так и где. */
export class TaskRefused extends Error {
  readonly at: number;
  readonly code: TaskRefusal;
  readonly detail: string;
  /** Место пункта в присланных items (с 0 на каждом уровне): какой именно не подошёл. */
  readonly item: readonly number[] | undefined;
  constructor(at: number, code: TaskRefusal, detail = '', item?: readonly number[]) {
    super(`изменение ${at}: ${code}${detail === '' ? '' : ` (${detail})`}`);
    this.name = 'TaskRefused';
    this.at = at;
    this.code = code;
    this.detail = detail;
    this.item = item;
  }
}

/** Чтение файлов, известное Системе (6.44). */
export interface TaskRead {
  /** Файл → прочитанное в этом чате: содержимым в запросе или кусками инструмента. */
  readonly read: ReadonlyMap<string, FileRead>;
  /** Файлы, которые этой модели не открыть никак: не текст и содержимым не ушли. Ждать их чтения нельзя. */
  readonly unreadable: ReadonlySet<string>;
}

/** Записанное моделью в узле: в каком ответе (null — не известно) и что. Слова, вписанные человеком, и текст по умолчанию — не её. */
export interface TaskWriting {
  readonly seq: number | null;
  readonly text: string;
}

export function writingsOf(doc: TaskDoc): TaskWriting[] {
  const of = (node: TaskItem | TaskDoc): TaskWriting[] => [
    ...(['aim', 'deliverable', 'doneWhen', 'result', 'decision'] as const).flatMap((f): TaskWriting[] => {
      const text = (node as Partial<TaskDoc>)[f] ?? null;
      const seq = node.writtenIn[f];
      if (text === null || (f === 'doneWhen' && text === DEFAULT_DONE_WHEN) || (seq === undefined && (node.byPerson ?? []).includes(f))) return [];
      return [{ seq: seq ?? null, text }];
    }),
    ...node.items.flatMap(of),
  ];
  return [...of(doc), ...doc.given.materials.map((m) => ({ seq: m.writtenIn, text: m.scope }))];
}

/** Материалы, не прочитанные в записанном объёме. */
export const unreadMaterials = (doc: TaskDoc, reading: TaskRead): TaskMaterial[] =>
  withRead(doc.given.materials, reading).filter((m) => !reading.unreadable.has(m.fileId) && !isRead(m.need, m.read));

/** Материалы вместе с прочитанным; новое не добавилось — те же объекты. */
export const withRead = (materials: readonly TaskMaterial[], reading: TaskRead): TaskMaterial[] =>
  materials.map((m) => {
    const read = mergeRead(m.read, reading.read.get(m.fileId));
    return read === undefined || JSON.stringify(read) === JSON.stringify(m.read) ? m : { ...m, read };
  });

/** Что известно Системе о вызове: из него модель ничего не придумывает. */
export interface TaskContext {
  /** Ответ агента, в котором идёт вызов. */
  readonly answerId: string;
  /** Сообщение человека, на которое агент отвечает, и его текст. */
  readonly message: { readonly id: string; readonly text: string };
  /** Сообщения, на которые дан тот же ответ (6.63): слова человека в узле — все. */
  readonly earlier?: readonly { readonly id: string; readonly text: string }[];
  /** Файлы этого чата, которые человек открывает. */
  readonly fileIds: ReadonlySet<string>;
  /** Номер этого ответа в чате. */
  readonly answerSeq: number;
  readonly reading: TaskRead;
  /** Правит человек, а не модель (6.45). */
  readonly byPerson?: boolean;
  /** Недочитанный материал не мешает закрыть задачу (Т07.61). */
  readonly warnOnly?: boolean;
}

const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  filling: ['asked', 'awaiting-ok'],
  asked: ['filling'],
  'awaiting-ok': ['working', 'filling'],
  working: ['done', 'filling'],
  done: ['filling'],
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Все узлы под этим, без него. */
function* below(node: NodeFields): Generator<TaskItem> {
  for (const item of node.items) {
    yield item;
    yield* below(item);
  }
}

/** Записать скилл узлу; есть или места нет — false. */
function addSkill(node: NodeFields, skill: NodeSkill): boolean {
  const had = node.skills ?? [];
  if (had.length >= TASK_LIMITS.skills || had.some((s) => s.skillId === skill.skillId)) return false;
  node.skills = [...had, skill];
  return true;
}

/**
 * Привязать взятый скилл (6.53): работа идёт — к текущему пункту, ещё не началась — ко всей задаче: какой пункт им
 * закроют, пока неизвестно. null — менять нечего.
 */
export function bindSkill(doc: TaskDoc, skill: NodeSkill): TaskDoc | null {
  const next = structuredClone(doc);
  const path = next.status === 'working' ? currentPath(next) : [];
  let node: NodeFields = next;
  for (const n of path) node = node.items[n - 1] as TaskItem;
  return addSkill(node, skill) ? next : null;
}

/** Скиллы, действующие сейчас: задачи и пунктов на пути к текущему. Готово — больше не ставятся. */
export function skillsAtWork(doc: TaskDoc): { readonly skill: NodeSkill; readonly item: readonly number[] }[] {
  if (doc.status === 'done') return [];
  const out = (doc.skills ?? []).map((skill) => ({ skill, item: [] as number[] }));
  let node: NodeFields = doc;
  const path = currentPath(doc);
  path.forEach((n, i) => {
    node = node.items[n - 1] as TaskItem;
    for (const skill of node.skills ?? []) if (!out.some((x) => x.skill.skillId === skill.skillId)) out.push({ skill, item: path.slice(0, i + 1) });
  });
  return out;
}

const depthOf = (node: NodeFields): number => (node.items.length === 0 ? 0 : 1 + Math.max(...node.items.map(depthOf)));

/** Задача, какой её видит сама модель внутри ответа: закрытое в нём уже «готово». */
export function duringAnswer(doc: TaskDoc, answerId: string): TaskDoc {
  const seen = structuredClone(doc);
  for (const node of [seen, ...below(seen)]) if (node.status === 'working' && node.closingIn === answerId) node.status = 'done';
  return seen;
}

/** Обратно для записи: закрытое в этом ответе ждёт проверки, у открытого снова отметки нет. */
export function untilAccepted(doc: TaskDoc, answerId: string): TaskDoc {
  const held = structuredClone(doc);
  for (const node of [held, ...below(held)]) {
    if (node.closingIn === undefined) continue;
    if (node.status === 'done') node.status = 'working';
    else if (node.status !== 'working' || node.closingIn === answerId) delete node.closingIn;
  }
  return held;
}

/** Ответ принят: закрытое в нём — «готово». Над незаконченным пунктом «готово» не встаёт. null — закрывать нечего. */
export function acceptClosed(doc: TaskDoc, answerId: string): TaskDoc | null {
  const next = structuredClone(doc);
  let changed = false;
  const visit = (node: NodeFields): void => {
    node.items.forEach(visit);
    if (node.closingIn !== answerId) return;
    if (node.status === 'working' && node.items.every((i) => i.status === 'done')) node.status = 'done';
    delete node.closingIn;
    changed = true;
  };
  visit(next);
  return changed ? next : null;
}

/** Закрыла ли модель в этом ответе хотя бы один пункт плана (6.59). */
export const closedItem = (doc: TaskDoc, answerId: string): boolean => [...below(doc)].some((n) => n.closingIn === answerId && n.status === 'done');

/** Сколько пунктов плана готово (6.59). */
export const doneItems = (doc: NodeFields): number => [...below(doc)].filter((n) => n.status === 'done').length;

type Planned = Pick<NodeFields, 'deliverable' | 'doneWhen'> & { readonly aim?: string | null; readonly items: readonly Planned[] };

/** План тот же (6.59, Т07.48): пункты и записанное в них прежние. Пустое поле, которое агент заполнил по дороге, — не смена плана. */
export function samePlan(was: Planned, is: Planned): boolean {
  const kept = (a: string | null | undefined, b: string | null | undefined): boolean => a === null || a === undefined || a === b;
  return kept(was.aim, is.aim) && kept(was.deliverable, is.deliverable) && kept(was.doneWhen, is.doneWhen) && was.items.length === is.items.length && was.items.every((x, i) => samePlan(x, is.items[i] as Planned));
}

/** Номер задачи и путь к пункту: T3, T3.2, T3.2.1. */
export function parseTaskRef(v: unknown): { number: number; path: number[] } | null {
  if (typeof v !== 'string') return null;
  const m = /^T([1-9]\d{0,8})((?:\.[1-9]\d{0,2})*)$/i.exec(v.trim());
  if (!m) return null;
  return { number: Number(m[1]), path: (m[2] as string).split('.').slice(1).map(Number) };
}

/** Номера уже существующих задач, которые называет набор; не разобрать — пропуск, откажет само применение. */
export function namedTasks(changes: unknown): number[] {
  if (!Array.isArray(changes)) return [];
  const refs = changes.flatMap((c) => {
    const ref = isObject(c) ? parseTaskRef(c['node']) : null;
    return ref ? [ref.number] : [];
  });
  return [...new Set(refs)];
}

/** Объём материала из вызова: весь файл, знаки [from, to) или не назван (undefined); негодный — null. */
function needOf(m: Record<string, unknown>): ReadNeed | undefined | null {
  const { whole, from, to } = m;
  if (whole !== undefined && typeof whole !== 'boolean') return null;
  if (from === undefined && to === undefined) return whole === true ? 'all' : undefined;
  if (whole === true || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || (from as number) < 0 || (to as number) <= (from as number)) return null;
  return { from: from as number, to: to as number };
}

/** Можно ли агенту создавать, менять и отправлять (Т07.28): задача «в работе», а при плане — и пункт, до которого дошли. */
export function mayAct(docs: Iterable<TaskDoc>): boolean {
  const busy = (n: NodeFields): boolean => n.status === 'working' && (n.items.length === 0 || n.items.some(busy));
  for (const d of docs) if (busy(d)) return true;
  return false;
}

/** Текущий пункт (Т07.22): путь к первому незаконченному; плана нет или всё готово — пусто. */
export function currentPath(doc: TaskDoc): number[] {
  const path: number[] = [];
  let node: NodeFields = doc;
  for (;;) {
    const working = node.items.findIndex((i) => i.status === 'working');
    const i = working >= 0 ? working : node.items.findIndex((x) => x.status !== 'done');
    if (i < 0) return path;
    path.push(i + 1);
    node = node.items[i] as TaskItem;
  }
}

/**
 * Применить изменения по порядку. tasks — задачи чата по номеру (не меняются), nextNumber — номер новой. Возвращает только
 * задетые. Отказ любому изменению — TaskRefused, и ничего не применено.
 */
export function applyTaskChanges(tasks: ReadonlyMap<number, TaskDoc>, nextNumber: number, raw: unknown, ctx: TaskContext): Map<number, TaskDoc> {
  if (!Array.isArray(raw) || raw.length === 0) throw new TaskRefused(0, 'bad-change', 'changes');
  if (raw.length > TASK_LIMITS.changes) throw new TaskRefused(TASK_LIMITS.changes, 'too-many', 'changes');
  const work = new Map<number, TaskDoc>();
  let opened: number | null = null;

  for (const [at, change] of raw.entries()) {
    let place: readonly number[] | undefined;
    const refuse = (code: TaskRefusal, detail = ''): never => {
      throw new TaskRefused(at, code, detail, place);
    };
    if (!isObject(change)) return refuse('bad-change');
    const only = (keys: readonly string[]): void => {
      for (const k of Object.keys(change)) if (k !== 'op' && !keys.includes(k)) refuse('bad-change', k);
    };
    const text = (v: unknown, field: string): string => {
      if (typeof v !== 'string') return refuse('bad-change', field);
      const clean = [...v.replace(/\r\n?/g, '\n')].filter((c) => c === '\n' || c === '\t' || (c >= ' ' && c !== '\u007f')).join('').trim();
      if (clean === '') return refuse('bad-change', field);
      return clean.length > TASK_LIMITS.field ? refuse('too-long', field) : clean;
    };

    /** Узел по ссылке модели; new — задача, открытая в этом же вызове. */
    const find = (v: unknown): { doc: TaskDoc; chain: NodeFields[] } => {
      const ref = v === 'new' && opened !== null ? { number: opened, path: [] } : parseTaskRef(v);
      const kept = ref === null ? undefined : (work.get(ref.number) ?? tasks.get(ref.number));
      if (ref === null || kept === undefined) return refuse('unknown-node', typeof v === 'string' ? v.slice(0, 40) : '');
      const doc = work.get(ref.number) ?? duringAnswer(kept, ctx.answerId);
      doc.given.materials = withRead(doc.given.materials, ctx.reading);
      work.set(ref.number, doc);
      const chain: NodeFields[] = [doc];
      for (const n of ref.path) {
        const next = (chain[chain.length - 1] as NodeFields).items[n - 1];
        if (next === undefined) return refuse('unknown-node', String(v).slice(0, 40));
        chain.push(next);
      }
      return { doc, chain };
    };

    /** Пункты исчезли из плана: скиллы незаконченных переходят к задаче (6.53). */
    const keepSkills = (doc: TaskDoc, before: readonly TaskItem[]): void => {
      const left = new Set(below(doc));
      for (const item of before) if (!left.has(item) && item.status !== 'done') for (const skill of item.skills ?? []) addSkill(doc, skill);
    };

    /** Узел снова заполняется; законченное выше него тоже: готово только то, где готовы все пункты (Т07.26, Т07.27). */
    const reopen = (chain: readonly NodeFields[]): void => {
      const node = chain[chain.length - 1] as NodeFields;
      node.status = 'filling';
      for (const up of chain.slice(0, -1)) if (up.status === 'done') up.status = 'filling';
    };

    const answered = [...(ctx.earlier ?? []), ctx.message];

    /** Пересланное и материалы дописываются; слова — только из сообщений, на которые агент отвечает. */
    const addGiven = (doc: TaskDoc): void => {
      if (change['forwarded'] !== undefined) {
        if (!Array.isArray(change['forwarded'])) return refuse('bad-change', 'forwarded');
        if (!doc.given.messages.includes(ctx.message.id)) return refuse('bad-change', 'forwarded');
        for (const f of change['forwarded'] as unknown[]) {
          if (!isObject(f) || typeof f['start'] !== 'string' || typeof f['end'] !== 'string' || f['start'] === '' || f['end'] === '') return refuse('bad-change', 'forwarded');
          const from = f['start'];
          const source = answered.find((m) => m.text.includes(from));
          const start = source?.text.indexOf(from) ?? -1;
          // Начало должно найтись ровно один раз: иначе чужим назвали бы не тот кусок слов человека.
          const again = answered.some((m) => m.text.includes(from, m === source ? start + 1 : 0));
          const end = source?.text.indexOf(f['end'], start) ?? -1;
          if (source === undefined || again || end < 0) return refuse('forwarded-not-found');
          const span = { messageId: source.id, start, length: Math.max(end + f['end'].length, start + f['start'].length) - start };
          if (doc.given.forwarded.some((x) => x.messageId === span.messageId && x.start < span.start + span.length && span.start < x.start + x.length)) return refuse('bad-change', 'forwarded');
          doc.given.forwarded.push(span);
        }
        if (doc.given.forwarded.length > TASK_LIMITS.forwarded) refuse('too-many', 'forwarded');
      }
      if (change['materials'] !== undefined) {
        if (!Array.isArray(change['materials'])) return refuse('bad-change', 'materials');
        for (const m of change['materials'] as unknown[]) {
          if (!isObject(m) || typeof m['file'] !== 'string') return refuse('bad-change', 'materials');
          const fileId = m['file'].toLowerCase();
          if (!ctx.fileIds.has(fileId)) return refuse('unknown-file', m['file'].slice(0, 40));
          const need = needOf(m);
          if (need === null) return refuse('bad-change', 'materials');
          const i = doc.given.materials.findIndex((x) => x.fileId === fileId);
          const read = mergeRead(doc.given.materials[i]?.read, ctx.reading.read.get(fileId));
          const next: TaskMaterial = { fileId, scope: text(m['scope'], 'scope'), writtenIn: ctx.answerSeq, ...(need !== undefined ? { need } : {}), ...(read !== undefined ? { read } : {}) };
          if (i >= 0) doc.given.materials[i] = next;
          else doc.given.materials.push(next);
        }
        if (doc.given.materials.length > TASK_LIMITS.materials) refuse('too-many', 'materials');
      }
    };

    /** Отметить, что поле или план — правка человека; модель переписала — отметки нет. */
    const mark = (node: NodeFields, field: PersonField): void => {
      const rest = (node.byPerson ?? []).filter((f) => f !== field);
      if (ctx.byPerson === true) node.byPerson = [...rest, field];
      else if (node.byPerson !== undefined) node.byPerson = rest;
    };

    /**
     * Записать поле вместе с номером ответа; то же значение номер не меняет. Правка человека оставляет прежний номер: в поле
     * мог остаться пересказ закрытого, и правка одного слова не должна его открыть (Т07.31).
     */
    const put = (node: NodeFields, field: TaskField, value: string | null): boolean => {
      const target = node as NodeFields & { aim?: string | null };
      if ((target[field] ?? null) === value) return false;
      target[field] = value;
      const { [field]: _was, ...rest } = node.writtenIn;
      void _was;
      if (value === null) node.writtenIn = rest;
      else if (ctx.byPerson !== true) node.writtenIn = { ...rest, [field]: ctx.answerSeq };
      mark(node, field);
      return true;
    };

    /** Поля сверху вниз (Т07.24): нижнее не заполнить, пока выше пробел; null открывает пробел и стирает всё ниже него. */
    const fill = (chain: readonly NodeFields[], isTask: boolean): void => {
      const node = chain[chain.length - 1] as NodeFields;
      const doc = chain[0] as TaskDoc;
      const planned = [...below(doc)];
      let changed = false;
      const clearFrom = (from: 'aim' | 'deliverable' | 'doneWhen'): void => {
        if (from === 'aim') put(doc, 'aim', null);
        if (from !== 'doneWhen') put(node, 'deliverable', null);
        put(node, 'doneWhen', null);
        if (from !== 'doneWhen') node.items = [];
      };
      if (change['aim'] !== undefined) {
        // «Зачем» у пункта — от задачи (Т07.26).
        if (!isTask) return refuse('bad-change', 'aim');
        const next = change['aim'] === null ? null : text(change['aim'], 'aim');
        if (next !== doc.aim) changed = true;
        if (next === null) clearFrom('aim');
        else put(doc, 'aim', next);
      }
      if (change['deliverable'] !== undefined) {
        if (change['deliverable'] === null) {
          // Пункт без «что отдать» — не пункт: его убирают из плана.
          if (!isTask) return refuse('bad-change', 'deliverable');
          if (node.deliverable !== null) changed = true;
          clearFrom('deliverable');
        } else {
          if (doc.aim === null) return refuse('order', 'aim');
          if (put(node, 'deliverable', text(change['deliverable'], 'deliverable'))) changed = true;
        }
      }
      if (change['done_when'] !== undefined) {
        if (change['done_when'] === null) {
          if (node.doneWhen !== null) changed = true;
          clearFrom('doneWhen');
        } else {
          if (doc.aim === null) return refuse('order', 'aim');
          if (node.deliverable === null) return refuse('order', 'deliverable');
          if (put(node, 'doneWhen', text(change['done_when'], 'done_when'))) changed = true;
        }
      }
      if (change['result'] !== undefined) put(node, 'result', change['result'] === null ? null : text(change['result'], 'result'));
      if (change['decision'] !== undefined) put(node, 'decision', change['decision'] === null ? null : text(change['decision'], 'decision'));
      if (changed) {
        keepSkills(doc, planned);
        for (const item of below(node)) item.status = 'filling';
        if (node.status !== 'filling') reopen(chain);
      }
    };

    switch (change['op']) {
      case 'open': {
        only(['aim', 'deliverable', 'done_when', 'forwarded', 'materials', 'decision']);
        if (opened !== null) return refuse('bad-change', 'open');
        const doc: TaskDoc = {
          status: 'filling',
          given: { messages: answered.map((m) => m.id), forwarded: [], materials: [] },
          aim: null,
          deliverable: null,
          doneWhen: null,
          result: null,
          decision: null,
          awaitingIn: null,
          writtenIn: {},
          items: [],
        };
        opened = nextNumber;
        work.set(nextNumber, doc);
        addGiven(doc);
        fill([doc], true);
        break;
      }
      case 'fill': {
        only(['node', 'aim', 'deliverable', 'done_when', 'result', 'decision', 'add_message', 'forwarded', 'materials']);
        const { doc, chain } = find(change['node']);
        const isTask = chain.length === 1;
        if (!isTask && ['add_message', 'forwarded', 'materials'].some((k) => change[k] !== undefined)) return refuse('bad-change', 'given');
        if (change['add_message'] !== undefined && typeof change['add_message'] !== 'boolean') return refuse('bad-change', 'add_message');
        if (change['add_message'] === true) doc.given.messages.push(...answered.map((m) => m.id).filter((id) => !doc.given.messages.includes(id)));
        addGiven(doc);
        fill(chain, isTask);
        break;
      }
      case 'plan': {
        only(['node', 'items']);
        const { doc, chain } = find(change['node']);
        const node = chain[chain.length - 1] as NodeFields;
        if (doc.aim === null) return refuse('order', 'aim');
        if (node.deliverable === null) return refuse('order', 'deliverable');
        const before = JSON.stringify(node.items);
        const planned = [...below(doc)].map((item) => ({ item, done: item.status === 'done' }));
        const base = String(change['node'] === 'new' ? `T${opened ?? 0}` : change['node']).trim().toUpperCase();
        const known = new Map<string, TaskItem>();
        const index = (items: readonly TaskItem[], prefix: string): void =>
          items.forEach((item, i) => {
            known.set(`${prefix}.${i + 1}`, item);
            index(item.items, `${prefix}.${i + 1}`);
          });
        index(node.items, base);
        let count = 0;
        const build = (v: unknown, inside: readonly number[]): TaskItem[] => {
          if (!Array.isArray(v)) return refuse('bad-change', 'items');
          // План нужен, только если шагов больше одного (Т07.23).
          // Человек мог убрать предпоследний пункт: один оставшийся принимается (#320 7982138962).
          if (v.length === 1 && ctx.byPerson !== true) return refuse('one-item-plan');
          return (v as unknown[]).map((x, i) => {
            const here = [...inside, i];
            place = here;
            count += 1;
            if (count > TASK_LIMITS.items) return refuse('too-many-items');
            if (!isObject(x) || Object.keys(x).some((k) => !['keep', 'deliverable', 'items'].includes(k))) return refuse('bad-change', 'items');
            let item: TaskItem = { status: 'filling', deliverable: null, doneWhen: null, result: null, decision: null, writtenIn: {}, items: [] };
            if (x['keep'] !== undefined) {
              const ref = String(x['keep']).trim().toUpperCase();
              const kept = known.get(ref);
              // Второй раз тот же пункт не оставить: было бы две копии одной работы.
              if (kept === undefined) return refuse('unknown-node', ref.slice(0, 40));
              known.delete(ref);
              item = kept;
            } else if (x['deliverable'] === undefined) return refuse('bad-change', 'deliverable');
            if (x['deliverable'] !== undefined) {
              const next = text(x['deliverable'], 'deliverable');
              if (next !== item.deliverable && item.deliverable !== null) {
                item.status = 'filling';
                for (const b of below(item)) b.status = 'filling';
              }
              put(item, 'deliverable', next);
            }
            if (x['items'] !== undefined) {
              const was = JSON.stringify(item.items);
              item.items = build(x['items'], here);
              if (JSON.stringify(item.items) !== was) item.status = 'filling';
            }
            return item;
          });
        };
        node.items = build(change['items'], []);
        place = undefined;
        keepSkills(doc, planned.filter((x) => !x.done).map((x) => x.item));
        if ([...below(doc)].length > TASK_LIMITS.items) return refuse('too-many-items');
        if (depthOf(doc) > TASK_LIMITS.depth) return refuse('too-deep');
        if (JSON.stringify(node.items) !== before) {
          mark(node, 'plan');
          reopen(chain);
        }
        break;
      }
      case 'status': {
        only(['node', 'status', 'result', 'decision']);
        const { doc, chain } = find(change['node']);
        const node = chain[chain.length - 1] as NodeFields;
        const to = change['status'];
        if (typeof to !== 'string' || !(TASK_STATUSES as readonly string[]).includes(to)) return refuse('bad-change', 'status');
        const next = to as TaskStatus;
        // Система могла закрыть узел сама по последнему пункту: повторное «готово» — не ошибка.
        if (next === 'done' && node.status === 'done') {
          fill(chain, chain.length === 1);
          break;
        }
        if (!TRANSITIONS[node.status].includes(next)) return refuse('bad-transition', `${node.status} -> ${next}`);
        const isTask = chain.length === 1;
        const gap = doc.aim === null ? 'aim' : node.deliverable === null ? 'deliverable' : null;
        // Вопрос — только по пробелу; без пробелов вопросов нет (Т07.24). У пункта пробелов не бывает.
        if (next === 'asked' && gap === null) return refuse('no-gap');
        if (next === 'awaiting-ok') {
          if (gap !== null) return refuse('gap', gap);
          node.doneWhen ??= DEFAULT_DONE_WHEN;
          if (isTask) doc.awaitingIn = ctx.answerId;
        }
        if (next === 'working') {
          // После смены плана посреди работы тоже ждём человека (Т07.48; #320 7987693143): условие одно, здесь.
          // Задача с планом ждёт человека (Т07.25); в один шаг — проходит без остановки, в том же ответе (Т07.26).
          if (isTask && node.items.length > 0 && doc.awaitingIn === ctx.answerId) return refuse('wait-for-person');
          if (!isTask && (chain[chain.length - 2] as NodeFields).status !== 'working') return refuse('parent-not-working');
        }
        if (next === 'done' && node.items.some((i) => i.status !== 'done')) return refuse('items-open');
        // Задача закрывается этим изменением — сама или по последнему пункту: материалы должны быть прочитаны (Т07.28).
        const closesTask = isTask || (doc.status === 'working' && chain.slice(0, -1).every((up, i) => up.items.every((x) => x === chain[i + 1] || x.status === 'done')));
        if (next === 'done' && closesTask && ctx.warnOnly !== true) {
          const left = unreadMaterials(doc, ctx.reading);
          if (left.length > 0) return refuse('not-read', left.map((m) => `file ${m.fileId}: ${describeRead(m.read)}`).join('; '));
        }
        fill(chain, isTask);
        if (next === 'filling') reopen(chain);
        else node.status = next;
        if (next === 'done') node.closingIn = ctx.answerId;
        // Готовы все пункты — готово и то, что над ними (Т07.27).
        if (next === 'done') {
          for (const up of chain.slice(0, -1).reverse()) {
            if (up.status !== 'working' || up.items.some((i) => i.status !== 'done')) break;
            up.status = 'done';
            up.closingIn = ctx.answerId;
          }
        }
        break;
      }
      default:
        return refuse('bad-change', 'op');
    }
  }
  return work;
}
