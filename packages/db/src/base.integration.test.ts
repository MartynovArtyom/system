// Интеграционные тесты базы знаний (карточка 5.6; Т04.03, Т11.16, Т11.23, Т16.03, Т16.09, Т16.15, Т16.35, Т16.38, Н.12;
// договор #268 7947819782) на настоящих PostgreSQL и OpenBao: одно правило видимости, слова, отбор, страницы, личное,
// загрузка в базу, пределы. OpenBao — тем же образом и настройкой, что в docker-compose.yml. Нет docker — тест падает.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openText, sealText } from './file-text.js';
import { CHAT_SEARCH_LIMITS, withinLimits } from './chat-search.js';
import { openDatabase, PERSONAL_CLOSED, type Base, type BaseItem, type BaseMessageItem, type BasePage, type BaseQuery, type Chats, type Database, type Files, type PersonalKeys, type Roles, type Things } from './index.js';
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

/** id вещи или сообщения. */
const idOf = (i: BasePage['items'][number]): string => (i.kind === 'message' ? i.messageId : i.id);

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

describe('предел просмотра сообщений', () => {
  const spots = (...bytes: number[]) => bytes.map((b, i) => ({ id: String(i), at: 0n, personal: true, bytes: b, ownerId: 'x' }));

  it('по числу и по объёму; одно слишком большое всё равно просматривается', () => {
    expect(withinLimits([])).toBe(0);
    expect(withinLimits(spots(1, 1, 1), { messages: 2, bytes: 10 })).toBe(2);
    expect(withinLimits(spots(6, 4, 1), { messages: 9, bytes: 10 })).toBe(2);
    expect(withinLimits(spots(60, 1), { messages: 9, bytes: 10 })).toBe(1);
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
  const ids = async (who: Person, q: BaseQuery): Promise<string[]> => (await page(who, q)).items.map(idOf);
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
      expect(new Set(byTitle.filter((i) => i.access).map(idOf))).toEqual(open);
      expect(new Set(byTitle.filter((i) => !i.access).map(idOf))).toEqual(closed);
      for (const i of byTitle) if (!i.access) expect(Object.keys(i).sort()).toEqual(['access', 'id', 'kind', 'subtype', 'title', 'type']);
      // Слово есть только в тексте: закрытая вещь о нём молчит.
      expect(new Set(await ids(who, { q: 'лишетекст', limit: 100 }))).toEqual(open);
      expect(new Set(await ids(who, { q: 'матриця лишетекст', limit: 100 }))).toEqual(open);
      // Без слов и с отбором по автору, дате, категории — только открытое.
      const inCategory = who === master || who === bob ? [{ category: sales }, { category: sales, q: 'матриця' }] : [];
      for (const q of [...inCategory, { author: master.id, q: 'матриця' }, { from: new Date(0), q: 'матриця' }, { to: new Date(Date.now() + 1e6), q: 'матриця' }]) {
        for (const i of (await page(who, { ...q, limit: 100 })).items) expect([i.access, open.has(idOf(i))]).toEqual([true, true]);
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
    expect(new Set(whole.items.map(idOf))).toEqual(new Set(made));
    const ranks = whole.items.map((i) => (i.access && i.match === 'title' ? 1 : 2));
    expect(ranks).toEqual([...ranks].sort());
    for (const limit of [1, 3]) {
      const got: string[] = [];
      let cursor: string | undefined;
      do {
        const p: BasePage = await page(master, { q: 'порядокслово', limit, ...(cursor === undefined ? {} : { cursor }) });
        expect(p.items.length).toBeLessThanOrEqual(limit);
        got.push(...p.items.map(idOf));
        cursor = p.next ?? undefined;
      } while (cursor !== undefined);
      expect(got).toEqual(whole.items.map(idOf));
    }
    // Список без слов — тоже страницами, весь.
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const p: BasePage = await page(master, { limit: 4, ...(cursor === undefined ? {} : { cursor }) });
      all.push(...p.items.map(idOf));
      cursor = p.next ?? undefined;
    } while (cursor !== undefined);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toEqual((await page(master, { limit: 100 })).items.map(idOf));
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
    expect(await good(files.text(bob, shared))).toEqual({ state: 'ready', text: 'рядок один\nрядок два', why: null });
    expect(await good(files.text(ann, mine))).toEqual({ state: 'ready', text: 'моя таємниця', why: null });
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
    expect(await good(files.text(bob, waiting))).toEqual({ state: 'pending', text: null, why: null });
    await base.saveText(waiting, null, false, null, { why: 'old-format' });
    expect(await good(files.text(bob, waiting))).toEqual({ state: 'none', text: null, why: 'old-format' });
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
    expect([locked.items.map(idOf), locked.personal]).toEqual([[open], 'locked']);
    const list = await page(ann, { limit: 100 });
    expect([list.items.find((i) => idOf(i) === sealed), list.personal]).toEqual([expect.objectContaining({ title: null, access: true }), 'locked']);
    expect(await good(base.card(ann.id, waiting))).toMatchObject({ title: null, text: 'pending' });
    await expect(files.text(ann, sealed)).rejects.toMatchObject({ code: PERSONAL_CLOSED });
    expect(await base.nextPendingText(null, true)).toEqual({ id: waiting, source: 'locked' });
    expect(await base.nextPendingText(null, false)).toBeNull();
    expect(await base.hasPendingText()).toBe(true);
    // Модели личное сейчас не отдать: ждёт, а не «текста нет»; просьба разобрать тоже ждёт.
    expect(await files.textInfo(ann, own, [sealed])).toEqual(new Map([[sealed, { state: 'pending', why: null, table: false, chars: 0 }]]));
    expect(await files.modelText(ann, own, sealed)).toBeNull();
    expect(await base.pendingText(waiting)).toBe('waiting');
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

  it('текст для модели: состояние, причина, таблица и длина — только по файлам этого чата, открытым человеку', async () => {
    const own = await chat(ann, 'для модели', true);
    const open = await chat(ann, 'общий', false);
    const sheet = await file(ann, 'смета.xlsx', null, { chat: open });
    const old = await file(ann, 'старый.doc', null, { chat: open });
    const waits = await file(ann, 'ждёт.xlsx', null, { chat: open });
    const mine = await file(ann, 'моё.txt', 'личное 🙂', { chat: own });
    await base.saveText(sheet, '## Sheet "Смета"', true, null, { table: true });
    await base.saveText(old, null, false, null, { why: 'old-format' });
    const all = [sheet, old, waits, mine];
    expect(await files.textInfo(ann, open, [...all, sheet.toUpperCase()])).toEqual(
      new Map([
        [sheet, { state: 'truncated', why: null, table: true, chars: 16 }],
        [old, { state: 'none', why: 'old-format', table: false, chars: 0 }],
        [waits, { state: 'pending', why: null, table: false, chars: 0 }],
      ]),
    );
    expect(await files.textInfo(ann, own, all)).toEqual(new Map([[mine, { state: 'ready', why: null, table: false, chars: 9 }]]));
    expect([await files.modelText(ann, open, sheet), await files.modelText(ann, own, mine)]).toEqual(['## Sheet "Смета"', 'личное 🙂']);
    expect([await files.modelText(ann, open, old), await files.modelText(ann, open, waits), await files.modelText(ann, open, mine)]).toEqual([null, null, null]);
    for (const who of [bob, eve]) {
      expect((await files.textInfo(who, open, all)).size + (await files.textInfo(who, own, all)).size).toBe(0);
      expect(await files.modelText(who, own, mine)).toBeNull();
    }
    expect((await files.textInfo(master, own, all)).size).toBe(0);
    await good(files.remove(ann, sheet));
    expect((await files.textInfo(ann, open, all)).has(sheet)).toBe(false);
    expect(await files.modelText(ann, open, sheet)).toBeNull();
    expect(await base.pendingText(sheet)).toBe('done');
    await base.saveText(waits, null, false, null);
  });

  it('чтение текста кусками: смещения как в JavaScript, и с эмодзи, и у личного; чужому — null; каждое открытие в журнале', async () => {
    const memory = db.openMemory(journal, keys);
    const own = await chat(ann, 'куски', true);
    const agentId = (await chats.defaultAgent(ann)).id;
    const smile = 'аб🙂вг🙂де';
    const plain = await file(ann, 'ровный.txt', 'абвгде', { chat: await chat(ann, 'неличный', false) });
    const emoji = await file(ann, 'эмодзи.txt', smile, { chat: own });
    const shared = await file(master, 'общий-эмодзи.txt', smile, { visibility: 'public', categoryIds: [sales] });
    const reader = (who: Person) => ({ actor: who, agentId, chatId: own });
    for (const [who, id, text] of [[ann, plain, 'абвгде'], [ann, emoji, smile], [bob, shared, smile]] as const) {
      journal.records.length = 0;
      const opened = await memory.openFileText(reader(who), id);
      expect(opened?.info).toEqual({ state: 'ready', why: null, table: false, chars: text.length });
      expect(journal.records.map((x) => x.action)).toEqual(['memory.read']);
      expect([opened?.file.id, opened?.key?.length ?? null]).toEqual([id, id === emoji ? 32 : null]);
      for (const [from, n] of [[0, 3], [3, 2], [2, 100], [text.length, 5], [text.length - 1, 1], [0, 0], [-1, 5], [1.5, 2]] as const) {
        expect(await opened?.read(from, n)).toBe(from < 0 || !Number.isInteger(from) ? '' : text.slice(from, from + n));
      }
    }
    expect(await memory.openFileText(reader(bob), emoji)).toBeNull();
    const none = await file(master, 'скан.pdf', null, { visibility: 'public', categoryIds: [sales] });
    expect(await (await memory.openFileText(reader(bob), none))?.read(0, 10)).toBe('');
    await base.saveText(none, null, false, null);
    expect((await memory.openFileText(reader(bob), none))?.info).toEqual({ state: 'none', why: 'unreadable', table: false, chars: 0 });
  });

  it('прежний вид: поиск и читалка отдают старый текст, модель ждёт; переразбор заменяет один раз; PDF и текст не трогаются', async () => {
    const own = await chat(ann, 'старый вид', false);
    const before = async (name: string, mime: string, text: string | null): Promise<string> => {
      const id = await file(ann, name, null, { chat: own });
      await admin.query('UPDATE "file" SET "mime" = $2 WHERE "id" = $1', [id, mime]);
      await base.saveText(id, text, false, null);
      await admin.query('UPDATE "file_text" SET "view" = 1, "why" = NULL, "isTable" = false WHERE "id" = $1', [id]);
      return id;
    };
    expect(await base.hasPendingText()).toBe(false);
    const pdf = await before('старое.pdf', 'application/pdf', 'портативный');
    expect(await base.hasPendingText()).toBe(false);
    const sheet = await before('старая.xlsx', 'application/zip', 'прежнийвид');
    const none = await before('старая.doc', 'application/octet-stream', null);
    expect(await ids(ann, { q: 'прежнийвид' })).toEqual([sheet]);
    expect(await good(files.text(ann, sheet))).toEqual({ state: 'ready', text: 'прежнийвид', why: null });
    const info = await files.textInfo(ann, own, [pdf, sheet, none]);
    expect([info.get(pdf)?.state, info.get(sheet)?.state, info.get(none)?.state]).toEqual(['ready', 'pending', 'pending']);
    expect(await files.modelText(ann, own, sheet)).toBeNull();
    expect(await base.pendingText(sheet)).toMatchObject({ id: sheet, mime: 'application/zip', key: null });
    expect(await base.pendingText(pdf)).toBe('done');
    const waiting = new Set<string>();
    for (let next = await base.nextPendingText(null, true); next !== null; next = await base.nextPendingText(next.id, true)) waiting.add(next.id);
    expect(waiting).toEqual(new Set([sheet, none]));
    await base.saveText(sheet, 'новыйвид', false, null, { table: true });
    await base.saveText(none, null, false, null, { why: 'old-format' });
    await base.saveText(sheet, 'ещёраз', false, null);
    expect([await ids(ann, { q: 'прежнийвид' }), await ids(ann, { q: 'новыйвид' }), await ids(ann, { q: 'ещёраз' })]).toEqual([[], [sheet], []]);
    expect(await files.textInfo(ann, own, [sheet, none])).toEqual(
      new Map([
        [sheet, { state: 'ready', why: null, table: true, chars: 8 }],
        [none, { state: 'none', why: 'old-format', table: false, chars: 0 }],
      ]),
    );
    expect(await base.hasPendingText()).toBe(false);
    // Файл ещё на проверке — просьба ждёт; в карантине — разбирать нечего.
    const t = await good(files.beginUpload(ann, own, 'проверка.txt'));
    const checking = await good(files.register(ann, t, { sizeBytes: 5, mime: 'text/plain' }));
    expect(await base.pendingText(checking.id)).toBe('waiting');
    await admin.query(`UPDATE "file" SET "state" = 'quarantined' WHERE "id" = $1`, [checking.id]);
    expect([await base.pendingText(checking.id), await base.pendingText('не-id')]).toEqual(['done', 'done']);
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

  describe('сообщения чатов (5.11)', () => {
    type Part = { readonly type: string; readonly [key: string]: unknown };
    const text = (t: string): Part => ({ type: 'text', text: t });
    async function say(who: Person, chatId: string, role: 'person' | 'agent' | 'system', parts: readonly Part[], status = 'done'): Promise<string> {
      const m = { role, status, parts, ...(status === 'error' ? { errorReason: 'other' } : {}) } as unknown as Parameters<Chats['appendMessage']>[2];
      return (await good(chats.appendMessage(who, chatId, m))).id;
    }
    const when = (id: string, at: string) => admin.query('UPDATE "chat_message" SET "createdAt" = $2 WHERE "id" = $1', [id, at]);
    const messages = async (who: Person, q: BaseQuery): Promise<BaseMessageItem[]> => (await page(who, q)).items.filter((i): i is BaseMessageItem => i.kind === 'message');
    /** Все страницы подряд; пустая страница с next — тоже страница. */
    async function walk(who: Person, q: BaseQuery): Promise<{ got: string[]; pages: BasePage[] }> {
      const got: string[] = [];
      const pages: BasePage[] = [];
      for (let cursor: string | undefined; ; ) {
        const p: BasePage = await page(who, { ...q, ...(cursor === undefined ? {} : { cursor }) });
        pages.push(p);
        got.push(...p.items.map(idOf));
        if (p.next === null) return { got, pages };
        cursor = p.next;
      }
    }

    it('своё сообщение находится с отрывком, ролью и названием чата, и по нему открывается окно истории', async () => {
      const own = await chat(ann, 'Поездка', true);
      for (let i = 0; i < 3; i += 1) await say(ann, own, 'person', [text(`пустое ${i}`)]);
      const asked = await say(ann, own, 'person', [text('Подскажи условия ГІПЕРБОЛІЧНОГО договору')]);
      const answered = await say(ann, own, 'agent', [text('Первая часть.'), text(`${'а '.repeat(200)}гіперболічний payment внутри`)]);
      const r = await page(ann, { q: 'гіперболічний' });
      expect(r).toMatchObject({ next: null, personal: 'ok' });
      expect(r.items).toEqual([
        { access: true, kind: 'message', chatId: own, messageId: answered, title: 'Поездка', role: 'agent', createdAt: expect.any(Date), match: 'text', snippet: expect.stringMatching(/^….*гіперболічний payment внутри$/) },
        { access: true, kind: 'message', chatId: own, messageId: asked, title: 'Поездка', role: 'person', createdAt: expect.any(Date), match: 'text', snippet: 'Подскажи условия ГІПЕРБОЛІЧНОГО договору' },
      ]);
      expect(await ids(ann, { q: 'payments гіперболічна' })).toEqual([answered]);
      const window = await good(chats.readMessages(ann, own, { around: asked }));
      expect(window.focus).toBe(asked);
      expect(window.messages.map((m) => m.id)).toContain(asked);
      // Чужое не находит никто, и место страницы о нём молчит.
      for (const who of [master, bob, eve]) {
        expect(await page(who, { q: 'гіперболічний' })).toEqual({ items: [], next: null, personal: 'ok' });
        expect(await base.search(who.id, { q: 'x', cursor: `2m.${asked}` })).toEqual({ ok: false, error: 'bad-request', field: 'cursor' });
      }
      for (const c of [`1m.${asked}`, `0m.${asked}`, `2.${asked}`, `2m.${own}`, '2m.00000000-0000-4000-8000-000000000000']) {
        expect(await base.search(ann.id, { q: 'x', cursor: c })).toEqual({ ok: false, error: 'bad-request', field: 'cursor' });
      }
    });

    it('чат в архиве (6.118): находится и сам, и его сообщения — с пометкой; у остального её нет', async () => {
      const [kept, usual] = [await chat(ann, 'Архивнаяслово', true), await chat(ann, 'Архивнаяслово живая', true)];
      for (const id of [kept, usual]) await say(ann, id, 'person', [text('слово архивнаяслово')]);
      await good(chats.setArchived(ann, kept, true));
      const { items } = await page(ann, { q: 'архивнаяслово' });
      expect(items).toHaveLength(4);
      for (const i of items) expect('archived' in i ? i.archived : undefined).toBe((i.kind === 'message' ? i.chatId : i.id) === kept ? true : undefined);
      expect((await page(ann, { kinds: ['chat'] } as BaseQuery)).items.find((i) => i.access && i.kind === 'chat' && i.id === kept)).toMatchObject({ archived: true });
    });

    it('заменённая пара (6.48) не находится, новая находится; место страницы на заменённом — отказ', async () => {
      const own = await chat(ann, 'Замена', true);
      const word = 'заміненеслово';
      const asked = await say(ann, own, 'person', [text(`${word} раз`)]);
      const refused = await say(ann, own, 'agent', [text(`${word} не принято`)]);
      expect(await ids(ann, { q: word })).toEqual([refused, asked]);
      const next = await good(chats.replaceLast(ann, own, {
        answerId: refused,
        edited: true,
        person: { role: 'person', parts: [text(`${word} два`)] },
        agent: { role: 'agent', status: 'done', parts: [text(`${word} принято`)] },
      }));
      expect((await ids(ann, { q: word })).sort()).toEqual([next.agent.id, next.person.id].sort());
      for (const id of [asked, refused]) expect(await base.search(ann.id, { q: word, cursor: `2m.${id}` })).toEqual({ ok: false, error: 'bad-request', field: 'cursor' });
    });

    it('не ищется: ответ, который пишется, рассуждения, инструменты, служебное, пересказ, чат уведомлений', async () => {
      const own = await chat(ann, 'Разное', true);
      const word = 'невидимкаслово';
      const partial = await say(ann, own, 'agent', [text(`${word} оборвано`)], 'error');
      const stopped = await say(ann, own, 'agent', [text(`${word} остановлено`)], 'stopped');
      const streaming = await say(ann, own, 'agent', [text(`${word} идёт`)], 'streaming');
      await say(ann, own, 'agent', [
        { type: 'reasoning', text: `${word} думаю` },
        { type: 'tool-call', id: 'c1', name: 'get_record', args: { ref: word } },
        { type: 'tool-result', callId: 'c1', isError: false, parts: [{ type: 'text', text: word }] },
        text('итог без него'),
      ]);
      await say(ann, own, 'system', [text(`${word} служебное`)]);
      await good(db.openMemory(journal, keys).putSummary(ann, own, { uptoSeq: 1, text: `${word} пересказ`, responder: { connectionId: null, provider: null, model: null } }));
      const home = await db.openNotifications(journal, keys).ensure(ann);
      expect(home).toBeDefined();
      const system = await admin.query<{ id: string }>(`SELECT t."id" FROM "thing" t WHERE t."system" AND t."kind" = 'chat' AND t."authorId" = $1`, [ann.id]);
      expect(system.rows).toHaveLength(1);
      await admin.query(
        `INSERT INTO "chat_message" ("chatId", "seq", "role", "status", "formatVersion", "sealed") SELECT $1, 9000, 'agent', 'done', "formatVersion", "sealed" FROM "chat_message" WHERE "id" = $2`,
        [system.rows[0]?.id, partial],
      );
      expect(await ids(ann, { q: word })).toEqual([stopped, partial]);
      await good(chats.updateMessage(ann, streaming, { status: 'done' }));
      expect((await ids(ann, { q: word }))[0]).toBe(streaming);
    });

    it('вперемешку с файлами по дате, без повторов и пропусков; одинаковое время — по id', async () => {
      const own = await chat(ann, 'смесьслово в названии', true);
      const made: string[] = [];
      for (let i = 0; i < 9; i += 1) {
        const id = i % 3 === 0 ? await file(ann, `f${i}.txt`, 'смесьслово', { chat: own }) : await say(ann, own, i % 3 === 1 ? 'person' : 'agent', [text(`смесьслово ${i}`)]);
        made.push(id);
        const at = i < 4 ? '2026-02-01T00:00:00.000001Z' : `2026-02-0${i}T00:00:00Z`;
        await when(id, at);
        await admin.query('UPDATE "thing" SET "createdAt" = $2 WHERE "id" = $1', [id, at]);
      }
      const want = [own, ...made.slice(4).reverse(), ...made.slice(0, 4).sort()];
      expect(await ids(ann, { q: 'смесьслово' })).toEqual(want);
      for (const limit of [1, 2, 4]) expect((await walk(ann, { q: 'смесьслово', limit })).got).toEqual(want);
      expect((await walk(ann, { q: 'смесьслово', limit: 2, types: ['message'] })).got).toEqual(want.filter((id) => made.indexOf(id) % 3 > 0));
    });

    it('отбор: type, автор и категория чата, дата сообщения; без слов и со служебным словом сообщений нет', async () => {
      const own = await chat(ann, 'Отбор', true);
      const old = await say(ann, own, 'person', [text('фільтрслово the старое')]);
      const fresh = await say(ann, own, 'person', [text('фільтрслово the новое')]);
      await when(old, '2026-03-05T12:00:00Z');
      const q = 'фільтрслово';
      expect(await ids(ann, { q, types: ['message'] })).toEqual([fresh, old]);
      expect(await ids(ann, { q, types: ['message', 'chat'] })).toEqual([fresh, old]);
      expect(await ids(ann, { q, types: ['chat'] })).toEqual([]);
      expect(await ids(ann, { q, subtypes: ['регламент'] })).toEqual([]);
      expect(await ids(ann, { q, author: 'me' })).toEqual([fresh, old]);
      expect(await ids(ann, { q, author: bob.id })).toEqual([]);
      expect(await ids(ann, { q, from: new Date('2026-03-05T12:00:00Z'), to: new Date('2026-03-06T00:00:00Z') })).toEqual([old]);
      expect(await ids(ann, { q, to: new Date('2026-03-05T12:00:00Z') })).toEqual([]);
      expect(await page(ann, { types: ['message'] })).toEqual({ items: [], next: null, personal: 'ok' });
      expect(await messages(ann, { q: 'the' })).toEqual([]);
      expect(await messages(ann, { q: '...' })).toEqual([]);
      await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [own, sales]);
      expect(await ids(master, { q, category: sales })).toEqual([]);
      await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") SELECT "id", $2 FROM "thing" WHERE "id" = $1', [await chat(master, 'x', true), sales]);
      const other = await chat(master, 'Чат Мастера', true);
      const inside = await say(master, other, 'person', [text(q)]);
      expect(await ids(master, { q, category: sales })).toEqual([]);
      await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [other, sales]);
      expect(await ids(master, { q, category: sales })).toEqual([inside]);
    });

    it('неличный чат: сообщения находит только владелец; выдали поимённо — находит и тот, кому выдали; Мастер и коллега — не находят', async () => {
      const work = await chat(bob, 'Рабочий', false);
      const id = await say(bob, work, 'person', [text('общеслово внутри')]);
      expect(await messages(bob, { q: 'общеслово' })).toEqual([expect.objectContaining({ messageId: id, title: 'Рабочий', chatId: work })]);
      for (const who of [master, ann, eve]) expect(await messages(who, { q: 'общеслово' })).toEqual([]);
      expect((await base.search(ann.id, { q: 'общеслово', cursor: `2m.${id}` })).ok).toBe(false);
      // Чат выдан поимённо (5.5): находится и по названию, и по словам (Т05.40).
      await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [work, ann.id]);
      expect((await page(ann, { q: 'Рабочий' })).items).toContainEqual(expect.objectContaining({ id: work, title: 'Рабочий', access: true }));
      expect(await messages(ann, { q: 'общеслово' })).toEqual([expect.objectContaining({ messageId: id, title: 'Рабочий', chatId: work })]);
      expect((await base.search(ann.id, { q: 'общеслово', cursor: `2m.${id}` })).ok).toBe(true);
      for (const who of [master, eve]) expect(await messages(who, { q: 'общеслово' })).toEqual([]);
    });

    it('заперто: личные сообщения не найдены, personal — locked, неличные находятся; отперли — всё на месте', async () => {
      const own = await chat(bob, 'Личный', true);
      const work = await chat(bob, 'Рабочий 2', false);
      const sealed = await say(bob, own, 'person', [text('запертослово')]);
      const open = await say(bob, work, 'person', [text('запертослово')]);
      docker('restart', container);
      for (let i = 0; i < 100; i += 1) {
        if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const locked = await page(bob, { q: 'запертослово' });
      expect([locked.items.map(idOf), locked.personal, locked.next]).toEqual([[open], 'locked', null]);
      expect((await keys.open(code, master)).ok).toBe(true);
      const again = await page(bob, { q: 'запертослово' });
      expect([again.items.map(idOf), again.personal]).toEqual([[open, sealed], 'ok']);
    });

    it('предел: не досмотрели — partial и next, старое и файл между ними приходят дальше по порядку', async () => {
      const work = await chat(eve, 'Архив', false);
      const own = await chat(eve, 'Свой', true);
      const [first, last] = [await say(eve, work, 'person', [text('архивслово начало')]), await say(eve, work, 'person', [text('архивслово конец')])];
      await when(first, '2020-01-01T00:00:00Z');
      const doc = await file(eve, 'doc.txt', 'архивслово', { chat: own });
      await admin.query('UPDATE "thing" SET "createdAt" = $2 WHERE "id" = $1', [doc, '2020-06-01T00:00:00Z']);
      await admin.query(
        `INSERT INTO "chat_message" ("chatId", "seq", "role", "status", "formatVersion", "parts", "createdAt")
         SELECT $1, 100 + n, 'agent', 'done', 1, '{"parts":[{"type":"text","text":"ничего"}]}', '2021-01-01T00:00:00Z'::timestamptz + n * interval '1 second' FROM generate_series(1, $2::int) n`,
        [work, CHAT_SEARCH_LIMITS.messages],
      );
      const { got, pages } = await walk(eve, { q: 'архивслово' });
      expect(got).toEqual([last, doc, first]);
      expect(pages.map((p) => [p.items.length, p.personal])).toEqual([[1, 'partial'], [2, 'ok']]);
      expect(pages[0]?.next).toMatch(/^2m\./);
    }, 60_000);

    it('поиск по сообщениям не пишется в журнал', async () => {
      await page(ann, { q: 'смесьслово' });
      expect(journal.records).toEqual([]);
    });
  });

  it('база не ответила вовремя — busy', async () => {
    await admin.query('BEGIN');
    await admin.query('LOCK TABLE "thing" IN ACCESS EXCLUSIVE MODE');
    const r = await base.search(master.id, { q: 'x' });
    await admin.query('ROLLBACK');
    expect(r).toEqual({ ok: false, error: 'busy' });
  }, 15_000);
});
