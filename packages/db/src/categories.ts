// Категории (карточка 5.1; Т16.28, Т16.31, Т16.40–Т16.42, Т16.47): дерево, кто что в нём видит и меняет, право человеку на
// ветку. Право проверяется здесь, в ядре. Вещи при удалении категории остаются (решение тимлида в #249).
import type pg from 'pg';
import { loadAccess, loadTree, lockAccess, type CategoryNode, type CategoryTree, type CategoryVisibility } from './access.js';
import { isUuid as isUuidText, type FieldChange, type Journal, type JournalActor } from './journal.js';
import { noteLost, skillHolders } from './skill-lost.js';
import { opens } from './things.js';
import { forgetReaders } from './version-readers.js';

export const MAX_CATEGORY_NAME = 200;

/** Категория глазами человека: что он может с ней сделать, решает ядро. */
export interface Category {
  readonly id: string;
  readonly name: string;
  /** Родитель; null — корень или родитель человеку не виден. */
  readonly parentId: string | null;
  /** Своя видимость категории; null — действует ближайшая сверху. */
  readonly visibility: CategoryVisibility | null;
  readonly own: boolean;
  readonly canAssign: boolean;
  /** Поставить на свой скилл, процесс или артефакт (Т16.49). */
  readonly canAssignOwn: boolean;
  readonly canCreateSub: boolean;
  /** Переименовать, сменить видимость, удалить, дать право человеку. */
  readonly canEdit: boolean;
}

/** Право человека на категорию и всё под ней (Т16.28). */
export interface CategoryPerson {
  readonly id: string;
  readonly email: string;
  readonly assign: boolean;
  readonly createSub: boolean;
}

export type CategoryError =
  | 'bad-name'
  | 'bad-parent'
  | 'bad-visibility'
  | 'bad-person'
  | 'bad-rights'
  | 'not-found'
  | 'forbidden'
  | 'own-role'
  | 'cycle'
  | 'has-children'
  | 'has-things';

/** count — сколько вещей в категории, при 'has-things'. */
export type CategoryResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: CategoryError; readonly count?: number };

export interface NewCategory {
  readonly name: unknown;
  readonly parentId?: unknown;
  readonly visibility?: unknown;
}

export interface CategoryPatch {
  readonly name?: unknown;
  readonly parentId?: unknown;
  readonly visibility?: unknown;
}

export interface Categories {
  /** Категории, видимые человеку (Т16.31), по названию. */
  listCategories(actor: JournalActor): Promise<Category[]>;
  /** Создать: Мастер, роль с правом (в корне и под видимой), человек с правом на ветку. Автор — действующее лицо. */
  createCategory(actor: JournalActor, input: NewCategory): Promise<CategoryResult<Category>>;
  /**
   * Имя и видимость — автор и Мастер; «личное» ставит и снимает только автор (Т16.42). Перенос меняет, какие роли видят
   * ветку, поэтому его делает Мастер или роль с правом задавать доступ — и не так, чтобы расширить доступ себе.
   * Вещи, которые уже в категории, видимость не меняют (Т16.41).
   */
  changeCategory(actor: JournalActor, id: string, patch: CategoryPatch): Promise<CategoryResult<Category>>;
  /**
   * Удалить: автор и Мастер. Есть подкатегории — has-children. Есть вещи — has-things с их числом, пока confirmed не равно
   * ему. Вещи остаются в базе без этой категории, видимость их не меняется.
   */
  deleteCategory(actor: JournalActor, id: string, confirmed?: number): Promise<CategoryResult<void>>;
  /** Кому дано право на категорию: видят автор и Мастер. */
  categoryPeople(actor: JournalActor, id: string): Promise<CategoryResult<CategoryPerson[]>>;
  grantCategory(
    actor: JournalActor,
    id: string,
    personId: string,
    rights: { readonly assign?: unknown; readonly createSub?: unknown },
  ): Promise<CategoryResult<void>>;
  revokeCategory(actor: JournalActor, id: string, personId: string): Promise<CategoryResult<void>>;
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && isUuidText(v);

const isVisibility = (v: unknown): v is CategoryVisibility => v === 'personal' || v === 'public' || v === 'hidden';

function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= MAX_CATEGORY_NAME ? t : null;
}

export function createCategories(pool: pg.Pool, journal: Journal): Categories {
  /** Изменение дерева: под исключительным замком, право и дерево читаются уже под ним. */
  async function changing<T>(work: (client: pg.PoolClient) => Promise<CategoryResult<T>>): Promise<CategoryResult<T>> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockAccess(client, 'change');
      const result = await work(client);
      if (result.ok) await forgetReaders(client, opens);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });
  const fail = (error: CategoryError): { ok: false; error: CategoryError } => ({ ok: false, error });
  const canEdit = (tree: CategoryTree, master: boolean, id: string): boolean => master || tree.own(id);

  function toCategory(tree: CategoryTree, master: boolean, c: CategoryNode): Category {
    return {
      id: c.id,
      name: c.name,
      parentId: c.parentId !== null && tree.visible(c.parentId) ? c.parentId : null,
      visibility: c.visibility,
      own: tree.own(c.id),
      canAssign: tree.canAssign(c.id),
      canAssignOwn: tree.canAssignOwn(c.id),
      canCreateSub: tree.canCreateSub(c.id),
      canEdit: canEdit(tree, master, c.id),
    };
  }

  async function reread(client: pg.PoolClient, actor: JournalActor, id: string): Promise<Category> {
    const access = await loadAccess(client, actor.id);
    const tree = await loadTree(client, access);
    return toCategory(tree, access.master, tree.nodes.get(id) as CategoryNode);
  }

  /** Категория, которой человек распоряжается: не видит — not-found, видит чужую — forbidden. */
  async function editable(q: pg.Pool | pg.PoolClient, actor: JournalActor, id: string): Promise<CategoryResult<{ node: CategoryNode; tree: CategoryTree }>> {
    if (!isUuid(actor.id) || !isUuid(id)) return fail('not-found');
    const access = await loadAccess(q, actor.id);
    const tree = await loadTree(q, access);
    const node = tree.nodes.get(id.toLowerCase());
    if (node === undefined || !tree.visible(node.id)) return fail('not-found');
    if (!canEdit(tree, access.master, node.id)) return fail('forbidden');
    return { ok: true, value: { node, tree } };
  }

  return {
    async listCategories(actor) {
      if (!isUuid(actor.id)) return [];
      const access = await loadAccess(pool, actor.id);
      const tree = await loadTree(pool, access);
      return [...tree.nodes.values()].filter((c) => tree.visible(c.id)).map((c) => toCategory(tree, access.master, c));
    },

    async createCategory(actor, input) {
      if (!isUuid(actor.id)) return fail('forbidden');
      return changing(async (client): Promise<CategoryResult<Category>> => {
        const access = await loadAccess(client, actor.id);
        const tree = await loadTree(client, access);
        // Сначала право: у кого его нет вовсе, не узнаёт, верен ли запрос.
        if (!access.createCategories && ![...tree.nodes.keys()].some((id) => tree.canCreateSub(id))) return fail('forbidden');
        const name = cleanName(input.name);
        if (name === null) return fail('bad-name');
        const visibility = input.visibility ?? null;
        if (visibility !== null && !isVisibility(visibility)) return fail('bad-visibility');
        let parent: CategoryNode | null = null;
        if (input.parentId !== undefined && input.parentId !== null) {
          const found = isUuid(input.parentId) ? tree.nodes.get(input.parentId.toLowerCase()) : undefined;
          if (found === undefined || !tree.visible(found.id)) return fail('bad-parent');
          if (!tree.canCreateSub(found.id)) return fail('forbidden');
          parent = found;
        } else if (!access.createCategories) return fail('forbidden');
        const r = await client.query<{ id: string }>(
          'INSERT INTO "category" ("name", "parentId", "authorId", "visibility") VALUES ($1, $2, $3, $4) RETURNING "id"',
          [name, parent?.id ?? null, actor.id, visibility],
        );
        const id = r.rows[0]?.id;
        if (id === undefined) throw new Error('категория: база не вернула id');
        const change: Record<string, FieldChange> = {};
        const inPersonal = visibility === 'personal' || (parent !== null && tree.up(parent.id).some((n) => n.visibility === 'personal'));
        if (!inPersonal) change['name'] = { after: name };
        change['parent'] = { after: parent === null ? null : tree.journalName(parent.id) };
        if (visibility !== null) change['visibility'] = { after: visibility };
        await journal.record({ action: 'category.created', person: person(actor), object: { type: 'category', id }, change });
        return { ok: true, value: await reread(client, actor, id) };
      });
    },

    async changeCategory(actor, id, patch) {
      if (!isUuid(actor.id) || !isUuid(id)) return fail('not-found');
      return changing(async (client): Promise<CategoryResult<Category>> => {
        const access = await loadAccess(client, actor.id);
        const tree = await loadTree(client, access);
        const node = tree.nodes.get(id.toLowerCase());
        if (node === undefined || !tree.visible(node.id)) return fail('not-found');
        const change: Record<string, FieldChange> = {};
        let { name, visibility, parentId } = node;

        if (patch.name !== undefined || patch.visibility !== undefined) {
          if (!canEdit(tree, access.master, node.id)) return fail('forbidden');
        }
        if (patch.parentId !== undefined && !access.grantAccess) return fail('forbidden');

        if (patch.name !== undefined) {
          const clean = cleanName(patch.name);
          if (clean === null) return fail('bad-name');
          name = clean;
        }
        if (patch.visibility !== undefined) {
          if (patch.visibility !== null && !isVisibility(patch.visibility)) return fail('bad-visibility');
          visibility = patch.visibility;
          // «Личное» ставит и снимает только автор категории, Мастер на чужую — нет (Т16.42).
          if (visibility !== node.visibility && (visibility === 'personal' || node.visibility === 'personal') && !tree.own(node.id)) {
            return fail('forbidden');
          }
        }
        if (patch.parentId !== undefined) {
          let target: CategoryNode | null = null;
          if (patch.parentId !== null) {
            const found = isUuid(patch.parentId) ? tree.nodes.get(patch.parentId.toLowerCase()) : undefined;
            if (found === undefined || !tree.visible(found.id)) return fail('bad-parent');
            if (tree.up(found.id).some((n) => n.id === node.id)) return fail('cycle');
            target = found;
          }
          parentId = target?.id ?? null;
          // Не Мастер не расширяет доступ своей роли переносом ветки под то, что ей открыто.
          if (
            !access.master &&
            access.roleId !== null &&
            target !== null &&
            tree.rolesOpening([target.id]).has(access.roleId) &&
            !tree.rolesOpening([node.id]).has(access.roleId)
          ) {
            return fail('own-role');
          }
          if (parentId !== node.parentId) {
            change['parent'] = {
              before: node.parentId === null ? null : tree.journalName(node.parentId),
              after: parentId === null ? null : tree.journalName(parentId),
            };
          }
        }
        if (name !== node.name) {
          // Названия личной категории в журнале нет: ни прежнего, ни нового.
          const closed = visibility === 'personal' || tree.journalName(node.id) === node.id;
          change['name'] = closed ? { before: node.id, after: node.id } : { before: node.name, after: name };
        }
        if (visibility !== node.visibility) change['visibility'] = { before: node.visibility, after: visibility };
        if (Object.keys(change).length > 0) {
          const holders = parentId === node.parentId ? null : await skillHolders(client, { categoryIds: [node.id] });
          await client.query('UPDATE "category" SET "name" = $2, "visibility" = $3, "parentId" = $4 WHERE "id" = $1', [node.id, name, visibility, parentId]);
          await noteLost(client, holders);
          await journal.record({ action: 'category.changed', person: person(actor), object: { type: 'category', id: node.id }, change });
        }
        return { ok: true, value: await reread(client, actor, node.id) };
      });
    },

    async deleteCategory(actor, id, confirmed) {
      return changing(async (client): Promise<CategoryResult<void>> => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        const { node, tree } = found.value;
        if ([...tree.nodes.values()].some((c) => c.parentId === node.id)) return fail('has-children');
        const n = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM "thing_category" WHERE "categoryId" = $1', [node.id]);
        const count = n.rows[0]?.n ?? 0;
        if (count > 0 && confirmed !== count) return { ok: false, error: 'has-things', count };
        const holders = await skillHolders(client, { categoryIds: [node.id] });
        await client.query('DELETE FROM "thing_category" WHERE "categoryId" = $1', [node.id]);
        await client.query('DELETE FROM "category" WHERE "id" = $1', [node.id]);
        await noteLost(client, holders);
        await journal.record({
          action: 'category.deleted',
          person: person(actor),
          object: { type: 'category', id: node.id },
          change: { name: { before: tree.journalName(node.id) }, 'things-left': { after: count } },
        });
        return { ok: true, value: undefined };
      });
    },

    async categoryPeople(actor, id) {
      const found = await editable(pool, actor, id);
      if (!found.ok) return found;
      const r = await pool.query<CategoryPerson>(
        `SELECT u."id", u."email", g."canAssign" AS "assign", g."canCreateSub" AS "createSub"
         FROM "category_grant" g JOIN "user" u ON u."id" = g."userId" WHERE g."categoryId" = $1 ORDER BY u."email"`,
        [found.value.node.id],
      );
      return { ok: true, value: r.rows };
    },

    async grantCategory(actor, id, personId, rights) {
      return changing(async (client): Promise<CategoryResult<void>> => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        const { node, tree } = found.value;
        const { assign = false, createSub = false } = rights;
        if (typeof assign !== 'boolean' || typeof createSub !== 'boolean' || (!assign && !createSub)) return fail('bad-rights');
        if (!isUuid(personId)) return fail('bad-person');
        // «Людям ниже себя»: иерархии ролей до этапа 10 нет, поэтому любому, кроме Мастера (договор #249).
        const who = await client.query<{ id: string; email: string }>(
          `SELECT u."id", u."email" FROM "user" u WHERE u."id" = $1
             AND NOT EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = u."id")`,
          [personId],
        );
        const to = who.rows[0];
        if (to === undefined) return fail('bad-person');
        const was = await client.query<{ assign: boolean; createSub: boolean }>(
          'SELECT "canAssign" AS "assign", "canCreateSub" AS "createSub" FROM "category_grant" WHERE "categoryId" = $1 AND "userId" = $2',
          [node.id, to.id],
        );
        const before = was.rows[0];
        if (before?.assign === assign && before.createSub === createSub) return { ok: true, value: undefined };
        await client.query(
          `INSERT INTO "category_grant" ("categoryId", "userId", "canAssign", "canCreateSub", "grantedBy") VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT ("categoryId", "userId") DO UPDATE SET "canAssign" = EXCLUDED."canAssign", "canCreateSub" = EXCLUDED."canCreateSub",
             "grantedBy" = EXCLUDED."grantedBy", "grantedAt" = now()`,
          [node.id, to.id, assign, createSub, actor.id],
        );
        await journal.record({
          action: 'category.right-granted',
          person: person(actor),
          object: { type: 'category', id: node.id },
          change: {
            name: { after: tree.journalName(node.id) },
            grantee: { after: to.email },
            'assign-categories': { before: before?.assign === true ? 'on' : 'off', after: assign ? 'on' : 'off' },
            'create-categories': { before: before?.createSub === true ? 'on' : 'off', after: createSub ? 'on' : 'off' },
          },
        });
        return { ok: true, value: undefined };
      });
    },

    async revokeCategory(actor, id, personId) {
      return changing(async (client): Promise<CategoryResult<void>> => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        const { node, tree } = found.value;
        if (!isUuid(personId)) return fail('bad-person');
        const r = await client.query<{ email: string }>(
          `DELETE FROM "category_grant" g USING "user" u
           WHERE g."categoryId" = $1 AND g."userId" = $2 AND u."id" = g."userId" RETURNING u."email"`,
          [node.id, personId],
        );
        const email = r.rows[0]?.email;
        if (email !== undefined) {
          await journal.record({
            action: 'category.right-revoked',
            person: person(actor),
            object: { type: 'category', id: node.id },
            change: { name: { after: tree.journalName(node.id) }, grantee: { before: email } },
          });
        }
        return { ok: true, value: undefined };
      });
    },
  };
}
