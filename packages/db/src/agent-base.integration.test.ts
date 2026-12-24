// Интеграционные тесты агента и базы (карточка 5.10; Т16.06, Т16.08, Т16.33, Т16.34, Т16.36, Т16.48; договор #272 7949171831)
// на настоящих PostgreSQL и OpenBao: предложение ничего не меняет, «да» выполняется с правами на момент ответа и ровно
// один раз, круг видящих шире показанного — отказ, личный файл остаётся личным. Нет docker — тест падает.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  PROPOSAL_LIMITS,
  openDatabase,
  type AgentBase,
  type AgentPlace,
  type AnswerResult,
  type Base,
  type Chats,
  type CopyBytes,
  type Database,
  type Files,
  type PersonalKeys,
  type Proposal,
  type Roles,
  type ThingTypes,
  type Things,
} from './index.js';
import { memoryJournal } from './memory-journal.test.js';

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

const OWN_DB = 'system_agent_base_test';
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

describe.skipIf(url === '')('агент и база на настоящих PostgreSQL и OpenBao', () => {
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
  let types: ThingTypes;
  let agent: AgentBase;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let bob: Person;
  let eve: Person;
  let sales = '';
  let retail = '';
  let secret = '';
  let seller = '';
  let work = '';
  let own = '';

  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(`отказ: ${r.error}`);
    return r.value;
  }
  async function person(email: string): Promise<Person> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }
  /** Проверенный файл в чате. */
  async function file(who: Person, chat: string, name: string, text: string | null = null, mime = 'text/plain'): Promise<string> {
    const t = await good(files.beginUpload(who, chat, name));
    const f = await good(files.register(who, t, { sizeBytes: 5, mime }));
    await files.pass(f.id);
    if (text !== null) await base.saveText(f.id, text, false, t.key);
    return f.id;
  }
  /** Новый ответ агента в чате: предложения живут под ним. */
  async function place(who: Person, chatId: string): Promise<AgentPlace> {
    const chat = await good(chats.getChat(who, chatId));
    const m = await good(chats.appendMessage(who, chatId, { role: 'agent', status: 'done', parts: [{ type: 'text', text: 'ответ' }] }));
    return { actor: who, agentId: chat.agentId, chatId, messageId: m.id };
  }
  const row = async (id: string) => (await admin.query('SELECT "type", "subtype", "visibility", "personalOrigin", "deletedAt" FROM "thing" WHERE "id" = $1', [id])).rows[0] as Record<string, unknown>;
  const categoriesOf = async (id: string): Promise<string[]> => (await admin.query<{ c: string }>('SELECT "categoryId"::text AS "c" FROM "thing_category" WHERE "thingId" = $1 ORDER BY 1', [id])).rows.map((r) => r.c);
  const actions = (): string[] => journal.records.map((r) => r.action);

  /** Байты копий: что скопировано и что убрано. */
  const blobs = new Set<string>();
  let copyAnswer: 'ok' | 'no-space' | 'missing' = 'ok';
  const bytes: CopyBytes = {
    async copy(source, id) {
      expect(source.key.length).toBe(32);
      if (copyAnswer === 'ok') blobs.add(id);
      return copyAnswer;
    },
    async drop(id) {
      blobs.delete(id);
    },
  };
  const yes = (who: Person, p: Proposal, chat = work, edit: { categoryIds?: unknown; visibility?: unknown } = {}): Promise<AnswerResult> => agent.answer(who, chat, p.id, { answer: 'yes', ...edit }, bytes);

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
    types = db.openThingTypes(journal);
    agent = db.openAgentBase(journal, keys);
    master = await person('master@example.invalid');
    bob = await person('bob@example.invalid');
    eve = await person('eve@example.invalid');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const created = await keys.create(master);
    if (!created.ok) throw new Error(created.error);
    code = created.code;
    sales = (await good(things.createCategory(master, { name: 'Продажі' }))).id;
    retail = (await good(things.createCategory(master, { name: 'Роздріб', parentId: sales }))).id;
    await good(things.createCategory(master, { name: 'Кадри' }));
    secret = (await good(things.createCategory(master, { name: 'Таємне', visibility: 'hidden' }))).id;
    // Боб видит «Продажі» с подкатегорией и вправе их присваивать; Ева в роли без прав.
    const role = await good(roles.createRole(master, { name: 'продавець' }));
    seller = role.id;
    await good(roles.changeRole(master, role.id, { rights: { assignCategories: true } }));
    await good(roles.setRoleAccess(master, role.id, { categoryIds: [sales], upload: ['file'] }));
    await good(roles.assignRole(master, bob.id, role.id));
    work = (await good(chats.createChat(bob, { title: 'робочий', personal: false }))).id;
    own = (await good(chats.createChat(bob, { title: 'особистий', personal: true }))).id;
  }, 120_000);
  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    // Часовой предел — на человека; тестам он мешал бы друг друга.
    await admin.query('DELETE FROM "agent_proposal"');
    journal.records.length = 0;
    blobs.clear();
    copyAnswer = 'ok';
  });

  it('список категорий: только видимые и доступные для присвоения, полным путём', async () => {
    const p = await place(bob, work);
    expect(await agent.categories(p)).toEqual({ items: [{ id: sales, path: 'Продажі' }, { id: retail, path: 'Продажі / Роздріб' }], more: false });
    const evesChat = (await good(chats.createChat(eve, { title: 'є', personal: false }))).id;
    expect(await agent.categories(await place(eve, evesChat))).toEqual({ items: [], more: false });
  });

  it('предложение ничего не меняет; «да» меняет категории и видимость, пишет журнал с агентом и местом; второй ответ — answered', async () => {
    const f = await file(bob, work, 'Звіт за квартал.txt');
    expect(await row(f)).toMatchObject({ type: 'document', subtype: 'report', visibility: 'hidden' });
    const at = await place(bob, work);
    journal.records.length = 0;
    const p = await good(agent.change(at, f, { add: [retail], visibility: 'public' }));
    expect(p).toMatchObject({
      kind: 'change',
      state: 'open',
      thing: { id: f, title: 'Звіт за квартал.txt', type: 'document', subtype: 'report' },
      categories: [{ id: retail, path: 'Продажі / Роздріб' }],
      categoriesNow: [],
      visibility: 'public',
      seenNow: { master: true, roles: [], people: 0, title: false },
      seenAfter: { master: true, roles: [{ id: seller, name: 'продавець', builtin: null }], people: 0, title: true },
      resultId: null,
    });
    expect([await categoriesOf(f), (await row(f))['visibility']]).toEqual([[], 'hidden']);
    expect(journal.records).toMatchObject([{ action: 'agent.proposed', person: { id: bob.id }, via: { kind: 'agent', id: at.agentId }, place: { chatId: work, messageId: at.messageId }, object: { type: 'thing', id: f } }]);
    expect(await agent.ofMessages(bob, [at.messageId])).toEqual(new Map([[at.messageId, [p]]]));
    expect(await agent.ofMessages(master, [at.messageId])).toEqual(new Map());

    journal.records.length = 0;
    expect(await yes(bob, p)).toMatchObject({ ok: true, value: { state: 'accepted', resultId: f } });
    expect([await categoriesOf(f), (await row(f))['visibility']]).toEqual([[retail], 'public']);
    expect(journal.records).toMatchObject([
      { action: 'thing.changed', person: { id: bob.id }, via: { kind: 'agent', id: at.agentId }, place: { chatId: work, messageId: at.messageId }, change: { proposal: { after: p.id } } },
    ]);
    expect(await yes(bob, p)).toMatchObject({ ok: false, error: 'answered', proposal: { state: 'accepted' } });
    expect(await agent.answer(bob, work, p.id, { answer: 'no' }, bytes)).toMatchObject({ ok: false, error: 'answered' });
  });

  it('таблица: у предложения агента чат, сообщение, агент и человек обязательны, у остальных источников — нет; чужой источник не принимается', async () => {
    const thingId = (await admin.query<{ id: string }>('SELECT "id" FROM "thing" LIMIT 1')).rows[0]?.id;
    const add = (source: string | null) =>
      admin.query(
        `INSERT INTO "agent_proposal" (${source === null ? '' : '"source", '}"kind", "thingId", "addCategoryIds", "removeCategoryIds", "shown", "expiresAt")
         VALUES (${source === null ? '' : `'${source}', `}'change', $1, '{}', '{}', '{}', now() + interval '1 day')`,
        [thingId],
      );
    // Источник не назван — это агент.
    for (const source of [null, 'agent', 'кто-то']) await expect(add(source), String(source)).rejects.toMatchObject({ code: '23514' });
    for (const source of ['person', 'system', 'revisor']) expect((await add(source)).rowCount, source).toBe(1);
  });

  it('десять «да» разом: выполняется одно', async () => {
    const f = await file(bob, own, 'знімок', null, 'image/png');
    const p = await good(agent.put(await place(bob, own), f, { categoryIds: [sales] }));
    const all = await Promise.all(Array.from({ length: 10 }, () => yes(bob, p, own)));
    expect(all.filter((r) => r.ok)).toHaveLength(1);
    for (const r of all) if (!r.ok) expect(r.error).toBe('answered');
    // Байты девяти лишних копий убраны.
    expect(blobs.size).toBe(1);
    expect((await admin.query('SELECT 1 FROM "agent_proposal" p JOIN "file" f ON f."id" = p."resultId"')).rowCount).toBe(1);
  });

  it('«нет» и истёкший срок: ничего не меняется, «нет» — в журнал', async () => {
    const f = await file(bob, work, 'a.txt');
    const at = await place(bob, work);
    const no = await good(agent.change(at, f, { add: [sales] }));
    journal.records.length = 0;
    expect(await agent.answer(bob, work, no.id, { answer: 'no' }, bytes)).toMatchObject({ ok: true, value: { state: 'declined', resultId: null } });
    expect(actions()).toEqual(['agent.declined']);
    const late = await good(agent.change(at, f, { add: [sales] }));
    await admin.query(`UPDATE "agent_proposal" SET "expiresAt" = now() - interval '1 second' WHERE "id" = $1`, [late.id]);
    expect(await yes(bob, late)).toMatchObject({ ok: false, error: 'expired', proposal: { state: 'expired' } });
    expect(await agent.answer(bob, work, late.id, { answer: 'no' }, bytes)).toMatchObject({ ok: false, error: 'expired' });
    expect(await categoriesOf(f)).toEqual([]);
  });

  it('ответ заменён (6.48): неотвеченное предложение под ним истекает, отвеченное остаётся как было, новое — предлагается', async () => {
    const chat = (await good(chats.createChat(bob, { title: 'заміна', personal: false }))).id;
    const say = { role: 'person', parts: [{ type: 'text', text: 'в базу' }] };
    const [f1, g1] = [await file(bob, chat, 'a.txt'), await file(bob, chat, 'b.txt')];
    await good(chats.appendMessage(bob, chat, say));
    const old = await place(bob, chat);
    const [open, done] = [await good(agent.change(old, f1, { add: [sales] })), await good(agent.change(old, g1, { add: [sales] }))];
    expect(await yes(bob, done, chat)).toMatchObject({ ok: true });
    const next = await good(chats.replaceLast(bob, chat, { answerId: old.messageId, edited: false, person: say, agent: { role: 'agent', status: 'streaming', parts: [] } }));
    expect(await yes(bob, open, chat)).toMatchObject({ ok: false, error: 'expired' });
    expect(await yes(bob, done, chat)).toMatchObject({ ok: false, error: 'answered' });
    expect(await categoriesOf(f1)).toEqual([]);
    const again = await good(agent.change({ ...old, messageId: next.agent.id }, f1, { add: [sales] }));
    expect(await yes(bob, again, chat)).toMatchObject({ ok: true });
  });

  it('отвечает только тот, для кого работал агент, и только в своём чате: остальным предложения нет', async () => {
    const f = await file(bob, work, 'a.txt');
    const p = await good(agent.change(await place(bob, work), f, { add: [sales] }));
    for (const [who, chat] of [[eve, work], [master, work], [bob, own]] as const) expect(await yes(who, p, chat)).toEqual({ ok: false, error: 'not-found' });
    expect(await agent.answer(bob, work, 'не-uuid', { answer: 'yes' }, bytes)).toEqual({ ok: false, error: 'not-found' });
    expect(await categoriesOf(f)).toEqual([]);
  });

  it('личный файл: «да» кладёт рабочую копию, оригинал остаётся личным; имя и подтип — у копии; нет места или байтов — предложение живо', async () => {
    const f = await file(bob, own, 'Регламент складу.txt', 'перший рядок');
    const at = await place(bob, own);
    const p = await good(agent.put(at, f, { categoryIds: [sales] }));
    expect(p).toMatchObject({ kind: 'put', thing: { id: f, title: 'Регламент складу.txt', subtype: 'regulation' }, categoriesNow: [], visibility: 'hidden', seenNow: { master: false, roles: [] }, seenAfter: { master: true, roles: [{ id: seller }] } });
    // Имя личного файла не попадает ни в журнал, ни в таблицу предложений.
    expect(JSON.stringify(journal.records)).not.toContain('Регламент');
    expect(JSON.stringify((await admin.query('SELECT * FROM "agent_proposal"')).rows)).not.toContain('Регламент');
    journal.records.length = 0;
    const r = await yes(bob, p, own);
    if (!r.ok) throw new Error(r.error);
    const copy = r.value.resultId ?? '';
    expect(copy).not.toBe(f);
    expect([...blobs]).toEqual([copy]);
    expect(await row(copy)).toMatchObject({ type: 'document', subtype: 'regulation', visibility: 'hidden', personalOrigin: false });
    expect(await categoriesOf(copy)).toEqual([sales]);
    expect((await admin.query('SELECT "source", "state", "chatId", "sealedKey", "nameSealed", "sizeBytes"::int AS "size" FROM "file" WHERE "id" = $1', [copy])).rows).toEqual([{ source: 'chat-upload', state: 'ready', chatId: null, sealedKey: null, nameSealed: null, size: 5 }]);
    expect(await row(f)).toMatchObject({ personalOrigin: true, subtype: null, deletedAt: null });
    expect(journal.records).toMatchObject([{ action: 'file.uploaded', via: { kind: 'agent', id: at.agentId }, place: { chatId: own }, object: { type: 'thing', id: copy }, change: { proposal: { after: p.id } } }]);

    const again = await good(agent.put(at, f, { categoryIds: [sales] }));
    copyAnswer = 'no-space';
    expect(await yes(bob, again, own)).toEqual({ ok: false, error: 'no-space' });
    copyAnswer = 'missing';
    expect(await yes(bob, again, own)).toEqual({ ok: false, error: 'missing' });
    // Места не было — предложение живо, «да» можно повторить.
    copyAnswer = 'ok';
    expect(await yes(bob, again, own)).toMatchObject({ ok: true });
  });

  it('Т07.57: у личного скилла «кто видит» Мастера не называет, открыли — называет; у неличного скилла и у файла с видимостью «личное» — как раньше', async () => {
    const skills = db.openSkills(journal);
    // Личное агент видит только из личного чата.
    const at = await place(bob, own);
    const seen = async (id: string, visibility: string) => {
      const p = await good(agent.change(at, id, { visibility }));
      return [p.seenNow.master, p.seenAfter.master];
    };
    const mine = await good(skills.create(bob, { title: 'Мій стиль', text: 'Крок перший', categoryIds: [sales], visibility: 'personal' }));
    expect(await seen(mine.id, 'hidden')).toEqual([false, true]);
    const shared = await good(skills.create(bob, { title: 'Спільний стиль', text: 'Крок перший', categoryIds: [sales], visibility: 'hidden' }));
    expect(await seen(shared.id, 'public')).toEqual([true, true]);
    const f = await file(bob, work, 'Чернетка.txt');
    await good(things.update(bob, f, { visibility: 'personal' }));
    expect(await seen(f, 'hidden')).toEqual([true, true]);
  });

  it('личное из личного чата в рабочем чате агенту не видно', async () => {
    const f = await file(bob, own, 'таємниця.txt', 'секрет');
    const at = await place(bob, work);
    expect(await agent.thing(at, f)).toBe(null);
    expect(await agent.about(bob, work, f)).toBe(null);
    expect(await agent.put(at, f, {})).toEqual({ ok: false, error: 'not-found' });
    expect(await agent.about(bob, own, f)).toMatchObject({ id: f, title: 'таємниця.txt' });
    expect(await agent.thing(await place(bob, own), f)).toMatchObject({ personal: true, text: 'секрет', more: false });
  });

  it('текст документа, разобранный прежним видом, агент не получает, пока его не разобрали заново (5.20)', async () => {
    const f = await file(bob, work, 'таблица.xlsx', 'колонки', 'application/zip');
    const at = await place(bob, work);
    expect(await agent.thing(at, f)).toMatchObject({ text: 'колонки' });
    await admin.query('UPDATE "file_text" SET "view" = 1 WHERE "id" = $1', [f]);
    expect(await agent.thing(at, f)).toMatchObject({ id: f, text: null, more: false });
  });

  it('чужое, скрытое, удалённое, непроверенное и несуществующее — одинаковый отказ', async () => {
    const at = await place(bob, work);
    const foreign = (await good(things.create(master, { kind: 'record', title: 'чужа', categoryIds: [secret] }))).id;
    const gone = await file(bob, work, 'gone.txt');
    await good(files.remove(bob, gone));
    const t = await good(files.beginUpload(bob, work, 'new.txt'));
    const checking = (await good(files.register(bob, t, { sizeBytes: 5, mime: 'text/plain' }))).id;
    for (const id of [foreign, gone, checking, '00000000-0000-4000-8000-000000000000', 'щось']) {
      expect(await agent.thing(at, id)).toBe(null);
      expect(await agent.change(at, id, { add: [sales] })).toEqual({ ok: false, error: 'not-found' });
      expect(await agent.put(at, id, {})).toEqual({ ok: false, error: 'not-found' });
      expect(await agent.setType(at, id, 'document', undefined)).toEqual({ ok: false, error: 'not-found' });
      expect(await agent.about(bob, work, id)).toBe(null);
    }
    expect((await admin.query('SELECT 1 FROM "agent_proposal"')).rowCount).toBe(0);
  });

  it('права: невидимая категория — нет такой; своя вещь без права на категорию, чужая открытая — отказ, предложения нет', async () => {
    const at = await place(bob, work);
    const f = await file(bob, work, 'a.txt');
    expect(await agent.change(at, f, { add: [secret] })).toEqual({ ok: false, error: 'bad-category' });
    expect(await agent.change(at, f, { add: ['00000000-0000-4000-8000-000000000000'] })).toEqual({ ok: false, error: 'bad-category' });
    expect(await agent.change(at, f, { remove: [sales] })).toEqual({ ok: false, error: 'bad-category' });
    expect(await agent.change(at, f, { visibility: 'усім' })).toEqual({ ok: false, error: 'bad-visibility' });
    expect(await agent.change(at, f, {})).toEqual({ ok: false, error: 'nothing' });
    // Ева вещь видит, но не меняет.
    await good(things.share(bob, f, eve.id));
    const evesChat = (await good(chats.createChat(eve, { title: 'є', personal: false }))).id;
    const eves = await place(eve, evesChat);
    expect(await agent.thing(eves, f)).toMatchObject({ id: f });
    expect(await agent.change(eves, f, { visibility: 'public' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await agent.setType(eves, f, 'file', undefined)).toEqual({ ok: false, error: 'forbidden' });
    // Роль Евы не грузит в базу: свой личный файл туда не положить.
    const evesOwn = (await good(chats.createChat(eve, { title: 'о', personal: true }))).id;
    const mine = await file(eve, evesOwn, 'моє.txt');
    expect(await agent.put(await place(eve, evesOwn), mine, {})).toEqual({ ok: false, error: 'upload-forbidden' });
  });

  it('права сменились, пока карточка ждала: круг шире показанного — changed, карточка обновлена, следующее «да» выполняется', async () => {
    const f = await file(bob, work, 'a.txt');
    const at = await place(bob, work);
    const p = await good(agent.change(at, f, { add: [sales], visibility: 'hidden' }));
    const extra = await good(roles.createRole(master, { name: 'стажер' }));
    await good(roles.setRoleAccess(master, extra.id, { categoryIds: [sales] }));
    journal.records.length = 0;
    const r = await yes(bob, p);
    expect(r).toMatchObject({ ok: false, error: 'changed', proposal: { state: 'open' } });
    if (r.ok || !r.proposal) throw new Error('нет карточки');
    expect(r.proposal.seenAfter.roles.map((x) => x.id).sort()).toEqual([seller, extra.id].sort());
    expect([await categoriesOf(f), journal.records]).toEqual([[], []]);
    // Круг стал уже — это не мешает.
    await good(roles.setRoleAccess(master, extra.id, { categoryIds: [] }));
    expect(await yes(bob, p)).toMatchObject({ ok: true });
    expect(await categoriesOf(f)).toEqual([sales]);
  });

  it('право на категорию забрали, вещь удалили — «да» не выполняется', async () => {
    const f = await file(bob, work, 'a.txt');
    const at = await place(bob, work);
    const p = await good(agent.change(at, f, { add: [sales] }));
    await good(roles.changeRole(master, seller, { rights: { assignCategories: false } }));
    const r = await yes(bob, p);
    await good(roles.changeRole(master, seller, { rights: { assignCategories: true } }));
    expect(r).toMatchObject({ ok: false });
    expect(r.ok ? '' : r.error).toMatch(/^(forbidden|bad-category)$/);
    expect(await categoriesOf(f)).toEqual([]);
    await good(files.remove(bob, f));
    expect(await yes(bob, p)).toEqual({ ok: false, error: 'not-found' });
  });

  it('правка перед «да»: уже — сразу, шире — сначала показать', async () => {
    const at = await place(bob, work);
    const a = await file(bob, work, 'a.txt');
    const p = await good(agent.change(at, a, { add: [sales], visibility: 'hidden' }));
    expect(await yes(bob, p, work, { categoryIds: [] })).toMatchObject({ ok: true, value: { categories: [], visibility: 'hidden' } });
    expect(await categoriesOf(a)).toEqual([]);
    const b = await file(bob, work, 'b.txt');
    const q = await good(agent.change(at, b, { add: [sales], visibility: 'hidden' }));
    const wider = await yes(bob, q, work, { visibility: 'public' });
    expect(wider).toMatchObject({ ok: false, error: 'changed', proposal: { visibility: 'public', seenAfter: { title: true } } });
    expect((await row(b))['visibility']).toBe('hidden');
    expect(await yes(bob, q)).toMatchObject({ ok: true });
    expect(await row(b)).toMatchObject({ visibility: 'public' });
    expect(await yes(bob, q, work, { categoryIds: 'не список' })).toMatchObject({ ok: false, error: 'answered' });
  });

  it('пределы: три в ответе, двадцать неотвеченных в чате, тридцать в час', async () => {
    const f = await file(bob, work, 'a.txt');
    const offer = async (at: AgentPlace) => agent.change(at, f, { add: [sales] });
    const first = await place(bob, work);
    for (let i = 0; i < PROPOSAL_LIMITS.perAnswer; i += 1) expect((await offer(first)).ok).toBe(true);
    expect(await offer(first)).toEqual({ ok: false, error: 'too-many' });
    // Пачка разом предела не обходит.
    const second = await place(bob, work);
    expect((await Promise.all(Array.from({ length: 8 }, () => offer(second)))).filter((r) => r.ok)).toHaveLength(PROPOSAL_LIMITS.perAnswer);
    const made = async (): Promise<number> => (await admin.query('SELECT 1 FROM "agent_proposal"')).rowCount ?? 0;
    while ((await made()) < PROPOSAL_LIMITS.openPerChat) expect((await offer(await place(bob, work))).ok).toBe(true);
    expect(await offer(await place(bob, work))).toEqual({ ok: false, error: 'too-many' });
    await admin.query(`UPDATE "agent_proposal" SET "state" = 'declined', "answeredAt" = now()`);
    while ((await made()) < PROPOSAL_LIMITS.perHour) expect((await offer(await place(bob, work))).ok).toBe(true);
    await admin.query(`UPDATE "agent_proposal" SET "state" = 'declined', "answeredAt" = now() WHERE "state" = 'open'`);
    expect(await offer(await place(bob, work))).toEqual({ ok: false, error: 'too-many' });
    await admin.query(`UPDATE "agent_proposal" SET "createdAt" = now() - interval '61 minutes'`);
    expect((await offer(await place(bob, work))).ok).toBe(true);
  }, 30_000);

  it('тип по просьбе: сразу, доступ прежний, в журнал — было и стало; неизвестный — отказ; у личного не ставится', async () => {
    const f = await file(bob, work, 'скан.txt');
    const at = await place(bob, work);
    const before = await row(f);
    journal.records.length = 0;
    expect(await agent.setType(at, f, 'document', 'book')).toEqual({ ok: true });
    expect(await row(f)).toEqual({ ...before, type: 'document', subtype: 'book' });
    expect(journal.records).toMatchObject([{ action: 'thing.changed', via: { kind: 'agent' }, change: { subtype: { before: null, after: 'book' } } }]);
    // То же ещё раз — без записи.
    expect(await agent.setType(at, f, 'document', 'book')).toEqual({ ok: true });
    expect(journal.records).toHaveLength(1);
    for (const [type, subtype] of [['вірш', undefined], ['document', 'роман'], ['image', 'book'], [undefined, undefined]]) expect(await agent.setType(at, f, type, subtype)).toEqual({ ok: false, error: 'unknown-type' });
    const p = await file(bob, own, 'Звіт.txt');
    expect(await agent.setType(await place(bob, own), p, 'document', 'book')).toEqual({ ok: false, error: 'forbidden' });
    // Подтип личного файла считается по имени только для автора и в базе не хранится.
    expect((await good(base.card(bob.id, p))).subtype).toBe('report');
    expect(await row(p)).toMatchObject({ type: 'document', subtype: null });
  });

  it('конец запроса: последние предложения и документы чата без подтипа, которые человек вправе менять', async () => {
    const chat = (await good(chats.createChat(bob, { title: 'ще', personal: false }))).id;
    const f = await file(bob, chat, 'скан.txt');
    await file(bob, chat, 'звіт.txt');
    await file(bob, chat, 'фото', null, 'image/png');
    const p = await good(agent.change(await place(bob, chat), f, { add: [sales] }));
    expect(await agent.context(bob, chat)).toEqual({ proposals: [p], untyped: [{ id: f, title: 'скан.txt' }] });
    expect(await agent.context(eve, chat)).toEqual({ proposals: [], untyped: [] });
  });

  it('первая строка текста даёт подтип, если имя молчит; старые файлы типизируются один раз', async () => {
    const f = await file(bob, work, 'скан.txt', 'Процедура закупівлі\nдалі');
    expect(await row(f)).toMatchObject({ type: 'document', subtype: 'procedure' });
    // Файл до 5.10: тип — вид, отметки нет.
    const old = await file(bob, work, 'Книга.txt');
    const personal = await file(bob, own, 'Книга.txt');
    await admin.query(`UPDATE "thing" SET "type" = 'file', "subtype" = NULL WHERE "id" = ANY($1)`, [[old, personal]]);
    await admin.query('UPDATE "file" SET "typedAt" = NULL WHERE "id" = ANY($1)', [[old, personal]]);
    expect(await files.typeOld()).toBe(2);
    expect(await row(old)).toMatchObject({ type: 'document', subtype: 'book' });
    expect(await row(personal)).toMatchObject({ type: 'document', subtype: null });
    expect(await files.typeOld()).toBe(0);
  });

  it('подтипы: читают все, добавляет и переименовывает Мастер; занятое, пустое и лишнее — отказ', async () => {
    expect((await types.subtypes()).map((s) => s.code)).toEqual(['report', 'regulation', 'procedure', 'book', 'article']);
    expect(await types.add(bob, { en: 'Act', uk: 'Акт' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await types.add(master, { en: 'Act' })).toEqual({ ok: false, error: 'bad-name', field: 'uk' });
    expect(await types.add(master, { en: ' ', uk: 'Акт' })).toEqual({ ok: false, error: 'bad-name', field: 'en' });
    expect(await types.add(master, { en: 'REPORT', uk: 'Акт' })).toEqual({ ok: false, error: 'name-taken' });
    const act = await good(types.add(master, { en: ' Act ', uk: 'Акт робіт' }));
    expect(act).toMatchObject({ names: { en: 'Act', uk: 'Акт робіт' }, builtin: false });
    const f = await file(bob, work, 'акт робіт 5.txt');
    expect((await row(f))['subtype']).toBe(act.code);
    expect(await good(types.rename(master, act.code, { uk: 'Акт' }))).toMatchObject({ code: act.code, names: { en: 'Act', uk: 'Акт' } });
    expect(await types.rename(master, act.code, { en: 'Book' })).toEqual({ ok: false, error: 'name-taken' });
    expect(await types.rename(master, 'немає', { en: 'X' })).toEqual({ ok: false, error: 'not-found' });
    expect(await types.rename(bob, act.code, { en: 'X' })).toEqual({ ok: false, error: 'forbidden' });
    expect(actions().filter((a) => a.startsWith('subtype.'))).toEqual(['subtype.created', 'subtype.changed']);
    // Две одинаковые правки разом — одна.
    const twice = await Promise.all([types.add(master, { en: 'Memo', uk: 'Мемо' }), types.add(master, { en: 'Memo', uk: 'Мемо' })]);
    expect(twice.filter((r) => r.ok)).toHaveLength(1);
    for (let i = (await types.subtypes()).length; i < 50; i += 1) await good(types.add(master, { en: `T${i}`, uk: `Т${i}` }));
    expect(await types.add(master, { en: 'More', uk: 'Ще' })).toEqual({ ok: false, error: 'too-many' });
  });

  it('хранилище заперто: личного для агента нет, «да» на личный файл — ошибка хранилища; отперли — выполняется', async () => {
    const f = await file(bob, own, 'Звіт.txt');
    const at = await place(bob, own);
    const p = await good(agent.put(at, f, { categoryIds: [sales] }));
    docker('restart', container);
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(await agent.about(bob, own, f)).toBe(null);
    await expect(yes(bob, p, own)).rejects.toMatchObject({ code: 'PERSONAL_CLOSED' });
    // Карточка остаётся, имени в ней нет.
    expect((await agent.ofMessages(bob, [at.messageId])).get(at.messageId)).toMatchObject([{ id: p.id, state: 'open', thing: { id: f, title: 'file' } }]);
    expect(await keys.open(code, master)).toMatchObject({ ok: true });
    expect(await yes(bob, p, own)).toMatchObject({ ok: true });
  }, 60_000);

  it('журнал недоступен — ни предложения, ни изменения, ни чтения', async () => {
    const f = await file(bob, work, 'a.txt');
    const at = await place(bob, work);
    const p = await good(agent.change(at, f, { add: [sales] }));
    journal.down = true;
    try {
      await expect(agent.change(at, f, { add: [retail] })).rejects.toThrow();
      await expect(yes(bob, p)).rejects.toThrow();
      await expect(agent.thing(at, f)).rejects.toThrow();
      await expect(agent.setType(at, f, 'file', undefined)).rejects.toThrow();
    } finally {
      journal.down = false;
    }
    expect((await admin.query('SELECT "state" FROM "agent_proposal"')).rows).toEqual([{ state: 'open' }]);
    expect([await categoriesOf(f), await row(f)]).toMatchObject([[], { type: 'document' }]);
  });
});
