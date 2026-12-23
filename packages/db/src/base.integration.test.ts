// Интеграционные тесты базы знаний (карточка 5.6; Т04.03, Т11.16, Т11.23, Т16.03, Т16.09, Т16.15, Т16.35, Т16.38, Н.12;
// договор #268 7947819782) на настоящих PostgreSQL и OpenBao: одно правило видимости, слова, отбор, страницы, личное,
// загрузка в базу, пределы. OpenBao — тем же образом и настройкой, что в docker-compose.yml. Нет docker — тест падает.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openText, sealText } from './base.js';
import { openDatabase, PERSONAL_CLOSED, type Base, type BaseItem, type BaseQuery, type Chats, type Database, type Files, type PersonalKeys, type Roles, type Things } from './index.js';
import { memoryJournal } from './memory-journal.test.js';
import { queryWords, snippetAt, textMatcher } from './search-words.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

function compose(): string {
  return readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
}

function keysImage(): string {
  const m = /^\s+image:\s+(openbao\/openbao:[^\s]+@sha256:[0-9a-f]{64})\s*$/m.exec(compose());
  if (!m?.[1]) throw new Error('в docker-compose.yml нет образа openbao/openbao с digest');
  return m[1];
}

function keysConfig(): string {
  const m = /^\s+BAO_LOCAL_CONFIG:\s+'(.+)'\s*$/m.exec(compose());
  if (!m?.[1]) throw new Error('в docker-compose.yml нет BAO_LOCAL_CONFIG');
  return m[1];
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === 'object' && addr ? resolve(addr.port) : reject(new Error('нет порта'))));
    });
  });
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const OWN_DB = 'system_base_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const quiet = () => undefined;

interface Person {
  readonly id: string;
  readonly email: string;
}

describe('слова запроса и поиск в памяти', () => {
  const stems = new Map([
    ['payments', 'payment'],
    ['company', 'compani'],
    ['the', ''],
  ]);
  const finds = (q: string, text: string): boolean => textMatcher(queryWords(q), stems).all(text);

  it('кириллица от 5 букв — по началу, английское — по основе, короткое и с цифрами — целиком', () => {
    expect(queryWords('Договору payments кот №12-А').map((w) => [w.start, w.rule])).toEqual([['догов', 'prefix'], ['payments', 'english'], ['кот', 'exact'], ['12', 'exact'], ['а', 'exact']]);
    expect(queryWords("М'ЯТА м’ята")).toHaveLength(1);
    expect(queryWords(' .,! ')).toEqual([]);
  });

  it.each([
    ['договору', 'Наш ДОГОВІР оренди', true],
    ['договору оренда', 'договір без другого слова', false],
    ['payments', 'one payment', true],
    ['company', 'both companies', true],
    ['the', 'the', false],
    ['кот', 'который', false],
    ['invoice', 'my_invoice-2024.pdf', true],
    ['мята', 'м’ята', true],
    ['оговор', 'договор', false],
  ])('«%s» в «%s» — %s', (q, text, want) => {
    expect(finds(q, text)).toBe(want);
  });

  it('место в исходном тексте считается верно при апострофах и заглавных; отрывок — одной строкой до 200 знаков', () => {
    const text = `${'п’ять слів '.repeat(100)}ДОГОВІР\n\nоренди ${'далі '.repeat(100)}`;
    const at = textMatcher(queryWords('договір'), stems).first(text);
    expect(text.slice(at, at + 7)).toBe('ДОГОВІР');
    const s = snippetAt(text, at);
    expect(s).toContain('слів ДОГОВІР оренди далі');
    expect(s.length).toBeLessThanOrEqual(200);
    expect([s.at(0), s.at(-1)]).toEqual(['…', '…']);
    expect(snippetAt('коротко', 0)).toBe('коротко');
    expect(snippetAt('x'.repeat(5000), 4000).length).toBeLessThanOrEqual(200);
  });

  it('текст личного файла: подмена, чужой id и чужой ключ — ошибка; одинаковый текст закрывается по-разному', () => {
    const key = randomBytes(32);
    const sealed = sealText('секрет', key, 'a');
    expect(openText(sealed, key, 'a')).toBe('секрет');
    expect(sealText('секрет', key, 'a').equals(sealed)).toBe(false);
    const bad = Buffer.from(sealed);
    bad[14] = (bad[14] ?? 0) ^ 1;
    expect(() => openText(bad, key, 'a')).toThrow();
    expect(() => openText(sealed, key, 'b')).toThrow();
    expect(() => openText(sealed, randomBytes(32), 'a')).toThrow();
    expect(() => openText(sealed.subarray(0, 9), key, 'a')).toThrow();
  });
});

describe.skipIf(url === '')('база знаний на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let chats: Chats;
  let things: Things;
  let roles: Roles;
  let files: Files;
  let base: Base;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let ann: Person;
  let bob: Person;
  let eve: Person;
  let sales = '';
  let hidden = '';

  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(`отказ: ${r.error}`);
    return r.value;
  }
  async function person(email: string): Promise<Person> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }
  /** Файл прямо в базу от Мастера или в чат; с текстом — сразу разобран. */
  async function file(who: Person, name: string, text: string | null, o: { chat?: string; visibility?: string; categoryIds?: string[] } = {}): Promise<string> {
    const { chat, ...place } = o;
    const t = await good(chat === undefined ? files.beginBaseUpload(who, name, place) : files.beginUpload(who, chat, name));
    const f = await good(files.register(who, t, { sizeBytes: 5, mime: 'text/plain' }));
    await files.pass(f.id);
    if (text !== null) await base.saveText(f.id, text, false, t.key);
    return f.id;
  }
  const page = (who: Person, q: BaseQuery) => good(base.search(who.id, q));
  const ids = async (who: Person, q: BaseQuery): Promise<string[]> => (await page(who, q)).items.map((i) => i.id);
  const chat = async (who: Person, title: string, personal: boolean): Promise<string> => (await good(chats.createChat(who, { title, personal }))).id;

  beforeAll(async () => {
    const port = await freePort();
    address = `http://127.0.0.1:${port}`;
    container = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${keysConfig()}`, '--memory', '128m', '--memory-swap', '128m', keysImage(), 'server');
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    keys = db.openPersonalKeys(journal, { address });
    chats = db.openChats(journal, keys);
    things = db.openThings(journal, keys);
    roles = db.openRoles(journal);
    files = db.openFiles(journal, keys);
    base = db.openBase(keys);
    master = await person('master@example.invalid');
    ann = await person('ann@example.invalid');
    bob = await person('bob@example.invalid');
    eve = await person('eve@example.invalid');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const created = await keys.create(master);
    if (!created.ok) throw new Error(created.error);
    code = created.code;
    sales = (await good(things.createCategory(master, { name: 'Продажи' }))).id;
    hidden = (await good(things.createCategory(master, { name: 'Скрытая', visibility: 'hidden' }))).id;
    // Боб: роль с категорией «Продажи» и правом грузить файлы.
    const role = await good(roles.createRole(master, { name: 'продавец' }));
    await good(roles.setRoleAccess(master, role.id, { categoryIds: [sales], upload: ['file'], uploadCategoryIds: [sales] }));
    await good(roles.assignRole(master, bob.id, role.id));
  }, 120_000);
  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(() => {
    journal.records.length = 0;
  });

  it('одно правило видимости: на всех сочетаниях выдача совпадает с things.canOpen, закрытое — только названием и только по названию', async () => {
    const made: string[] = [];
    let n = 0;
    for (const visibility of ['public', 'hidden', 'personal']) {
      for (const inSales of [false, true]) {
        for (const shared of [false, true]) {
          for (const state of ['ready', 'quarantined', 'checking', 'deleted']) {
            const id = await file(master, `матриця ${(n += 1)}`, 'лишетекст', { visibility, categoryIds: inSales ? [sales] : [] });
            if (shared) await good(things.share(master, id, eve.id));
            if (state === 'deleted') await good(files.remove(master, id));
            else await admin.query('UPDATE "file" SET "state" = $2 WHERE "id" = $1', [id, state]);
            made.push(id);
          }
        }
      }
    }
    expect(made).toHaveLength(48);
    for (const who of [master, bob, eve, ann]) {
      const open = new Set<string>();
      for (const id of made) if (await things.canOpen(who.id, id)) open.add(id);
      const closed = new Set((await things.list(who, 'матриця')).filter((t) => !t.access).map((t) => t.id));
      const byTitle = (await page(who, { q: 'матриця', limit: 100 })).items;
      expect(new Set(byTitle.filter((i) => i.access).map((i) => i.id))).toEqual(open);
      expect(new Set(byTitle.filter((i) => !i.access).map((i) => i.id))).toEqual(closed);
      for (const i of byTitle) if (!i.access) expect(Object.keys(i).sort()).toEqual(['access', 'id', 'kind', 'subtype', 'title', 'type']);
      // Слово есть только в тексте: закрытая вещь о нём молчит.
      expect(new Set(await ids(who, { q: 'лишетекст', limit: 100 }))).toEqual(open);
      expect(new Set(await ids(who, { q: 'матриця лишетекст', limit: 100 }))).toEqual(open);
      // Без слов и с отбором по автору, дате, категории — только открытое.
      const inCategory = who === master || who === bob ? [{ category: sales }, { category: sales, q: 'матриця' }] : [];
      for (const q of [...inCategory, { author: master.id, q: 'матриця' }, { from: new Date(0), q: 'матриця' }, { to: new Date(Date.now() + 1e6), q: 'матриця' }]) {
        for (const i of (await page(who, { ...q, limit: 100 })).items) expect([i.access, open.has(i.id)]).toEqual([true, true]);
      }
      for (const id of made) {
        const card = await base.card(who.id, id);
        expect(card.ok ? 'open' : card.error).toBe(open.has(id) ? 'open' : closed.has(id) ? 'forbidden' : 'not-found');
      }
    }
    await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = ANY($1)', [made]);
    // Срок больше обычного: здесь 48 вещей на четырёх людей, около тысячи запросов.
  }, 30_000);

  it('английские и украинские формы, апостроф, части имени файла, часть названия; служебное слово не мешает', async () => {
    const a = await file(master, 'invoice-2024_final.pdf', 'The companies sent one payment and keep paying. Оренда приміщення: Договором передбачено м’яту.');
    for (const q of ['payments', 'pay', 'company', 'договору', "м'яту", 'invoice', '2024', 'voice-20', 'the payment', 'INVOICE договір', 'оренду']) expect([q, await ids(master, { q })]).toEqual([q, [a]]);
    for (const q of ['paper', 'договору відсутнє', '20245', '%', '_f_', "' | 'x':*", 'the']) expect([q, await ids(master, { q })]).toEqual([q, []]);
    const hit = (await page(master, { q: 'передбачено' })).items[0] as BaseItem;
    expect(hit).toMatchObject({ match: 'text', title: 'invoice-2024_final.pdf', author: { id: master.id, email: master.email }, file: { mime: 'text/plain', sizeBytes: 5, source: 'base-upload' } });
    expect(hit.snippet).toContain('Договором передбачено м’яту');
    expect((await page(master, { q: 'final' })).items[0]).toMatchObject({ match: 'title', snippet: null });
    // Индекс используется: выражение запроса то же, что в миграции.
    await admin.query('SET enable_seqscan = off');
    const plan = await admin.query<Record<string, string>>(`EXPLAIN SELECT 1 FROM "thing" n WHERE ${(await import('./search-words.js')).searchWords('n."title"')} @@ to_tsquery('english', 'x')`);
    await admin.query('RESET enable_seqscan');
    expect(JSON.stringify(plan.rows)).toContain('thing_title_words_idx');
  });

  it('переименование: находится по новому имени вместе с текстом, по старому — нет', async () => {
    const a = await file(master, 'староеимя.txt', 'неизменныйтекст');
    await good(things.update(master, a, { title: 'новоеназвание' }));
    expect(await ids(master, { q: 'неизменныйтекст новоеназвание' })).toEqual([a]);
    expect(await ids(master, { q: 'неизменныйтекст староеимя' })).toEqual([]);
  });

  it('порядок и страницы: сначала по названию, внутри новые первыми, без повторов и пропусков — и с личным', async () => {
    const own = await chat(master, 'порядокслово личный', true);
    const made: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      made.push(await file(master, i % 2 === 0 ? `порядокслово ${i}` : `файл ${i}`, 'порядокслово внутри'));
    }
    made.push(await file(master, 'порядокслово у чаті', 'x', { chat: own }), await file(master, 'другое имя', 'порядокслово внутри личного', { chat: own }), own);
    // Одинаковое время с точностью до микросекунды — порядок по id.
    await admin.query(`UPDATE "thing" SET "createdAt" = '2026-01-01T00:00:00.000001Z' WHERE "id" = ANY($1)`, [made.slice(0, 4)]);
    const whole = await page(master, { q: 'порядокслово', limit: 100 });
    expect(new Set(whole.items.map((i) => i.id))).toEqual(new Set(made));
    const ranks = whole.items.map((i) => (i.access && i.match === 'title' ? 1 : 2));
    expect(ranks).toEqual([...ranks].sort());
    for (const limit of [1, 3]) {
      const got: string[] = [];
      let cursor: string | undefined;
      do {
        const p: { items: { id: string }[]; next: string | null } = await page(master, { q: 'порядокслово', limit, ...(cursor === undefined ? {} : { cursor }) });
        expect(p.items.length).toBeLessThanOrEqual(limit);
        got.push(...p.items.map((i) => i.id));
        cursor = p.next ?? undefined;
      } while (cursor !== undefined);
      expect(got).toEqual(whole.items.map((i) => i.id));
    }
    // Список без слов — тоже страницами, весь.
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const p: { items: { id: string }[]; next: string | null } = await page(master, { limit: 4, ...(cursor === undefined ? {} : { cursor }) });
      all.push(...p.items.map((i) => i.id));
      cursor = p.next ?? undefined;
    } while (cursor !== undefined);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual((await page(master, { limit: 100 })).items.map((i) => i.id));
    // Место страницы — чужая невидимая вещь: не подсказывает ни даты, ни того, что она есть.
    for (const c of [`1.${own}`, '1.00000000-0000-4000-8000-000000000000', '9.x', 'x']) expect(await base.search(eve.id, { q: 'x', cursor: c })).toEqual({ ok: false, error: 'bad-request', field: 'cursor' });
  });

  it('отбор: вид, подтип, категория с подкатегориями, автор, дата; невидимая категория — отказ', async () => {
    const sub = (await good(things.createCategory(master, { name: 'Опт', parentId: sales }))).id;
    const a = await file(master, 'отборслово а', 'x', { categoryIds: [sub] });
    const b = await good(things.create(bob, { kind: 'process', title: 'отборслово б', visibility: 'public' }));
    await admin.query(`UPDATE "thing" SET "createdAt" = '2026-03-05T12:00:00Z', "subtype" = 'регламент' WHERE "id" = $1`, [a]);
    const q = 'отборслово';
    expect(await ids(master, { q, types: ['document'] })).toEqual([a]);
    expect(await ids(master, { q, types: ['document', b.type] })).toEqual([b.id, a]);
    expect(await ids(master, { q, subtypes: ['регламент'] })).toEqual([a]);
    expect(await ids(master, { q, category: sales })).toEqual([a]);
    expect(await ids(bob, { q, author: 'me' })).toEqual([b.id]);
    expect(await ids(bob, { q, author: master.id })).toEqual([a]);
    expect(await ids(master, { q, from: new Date('2026-03-05T12:00:00Z'), to: new Date('2026-03-06T00:00:00Z') })).toEqual([a]);
    expect(await ids(master, { q, to: new Date('2026-03-05T12:00:00Z') })).toEqual([]);
    expect(await base.search(eve.id, { category: hidden })).toEqual({ ok: false, error: 'bad-category' });
    expect(await base.search(eve.id, { category: '00000000-0000-4000-8000-000000000000' })).toEqual({ ok: false, error: 'bad-category' });
    // В карточке — только видимые человеку категории.
    await good(things.update(master, a, { categoryIds: [sub, hidden] }));
    expect(await good(base.card(bob.id, a))).toMatchObject({ categoryIds: [sub], text: 'ready', chatId: null });
  });

  it('неверный запрос — bad-request с полем', async () => {
    const bad = async (q: BaseQuery): Promise<unknown> => {
      const r = await base.search(master.id, q);
      return r.ok ? null : 'field' in r ? r.field : r.error;
    };
    expect(await bad({ q: 'x'.repeat(201) })).toBe('q');
    expect(await bad({ q: 'а б в г д е ж з и к л' })).toBe('q');
    expect(await bad({ q: 'a\0b' })).toBe('q');
    expect(await bad({ types: ['что-то'] })).toBe('type');
    expect(await bad({ subtypes: [''] })).toBe('subtype');
    expect(await bad({ author: 'боб' })).toBe('author');
    expect(await bad({ limit: 101 })).toBe('limit');
    expect(await base.search('никто', {})).toEqual({ ok: true, value: { items: [], next: null, personal: 'ok' } });
  });

  it('личное: находит только автор — по имени и по тексту; ни слов, ни текста открыто в базе нет', async () => {
    const word = `слово${randomBytes(6).toString('hex')}`;
    const own = await chat(ann, `чат ${word}ч`, true);
    const byName = await file(ann, `${word}и.txt`, 'пусто', { chat: own });
    const byText = await file(ann, 'имя.txt', `Payments: ${'а '.repeat(300)}${word}т кінець`, { chat: own });
    expect(await ids(ann, { q: `${word}ч` })).toEqual([own]);
    expect(await ids(ann, { q: word.slice(0, 9) })).toEqual([byName, own]);
    const r = await page(ann, { q: `payment ${word}т` });
    expect(r.items).toEqual([expect.objectContaining({ id: byText, access: true, title: 'имя.txt', match: 'text' })]);
    expect((r.items[0] as BaseItem).snippet).toMatch(/payments|Payments/);
    expect(r.personal).toBe('ok');
    // Слово делится между именем и текстом.
    expect(await ids(ann, { q: `имя ${word}т` })).toEqual([byText]);
    for (const who of [master, bob, eve]) {
      for (const q of [word.slice(0, 9), `${word}т`, `${word}и`, `${word}ч`]) expect(await ids(who, { q })).toEqual([]);
      expect((await base.card(who.id, byText)).ok).toBe(false);
    }
    const dump = await admin.query<{ t: string }>(`SELECT row_to_json(x)::text AS t FROM "file_text" x WHERE x."id" = ANY($1)`, [[byName, byText]]);
    expect(dump.rows).toHaveLength(2);
    const raw = await admin.query<{ s: Buffer; text: null; words: null }>(`SELECT "textSealed" AS s, "text", "words" FROM "file_text" WHERE "id" = $1`, [byText]);
    expect(raw.rows[0]).toMatchObject({ text: null, words: null });
    expect(raw.rows[0]?.s.includes(Buffer.from(word))).toBe(false);
    expect(dump.rows.map((x) => x.t).join()).not.toContain(word);
    expect(await good(base.card(ann.id, byText))).toMatchObject({ title: 'имя.txt', chatId: own, text: 'ready' });
    // Код вида вместо имени поиском не находится.
    expect((await ids(ann, { q: 'file', limit: 100 })).includes(byText)).toBe(false);
  });

  it('текст документа: у кого открыт — отдаётся с записью в журнал, закрытый, чужой личный и удалённый — нет', async () => {
    const shared = await file(master, 'виписка.docx', 'рядок один\nрядок два', { visibility: 'public', categoryIds: [sales] });
    const shut = await file(master, 'закрито.docx', 'таємниця', { categoryIds: [hidden] });
    const own = await chat(ann, 'моє', true);
    const mine = await file(ann, 'особисте.docx', 'моя таємниця', { chat: own });
    journal.records.length = 0;
    expect(await good(files.text(bob, shared))).toEqual({ state: 'ready', text: 'рядок один\nрядок два' });
    expect(await good(files.text(ann, mine))).toEqual({ state: 'ready', text: 'моя таємниця' });
    expect(journal.records).toEqual([
      expect.objectContaining({ action: 'file.downloaded', person: { id: bob.id, label: bob.email }, object: { type: 'thing', id: shared }, change: expect.objectContaining({ title: { after: 'виписка.docx' } }) }),
      expect.objectContaining({ action: 'file.downloaded', person: { id: ann.id, label: ann.email }, object: { type: 'thing', id: mine }, change: expect.not.objectContaining({ title: expect.anything() }) }),
    ]);
    journal.records.length = 0;
    // Право то же, что у содержимого файла: ответы совпадают у каждого.
    for (const who of [master, bob, ann, eve]) {
      for (const id of [shut, mine]) {
        const access = await files.access(who, id);
        const text = await files.text(who, id);
        expect(text.ok ? 'ok' : text.error).toBe(access.ok ? 'ok' : access.error);
      }
    }
    expect((await files.text(master, mine)).ok).toBe(false);
    expect((await files.text(bob, shut)).ok).toBe(false);
    journal.records.length = 0;
    const waiting = await file(master, 'чекає.docx', null, { visibility: 'public', categoryIds: [sales] });
    journal.records.length = 0;
    expect(await good(files.text(bob, waiting))).toEqual({ state: 'pending', text: null });
    await base.saveText(waiting, null, false, null);
    expect(await good(files.text(bob, waiting))).toEqual({ state: 'none', text: null });
    expect(journal.records).toEqual([]);
    await good(files.remove(master, shared));
    expect(await files.text(bob, shared)).toEqual({ ok: false, error: 'not-found' });
  });

  it('хранилище заперто: остальное находится, personal — locked, файл ждёт; отперли — всё на месте', async () => {
    const own = await chat(ann, 'замокслово', true);
    const sealed = await file(ann, 'замокслово.txt', 'замокслово', { chat: own });
    const waiting = await file(ann, 'ждёт.txt', null, { chat: own });
    const open = await file(master, 'замокслово общее', 'x', { visibility: 'public', categoryIds: [] });
    docker('restart', container);
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const locked = await page(ann, { q: 'замокслово' });
    expect([locked.items.map((i) => i.id), locked.personal]).toEqual([[open], 'locked']);
    const list = await page(ann, { limit: 100 });
    expect([list.items.find((i) => i.id === sealed), list.personal]).toEqual([expect.objectContaining({ title: null, access: true }), 'locked']);
    expect(await good(base.card(ann.id, waiting))).toMatchObject({ title: null, text: 'pending' });
    await expect(files.text(ann, sealed)).rejects.toMatchObject({ code: PERSONAL_CLOSED });
    expect(await base.nextPendingText(null, true)).toEqual({ id: waiting, source: 'locked' });
    expect(await base.nextPendingText(null, false)).toBeNull();
    expect(await base.hasPendingText()).toBe(true);
    const opened = await keys.open(code, master);
    expect(opened.ok).toBe(true);
    expect((await page(ann, { q: 'замокслово' })).personal).toBe('ok');
    expect(new Set(await ids(ann, { q: 'замокслово' }))).toEqual(new Set([sealed, own, open]));
    const next = await base.nextPendingText(null, true);
    expect(next?.source).toMatchObject({ id: waiting, mime: 'text/plain', sizeBytes: 5 });
    if (!next || next.source === 'locked') throw new Error('заперто');
    expect(next.source.key).toHaveLength(32);
    expect(await base.saveText(waiting, null, false, next.source.key)).toBe('none');
    expect(await base.hasPendingText()).toBe(false);
  });

  it('текст: чистится, режется на пределе, огромный список слов — начало; повторная запись не меняет', async () => {
    const f = await file(master, 'пределы.txt', null);
    expect(await base.saveText(f, 'a\0b \ud800 конецслова', false, null)).toBe('ready');
    expect(await base.saveText(f, 'другое', false, null)).toBe('ready');
    expect(await ids(master, { q: 'конецслова' })).toEqual([f]);
    const big = await file(master, 'большой.txt', null);
    const many = Array.from({ length: 180_000 }, (_, i) => `с${i.toString(36)}`).join(' ');
    expect(await base.saveText(big, `началотекста ${many}`, false, null)).toBe('truncated');
    expect(await ids(master, { q: 'началотекста' })).toEqual([big]);
    // Имя до 300 знаков помещается и в самый полный список слов.
    await good(things.update(master, big, { title: Array.from({ length: 75 }, (_, i) => `щ${i}ю`).join(' ').slice(0, 300) }));
    const cut = await file(master, 'обрез.txt', null);
    expect(await base.saveText(cut, 'я'.repeat(1_000_001), false, null)).toBe('truncated');
    const n = await admin.query<{ n: number }>('SELECT "chars" AS n FROM "file_text" WHERE "id" = $1', [cut]);
    expect(n.rows[0]?.n).toBeLessThanOrEqual(1_000_000);
  });

  it('загрузка прямо в базу: право роли, категории и видимость роли; журнал; право сняли за время приёма — отказ', async () => {
    expect(await files.beginBaseUpload(ann, 'a.txt', {})).toEqual({ ok: false, error: 'upload-forbidden' });
    expect(await files.beginBaseUpload(bob, 'a.txt', { visibility: 'всем' })).toEqual({ ok: false, error: 'bad-visibility' });
    expect(await files.beginBaseUpload(bob, 'a.txt', { categoryIds: [hidden] })).toEqual({ ok: false, error: 'bad-category' });
    expect(await files.beginBaseUpload(bob, '../a', {})).toEqual({ ok: false, error: 'bad-name' });
    journal.records.length = 0;
    const f = await file(bob, 'регламент.txt', 'роль');
    expect(journal.records).toEqual([
      expect.objectContaining({ action: 'file.uploaded', person: { id: bob.id, label: bob.email }, object: { type: 'thing', id: f }, change: { title: { after: 'регламент.txt' }, mime: { after: 'text/plain' }, sizeBytes: { after: 5 } } }),
    ]);
    expect(await good(base.card(bob.id, f))).toMatchObject({ categoryIds: [sales], author: { id: bob.id }, file: { source: 'base-upload' }, chatId: null });
    const ticket = await good(files.beginBaseUpload(bob, 'b.txt', {}));
    const role = (await good(roles.listRoles(master))).find((r) => r.name === 'продавец');
    await good(roles.setRoleAccess(master, role?.id ?? '', { upload: [] }));
    expect(await files.register(bob, ticket, { sizeBytes: 1, mime: 'text/plain' })).toEqual({ ok: false, error: 'upload-forbidden' });
    expect((await files.allIds()).includes(ticket.id)).toBe(false);
  });

  it('поиск не пишется в журнал; системные вещи не показываются', async () => {
    await db.openNotifications(journal, keys).ensure(ann);
    journal.records.length = 0;
    const system = await admin.query<{ id: string }>('SELECT "id" FROM "thing" WHERE "system"');
    expect(system.rows.length).toBeGreaterThan(0);
    const all = await ids(ann, { limit: 100 });
    for (const s of system.rows) {
      expect(all).not.toContain(s.id);
      expect(await base.card(ann.id, s.id)).toEqual({ ok: false, error: 'not-found' });
    }
    await page(ann, { q: 'сповіщення' });
    expect(journal.records).toEqual([]);
  });

  it('база не ответила вовремя — busy', async () => {
    await admin.query('BEGIN');
    await admin.query('LOCK TABLE "thing" IN ACCESS EXCLUSIVE MODE');
    const r = await base.search(master.id, { q: 'x' });
    await admin.query('ROLLBACK');
    expect(r).toEqual({ ok: false, error: 'busy' });
  }, 15_000);
});
