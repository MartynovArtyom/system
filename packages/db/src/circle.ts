// Круг видящих вещь: кому она открыта сейчас и кому откроется после правки (карточки 5.10 и 5.14). Считается по тем же
// правилам, что условие opens в things.ts: роли — по категориям вещи и всему выше них, люди — кому дали доступ.
import type pg from 'pg';
import { isLooser, type CategoryTree } from './access.js';
import type { ThingPlan, ThingVisibility } from './things.js';

type Q = pg.Pool | pg.PoolClient;

export interface Circle {
  readonly categoryIds: readonly string[];
  readonly visibility: ThingVisibility;
  /** Роли, которым вещь открыта. */
  readonly roles: readonly string[];
  readonly people: readonly string[];
}

export interface Shown {
  /** null — личный файл: его видит только автор. */
  readonly before: Circle | null;
  readonly after: Circle;
}

export interface CategoryPath {
  readonly id: string;
  readonly path: string;
}

/** Путь категории из видимых человеку названий. */
export const pathOf = (tree: CategoryTree, id: string): CategoryPath => ({
  id,
  path: tree
    .up(id)
    .filter((n) => tree.visible(n.id))
    .map((n) => n.name)
    .reverse()
    .join(' / '),
});

export async function circleOf(q: Q, tree: CategoryTree, thingId: string | null, categoryIds: readonly string[], visibility: ThingVisibility): Promise<Circle> {
  const people = thingId === null ? [] : (await q.query<{ id: string }>('SELECT "userId" AS "id" FROM "thing_access" WHERE "thingId" = $1 ORDER BY 1', [thingId])).rows.map((x) => x.id);
  return { categoryIds, visibility, roles: visibility === 'personal' ? [] : [...tree.rolesOpening(categoryIds)].sort(), people };
}

export async function shownOf(q: Q, plan: ThingPlan): Promise<Shown> {
  const { before, after, tree, thingId } = plan;
  return {
    before: before === null ? null : await circleOf(q, tree, thingId, before.categoryIds, before.visibility),
    after: await circleOf(q, tree, thingId, after.categoryIds, after.visibility),
  };
}

/** Стал ли круг видящих шире показанного. */
export function wider(shown: Circle, now: Circle): boolean {
  return isLooser(shown.visibility, now.visibility) || now.roles.some((r) => !shown.roles.includes(r)) || now.people.some((p) => !shown.people.includes(p));
}
