// Роли, категории и доступ ролей на настоящем PostgreSQL (карточка 5.1, договор #249): Т11.16–Т11.18, Т11.20, Т11.25,
// Т11.26, Т16.28, Т16.31, Т16.32, Т16.40–Т16.42, Т16.47. Каждое право — с ним и без него; журнал; одновременные запросы.
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database, type NewThing, type People, type Role, type Roles, type Thing, type ThingPatch, type Things } from './index.js';
import { loadAccess, securityRecipients } from './access.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const PASSWORD = 'p'.repeat(16);
const MISSING = '00000000-0000-4000-8000-000000000000';
const quiet = () => undefined;
const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const OWN_DB = 'system_roles_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

interface Person {
  id: string;
  email: string;
}

const no = (error: string, count?: number) => ({ ok: false, error, ...(count === undefined ? {} : { count }) });

/** Предел теста: десятки запросов к базе, которую в тот же момент грузят другие файлы набора (как в things). */
describe.skipIf(url === '')('роли, категории и доступ на настоящем PostgreSQL', { timeout: 30_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let things: Things;
  let roles: Roles;
  let people: People;
  let journal: ReturnType<typeof memoryJournal>;
  let master: Person;
  let ann: Person;
  let bob: Person;
  let eve: Person;

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(`отказ: ${r.error}`);
    return r.value;
  }

  /** Человек приходит по приглашению — тем же путём, что в жизни. */
  async function invited(email: string): Promise<Person> {
    const inv = await people.createInvitation(email, master);
    if (!inv.ok) throw new Error(inv.error);
    const r = await people.acceptInvitation(inv.token, PASSWORD);
    if (!r.ok) throw new Error(r.error);
    return { id: r.userId, email };
  }

  interface Give {
    rights?: Partial<Role['rights']>;
    categoryIds?: string[];
    upload?: string[];
    uploadCategoryIds?: string[];
  }

  /** Новая роль с правами и доступом, назначенная человеку. */
  async function give(who: Person, { rights = {}, ...access }: Give, name = 'роль'): Promise<string> {
    const role = await good(roles.createRole(master, { name }));
    await good(roles.changeRole(master, role.id, { rights }));
    await good(roles.setRoleAccess(master, role.id, access));
    await good(roles.assignRole(master, who.id, role.id));
    return role.id;
  }

  const category = async (name: string, over: { parentId?: string; visibility?: string } = {}, by: Person = master): Promise<string> =>
    (await good(things.createCategory(by, { name, ...over }))).id;

  let n = 0;
  const thing = (by: Person, over: Partial<NewThing> = {}, personalOrigin = false): Promise<Thing> =>
    good(things.create(by, { kind: 'process', title: `вещь ${++n}`, ...over }, { personalOrigin }));

  const opens = async (who: Person, t: { id: string }) => (await things.get(who, t.id)).ok;
  const names = async (who: Person) => (await things.listCategories(who)).map((c) => c.name);
  const actions = () => journal.records.map((e) => e.action);

  beforeEach(async () => {
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    const m = await (await db.openAuth(journal)).createMaster('master@example.com', PASSWORD);
    if (!m.ok) throw new Error('установщик не прошёл');
    master = { id: m.userId, email: 'master@example.com' };
    things = db.openThings(journal);
    roles = db.openRoles(journal);
    people = db.openPeople(journal);
    ann = await invited('ann@example.com');
    bob = await invited('bob@example.com');
    eve = await invited('eve@example.com');
    journal.records.length = 0;
    return async () => {
      await db.close();
    };
  });

  describe('роли', () => {
    it('Т11.26: в свежей установке ровно две роли; приглашённый — пользователь без прав', async () => {
      const list = await good(roles.listRoles(master));
      expect(list.map((r) => [r.builtin, r.people])).toEqual([['master', 1], ['user', 3]]);
      expect(list[0]).toMatchObject({ rights: { createCategories: true, assignCategories: true, grantAccess: true, createSkills: true }, upload: ['file', 'record'] });
      expect(list[1]).toMatchObject({ rights: { createCategories: false, assignCategories: false, grantAccess: false, createSkills: true }, upload: [], categoryIds: [], uploadCategoryIds: [] });
      expect((await people.list()).map((p) => [p.email, p.role?.builtin])).toEqual([
        ['master@example.com', 'master'],
        ['ann@example.com', 'user'],
        ['bob@example.com', 'user'],
        ['eve@example.com', 'user'],
      ]);
      expect(await roles.rightsOf(ann.id)).toEqual({ roleId: expect.any(String) as string, createCategories: false, assignCategories: false, grantAccess: false, createSkills: true, backupKeep: false, upload: [] });
      expect(await roles.rightsOf(master.id)).toEqual({ roleId: null, createCategories: true, assignCategories: true, grantAccess: true, createSkills: true, backupKeep: true, upload: ['file', 'record'] });
      expect(await roles.rightsOf('кто-то')).toMatchObject({ roleId: null, grantAccess: false, upload: [] });
      expect(await Promise.all([master.id, ann.id, 'кто-то'].map((id) => roles.isMaster(id)))).toEqual([true, false, false]);
      expect((await roles.rightsOf(ann.id)).roleId).toBe(list.find((r) => r.builtin === 'user')?.id);
    });

    it('создать, переименовать, дать права, назначить, удалить — Мастер; каждое — в журнале с «было, стало»', async () => {
      const role = await good(roles.createRole(master, { name: '  HR ' }));
      expect(role).toMatchObject({ builtin: null, name: 'HR', people: 0 });
      expect(await good(roles.changeRole(master, role.id, { name: 'Кадры', rights: { assignCategories: true } }))).toMatchObject({ name: 'Кадры', rights: { assignCategories: true, grantAccess: false } });
      await good(roles.changeRole(master, role.id, { name: 'Кадры' }));
      await good(roles.assignRole(master, ann.id, role.id));
      await good(roles.assignRole(master, ann.id, role.id));
      expect(await roles.deleteRole(master, role.id)).toEqual(no('role-in-use', 1));
      const user = (await good(roles.listRoles(master))).find((r) => r.builtin === 'user');
      await good(roles.assignRole(master, ann.id, user?.id));
      await good(roles.deleteRole(master, role.id));
      expect(await good(roles.listRoles(master))).toHaveLength(2);
      expect(journal.records.map((e) => [e.action, e.change])).toEqual([
        ['role.created', { name: { after: 'HR' } }],
        ['role.changed', { role: { after: 'Кадры' }, name: { before: 'HR', after: 'Кадры' }, 'assign-categories': { before: 'off', after: 'on' } }],
        ['role.assigned', { grantee: { after: ann.email }, role: { before: 'role-user', after: 'Кадры' } }],
        ['role.assigned', { grantee: { after: ann.email }, role: { before: 'Кадры', after: 'role-user' } }],
        ['role.deleted', { name: { before: 'Кадры' } }],
      ]);
      expect(journal.records[2]).toMatchObject({ person: { id: master.id }, object: { type: 'user', id: ann.id } });
    });

    it('опция «уведомления безопасности» (5.8, Т14.06): ставится, читается обратно, в журнале — security-notices; у Мастера есть всегда', async () => {
      const role = await good(roles.createRole(master, { name: 'Охрана' }));
      expect(role.rights.securityNotices).toBe(false);
      await good(roles.assignRole(master, ann.id, role.id));
      const q = admin as unknown as Parameters<typeof loadAccess>[0];
      const given = async (): Promise<boolean[]> => [(await loadAccess(q, master.id)).securityNotices, (await loadAccess(q, ann.id)).securityNotices, (await loadAccess(q, bob.id)).securityNotices];
      const listed = async () => (await good(roles.listRoles(master))).map((r) => [r.builtin ?? r.name, r.rights.securityNotices]);
      expect(await given()).toEqual([true, false, false]);
      journal.records.length = 0;

      expect((await good(roles.changeRole(master, role.id, { rights: { securityNotices: true } }))).rights).toMatchObject({ securityNotices: true, grantAccess: false });
      expect(Object.fromEntries(await listed())).toEqual({ master: true, user: false, Охрана: true });
      expect(await given()).toEqual([true, true, false]);
      expect((await securityRecipients(q)).map((p) => p.id).sort()).toEqual([master.id, ann.id].sort());
      // Другое изменение роли опцию не сбрасывает.
      expect((await good(roles.changeRole(master, role.id, { name: 'Охрана 2' }))).rights.securityNotices).toBe(true);
      expect((await good(roles.changeRole(master, role.id, { rights: { securityNotices: false } }))).rights.securityNotices).toBe(false);
      expect(await given()).toEqual([true, false, false]);
      expect((await securityRecipients(q)).map((p) => p.id)).toEqual([master.id]);
      expect(journal.records.map((e) => e.change?.['security-notices'])).toEqual([{ before: 'off', after: 'on' }, undefined, { before: 'on', after: 'off' }]);
      expect(await roles.changeRole(ann, role.id, { rights: { securityNotices: true } })).toEqual(no('forbidden'));
    });

    it('без права — отказ; роль с «задавать доступ» видит список и меняет доступ, но не роли и права', async () => {
      const role = await good(roles.createRole(master, { name: 'HR' }));
      await give(bob, { rights: { grantAccess: true, createCategories: true, assignCategories: true } });
      for (const who of [ann, bob]) {
        expect(await roles.createRole(who, { name: 'x' })).toEqual(no('forbidden'));
        expect(await roles.changeRole(who, role.id, { rights: { grantAccess: true } })).toEqual(no('forbidden'));
        expect(await roles.deleteRole(who, role.id)).toEqual(no('forbidden'));
        expect(await roles.assignRole(who, who.id, role.id)).toEqual(no('forbidden'));
      }
      expect(await roles.listRoles(ann)).toEqual(no('forbidden'));
      expect(await roles.setRoleAccess(ann, role.id, { upload: ['file'] })).toEqual(no('forbidden'));
      expect(await good(roles.listRoles(bob))).toHaveLength(4);
      expect(await good(roles.setRoleAccess(bob, role.id, { upload: ['file'] }))).toMatchObject({ upload: ['file'] });
    });

    it('роль с «задавать доступ» не меняет доступ своей роли ни прямо, ни переносом ветки под открытое ей', async () => {
      const sales = await category('Продажи');
      const hr = await category('Кадры');
      const own = await give(bob, { rights: { grantAccess: true }, categoryIds: [sales] });
      expect(await roles.setRoleAccess(bob, own, { categoryIds: [sales, hr] })).toEqual(no('own-role'));
      expect(await things.changeCategory(bob, hr, { parentId: sales })).toEqual(no('own-role'));
      const other = await category('Прочее');
      expect(await good(things.changeCategory(bob, hr, { parentId: other }))).toMatchObject({ parentId: other });
      expect(await good(things.changeCategory(master, hr, { parentId: sales }))).toMatchObject({ parentId: sales });
    });

    it('роли коробки: Мастера не меняют, не назначают и не снимают; пользователя не переименовывают и не удаляют, но доступ ему открывают', async () => {
      const list = await good(roles.listRoles(master));
      const [m, u] = [list[0]?.id ?? '', list[1]?.id ?? ''];
      expect(await roles.changeRole(master, m, { rights: { grantAccess: false } })).toEqual(no('builtin-role'));
      expect(await roles.setRoleAccess(master, m, { upload: [] })).toEqual(no('builtin-role'));
      expect(await roles.assignRole(master, ann.id, m)).toEqual(no('builtin-role'));
      expect(await roles.assignRole(master, master.id, u)).toEqual(no('builtin-role'));
      for (const id of [m, u]) {
        expect(await roles.deleteRole(master, id)).toEqual(no('builtin-role'));
        expect(await roles.changeRole(master, id, { name: 'x' })).toEqual(no('builtin-role'));
      }
      const all = await category('Для всех');
      const t = await thing(master, { categoryIds: [all] });
      expect(await opens(ann, t)).toBe(false);
      await good(roles.setRoleAccess(master, u, { categoryIds: [all] }));
      expect(await opens(ann, t)).toBe(true);
    });

    it('неверные поля и id — свои отказы, ничего не меняется и не пишется', async () => {
      const role = await good(roles.createRole(master, { name: 'HR' }));
      journal.records.length = 0;
      expect(await roles.createRole(master, { name: ' ' })).toEqual(no('bad-name'));
      expect(await roles.createRole(master, { name: 'x'.repeat(201) })).toEqual(no('bad-name'));
      expect(await roles.changeRole(master, role.id, { rights: { everything: true } })).toEqual(no('bad-rights'));
      expect(await roles.changeRole(master, role.id, { rights: { grantAccess: 'yes' } })).toEqual(no('bad-rights'));
      expect(await roles.setRoleAccess(master, role.id, { upload: ['chat'] })).toEqual(no('bad-upload'));
      // Верная часть запроса вместе с неверной не применяется.
      expect(await roles.setRoleAccess(master, role.id, { upload: ['file'], categoryIds: [MISSING] })).toEqual(no('bad-category'));
      expect((await good(roles.listRoles(master))).find((r) => r.id === role.id)?.upload).toEqual([]);
      expect(await roles.assignRole(master, ann.id, MISSING)).toEqual(no('bad-role'));
      expect(await roles.assignRole(master, MISSING, role.id)).toEqual(no('not-found'));
      expect(await roles.deleteRole(master, 'не id')).toEqual(no('not-found'));
      expect(journal.records).toEqual([]);
    });
  });

  describe('доступ', () => {
    it('Т11.16, Т16.31, Т16.47: роль видит вещи открытой категории и подкатегорий; без доступа — не находит; смена роли действует сразу', async () => {
      const hr = await category('Кадры');
      const pay = await category('Зарплаты', { parentId: hr });
      const t = await thing(master, { categoryIds: [pay], title: 'Ведомость' });
      expect(await things.list(ann, 'Ведомость')).toEqual([]);
      const role = await give(ann, { categoryIds: [hr] });
      expect((await things.list(ann, 'Ведомость')).map((i) => [i.id, i.access])).toEqual([[t.id, true]]);
      expect(await names(ann)).toEqual(['Зарплаты', 'Кадры']);
      expect(await names(bob)).toEqual([]);
      const user = (await good(roles.listRoles(master))).find((r) => r.builtin === 'user');
      await good(roles.assignRole(master, ann.id, user?.id));
      expect(await opens(ann, t)).toBe(false);
      await good(roles.assignRole(master, ann.id, role));
      await good(roles.setRoleAccess(master, role, { categoryIds: [] }));
      expect(await opens(ann, t)).toBe(false);
      expect(journal.records.filter((e) => e.action === 'role.access-changed').map((e) => e.change)).toEqual([
        { role: { after: 'роль' }, categories: { before: [], after: ['Кадры'] } },
        { role: { after: 'роль' }, categories: { before: ['Кадры'], after: [] } },
      ]);
    });

    it('Т11.25: доступ — выданное ролью плюс расшаренное лично; смена роли расшаренное не забирает', async () => {
      const a = await category('А');
      const [byRole, shared] = [await thing(master, { categoryIds: [a] }), await thing(master)];
      await give(ann, { categoryIds: [a] });
      await good(things.share(master, shared.id, ann.id));
      expect([await opens(ann, byRole), await opens(ann, shared)]).toEqual([true, true]);
      await give(ann, {});
      expect([await opens(ann, byRole), await opens(ann, shared)]).toEqual([false, true]);
    });

    it('Т11.20: Мастер открывает всё, кроме личного по происхождению; «личное» на рабочей вещи ему открыто', async () => {
      expect(await opens(master, await thing(ann, { visibility: 'personal' }))).toBe(true);
      expect(await opens(master, await thing(ann, {}, true))).toBe(false);
    });

    it('Т11.17: грузит в базу только роль с правом и только разрешённые виды; остальное создаётся как раньше', async () => {
      expect(await things.create(ann, { kind: 'file', title: 'x' })).toEqual(no('upload-forbidden'));
      expect(await things.create(ann, { kind: 'record', title: 'x' })).toEqual(no('upload-forbidden'));
      await thing(ann, { kind: 'artifact' });
      // Рождённое в личном месте — не загрузка.
      await thing(ann, { kind: 'file' }, true);
      await give(ann, { upload: ['file'] });
      await thing(ann, { kind: 'file' });
      expect(await things.create(ann, { kind: 'record', title: 'x' })).toEqual(no('upload-forbidden'));
      await thing(master, { kind: 'record' });
      expect(await things.uploadRule(ann.id, 'file')).toEqual({ allowed: true, categoryIds: [] });
      expect(await things.uploadRule(ann.id, 'record')).toEqual({ allowed: false, categoryIds: [] });
      expect(await things.uploadRule(bob.id, 'file')).toEqual({ allowed: false, categoryIds: [] });
    });

    it('Т11.18: загруженное ролью видно только указанным; названная человеком категория добавляется к заданным', async () => {
      const inbox = await category('Входящие', { visibility: 'hidden' });
      await give(ann, { upload: ['file', 'record'], uploadCategoryIds: [inbox] });
      await give(bob, { categoryIds: [inbox] });
      const t = await thing(ann, { kind: 'file' });
      expect(t.visibility).toBe('hidden');
      expect([await opens(ann, t), await opens(bob, t), await opens(eve, t), await opens(master, t)]).toEqual([true, true, false, true]);
      // Сама категория автору не видна — и в его ответе её нет, а у вещи она стоит.
      expect(t.categoryIds).toEqual([]);
      expect((await good(things.get(master, t.id))).categoryIds).toEqual([inbox]);
      expect(await things.uploadRule(ann.id, 'file')).toEqual({ allowed: true, categoryIds: [inbox] });
      // Незагруженное (процесс) и рождённое в личном месте этих категорий не получает.
      expect(await opens(bob, await thing(ann))).toBe(false);
      expect((await admin.query('SELECT 1 FROM "thing_category" WHERE "thingId" = $1', [(await thing(ann, { kind: 'file' }, true)).id])).rowCount).toBe(0);
      const mine = await category('Ещё одна');
      await give(eve, { upload: ['file'], uploadCategoryIds: [inbox], categoryIds: [mine], rights: { assignCategories: true } });
      const both = await thing(eve, { kind: 'file', categoryIds: [mine] });
      expect((await good(things.get(master, both.id))).categoryIds.sort()).toEqual([inbox, mine].sort());
      expect(await opens(bob, both)).toBe(true);
    });
  });

  describe('категории', () => {
    it('Т16.28: создаёт Мастер и роль с правом; в корне и под видимой; без права — отказ', async () => {
      const hr = await category('Кадры');
      const secret = await category('Закрытая');
      expect(await things.createCategory(ann, { name: 'x' })).toEqual(no('forbidden'));
      await give(ann, { rights: { createCategories: true }, categoryIds: [hr] });
      const own = await good(things.createCategory(ann, { name: 'Своя', visibility: 'hidden' }));
      expect(own).toMatchObject({ name: 'Своя', parentId: null, visibility: 'hidden', own: true, canAssign: true, canCreateSub: true, canEdit: true });
      expect(await good(things.createCategory(ann, { name: 'Подбор', parentId: hr }))).toMatchObject({ parentId: hr });
      // Невидимый родитель неотличим от несуществующего.
      expect(await things.createCategory(ann, { name: 'x', parentId: secret })).toEqual(no('bad-parent'));
      expect(await things.createCategory(ann, { name: 'x', parentId: MISSING })).toEqual(no('bad-parent'));
      expect(await things.createCategory(ann, { name: 'x', visibility: 'secret' })).toEqual(no('bad-visibility'));
      expect(await things.createCategory(ann, { name: '' })).toEqual(no('bad-name'));
    });

    it('Т16.28: создавший даёт человеку право присваивать и создавать подкатегории в ней; забирает — права нет', async () => {
      await give(ann, { rights: { createCategories: true } });
      const own = await category('Проекты', {}, ann);
      const mine = await thing(bob);
      expect(await things.update(bob, mine.id, { categoryIds: [own] })).toEqual(no('bad-category'));
      await good(things.grantCategory(ann, own, bob.id, { assign: true, createSub: true }));
      await good(things.grantCategory(ann, own, bob.id, { assign: true, createSub: true }));
      const sub = await category('Проект 1', { parentId: own }, bob);
      expect((await good(things.update(bob, mine.id, { categoryIds: [sub] }))).categoryIds).toEqual([sub]);
      expect(await things.createCategory(bob, { name: 'x' })).toEqual(no('forbidden'));
      expect(await good(things.categoryPeople(ann, own))).toEqual([{ id: bob.id, email: bob.email, assign: true, createSub: true }]);
      // Право вещей не открывает.
      expect(await opens(bob, await thing(ann, { categoryIds: [own] }))).toBe(false);
      await good(things.grantCategory(ann, own, bob.id, { assign: true }));
      expect(await things.createCategory(bob, { name: 'x', parentId: own })).toEqual(no('forbidden'));
      await good(things.revokeCategory(ann, own, bob.id));
      await good(things.revokeCategory(ann, own, bob.id));
      expect(await names(bob)).toEqual(['Проект 1']);
      const rights = journal.records.filter((e) => e.action.startsWith('category.right'));
      expect(rights.map((e) => [e.action, e.change])).toEqual([
        ['category.right-granted', { name: { after: 'Проекты' }, grantee: { after: bob.email }, 'assign-categories': { before: 'off', after: 'on' }, 'create-categories': { before: 'off', after: 'on' } }],
        ['category.right-granted', { name: { after: 'Проекты' }, grantee: { after: bob.email }, 'assign-categories': { before: 'on', after: 'on' }, 'create-categories': { before: 'on', after: 'off' } }],
        ['category.right-revoked', { name: { after: 'Проекты' }, grantee: { before: bob.email } }],
      ]);
    });

    it('право даёт только автор и Мастер, не Мастеру и не пустое', async () => {
      const hr = await category('Кадры');
      await give(ann, { rights: { createCategories: true, assignCategories: true }, categoryIds: [hr] });
      expect(await things.grantCategory(ann, hr, bob.id, { assign: true })).toEqual(no('forbidden'));
      expect(await things.categoryPeople(ann, hr)).toEqual(no('forbidden'));
      expect(await things.grantCategory(bob, hr, bob.id, { assign: true })).toEqual(no('not-found'));
      expect(await things.grantCategory(master, hr, master.id, { assign: true })).toEqual(no('bad-person'));
      expect(await things.grantCategory(master, hr, MISSING, { assign: true })).toEqual(no('bad-person'));
      expect(await things.grantCategory(master, hr, bob.id, { assign: false })).toEqual(no('bad-rights'));
      expect(await things.grantCategory(master, hr, bob.id, { assign: 'yes' })).toEqual(no('bad-rights'));
    });

    it('изменить: имя и видимость — автор и Мастер; перенос — Мастер и «задавать доступ»; под себя — cycle', async () => {
      const hr = await category('Кадры');
      const pay = await category('Зарплаты', { parentId: hr });
      const deep = await category('2026', { parentId: pay });
      await give(ann, { rights: { createCategories: true }, categoryIds: [hr] });
      const own = await category('Своя', {}, ann);
      expect(await things.changeCategory(ann, hr, { name: 'x' })).toEqual(no('forbidden'));
      expect(await things.changeCategory(ann, own, { parentId: hr })).toEqual(no('forbidden'));
      expect(await things.changeCategory(bob, hr, { name: 'x' })).toEqual(no('not-found'));
      expect(await good(things.changeCategory(ann, own, { name: 'Моя', visibility: 'hidden' }))).toMatchObject({ name: 'Моя', visibility: 'hidden' });
      expect(await things.changeCategory(master, hr, { parentId: deep })).toEqual(no('cycle'));
      expect(await things.changeCategory(master, hr, { parentId: hr })).toEqual(no('cycle'));
      expect(await things.changeCategory(master, hr, { parentId: MISSING })).toEqual(no('bad-parent'));
      journal.records.length = 0;
      expect(await good(things.changeCategory(master, pay, { parentId: null }))).toMatchObject({ parentId: null });
      await good(things.changeCategory(master, pay, { parentId: null }));
      expect(journal.records.map((e) => [e.action, e.change])).toEqual([['category.changed', { parent: { before: 'Кадры', after: null } }]]);
      expect(await names(ann)).toEqual(['Кадры', 'Моя']);
    });

    it('Т16.42: «личное» ставит и снимает только автор на свою; чужую личную видят автор и Мастер; имени в журнале нет', async () => {
      const hr = await category('Кадры');
      await give(ann, { rights: { createCategories: true, assignCategories: true }, categoryIds: [hr] });
      await give(bob, { rights: { grantAccess: true, assignCategories: true }, categoryIds: [hr] });
      const own = await category('Моё', { parentId: hr }, ann);
      expect(await things.changeCategory(master, own, { visibility: 'personal' })).toEqual(no('forbidden'));
      expect(await names(bob)).toContain('Моё');
      journal.records.length = 0;
      await good(things.changeCategory(ann, own, { visibility: 'personal' }));
      await good(things.changeCategory(ann, own, { name: 'Дневник' }));
      const secret = await category('Врач', { visibility: 'personal' }, ann);
      await category('Анализы', { parentId: secret }, ann);
      expect(JSON.stringify(journal.records)).not.toMatch(/Дневник|Врач|Анализы/);
      expect(await names(bob)).toEqual(['Кадры']);
      expect(await names(master)).toEqual(expect.arrayContaining(['Дневник', 'Врач', 'Анализы']));
      expect(await things.changeCategory(master, own, { visibility: null })).toEqual(no('forbidden'));
      expect(await things.changeCategory(bob, own, { parentId: null })).toEqual(no('not-found'));
      await good(things.changeCategory(ann, own, { visibility: null }));
      expect(await names(bob)).toContain('Дневник');
    });

    it('удалить: с подкатегориями и с вещами — отказ; с подтверждённым числом вещи остаются без категории, видимость та же', async () => {
      const hr = await category('Кадры', { visibility: 'public' });
      const pay = await category('Зарплаты', { parentId: hr });
      await give(ann, { categoryIds: [hr], uploadCategoryIds: [hr] });
      const t = await thing(master, { categoryIds: [hr] });
      const other = await thing(master, { categoryIds: [hr], visibility: 'hidden' });
      expect(await things.deleteCategory(ann, hr)).toEqual(no('forbidden'));
      expect(await things.deleteCategory(bob, hr)).toEqual(no('not-found'));
      expect(await things.deleteCategory(master, hr, 2)).toEqual(no('has-children'));
      await good(things.deleteCategory(master, pay));
      expect(await things.deleteCategory(master, hr)).toEqual(no('has-things', 2));
      expect(await things.deleteCategory(master, hr, 1)).toEqual(no('has-things', 2));
      journal.records.length = 0;
      await good(things.deleteCategory(master, hr, 2));
      expect(await good(things.get(master, t.id))).toMatchObject({ categoryIds: [], visibility: 'public' });
      expect(await good(things.get(master, other.id))).toMatchObject({ categoryIds: [], visibility: 'hidden' });
      expect(await opens(ann, t)).toBe(false);
      expect(journal.records.map((e) => [e.action, e.change])).toEqual([['category.deleted', { name: { before: 'Кадры' }, 'things-left': { after: 2 } }]]);
      expect((await good(roles.listRoles(master))).every((r) => r.categoryIds.length === 0 && r.uploadCategoryIds.length === 0)).toBe(true);
    });
  });

  describe('категории вещи', () => {
    const put = (who: Person, t: Thing, patch: ThingPatch) => things.update(who, t.id, patch);

    it('Т16.32: свою вещь без права присваивать не пометить; с правом — только из доступных роли; невидимые остаются', async () => {
      const [hr, sales] = [await category('Кадры'), await category('Продажи')];
      const t = await thing(ann, { kind: 'project' });
      await give(ann, { categoryIds: [hr] });
      expect(await put(ann, t, { categoryIds: [hr] })).toEqual(no('forbidden'));
      expect(await things.create(ann, { kind: 'project', title: 'x', categoryIds: [hr] })).toEqual(no('forbidden'));
      await give(ann, { categoryIds: [hr], rights: { assignCategories: true } });
      expect(await put(ann, t, { categoryIds: [sales] })).toEqual(no('bad-category'));
      expect((await good(put(ann, t, { categoryIds: [hr] }))).categoryIds).toEqual([hr]);
      await good(put(master, t, { categoryIds: [hr, sales] }));
      expect((await good(put(ann, t, { categoryIds: [] }))).categoryIds).toEqual([]);
      expect((await good(things.get(master, t.id))).categoryIds).toEqual([sales]);
    });

    it('Т16.32: чужая вещь — не расширяющую круг добавляет любой с правом, расширяющую и снятие — только кто вправе делиться', async () => {
      const [hr, sales] = [await category('Кадры'), await category('Продажи')];
      const sub = await category('Зарплаты', { parentId: hr });
      await give(bob, { categoryIds: [hr] }, 'читает кадры');
      await give(eve, { categoryIds: [sales] }, 'читает продажи');
      const t = await thing(master, { categoryIds: [hr] });
      const role = await give(ann, { categoryIds: [sales, sub], rights: { assignCategories: true } }, 'присваивает');
      // Не открывает — не меняет.
      expect(await put(ann, t, { categoryIds: [sub] })).toEqual(no('not-found'));
      await good(things.share(master, t.id, ann.id));
      // «Продажи» открыли бы вещь ещё одной роли; ни одна из нынешних категорий роли Анны не открыта.
      expect(await put(ann, t, { categoryIds: [sales] })).toEqual(no('widens-access'));
      // Подкатегория «Зарплаты» открыта и роли самой Анны — тоже расширение.
      expect(await put(ann, t, { categoryIds: [sub] })).toEqual(no('widens-access'));
      expect(await put(ann, t, { title: 'x' })).toEqual(no('forbidden'));
      expect(await put(ann, t, { categoryIds: [], visibility: 'public' })).toEqual(no('forbidden'));
      // Категория, никому нового не открывающая.
      const quiet = await category('Архив');
      await good(things.grantCategory(master, quiet, ann.id, { assign: true }));
      await good(put(ann, t, { categoryIds: [quiet] }));
      expect((await good(things.get(master, t.id))).categoryIds.sort()).toEqual([hr, quiet].sort());
      expect(await put(ann, t, { categoryIds: [] })).toEqual(no('forbidden'));
      // Роли открыта одна из категорий вещи — она вправе делиться.
      await good(roles.setRoleAccess(master, role, { categoryIds: [hr, sales] }));
      await good(put(ann, t, { categoryIds: [hr, sales] }));
      expect(await opens(eve, t)).toBe(true);
    });

    it('Т16.32: более открытая видимость категории — тоже расширение', async () => {
      const open = await category('Витрина', { visibility: 'public' });
      const t = await thing(master);
      await good(things.share(master, t.id, ann.id));
      await good(things.grantCategory(master, open, ann.id, { assign: true }));
      expect(await put(ann, t, { categoryIds: [open] })).toEqual(no('widens-access'));
      expect(await good(put(master, t, { categoryIds: [open] }))).toMatchObject({ visibility: 'public' });
    });

    it('своей личной категорией чужую вещь не закрыть', async () => {
      const hr = await category('Кадры');
      await give(ann, { categoryIds: [hr], rights: { createCategories: true, assignCategories: true } });
      const own = await category('Моё', { visibility: 'personal' }, ann);
      const t = await thing(master, { categoryIds: [hr] });
      expect(await put(ann, t, { categoryIds: [hr, own] })).toEqual(no('forbidden'));
      const mine = await good(put(ann, await thing(ann), { categoryIds: [own] }));
      expect(mine.visibility).toBe('personal');
      expect([await opens(master, mine), await opens(bob, mine)]).toEqual([true, false]);
    });

    it('Т16.40, Т16.41: вещь получает видимость категории при попадании; из нескольких — самую закрытую; само не снимается', async () => {
      const pub = await category('Витрина', { visibility: 'public' });
      const hid = await category('Закрытая', { visibility: 'hidden' });
      const plain = await category('Без видимости');
      const under = await category('Внутри витрины', { parentId: pub });
      expect((await thing(master, { categoryIds: [under] })).visibility).toBe('public');
      expect((await thing(master, { categoryIds: [pub, hid] })).visibility).toBe('hidden');
      expect((await thing(master, { categoryIds: [pub], visibility: 'personal' })).visibility).toBe('personal');
      const t = await thing(master);
      journal.records.length = 0;
      expect((await good(put(master, t, { categoryIds: [pub] }))).visibility).toBe('public');
      expect(journal.records[0]?.change).toEqual({ categories: { before: [], after: ['Витрина'] }, visibility: { before: 'hidden', after: 'public' } });
      expect((await good(put(master, t, { categoryIds: [pub, hid] }))).visibility).toBe('hidden');
      // Снятие категории и смена её видимости вещи не меняют.
      expect((await good(put(master, t, { categoryIds: [pub] }))).visibility).toBe('hidden');
      await good(things.changeCategory(master, pub, { visibility: 'hidden' }));
      await good(things.changeCategory(master, pub, { visibility: 'public' }));
      expect((await good(things.get(master, t.id))).visibility).toBe('hidden');
      // Снята вручную; категория без видимости её не возвращает.
      await good(put(master, t, { visibility: 'public' }));
      await good(put(master, t, { categoryIds: [pub, hid] }));
      await good(put(master, t, { visibility: 'public' }));
      expect((await good(put(master, t, { categoryIds: [pub, hid, plain] }))).visibility).toBe('public');
      // Личное по происхождению видимости категории не получает.
      const own = await thing(master, { categoryIds: [pub], visibility: 'personal' }, true);
      expect((await good(put(master, own, { categoryIds: [pub, under] }))).visibility).toBe('personal');
    });
  });

  describe('надёжность', () => {
    it('журнал недоступен — ни роль, ни категория, ни доступ не меняются', async () => {
      const hr = await category('Кадры');
      const role = await good(roles.createRole(master, { name: 'HR' }));
      const before = JSON.stringify([await roles.listRoles(master), await things.listCategories(master)]);
      journal.down = true;
      for (const act of [
        () => roles.createRole(master, { name: 'x' }),
        () => roles.changeRole(master, role.id, { rights: { grantAccess: true } }),
        () => roles.setRoleAccess(master, role.id, { categoryIds: [hr] }),
        () => roles.assignRole(master, ann.id, role.id),
        () => roles.deleteRole(master, role.id),
        () => things.createCategory(master, { name: 'x' }),
        () => things.changeCategory(master, hr, { name: 'x' }),
        () => things.grantCategory(master, hr, ann.id, { assign: true }),
        () => things.deleteCategory(master, hr),
      ]) {
        await expect(act()).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
      }
      journal.down = false;
      expect(JSON.stringify([await roles.listRoles(master), await things.listCategories(master)])).toBe(before);
    });

    it('встречные переносы не замыкают дерево; удаление и присвоение разом не теряют вещь и не роняют запрос', async () => {
      for (let i = 0; i < 5; i++) {
        const [a, b] = [await category(`А${i}`), await category(`Б${i}`)];
        const moved = await Promise.all([things.changeCategory(master, a, { parentId: b }), things.changeCategory(master, b, { parentId: a })]);
        expect(moved.map((r) => (r.ok ? 'ok' : r.error)).sort()).toEqual(['cycle', 'ok']);
        const c = await category(`В${i}`);
        const t = await thing(master);
        const [del, upd] = await Promise.all([things.deleteCategory(master, c), things.update(master, t.id, { categoryIds: [c] })]);
        expect([del, upd].filter((r) => r.ok), 'проходит ровно одно').toHaveLength(1);
      }
    });

    it('обновление с данными: прежние люди — пользователи, Мастер — нет; прежние категории и вещи на месте', async () => {
      await db.close();
      await admin.query('DROP SCHEMA public CASCADE');
      await admin.query('CREATE SCHEMA public');
      const dir = await mkdtemp(join(tmpdir(), 'mig-'));
      const target = (await readdir(MIGRATIONS)).find((f) => f.endsWith('_roles.sql')) ?? '';
      await cp(MIGRATIONS, dir, { recursive: true, filter: (src) => !src.endsWith('.sql') || (src.split('/').at(-1) ?? '') < target });
      const old = openDatabase({ connectionString: ownUrl() }, { log: quiet, migrationsDir: dir });
      await old.migrate();
      await old.close();
      const user = async (email: string) =>
        (await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email])).rows[0]?.id ?? '';
      const [m, a] = [await user('master@example.com'), await user('ann@example.com')];
      await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [m]);
      const c = (await admin.query<{ id: string }>(`INSERT INTO "category" ("name") VALUES ('Старая') RETURNING "id"`)).rows[0]?.id ?? '';
      const t = (await admin.query<{ id: string }>(`INSERT INTO "thing" ("kind", "title", "authorId", "type") VALUES ('record', 'старая', $1, 'record') RETURNING "id"`, [a])).rows[0]?.id ?? '';
      await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [t, c]);

      db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
      await db.migrate();
      const next = db.openThings(journal);
      const boss = { id: m, email: 'master@example.com' };
      expect((await db.openPeople(journal).list()).map((p) => [p.email, p.role?.builtin])).toEqual([['master@example.com', 'master'], ['ann@example.com', 'user']]);
      expect((await admin.query('SELECT "userId" FROM "person_role"')).rows).toEqual([{ userId: a }]);
      expect(await next.listCategories(boss)).toMatchObject([{ id: c, name: 'Старая', visibility: null, own: false, canEdit: true }]);
      expect(await good(next.get(boss, t))).toMatchObject({ visibility: 'hidden', categoryIds: [c] });
      await rm(dir, { recursive: true, force: true });
    });

    it('право есть у каждого изменения: обычный пользователь не пишет ничего', async () => {
      const hr = await category('Кадры');
      const role = await good(roles.createRole(master, { name: 'HR' }));
      journal.records.length = 0;
      await roles.setRoleAccess(ann, role.id, { categoryIds: [hr] });
      await roles.assignRole(ann, ann.id, role.id);
      await things.createCategory(ann, { name: 'x' });
      await things.changeCategory(ann, hr, { name: 'x' });
      await things.deleteCategory(ann, hr);
      await things.grantCategory(ann, hr, ann.id, { assign: true });
      expect(actions()).toEqual([]);
    });
  });
});
