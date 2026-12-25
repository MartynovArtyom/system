// План задачи без экрана (карточка 6.46; Т07.27, Т07.31): черновик правки, что отправить, как не потерять правку
// человека, когда план изменил кто-то ещё, и где стоит причина отказа. Статусы и права решает сервер (#320 7982128999).
import { ApiError, type PlanItemInput, type Task, type TaskChange, type TaskItem, type TaskMaterial } from './api';

export const TASK_STATUSES = ['filling', 'asked', 'awaiting-ok', 'working', 'done'] as const;

export interface DraftItem {
  /** Постоянный ключ строки формы: путь при этом может смениться. */
  key: string;
  /** Путь прежнего пункта из последнего чтения; null — новый. */
  keep: string | null;
  deliverable: string;
  doneWhen: string;
  closed: readonly string[];
  items: DraftItem[];
}
export const TASK_FIELDS = ['aim', 'deliverable', 'doneWhen'] as const;
export type TaskFieldName = (typeof TASK_FIELDS)[number];
export interface Draft {
  aim: string;
  deliverable: string;
  doneWhen: string;
  items: DraftItem[];
}

const draftItem = (i: TaskItem): DraftItem => ({
  key: i.path,
  keep: i.path,
  deliverable: i.deliverable ?? '',
  doneWhen: i.doneWhen ?? '',
  closed: i.closed,
  items: i.items.map(draftItem),
});
export const draftOf = (t: Task): Draft => ({ aim: t.aim ?? '', deliverable: t.deliverable ?? '', doneWhen: t.doneWhen ?? '', items: t.items.map(draftItem) });

let added = 0;
export const newItem = (): DraftItem => ({ key: `new-${++added}`, keep: null, deliverable: '', doneWhen: '', closed: [], items: [] });

export const flat = <T extends { items: T[] }>(items: readonly T[]): T[] => items.flatMap((i) => [i, ...flat(i.items)]);
const byPath = (t: Task): Map<string, TaskItem> => new Map(flat(t.items).map((i) => [i.path, i]));

/** Состав и порядок те же: каждый пункт на своём прежнем месте. */
const sameShape = (draft: readonly DraftItem[], base: readonly TaskItem[]): boolean =>
  draft.length === base.length && draft.every((d, n) => d.keep === base[n]?.path && sameShape(d.items, base[n]?.items ?? []));

type Texts = { deliverable?: string; doneWhen?: string | null };
/** Изменённые тексты пункта. Пробелы по краям правкой не считаются; пустой признак — «по умолчанию». */
function texts(d: DraftItem, was: TaskItem | undefined): Texts {
  const out: Texts = {};
  const deliverable = d.deliverable.trim();
  const doneWhen = d.doneWhen.trim();
  if (deliverable !== (was?.deliverable ?? '').trim()) out.deliverable = deliverable;
  if (doneWhen !== (was?.doneWhen ?? '').trim()) out.doneWhen = doneWhen === '' ? null : doneWhen;
  return out;
}
const none = (o: object): boolean => Object.keys(o).length === 0;
const untouched = (draft: readonly DraftItem[], was: Map<string, TaskItem>, base: readonly TaskItem[]): boolean =>
  sameShape(draft, base) && flat(draft).every((d) => none(texts(d, was.get(d.keep ?? ''))));

/** То же без признаков готовности: в составе плана их нет, они уходят отдельным set. */
const samePlan = (draft: readonly DraftItem[], was: Map<string, TaskItem>, base: readonly TaskItem[]): boolean =>
  sameShape(draft, base) && flat(draft).every((d) => texts(d, was.get(d.keep ?? '')).deliverable === undefined);

function planInput(d: DraftItem, was: Map<string, TaskItem>): PlanItemInput {
  const old = d.keep === null ? undefined : was.get(d.keep);
  const { deliverable } = texts(d, old);
  return {
    ...(d.keep === null ? {} : { keep: d.keep }),
    ...(deliverable === undefined ? {} : { deliverable }),
    // Подпункты названы, только когда в них что-то изменилось: неназванное у прежнего пункта сервер не трогает.
    ...(samePlan(d.items, was, old?.items ?? []) ? {} : { items: d.items.map((i) => planInput(i, was)) }),
  };
}

/** Что отправить: только изменённое. where — чьё это изменение: '' — поля задачи, ключ пункта или plan. */
export function changesOf(base: Task, draft: Draft): { changes: TaskChange[]; where: string[] } {
  const changes: TaskChange[] = [];
  const where: string[] = [];
  const own: { aim?: string; deliverable?: string; doneWhen?: string | null } = {};
  for (const f of TASK_FIELDS) {
    const v = draft[f].trim();
    if (v === (base[f] ?? '').trim()) continue;
    if (f === 'doneWhen') own.doneWhen = v === '' ? null : v;
    else own[f] = v;
  }
  if (!none(own)) {
    changes.push({ op: 'set', path: '', ...own });
    where.push('');
  }
  const was = byPath(base);
  if (sameShape(draft.items, base.items)) {
    for (const d of flat(draft.items)) {
      const t = texts(d, was.get(d.keep ?? ''));
      if (none(t)) continue;
      changes.push({ op: 'set', path: d.keep ?? '', ...t });
      where.push(d.key);
    }
  } else {
    changes.push({ op: 'plan', path: '', items: draft.items.map((d) => planInput(d, was)) });
    where.push('plan');
    // Изменения применяются по порядку: после смены состава путь пункта — его новое место.
    const marks = (items: readonly DraftItem[], prefix: string): void =>
      items.forEach((d, n) => {
        const path = `${prefix}${n + 1}`;
        const { doneWhen } = texts(d, was.get(d.keep ?? ''));
        if (doneWhen !== undefined) {
          changes.push({ op: 'set', path, doneWhen });
          where.push(d.key);
        }
        marks(d.items, `${path}.`);
      });
    marks(draft.items, '');
  }
  return { changes, where };
}

/** Место в форме: «ключ пункта:поле», у полей самой задачи ключ пустой; весь план — plan. */
export const spot = (key: string, field: string): string => `${key}:${field}`;

/** Поля, которые человек очистил: пустыми «зачем» и «что отдать» не бывают. */
export function emptied(base: Task, draft: Draft): string[] {
  const was = byPath(base);
  return [
    ...(['aim', 'deliverable'] as const).filter((f) => draft[f].trim() === '' && base[f] !== null).map((f) => spot('', f)),
    ...flat(draft.items)
      .filter((d) => d.deliverable.trim() === '' && (d.keep === null || (was.get(d.keep)?.deliverable ?? null) !== null))
      .map((d) => spot(d.key, 'deliverable')),
  ];
}

const sameTexts = (a: readonly TaskItem[], b: readonly TaskItem[]): boolean =>
  a.length === b.length &&
  a.every((x, n) => {
    const y = b[n];
    return y !== undefined && x.deliverable === y.deliverable && x.doneWhen === y.doneWhen && sameTexts(x.items, y.items);
  });

/** Поле, которое изменили обе стороны: своё — в форме, нынешнее — рядом. */
export type Clash = TaskFieldName | 'plan';

/**
 * План изменился, пока человек правил. Чего он не трогал, берётся новое; что трогал, остаётся его, а если это же
 * изменила и другая сторона, названо в clash. Пункт после смены состава узнаётся по тексту: постоянного номера у него нет.
 */
export function rebase(base: Task, draft: Draft, fresh: Task): { draft: Draft; clash: Clash[] } {
  const clash: Clash[] = [];
  const next = draftOf(fresh);
  for (const f of TASK_FIELDS) {
    if (draft[f].trim() === (base[f] ?? '').trim()) continue;
    next[f] = draft[f];
    if (base[f] !== fresh[f] && (fresh[f] ?? '').trim() !== draft[f].trim()) clash.push(f);
  }
  if (!untouched(draft.items, byPath(base), base.items)) {
    if (sameTexts(base.items, fresh.items)) next.items = draft.items;
    else {
      const was = byPath(base);
      const now = flat(fresh.items);
      const taken = new Set<string>();
      const moved = (d: DraftItem): DraftItem => {
        const text = d.keep === null ? null : (was.get(d.keep)?.deliverable ?? null);
        const depth = d.keep?.split('.').length;
        const same = text === null ? [] : now.filter((i) => i.deliverable === text && i.path.split('.').length === depth && !taken.has(i.path));
        // Двух одинаковых не различить: лучше новый пункт с тем же текстом, чем чужой результат.
        const found = same.length === 1 ? same[0] : undefined;
        if (found) taken.add(found.path);
        return { ...d, keep: found?.path ?? null, items: d.items.map(moved) };
      };
      next.items = draft.items.map(moved);
      clash.push('plan');
    }
  }
  return { draft: next, clash };
}

/** Изменить один пункт черновика; null — убрать его. */
export function editItem(items: readonly DraftItem[], key: string, f: (d: DraftItem) => DraftItem | null): DraftItem[] {
  return items.flatMap((d) => {
    if (d.key !== key) return [{ ...d, items: editItem(d.items, key, f) }];
    const next = f(d);
    return next ? [next] : [];
  });
}
/** Сдвинуть пункт среди соседей. */
export function moveItem(items: readonly DraftItem[], key: string, by: 1 | -1): DraftItem[] {
  const at = items.findIndex((d) => d.key === key);
  if (at < 0) return items.map((d) => ({ ...d, items: moveItem(d.items, key, by) }));
  const next = [...items];
  const [one] = next.splice(at, 1);
  if (one) next.splice(Math.max(0, at + by), 0, one);
  return next;
}

export const MAX_DEPTH = 3;
export const FIELD_REASONS = ['empty', 'too-long', 'too-many-items', 'too-deep', 'order', 'unknown-item', 'malformed'] as const;
export type FieldReason = (typeof FIELD_REASONS)[number];
export const TASK_ERRORS = ['not-found', 'personal-closed', 'too-many', 'failed'] as const;
export type TaskError = (typeof TASK_ERRORS)[number];

/** Пункт по месту в присланном составе, с нуля: [1, 0] — первый подпункт второго. */
function itemAt(items: readonly DraftItem[], place: unknown): DraftItem | undefined {
  if (!Array.isArray(place)) return undefined;
  let level = items;
  let found: DraftItem | undefined;
  for (const n of place) {
    found = typeof n === 'number' ? level[n] : undefined;
    if (!found) return undefined;
    level = found.items;
  }
  return found;
}

/** Отказ 400 bad-change: у какого поля формы стоит причина. */
export function badChange(err: unknown, where: readonly string[], draft: Draft): { at: string; reason: FieldReason } | null {
  if (!(err instanceof ApiError) || err.code !== 'bad-change') return null;
  const body = (err.body ?? {}) as { change?: unknown; reason?: unknown; field?: unknown; item?: unknown };
  const reason = FIELD_REASONS.find((r) => r === body.reason) ?? 'malformed';
  const key = typeof body.change === 'number' ? where[body.change] : undefined;
  if (key === undefined) return { at: 'plan', reason };
  const field = typeof body.field === 'string' ? body.field : null;
  if (key !== 'plan') return { at: field === null ? 'plan' : spot(key, field), reason };
  const found = itemAt(draft.items, body.item);
  // У закрытого пункта поля в форме нет: причина стоит у всего плана.
  return { at: found && !found.closed.includes('deliverable') ? spot(found.key, 'deliverable') : 'plan', reason };
}
export function taskError(err: unknown): TaskError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 404) return 'not-found';
  if (err.status === 423) return 'personal-closed';
  return err.status === 429 ? 'too-many' : 'failed';
}

/** Сколько материала прочитано: ни знака, часть (в процентах, не меньше 1 и не больше 99) или весь. */
export function readShare(read: Extract<TaskMaterial, { closed: false }>['read']): { state: 'none' | 'part' | 'all'; percent: number } {
  if (read === 'all') return { state: 'all', percent: 100 };
  if (read === null || read.done <= 0 || read.total <= 0) return { state: 'none', percent: 0 };
  if (read.done >= read.total) return { state: 'all', percent: 100 };
  return { state: 'part', percent: Math.min(99, Math.max(1, Math.round((read.done / read.total) * 100))) };
}
