// Роли и категории без экрана (карточка 5.3): дерево категорий, что кому открыто, причины отказа.
// Право решает сервер (карточка 5.1); здесь — только то, что показать.
import { ApiError, type Category, type CategoryVisibility, type Role } from './api';
import { isKey, t, type Key, type Lang } from './i18n';

export const MAX_NAME = 200;
/** Имя так, как его примет сервер: 1–200 знаков без пробелов по краям; иначе null. */
export function cleanName(raw: string): string | null {
  const name = raw.trim();
  return name.length >= 1 && name.length <= MAX_NAME ? name : null;
}

/** Причины отказа, у которых есть свой текст; прочее — failed. */
export const ACCESS_ERRORS = [
  'bad-name',
  'bad-parent',
  'bad-visibility',
  'bad-category',
  'bad-person',
  'bad-rights',
  'role-in-use',
  'own-role',
  'builtin-role',
  'cycle',
  'has-children',
  'forbidden',
  'not-found',
  'unavailable',
  'failed',
] as const;
export type AccessErrorCode = (typeof ACCESS_ERRORS)[number];
export interface AccessFail {
  code: AccessErrorCode;
  count: number | null;
}
export function accessFail(err: unknown): AccessFail {
  if (!(err instanceof ApiError)) return { code: 'failed', count: null };
  const code = (ACCESS_ERRORS as readonly string[]).includes(err.code) ? (err.code as AccessErrorCode) : 'failed';
  return { code, count: err.count ?? null };
}
export const errorKey = (code: AccessErrorCode): Key => `accessError_${code}`;

/** Имя роли: у роли из коробки — на языке человека. */
export function roleName(role: { builtin: Role['builtin']; name: string }, lang: Lang): string {
  const key = `roleName_${role.builtin ?? ''}`;
  return isKey(key) ? t(lang, key) : role.name;
}

export interface TreeRow {
  category: Category;
  depth: number;
}

/** Категории деревом сверху вниз; порядок соседей — как у сервера (по названию). Без видимого родителя — в корне. */
export function treeRows(categories: readonly Category[]): TreeRow[] {
  const ids = new Set(categories.map((c) => c.id));
  const under = new Map<string | null, Category[]>();
  for (const c of categories) {
    const parent = c.parentId !== null && ids.has(c.parentId) ? c.parentId : null;
    under.set(parent, [...(under.get(parent) ?? []), c]);
  }
  const out: TreeRow[] = [];
  const walk = (parent: string | null, depth: number): void => {
    for (const category of under.get(parent) ?? []) {
      out.push({ category, depth });
      walk(category.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** Категория и всё выше неё, снизу вверх. */
export function chain(categories: readonly Category[], id: string): Category[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const out: Category[] = [];
  for (let c = byId.get(id); c && !out.includes(c); c = c.parentId === null ? undefined : byId.get(c.parentId)) out.push(c);
  return out;
}

/** Через какую категорию выше роль видит эту (Т16.31); null — только сама по себе. */
export const inheritedFrom = (categories: readonly Category[], role: Role, id: string): Category | null =>
  chain(categories, id)
    .slice(1)
    .find((c) => role.categoryIds.includes(c.id)) ?? null;

/** Роли, которым открыта вещь с этими категориями: открыта одна из них или любая выше. */
export const rolesOpening = (categories: readonly Category[], roles: readonly Role[], ids: readonly string[]): Role[] =>
  roles.filter((r) => r.builtin !== 'master' && ids.some((id) => chain(categories, id).some((c) => r.categoryIds.includes(c.id))));

const STRICTNESS: readonly CategoryVisibility[] = ['personal', 'hidden', 'public'];

/** Видимость, которую вещь получит от этих категорий: самая закрытая (Т16.40); null — ни у одной не задана. */
export function visibilityFrom(categories: readonly Category[], ids: readonly string[]): CategoryVisibility | null {
  const found = ids.map((id) => chain(categories, id).find((c) => c.visibility !== null)?.visibility ?? null);
  return STRICTNESS.find((v) => found.includes(v)) ?? null;
}

/** Куда можно перенести категорию: куда угодно, кроме неё самой и того, что под ней. */
export const parentOptions = (categories: readonly Category[], id: string): TreeRow[] =>
  treeRows(categories).filter((r) => !chain(categories, r.category.id).some((c) => c.id === id));

/** Список с добавленным или убранным значением. */
export const toggled = <T>(list: readonly T[], value: T, on: boolean): T[] => (on ? [...list.filter((x) => x !== value), value] : list.filter((x) => x !== value));
