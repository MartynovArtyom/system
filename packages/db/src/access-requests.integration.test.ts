// Запрос доступа к вещи, ответ и выданные доступы на настоящем PostgreSQL (карточка 5.5, договор #253 7945444432):
// Т11.23, Т11.24, Т11.27, Т11.29–Т11.36. Кто может просить и отвечать, уведомления, журнал, пределы, гонки.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ACCESS_REQUESTS_PER_HOUR,
  openDatabase,
  type AccessRequest,
  type AccessRequests,
  type Database,
  type NewThing,
  type Notifications,
  type People,
  type Roles,
  type Thing,
  type Things,
} from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const PASSWORD = 'p'.repeat(16);
const MISSING = '00000000-0000-4000-8000-000000000000';
const OWN_DB = 'system_access_requests_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
interface Person {
  id: string;
  email: string;
}
const no = (error: string) => ({ ok: false, error });

describe.skipIf(url === '')('запрос доступа к вещи на настоящем PostgreSQL', { timeout: 30_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let things: Things;
  let roles: Roles;
  let people: People;
  let requests: AccessRequests;
  let notifications: Notifications;
  let journal: ReturnType<typeof memoryJournal>;
  let master: Person;
  let ann: Person; // автор
  let bob: Person; // просит
  let kim: Person; // роль с правом на категорию
  let eve: Person; // роль, которой категория только видна

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
  });
  afterAll(async () => {
    await db?.close();
    await admin.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(`отказ: ${r.error}`);
    return r.value;
  }
  async function invited(email: string): Promise<Person> {
    const inv = await people.createInvitation(email, master);
    if (!inv.ok) throw new Error(inv.error);
    const r = await people.acceptInvitation(inv.token, PASSWORD);
    if (!r.ok) throw new Error(r.error);
    return { id: r.userId, email };
  }
  async function give(who: Person, assign: boolean, categoryIds: string[]): Promise<void> {
    const role = await good(roles.createRole(master, { name: `роль ${who.email}` }));
    await good(roles.changeRole(master, role.id, { rights: { assignCategories: assign } }));
    await good(roles.setRoleAccess(master, role.id, { categoryIds }));
    await good(roles.assignRole(master, who.id, role.id));
  }
  let category = '';
  let n = 0;
  const thing = (over: Partial<NewThing> = {}, personalOrigin = false): Promise<Thing> =>
    good(things.create(ann, { kind: 'process', title: `вещь ${++n}`, visibility: 'public', ...over }, { personalOrigin }));
  /** Общедоступная вещь Анны в категории: открывают её Анна, Мастер, Ким и Ева. */
  async function filed(): Promise<Thing> {
    const t = await thing();
    return good(things.update(master, t.id, { categoryIds: [category] }));
  }
  const ask = async (who: Person, t: { id: string }): Promise<AccessRequest> => (await good(requests.create(who, t.id))).request;
  const opens = async (who: Person, t: { id: string }) => (await things.get(who, t.id)).ok;
  const events = async (who: Person) => {
    const page = await notifications.list(who);
    if (!page.ok) throw new Error(page.error);
    return page.value.notifications.filter((x) => x.code.startsWith('access.')).map((x) => ({ code: x.code, params: x.params }));
  };
  const written = () =>
    journal.records.filter((r) => r.action.startsWith('access.') || r.action.startsWith('thing.access')).map((r) => ({ action: r.action, by: r.person.label, object: r.object, change: r.change }));

  beforeEach(async () => {
    await db?.close();
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
    db = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    await db.migrate();
    journal = memoryJournal();
    const m = await (await db.openAuth(journal)).createMaster('master@example.com', PASSWORD);
    if (!m.ok) throw new Error('нет Мастера');
    things = db.openThings(journal);
    roles = db.openRoles(journal);
    people = db.openPeople(journal);
    requests = db.openAccessRequests(journal);
    notifications = db.openNotifications(journal);
    const found = await admin.query<Person>('SELECT "id", "email" FROM "user"');
    master = found.rows[0] as Person;
    [ann, bob, kim, eve] = [await invited('ann@example.com'), await invited('bob@example.com'), await invited('kim@example.com'), await invited('eve@example.com')];
    const parent = (await good(things.createCategory(master, { name: 'Отдел' }))).id;
    category = (await good(things.createCategory(master, { name: 'Наём', parentId: parent }))).id;
    // Роли открыта категория выше: право действует вниз по дереву.
    await give(kim, true, [parent]);
    await give(eve, false, [parent]);
    journal.records.length = 0;
  });

  describe('кто и что может просить (Т11.23, Т11.24, Т11.27)', () => {
    it('закрытую вещь, видную названием, — в том числе чат; запрос виден просившему', async () => {
      for (const kind of ['record', 'file', 'chat', 'process'] as const) {
        const t = await thing({ kind: 'process' });
        await admin.query('UPDATE "thing" SET "kind" = $2 WHERE "id" = $1', [t.id, kind]);
        const r = await good(requests.create(bob, t.id));
        expect(r).toMatchObject({ created: true, request: { thing: { id: t.id, kind, title: t.title }, requester: bob, state: 'open', decidedAt: null, decidedBy: null } });
        expect(await requests.get(bob, r.request.id)).toEqual({ ok: true, value: r.request });
      }
    });

    it('скрытая, чужая личная, личная по происхождению, системная и несуществующая — одинаковый not-found, следов нет', async () => {
      const hidden = await thing({ visibility: 'hidden' });
      const personal = await thing({ visibility: 'personal' });
      const origin = await thing({ visibility: 'public' }, true);
      const home = await notifications.ensure(ann);
      await admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [home.chatId]);
      journal.records.length = 0;
      for (const id of [hidden.id, personal.id, origin.id, home.chatId, MISSING, 'не id']) {
        expect(await requests.create(bob, id), id).toEqual(no('not-found'));
        expect(await requests.closed(bob, id), id).toBeNull();
        expect(await requests.grantsOf(bob, id), id).toEqual(no('not-found'));
      }
      // И Мастеру чужое личное по происхождению не видно.
      expect(await requests.create(master, origin.id)).toEqual(no('not-found'));
      expect(written()).toEqual([]);
      expect((await admin.query('SELECT 1 FROM "access_request"')).rowCount).toBe(0);
    });

    it('открытую — already-open: автору, Мастеру, роли и тому, с кем поделились', async () => {
      const t = await filed();
      await good(things.share(ann, t.id, bob.id));
      for (const who of [ann, master, kim, eve, bob]) expect(await requests.create(who, t.id), who.email).toEqual(no('already-open'));
    });

    it('повтор при открытом запросе — тот же запрос, без новых уведомлений и записей; разом пять — тоже один', async () => {
      const t = await thing();
      const five = await Promise.all([1, 2, 3, 4, 5].map(() => good(requests.create(bob, t.id))));
      expect(new Set(five.map((x) => x.request.id)).size).toBe(1);
      expect(five.filter((x) => x.created)).toHaveLength(1);
      expect(await events(ann)).toHaveLength(1);
      expect(written()).toHaveLength(1);
    });

    it('вместо закрытой вещи — её название и мой открытый запрос', async () => {
      const t = await thing();
      const shown = { id: t.id, kind: 'process', title: t.title, type: 'process', subtype: null };
      expect(await requests.closed(bob, t.id)).toEqual({ thing: shown, request: null });
      const r = await ask(bob, t);
      expect(await requests.closed(bob, t.id)).toEqual({ thing: shown, request: r });
      expect(await requests.closed(eve, t.id)).toEqual({ thing: shown, request: null });
      expect(await requests.closed(ann, t.id)).toBeNull();
    });
  });

  describe('кого спрашивают и кто отвечает (Т11.29, Т11.30, Т11.34)', () => {
    it('уведомление — автору, Мастеру и роли с правом на категорию, каждому одно; роли, которой категория только видна, — нет', async () => {
      const t = await filed();
      const r = await ask(bob, t);
      const event = { code: 'access.requested', params: { requestId: r.id, thing: { id: t.id, kind: 'process', title: t.title }, person: bob } };
      for (const who of [ann, master, kim]) expect(await events(who), who.email).toEqual([event]);
      for (const who of [eve, bob]) expect(await events(who), who.email).toEqual([]);
      expect(written()).toEqual([{ action: 'access.requested', by: bob.email, object: { type: 'thing', id: t.id }, change: { request: { after: r.id } } }]);
    });

    it('Мастер — он же автор — получает одно уведомление', async () => {
      const t = await good(things.create(master, { kind: 'process', title: 'своя', visibility: 'public' }));
      await ask(bob, t);
      expect(await events(master)).toHaveLength(1);
    });

    it.each(['автор', 'Мастер', 'роль'])('выдаёт %s: просивший открывает эту вещь и только её; уведомление и журнал', async (who) => {
      const by = who === 'автор' ? ann : who === 'Мастер' ? master : kim;
      const t = await filed();
      const other = await filed();
      const r = await ask(bob, t);
      expect(await opens(bob, t)).toBe(false);
      const done = await good(requests.answer(by, r.id, 'granted'));
      expect(done).toMatchObject({ id: r.id, state: 'granted', decidedBy: by, decidedAt: expect.any(Date) as Date });
      expect(await opens(bob, t)).toBe(true);
      expect(await opens(bob, other)).toBe(false);
      expect(await events(bob)).toEqual([{ code: 'access.granted', params: { requestId: r.id, thing: { id: t.id, kind: 'process', title: t.title }, by } }]);
      expect(written().at(-1)).toEqual({
        action: 'thing.access-granted',
        by: by.email,
        object: { type: 'thing', id: t.id },
        change: { 'shared-with': { after: bob.email }, request: { after: r.id } },
      });
    });

    it('отказ: вещь закрыта, просивший узнаёт об ответе, в журнале — кто отказал и кому', async () => {
      const t = await filed();
      const r = await ask(bob, t);
      expect(await good(requests.answer(kim, r.id, 'denied'))).toMatchObject({ state: 'denied', decidedBy: kim });
      expect(await opens(bob, t)).toBe(false);
      expect(await events(bob)).toEqual([{ code: 'access.denied', params: { requestId: r.id, thing: { id: t.id, kind: 'process', title: t.title }, by: kim } }]);
      expect(written().at(-1)).toEqual({
        action: 'access.denied',
        by: kim.email,
        object: { type: 'thing', id: t.id },
        change: { requester: { after: bob.email }, request: { after: r.id } },
      });
    });

    it('без права: сам просивший — forbidden, посторонний и роль без права — not-found; ничего не изменилось', async () => {
      const t = await filed();
      const r = await ask(bob, t);
      expect(await requests.answer(bob, r.id, 'granted')).toEqual(no('forbidden'));
      const stranger = await invited('dan@example.com');
      for (const who of [eve, stranger]) {
        expect(await requests.answer(who, r.id, 'granted'), who.email).toEqual(no('not-found'));
        expect(await requests.get(who, r.id), who.email).toEqual(no('not-found'));
      }
      expect(await requests.answer(ann, MISSING, 'granted')).toEqual(no('not-found'));
      expect(await requests.get(bob, r.id)).toMatchObject({ ok: true, value: { state: 'open' } });
      expect(await opens(bob, t)).toBe(false);
    });

    it('право проверяется в момент ответа: роль потеряла право — ответить уже не может', async () => {
      const t = await filed();
      const r = await ask(bob, t);
      await give(kim, false, [category]);
      expect(await requests.answer(kim, r.id, 'granted')).toEqual(no('not-found'));
      expect(await good(requests.list(kim))).toEqual({ requests: [], nextCursor: null });
    });

    it('второй ответ — already-decided с тем, кто решил; двое разом — один ответ, одно уведомление, один доступ', async () => {
      const t = await filed();
      const r = await ask(bob, t);
      const both = await Promise.all([requests.answer(ann, r.id, 'granted'), requests.answer(kim, r.id, 'denied'), requests.answer(master, r.id, 'granted')]);
      expect(both.filter((x) => x.ok)).toHaveLength(1);
      const state = (await good(requests.get(bob, r.id))) as AccessRequest;
      for (const x of both) if (!x.ok) expect(x).toEqual({ ok: false, error: 'already-decided', request: expect.objectContaining({ state: state.state, decidedBy: state.decidedBy }) as AccessRequest });
      expect(await events(bob)).toHaveLength(1);
      expect(await opens(bob, t)).toBe(state.state === 'granted');
    });

    it('автор просто поделился, пока запрос ждал: это выдача по запросу', async () => {
      const t = await thing();
      const r = await ask(bob, t);
      await good(things.share(ann, t.id, bob.id));
      expect(await good(requests.get(bob, r.id))).toMatchObject({ state: 'granted', decidedBy: ann });
      expect((await events(bob)).map((e) => e.code)).toEqual(['access.granted']);
      expect(await good(requests.grantsOf(ann, t.id))).toEqual([{ person: bob, grantedAt: expect.any(Date) as Date, grantedBy: ann, byRequest: true }]);
      expect(written().map((w) => w.action)).toEqual(['access.requested', 'thing.access-granted']);
    });

    it('вещь стала скрытой и сменила имя, пока запрос ждал: отказ нового имени не раскрывает, выдача открывает', async () => {
      const t = await thing();
      const second = await thing();
      const r = await ask(bob, t);
      const s = await ask(bob, second);
      for (const x of [t, second]) await good(things.update(ann, x.id, { visibility: 'hidden', title: `тайное ${x.title}` }));
      expect(await good(requests.answer(ann, r.id, 'denied'))).toMatchObject({ thing: { title: `тайное ${t.title}` } });
      expect(await good(requests.get(bob, r.id))).toMatchObject({ thing: { title: t.title } });
      expect((await events(bob))[0]).toMatchObject({ code: 'access.denied', params: { thing: { title: t.title } } });
      await good(requests.answer(ann, s.id, 'granted'));
      expect(await good(requests.get(bob, s.id))).toMatchObject({ thing: { title: `тайное ${second.title}` } });
      expect(await opens(bob, second)).toBe(true);
    });
  });

  describe('списки', () => {
    it('на что я вправе ответить — и только; mine — мои; по состоянию; страницами без потерь и повторов', async () => {
      const own = await thing();
      const shared = await filed();
      const a = await ask(bob, own);
      const b = await ask(bob, shared);
      await good(requests.answer(ann, a.id, 'denied'));
      const ids = async (who: Person, o: Parameters<AccessRequests['list']>[1] = {}) => (await good(requests.list(who, o))).requests.map((r) => r.id);
      expect(await ids(ann)).toEqual([b.id, a.id]);
      expect(await ids(kim)).toEqual([b.id]);
      expect(await ids(eve)).toEqual([]);
      expect(await ids(bob)).toEqual([]);
      expect(await ids(bob, { mine: true })).toEqual([b.id, a.id]);
      expect(await ids(ann, { mine: true })).toEqual([]);
      expect(await ids(master, { state: 'open' })).toEqual([b.id]);
      expect(await ids(master, { state: 'denied' })).toEqual([a.id]);
      const first = await good(requests.list(master, { limit: 1 }));
      const next = await good(requests.list(master, { limit: 1, cursor: first.nextCursor as string }));
      expect([...first.requests, ...next.requests].map((r) => r.id)).toEqual([b.id, a.id]);
      expect(next.nextCursor).toBeNull();
      expect(await requests.list(master, { cursor: 'мусор' })).toEqual(no('bad-cursor'));
    });
  });

  describe('выданные доступы (Т11.34–Т11.36)', () => {
    async function granted(): Promise<{ t: Thing; r: AccessRequest }> {
      const t = await filed();
      const r = await ask(bob, t);
      await good(requests.answer(ann, r.id, 'granted'));
      return { t, r };
    }

    it('видны автору, Мастеру и роли с правом; остальным, кто открывает, — forbidden; «поделились» отличается от «по запросу»', async () => {
      const { t } = await granted();
      const dan = await invited('dan@example.com');
      await good(things.share(master, t.id, dan.id));
      const list = [
        { person: bob, grantedAt: expect.any(Date) as Date, grantedBy: ann, byRequest: true },
        { person: dan, grantedAt: expect.any(Date) as Date, grantedBy: master, byRequest: false },
      ];
      for (const who of [ann, master, kim]) expect(await good(requests.grantsOf(who, t.id)), who.email).toEqual(list);
      for (const who of [eve, bob, dan]) expect(await requests.grantsOf(who, t.id), who.email).toEqual(no('forbidden'));
    });

    it('чат по выданному доступу: просивший читает переписку, остальным она закрыта, писать нельзя; забрали — снова закрыта (Т11.27, Т11.32)', async () => {
      const chats = db.openChats(journal);
      const chat = await good(chats.createChat(ann, { personal: false, title: 'Наём в отдел' }));
      await good(chats.appendMessage(ann, chat.id, { role: 'person', status: 'done', parts: [{ type: 'text', text: 'привет' }] }));
      const other = await good(chats.createChat(ann, { personal: false, title: 'Другой' }));
      const personal = await good(chats.createChat(ann));
      await good(things.update(ann, chat.id, { visibility: 'public' }));
      const all = [chat.id, other.id, personal.id];
      const reads = async (who: Person) => [...(await chats.transcriptOpen(who, all))].sort();
      expect(await reads(bob)).toEqual([]);
      const r = await ask(bob, chat);
      await good(requests.answer(ann, r.id, 'granted'));
      expect(await reads(bob)).toEqual([chat.id]);
      expect((await good(chats.readMessages(bob, chat.id))).messages.map((m) => m.parts)).toEqual([[{ type: 'text', text: 'привет' }]]);
      // Открытие чужого — в журнале: кто, чей, какой чат; ни названия, ни текста. Своё не пишется.
      journal.records.length = 0;
      await chats.recordOpened(bob, chat.id);
      await chats.recordOpened(ann, chat.id);
      expect(journal.records.map((x) => ({ action: x.action, by: x.person.label, object: x.object, place: x.place, change: x.change }))).toEqual([
        { action: 'chat.opened', by: bob.email, object: { type: 'thing', id: chat.id }, place: { chatId: chat.id }, change: { owner: { after: ann.email } } },
      ]);
      // Мастер открывает вещь, но не переписку; роль с правом — тоже.
      for (const who of [master, kim, eve]) expect(await reads(who), who.email).toEqual([]);
      expect(await reads(ann)).toEqual([...all].sort());
      expect((await chats.setChatModel(bob, chat.id, null)).ok).toBe(false);
      // Попросить доступ к личному чату нельзя: ответ как на несуществующий.
      expect(await requests.create(bob, personal.id)).toEqual(await requests.create(bob, MISSING));
      expect(await requests.create(bob, personal.id)).toEqual(no('not-found'));
      // Строка доступа к личному, откуда бы ни взялась, переписку не открывает (Т08.22).
      await admin.query('INSERT INTO "thing_access" ("thingId", "userId", "grantedById") VALUES ($1, $2, $3)', [personal.id, bob.id, ann.id]);
      expect(await reads(bob)).toEqual([chat.id]);
      await good(things.unshare(ann, chat.id, bob.id));
      expect(await reads(bob)).toEqual([]);
    });

    it.each(['автор', 'Мастер', 'роль'])('забирает %s, хотя выдал не он: вещь снова закрыта, журнал, можно просить снова', async (who) => {
      const by = who === 'автор' ? ann : who === 'Мастер' ? master : kim;
      const { t, r } = await granted();
      await good(things.unshare(by, t.id, bob.id));
      expect(await opens(bob, t)).toBe(false);
      expect(await good(requests.grantsOf(ann, t.id))).toEqual([]);
      expect(written().at(-1)).toEqual({
        action: 'thing.access-revoked',
        by: by.email,
        object: { type: 'thing', id: t.id },
        change: { 'shared-with': { before: bob.email }, request: { before: r.id } },
      });
      // Повтор ничего не пишет.
      const before = journal.records.length;
      await good(things.unshare(by, t.id, bob.id));
      expect(journal.records).toHaveLength(before);
      expect((await good(requests.create(bob, t.id))).created).toBe(true);
    });

    it('роль без права не забирает, а с правом не забирает то, чем просто поделились', async () => {
      const { t } = await granted();
      const dan = await invited('dan@example.com');
      await good(things.share(ann, t.id, dan.id));
      expect(await things.unshare(eve, t.id, bob.id)).toEqual(no('forbidden'));
      expect(await things.unshare(bob, t.id, dan.id)).toEqual(no('forbidden'));
      expect(await things.unshare(kim, t.id, dan.id)).toEqual(no('forbidden'));
      expect(await opens(dan, t)).toBe(true);
      expect(await opens(bob, t)).toBe(true);
    });

    it('смена категории и видимости пересчитывает доступ ролей, а выданный по запросу остаётся и виден', async () => {
      const { t } = await granted();
      await good(things.update(master, t.id, { categoryIds: [], visibility: 'hidden' }));
      expect(await opens(eve, t)).toBe(false);
      expect(await opens(bob, t)).toBe(true);
      expect(await good(requests.grantsOf(ann, t.id))).toMatchObject([{ person: bob, byRequest: true }]);
      await good(things.update(ann, t.id, { visibility: 'personal' }));
      expect(await opens(bob, t)).toBe(true);
    });

    it('вещь стала личной по происхождению: доступы по запросу стёрты, открытые запросы закрыты отказом, журнал', async () => {
      const { t, r } = await granted();
      const dan = await invited('dan@example.com');
      const waiting = await ask(dan, t);
      journal.records.length = 0;
      await admin.query('UPDATE "thing" SET "personalOrigin" = TRUE WHERE "id" = $1', [t.id]);
      // Уже само правило никого не пускает…
      expect(await opens(bob, t)).toBe(false);
      expect(await requests.answer(ann, waiting.id, 'granted')).toEqual(no('not-found'));
      // …а действие, которое это сделало, стирает и сами доступы — в своей транзакции.
      const client = new pg.Client({ connectionString: ownUrl() });
      await client.connect();
      try {
        await client.query('BEGIN');
        await requests.dropRequested(client as unknown as pg.PoolClient, ann, t.id);
        await client.query('COMMIT');
      } finally {
        await client.end();
      }
      expect(await good(requests.grantsOf(ann, t.id))).toEqual([]);
      await admin.query('UPDATE "thing" SET "personalOrigin" = FALSE WHERE "id" = $1', [t.id]);
      expect(await opens(bob, t)).toBe(false);
      expect(await good(requests.get(dan, waiting.id))).toMatchObject({ state: 'denied', decidedBy: ann });
      expect((await events(dan)).map((e) => e.code)).toEqual(['access.denied']);
      expect(written().map((w) => [w.action, w.change])).toEqual([
        ['access.denied', { requester: { after: dan.email }, request: { after: waiting.id } }],
        ['thing.access-revoked', { 'shared-with': { before: bob.email }, request: { before: r.id } }],
      ]);
    });
  });

  describe('пределы и сбои', () => {
    it('двадцать новых запросов в час: двадцать первый — too-many со временем; разом — тоже не больше двадцати', async () => {
      const list: Thing[] = [];
      for (let i = 0; i < ACCESS_REQUESTS_PER_HOUR + 3; i++) list.push(await thing());
      const all = await Promise.all(list.map((t) => requests.create(bob, t.id)));
      expect(all.filter((r) => r.ok)).toHaveLength(ACCESS_REQUESTS_PER_HOUR);
      const refused = all.find((r) => !r.ok) as { error: string; retryAt: Date };
      expect(refused.error).toBe('too-many');
      expect(refused.retryAt.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
      // Предел — на человека; прошёл час — снова можно.
      const left = list[all.findIndex((r) => !r.ok)] as Thing;
      expect((await requests.create(eve, left.id)).ok).toBe(true);
      await admin.query(`UPDATE "access_request" SET "createdAt" = "createdAt" - interval '61 minutes' WHERE "requesterId" = $1`, [bob.id]);
      expect((await requests.create(bob, left.id)).ok).toBe(true);
    });

    it('после отказа та же вещь — через сутки; другая — сразу', async () => {
      const t = await thing();
      const r = await ask(bob, t);
      await good(requests.answer(ann, r.id, 'denied'));
      const again = await requests.create(bob, t.id);
      expect(again).toEqual({ ok: false, error: 'recently-denied', retryAt: expect.any(Date) as Date });
      expect((again as { retryAt: Date }).retryAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
      expect((await requests.create(bob, (await thing()).id)).ok).toBe(true);
      await admin.query(`UPDATE "access_request" SET "decidedAt" = "decidedAt" - interval '25 hours' WHERE "id" = $1`, [r.id]);
      expect((await good(requests.create(bob, t.id))).created).toBe(true);
    });

    it('журнал недоступен — ни запроса, ни ответа, ни доступа, ни уведомлений, ни возврата', async () => {
      const t = await filed();
      const down = { code: 'JOURNAL_UNAVAILABLE' };
      for (const who of [ann, master, kim, bob]) await notifications.ensure(who);
      journal.down = true;
      await expect(requests.create(bob, t.id)).rejects.toMatchObject(down);
      expect(await events(ann)).toEqual([]);
      journal.down = false;
      const r = await ask(bob, t);
      journal.down = true;
      for (const a of ['granted', 'denied'] as const) await expect(requests.answer(ann, r.id, a)).rejects.toMatchObject(down);
      expect(await opens(bob, t)).toBe(false);
      expect(await events(bob)).toEqual([]);
      expect(await good(requests.get(bob, r.id))).toMatchObject({ state: 'open' });
      journal.down = false;
      await good(requests.answer(ann, r.id, 'granted'));
      journal.down = true;
      await expect(things.unshare(kim, t.id, bob.id)).rejects.toMatchObject(down);
      expect(await opens(bob, t)).toBe(true);
    });
  });
});
