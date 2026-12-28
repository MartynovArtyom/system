// Узел задачи для экрана и правка его человеком (карточка 6.45; Т07.27, Т07.31; договор #320 7982128999). Чистые функции:
// вид узла с закрытыми местами и перевод правки человека в изменения узла. Хранение и права — tasks.ts.
import { currentPath, DEFAULT_DONE_WHEN, type PersonField, type TaskDoc, type TaskField, type TaskItem, type TaskMaterial, type TaskRefusal } from './task-rules.js';
import type { ReadNeed } from './task-reading.js';

/**
 * Что человек правит у задачи. Своих записанных слов (given) здесь нет: договор #320 7982128999, раздел 6.
 */
export const EDITABLE = ['aim', 'deliverable', 'doneWhen', 'plan'] as const;

type ShownField = 'aim' | 'deliverable' | 'doneWhen' | 'result';

interface ViewFields {
  readonly status: TaskDoc['status'];
  readonly deliverable: string | null;
  readonly doneWhen: string | null;
  /** Человек признака готовности не назвал: текст по умолчанию экран пишет своими словами. */
  readonly doneWhenDefault: boolean;
  readonly result: string | null;
  /** Поля, которые человек поправил руками. */
  readonly byPerson: readonly PersonField[];
  /** Поля, закрытые от этого читателя: значение null, но место есть. */
  readonly closed: readonly ShownField[];
  readonly items: readonly TaskItemView[];
}

export interface TaskItemView extends ViewFields {
  /** Путь от задачи: 2, 2.1. */
  readonly path: string;
}

export type MaterialView =
  | { readonly closed: true }
  | {
      readonly closed: false;
      readonly fileId: string;
      /** Файла больше нет — null. */
      readonly name: string | null;
      readonly scope: string;
      readonly need: ReadNeed | null;
      readonly read: 'all' | { readonly done: number; readonly total: number } | null;
    };

export interface TaskView extends ViewFields {
  readonly number: number;
  readonly version: number;
  readonly current: string | null;
  /** Агент ждёт сообщения человека, чтобы пойти за изменённым планом (Т07.48). */
  readonly waits: boolean;
  readonly editable: readonly string[];
  readonly given: {
    readonly messages: readonly { readonly id: string; readonly seq: number; readonly text: string }[];
    readonly forwarded: TaskDoc['given']['forwarded'];
    readonly materials: readonly MaterialView[];
  };
  readonly aim: string | null;
}

/** Кто смотрит. */
export interface TaskReader {
  readonly owner: boolean;
  /** С какого сообщения чат ему открыт (Т05.34). */
  readonly readsFrom: number;
  /** Номера ответов, закрытых читателю (5.25): закрыты и поля, записанные в них. */
  readonly shut: ReadonlySet<number>;
}

/** Файлы, названные в узлах: имя и личный ли. Нет в карте — файла больше нет. */
export type MaterialFiles = ReadonlyMap<string, { readonly name: string; readonly personal: boolean }>;

/** writtenIn места, которое лежало под стёртым ключом автора (6.138): закрыто всем. */
export const LOST_PART = -1;

/** Закрыто ли поле: записано в закрытом ответе. Не известно, в каком, — закрыто; слова человека — нет. */
function isClosed(node: TaskItem | TaskDoc, field: TaskField, { shut }: Pick<TaskReader, 'shut'>): boolean {
  if (node.writtenIn[field] === LOST_PART) return true;
  const value = (node as Partial<TaskDoc>)[field] ?? null;
  if (shut.size === 0 || value === null) return false;
  if (field === 'doneWhen' && value === DEFAULT_DONE_WHEN) return false;
  const seq = node.writtenIn[field];
  return seq === undefined ? !(node.byPerson ?? []).includes(field) : shut.has(seq);
}

/** Что модель видит на месте поля, которое закрыто и самому спросившему: доступ к опоре ответа у него забрали (5.25, Т05.48). */
export const CLOSED_FIELD = '(closed: the person no longer has access to what this was based on)';

/** Узел для запроса к модели без закрытого спросившему. */
export function withoutClosed(doc: TaskDoc, shut: ReadonlySet<number>): TaskDoc {
  if (shut.size === 0) return doc;
  const fields = <T extends TaskItem>(node: T): T => {
    const at = (f: TaskField): boolean => isClosed(node, f, { shut });
    const hide = (f: 'deliverable' | 'doneWhen' | 'result' | 'decision'): string | null => (at(f) ? CLOSED_FIELD : node[f]);
    return { ...node, deliverable: hide('deliverable'), doneWhen: hide('doneWhen'), result: hide('result'), decision: hide('decision'), items: node.items.map((i) => fields(i)) };
  };
  return {
    ...fields(doc),
    aim: isClosed(doc, 'aim', { shut }) ? CLOSED_FIELD : doc.aim,
    given: { ...doc.given, materials: doc.given.materials.map((m) => (shut.has(m.writtenIn) ? { ...m, scope: CLOSED_FIELD } : m)) },
  };
}

function fields(node: TaskItem | TaskDoc, names: readonly ShownField[], prefix: string, reader: TaskReader): ViewFields {
  const closed = names.filter((f) => isClosed(node, f, reader));
  const show = (f: 'deliverable' | 'doneWhen' | 'result'): string | null => (closed.includes(f) ? null : node[f]);
  const byDefault = node.doneWhen === DEFAULT_DONE_WHEN;
  return {
    status: node.status,
    deliverable: show('deliverable'),
    doneWhen: byDefault ? null : show('doneWhen'),
    doneWhenDefault: byDefault,
    result: show('result'),
    byPerson: node.byPerson ?? [],
    closed,
    items: node.items.map((item, i) => {
      const path = `${prefix}${i + 1}`;
      return { path, ...fields(item, ['deliverable', 'doneWhen', 'result'], `${path}.`, reader) };
    }),
  };
}

function material(m: TaskMaterial, reader: TaskReader, files: MaterialFiles): MaterialView {
  const file = files.get(m.fileId);
  // Файла нет — личный ли он, уже не узнать: чужому закрыто.
  if (m.writtenIn === LOST_PART || reader.shut.has(m.writtenIn) || (!reader.owner && (file === undefined || file.personal))) return { closed: true };
  const read = m.read === undefined ? null : 'whole' in m.read ? ('all' as const) : { done: m.read.spans.reduce((n, [a, b]) => n + b - a, 0), total: m.read.total };
  return { closed: false, fileId: m.fileId, name: file?.name ?? null, scope: m.scope, need: m.need ?? null, read };
}

/** Узел для экрана. Заметка модели для проверок (decision) не отдаётся. */
export function viewTask(
  task: { readonly number: number; readonly version: number; readonly doc: TaskDoc; readonly messages: TaskView['given']['messages'] },
  reader: TaskReader,
  files: MaterialFiles,
  waits = false,
): TaskView {
  const { doc } = task;
  const own = fields(doc, ['aim', 'deliverable', 'doneWhen', 'result'], '', reader);
  const current = currentPath(doc);
  return {
    number: task.number,
    version: task.version,
    current: current.length > 0 ? current.join('.') : null,
    waits,
    editable: reader.owner ? EDITABLE : [],
    given: { messages: task.messages, forwarded: doc.given.forwarded, materials: doc.given.materials.map((m) => material(m, reader, files)) },
    aim: own.closed.includes('aim') ? null : doc.aim,
    ...own,
  };
}

/** Почему правка отклонена: слова договора с экраном. */
export type EditReason = 'malformed' | 'too-long' | 'too-many-items' | 'too-deep' | 'order' | 'unknown-item';

export const editReason = (code: TaskRefusal): EditReason =>
  code === 'too-long' || code === 'too-many-items' || code === 'too-deep' || code === 'order' ? code : code === 'unknown-node' ? 'unknown-item' : 'malformed';

export class EditMalformed extends Error {
  readonly at: number;
  readonly field: string;
  constructor(at: number, field: string) {
    super(`правка ${at}: ${field}`);
    this.name = 'EditMalformed';
    this.at = at;
    this.field = field;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Правка человека → изменения узла number теми же правилами, что у модели: порядок полей, статусы и пределы одни. */
export function editToChanges(number: number, raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new EditMalformed(0, 'changes');
  return (raw as unknown[]).map((c, at) => {
    const bad = (field: string): never => {
      throw new EditMalformed(at, field);
    };
    if (!isObject(c)) return bad('changes');
    const only = (o: Record<string, unknown>, keys: readonly string[]): void => {
      for (const k of Object.keys(o)) if (!keys.includes(k)) bad(k);
    };
    const ref = (v: unknown, field: string): string => (typeof v === 'string' && /^(?:[1-9]\d{0,2}(?:\.[1-9]\d{0,2})*)?$/.test(v) ? `T${number}${v === '' ? '' : `.${v}`}` : bad(field));
    const node = ref(c['path'], 'path');
    if (c['op'] === 'set') {
      only(c, ['op', 'path', 'aim', 'deliverable', 'doneWhen']);
      const named = (['aim', 'deliverable', 'doneWhen'] as const).filter((f) => c[f] !== undefined);
      if (named.length === 0) return bad('op');
      for (const f of named) if (typeof c[f] !== 'string' && !(f === 'doneWhen' && c[f] === null)) return bad(f);
      return {
        op: 'fill',
        node,
        ...(c['aim'] !== undefined ? { aim: c['aim'] } : {}),
        ...(c['deliverable'] !== undefined ? { deliverable: c['deliverable'] } : {}),
        ...(c['doneWhen'] !== undefined ? { done_when: c['doneWhen'] ?? DEFAULT_DONE_WHEN } : {}),
      };
    }
    if (c['op'] === 'plan') {
      only(c, ['op', 'path', 'items']);
      const items = (v: unknown, depth: number): unknown[] => {
        // Глубже предела план всё равно не примут: разбор дальше не идёт.
        if (!Array.isArray(v) || depth > 20) return bad('items');
        return (v as unknown[]).map((x) => {
          if (!isObject(x)) return bad('items');
          only(x, ['keep', 'deliverable', 'items']);
          if (x['keep'] === '') return bad('keep');
          return {
            ...(x['keep'] !== undefined ? { keep: ref(x['keep'], 'keep') } : {}),
            ...(x['deliverable'] !== undefined ? { deliverable: x['deliverable'] } : {}),
            ...(x['items'] !== undefined ? { items: items(x['items'], depth + 1) } : {}),
          };
        });
      };
      return { op: 'plan', node, items: items(c['items'], 1) };
    }
    return bad('op');
  });
}

/** Что изменил человек: места без текста — для журнала (Т13.01). */
export function editedPlaces(changes: readonly Record<string, unknown>[]): string {
  const names: Readonly<Record<string, string>> = { aim: 'aim', deliverable: 'deliverable', done_when: 'doneWhen' };
  const places = changes.flatMap((c) => (c['op'] === 'plan' ? [`${String(c['node'])} plan`] : Object.keys(names).flatMap((k) => (c[k] !== undefined ? [`${String(c['node'])} ${names[k]}`] : []))));
  return [...new Set(places)].join(', ');
}
