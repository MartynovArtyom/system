// Свойства вещи и предложение категории (карточка 5.14; Т16.32, Т16.40–Т16.43; договор #281 7952026876, решение 7952042671)
// на настоящем PostgreSQL: предложение вещь не меняет, отвечает только тот, кто вправе, права и круг считаются в момент
// ответа, ответ один, сбой журнала откатывает всё.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CATEGORY_PROPOSAL_LIMITS,
  openDatabase,
  type CategoryProposal,
  type Database,
  type JournalRecord,
  type Notifications,
  type Roles,
  type ThingProperties,
  type ThingPropertiesStore,
  type Things,
} from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const OWN_DB = 'system_thing_properties_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const quiet = () => undefined;
const MISSING = '00000000-0000-4000-8000-000000000000';

interface Person {
  readonly id: string;
  readonly email: string;
}

describe.skipIf(url === '')('свойства вещи на настоящем PostgreSQL', { timeout: 30_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let things: Things;
  let roles: Roles;
  let props: ThingPropertiesStore;
  let notes: Notifications;
  // Анна — автор без права присваивать; Богдан — роль с правом, открыты «Продажі» и «Кадри»; Семен — роль Анны; Єва — только «Кадри».
  let master: Person;
  let ann: Person;
  let bob: Person;
  let sam: Person;
  let eve: Person;
  let sales = '';
  let retail = '';
  let staff = '';
  let secret = '';
  let open = '';
  let seller = '';
  let manager = '';

  type Fail = { readonly ok: false; readonly error: string };
  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | Fail>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(`отказ: ${r.error}`);
    return r.value;
  }
  const refused = async (p: Promise<{ readonly ok: true } | Fail>): Promise<string> => {
    const r = await p;
    return r.ok ? 'ok' : r.error;
  };
  async function person(name: string): Promise<Person> {
    const email = `${name}@example.invalid`;
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }
  async function role(name: string, categoryIds: string[], assign: boolean, ...people: Person[]): Promise<string> {
    const r = await good(roles.createRole(master, { name }));
    if (assign) await good(roles.changeRole(master, r.id, { rights: { assignCategories: true } }));
    await good(roles.setRoleAccess(master, r.id, { categoryIds }));
    for (const p of people) await good(roles.assignRole(master, p.id, r.id));
    return r.id;
  }
  /** Вещь Анны с этими категориями: ставит их Мастер. */
  async function thing(categoryIds: string[] = [], sharedWith: Person[] = [], visibility?: string): Promise<string> {
    const t = await good(things.create(ann, { kind: 'project', title: 'Прайс', ...(visibility === undefined ? {} : { visibility }) }));
    if (categoryIds.length > 0) await good(things.update(master, t.id, { categoryIds }));
    for (const p of sharedWith) await good(things.share(ann, t.id, p.id));
    journal.records.length = 0;
    return t.id;
  }
  const row = async (id: string) =>
    (
      await admin.query<{ visibility: string; visibilityFrom: string | null; categories: string[] }>(
        `SELECT "visibility", "visibilityFrom", ARRAY(SELECT "categoryId"::text FROM "thing_category" WHERE "thingId" = $1 ORDER BY 1) AS "categories" FROM "thing" WHERE "id" = $1`,
        [id],
      )
    ).rows[0];
  const propose = async (who: Person, id: string, ...ids: string[]): Promise<CategoryProposal> => (await good(props.propose(who, id, ids))).proposal;
  const told = async (who: Person): Promise<unknown[]> =>
    (await good(notes.list(who, { kind: 'system', unread: true }))).notifications.filter((n) => n.code === 'category.proposed').map((n) => n.params['proposalId']);
  const actions = (): string[] => journal.records.map((r) => r.action);
  const roleNames = (s: { readonly roles: readonly { readonly name: string }[] }): string[] => s.roles.map((r) => r.name);

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    things = db.openThings(journal);
    roles = db.openRoles(journal);
    props = db.openThingProperties(journal);
    notes = db.openNotifications(journal);
    [master, ann, bob, sam, eve] = [await person('master'), await person('ann'), await person('bob'), await person('sam'), await person('eve')];
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const category = async (name: string, extra: object = {}): Promise<string> => (await good(things.createCategory(master, { name, ...extra }))).id;
    sales = await category('Продажі');
    retail = await category('Роздріб', { parentId: sales });
    staff = await category('Кадри');
    secret = await category('Таємне', { visibility: 'hidden' });
    open = await category('Відкрите', { visibility: 'public', parentId: staff });
    seller = await role('продавець', [sales], false, ann, sam);
    manager = await role('керівник', [sales, staff], true, bob);
    await role('кадровик', [staff], false, eve);
  });
  afterAll(async () => {
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM "agent_proposal"');
    for (const p of [master, ann, bob, sam, eve]) await notes.readAll(p);
    journal.records.length = 0;
  });

  it('видимость: своя, от категории, от невидимой человеку категории, своя после явной правки и после удаления категории', async () => {
    const t = await thing([], [bob]);
    const from = async (who: Person): Promise<ThingProperties['visibility']> => (await good(props.get(who, t))).visibility;
    expect(await from(ann)).toEqual({ value: 'hidden', from: 'own', category: null });
    await good(things.update(master, t, { categoryIds: [open] }));
    expect(await from(bob)).toEqual({ value: 'public', from: 'category', category: { id: open, path: 'Кадри / Відкрите' } });
    // Анне «Кадры» закрыты: категории в ответе нет ни названием, ни числом.
    const hers = await good(props.get(ann, t));
    expect([hers.visibility, hers.categories, JSON.stringify(hers).includes(open)]).toEqual([{ value: 'public', from: 'category', category: null }, [], false]);
    // Категорию сняли — видимость осталась (Т16.41).
    await good(things.update(master, t, { categoryIds: [] }));
    expect(await row(t)).toEqual({ visibility: 'public', visibilityFrom: open, categories: [] });
    await good(things.update(ann, t, { visibility: 'public' }));
    expect(await from(ann)).toEqual({ value: 'public', from: 'own', category: null });

    const gone = (await good(things.createCategory(master, { name: 'Тимчасова', visibility: 'public' }))).id;
    const made = await good(things.create(master, { kind: 'artifact', title: 'x', categoryIds: [gone, secret] }));
    // Действует самая закрытая, и названа она (Т16.40).
    expect(await row(made.id)).toMatchObject({ visibility: 'hidden', visibilityFrom: secret });
    await good(things.update(master, made.id, { categoryIds: [gone] }));
    await good(things.update(master, made.id, { categoryIds: [gone, sales] }));
    expect(await row(made.id)).toMatchObject({ visibility: 'hidden', visibilityFrom: secret });
    const other = await good(things.create(master, { kind: 'artifact', title: 'y', categoryIds: [gone] }));
    // Удаляют только пустую категорию; видимость вещи, взятая от неё, становится своей.
    for (const id of [made.id, other.id]) await good(things.update(master, id, { categoryIds: [] }));
    await good(things.deleteCategory(master, gone));
    expect(await row(other.id)).toEqual({ visibility: 'public', visibilityFrom: null, categories: [] });
  });

  it('личное по происхождению: видит только автор, предлагать нечего; закрытая — forbidden, чужая скрытая — not-found', async () => {
    const own = await good(things.create(ann, { kind: 'artifact', title: 'моє' }, { personalOrigin: true }));
    const p = await good(props.get(ann, own.id));
    expect(p.visibility).toEqual({ value: 'hidden', from: 'origin', category: null });
    expect(p.seen).toEqual({ author: ann, master: false, roles: [], people: 0, title: false, everyone: false });
    expect(p.can).toMatchObject({ propose: false, share: false, askType: false });
    expect(await refused(props.get(master, own.id))).toBe('not-found');
    expect(await refused(props.propose(ann, own.id, [retail]))).toBe('forbidden');
    const titled = await thing([], [], 'public');
    expect([await refused(props.get(eve, titled)), await refused(props.propose(eve, titled, [staff]))]).toEqual(['forbidden', 'forbidden']);
    const shut = await thing();
    expect([await refused(props.get(eve, shut)), await refused(props.propose(eve, shut, [staff])), await refused(props.get(ann, MISSING))]).toEqual(['not-found', 'not-found', 'not-found']);
  });

  it('кто видит и что можно: роли с числом людей, люди числом; подсказки совпадают с тем, что разрешает правка', async () => {
    const t = await thing([sales], [eve]);
    const p = await good(props.get(sam, t));
    expect(p.seen).toEqual({
      author: ann,
      master: true,
      roles: [
        { id: manager, name: 'керівник', builtin: null, people: 1 },
        { id: seller, name: 'продавець', builtin: null, people: 2 },
      ],
      people: 1,
      title: false,
      everyone: false,
    });
    expect(p.can).toEqual({ addCategories: 'no', removeCategories: false, visibility: false, title: false, share: false, propose: true, askType: false });
    // Богдан: роль открывает вещь и вправе присваивать — может всё с категориями, но не видимость.
    expect((await good(props.get(bob, t))).can).toEqual({ addCategories: 'any', removeCategories: true, visibility: false, title: false, share: false, propose: false, askType: false });
    // Автор без права присваивать: добавить не может ничего, снять может.
    expect((await good(props.get(ann, t))).can).toMatchObject({ addCategories: 'no', removeCategories: true, visibility: true, title: true, share: true, propose: true });
    const shared = await thing([], [bob]);
    expect((await good(props.get(bob, shared))).can).toMatchObject({ addCategories: 'not-widening', removeCategories: false, propose: true });
    expect(await refused(things.update(bob, shared, { categoryIds: [staff] }))).toBe('widens-access');
  });

  it('правка отвечает, как изменился круг', async () => {
    const t = await thing([sales]);
    const change = async (who: Person, patch: object) => (await good(props.update(who, t, patch))).circle;
    const wide = await change(master, { categoryIds: [sales, staff] });
    expect([wide.change, roleNames(wide.before), roleNames(wide.after)]).toEqual(['wider', ['керівник', 'продавець'], ['кадровик', 'керівник', 'продавець']]);
    expect((await change(master, { categoryIds: [staff] })).change).toBe('narrower');
    expect((await change(master, { categoryIds: [sales], title: 'Новий' })).change).toBe('both');
    expect((await change(ann, { title: 'Ще' })).change).toBe('same');
    const titled = await change(ann, { visibility: 'public' });
    expect([titled.change, titled.after.title]).toEqual(['wider', true]);
    const shut = await change(ann, { visibility: 'personal' });
    expect([shut.change, shut.after.roles, shut.after.master]).toEqual(['narrower', [], true]);
    expect(await refused(props.update(eve, t, { title: 'x' }))).toBe('not-found');
  });

  it('предложить и «да»: вещь прежняя до ответа, автор узнаёт; после «да» роль вещь открывает, журнал пишет того, кто принял', async () => {
    const t = await thing([], [bob]);
    const p = await propose(bob, t, staff);
    expect(p).toMatchObject({
      source: 'person', by: bob, state: 'open', thing: { id: t, kind: 'project', title: 'Прайс' }, categories: [{ id: staff, path: 'Кадри' }],
      visibility: 'hidden', decidedAt: null, decidedBy: null, canAnswer: false,
    });
    expect([roleNames(p.seenNow), roleNames(p.seenAfter)]).toEqual([[], ['кадровик', 'керівник']]);
    expect(await row(t)).toMatchObject({ categories: [] });
    expect(await things.canOpen(eve.id, t)).toBe(false);
    expect([await told(ann), await told(master), await told(bob)]).toEqual([[p.id], [], []]);
    expect(journal.records.filter((r) => r.action === 'category.proposed')).toEqual([
      expect.objectContaining({ person: { id: bob.id, label: bob.email }, object: { type: 'thing', id: t }, change: { proposal: { after: p.id }, categories: { before: [], after: ['Кадри'] } } }),
    ]);
    // Анна категории не видит, но в предложении её путь есть: иначе отвечать не на что (решение, п. 2).
    const hers = await good(props.proposal(ann, t, p.id));
    expect([hers.categories, hers.canAnswer]).toEqual([[{ id: staff, path: 'Кадри' }], true]);
    expect((await things.listCategories(ann)).map((c) => c.id)).not.toContain(staff);
    // Сам предложивший и посторонние не отвечают.
    expect([await refused(props.answer(bob, t, p.id, 'yes')), await refused(props.answer(eve, t, p.id, 'yes')), await refused(props.proposal(sam, t, p.id))]).toEqual(['forbidden', 'not-found', 'not-found']);

    journal.records.length = 0;
    const done = await good(props.answer(ann, t, p.id, 'yes'));
    expect(done).toMatchObject({ state: 'accepted', decidedBy: ann, canAnswer: false });
    expect(await row(t)).toMatchObject({ categories: [staff], visibility: 'hidden' });
    expect(await things.canOpen(eve.id, t)).toBe(true);
    expect(journal.records).toEqual([
      expect.objectContaining({
        action: 'thing.changed',
        person: { id: ann.id, label: ann.email },
        change: { categories: { before: [], after: ['Кадри'] }, proposal: { after: p.id }, 'proposed-by': { after: bob.email } },
      }),
    ]);
    const again = await props.answer(master, t, p.id, 'no');
    expect(again).toMatchObject({ ok: false, error: 'answered', proposal: { state: 'accepted' } });
  });

  it('вещь закрылась — предложения к ней не видит и не отвечает на него никто, кроме тех, кому она открыта; открылась снова — видит', async () => {
    const t = await thing([], [bob]);
    const p = await propose(bob, t, staff);
    expect(await good(props.proposal(bob, t, p.id))).toMatchObject({ id: p.id, canAnswer: false });
    await good(things.unshare(ann, t, bob.id));
    expect(await things.canOpen(bob.id, t)).toBe(false);
    expect([await refused(props.proposal(bob, t, p.id)), await refused(props.answer(bob, t, p.id, 'yes')), await refused(props.answer(bob, t, p.id, 'no'))]).toEqual(['not-found', 'not-found', 'not-found']);
    // Публичная закрытая вещь видна названием — и тогда о предложении ни слова.
    await good(things.update(ann, t, { visibility: 'public' }));
    expect(await refused(props.proposal(bob, t, p.id))).toBe('not-found');
    expect(await good(props.proposal(ann, t, p.id))).toMatchObject({ state: 'open', canAnswer: true });
    await good(things.share(ann, t, bob.id));
    expect(await good(props.proposal(bob, t, p.id))).toMatchObject({ state: 'open' });
    expect(await refused(props.answer(bob, t, p.id, 'yes'))).toBe('forbidden');
    await good(things.unshare(ann, t, bob.id));
    expect(await good(props.answer(ann, t, p.id, 'no'))).toMatchObject({ state: 'declined', decidedBy: ann });
    expect(await refused(props.answer(bob, t, p.id, 'yes'))).toBe('not-found');
  });

  it('«нет»: вещь прежняя; то же снова — через сутки, другое — сразу; повтор открытого — то же самое, без нового уведомления', async () => {
    const t = await thing([], [bob]);
    const p = await propose(bob, t, staff);
    expect(await good(props.propose(bob, t, [staff]))).toMatchObject({ created: false, proposal: { id: p.id } });
    expect(await told(ann)).toEqual([p.id]);
    expect(await good(props.answer(ann, t, p.id, 'no'))).toMatchObject({ state: 'declined', decidedBy: ann });
    expect(await row(t)).toMatchObject({ categories: [] });
    expect(actions()).toContain('category.proposal-declined');
    const paused = await props.propose(bob, t, [staff]);
    expect(paused).toMatchObject({ ok: false, error: 'recently-denied' });
    if (!paused.ok && paused.error === 'recently-denied') expect(paused.retryAt.getTime() - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    expect((await good(props.propose(bob, t, [staff, sales]))).created).toBe(true);
    await admin.query(`UPDATE "agent_proposal" SET "answeredAt" = now() - interval '25 hours' WHERE "id" = $1`, [p.id]);
    expect((await good(props.propose(bob, t, [staff]))).created).toBe(true);
  });

  it('права присваивать нет ни у предложившего, ни у автора: узнают все, кто вправе, и отвечает любой из них', async () => {
    const t = await thing([sales]);
    const p = await propose(sam, t, retail);
    expect([await told(ann), await told(bob), await told(master), await told(eve)]).toEqual([[], [p.id], [p.id], []]);
    expect(await refused(props.answer(ann, t, p.id, 'yes'))).toBe('not-found');
    expect(await good(props.answer(bob, t, p.id, 'yes'))).toMatchObject({ state: 'accepted', decidedBy: bob });
    expect((await row(t))?.categories).toEqual([sales, retail].sort());
    // Автор без права просит на свою вещь — отвечает тот, у кого оно есть.
    const own = await thing();
    const asked = await propose(ann, own, sales);
    expect([await told(ann), await told(master)]).toEqual([[], [asked.id, p.id]]);
    expect(await refused(props.answer(ann, own, asked.id, 'yes'))).toBe('forbidden');
  });

  it('не нужно и нельзя: вправе сам, категория уже есть, не видна, чужая личная, пусто, больше десяти', async () => {
    const t = await thing([sales], [eve]);
    expect(await refused(props.propose(bob, t, [staff]))).toBe('not-needed');
    expect(await refused(props.propose(sam, t, [sales]))).toBe('not-needed');
    expect(await refused(props.propose(sam, t, [staff]))).toBe('bad-category');
    expect(await refused(props.propose(sam, t, []))).toBe('bad-category');
    expect(await refused(props.propose(sam, t, 'x'))).toBe('bad-category');
    expect(await refused(props.propose(master, t, Array.from({ length: CATEGORY_PROPOSAL_LIMITS.categories + 1 }, (_, i) => MISSING.slice(0, -2) + String(10 + i))))).toBe('bad-category');
    await good(roles.changeRole(master, seller, { rights: { createCategories: true } }));
    const mine = (await good(things.createCategory(sam, { name: 'Моє', parentId: sales, visibility: 'personal' }))).id;
    expect(await refused(props.propose(sam, t, [mine]))).toBe('forbidden');
    await good(roles.changeRole(master, seller, { rights: { createCategories: false } }));
    expect(actions().filter((a) => a.startsWith('category.prop'))).toEqual([]);
  });

  it('права — на момент ответа: предложивший потерял право — автор больше не отвечает, отвечает Мастер', async () => {
    const t = await thing([], [bob]);
    const p = await propose(bob, t, staff);
    await good(roles.changeRole(master, manager, { rights: { assignCategories: false } }));
    try {
      expect(await refused(props.answer(ann, t, p.id, 'yes'))).toBe('not-found');
      expect(await row(t)).toMatchObject({ categories: [] });
      expect(await good(props.answer(master, t, p.id, 'yes'))).toMatchObject({ state: 'accepted' });
    } finally {
      await good(roles.changeRole(master, manager, { rights: { assignCategories: true } }));
    }
  });

  it('круг стал шире показанного — changed с новой карточкой, следующее «да» выполняется; категорию удалили — bad-category; срок вышел — expired', async () => {
    const t = await thing([], [bob]);
    const p = await propose(bob, t, staff);
    await good(roles.setRoleAccess(master, seller, { categoryIds: [sales, staff] }));
    try {
      const r = await props.answer(ann, t, p.id, 'yes');
      expect(r).toMatchObject({ ok: false, error: 'changed', proposal: { state: 'open', canAnswer: true } });
      if (!r.ok && 'proposal' in r) expect(roleNames(r.proposal.seenAfter)).toEqual(['кадровик', 'керівник', 'продавець']);
      expect(await row(t)).toMatchObject({ categories: [] });
      expect(await good(props.answer(ann, t, p.id, 'yes'))).toMatchObject({ state: 'accepted' });
    } finally {
      await good(roles.setRoleAccess(master, seller, { categoryIds: [sales] }));
    }
    const temporary = (await good(things.createCategory(master, { name: 'Тимчасова', parentId: staff }))).id;
    const u = await thing([], [bob]);
    const q = await propose(bob, u, temporary);
    await good(things.deleteCategory(master, temporary));
    expect(await refused(props.answer(ann, u, q.id, 'yes'))).toBe('bad-category');
    await admin.query(`UPDATE "agent_proposal" SET "expiresAt" = now() WHERE "id" = $1`, [q.id]);
    expect(await props.answer(ann, u, q.id, 'yes')).toMatchObject({ ok: false, error: 'expired', proposal: { state: 'expired', canAnswer: false } });
  });

  it('видимость от предложенной категории: до ответа прежняя, после — от категории', async () => {
    const t = await thing([], [bob]);
    const p = await propose(bob, t, open);
    expect([p.visibility, p.seenNow.title, p.seenAfter.title]).toEqual(['public', false, true]);
    expect(await row(t)).toMatchObject({ visibility: 'hidden' });
    await good(props.answer(ann, t, p.id, 'yes'));
    expect(await row(t)).toEqual({ visibility: 'public', visibilityFrom: open, categories: [open] });
  });

  it('двое ответили сразу — один ответ, второму answered; журнал не записался — ничего не изменилось', async () => {
    const t = await thing([], [bob]);
    const p = await propose(bob, t, staff);
    const both = await Promise.all([refused(props.answer(ann, t, p.id, 'yes')), refused(props.answer(master, t, p.id, 'no'))]);
    expect(both.sort()).toEqual(['answered', 'ok']);

    const u = await thing([], [bob]);
    const q = await propose(bob, u, staff);
    const record = journal.record;
    journal.record = async (r: JournalRecord) => {
      if (r.action === 'thing.changed' || r.action === 'category.proposed') throw new Error('журнал недоступен');
      return record(r);
    };
    try {
      await expect(props.answer(ann, u, q.id, 'yes')).rejects.toThrow('журнал недоступен');
      await expect(props.propose(bob, u, [sales])).rejects.toThrow('журнал недоступен');
    } finally {
      journal.record = record;
    }
    expect(await row(u)).toMatchObject({ categories: [] });
    expect(await good(props.proposal(ann, u, q.id))).toMatchObject({ state: 'open' });
    expect((await admin.query('SELECT 1 FROM "agent_proposal" WHERE "thingId" = $1', [u])).rowCount).toBe(1);
    expect(await told(ann)).toEqual([q.id, p.id]);
  });

  it('пределы: открытых на вещь и новых в час; предложения разом предел не обходят', async () => {
    const t = await thing([], [bob]);
    const insert = (thingId: string, personId: string, n: number) =>
      admin.query(
        `INSERT INTO "agent_proposal" ("source", "personId", "kind", "thingId", "addCategoryIds", "removeCategoryIds", "shown", "expiresAt")
         SELECT 'person', $2, 'change', $1, ARRAY[gen_random_uuid()], '{}', '{"before":null,"after":{"categoryIds":[],"visibility":"hidden","roles":[],"people":[]}}', now() + interval '1 day' FROM generate_series(1, $3)`,
        [thingId, personId, n],
      );
    await insert(t, sam.id, CATEGORY_PROPOSAL_LIMITS.openPerThing);
    expect(await refused(props.propose(bob, t, [staff]))).toBe('too-many');
    const u = await thing([], [bob]);
    await insert(await thing(), bob.id, CATEGORY_PROPOSAL_LIMITS.perHour - 1);
    const pair = await Promise.all([props.propose(bob, u, [staff]), props.propose(bob, u, [sales])]);
    expect(pair.map((r) => (r.ok ? 'ok' : r.error)).sort()).toEqual(['ok', 'too-often']);
  });

  it('в свойствах: кто вправе ответить, видит все открытые, предложивший — свои последние пять, остальные — ничего', async () => {
    const t = await thing([], [bob, sam, eve]);
    const first = await propose(bob, t, staff);
    const second = await propose(eve, t, open);
    const list = async (who: Person): Promise<string[]> => (await good(props.get(who, t))).proposals.map((p) => p.id);
    expect(await list(master)).toEqual([second.id, first.id]);
    // У Евы права присваивать нет, у Анны тоже: на второе отвечает Мастер.
    expect(await list(ann)).toEqual([first.id]);
    expect(await list(bob)).toEqual([first.id]);
    expect(await list(eve)).toEqual([second.id]);
    expect(await list(sam)).toEqual([]);
    await good(props.answer(ann, t, first.id, 'no'));
    expect(await list(ann)).toEqual([]);
    expect(await list(bob)).toEqual([first.id]);
  });

  it('Система и ревизор: круг прежний — сразу, другой — предложение автору; личное и недоступное автору — отказ (Т16.43)', async () => {
    const t = await thing([sales]);
    expect(await props.assignBySystem('revisor', t, [retail])).toBe('assigned');
    expect((await row(t))?.categories).toEqual([sales, retail].sort());
    expect(journal.records).toEqual([expect.objectContaining({ action: 'thing.changed', person: { id: ann.id, label: ann.email }, via: { kind: 'system', id: 'revisor' } })]);
    expect(await props.assignBySystem('revisor', t, [retail])).toBe('nothing');
    expect(await props.assignBySystem('revisor', t, [staff])).toBe('refused');

    const u = await thing();
    expect(await props.assignBySystem('revisor', u, [sales])).toBe('proposed');
    expect(await props.assignBySystem('revisor', u, [sales])).toBe('proposed');
    expect((await row(u))?.categories).toEqual([]);
    const [p, ...more] = (await good(props.get(ann, u))).proposals;
    expect([p?.source, p?.by, p?.canAnswer, more]).toEqual(['revisor', null, true, []]);
    expect(await told(ann)).toEqual([p?.id]);
    await good(props.answer(ann, u, p?.id ?? '', 'no'));
    expect(await props.assignBySystem('revisor', u, [sales])).toBe('refused');
    // Сужение — тоже предложение: вещь открыта всем названием, категория её скрыла бы.
    await good(roles.setRoleAccess(master, seller, { categoryIds: [sales, secret] }));
    const v = await thing([sales], [], 'public');
    expect(await props.assignBySystem('system', v, [secret])).toBe('proposed');
    await good(roles.setRoleAccess(master, seller, { categoryIds: [sales] }));
    expect(await row(v)).toMatchObject({ visibility: 'public' });
    const own = await good(things.create(ann, { kind: 'artifact', title: 'моє' }, { personalOrigin: true }));
    expect(await props.assignBySystem('revisor', own.id, [retail])).toBe('refused');
    expect(await props.assignBySystem('revisor', MISSING, [retail])).toBe('refused');
  });
});
