// Интеграционные тесты вещей на настоящем PostgreSQL (карточка 2.1): каждая ветка правила «кто открывает»
// (автор, поделились, роль по категории, роль по предку категории, Мастер, Мастер и личное по происхождению,
// personal, посторонний, вещь без категории), public только названием, отказ менять чужую вещь, журнал.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database, type Thing, type Things } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PASSWORD = 'p'.repeat(16);
const quiet = () => undefined;
const MISSING = '00000000-0000-4000-8000-000000000000';

/** Своя база для этого файла: другие интеграционные тесты идут параллельно и пересоздают схему в своих. */
const OWN_DB = 'system_things_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

interface Person {
  id: string;
  email: string;
}

/**
 * Предел каждого теста вещей (карточка 2.11, #142). Тест делает несколько десятков запросов к настоящему
 * PostgreSQL (вещи, категории, роли, списки и поиск на каждую проверку), а эту базу в тот же момент грузят
 * остальные файлы набора, которые идут параллельно. Шёл до 0,7 с при сборке рядом и до 2,6 с при полной
 * загрузке машины; общий предел 5 с однажды не выдержал. 30 с — запас больше 10 раз.
 */
const THINGS_TEST_TIMEOUT_MS = 30_000;

describe.skipIf(url === '')('вещи и «кто открывает» на настоящем PostgreSQL', { timeout: THINGS_TEST_TIMEOUT_MS }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let things: Things;
  let journal: ReturnType<typeof memoryJournal>;
  let master: Person;
  let author: Person;
  let colleague: Person;
  let stranger: Person;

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

  async function person(email: string): Promise<Person> {
    const r = await admin.query<{ id: string }>(
      'INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"',
      [email],
    );
    return { id: r.rows[0]?.id ?? '', email };
  }

  /** Роль с открытыми категориями (экрана и адресов для ролей на этапе 2 нет: только таблицы, Т16.31). */
  async function role(member: Person, categoryIds: string[]): Promise<void> {
    const r = await admin.query<{ id: string }>(`INSERT INTO "role" ("name") VALUES ('role') RETURNING "id"`);
    const roleId = r.rows[0]?.id ?? '';
    await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2)', [member.id, roleId]);
    for (const c of categoryIds) await admin.query('INSERT INTO "role_category" ("roleId", "categoryId") VALUES ($1, $2)', [roleId, c]);
  }

  async function category(name: string, parentId?: string): Promise<string> {
    const r = await things.createCategory(master, parentId === undefined ? { name } : { name, parentId });
    if (!r.ok) throw new Error(`категория не создана: ${r.error}`);
    return r.value.id;
  }

  async function thing(by: Person, input: { visibility?: string; categoryIds?: string[] } = {}, personalOrigin = false): Promise<Thing> {
    const r = await things.create(by, { kind: 'record', title: `вещь ${Math.random()}`, ...input }, { personalOrigin });
    if (!r.ok) throw new Error(`вещь не создана: ${r.error}`);
    return r.value;
  }

  /** Как человек видит вещь: 'open' — целиком, 'title' — только названием (public), 'none' — не видит вовсе. */
  async function view(who: Person, t: Thing): Promise<'open' | 'title' | 'none'> {
    const got = await things.get(who, t.id);
    const listed = (await things.list(who)).find((i) => i.id === t.id);
    const byTitle = (await things.list(who, t.title)).find((i) => i.id === t.id);
    const canOpen = await things.canOpen(who.id, t.id);
    if (got.ok) {
      expect(listed?.access, 'в списке целиком').toBe(true);
      expect(byTitle?.access, 'в поиске целиком').toBe(true);
      expect(canOpen).toBe(true);
      return 'open';
    }
    expect(canOpen).toBe(false);
    if (got.error === 'forbidden') {
      expect(listed, 'в списке только названием').toEqual({ access: false, id: t.id, kind: t.kind, title: t.title, type: t.type, subtype: t.subtype });
      expect(byTitle?.access).toBe(false);
      return 'title';
    }
    expect(got.error).toBe('not-found');
    expect(listed, 'нет в списке').toBeUndefined();
    expect(byTitle, 'нет в поиске даже по точному названию').toBeUndefined();
    return 'none';
  }

  beforeEach(async () => {
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    const auth = await db.openAuth(journal);
    const m = await auth.createMaster('master@example.com', PASSWORD);
    if (!m.ok) throw new Error('установщик не прошёл');
    master = { id: m.userId, email: 'master@example.com' };
    things = db.openThings(journal);
    author = await person('author@example.com');
    colleague = await person('colleague@example.com');
    stranger = await person('stranger@example.com');
    // Автор грузит в базу и присваивает любую видимую категорию (права ролей — 5.1); вещей эта роль сама не открывает.
    await admin.query(`WITH r AS (
      INSERT INTO "role" ("name", "canAssignCategories", "canGrantAccess", "uploadKinds") VALUES ('автор', true, true, '{file,record}') RETURNING "id"
    ) INSERT INTO "person_role" ("userId", "roleId") SELECT $1, "id" FROM r`, [author.id]);
    journal.records.length = 0;
    return async () => {
      await db.close();
    };
  });

  it('создание: UUID, автор, тип по виду, видимость по умолчанию hidden, категории; журнал thing.created', async () => {
    const sales = await category('Продажи');
    const r = await things.create(author, { kind: 'file', title: '  Договор  ', categoryIds: [sales] });
    if (!r.ok) throw new Error(r.error);
    expect(r.value).toMatchObject({ kind: 'file', title: 'Договор', authorId: author.id, type: 'file', subtype: null, visibility: 'hidden', categoryIds: [sales] });
    expect(r.value.id).toMatch(UUID);
    const entry = journal.records.find((e) => e.action === 'thing.created');
    expect(entry).toMatchObject({
      person: { id: author.id, label: author.email },
      object: { type: 'thing', id: r.value.id },
      change: { kind: { after: 'file' }, title: { after: 'Договор' }, visibility: { after: 'hidden' }, categories: { after: ['Продажи'] } },
    });
  });

  it('создание: неверный вид, пустое название, неизвестная видимость, несуществующая категория — отказ, ничего не записано', async () => {
    expect(await things.create(author, { kind: 'secret', title: 'x' })).toEqual({ ok: false, error: 'bad-kind' });
    expect(await things.create(author, { kind: 'record', title: '   ' })).toEqual({ ok: false, error: 'bad-title' });
    expect(await things.create(author, { kind: 'record', title: 'x'.repeat(301) })).toEqual({ ok: false, error: 'bad-title' });
    expect(await things.create(author, { kind: 'record', title: 'x', visibility: 'everyone' })).toEqual({ ok: false, error: 'bad-visibility' });
    expect(await things.create(author, { kind: 'record', title: 'x', categoryIds: [MISSING] })).toEqual({ ok: false, error: 'bad-category' });
    expect(await things.create(author, { kind: 'record', title: 'x', categoryIds: 'nope' })).toEqual({ ok: false, error: 'bad-category' });
    expect((await admin.query('SELECT 1 FROM "thing"')).rowCount).toBe(0);
    expect(journal.records).toHaveLength(0);
  });

  it('автор открывает свою вещь при любой видимости, в том числе личное по происхождению', async () => {
    for (const visibility of ['hidden', 'public', 'personal']) {
      expect(await view(author, await thing(author, { visibility }))).toBe('open');
    }
    expect(await view(author, await thing(author, {}, true))).toBe('open');
  });

  it('посторонний: hidden и personal не видит вовсе, public видит только названием', async () => {
    const sales = await category('Продажи');
    expect(await view(stranger, await thing(author, { visibility: 'hidden', categoryIds: [sales] }))).toBe('none');
    expect(await view(stranger, await thing(author, { visibility: 'personal', categoryIds: [sales] }))).toBe('none');
    expect(await view(stranger, await thing(author, { visibility: 'public', categoryIds: [sales] }))).toBe('title');
    expect(await view(stranger, await thing(author, { visibility: 'public' }))).toBe('title');
  });

  it('с кем поделились — открывает hidden, public и personal; забрали доступ — снова не видит', async () => {
    for (const visibility of ['hidden', 'public', 'personal']) {
      const t = await thing(author, { visibility });
      expect(await things.share(author, t.id, colleague.id)).toEqual({ ok: true, value: undefined });
      expect(await view(colleague, t)).toBe('open');
      expect(await things.unshare(author, t.id, colleague.id)).toEqual({ ok: true, value: { offerPersonal: false } });
      expect(await view(colleague, t)).toBe(visibility === 'public' ? 'title' : 'none');
    }
  });

  it('роль по категории открывает hidden и public, но не personal', async () => {
    const sales = await category('Продажи');
    await role(colleague, [sales]);
    expect(await view(colleague, await thing(author, { visibility: 'hidden', categoryIds: [sales] }))).toBe('open');
    expect(await view(colleague, await thing(author, { visibility: 'public', categoryIds: [sales] }))).toBe('open');
    expect(await view(colleague, await thing(author, { visibility: 'personal', categoryIds: [sales] }))).toBe('none');
    // Достаточно одной из категорий вещи.
    const hr = await category('Кадры');
    expect(await view(colleague, await thing(author, { visibility: 'hidden', categoryIds: [hr, sales] }))).toBe('open');
    // Чужая категория не открывает.
    expect(await view(colleague, await thing(author, { visibility: 'hidden', categoryIds: [hr] }))).toBe('none');
  });

  it('роль по предку категории: открыт родитель — открыты вещи во всех подкатегориях на любую глубину; не наоборот', async () => {
    const sales = await category('Продажи');
    const contracts = await category('Договоры', sales);
    const y2026 = await category('2026', contracts);
    await role(colleague, [sales]);
    expect(await view(colleague, await thing(author, { visibility: 'hidden', categoryIds: [contracts] }))).toBe('open');
    expect(await view(colleague, await thing(author, { visibility: 'hidden', categoryIds: [y2026] }))).toBe('open');
    // Роли открыта подкатегория — вещь родителя ей не открыта.
    await role(stranger, [y2026]);
    expect(await view(stranger, await thing(author, { visibility: 'hidden', categoryIds: [sales] }))).toBe('none');
  });

  it('Мастер открывает hidden, public и personal, но не личное по происхождению', async () => {
    expect(await view(master, await thing(author, { visibility: 'hidden' }))).toBe('open');
    expect(await view(master, await thing(author, { visibility: 'public' }))).toBe('open');
    expect(await view(master, await thing(author, { visibility: 'personal' }))).toBe('open');
    expect(await view(master, await thing(author, { visibility: 'hidden' }, true))).toBe('none');
    // Личное по происхождению не открывают и роль по категории, и «поделились»: только автор.
    const sales = await category('Продажи');
    await role(colleague, [sales]);
    const own = await thing(author, { visibility: 'public', categoryIds: [sales] }, true);
    expect(await view(colleague, own)).toBe('none');
    await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [own.id, colleague.id]);
    expect(await view(colleague, own)).toBe('none');
  });

  it('вещь без категории: автор, с кем поделились, Мастер; роль ничего не даёт', async () => {
    const sales = await category('Продажи');
    await role(colleague, [sales]);
    const t = await thing(author, { visibility: 'hidden' });
    expect(await view(colleague, t)).toBe('none');
    expect(await view(master, t)).toBe('open');
    await things.share(author, t.id, stranger.id);
    expect(await view(stranger, t)).toBe('open');
  });

  it('несуществующая и невидимая вещь неотличимы; кривой id — как несуществующая', async () => {
    const hidden = await thing(author, { visibility: 'hidden' });
    expect(await things.get(stranger, hidden.id)).toEqual({ ok: false, error: 'not-found' });
    expect(await things.get(stranger, MISSING)).toEqual({ ok: false, error: 'not-found' });
    expect(await things.get(stranger, 'not-a-uuid')).toEqual({ ok: false, error: 'not-found' });
    expect(await things.update(stranger, hidden.id, { title: 'x' })).toEqual({ ok: false, error: 'not-found' });
    expect(await things.update(stranger, MISSING, { title: 'x' })).toEqual({ ok: false, error: 'not-found' });
  });

  it('менять может автор и Мастер; открывающий по роли или «поделились» — отказ; видящий названием — отказ', async () => {
    const sales = await category('Продажи');
    const t = await thing(author, { visibility: 'public', categoryIds: [sales] });
    await role(colleague, [sales]);
    await things.share(author, t.id, stranger.id);
    const outsider = await person('outsider@example.com');
    for (const who of [colleague, stranger]) {
      expect(await things.update(who, t.id, { title: 'чужая правка' })).toEqual({ ok: false, error: 'forbidden' });
      expect(await things.share(who, t.id, outsider.id)).toEqual({ ok: false, error: 'forbidden' });
      expect(await things.unshare(who, t.id, stranger.id)).toEqual({ ok: false, error: 'forbidden' });
    }
    // Видит только названием (public без доступа).
    expect(await things.update(outsider, t.id, { title: 'чужая правка' })).toEqual({ ok: false, error: 'forbidden' });
    expect((await things.get(author, t.id)).ok && (await things.get(author, t.id))).toMatchObject({ value: { title: t.title } });
    expect(journal.records.filter((e) => e.action === 'thing.changed')).toHaveLength(0);

    const byAuthor = await things.update(author, t.id, { title: 'Новая', visibility: 'hidden', categoryIds: [] });
    expect(byAuthor).toMatchObject({ ok: true, value: { title: 'Новая', visibility: 'hidden', categoryIds: [] } });
    const byMaster = await things.update(master, t.id, { title: 'От Мастера' });
    expect(byMaster).toMatchObject({ ok: true, value: { title: 'От Мастера' } });
    // Личное по происхождению Мастер не видит — и не меняет (как несуществующую).
    const own = await thing(author, {}, true);
    expect(await things.update(master, own.id, { title: 'x' })).toEqual({ ok: false, error: 'not-found' });
  });

  it('журнал изменения: только то, что изменилось; доступ выдан и забран — по разу', async () => {
    const sales = await category('Продажи');
    const t = await thing(author, { visibility: 'hidden' });
    journal.records.length = 0;
    await things.update(author, t.id, { title: t.title, visibility: 'public', categoryIds: [sales] });
    expect(journal.records).toEqual([
      {
        action: 'thing.changed',
        person: { id: author.id, label: author.email },
        object: { type: 'thing', id: t.id },
        change: { visibility: { before: 'hidden', after: 'public' }, categories: { before: [], after: ['Продажи'] } },
      },
    ]);
    journal.records.length = 0;
    await things.update(author, t.id, { title: t.title });
    expect(journal.records).toHaveLength(0);
    await things.share(author, t.id, colleague.id);
    await things.share(author, t.id, colleague.id);
    await things.unshare(author, t.id, colleague.id);
    await things.unshare(author, t.id, colleague.id);
    expect(journal.records.map((e) => [e.action, e.change])).toEqual([
      ['thing.access-granted', { 'shared-with': { after: colleague.email } }],
      ['thing.access-revoked', { 'shared-with': { before: colleague.email } }],
    ]);
    expect(await things.share(author, t.id, MISSING)).toEqual({ ok: false, error: 'bad-person' });
  });

  it('журнал недоступен — вещь не создаётся и не меняется', async () => {
    const t = await thing(author, { visibility: 'hidden' });
    journal.down = true;
    await expect(things.create(author, { kind: 'record', title: 'не запишется' })).rejects.toThrow();
    await expect(things.update(author, t.id, { title: 'не запишется' })).rejects.toThrow();
    journal.down = false;
    expect((await admin.query('SELECT "title" FROM "thing"')).rows).toEqual([{ title: t.title }]);
  });

  it('поиск по названию: часть без учёта регистра; % и _ ищутся как знаки', async () => {
    await things.create(author, { kind: 'record', title: 'Отчёт за май' });
    await things.create(author, { kind: 'record', title: 'План 100%' });
    expect((await things.list(author, 'отчёт')).map((i) => i.title)).toEqual(['Отчёт за май']);
    expect((await things.list(author, '%')).map((i) => i.title)).toEqual(['План 100%']);
    expect(await things.list(author, '_')).toEqual([]);
    expect(await things.list(author)).toHaveLength(2);
  });

  it('категории: создаёт только Мастер; родитель должен существовать; журнал category.created', async () => {
    expect(await things.createCategory(author, { name: 'Продажи' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await things.createCategory(master, { name: '  ' })).toEqual({ ok: false, error: 'bad-name' });
    expect(await things.createCategory(master, { name: 'x', parentId: MISSING })).toEqual({ ok: false, error: 'bad-parent' });
    expect(await things.createCategory(master, { name: 'x', parentId: 'nope' })).toEqual({ ok: false, error: 'bad-parent' });
    const sales = await category('Продажи');
    const sub = await things.createCategory(master, { name: 'Договоры', parentId: sales });
    expect(sub).toMatchObject({ ok: true, value: { name: 'Договоры', parentId: sales } });
    expect(await things.listCategories(master)).toHaveLength(2);
    expect(journal.records.filter((e) => e.action === 'category.created').map((e) => e.change)).toEqual([
      { name: { after: 'Продажи' }, parent: { after: null } },
      { name: { after: 'Договоры' }, parent: { after: 'Продажи' } },
    ]);
  });
});
