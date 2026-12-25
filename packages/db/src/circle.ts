// Круг видящих вещь: кому она открыта сейчас и кому откроется после правки (карточки 5.10 и 5.14). Считается по тем же
// правилам, что условие opens в things.ts: роли — по категориям вещи и всему выше них, люди — кому дали доступ.
import type pg from 'pg';
import { isLooser, type CategoryTree } from './access.js';
import { isPersonalSkill, type ThingKind, type ThingPlan, type ThingVisibility } from './things.js';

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

export interface PersonRef {
  readonly id: string;
  readonly email: string;
}

/** Кто видит вещь. Роли — всем, кто вещь открывает; люди — только числом (решение 7952042671, п. 3). */
export interface Seen {
  readonly author: PersonRef;
  /** Мастер открывает всё, кроме личного по происхождению, личного скилла и файла на проверке. */
  readonly master: boolean;
  readonly roles: readonly { readonly id: string; readonly name: string; readonly builtin: string | null; readonly people: number }[];
  /** Со сколькими людьми вещью поделились. */
  readonly people: number;
  /** Остальные видят её название. */
  readonly title: boolean;
  /** Открыта всем людям установки: «публичный» чат без категории, рождённый личным (Т05.38). */
  readonly everyone: boolean;
}

/** same — круг прежний; both — одним открылось, другим закрылось. */
export type CircleChange = 'same' | 'wider' | 'narrower' | 'both';

export interface ChangedCircle {
  readonly change: CircleChange;
  readonly before: Seen;
  readonly after: Seen;
}

export type SeenRole = Seen['roles'][number];

export const rolesOf = async (q: Q): Promise<SeenRole[]> =>
  (
    await q.query<SeenRole>(
      `SELECT r."id", r."name", r."builtin", (SELECT count(*)::int FROM "person_role" p WHERE p."roleId" = r."id") AS "people" FROM "role" r ORDER BY r."name", r."id"`,
    )
  ).rows;

/** Что о вещи нужно, чтобы показать её круг. */
export interface SeenThing {
  readonly kind: ThingKind;
  readonly authorId: string;
  readonly authorEmail: string;
  readonly personalOrigin: boolean;
  /** Личный файл, у которого открыто только название (5.26, Т16.69). */
  readonly titleOpen?: boolean;
  readonly checking: boolean;
  readonly bornPersonal: boolean;
}

/** Круг для экрана; вещь, закрытую от всех, кроме автора, не открывают ни роли, ни Мастер. */
export function seenBy(t: SeenThing, roles: readonly SeenRole[], c: Circle | null): Seen {
  const author = { id: t.authorId, email: t.authorEmail };
  if (c === null || t.personalOrigin || t.checking) return { author, master: false, roles: [], people: 0, title: c !== null && !t.checking && t.titleOpen === true, everyone: false };
  const title = c.visibility === 'public';
  return { author, master: !isPersonalSkill({ kind: t.kind, visibility: c.visibility }), roles: roles.filter((r) => c.roles.includes(r.id)), people: c.people.length, title, everyone: title && t.kind === 'chat' && t.bornPersonal && c.categoryIds.length === 0 };
}

export function changeOf(before: Seen, after: Seen): CircleChange {
  const more = (a: Seen, b: Seen): boolean =>
    (b.master && !a.master) || (b.title && !a.title) || (b.everyone && !a.everyone) || b.roles.some((r) => !a.roles.some((x) => x.id === r.id));
  const [opened, shut] = [more(before, after), more(after, before)];
  return opened ? (shut ? 'both' : 'wider') : shut ? 'narrower' : 'same';
}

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
