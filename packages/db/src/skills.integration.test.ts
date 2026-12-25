// Скиллы (карточка 6.1; Т09.72, Т10.04, Т10.15, Т10.28, Т10.32, Т10.33, Т11.37, Т16.49, Т16.50, Т19.03; договор #292 7960010007) и их
// версии (карточка 6.3; Т10.19, Т10.20, Т10.31; договор #291 7960530275) на настоящем
// PostgreSQL: имя в месте хозяина, два запроса сразу, номер правки, сбой журнала откатывает всё, скиллы старых версий.
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, SKILL_LIMITS, type Chats, type Database, type Journal, type Notifications, type PersonSkills, type Roles, type Skill, type Skills, type SkillSign, type SkillTaker, type SkillUse, type SkillWay, type Things } from './index.js';
import { memoryJournal } from './memory-journal.test.js';
import { freeName, MAX_TITLE, nameKey } from './things.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const OWN_DB = 'system_skills_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const MISSING = '00000000-0000-4000-8000-000000000000';

interface Person {
  readonly id: string;
  readonly email: string;
}
type Fail = { readonly ok: false; readonly error: string };

describe('имя для сравнения и свободное имя (Т10.32, Т10.33)', () => {
  it('не различает регистр, пробелы по краям и запись одной буквы; пробелы внутри различает', () => {
    expect(nameKey('  ОТЧЁТ ')).toBe(nameKey('отчёт'));
    expect(nameKey('Отче\u0308т')).toBe(nameKey('Отчёт'));
    expect(nameKey('Отчёт  дня')).not.toBe(nameKey('Отчёт дня'));
  });

  it('добавляет первый свободный номер и не выходит за длину', () => {
    const taken = (...names: string[]) => new Set(names.map(nameKey));
    expect(freeName('Отчёт', taken('Отчёт'))).toBe('Отчёт 2');
    expect(freeName('Отчёт', taken('Отчёт', 'отчёт 2'))).toBe('Отчёт 3');
    expect(freeName('Отчёт 2', taken('Отчёт 2'))).toBe('Отчёт 3');
    const long = 'я'.repeat(MAX_TITLE);
    expect(freeName(long, taken(long))).toBe(`${'я'.repeat(MAX_TITLE - 2)} 2`);
  });
});

describe.skipIf(url === '')('скиллы на настоящем PostgreSQL', { timeout: 30_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let things: Things;
  let roles: Roles;
  let skills: Skills;
  let notes: Notifications;
  // Анна — роль с правом присваивать, открыты «Продажі»; Богдан — та же роль; Семен — без права, «Продажі» открыты; Єва — только «Кадри»; Кім — ничего.
  let master: Person;
  let ann: Person;
  let bob: Person;
  let sam: Person;
  let eve: Person;
  let kim: Person;
  let traders = '';
  let newcomers = '';
  let sales = '';
  let staff = '';
  let shown = '';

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
  const make = (who: Person, title: string, over: object = {}): Promise<Skill> =>
    good(skills.create(who, { title, text: 'Шаг первый', categoryIds: [sales], visibility: 'hidden', ...over }));
  const titles = async (who: Person, query: object = {}): Promise<string[]> => (await good(skills.list(who, query))).items.map((s) => s.title);
  /** Скилл, каким его оставляла версия до 6.1: вещь без строки с текстом. */
  async function old(who: Person, title: string): Promise<string> {
    const r = await admin.query<{ id: string }>(`INSERT INTO "thing" ("kind", "title", "authorId", "type") VALUES ('skill', $1, $2, 'skill') RETURNING "id"`, [title, who.id]);
    return r.rows[0]?.id ?? '';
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
    notes = db.openNotifications(journal);
    [master, ann, bob, sam, eve, kim] = [await person('master'), await person('ann'), await person('bob'), await person('sam'), await person('eve'), await person('kim')];
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const category = async (name: string, extra: object = {}): Promise<string> => (await good(things.createCategory(master, { name, ...extra }))).id;
    sales = await category('Продажі');
    staff = await category('Кадри');
    shown = await category('Відкрите', { visibility: 'public', parentId: sales });
    await role('керівник', [sales], true, ann, bob);
    traders = await role('продавець', [sales], false, sam);
    await role('кадровик', [staff], false, eve);
    newcomers = await role('новачок', [], false, kim);
  });
  afterAll(async () => {
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM "chat_message"');
    await admin.query('DELETE FROM "chat"');
    await admin.query('DELETE FROM "agent"');
    await admin.query('DELETE FROM "thing"');
    journal.records.length = 0;
  });

  it('Т10.15: создать, открыть, исправить; текст в журнал не попадает', async () => {
    const text = '  1. Возьми сделки.\n2. Посчитай.\n';
    const s = await make(ann, ' Отчёт ', { text });
    expect(s).toMatchObject({ kind: 'skill', type: 'skill', title: 'Отчёт', text, revision: 1, mine: true, canEdit: true, author: ann, visibility: 'hidden', categoryIds: [sales] });
    expect(await good(skills.get(ann, s.id))).toEqual(s);
    const next = await good(skills.update(ann, s.id, { revision: 1, title: 'Отчёт дня', text: 'тайный текст' }));
    expect(next).toMatchObject({ title: 'Отчёт дня', text: 'тайный текст', revision: 2 });
    expect(next.updatedAt.getTime()).toBeGreaterThanOrEqual(s.updatedAt.getTime());
    expect(journal.records.map((r) => [r.action, r.change])).toEqual([
      ['thing.created', { kind: { after: 'skill' }, title: { after: 'Отчёт' }, visibility: { after: 'hidden' }, categories: { after: ['Продажі'] }, text: { after: 'set' } }],
      ['thing.changed', { title: { before: 'Отчёт', after: 'Отчёт дня' }, text: { after: 'replaced' }, version: { after: 2 } }],
    ]);
    // Сохранили то же самое: ни новой правки, ни записи журнала.
    expect((await good(skills.update(ann, s.id, { revision: 2, title: 'Отчёт дня', text: 'тайный текст' }))).revision).toBe(2);
    expect(journal.records).toHaveLength(2);
  });

  it('пределы и пустые поля', async () => {
    const input = { title: 'x', text: 'y', categoryIds: [sales], visibility: 'hidden' };
    for (const text of ['', ' \n', 5, undefined, 'a\0b', 'я'.repeat(SKILL_LIMITS.text + 1)]) expect(await refused(skills.create(ann, { ...input, text }))).toBe('bad-text');
    for (const title of ['', '  ', null, 'a\0b', 'я'.repeat(MAX_TITLE + 1)]) expect(await refused(skills.create(ann, { ...input, title }))).toBe('bad-title');
    const s = await make(ann, 'Длинный', { text: 'я'.repeat(SKILL_LIMITS.text) });
    expect(s.text).toHaveLength(SKILL_LIMITS.text);
    expect(await refused(skills.update(ann, s.id, { revision: 1, text: ' ' }))).toBe('bad-text');
  });

  it('Т10.47: «когда применять» — необязательно, до 200 знаков; правка и удаление растят номер, лишнее не трогают', async () => {
    const plain = await make(ann, 'Без поля');
    expect(plain.whenToUse).toBeNull();
    for (const whenToUse of [5, 'a\0b', 'я'.repeat(SKILL_LIMITS.whenToUse + 1)]) {
      expect(await refused(skills.create(ann, { title: 'x', text: 'y', categoryIds: [sales], visibility: 'hidden', whenToUse }))).toBe('bad-when-to-use');
      expect(await refused(skills.update(ann, plain.id, { revision: 1, whenToUse }))).toBe('bad-when-to-use');
    }
    const s = await make(ann, 'С полем', { whenToUse: '  Просят отчёт  ' });
    expect(s).toMatchObject({ whenToUse: 'Просят отчёт', revision: 1 });
    expect((await good(skills.list(ann))).items.map((x) => [x.title, x.whenToUse])).toEqual([['С полем', 'Просят отчёт'], ['Без поля', null]]);
    journal.records.length = 0;
    // Правка текста поле не трогает, правка поля — текст; то же самое ещё раз — не правка.
    expect(await good(skills.update(ann, s.id, { revision: 1, text: 'новый' }))).toMatchObject({ whenToUse: 'Просят отчёт', text: 'новый', revision: 2 });
    expect(await good(skills.update(ann, s.id, { revision: 2, title: 'Имя', whenToUse: 'Просят сводку' }))).toMatchObject({ title: 'Имя', whenToUse: 'Просят сводку', text: 'новый', revision: 3 });
    expect((await good(skills.update(ann, s.id, { revision: 3, whenToUse: 'Просят сводку ' }))).revision).toBe(3);
    expect(await good(skills.update(ann, s.id, { revision: 3, whenToUse: '' }))).toMatchObject({ whenToUse: null, text: 'новый', revision: 4 });
    // Слова поля в журнал не попадают.
    expect(journal.records.map((r) => r.change?.['when-to-use'])).toEqual([undefined, { after: 'replaced' }, { after: 'none' }]);
    expect(JSON.stringify(journal.records)).not.toContain('Просят');
  });

  it('Т19.03: без категории и без видимости не создаётся; видимость даёт категория', async () => {
    const input = { title: 'x', text: 'y' };
    for (const categoryIds of [undefined, [], 'x', [MISSING], [staff]]) expect(await refused(skills.create(ann, { ...input, categoryIds, visibility: 'hidden' }))).toBe('bad-category');
    expect(await refused(skills.create(ann, { ...input, categoryIds: [sales] }))).toBe('bad-visibility');
    expect(await refused(skills.create(ann, { ...input, categoryIds: [sales], visibility: 'x' }))).toBe('bad-visibility');
    expect((await admin.query('SELECT 1 FROM "thing"')).rowCount).toBe(0);
    expect(journal.records).toHaveLength(0);
    expect((await good(skills.create(ann, { ...input, categoryIds: [shown] }))).visibility).toBe('public');
    // Прежним адресом вещи скилл в обход этого не создать; последнюю категорию с готового снять можно.
    expect(await refused(things.create(ann, { kind: 'skill', title: 'пустой' }))).toBe('bad-kind');
    const s = await make(ann, 'Готовый');
    expect((await good(things.update(ann, s.id, { categoryIds: [] }))).categoryIds).toEqual([]);
  });

  it('Т16.49: категорию своему скиллу ставит и меняет автор без права присваивать, только из доступных роли; чужому — нет', async () => {
    const s = await make(sam, 'Свой');
    expect((await good(things.update(sam, s.id, { categoryIds: [shown] }))).categoryIds).toEqual([shown]);
    expect(await refused(things.update(sam, s.id, { categoryIds: [staff] }))).toBe('bad-category');
    expect(await refused(skills.create(sam, { title: 'x', text: 'y', categoryIds: [staff], visibility: 'hidden' }))).toBe('bad-category');
    // Список категорий подсказывает то же самое.
    expect((await things.listCategories(sam)).map((c) => [c.name, c.canAssign, c.canAssignOwn])).toEqual([['Відкрите', false, true], ['Продажі', false, true]]);

    const other = await make(ann, 'Чужой');
    expect(await refused(things.update(sam, other.id, { categoryIds: [sales, shown] }))).toBe('forbidden');
    // Процесс и артефакт — так же; у остальных видов правило прежнее.
    for (const kind of ['process', 'artifact']) await good(things.create(sam, { kind, title: 'x', categoryIds: [sales] }));
    expect(await refused(things.create(sam, { kind: 'project', title: 'x', categoryIds: [sales] }))).toBe('forbidden');
  });

  it('Т16.49: категория, которую видно только по праву «задавать доступ», роли не доступна', async () => {
    await good(roles.changeRole(master, traders, { rights: { grantAccess: true } }));
    try {
      expect((await things.listCategories(sam)).find((c) => c.id === staff)).toMatchObject({ canAssign: false, canAssignOwn: false });
      expect(await refused(skills.create(sam, { title: 'x', text: 'y', categoryIds: [staff], visibility: 'hidden' }))).toBe('forbidden');
    } finally {
      await good(roles.changeRole(master, traders, { rights: { grantAccess: false } }));
    }
  });

  it('Т16.50: доступных категорий нет — создаётся без категории, видимость обязательна; появилась хоть одна — без неё нельзя', async () => {
    const input = { title: 'Первый', text: 'y', categoryIds: [] };
    expect(await refused(skills.create(kim, input))).toBe('bad-visibility');
    const s = await good(skills.create(kim, { ...input, visibility: 'hidden' }));
    expect(s.categoryIds).toEqual([]);
    expect(await refused(skills.get(ann, s.id))).toBe('not-found');
    await good(roles.setRoleAccess(master, newcomers, { categoryIds: [staff] }));
    try {
      expect(await refused(skills.create(kim, { ...input, title: 'Второй', visibility: 'hidden' }))).toBe('bad-category');
      expect((await good(things.update(kim, s.id, { categoryIds: [staff] }))).categoryIds).toEqual([staff]);
    } finally {
      await good(roles.setRoleAccess(master, newcomers, { categoryIds: [] }));
    }
  });

  it('в индекс памяти и в get_record скилл не попадает: текста там нет, а прочие вещи попадают (решение 7986387712)', async () => {
    const memory = db.openMemory(journal);
    const s = await make(ann, 'Отчёт по сделкам');
    const project = await good(things.create(ann, { kind: 'project', title: 'Отчёт по складу' }));
    expect((await memory.indexCandidates(ann)).map((c) => c.ref)).toEqual([`thing:${project.id}`]);
    const reader = { actor: ann, agentId: MISSING };
    expect(await memory.readRecord(reader, `thing:${project.id}`)).toMatchObject({ title: 'Отчёт по складу' });
    expect(await memory.readRecord(reader, `thing:${s.id}`)).toBeNull();
    expect(journal.records.at(-1)).toMatchObject({ action: 'memory.read', change: { result: { after: 'denied' } } });
  });

  it('Т11.37: право создавать включено у новой роли; без него новых скиллов и артефактов нет, прежние правятся', async () => {
    const s = await make(sam, 'Прежний');
    expect((await roles.rightsOf(sam.id)).createSkills).toBe(true);
    await good(roles.changeRole(master, traders, { rights: { createSkills: false } }));
    try {
      expect(journal.records.at(-1)?.change).toEqual({ role: { after: 'продавець' }, 'create-skills': { before: 'on', after: 'off' } });
      expect(await refused(skills.create(sam, { title: 'Новый', text: 'y', categoryIds: [sales], visibility: 'hidden' }))).toBe('forbidden');
      expect(await refused(things.create(sam, { kind: 'artifact', title: 'Новый' }))).toBe('forbidden');
      await good(things.create(sam, { kind: 'process', title: 'Новый' }));
      expect(await good(skills.update(sam, s.id, { revision: 1, text: 'правлю' }))).toMatchObject({ canEdit: true, revision: 2 });
      expect((await roles.rightsOf(sam.id)).createSkills).toBe(false);
    } finally {
      await good(roles.changeRole(master, traders, { rights: { createSkills: true } }));
    }
  });

  it('Т10.04: в списке только открытые человеку; правят автор и Мастер', async () => {
    const mine = await make(ann, 'Свой', { visibility: 'personal' });
    const byRole = await make(ann, 'Для продаж', { visibility: 'public' });
    await make(master, 'Кадровый', { categoryIds: [staff], visibility: 'public' });
    const chat = await good(things.create(ann, { kind: 'artifact', title: 'Не скилл' }));
    expect(await titles(ann)).toEqual(['Для продаж', 'Свой']);
    expect(await titles(bob)).toEqual(['Для продаж']);
    expect(await titles(eve)).toEqual(['Кадровый']);
    expect(await titles(master)).toEqual(['Кадровый', 'Для продаж']);
    expect(await titles(master, { mine: true })).toEqual(['Кадровый']);
    expect(await titles(master, { query: 'для' })).toEqual(['Для продаж']);
    await good(things.share(ann, mine.id, bob.id));
    const seen = (await good(skills.list(bob))).items.find((s) => s.id === mine.id);
    expect(seen).toMatchObject({ author: ann, mine: false, canEdit: false });
    expect(seen).not.toHaveProperty('text');

    expect(await refused(skills.get(eve, mine.id))).toBe('not-found');
    expect(await refused(skills.get(eve, byRole.id))).toBe('forbidden');
    for (const id of [MISSING, 'abc', chat.id]) {
      expect(await refused(skills.get(ann, id))).toBe('not-found');
      expect(await refused(skills.update(ann, id, { revision: 0, text: 'x' }))).toBe('not-found');
    }
    expect(await refused(skills.update(bob, byRole.id, { revision: 1, text: 'чужое' }))).toBe('forbidden');
    expect(await refused(skills.update(eve, mine.id, { revision: 1, text: 'чужое' }))).toBe('not-found');
    expect((await good(skills.get(ann, byRole.id))).text).toBe('Шаг первый');
    expect(await good(skills.update(master, byRole.id, { revision: 1, text: 'Мастер поправил' }))).toMatchObject({ mine: false, canEdit: true, revision: 2 });
  });

  it('список страницами: всё по разу, новые первыми, в том числе созданные в один миг', async () => {
    for (let i = 0; i < 5; i += 1) await make(ann, `Скилл ${i + 1}`);
    await admin.query(`UPDATE "thing" SET "createdAt" = '2026-12-22T10:00:00.123456Z' WHERE "title" <> 'Скилл 5'`);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: readonly { title: string }[]; next: string | null } = await good(skills.list(ann, { limit: 2, ...(cursor === null ? {} : { cursor }) }));
      seen.push(...page.items.map((s) => s.title));
      cursor = page.next;
    } while (cursor !== null);
    expect(seen[0]).toBe('Скилл 5');
    expect([...seen].sort()).toEqual(['Скилл 1', 'Скилл 2', 'Скилл 3', 'Скилл 4', 'Скилл 5']);
    expect(await refused(skills.list(ann, { cursor: 'xx' }))).toBe('bad-cursor');
  });

  it('Т10.28, Т10.32: имя занято у того же хозяина в любой категории; у другого человека — нет', async () => {
    await make(ann, 'Отчёт');
    const taken = { ok: false, error: 'name-taken', suggestion: 'отчёт 2' };
    expect(await skills.create(ann, { title: ' отчёт ', text: 'x', categoryIds: [shown] })).toEqual(taken);
    await make(ann, 'отчёт 2');
    expect(await skills.create(ann, { title: 'Отчёт', text: 'x', categoryIds: [sales], visibility: 'hidden' })).toMatchObject({ suggestion: 'Отчёт 3' });
    await make(bob, 'Отчёт');
    // Вещь другого вида имени не занимает, удалённый скилл — тоже.
    await good(things.create(ann, { kind: 'artifact', title: 'Прайс' }));
    const gone = await make(ann, 'Прайс');
    await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [gone.id]);
    await make(ann, 'Прайс');
  });

  it('Т10.33: переименование в занятое имя — отказ всеми адресами, место — у хозяина; прежнее цело', async () => {
    await make(ann, 'Отчёт');
    const s = await make(ann, 'Сводка');
    await make(master, 'Общий');
    const taken = { ok: false, error: 'name-taken', suggestion: 'ОТЧЁТ 2' };
    expect(await skills.update(ann, s.id, { revision: 1, title: 'ОТЧЁТ', text: 'новый' })).toEqual(taken);
    expect(await things.update(ann, s.id, { title: 'ОТЧЁТ' })).toEqual(taken);
    expect(await things.update(master, s.id, { title: 'ОТЧЁТ' })).toEqual(taken);
    expect(await good(skills.get(ann, s.id))).toMatchObject({ title: 'Сводка', text: 'Шаг первый', revision: 1 });
    // Свой «Общий» у Мастера переименованию чужого скилла не мешает; сменить регистр своего имени можно.
    expect((await good(things.update(master, s.id, { title: 'Общий' }))).title).toBe('Общий');
    expect((await good(skills.update(ann, s.id, { revision: 2, title: 'ОБЩИЙ' }))).revision).toBe(3);
  });

  it('два создания и два переименования сразу: имя достаётся одному', async () => {
    const both = await Promise.all([1, 2, 3, 4].map(() => skills.create(ann, { title: 'Гонка', text: 'x', categoryIds: [sales], visibility: 'hidden' })));
    expect(both.map((r) => (r.ok ? 'ok' : r.error)).sort()).toEqual(['name-taken', 'name-taken', 'name-taken', 'ok']);
    const [a, b] = [await make(ann, 'Первый'), await make(ann, 'Второй')];
    const renamed = await Promise.all([a, b].map((s) => skills.update(ann, s.id, { revision: 1, title: 'Одно' })));
    expect(renamed.map((r) => (r.ok ? 'ok' : r.error)).sort()).toEqual(['name-taken', 'ok']);
  });

  it('Т09.72: вторая правка от той же версии не проходит, в ответе — нынешний скилл; переименование вещи тоже правка', async () => {
    const s = await make(ann, 'Отчёт');
    const r = await Promise.all(['один', 'два'].map((text) => skills.update(ann, s.id, { revision: 1, text })));
    const won = r.find((x) => x.ok);
    const lost = r.find((x) => !x.ok);
    if (!won?.ok || lost === undefined) throw new Error('прошли обе правки или ни одной');
    expect(lost).toEqual({ ok: false, error: 'changed', skill: won.value });
    await good(things.update(ann, s.id, { title: 'Отчёт недели' }));
    expect(await skills.update(ann, s.id, { revision: 2, text: 'три' })).toMatchObject({ error: 'changed', skill: { title: 'Отчёт недели', revision: 3 } });
    // Категория и видимость — не правка скилла.
    await good(things.update(ann, s.id, { visibility: 'public' }));
    expect((await good(skills.get(ann, s.id))).revision).toBe(3);
  });

  it('сбой журнала откатывает и создание, и правку', async () => {
    const s = await make(ann, 'Отчёт');
    const broken: Journal = { ...journal, record: () => Promise.reject(new Error('журнал недоступен')) };
    const failing = db.openSkills(broken);
    await expect(failing.create(ann, { title: 'Новый', text: 'x', categoryIds: [sales], visibility: 'hidden' })).rejects.toThrow('журнал недоступен');
    await expect(failing.update(ann, s.id, { revision: 1, title: 'Иначе', text: 'иначе' })).rejects.toThrow('журнал недоступен');
    expect(await titles(ann)).toEqual(['Отчёт']);
    expect(await good(skills.get(ann, s.id))).toEqual(s);
  });

  it('скиллы прежних версий: без текста открываются, одноимённые остаются и правятся, правило срабатывает при переименовании', async () => {
    const [a, b] = [await old(ann, 'Старый'), await old(ann, 'Старый')];
    expect(await titles(ann)).toEqual(['Старый', 'Старый']);
    expect(await good(skills.get(ann, a))).toMatchObject({ text: '', revision: 0, categoryIds: [] });
    expect(await good(skills.update(ann, a, { revision: 0, title: 'Старый', text: 'теперь с текстом' }))).toMatchObject({ title: 'Старый', text: 'теперь с текстом', revision: 1 });
    expect(await refused(skills.update(ann, b, { revision: 0, title: 'старый' }))).toBe('name-taken');
    expect(await good(skills.update(ann, b, { revision: 0, title: 'Новый' }))).toMatchObject({ text: '', revision: 1 });
    expect(journal.records.map((r) => r.change)).toEqual([{ text: { after: 'set' }, version: { after: 1 } }, { title: { before: 'Старый', after: 'Новый' }, version: { after: 1 } }]);
  });

  /** Уведомления об этом скилле: номер правки и кто правил. */
  const told = async (who: Person, id: string): Promise<unknown[]> =>
    (await good(notes.list(who, { kind: 'system' }))).notifications
      .filter((n) => n.code === 'skill.updated' && (n.params['thing'] as { id: string }).id === id)
      .map((n) => [n.params['revision'], (n.params['by'] as { email: string }).email]);
  const flag = async (who: Person, id: string): Promise<[boolean, number | null]> => {
    const s = await good(skills.get(who, id));
    // В списке — то же, что у самого скилла.
    expect((await good(skills.list(who))).items.find((x) => x.id === id)).toMatchObject({ updated: s.updated, seenRevision: s.seenRevision });
    return [s.updated, s.seenRevision];
  };

  it('Т10.20: правки остаются в истории, откат возвращает текст новой версией, имя — нынешнее', async () => {
    const s = await make(ann, 'Отчёт', { text: 'раз\nдва\nтри' });
    await good(skills.update(ann, s.id, { revision: 1, text: 'раз\n2\nтри' }));
    await good(things.update(master, s.id, { title: 'Отчёт дня' }));
    await good(things.update(ann, s.id, { visibility: 'public' }));
    journal.records.length = 0;
    expect(await good(skills.restore(ann, s.id, 1, 3))).toMatchObject({ title: 'Отчёт дня', text: 'раз\nдва\nтри', revision: 4 });
    expect(journal.records.filter((r) => r.object?.id === s.id).map((r) => [r.action, r.change])).toEqual([['thing.changed', { text: { after: 'replaced' }, version: { after: 4 }, 'restored-from': { after: 1 } }]]);

    const all = await good(skills.versions(bob, s.id));
    expect(all.next).toBeNull();
    expect(all.items).toMatchObject([
      { number: 4, title: 'Отчёт дня', author: ann, changed: ['text'], restoredFrom: 1 },
      { number: 3, title: 'Отчёт дня', author: master, changed: ['title'], restoredFrom: null },
      { number: 2, title: 'Отчёт', author: ann, changed: ['text'], restoredFrom: null },
      { number: 1, title: 'Отчёт', author: ann, changed: ['title', 'text'], restoredFrom: null },
    ]);
    expect(await good(skills.version(bob, s.id, 2))).toMatchObject({ number: 2, text: 'раз\n2\nтри', diff: [{ line: 2, removed: ['два'], added: ['2'] }] });
    expect(await good(skills.version(bob, s.id, 3))).toMatchObject({ diff: [] });
    expect(await good(skills.version(bob, s.id, 1))).toMatchObject({ text: 'раз\nдва\nтри', diff: null });
    const page = await good(skills.versions(bob, s.id, { limit: 3 }));
    expect([page.items.map((v) => v.number), page.next]).toEqual([[4, 3, 2], 2]);
    const rest = await good(skills.versions(bob, s.id, { limit: 3, before: 2 }));
    expect([rest.items.map((v) => v.number), rest.next]).toEqual([[1], null]);
  });

  it('Т10.47: «когда применять» — часть версии; откат возвращает текст, а это поле и имя не трогает', async () => {
    const s = await make(ann, 'Отчёт', { text: 'раз', whenToUse: 'Просят отчёт' });
    await good(skills.update(ann, s.id, { revision: 1, whenToUse: 'Просят сводку' }));
    await good(skills.update(ann, s.id, { revision: 2, text: 'два' }));
    await good(skills.update(ann, s.id, { revision: 3, whenToUse: null }));
    expect(await good(skills.restore(ann, s.id, 1, 4))).toMatchObject({ text: 'раз', whenToUse: null, revision: 5 });
    expect((await good(skills.versions(ann, s.id))).items.map((v) => [v.number, v.whenToUse, v.changed])).toEqual([
      [5, null, ['text']],
      [4, null, ['whenToUse']],
      [3, 'Просят сводку', ['text']],
      [2, 'Просят сводку', ['whenToUse']],
      [1, 'Просят отчёт', ['title', 'text', 'whenToUse']],
    ]);
    // Сменилось только это поле: текст тот же, сравнивать нечего.
    expect(await good(skills.version(ann, s.id, 2))).toMatchObject({ text: 'раз', whenToUse: 'Просят сводку', diff: [] });
  });

  it('Т10.39, Т10.41: автор и Мастер видят все, остальные — правки с тех пор, как им открыли, и текст, который застали', async () => {
    const s = await make(ann, 'Отчёт', { text: 'тайна', visibility: 'personal' });
    await good(skills.update(ann, s.id, { revision: 1, text: 'застал' }));
    await good(things.share(ann, s.id, bob.id));
    const sees = async (who: Person) => (await good(skills.versions(who, s.id))).items.map((v) => [v.number, v.changed]);
    const all = [[2, ['text']], [1, ['title', 'text']]];
    expect(await sees(ann)).toEqual(all);
    // Правок ещё не было: только нынешний текст, без сравнения с прошлым.
    expect(await sees(bob)).toEqual([[2, null]]);
    expect(await good(skills.version(bob, s.id, 2))).toMatchObject({ text: 'застал', diff: null });
    expect(await refused(skills.version(bob, s.id, 1))).toBe('not-found');

    await good(skills.update(ann, s.id, { revision: 2, text: 'третий' }));
    await good(things.share(ann, s.id, sam.id));
    await good(skills.update(ann, s.id, { revision: 3, text: 'четвёртый' }));
    expect(await sees(bob)).toEqual([[4, ['text']], [3, ['text']], [2, null]]);
    expect(await good(skills.version(bob, s.id, 3))).toMatchObject({ diff: [{ line: 1, removed: ['застал'], added: ['третий'] }] });
    expect(await sees(sam)).toEqual([[4, ['text']], [3, null]]);
    expect(await good(skills.version(sam, s.id, 3))).toMatchObject({ text: 'третий', diff: null });

    // Закрыли, поправили, открыли снова: написанного без него человек не видит, и прежняя история не возвращается.
    await good(things.unshare(ann, s.id, bob.id));
    await good(skills.update(ann, s.id, { revision: 4, text: 'без Богдана' }));
    await good(skills.update(ann, s.id, { revision: 5, text: 'шестой' }));
    await good(things.share(ann, s.id, bob.id));
    expect(await sees(bob)).toEqual([[6, null]]);
    await good(skills.restore(ann, s.id, 1, 6));
    expect(await sees(bob)).toEqual([[7, ['text']], [6, null]]);
    expect((await good(skills.versions(bob, s.id))).items[0]).toMatchObject({ restoredFrom: null });
    // Забрали и вернули, правок между этим не было: отсчёт всё равно новый.
    await good(things.unshare(ann, s.id, bob.id));
    await good(things.share(ann, s.id, bob.id));
    expect(await sees(bob)).toEqual([[7, null]]);
    // Открыла роль, а не человек: так же, с этого дня.
    await good(things.update(ann, s.id, { visibility: 'public' }));
    await good(things.update(ann, s.id, { categoryIds: [sales, shown] }));
    await good(roles.assignRole(master, kim.id, traders));
    try {
      expect(await sees(kim)).toEqual([[7, null]]);
      await good(skills.update(ann, s.id, { revision: 7, title: 'Другое имя' }));
      expect(await sees(kim)).toEqual([[8, ['title']], [7, null]]);
      // Роль сменили и вернули — доступ прерывался.
      await good(roles.assignRole(master, kim.id, newcomers));
      await good(roles.assignRole(master, kim.id, traders));
      expect(await sees(kim)).toEqual([[8, null]]);
      // Одна правка и открывает, и переименовывает: прежнего имени новый читатель не видит.
      const shut = await make(ann, 'Тайное имя', { visibility: 'personal' });
      await good(things.update(ann, shut.id, { title: 'Открытое имя', visibility: 'hidden' }));
      expect((await good(skills.versions(kim, shut.id))).items).toMatchObject([{ number: 2, title: 'Открытое имя', changed: null }]);
      // Видимость закрыла скилл от роли — тоже перерыв.
      await good(skills.update(ann, shut.id, { revision: 2, text: 'третий' }));
      expect((await good(skills.versions(kim, shut.id))).items).toHaveLength(2);
      await good(things.update(ann, shut.id, { categoryIds: [sales], visibility: 'personal' }));
      await good(things.update(ann, shut.id, { visibility: 'hidden' }));
      expect((await good(skills.versions(kim, shut.id))).items).toMatchObject([{ number: 3, changed: null }]);
    } finally {
      await good(roles.assignRole(master, kim.id, newcomers));
    }
  });

  it('Т10.41: принятая от Системы личная категория закрыла скилл от роли — снова открытая история начинается заново', async () => {
    const s = await make(sam, 'Отчёт');
    await good(skills.update(sam, s.id, { revision: 1, text: 'второй' }));
    const sees = async () => (await good(skills.versions(bob, s.id))).items.map((v) => v.number);
    expect(await sees()).toEqual([2, 1]);
    await good(roles.changeRole(master, traders, { rights: { createCategories: true } }));
    const own = await good(things.createCategory(sam, { name: 'Семенова', visibility: 'personal' }));
    const props = db.openThingProperties(journal);
    expect(await props.assignBySystem('system', s.id, [own.id])).toBe('proposed');
    const proposal = (await good(props.get(sam, s.id))).proposals[0];
    await good(props.answer(sam, s.id, proposal?.id ?? '', 'yes'));
    expect(await refused(skills.versions(bob, s.id))).not.toBe('ok');
    await good(things.update(sam, s.id, { visibility: 'hidden' }));
    expect(await sees()).toEqual([2]);
    await good(roles.changeRole(master, traders, { rights: { createCategories: false } }));
  });

  it('откат: кто не правит — отказ, закрытый скилл — как всегда, устаревший номер, тот же текст, нет такой версии', async () => {
    const s = await make(ann, 'Отчёт');
    await good(skills.update(ann, s.id, { revision: 1, text: 'второй' }));
    expect(await refused(skills.restore(bob, s.id, 1, 2))).toBe('forbidden');
    for (const p of [skills.restore(eve, s.id, 1, 2), skills.versions(eve, s.id), skills.version(eve, s.id, 1), skills.seen(eve, s.id, 1)]) expect(await refused(p)).toBe('not-found');
    await good(things.update(ann, s.id, { visibility: 'public' }));
    for (const p of [skills.restore(eve, s.id, 1, 2), skills.versions(eve, s.id), skills.version(eve, s.id, 1), skills.seen(eve, s.id, 1)]) expect(await refused(p)).toBe('forbidden');
    expect(await skills.restore(ann, s.id, 1, 1)).toMatchObject({ ok: false, error: 'changed', skill: { text: 'второй', revision: 2 } });
    expect(await refused(skills.restore(ann, s.id, 2, 2))).toBe('same');
    for (const n of [3, 0]) expect(await refused(skills.restore(ann, s.id, n, 2))).toBe('not-found');
    expect(await refused(skills.version(ann, s.id, 3))).toBe('not-found');
    expect(await refused(skills.restore(ann, MISSING, 1, 1))).toBe('not-found');
    expect(await good(skills.get(ann, s.id))).toMatchObject({ text: 'второй', revision: 2 });
  });

  it('откат и правка сразу: проходит одно, номера в истории идут подряд', async () => {
    const s = await make(ann, 'Отчёт');
    await good(skills.update(ann, s.id, { revision: 1, text: 'второй' }));
    const r = await Promise.all([skills.restore(ann, s.id, 1, 2), skills.update(master, s.id, { revision: 2, text: 'третий' }), skills.restore(master, s.id, 1, 2)]);
    expect(r.map((x) => (x.ok ? 'ok' : x.error)).sort()).toEqual(['changed', 'changed', 'ok']);
    expect((await good(skills.versions(ann, s.id))).items.map((v) => v.number)).toEqual([3, 2, 1]);
  });

  it('Т10.19, Т10.43: пометка — у всех, кому скилл открыт, и у не открывавших, после чужой правки; «видел» её снимает, назад не идёт', async () => {
    const s = await make(ann, 'Отчёт');
    expect([await flag(ann, s.id), await flag(bob, s.id)]).toEqual([[false, 1], [false, null]]);
    await good(skills.seen(bob, s.id, 1));
    await good(skills.update(ann, s.id, { revision: 1, text: 'второй' }));
    expect([await flag(ann, s.id), await flag(bob, s.id), await flag(sam, s.id)]).toEqual([[false, 2], [true, 1], [true, 1]]);
    await good(skills.seen(bob, s.id, 99));
    await good(skills.seen(bob, s.id, 1));
    expect(await flag(bob, s.id)).toEqual([false, 2]);
    // Своя правка видна, пока видел всё до неё; чужую, которую не видел, она не скрывает.
    await good(things.update(master, s.id, { title: 'Отчёт дня' }));
    expect(await flag(ann, s.id)).toEqual([true, 2]);
    await good(things.update(ann, s.id, { title: 'Отчёт недели' }));
    expect(await flag(ann, s.id)).toEqual([true, 2]);
    // Категория и видимость — не обновление скилла.
    await good(skills.seen(ann, s.id, 4));
    await good(things.update(master, s.id, { categoryIds: [shown] }));
    expect(await flag(ann, s.id)).toEqual([false, 4]);
  });

  it('Т07.18, Т10.19: признаки — часть скилла и версии; правка одних признаков — новая версия, пометка и весть; те же — не правка', async () => {
    const [words, long]: [SkillSign, SkillSign] = [{ kind: 'words', value: ['акт', 'договор'], everyAnswer: true }, { kind: 'max-words', value: 100, everyAnswer: false }];
    const plain = await make(ann, 'Без признаков');
    expect(plain.signs).toEqual([]);
    const s = await make(ann, 'Отчёт', { signs: [words] });
    expect(s).toMatchObject({ signs: [words], revision: 1 });
    await good(things.update(ann, s.id, { visibility: 'public' }));
    await good(skills.seen(bob, s.id, 1));
    // Весть — тому, кто скиллом пользуется (6.71).
    expect(await db.openPersonSkills(journal).mark(bob, s.id)).toMatchObject({ ok: true });
    // Нет поля — признаки прежние; те же признаки — не правка.
    expect(await good(skills.update(ann, s.id, { revision: 1, text: 'второй' }))).toMatchObject({ signs: [words], revision: 2 });
    expect(await good(skills.update(ann, s.id, { revision: 2, signs: [words] }))).toMatchObject({ revision: 2 });
    await good(skills.seen(bob, s.id, 2));
    await admin.query('DELETE FROM "notification"');
    expect(await good(skills.update(ann, s.id, { revision: 2, signs: [long, words] }))).toMatchObject({ text: 'второй', signs: [long, words], revision: 3 });
    expect([await flag(bob, s.id), await told(bob, s.id)]).toEqual([[true, 2], [[3, ann.email]]]);
    // Переставить — тоже правка: место признака в списке — его имя.
    expect(await good(skills.update(ann, s.id, { revision: 3, signs: [words, long] }))).toMatchObject({ signs: [words, long], revision: 4 });
    expect(await good(skills.update(ann, s.id, { revision: 4, title: 'Отчёт дня', signs: [] }))).toMatchObject({ signs: [], revision: 5 });
    expect((await good(skills.versions(bob, s.id))).items.map((v) => [v.number, v.changed])).toEqual([
      [5, ['title', 'signs']],
      [4, ['signs']],
      [3, ['signs']],
      [2, ['text']],
      [1, ['title', 'text', 'signs']],
    ]);
    expect(await good(skills.version(bob, s.id, 3))).toMatchObject({ signs: [long, words], diff: [] });
    expect((await good(skills.versions(ann, plain.id))).items[0]?.changed).toEqual(['title', 'text']);
    // Кто правит скилл, тот и признаки; остальные их только видят.
    expect(await refused(skills.update(bob, s.id, { revision: 5, signs: [words] }))).toBe('forbidden');
    expect(await refused(skills.update(ann, s.id, { revision: 4, signs: [words] }))).toBe('changed');
    // В журнале — что меняли, без слов признака.
    const change = journal.records.filter((r) => r.object?.id === s.id).map((r) => r.change?.['signs']);
    expect(change).toEqual([{ after: 'set' }, undefined, undefined, undefined, { after: 'replaced' }, { after: 'replaced' }, { after: 'none' }]);
    expect(JSON.stringify(journal.records)).not.toContain('договор');
  });

  it('Т10.42: откат возвращает текст и признаки, имя — нынешнее; совпало и то и другое — отказ', async () => {
    const table: SkillSign = { kind: 'table', everyAnswer: false };
    const s = await make(ann, 'Отчёт', { text: 'раз', signs: [table] });
    await good(skills.update(ann, s.id, { revision: 1, title: 'Сводка', signs: [] }));
    journal.records.length = 0;
    // Текст тот же, признаки другие.
    expect(await good(skills.restore(ann, s.id, 1, 2))).toMatchObject({ title: 'Сводка', text: 'раз', signs: [table], revision: 3 });
    expect(journal.records.map((r) => r.change)).toEqual([{ signs: { after: 'set' }, version: { after: 3 }, 'restored-from': { after: 1 } }]);
    expect(await refused(skills.restore(ann, s.id, 1, 3))).toBe('same');
    await good(skills.update(ann, s.id, { revision: 3, text: 'два' }));
    expect(await good(skills.restore(ann, s.id, 2, 4))).toMatchObject({ text: 'раз', signs: [], revision: 5 });
    expect(journal.records.at(-1)?.change).toEqual({ text: { after: 'replaced' }, signs: { after: 'none' }, version: { after: 5 }, 'restored-from': { after: 2 } });
    expect((await good(skills.versions(ann, s.id))).items.slice(0, 1)).toMatchObject([{ number: 5, changed: ['text', 'signs'], restoredFrom: 2 }]);
  });

  describe('кому пометка и уведомление «скилл обновлён» (6.71; Т10.41, Т10.43, Т14.06)', () => {
    let chats: Chats;
    let own: PersonSkills;
    let use: SkillUse;
    beforeAll(() => {
      chats = db.openChats(journal);
      own = db.openPersonSkills(journal);
      use = db.openSkillUse(journal);
    });
    beforeEach(async () => {
      await admin.query('DELETE FROM "person_skill"');
    });
    const chat = async (who: Person, ...readers: Person[]): Promise<string> => {
      // Переписка личного закрыта ключом, а он здесь ни при чём.
      const id = (await good(chats.createChat(who, { title: 'Рабочий', personal: false }))).id;
      for (const p of readers) await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, p.id]);
      return id;
    };
    /** Вопрос человека и ответ агента в чате owner. */
    const answer = async (owner: Person, chatId: string): Promise<SkillTaker> => {
      await good(chats.appendMessage(owner, chatId, { role: 'person', parts: [{ type: 'text', text: 'вопрос' }] }));
      const m = await good(chats.appendMessage(owner, chatId, { role: 'agent', status: 'streaming', parts: [] }));
      return { actor: owner, agentId: 'agent-1', chatId, messageId: m.id };
    };
    const take = async (who: Person, skillId: string, how: SkillWay = 'chosen', chatId?: string): Promise<string> => {
      const at = await answer(who, chatId ?? (await chat(who)));
      if (how === 'named') expect((await use.place(at, [], [skillId])).named).toHaveLength(1);
      else expect(await use.take(at, { id: skillId, how, maxChars: 1000 })).toMatchObject({ ok: true });
      return at.chatId;
    };
    let turn = 0;
    /** Правка скилла: кому пришла весть о ней. */
    const toldAfter = async (id: string, who: Person = ann): Promise<string[]> => {
      await admin.query('DELETE FROM "notification"');
      const { rows } = await admin.query<{ revision: number }>('SELECT "revision" FROM "skill" WHERE "id" = $1', [id]);
      await good(skills.update(who, id, { revision: rows[0]?.revision ?? 0, text: `правка ${(turn += 1)}` }));
      const { rows: sent } = await admin.query<{ email: string }>(`SELECT u."email" FROM "notification" n JOIN "user" u ON u."id" = n."recipientId" WHERE n."code" = 'skill.updated' ORDER BY u."email"`);
      return sent.map((x) => x.email);
    };
    const ok = (r: { readonly ok: boolean }): void => expect(r).toMatchObject({ ok: true });

    it('уведомление — тому, кто пользуется, и не чаще раза в час; кто только открывал, у кого доступ забрали и кто правил сам — не получает', async () => {
      const s = await make(ann, 'Отчёт');
      for (const p of [bob, sam, eve]) await good(things.share(ann, s.id, p.id));
      await good(skills.seen(sam, s.id, 1));
      for (const p of [ann, bob, eve]) ok(await own.mark(p, s.id));
      await good(things.unshare(ann, s.id, eve.id));
      await good(skills.update(ann, s.id, { revision: 1, text: 'второй' }));
      expect([await told(bob, s.id), await told(sam, s.id), await told(eve, s.id), await told(ann, s.id)]).toEqual([[[2, ann.email]], [], [], []]);
      await good(skills.update(ann, s.id, { revision: 2, text: 'третий' }));
      expect(await told(bob, s.id)).toEqual([[2, ann.email]]);
      expect(await flag(bob, s.id)).toEqual([true, 1]);
      await admin.query(`UPDATE "notification" SET "createdAt" = "createdAt" - interval '61 minutes'`);
      await good(skills.restore(ann, s.id, 1, 3));
      expect(await told(bob, s.id)).toEqual([[4, ann.email], [2, ann.email]]);
      // Доступ вернули: отметка «всегда» осталась, следующая правка снова даёт весть.
      await good(things.share(ann, s.id, eve.id));
      expect(await told(eve, s.id)).toEqual([]);
      expect(await toldAfter(s.id)).toEqual([bob.email, eve.email]);
    });

    it('«всегда» — и отключённый в одном чате; снял отметку — больше не пользуется', async () => {
      const s = await make(ann, 'Всегда');
      ok(await own.mark(bob, s.id));
      ok(await own.skip(bob, await chat(bob), s.id));
      expect(await toldAfter(s.id)).toEqual([bob.email]);
      ok(await own.unmark(bob, s.id));
      expect(await toldAfter(s.id)).toEqual([]);
    });

    it('«в этом агенте» — пока включён, не отключён, а чат человеку открыт и не в корзине', async () => {
      const s = await make(ann, 'Здесь');
      const [mine, shared] = [await chat(bob), await chat(ann, sam)];
      ok(await own.turnOn(bob, mine, s.id));
      ok(await own.turnOn(sam, shared, s.id));
      expect(await toldAfter(s.id)).toEqual([bob.email, sam.email]);
      ok(await own.skip(bob, mine, s.id));
      await admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [shared]);
      expect(await toldAfter(s.id)).toEqual([]);
      ok(await own.restore(bob, mine, s.id));
      expect(await toldAfter(s.id)).toEqual([bob.email]);
      await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [mine]);
      expect(await toldAfter(s.id)).toEqual([]);
    });

    it('назвал у сообщения или брал агент — 35 дней от ответа; скилл процесса и режима не считается', async () => {
      const s = await make(ann, 'Взятый');
      await take(bob, s.id);
      await take(sam, s.id, 'named');
      expect(await toldAfter(s.id)).toEqual([bob.email, sam.email]);
      const age = (days: number) => admin.query('UPDATE "answer_skill" SET "takenAt" = now() - make_interval(days => $1, mins => -1)', [days]);
      await age(35);
      expect(await toldAfter(s.id)).toEqual([bob.email, sam.email]);
      await age(36);
      expect(await toldAfter(s.id)).toEqual([]);
      for (const how of ['prescribed', 'mode', 'here', 'always'] as const) await take(bob, s.id, how);
      expect(await toldAfter(s.id)).toEqual([]);
    });

    it('снял взятый агентом в этом чате — этот чат не считается, другой считается; названный считается и там, где снят', async () => {
      const s = await make(ann, 'Снятый');
      const c = await take(bob, s.id);
      ok(await own.skip(bob, c, s.id));
      expect(await toldAfter(s.id)).toEqual([]);
      await take(bob, s.id, 'named', c);
      expect(await toldAfter(s.id)).toEqual([bob.email]);
      await admin.query('DELETE FROM "answer_skill" WHERE "named"');
      await take(bob, s.id);
      expect(await toldAfter(s.id)).toEqual([bob.email]);
    });

    it('ответ другому в общем чате соседа пользующимся не делает', async () => {
      const s = await make(ann, 'Соседский');
      await take(bob, s.id, 'chosen', await chat(bob, sam));
      expect(await toldAfter(s.id)).toEqual([bob.email]);
    });

    it('автору — о каждой чужой правке, пользуется он или нет; о своей — нет', async () => {
      const s = await make(ann, 'Авторский');
      expect(await toldAfter(s.id, master)).toEqual([ann.email]);
      expect(await flag(ann, s.id)).toEqual([true, 1]);
      ok(await own.mark(ann, s.id));
      expect(await toldAfter(s.id)).toEqual([]);
    });

    it('пометка не открывавшему — с версии, которую застал; доступ забрали и вернули — без правок за это время (Т10.41)', async () => {
      const s = await make(ann, 'Поздний');
      await toldAfter(s.id);
      await good(things.share(ann, s.id, eve.id));
      expect(await flag(eve, s.id)).toEqual([false, null]);
      await toldAfter(s.id);
      expect(await flag(eve, s.id)).toEqual([true, 2]);
      await good(skills.seen(eve, s.id, 3));
      await good(things.unshare(ann, s.id, eve.id));
      await toldAfter(s.id);
      await good(things.share(ann, s.id, eve.id));
      expect(await flag(eve, s.id)).toEqual([false, 4]);
      await toldAfter(s.id);
      expect(await flag(eve, s.id)).toEqual([true, 4]);
    });

    it('Мастеру — если поделились по имени, открывал сам или пользуется; выключил потом — пометка стоит', async () => {
      const [plain, shared, opened, used] = [await make(ann, 'А'), await make(ann, 'Б'), await make(ann, 'В'), await make(ann, 'Г')];
      await good(things.share(ann, shared.id, master.id));
      await good(skills.seen(master, opened.id, 1));
      ok(await own.mark(master, used.id));
      const got = [];
      for (const s of [plain, shared, opened, used]) got.push([await toldAfter(s.id), await flag(master, s.id)]);
      expect(got).toEqual([[[], [false, null]], [[], [true, 1]], [[], [true, 1]], [[master.email], [true, 1]]]);
      ok(await own.unmark(master, used.id));
      expect([await toldAfter(used.id), await flag(master, used.id)]).toEqual([[], [true, 1]]);
      // Переименовал, не открыв: чужих правок, которых он не видел, это не скрывает.
      await good(things.update(master, shared.id, { title: 'Б2' }));
      expect(await flag(master, shared.id)).toEqual([true, 1]);
    });
  });

  describe('личный скилл закрыт и Мастеру (6.70; Т07.57, Т10.39)', () => {
    const numbers = async (who: Person, id: string) => (await good(skills.versions(who, id))).items.map((v) => v.number);
    const entries = (id: string) => journal.records.filter((e) => e.object?.id === id);

    it('чужой личный скилл для Мастера как несуществующий: ни прочесть, ни править, ни отдать; его нет в списках и поиске, весть о правке не приходит', async () => {
      const s = await make(ann, 'Тихий', { visibility: 'personal' });
      const none = '00000000-0000-4000-8000-000000000000';
      const props = db.openThingProperties(journal);
      const requests = db.openAccessRequests(journal);
      const tries = (id: string) => [
        skills.get(master, id), skills.update(master, id, { revision: 1, text: 'x' }), skills.versions(master, id), skills.version(master, id, 1), skills.restore(master, id, 1, 1), skills.seen(master, id, 1),
        things.get(master, id), things.update(master, id, { visibility: 'hidden' }), things.share(master, id, bob.id), things.unshare(master, id, bob.id), things.grantee(master, id, bob.email), props.get(master, id),
        requests.create(master, id), requests.grantsOf(master, id),
      ];
      for (const id of [s.id, none]) expect(await Promise.all(tries(id).map((p) => refused(p as Promise<{ ok: true } | Fail>)))).toEqual(tries(none).map(() => 'not-found'));
      expect(await things.canOpen(master.id, s.id)).toBe(false);
      expect(await titles(master, { query: 'Тихий' })).toEqual([]);
      expect((await things.list(master, 'Тихий')).map((t) => t.id)).toEqual([]);
      expect(await titles(ann, { query: 'Тихий' })).toEqual(['Тихий']);
      // Поделились с коллегой — Мастеру не открылось.
      await good(things.share(ann, s.id, bob.id));
      expect([await refused(skills.get(bob, s.id)), await refused(skills.get(master, s.id))]).toEqual(['ok', 'not-found']);
      // Открывал, пока скилл был открытым; стал личным — о правках не узнаёт.
      const was = await make(ann, 'Был открыт');
      await good(skills.seen(master, was.id, 1));
      await good(things.update(ann, was.id, { visibility: 'personal' }));
      await good(skills.update(ann, was.id, { revision: 1, text: 'тайна' }));
      expect(await told(master, was.id)).toEqual([]);
    });

    it('поделились с Мастером — читает с этого дня, как все, но не правит, не делится и видимость не меняет; забрали — снова закрыт', async () => {
      const s = await make(ann, 'Поделённый', { visibility: 'personal', text: 'стёртое' });
      await good(skills.update(ann, s.id, { revision: 1, text: 'нынешнее' }));
      await good(things.share(ann, s.id, master.id));
      expect(await good(skills.get(master, s.id))).toMatchObject({ text: 'нынешнее', canEdit: false, mine: false });
      expect((await good(skills.list(master, { query: 'Поделённый' }))).items).toMatchObject([{ id: s.id, canEdit: false }]);
      expect(await numbers(master, s.id)).toEqual([2]);
      expect(await refused(skills.version(master, s.id, 1))).toBe('not-found');
      expect(await good(db.openThingProperties(journal).get(master, s.id))).toMatchObject({ seen: { master: false, people: 1 }, can: { visibility: false, title: false, share: false, removeCategories: false } });
      for (const p of [
        skills.update(master, s.id, { revision: 2, text: 'x' }), skills.restore(master, s.id, 1, 2), things.update(master, s.id, { title: 'x' }), things.update(master, s.id, { visibility: 'hidden' }),
        things.update(master, s.id, { categoryIds: [] }), things.share(master, s.id, bob.id), things.grantee(master, s.id, bob.email), things.unshare(master, s.id, master.id),
      ]) expect(await refused(p as Promise<{ ok: true } | Fail>)).toBe('forbidden');
      await good(things.unshare(ann, s.id, master.id));
      expect(await refused(skills.get(master, s.id))).toBe('not-found');
    });

    it('открыли бывший личный скилл — Мастер видит его с открытия, неличный — с первой версии; снова личный — отсчёт новый', async () => {
      const s = await make(ann, 'Раскрытый', { visibility: 'personal', text: 'тайна' });
      await good(skills.update(ann, s.id, { revision: 1, text: 'на людях' }));
      await good(things.update(ann, s.id, { visibility: 'hidden' }));
      expect(await numbers(master, s.id)).toEqual([2]);
      await good(skills.update(master, s.id, { revision: 2, text: 'правка Мастера' }));
      expect(await numbers(master, s.id)).toEqual([3, 2]);
      expect(await refused(skills.version(master, s.id, 1))).toBe('not-found');
      expect(await numbers(ann, s.id)).toEqual([3, 2, 1]);
      await good(things.update(ann, s.id, { visibility: 'personal' }));
      await good(skills.update(ann, s.id, { revision: 3, text: 'снова тайна' }));
      await good(skills.update(ann, s.id, { revision: 4, text: 'снова на людях' }));
      await good(things.update(ann, s.id, { visibility: 'public' }));
      expect(await numbers(master, s.id)).toEqual([5]);

      const open = await make(ann, 'Открытый');
      for (const n of [1, 2]) await good(skills.update(ann, open.id, { revision: n, text: `правка ${n}` }));
      expect(await numbers(master, open.id)).toEqual([3, 2, 1]);
    });

    it('Т10.41: откат — по той же границе, что просмотр: версии до открытия как нет, видимая возвращается; автору — любая', async () => {
      const s = await make(ann, 'Граница отката', { visibility: 'personal', text: 'тайна' });
      await good(skills.update(ann, s.id, { revision: 1, text: 'на людях' }));
      await good(things.update(ann, s.id, { visibility: 'hidden' }));
      // Правок после открытия ещё не было: граница — нынешняя версия.
      const untouched = async (revision: number, text: string) => {
        const before = entries(s.id).length;
        for (const n of [1, 99]) expect(await skills.restore(master, s.id, n, revision)).toEqual({ ok: false, error: 'not-found' });
        expect(await good(skills.get(master, s.id))).toMatchObject({ text, revision });
        expect([await numbers(ann, s.id), entries(s.id).length]).toEqual([Array.from({ length: revision }, (_, i) => revision - i), before]);
      };
      await untouched(2, 'на людях');
      await good(skills.update(ann, s.id, { revision: 2, text: 'правка' }));
      await untouched(3, 'правка');
      // Номер правки устарел — ответ один и тот же, есть версия или нет.
      expect([await refused(skills.restore(master, s.id, 1, 2)), await refused(skills.restore(master, s.id, 99, 2))]).toEqual(['changed', 'changed']);
      expect(await good(skills.restore(master, s.id, 2, 3))).toMatchObject({ text: 'на людях', revision: 4 });
      expect(await good(skills.restore(ann, s.id, 1, 4))).toMatchObject({ text: 'тайна', revision: 5 });
    });

    it('Мастер не ставит «личное» чужому скиллу ни прямо, ни через категорию; своему и чужой вещи не скиллу — ставит', async () => {
      const s = await make(sam, 'Чужой');
      await good(roles.changeRole(master, traders, { rights: { createCategories: true } }));
      expect(await refused(things.update(master, s.id, { visibility: 'personal' }))).toBe('forbidden');
      const own = await good(things.createCategory(sam, { name: 'Семенова своя' }));
      await good(things.update(sam, s.id, { categoryIds: [own.id], visibility: 'hidden' }));
      await good(things.changeCategory(sam, own.id, { visibility: 'personal' }));
      expect(await refused(things.update(master, s.id, { categoryIds: [own.id, shown] }))).toBe('forbidden');
      expect(await good(skills.get(master, s.id))).toMatchObject({ visibility: 'hidden', categoryIds: [own.id] });
      await good(roles.changeRole(master, traders, { rights: { createCategories: false } }));
      const mine = await make(master, 'Мастеров');
      expect(await good(things.update(master, mine.id, { visibility: 'personal' }))).toMatchObject({ visibility: 'personal' });
      const other = await good(things.create(ann, { kind: 'artifact', title: 'Не скилл' }));
      expect(await good(things.update(master, other.id, { visibility: 'personal' }))).toMatchObject({ visibility: 'personal' });
    });

    it('«кто видит»: у личного скилла Мастера нет, открыли — он среди тех, кому открылось; у прочего личного он есть', async () => {
      const props = db.openThingProperties(journal);
      const s = await make(ann, 'Круг', { visibility: 'personal', categoryIds: [sales] });
      expect((await good(props.get(ann, s.id))).seen).toMatchObject({ master: false, roles: [], people: 0 });
      expect((await good(props.update(ann, s.id, { visibility: 'hidden' }))).circle).toMatchObject({ change: 'wider', before: { master: false }, after: { master: true } });
      const other = await good(things.create(ann, { kind: 'artifact', title: 'Не скилл', visibility: 'personal' }));
      expect((await good(props.get(ann, other.id))).seen).toMatchObject({ master: true });
    });

    it('имени личного скилла в журнале нет — ни при создании, ни при переименовании; имя открытого скилла есть', async () => {
      const s = await make(ann, 'Имя-тайна', { visibility: 'personal' });
      await good(skills.update(ann, s.id, { revision: 1, title: 'Вторая-тайна' }));
      await good(things.update(ann, s.id, { title: 'На людях', visibility: 'hidden' }));
      await good(skills.update(ann, s.id, { revision: 3, title: 'Ещё на людях' }));
      await good(things.update(ann, s.id, { title: 'Третья-тайна', visibility: 'personal' }));
      expect(JSON.stringify(entries(s.id))).not.toContain('тайна');
      expect(entries(s.id).map((e) => e.change?.['title'])).toEqual([
        { after: 'set' },
        { after: 'replaced' },
        { after: 'На людях' },
        { before: 'На людях', after: 'Ещё на людях' },
        { before: 'Ещё на людях', after: 'replaced' },
      ]);
    });

    it('обновление: неличные скиллы Мастер читает с первой версии, как и раньше; личные ему закрыты', async () => {
      const [open, shut] = [await make(ann, 'До правки'), await make(ann, 'До правки личный', { visibility: 'personal' })];
      for (const s of [open, shut]) for (const n of [1, 2]) await good(skills.update(ann, s.id, { revision: n, text: `правка ${n}` }));
      await admin.query('DELETE FROM "version_reader" WHERE "personId" = $1', [master.id]);
      const sql = await readFile(new URL('../migrations/1797414600000_master_versions.sql', import.meta.url), 'utf8');
      await admin.query(sql);
      expect(await numbers(master, open.id)).toEqual([3, 2, 1]);
      await good(things.update(ann, shut.id, { visibility: 'hidden' }));
      expect(await numbers(master, shut.id)).toEqual([3]);
    });
  });

  it('сбой журнала откатывает откат: ни версии, ни пометки, ни уведомления', async () => {
    const s = await make(ann, 'Отчёт');
    await good(skills.seen(bob, s.id, 1));
    await good(skills.update(ann, s.id, { revision: 1, text: 'второй' }));
    const before = [await good(skills.versions(ann, s.id)), await flag(bob, s.id), await told(bob, s.id)];
    await admin.query(`UPDATE "notification" SET "createdAt" = "createdAt" - interval '61 minutes'`);
    const broken: Journal = { ...journal, record: () => Promise.reject(new Error('журнал недоступен')) };
    await expect(db.openSkills(broken).restore(ann, s.id, 1, 2)).rejects.toThrow('журнал недоступен');
    expect([await good(skills.versions(ann, s.id)), await flag(bob, s.id), await told(bob, s.id)]).toEqual(before);
  });

  it('после обновления: нынешний текст — первая запись истории, автор скилла его видел, прежних правок нет', async () => {
    const [plain, edited, empty] = [await make(ann, 'Один'), await make(ann, 'Два'), await old(ann, 'Пустой')];
    await good(skills.update(ann, edited.id, { revision: 1, text: 'второй' }));
    await admin.query('DROP TABLE "skill_version", "skill_seen", "version_reader"');
    const sql = await readFile(new URL('../migrations/1797414500000_skill_versions.sql', import.meta.url), 'utf8');
    await admin.query(sql);
    // Столбец признаков в эту таблицу добавляет следующая миграция (6.87): у прежних скиллов и версий их нет.
    await admin.query('ALTER TABLE "skill" DROP COLUMN "signs"');
    await admin.query(await readFile(new URL('../migrations/1797640000000_skill_signs.sql', import.meta.url), 'utf8'));
    expect([await good(skills.get(ann, plain.id)), await good(skills.version(ann, plain.id, 1)), await good(skills.get(ann, empty))].map((x) => x.signs)).toEqual([[], [], []]);
    const history = async (id: string) => (await good(skills.versions(ann, id))).items.map((v) => [v.number, v.author?.email ?? null, v.changed]);
    expect(await history(plain.id)).toEqual([[1, ann.email, ['title', 'text']]]);
    expect(await history(edited.id)).toEqual([[2, null, null]]);
    expect(await history(empty)).toEqual([]);
    expect([await flag(ann, edited.id), await flag(ann, empty), await flag(bob, edited.id)]).toEqual([[false, 2], [false, 0], [false, null]]);
    await good(skills.update(master, empty, { revision: 0, text: 'теперь с текстом' }));
    expect([await history(empty), await flag(ann, empty)]).toEqual([[[1, master.email, ['title', 'text']]], [true, 0]]);
  });
});
