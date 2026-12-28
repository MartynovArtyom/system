// Роли (карточка 5.1; Т11.16–Т11.18, Т11.25, Т11.26, Т16.31). Мастер — тот, кого записал установщик; его роль показана в
// списке, но не меняется и никому не назначается. Право проверяется здесь, в ядре.
import type pg from 'pg';
import { UPLOAD_KINDS, isUploadKind, loadAccess, loadTree, lockAccess, type Access, type CategoryTree, type Rights, type UploadKind } from './access.js';
import { isUuid as isUuidText, type FieldChange, type Journal, type JournalActor, type JsonValue } from './journal.js';
import { noteLost, skillHolders } from './skill-lost.js';
import { opens } from './things.js';
import { forgetReaders } from './version-readers.js';

export const MAX_ROLE_NAME = 200;
const MAX_IDS = 1_000;

export type BuiltinRole = 'master' | 'user';

export interface RoleRights {
  readonly createCategories: boolean;
  readonly assignCategories: boolean;
  readonly grantAccess: boolean;
  /** Получает уведомления безопасности (карточка 5.8; Т14.06). */
  readonly securityNotices: boolean;
  /** Создавать скиллы и артефакты (карточка 6.1; Т11.37). У новой роли включено. */
  readonly createSkills: boolean;
  /** Менять срок хранения копий (карточка 6.154; Т01.21). */
  readonly backupKeep: boolean;
}

export interface Role {
  readonly id: string;
  /** Роль из коробки: имя на экране — по этому коду, на языке человека. */
  readonly builtin: BuiltinRole | null;
  readonly name: string;
  /** Сколько людей с этой ролью. */
  readonly people: number;
  readonly rights: RoleRights;
  /** Что роль может грузить в базу (Т11.17). */
  readonly upload: readonly UploadKind[];
  /** Открытые роли категории, из видимых смотрящему; подкатегории открыты вместе с ними (Т16.31). */
  readonly categoryIds: string[];
  /** Что Система ставит на загруженное ролью: кому видно (Т11.18). */
  readonly uploadCategoryIds: string[];
}

export type RoleError =
  | 'bad-name'
  | 'bad-rights'
  | 'bad-upload'
  | 'bad-category'
  | 'bad-role'
  | 'not-found'
  | 'forbidden'
  | 'own-role'
  | 'builtin-role'
  | 'role-in-use';

/** count — сколько людей с ролью, при 'role-in-use'. */
export type RoleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RoleError; readonly count?: number };

/** Права человека и его роль; у Мастера и у человека без роли roleId — null. */
export interface PersonRights extends Rights {
  readonly roleId: string | null;
  readonly backupKeep: boolean;
}

export interface Roles {
  /** Права человека сейчас. */
  rightsOf(personId: string): Promise<PersonRights>;
  /** Мастер ли он сейчас. */
  isMaster(personId: string): Promise<boolean>;
  /** Список ролей: Мастер и роль с правом задавать доступ. Роли коробки первыми. */
  listRoles(actor: JournalActor): Promise<RoleResult<Role[]>>;
  /** Создать, переименовать, дать права, удалить, назначить — только Мастер (Т11.01). */
  createRole(actor: JournalActor, input: { readonly name: unknown }): Promise<RoleResult<Role>>;
  changeRole(actor: JournalActor, id: string, patch: { readonly name?: unknown; readonly rights?: unknown }): Promise<RoleResult<Role>>;
  /** Роль с людьми не удаляется: role-in-use с их числом. */
  deleteRole(actor: JournalActor, id: string): Promise<RoleResult<void>>;
  /**
   * Категории роли, что она грузит и кому видно загруженное: Мастер и роль с правом задавать доступ, но не самой себе.
   * Списки — целиком; категории, не видимые действующему лицу, остаются как были.
   */
  setRoleAccess(
    actor: JournalActor,
    id: string,
    input: { readonly categoryIds?: unknown; readonly upload?: unknown; readonly uploadCategoryIds?: unknown },
  ): Promise<RoleResult<Role>>;
  assignRole(actor: JournalActor, personId: string, roleId: unknown): Promise<RoleResult<void>>;
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && isUuidText(v);

function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= MAX_ROLE_NAME ? t : null;
}

const RIGHT_KEYS = ['createCategories', 'assignCategories', 'grantAccess', 'securityNotices', 'createSkills', 'backupKeep'] as const;
/** Имена прав в журнале — коды закрытого списка. */
const RIGHT_FIELDS = { createCategories: 'create-categories', assignCategories: 'assign-categories', grantAccess: 'grant-access', securityNotices: 'security-notices', createSkills: 'create-skills', backupKeep: 'set-backup-days' } as const;

function cleanRights(v: unknown): Partial<RoleRights> | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Partial<Record<keyof RoleRights, boolean>> = {};
  for (const [key, value] of Object.entries(v)) {
    if (!(RIGHT_KEYS as readonly string[]).includes(key) || typeof value !== 'boolean') return null;
    out[key as keyof RoleRights] = value;
  }
  return out;
}

interface RoleRow {
  id: string;
  builtin: BuiltinRole | null;
  name: string;
  people: number;
  createCategories: boolean;
  assignCategories: boolean;
  grantAccess: boolean;
  securityNotices: boolean;
  createSkills: boolean;
  backupKeep: boolean;
  upload: UploadKind[];
  categoryIds: string[];
  uploadCategoryIds: string[];
}

const ROLE_SELECT = `SELECT r."id", r."builtin", r."name",
  CASE WHEN r."builtin" = 'master' THEN (SELECT count(*)::int FROM "installation")
       ELSE (SELECT count(*)::int FROM "person_role" p WHERE p."roleId" = r."id") END AS "people",
  r."canCreateCategories" AS "createCategories", r."canAssignCategories" AS "assignCategories", r."canGrantAccess" AS "grantAccess",
  r."securityNotices",
  r."canCreateSkills" AS "createSkills", r."canSetBackupKeep" AS "backupKeep",
  r."uploadKinds" AS "upload",
  ARRAY(SELECT c."categoryId"::text FROM "role_category" c WHERE c."roleId" = r."id" ORDER BY c."categoryId") AS "categoryIds",
  ARRAY(SELECT c."categoryId"::text FROM "role_upload_category" c WHERE c."roleId" = r."id" ORDER BY c."categoryId") AS "uploadCategoryIds"
  FROM "role" r`;

export function createRoles(pool: pg.Pool, journal: Journal): Roles {
  async function changing<T>(work: (client: pg.PoolClient) => Promise<RoleResult<T>>): Promise<RoleResult<T>> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockAccess(client, 'change');
      const result = await work(client);
      if (result.ok) await forgetReaders(client, opens);
      // Отказ ничего не меняет, даже если часть запроса уже записана.
      await client.query(result.ok ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });
  const fail = (error: RoleError): { ok: false; error: RoleError } => ({ ok: false, error });
  /** Имя в журнале: у роли коробки — код, его переводит экран. */
  const journalName = (r: { builtin: BuiltinRole | null; name: string }): string => (r.builtin === null ? r.name : `role-${r.builtin}`);

  function toRole(tree: CategoryTree, r: RoleRow): Role {
    const master = r.builtin === 'master';
    return {
      id: r.id,
      builtin: r.builtin,
      name: r.name,
      people: r.people,
      rights: {
        createCategories: master || r.createCategories,
        assignCategories: master || r.assignCategories,
        grantAccess: master || r.grantAccess,
        securityNotices: master || r.securityNotices,
        createSkills: master || r.createSkills,
        backupKeep: master || r.backupKeep,
      },
      upload: master ? UPLOAD_KINDS : r.upload,
      categoryIds: r.categoryIds.filter((id) => tree.visible(id)),
      uploadCategoryIds: r.uploadCategoryIds.filter((id) => tree.visible(id)),
    };
  }

  async function find(q: pg.PoolClient, id: unknown): Promise<RoleRow | null> {
    if (!isUuid(id)) return null;
    const r = await q.query<RoleRow>(`${ROLE_SELECT} WHERE r."id" = $1`, [id]);
    return r.rows[0] ?? null;
  }

  async function reread(q: pg.PoolClient, access: Access, id: string): Promise<Role> {
    return toRole(await loadTree(q, access), (await find(q, id)) as RoleRow);
  }

  const isMaster = async (q: pg.PoolClient, actor: JournalActor): Promise<boolean> => isUuid(actor.id) && (await loadAccess(q, actor.id)).master;

  /** Список категорий из запроса: только видимые; невидимые прежние сохраняются. null — неверный список. */
  function mergeCategories(tree: CategoryTree, input: unknown, before: readonly string[]): string[] | null {
    if (!Array.isArray(input) || input.length > MAX_IDS || !input.every(isUuid)) return null;
    const ids = input.map((v) => v.toLowerCase());
    if (!ids.every((id) => tree.visible(id))) return null;
    return [...new Set([...before.filter((id) => !tree.visible(id)), ...ids])].sort();
  }

  async function replaceCategories(q: pg.PoolClient, table: 'role_category' | 'role_upload_category', roleId: string, ids: string[]): Promise<void> {
    await q.query(`DELETE FROM "${table}" WHERE "roleId" = $1`, [roleId]);
    if (ids.length > 0) await q.query(`INSERT INTO "${table}" ("roleId", "categoryId") SELECT $1, unnest($2::uuid[])`, [roleId, ids]);
  }

  return {
    async rightsOf(personId) {
      if (!isUuid(personId)) return { roleId: null, createCategories: false, assignCategories: false, grantAccess: false, createSkills: false, backupKeep: false, upload: [] };
      const { roleId, createCategories, assignCategories, grantAccess, createSkills, backupKeep, upload } = await loadAccess(pool, personId);
      return { roleId, createCategories, assignCategories, grantAccess, createSkills, backupKeep, upload };
    },

    isMaster: async (personId) => isUuid(personId) && (await loadAccess(pool, personId)).master,

    async listRoles(actor) {
      if (!isUuid(actor.id)) return fail('forbidden');
      const access = await loadAccess(pool, actor.id);
      if (!access.grantAccess) return fail('forbidden');
      const tree = await loadTree(pool, access);
      const r = await pool.query<RoleRow>(`${ROLE_SELECT} ORDER BY r."builtin" NULLS LAST, r."name", r."id"`);
      return { ok: true, value: r.rows.map((row) => toRole(tree, row)) };
    },

    async createRole(actor, input) {
      return changing(async (client): Promise<RoleResult<Role>> => {
        if (!(await isMaster(client, actor))) return fail('forbidden');
        const name = cleanName(input.name);
        if (name === null) return fail('bad-name');
        const r = await client.query<{ id: string }>('INSERT INTO "role" ("name") VALUES ($1) RETURNING "id"', [name]);
        const id = r.rows[0]?.id;
        if (id === undefined) throw new Error('роль: база не вернула id');
        await journal.record({ action: 'role.created', person: person(actor), object: { type: 'role', id }, change: { name: { after: name } } });
        return { ok: true, value: await reread(client, await loadAccess(client, actor.id), id) };
      });
    },

    async changeRole(actor, id, patch) {
      return changing(async (client): Promise<RoleResult<Role>> => {
        if (!(await isMaster(client, actor))) return fail('forbidden');
        const role = await find(client, id);
        if (role === null) return fail('not-found');
        const name = patch.name === undefined ? role.name : cleanName(patch.name);
        if (name === null) return fail('bad-name');
        const rights = patch.rights === undefined ? {} : cleanRights(patch.rights);
        if (rights === null) return fail('bad-rights');
        if (role.builtin === 'master' || (role.builtin !== null && patch.name !== undefined)) return fail('builtin-role');
        const change: Record<string, FieldChange> = {};
        if (name !== role.name) change['name'] = { before: role.name, after: name };
        const next = { createCategories: role.createCategories, assignCategories: role.assignCategories, grantAccess: role.grantAccess, securityNotices: role.securityNotices, createSkills: role.createSkills, backupKeep: role.backupKeep, ...rights };
        for (const key of RIGHT_KEYS) {
          if (next[key] !== role[key]) change[RIGHT_FIELDS[key]] = { before: role[key] ? 'on' : 'off', after: next[key] ? 'on' : 'off' };
        }
        if (Object.keys(change).length > 0) {
          await client.query(
            'UPDATE "role" SET "name" = $2, "canCreateCategories" = $3, "canAssignCategories" = $4, "canGrantAccess" = $5, "securityNotices" = $6, "canCreateSkills" = $7, "canSetBackupKeep" = $8 WHERE "id" = $1',
            [role.id, name, next.createCategories, next.assignCategories, next.grantAccess, next.securityNotices, next.createSkills, next.backupKeep],
          );
          // Какая роль — видно и тогда, когда имя не менялось.
          await journal.record({
            action: 'role.changed',
            person: person(actor),
            object: { type: 'role', id: role.id },
            change: { role: { after: journalName({ ...role, name }) }, ...change },
          });
        }
        return { ok: true, value: await reread(client, await loadAccess(client, actor.id), role.id) };
      });
    },

    async deleteRole(actor, id) {
      return changing(async (client): Promise<RoleResult<void>> => {
        if (!(await isMaster(client, actor))) return fail('forbidden');
        const role = await find(client, id);
        if (role === null) return fail('not-found');
        if (role.builtin !== null) return fail('builtin-role');
        if (role.people > 0) return { ok: false, error: 'role-in-use', count: role.people };
        await client.query('DELETE FROM "role" WHERE "id" = $1', [role.id]);
        await journal.record({ action: 'role.deleted', person: person(actor), object: { type: 'role', id: role.id }, change: { name: { before: role.name } } });
        return { ok: true, value: undefined };
      });
    },

    async setRoleAccess(actor, id, input) {
      return changing(async (client): Promise<RoleResult<Role>> => {
        if (!isUuid(actor.id)) return fail('forbidden');
        const access = await loadAccess(client, actor.id);
        if (!access.grantAccess) return fail('forbidden');
        const role = await find(client, id);
        if (role === null) return fail('not-found');
        if (role.builtin === 'master') return fail('builtin-role');
        // Себе доступ не расширяют.
        if (role.id === access.roleId) return fail('own-role');
        const tree = await loadTree(client, access);
        const change: Record<string, FieldChange> = {};
        const names = (ids: readonly string[]): JsonValue => ids.map((c) => tree.journalName(c));

        if (input.upload !== undefined) {
          if (!Array.isArray(input.upload) || !input.upload.every(isUploadKind)) return fail('bad-upload');
          const asked = input.upload;
          const upload = UPLOAD_KINDS.filter((k) => asked.includes(k));
          if (upload.join() !== role.upload.join()) {
            await client.query('UPDATE "role" SET "uploadKinds" = $2 WHERE "id" = $1', [role.id, upload]);
            for (const k of UPLOAD_KINDS) {
              const [was, now] = [role.upload.includes(k), upload.includes(k)];
              if (was !== now) change[`upload-${k}`] = { before: was ? 'on' : 'off', after: now ? 'on' : 'off' };
            }
          }
        }
        for (const [value, before, table, field] of [
          [input.categoryIds, role.categoryIds, 'role_category', 'categories'],
          [input.uploadCategoryIds, role.uploadCategoryIds, 'role_upload_category', 'upload-categories'],
        ] as const) {
          if (value === undefined) continue;
          const next = mergeCategories(tree, value, before);
          if (next === null) return fail('bad-category');
          if (next.join() === [...before].sort().join()) continue;
          const removed = table === 'role_category' ? before.filter((c) => !next.includes(c)) : [];
          const holders = removed.length > 0 ? await skillHolders(client, { roleId: role.id, categoryIds: removed }) : null;
          await replaceCategories(client, table, role.id, next);
          await noteLost(client, holders);
          change[field] = { before: names(before), after: names(next) };
        }
        if (Object.keys(change).length > 0) {
          await journal.record({
            action: 'role.access-changed',
            person: person(actor),
            object: { type: 'role', id: role.id },
            change: { role: { after: journalName(role) }, ...change },
          });
        }
        return { ok: true, value: await reread(client, access, role.id) };
      });
    },

    async assignRole(actor, personId, roleId) {
      return changing(async (client): Promise<RoleResult<void>> => {
        if (!(await isMaster(client, actor))) return fail('forbidden');
        if (!isUuid(personId)) return fail('not-found');
        const who = await client.query<{ id: string; email: string }>('SELECT "id", "email" FROM "user" WHERE "id" = $1', [personId]);
        const to = who.rows[0];
        if (to === undefined) return fail('not-found');
        const role = await find(client, roleId);
        if (role === null) return fail('bad-role');
        // Мастер один: его роль не назначают, и у него её не снимают.
        if (role.builtin === 'master' || (await loadAccess(client, to.id)).master) return fail('builtin-role');
        const was = await client.query<{ id: string; builtin: BuiltinRole | null; name: string }>(
          'SELECT r."id", r."builtin", r."name" FROM "person_role" p JOIN "role" r ON r."id" = p."roleId" WHERE p."userId" = $1',
          [to.id],
        );
        const before = was.rows[0];
        if (before?.id === role.id) return { ok: true, value: undefined };
        const holders = await skillHolders(client, { personId: to.id });
        await client.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2) ON CONFLICT ("userId") DO UPDATE SET "roleId" = EXCLUDED."roleId"', [
          to.id,
          role.id,
        ]);
        await noteLost(client, holders);
        await journal.record({
          action: 'role.assigned',
          person: person(actor),
          object: { type: 'user', id: to.id },
          change: { grantee: { after: to.email }, role: { before: before === undefined ? null : journalName(before), after: journalName(role) } },
        });
        return { ok: true, value: undefined };
      });
    },
  };
}
