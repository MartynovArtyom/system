// Когда у человека забрали доступ к скиллу (карточка 6.135; Т05.41; договор #597 8139756859, 8139776040) на настоящем PostgreSQL: каждое
// действие, которое доступ забирает, пишет строку на каждую потерю; доступ остался другим путём или не изменился — строки нет.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database, type Roles, type Skills, type Things } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const OWN_DB = 'system_skill_lost_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

interface Person {
  readonly id: string;
  readonly email: string;
}

describe.skipIf(url === '')('запись о потере доступа к скиллу', { timeout: 30_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let things: Things;
  let roles: Roles;
  let skills: Skills;
  // Анна — автор без роли с категориями; Богдан и Семен — продавцы, открыты «Продажі»; Кім — новачок, ничего не открыто.
  let master: Person;
  let ann: Person;
  let bob: Person;
  let sam: Person;
  let kim: Person;
  let traders = '';
  let newcomers = '';
  let sales = '';
  let north = '';
  let staff = '';

  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(`отказ: ${r.error}`);
    return r.value;
  }
  async function person(name: string): Promise<Person> {
    const email = `${name}@example.invalid`;
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }
  const category = async (name: string, parentId: string | null = null): Promise<string> => (await good(things.createCategory(master, { name, parentId }))).id;
  const make = async (title: string, over: object = {}): Promise<string> =>
    (await good(skills.create(master, { title, text: 'Шаг первый', categoryIds: [staff], visibility: 'hidden', ...over }))).id;
  /** Потери скилла по порядку: кто, с какой версии видел, какая была нынешней. */
  async function lost(skillId: string): Promise<[string, number, number][]> {
    const r = await admin.query<{ who: string; since: number; revision: number }>(
      `SELECT split_part(u."email", '@', 1) AS "who", l."since", l."revision" FROM "skill_lost" l JOIN "user" u ON u."id" = l."personId"
        WHERE l."skillId" = $1 ORDER BY l."lostAt", u."email"`,
      [skillId],
    );
    return r.rows.map((x) => [x.who, x.since, x.revision]);
  }
  /** Чат, где агент ответил куском скилла: личный по строке chat, открыт именем (shared) или ролью через категорию. */
  async function chat(owner: Person, skillId: string, over: { readonly shared?: readonly Person[]; readonly categoryId?: string; readonly openFrom?: number } = {}): Promise<string> {
    const thing = async (kind: string): Promise<string> =>
      (await admin.query<{ id: string }>(`INSERT INTO "thing" ("kind", "title", "authorId", "type", "visibility") VALUES ($1, 'x', $2, $1, 'hidden') RETURNING "id"`, [kind, owner.id])).rows[0]?.id ?? '';
    const [agentId, id] = [await thing('agent'), await thing('chat')];
    await admin.query('INSERT INTO "agent" ("id", "ownerId") VALUES ($1, $2)', [agentId, owner.id]);
    await admin.query('INSERT INTO "chat" ("id", "ownerId", "agentId", "personal", "openFrom") VALUES ($1, $2, $3, true, $4)', [id, owner.id, agentId, over.openFrom ?? null]);
    const m = await admin.query<{ id: string }>(
      `INSERT INTO "chat_message" ("chatId", "seq", "role", "status", "formatVersion", "sealed") VALUES ($1, 2, 'agent', 'done', 1, '\\x00') RETURNING "id"`,
      [id],
    );
    await admin.query('INSERT INTO "chat_answer" ("messageId") VALUES ($1)', [m.rows[0]?.id]);
    await admin.query(`INSERT INTO "chat_answer_source" ("messageId", "kind", "sourceId", "via") VALUES ($1, 'file', $2, 'read')`, [m.rows[0]?.id, skillId]);
    for (const p of over.shared ?? []) await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, p.id]);
    if (over.categoryId !== undefined) await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [id, over.categoryId]);
    return id;
  }
  /** Чаты, записанные при потере: кто, какой чат, с какого сообщения. */
  async function chats(skillId: string): Promise<[string, string, number][]> {
    const r = await admin.query<{ who: string; chatId: string; from: number }>(
      `SELECT split_part(u."email", '@', 1) AS "who", l."chatId", l."fromSeq"::int AS "from" FROM "skill_lost_chat" l JOIN "user" u ON u."id" = l."personId"
        WHERE l."skillId" = $1 ORDER BY l."lostAt", u."email", l."fromSeq"`,
      [skillId],
    );
    return r.rows.map((x) => [x.who, x.chatId, x.from]);
  }

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    await db.migrate();
    journal = memoryJournal();
    things = db.openThings(journal);
    roles = db.openRoles(journal);
    skills = db.openSkills(journal);
    [master, ann, bob, sam, kim] = [await person('master'), await person('ann'), await person('bob'), await person('sam'), await person('kim')];
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    traders = (await good(roles.createRole(master, { name: 'продавець' }))).id;
    newcomers = (await good(roles.createRole(master, { name: 'новачок' }))).id;
  });
  afterAll(async () => {
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    journal.down = false;
    for (const table of ['chat_message', 'chat', 'agent', 'thing']) await admin.query(`DELETE FROM "${table}"`);
    await admin.query('DELETE FROM "role_category"');
    await admin.query('DELETE FROM "category" WHERE "parentId" IS NOT NULL');
    await admin.query('DELETE FROM "category"');
    sales = await category('Продажі');
    north = await category('Північ', sales);
    staff = await category('Кадри');
    await good(roles.setRoleAccess(master, traders, { categoryIds: [sales] }));
    for (const p of [bob, sam]) await good(roles.assignRole(master, p.id, traders));
    for (const p of [ann, kim]) await good(roles.assignRole(master, p.id, newcomers));
  });

  it('поимённый доступ: забрали — строка с версиями и временем; вернули и забрали снова — вторая, первая цела', async () => {
    const s = await make('Отчёт');
    await good(skills.update(master, s, { revision: 1, text: 'второй' }));
    await good(things.share(master, s, kim.id));
    await good(skills.update(master, s, { revision: 2, text: 'третий' }));
    const from = (await admin.query<{ at: Date }>('SELECT clock_timestamp() AS "at"')).rows[0]?.at as Date;
    await good(things.unshare(master, s, kim.id));
    // Застал вторую, при нём вышла третья.
    expect(await lost(s)).toEqual([['kim', 2, 3]]);
    const at = (await admin.query<{ ok: boolean }>('SELECT "lostAt" BETWEEN $1 AND clock_timestamp() AS "ok" FROM "skill_lost"', [from])).rows;
    expect(at).toEqual([{ ok: true }]);

    await good(skills.update(master, s, { revision: 3, text: 'без Кіма' }));
    await good(things.share(master, s, kim.id));
    // Правок при нём не было: видел только нынешнюю.
    await good(things.unshare(master, s, kim.id));
    expect(await lost(s)).toEqual([['kim', 2, 3], ['kim', 4, 4]]);
  });

  it('доступ остался другим путём — потери нет; забрали и его — есть', async () => {
    const s = await make('Отчёт', { categoryIds: [sales] });
    await good(things.share(master, s, bob.id));
    await good(things.unshare(master, s, bob.id));
    expect(await lost(s)).toEqual([]);
    await good(things.share(master, s, bob.id));
    await good(roles.assignRole(master, bob.id, newcomers));
    expect(await lost(s)).toEqual([]);
    await good(things.unshare(master, s, bob.id));
    expect(await lost(s)).toEqual([['bob', 1, 1]]);
  });

  it('видимость и категории скилла: потеряли те, кому открывала роль; кому поделились — нет; категорию заменили открытой — никто', async () => {
    const s = await make('Отчёт', { categoryIds: [sales] });
    await good(things.share(master, s, kim.id));
    await good(things.update(master, s, { categoryIds: [north] }));
    await good(things.update(master, s, { visibility: 'public' }));
    await good(skills.update(master, s, { revision: 1, title: 'Другое имя' }));
    expect(await lost(s)).toEqual([]);
    await good(things.update(master, s, { visibility: 'personal' }));
    expect(await lost(s)).toEqual([['bob', 1, 2], ['sam', 1, 2]]);
    await good(things.update(master, s, { visibility: 'hidden' }));
    await good(things.update(master, s, { categoryIds: [staff] }));
    expect(await lost(s)).toEqual([['bob', 1, 2], ['sam', 1, 2], ['bob', 2, 2], ['sam', 2, 2]]);
  });

  it('одна правка меняет и категорию, и видимость, а доступ остаётся — потери нет', async () => {
    const s = await make('Отчёт', { categoryIds: [sales] });
    await good(things.update(master, s, { categoryIds: [north], visibility: 'public' }));
    expect(await lost(s)).toEqual([]);
  });

  it('скилл автора стал личным — Мастер его теряет (Т07.57), сам автор — нет', async () => {
    const s = (await good(skills.create(ann, { title: 'Отчёт', text: 'Шаг первый', categoryIds: [], visibility: 'hidden' }))).id;
    await good(things.update(ann, s, { visibility: 'personal' }));
    expect(await lost(s)).toEqual([['master', 1, 1]]);
  });

  it('принятая от Системы личная категория закрыла скилл от роли — потеря записана', async () => {
    await good(roles.changeRole(master, traders, { rights: { createCategories: true } }));
    try {
      const s = (await good(skills.create(sam, { title: 'Отчёт', text: 'Шаг первый', categoryIds: [sales], visibility: 'hidden' }))).id;
      const own = await good(things.createCategory(sam, { name: 'Семенова', visibility: 'personal' }));
      const props = db.openThingProperties(journal);
      expect(await props.assignBySystem('system', s, [own.id])).toBe('proposed');
      const proposal = (await good(props.get(sam, s))).proposals[0];
      expect(await lost(s)).toEqual([]);
      await good(props.answer(sam, s, proposal?.id ?? '', 'yes'));
      expect(await lost(s)).toEqual([['bob', 1, 1], ['master', 1, 1]]);
    } finally {
      await good(roles.changeRole(master, traders, { rights: { createCategories: false } }));
    }
  });

  it('роль человека и категории роли: теряют только задетые, и только закрытое', async () => {
    const [a, b] = [await make('По продажам', { categoryIds: [north] }), await make('По кадрам', { categoryIds: [staff] })];
    await good(roles.setRoleAccess(master, traders, { categoryIds: [sales, staff] }));
    await good(roles.setRoleAccess(master, newcomers, { categoryIds: [staff] }));
    expect([await lost(a), await lost(b)]).toEqual([[], []]);
    // «Кадри» открыты и новой роли.
    await good(roles.assignRole(master, bob.id, newcomers));
    expect([await lost(a), await lost(b)]).toEqual([[['bob', 1, 1]], []]);
    await good(roles.setRoleAccess(master, traders, { categoryIds: [staff] }));
    expect([await lost(a), await lost(b)]).toEqual([[['bob', 1, 1], ['sam', 1, 1]], []]);
  });

  it('роли заменили категорию на родителя или потомка — теряют только то, что закрылось', async () => {
    const [top, below] = [await make('Общий', { categoryIds: [sales] }), await make('Северный', { categoryIds: [north] })];
    await good(roles.setRoleAccess(master, traders, { categoryIds: [north] }));
    expect([await lost(top), await lost(below)]).toEqual([[['bob', 1, 1], ['sam', 1, 1]], []]);
    await good(roles.setRoleAccess(master, traders, { categoryIds: [sales] }));
    expect(await lost(below)).toEqual([]);
  });

  it('категорию перенесли из открытой ветки или удалили — потеря; переименовали — нет', async () => {
    const [a, b] = [await make('Северный', { categoryIds: [north] }), await make('Общий', { categoryIds: [sales] })];
    await good(things.changeCategory(master, north, { name: 'Північний захід' }));
    expect(await lost(a)).toEqual([]);
    await good(things.changeCategory(master, north, { parentId: staff }));
    expect([await lost(a), await lost(b)]).toEqual([[['bob', 1, 1], ['sam', 1, 1]], []]);
    await good(things.deleteCategory(master, sales, 1));
    expect(await lost(b)).toEqual([['bob', 1, 1], ['sam', 1, 1]]);
  });

  it('чужой чат с куском открыт в миг потери — записан; свой, закрытый, открытый после и чат без куска — нет', async () => {
    const [s, other] = [await make('Отчёт', { categoryIds: [sales] }), await make('Другой')];
    const open = await chat(ann, s, { shared: [bob] });
    await chat(bob, s);
    const shut = await chat(ann, s);
    await chat(ann, other, { shared: [bob] });
    await good(roles.assignRole(master, bob.id, newcomers));
    expect(await chats(s)).toEqual([['bob', open, 1]]);
    // Открыли уже после потери: прежняя запись не меняется.
    await good(things.share(ann, shut, bob.id));
    expect(await chats(s)).toEqual([['bob', open, 1]]);
    // Доступ вернули и забрали снова: у новой потери свой список.
    await good(roles.assignRole(master, bob.id, traders));
    await good(roles.assignRole(master, bob.id, newcomers));
    expect((await chats(s)).map((x) => x[1]).sort()).toEqual([open, open, shut].sort());
  });

  it('одна правка роли забирает и скилл, и чат — чат записан: человек читал его до неё', async () => {
    const s = await make('Отчёт', { categoryIds: [sales] });
    const id = await chat(ann, s, { categoryId: sales });
    await good(roles.setRoleAccess(master, traders, { categoryIds: [] }));
    expect(await chats(s)).toEqual([['bob', id, 1], ['sam', id, 1]]);
  });

  it('чат открыт «только новое» — записано, с какого сообщения; прежний читатель сохранил своё начало', async () => {
    const s = await make('Отчёт', { categoryIds: [sales] });
    const id = await chat(ann, s, { shared: [bob, sam], openFrom: 5 });
    await admin.query('INSERT INTO "chat_earlier_reader" ("chatId", "userId", "openFrom") VALUES ($1, $2, 2)', [id, sam.id]);
    await good(things.update(master, s, { visibility: 'personal' }));
    expect(await chats(s)).toEqual([['bob', id, 5], ['sam', id, 2]]);
  });

  it('скилл или чат в корзине: корзина — не потеря, а потеря скилла в это время запоминает и чат из корзины', async () => {
    const s = await make('Отчёт', { categoryIds: [sales] });
    const id = await chat(ann, s, { shared: [bob] });
    await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = ANY($1::uuid[])', [[s, id]]);
    expect(await lost(s)).toEqual([]);
    await good(roles.assignRole(master, bob.id, newcomers));
    expect(await lost(s)).toEqual([['bob', 1, 1]]);
    expect(await chats(s)).toEqual([['bob', id, 1]]);
  });

  it('журнал недоступен — доступ не забран и записи о потере нет', async () => {
    const s = await make('Отчёт', { categoryIds: [sales] });
    await good(things.share(master, s, kim.id));
    journal.down = true;
    await expect(things.unshare(master, s, kim.id)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    await expect(roles.assignRole(master, bob.id, newcomers)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    expect(await lost(s)).toEqual([]);
    expect([await things.canOpen(kim.id, s), await things.canOpen(bob.id, s)]).toEqual([true, true]);
  });
});
