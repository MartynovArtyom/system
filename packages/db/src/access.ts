// Права человека и дерево категорий глазами человека (карточка 5.1). Общее для ролей, категорий и вещей: одно место,
// где решается, какие категории человек видит, какие вправе присвоить и под какими создавать подкатегории.
// «Кто открывает вещь» решает не этот файл, а условие opens в things.ts.
import type pg from 'pg';

type Queryable = pg.Pool | pg.PoolClient;

/** Видимости от самой закрытой к самой открытой (Т16.40: действует самая закрытая). */
const BY_STRICTNESS = ['personal', 'hidden', 'public'] as const;
export type CategoryVisibility = (typeof BY_STRICTNESS)[number];

const strictness = (v: CategoryVisibility): number => BY_STRICTNESS.indexOf(v);

/** Самая закрытая из названных; ни одной — null. */
export function strictest(list: readonly (CategoryVisibility | null)[]): CategoryVisibility | null {
  let out: CategoryVisibility | null = null;
  for (const v of list) if (v !== null && (out === null || strictness(v) < strictness(out))) out = v;
  return out;
}

/** Стала ли видимость менее закрытой. */
export const isLooser = (before: CategoryVisibility, after: CategoryVisibility): boolean => strictness(after) > strictness(before);

/** Виды вещей, загрузку которых разрешает роль (Т11.17). */
export const UPLOAD_KINDS = ['file', 'record'] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];
export const isUploadKind = (v: unknown): v is UploadKind => typeof v === 'string' && (UPLOAD_KINDS as readonly string[]).includes(v);

/** Права человека по его роли; у Мастера — все. */
export interface Rights {
  readonly createCategories: boolean;
  readonly assignCategories: boolean;
  readonly grantAccess: boolean;
  /** Создавать скиллы и артефакты (Т11.37); уже созданные правит и без этого права. */
  readonly createSkills: boolean;
  readonly upload: readonly UploadKind[];
}

export interface Access extends Rights {
  readonly personId: string;
  readonly master: boolean;
  readonly roleId: string | null;
  /** Получает уведомления безопасности (5.8; Т14.06). Не в Rights: рядовому человеку о них не сообщается (Т17.08). */
  readonly securityNotices: boolean;
  /** Менять срок хранения копий (6.154; Т01.21). */
  readonly backupKeep: boolean;
}

/** Права читаются из базы при каждом обращении: смена роли действует со следующего запроса. */
export async function loadAccess(q: Queryable, personId: string): Promise<Access> {
  const r = await q.query<{
    master: boolean;
    roleId: string | null;
    create: boolean | null;
    assign: boolean | null;
    grant: boolean | null;
    security: boolean | null;
    skills: boolean | null;
    keep: boolean | null;
    upload: UploadKind[] | null;
  }>(
    `SELECT EXISTS (SELECT 1 FROM "installation" WHERE "masterUserId" = $1) AS "master", r."id" AS "roleId",
            r."canCreateCategories" AS "create", r."canAssignCategories" AS "assign", r."canGrantAccess" AS "grant", r."securityNotices" AS "security", r."canCreateSkills" AS "skills", r."canSetBackupKeep" AS "keep",
            r."uploadKinds" AS "upload"
     FROM (SELECT 1) one LEFT JOIN "person_role" p ON p."userId" = $1 LEFT JOIN "role" r ON r."id" = p."roleId"`,
    [personId],
  );
  const row = r.rows[0];
  if (row?.master === true) {
    return { personId, master: true, roleId: null, createCategories: true, assignCategories: true, grantAccess: true, securityNotices: true, createSkills: true, backupKeep: true, upload: UPLOAD_KINDS };
  }
  return {
    personId,
    master: false,
    roleId: row?.roleId ?? null,
    createCategories: row?.create === true,
    assignCategories: row?.assign === true,
    grantAccess: row?.grant === true,
    securityNotices: row?.security === true,
    createSkills: row?.skills === true,
    backupKeep: row?.keep === true,
    upload: row?.upload ?? [],
  };
}

/** Кому приходят уведомления безопасности (Т14.06, Т17.24): Мастер и люди, у чьей роли есть эта опция. По порядку id. */
export async function securityRecipients(q: Queryable): Promise<{ readonly id: string; readonly email: string }[]> {
  const r = await q.query<{ id: string; email: string }>(
    `SELECT u."id", u."email" FROM "user" u
      WHERE EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = u."id")
         OR EXISTS (SELECT 1 FROM "person_role" p JOIN "role" r ON r."id" = p."roleId" WHERE p."userId" = u."id" AND r."securityNotices")
      ORDER BY u."id"`,
  );
  return r.rows;
}

const LOCK_KEY = 1_797_320_001;

/**
 * Замок дерева категорий и ролей на время транзакции. Правка дерева, ролей и доступа — исключительный; присвоение
 * категорий вещи — общий. Так перенос не замкнёт дерево двумя встречными запросами, а категорию не удалят, пока её
 * присваивают. Берётся первым, до замков строк.
 */
export async function lockAccess(client: pg.PoolClient, mode: 'change' | 'use'): Promise<void> {
  await client.query(mode === 'change' ? 'SELECT pg_advisory_xact_lock($1)' : 'SELECT pg_advisory_xact_lock_shared($1)', [LOCK_KEY]);
}

export interface CategoryNode {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly authorId: string | null;
  readonly visibility: CategoryVisibility | null;
}

/** Дерево категорий, как его видит один человек. */
export interface CategoryTree {
  readonly nodes: ReadonlyMap<string, CategoryNode>;
  /** Сама категория и всё выше неё. */
  up(id: string): CategoryNode[];
  /**
   * Видна ли категория в списке: Мастеру — все; иначе открытые роли, свои и те, на которые дали право, — с подкатегориями;
   * роли с правом «задавать доступ» — все. Чужая личная категория и всё под ней видны только автору и Мастеру.
   */
  visible(id: string): boolean;
  own(id: string): boolean;
  /** Вправе присваивать (Т16.32): только из видимых. */
  canAssign(id: string): boolean;
  /**
   * Вправе поставить на свой скилл, процесс или артефакт (Т16.49): права присваивать не нужно, но категория должна быть
   * доступна роли (Т16.31) или быть своей. Видеть её только по праву «задавать доступ» мало.
   */
  canAssignOwn(id: string): boolean;
  /** Вправе создать подкатегорию (Т16.28). */
  canCreateSub(id: string): boolean;
  /** Видимость, которую получит вещь: своя у категории или ближайшая сверху. */
  effectiveVisibility(id: string): CategoryVisibility | null;
  /** Роли, которым открыта вещь с этими категориями: открыта сама категория или любая выше (Т16.31). */
  rolesOpening(ids: readonly string[]): Set<string>;
  /** Название для журнала: у личной категории — только id. */
  journalName(id: string): string;
}

export async function loadTree(q: Queryable, access: Access): Promise<CategoryTree> {
  const cats = await q.query<CategoryNode>('SELECT "id", "name", "parentId", "authorId", "visibility" FROM "category" ORDER BY "name", "id"');
  const opened = await q.query<{ roleId: string; categoryId: string }>('SELECT "roleId", "categoryId" FROM "role_category"');
  const grants = await q.query<{ categoryId: string; canAssign: boolean; canCreateSub: boolean }>(
    'SELECT "categoryId", "canAssign", "canCreateSub" FROM "category_grant" WHERE "userId" = $1',
    [access.personId],
  );
  return buildTree(access, cats.rows, opened.rows, grants.rows);
}

export function buildTree(
  access: Access,
  categories: readonly CategoryNode[],
  opened: readonly { readonly roleId: string; readonly categoryId: string }[],
  grants: readonly { readonly categoryId: string; readonly canAssign: boolean; readonly canCreateSub: boolean }[],
): CategoryTree {
  const nodes = new Map(categories.map((c) => [c.id, c]));
  const rolesOf = new Map<string, string[]>();
  for (const o of opened) rolesOf.set(o.categoryId, [...(rolesOf.get(o.categoryId) ?? []), o.roleId]);
  const grantOf = new Map(grants.map((g) => [g.categoryId, g]));

  const up = (id: string): CategoryNode[] => {
    const out: CategoryNode[] = [];
    for (let n = nodes.get(id); n !== undefined && !out.includes(n); n = n.parentId === null ? undefined : nodes.get(n.parentId)) out.push(n);
    return out;
  };
  const own = (id: string): boolean => nodes.get(id)?.authorId === access.personId;
  const visible = (id: string): boolean => {
    if (!nodes.has(id)) return false;
    if (access.master || own(id)) return true;
    const chain = up(id);
    if (chain.some((n) => n.visibility === 'personal' && !own(n.id))) return false;
    for (const n of chain) {
      if (own(n.id) || grantOf.has(n.id)) return true;
      if (access.roleId !== null && (rolesOf.get(n.id) ?? []).includes(access.roleId)) return true;
    }
    return access.grantAccess;
  };

  const canAssign = (id: string): boolean =>
    visible(id) && (access.master || access.assignCategories || own(id) || up(id).some((n) => grantOf.get(n.id)?.canAssign === true));
  const ofRole = (n: CategoryNode): boolean => own(n.id) || (access.roleId !== null && (rolesOf.get(n.id) ?? []).includes(access.roleId));

  return {
    nodes,
    up,
    visible,
    own,
    canAssign,
    canAssignOwn: (id) => canAssign(id) || (visible(id) && up(id).some(ofRole)),
    canCreateSub: (id) =>
      visible(id) && (access.master || access.createCategories || up(id).some((n) => grantOf.get(n.id)?.canCreateSub === true)),
    effectiveVisibility: (id) => up(id).find((n) => n.visibility !== null)?.visibility ?? null,
    rolesOpening: (ids) => new Set(ids.flatMap((id) => up(id).flatMap((n) => rolesOf.get(n.id) ?? []))),
    journalName: (id) => (up(id).some((n) => n.visibility === 'personal') ? id : (nodes.get(id)?.name ?? id)),
  };
}
