// Интеграционные тесты личного чата (карточка 5.15; Т05.27, Т11.36, Т08.22, Т08.30; договор #290 7960013098 и
// решение тимлида там же) на настоящих PostgreSQL и OpenBao: открытие только с подтверждением, круг, шифрование, возврат,
// файлы вместе с историей. Нет docker — тест падает.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  openDatabase, PersonalClosedError, SEALED_CHAT_TITLE,
  type AccessRequests, type Base, type Chats, type CodeRuns, type Database, type Files, type Memory, type MemoryReader, type OpeningHistory, type OpeningNotice, type PersonalChatResult, type PersonalChats, type PersonalKeys,
  type Roles, type StoredFile, type Tasks, type ThingPropertiesStore, type Things,
} from './index.js';
import { openPlaces } from './chats.js';
import { FILE_LIMITS } from './files.js';
import { CLOSED_FIELD } from './task-view.js';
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

const OWN_DB = 'system_personal_chats_test';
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

const WORDS = 'тайная вечеря поставщиков';
const TITLE = 'Отпуск в горах';

describe.skipIf(url === '')('личный чат на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let chats: Chats;
  let things: Things;
  let properties: ThingPropertiesStore;
  let roles: Roles;
  let requests: AccessRequests;
  let memory: Memory;
  let files: Files;
  let base: Base;
  let personal: PersonalChats;
  let tasks: Tasks;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let ann: Person;
  let bob: Person;
  let kim: Person;
  let chat = '';

  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }
  async function person(email: string): Promise<Person> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }
  async function newChat(owner: Person = ann, isPersonal = true, title = TITLE): Promise<string> {
    const id = (await good(chats.createChat(owner, { title, personal: isPersonal }))).id;
    await good(chats.appendMessage(owner, id, { role: 'person', parts: [{ type: 'text', text: WORDS }] }));
    await good(chats.appendMessage(owner, id, { role: 'agent', parts: [{ type: 'text', text: 'понял' }] }));
    return id;
  }
  async function upload(chatId: string, name = 'смета.txt', who: Person = ann): Promise<StoredFile> {
    const t = await good(files.beginUpload(who, chatId, name));
    const f = await good(files.register(who, t, { sizeBytes: 12, mime: 'text/plain' }));
    await files.pass(f.id);
    return f;
  }
  function asked(r: PersonalChatResult<unknown>): OpeningNotice {
    if (r === null || r.ok || r.error !== 'confirm-required') throw new Error(`ждали предупреждение: ${JSON.stringify(r)}`);
    return r.notice;
  }
  const done = <T>(r: PersonalChatResult<T>): T => {
    if (r === null || !r.ok) throw new Error(JSON.stringify(r));
    return r.value;
  };
  /** Открыть с подтверждением; «публичное» — ещё и с выбором, всю переписку или только новое. */
  async function open(id: string, visibility: 'public' | 'hidden', who: Person = ann, history: OpeningHistory | undefined = visibility === 'public' ? 'all' : undefined) {
    const { confirm } = asked(await personal.setVisibility(who, id, visibility, undefined, history));
    return done(await personal.setVisibility(who, id, visibility, confirm, history));
  }
  async function shareWith(id: string, who: Person): Promise<void> {
    const { confirm } = asked(await personal.share(ann, id, who.id, undefined));
    done(await personal.share(ann, id, who.id, confirm));
  }
  /** Что человек читает: первое сообщение, пусто или отказ. Правило то же, что у адресов чата. */
  async function reads(who: Person, id: string): Promise<string> {
    if (!(await chats.transcriptOpen(who, [id])).has(id)) return 'not-found';
    const r = await chats.readMessages(who, id);
    if (!r.ok) return r.error;
    const p = r.value.messages.find((m) => m.seq === 1)?.parts[0];
    return p?.type === 'text' ? p.text : 'пусто';
  }
  /** Вещь без содержимого: здесь важны только вид и видимость. */
  async function bare(author: Person, kind: string, visibility: string, personalOrigin = false): Promise<string> {
    const r = await admin.query<{ id: string }>(
      `INSERT INTO "thing" ("kind", "title", "authorId", "type", "visibility", "personalOrigin") VALUES ($1, 'вещь', $2, 'note', $3, $4) RETURNING "id"`,
      [kind, author.id, visibility, personalOrigin],
    );
    return r.rows[0]?.id ?? '';
  }
  const seesThing = async (who: Person, id: string): Promise<string> => {
    const r = await things.get(who, id);
    return r.ok ? r.value.title : r.error;
  };
  const row = async (id: string) =>
    (await admin.query<{ title: string; visibility: string; personalOrigin: boolean }>('SELECT "title", "visibility", "personalOrigin" FROM "thing" WHERE "id" = $1', [id])).rows[0];
  const actions = (): string[] => journal.records.map((r) => r.action);
  async function role(name: string, categoryIds: string[], ...people: Person[]): Promise<string> {
    const r = await good(roles.createRole(master, { name }));
    await good(roles.setRoleAccess(master, r.id, { categoryIds }));
    for (const p of people) await good(roles.assignRole(master, p.id, r.id));
    return r.id;
  }
  const waitKeys = async (): Promise<void> => {
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('OpenBao не поднялся за 20 с');
  };

  beforeAll(async () => {
    const port = await freePort();
    address = `http://127.0.0.1:${port}`;
    container = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${keysConfig()}`, '--memory', '128m', '--memory-swap', '128m', keysImage(), 'server');
    await waitKeys();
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
    properties = db.openThingProperties(journal, keys);
    roles = db.openRoles(journal);
    requests = db.openAccessRequests(journal);
    memory = db.openMemory(journal, keys);
    files = db.openFiles(journal, keys);
    base = db.openBase(keys);
    personal = db.openPersonalChats(journal, keys);
    tasks = db.openTasks(journal, keys);
    [master, ann, bob, kim] = [await person('master@example.invalid'), await person('ann@example.invalid'), await person('bob@example.invalid'), await person('kim@example.invalid')];
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const created = await keys.create(master);
    if (!created.ok) throw new Error(created.error);
    code = created.code;
  }, 120_000);
  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    journal.down = false;
    chat = await newChat();
    journal.records.length = 0;
  });

  const say = async (id: string, text: string, who: Person = ann): Promise<string> => (await good(chats.appendMessage(who, id, { role: 'person', parts: [{ type: 'text', text }] }))).id;
  /** Номера сообщений, которые человек получает; нет доступа — отказ. */
  async function seqs(who: Person, id: string): Promise<number[] | string> {
    if (!(await chats.transcriptOpen(who, [id])).has(id)) return 'not-found';
    const r = await chats.readMessages(who, id);
    return r.ok ? r.value.messages.map((m) => m.seq).reverse() : r.error;
  }
  async function work(chatId: string, name?: string): Promise<StoredFile> {
    const f = await upload(chatId, name);
    await good(files.answerOrigin(ann, [f.id], 'work'));
    return f;
  }

  it('«публичное» без подтверждения ничего не меняет и говорит, что откроется; с ним историю с первого сообщения читают все', async () => {
    await upload(chat);
    await work(chat);
    journal.records.length = 0;
    const notice = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'));
    expect(notice).toMatchObject({ visibility: 'public', history: 'all', messages: 2, files: 1, personalFiles: 1, named: [], seenAfter: { master: true, everyone: true, title: true, people: 0, roles: [] } });
    expect(await row(chat)).toEqual({ title: SEALED_CHAT_TITLE, visibility: 'hidden', personalOrigin: true });
    expect([await reads(bob, chat), await reads(master, chat), actions()]).toEqual(['not-found', 'not-found', []]);
    // Подтверждение от другой видимости, другого чата и выдуманное не подходят.
    const hidden = asked(await personal.setVisibility(ann, chat, 'hidden', undefined));
    for (const bad of [hidden.confirm, 'да', true, 7]) expect(asked(await personal.setVisibility(ann, chat, 'public', bad, 'all')).confirm).toBe(notice.confirm);
    const other = await newChat();
    asked(await personal.setVisibility(ann, other, 'public', notice.confirm, 'all'));
    journal.records.length = 0;

    const opened = done(await personal.setVisibility(ann, chat, 'public', notice.confirm, 'all'));
    expect(opened).toMatchObject({ change: 'wider', before: { master: false, everyone: false }, after: notice.seenAfter });
    for (const who of [ann, bob, kim, master]) expect([await reads(who, chat), await seesThing(who, chat)]).toEqual([WORDS, TITLE]);
    expect(journal.records).toEqual([
      {
        action: 'chat.shared',
        person: { id: ann.id, label: ann.email },
        object: { type: 'thing', id: chat },
        change: { visibility: { before: 'personal', after: 'public' }, history: { after: 'all' }, hide: { after: 'read' }, messages: { after: 2 }, files: { after: 1 } },
      },
    ]);
    // Дальше «скрытое» и «поделиться» — обычной правкой, а снова «публичное» — опять с выбором.
    expect(await personal.setVisibility(ann, chat, 'hidden', undefined)).toBeNull();
    expect((await good(properties.update(ann, chat, { visibility: 'hidden' }))).circle.change).toBe('narrower');
    expect([await reads(bob, chat), await reads(master, chat)]).toEqual(['not-found', WORDS]);
    expect(await personal.share(ann, chat, bob.id, undefined)).toBeNull();
    await good(things.share(ann, chat, bob.id));
    expect(await reads(bob, chat)).toBe(WORDS);
    expect(await things.update(ann, chat, { visibility: 'public' })).toEqual({ ok: false, error: 'forbidden' });
    expect(asked(await personal.setVisibility(ann, chat, 'public', undefined))).toMatchObject({ history: null, confirm: null });
  });

  it('«публичное» требует выбора: без него подтвердить нечем, подтверждение одного варианта не годится для другого (Т05.34)', async () => {
    const none = asked(await personal.setVisibility(ann, chat, 'public', undefined));
    expect(none).toMatchObject({ history: null, confirm: null, messages: 2, seenAfter: { master: true, everyone: true } });
    const all = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'));
    const fresh = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'new'));
    expect([all.messages, fresh.messages, all.confirm === fresh.confirm]).toEqual([2, 0, false]);
    for (const [given, history] of [[all.confirm, undefined], [null, undefined], [all.confirm, 'new'], [fresh.confirm, 'all']] as const) {
      asked(await personal.setVisibility(ann, chat, 'public', given, history));
    }
    expect([await reads(bob, chat), actions()]).toEqual(['not-found', []]);
  });

  it('«только новое»: прежнего не получает никто, и Мастер; границу соблюдают лента, окна, сообщение и место в журнале (Т05.34, Т05.35)', async () => {
    const old = (await good(chats.readMessages(ann, chat))).messages.map((m) => m.id);
    await open(chat, 'public', ann, 'new');
    expect(journal.records.at(-1)?.change).toMatchObject({ history: { after: 'new' }, messages: { after: 0 } });
    expect([await seqs(bob, chat), await seqs(master, chat), await seqs(ann, chat)]).toEqual([[], [], [1, 2]]);
    const fresh = [await say(chat, 'три'), await say(chat, 'четыре'), await say(chat, 'пять')];
    for (const who of [bob, master]) {
      expect(await seqs(who, chat)).toEqual([3, 4, 5]);
      const page = async (o: Parameters<Chats['readMessages']>[2]) => {
        const r = await good(chats.readMessages(who, chat, o));
        return [r.messages.map((m) => m.seq), r.nextBefore, r.nextAfter];
      };
      expect(await page({ limit: 2 })).toEqual([[5, 4], 4, undefined]);
      expect(await page({ limit: 2, before: 4 })).toEqual([[3], null, undefined]);
      expect(await page({ before: 3 })).toEqual([[], null, undefined]);
      expect(await page({ after: 0 })).toEqual([[5, 4, 3], null, null]);
      expect(await page({ around: fresh[0] as string })).toEqual([[5, 4, 3], null, null]);
      for (const id of old) {
        expect(await chats.readMessages(who, chat, { around: id })).toEqual({ ok: false, error: 'not-found' });
        expect(await chats.getMessage(who, chat, id)).toEqual({ ok: false, error: 'not-found' });
      }
      expect((await chats.getMessage(who, chat, fresh[0] as string)).ok).toBe(true);
    }
    const places = [{ chatId: chat, messageId: null }, ...[...old, ...fresh].map((messageId) => ({ chatId: chat, messageId }))];
    const pool = new pg.Pool({ connectionString: ownUrl() });
    expect(await openPlaces(pool, master.id, places)).toEqual(new Set([chat, ...fresh]));
    expect((await openPlaces(pool, ann.id, places)).size).toBe(6);
    await pool.end();
    // Поделились поимённо уже после выбора — прежнее не открывается; видимость «скрытое» его тоже не открывает.
    await good(things.share(ann, chat, kim.id));
    await good(properties.update(ann, chat, { visibility: 'hidden' }));
    expect([await seqs(kim, chat), await seqs(master, chat), await seqs(bob, chat)]).toEqual([[3, 4, 5], [3, 4, 5], 'not-found']);
    expect((await good(chats.getChat(ann, chat))).openFrom).toBe(3);
  });

  it('ждущее сообщение (6.63) при открытии чата остаётся ждать шифротекстом: видит его только автор, а ушло — читают и остальные', async () => {
    const text = 'ждёт своей очереди';
    const { id } = await good(chats.addWaiting(ann, chat, [{ type: 'text', text }]));
    await open(chat, 'public', ann, 'new');
    const waits = async (who: Person) => (await good(chats.listWaiting(who, chat))).map((m) => m.parts);
    expect([await waits(ann), await waits(bob), await waits(master)]).toEqual([[[{ type: 'text', text }]], [], []]);
    expect((await admin.query('SELECT "sealed" IS NOT NULL AS "sealed", "parts" FROM "chat_waiting" WHERE "id" = $1', [id])).rows).toEqual([{ sealed: true, parts: null }]);
    const wordsOf = async () => (await good(chats.readMessages(bob, chat))).messages.flatMap((m) => m.parts).flatMap((x) => (x.type === 'text' ? [x.text] : []));
    expect(await wordsOf()).toEqual([]);
    await good(chats.sendWaiting(ann, chat, { ids: [id], agent: { role: 'agent', status: 'done', parts: [{ type: 'text', text: 'понял' }] } }));
    expect(await wordsOf()).toContain(text);
  });

  it('прежнее можно открыть позже, с тем же предупреждением; возврат «личное» границу снимает (Т05.36)', async () => {
    await open(chat, 'public', ann, 'new');
    await say(chat, 'три');
    expect([await personal.handles(ann, chat, 'public'), await personal.handles(ann, chat, 'public', 'new'), await personal.handles(ann, chat, 'public', 'all')]).toEqual([false, false, true]);
    const notice = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'));
    expect(notice).toMatchObject({ history: 'all', messages: 3, seenAfter: { master: true, everyone: true } });
    expect(await seqs(bob, chat)).toEqual([3]);
    expect(await personal.setVisibility(bob, chat, 'public', notice.confirm, 'all')).toEqual({ ok: false, error: 'forbidden' });
    done(await personal.setVisibility(ann, chat, 'public', notice.confirm, 'all'));
    expect([await seqs(bob, chat), await seqs(master, chat), (await good(chats.getChat(ann, chat))).openFrom]).toEqual([[1, 2, 3], [1, 2, 3], null]);
    expect(await personal.handles(ann, chat, 'public', 'all')).toBe(false);

    done(await personal.setVisibility(ann, chat, 'personal', undefined));
    await open(chat, 'public', ann, 'new');
    done(await personal.setVisibility(ann, chat, 'personal', undefined));
    expect(asked(await personal.setVisibility(ann, chat, 'hidden', undefined))).toMatchObject({ history: 'all', messages: 3 });
    await shareWith(chat, bob);
    expect(await seqs(bob, chat)).toEqual([1, 2, 3]);
  });

  it('кто читал чат до «только нового», прежнее не теряет, и каждый — со своего места (Т05.34)', async () => {
    await shareWith(chat, bob);
    await open(chat, 'public', ann, 'new');
    await say(chat, 'три');
    expect([await seqs(bob, chat), await seqs(master, chat), await seqs(kim, chat)]).toEqual([[1, 2, 3], [1, 2, 3], [3]]);
    // Ким получил доступ и читает с третьего; следующая граница его места не сдвигает, а новому человеку открыто только новое.
    await good(things.share(ann, chat, kim.id));
    await good(properties.update(ann, chat, { visibility: 'hidden' }));
    await open(chat, 'public', ann, 'new');
    await say(chat, 'четыре');
    const eve = await person(`eve-${randomUUID()}@example.invalid`);
    expect([await seqs(bob, chat), await seqs(kim, chat), await seqs(eve, chat)]).toEqual([[1, 2, 3, 4], [3, 4], [4]]);
  });

  it('у «публичного» чата с категорией историю читают роли с этой категорией и те, с кем поделились; без категории — все (Т05.29, Т05.38)', async () => {
    const category = (await good(things.createCategory(master, { name: `Закрытая ${randomUUID()}` }))).id;
    await role(`Роль ${randomUUID()}`, [category], kim);
    await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [chat, category]);
    const notice = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'));
    expect(notice.seenAfter).toMatchObject({ everyone: false, title: true, master: true });
    expect(notice.seenAfter.roles).toHaveLength(1);
    // Категорию сняли — откроется всем: прежнее подтверждение не годится.
    await admin.query('DELETE FROM "thing_category" WHERE "thingId" = $1', [chat]);
    const all = asked(await personal.setVisibility(ann, chat, 'public', notice.confirm, 'all'));
    expect(all.seenAfter.everyone).toBe(true);
    await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [chat, category]);
    await open(chat, 'public');
    expect([await reads(kim, chat), await reads(bob, chat), await seesThing(bob, chat), await reads(master, chat)]).toEqual([WORDS, 'not-found', 'forbidden', WORDS]);
    await good(things.share(ann, chat, bob.id));
    expect(await reads(bob, chat)).toBe(WORDS);
    await good(things.unshare(ann, chat, bob.id));
    await admin.query('DELETE FROM "thing_category" WHERE "thingId" = $1', [chat]);
    expect(await reads(bob, chat)).toBe(WORDS);
  });

  it('доступ забрали у последнего: Мастер чат видит, автору предлагают вернуть «личное» (Т05.31)', async () => {
    await shareWith(chat, bob);
    await good(things.share(ann, chat, kim.id));
    expect(await good(things.unshare(ann, chat, kim.id))).toEqual({ offerPersonal: false });
    expect(await good(things.unshare(ann, chat, bob.id))).toEqual({ offerPersonal: true });
    expect([await reads(bob, chat), await reads(master, chat)]).toEqual(['not-found', WORDS]);
    // Забирать нечего, забирает не автор, чат «публичный» или личным не был — предлагать нечего.
    expect(await good(things.unshare(ann, chat, bob.id))).toEqual({ offerPersonal: false });
    await good(things.share(ann, chat, bob.id));
    expect(await good(things.unshare(master, chat, bob.id))).toEqual({ offerPersonal: false });
    await good(things.share(ann, chat, bob.id));
    await open(chat, 'public');
    expect(await good(things.unshare(ann, chat, bob.id))).toEqual({ offerPersonal: false });
    const plain = await newChat(ann, false);
    await good(things.share(ann, plain, bob.id));
    expect(await good(things.unshare(ann, plain, bob.id))).toEqual({ offerPersonal: false });
  });

  it('«публичное» открывает всем только чат, который был личным: чаты и вещи других видов видны названием, как раньше', async () => {
    const plain = await newChat(ann, false, 'Общий план');
    await good(properties.update(ann, plain, { visibility: 'public' }));
    const others = await Promise.all((['record', 'file', 'agent'] as const).map((kind) => bare(ann, kind, 'public')));
    for (const id of [plain, ...others]) expect([id, await things.canOpen(bob.id, id), await seesThing(bob, id)]).toEqual([id, false, 'forbidden']);
    expect(await reads(bob, plain)).toBe('not-found');
    // И Мастер переписку такого чата не читает, хотя вещь ему открыта (5.5).
    expect([await things.canOpen(master.id, plain), await reads(master, plain)]).toEqual([true, 'not-found']);
  });

  it('поделиться личным чатом: без подтверждения — предупреждение с именем и Мастером; с ним чат «скрытое», доступ и открытие вместе', async () => {
    const notice = asked(await personal.share(ann, chat, bob.id, undefined));
    expect(notice).toMatchObject({ visibility: 'hidden', named: [bob], seenAfter: { master: true, everyone: false, title: false, people: 1 } });
    expect([await reads(bob, chat), actions()]).toEqual(['not-found', []]);
    // Согласие на Боба — не согласие на Кима.
    expect(asked(await personal.share(ann, chat, kim.id, notice.confirm)).named).toEqual([kim]);
    for (const bad of ['не id', randomUUID()]) expect(await personal.share(ann, chat, bad, undefined)).toEqual({ ok: false, error: 'bad-person' });
    done(await personal.share(ann, chat, bob.id, notice.confirm));
    expect(await row(chat)).toEqual({ title: TITLE, visibility: 'hidden', personalOrigin: false });
    expect([await reads(bob, chat), await reads(master, chat), await reads(kim, chat), await seesThing(kim, chat)]).toEqual([WORDS, WORDS, 'not-found', 'not-found']);
    expect(actions()).toEqual(['chat.shared', 'thing.access-granted']);
  });

  it('кому выдать — по почте: право раньше почты, себе нельзя, уже выданное видно', async () => {
    const to = (who: Person, email: unknown) => things.grantee(who, chat, email);
    expect(await to(ann, ` ${bob.email.toUpperCase()} `)).toEqual({ ok: true, value: { person: bob, granted: false } });
    expect([await to(ann, 'nobody@example.invalid'), await to(ann, 'не почта'), await to(ann, 7), await to(ann, ann.email)]).toEqual(
      ['unknown-person', 'bad-email', 'bad-email', 'self'].map((error) => ({ ok: false, error })),
    );
    // Чужой личный чат: Мастеру и коллеге — одно «нет такого», есть ли человек с такой почтой или нет.
    for (const who of [bob, master]) for (const email of [kim.email, 'nobody@example.invalid', 'не почта']) expect(await to(who, email)).toEqual({ ok: false, error: 'not-found' });
    expect(actions()).toEqual([]);
    await shareWith(chat, bob);
    expect(await to(ann, bob.email)).toEqual({ ok: true, value: { person: bob, granted: true } });
    expect(await to(bob, kim.email)).toEqual({ ok: false, error: 'forbidden' });
  });

  it('роль по категории чата читает историю открытого чата; круг сменился — прежнее подтверждение не годится', async () => {
    const category = (await good(things.createCategory(master, { name: `Отдел ${randomUUID()}` }))).id;
    const roleId = await role(`Роль ${randomUUID()}`, [category], kim);
    const notice = asked(await personal.setVisibility(ann, chat, 'hidden', undefined));
    expect(notice.seenAfter.roles).toEqual([]);
    await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [chat, category]);
    const again = asked(await personal.setVisibility(ann, chat, 'hidden', notice.confirm));
    expect(again.seenAfter.roles.map((r) => r.id)).toEqual([roleId]);
    done(await personal.setVisibility(ann, chat, 'hidden', again.confirm));
    expect([await reads(kim, chat), await reads(bob, chat)]).toEqual([WORDS, 'not-found']);
  });

  it('открывает и возвращает только автор: остальным и Мастеру — отказ; закрытый чат им не виден вовсе', async () => {
    for (const who of [bob, master]) {
      expect(await personal.setVisibility(who, chat, 'public', undefined, 'all')).toBeNull();
      expect(await personal.share(who, chat, kim.id, undefined)).toBeNull();
    }
    await open(chat, 'public');
    for (const who of [bob, master]) expect(await personal.setVisibility(who, chat, 'personal', undefined)).toEqual({ ok: false, error: 'forbidden' });
    expect(await reads(bob, chat)).toBe(WORDS);
  });

  it('обычной правкой личный чат не открыть и не вернуть; прочее личное по происхождению видимости не меняет и не выдаётся', async () => {
    const file = (await upload(chat)).id;
    for (const id of [chat, file]) {
      expect(await things.update(ann, id, { visibility: 'public' })).toEqual({ ok: false, error: 'forbidden' });
      expect(await properties.update(ann, id, { visibility: 'public' })).toEqual({ ok: false, error: 'forbidden' });
      expect(await things.share(ann, id, bob.id)).toEqual({ ok: false, error: 'forbidden' });
      expect((await things.update(ann, id, { visibility: 'personal' })).ok).toBe(true);
    }
    expect((await good(properties.get(ann, chat))).can).toMatchObject({ visibility: true, share: true });
    expect((await good(properties.get(ann, file))).can).toMatchObject({ visibility: false, share: false });
    expect([await personal.handles(ann, chat, 'public'), await personal.handles(ann, file, 'public'), await personal.handles(bob, chat, 'public')]).toEqual([true, false, false]);
    await open(chat, 'hidden');
    expect(await things.update(ann, chat, { visibility: 'personal' })).toEqual({ ok: false, error: 'forbidden' });
    expect([await personal.handles(ann, chat, 'hidden'), await personal.handles(ann, chat, 'public'), await personal.handles(ann, chat, 'personal')]).toEqual([false, true, true]);
  });

  it('категория не открывает личный чат шире, чем открыл автор; закрыть может, и тогда снова нужно подтверждение', async () => {
    const wide = (await good(things.createCategory(master, { name: `Всем ${randomUUID()}`, visibility: 'public' }))).id;
    const tight = (await good(things.createCategory(master, { name: `Себе ${randomUUID()}`, visibility: 'personal' }))).id;
    // Личную категорию ставит только автор вещи; здесь автор — Мастер.
    chat = await newChat(master);
    await open(chat, 'hidden', master);
    await good(things.update(master, chat, { categoryIds: [wide] }));
    expect([(await row(chat))?.visibility, await reads(bob, chat)]).toEqual(['hidden', 'not-found']);
    await good(things.update(master, chat, { categoryIds: [tight] }));
    expect((await row(chat))?.visibility).toBe('personal');
    expect(await things.update(master, chat, { visibility: 'public' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await reads(bob, chat)).toBe('not-found');
    await open(chat, 'public', master);
    expect(await reads(bob, chat)).toBe('not-found');
    await good(things.update(master, chat, { categoryIds: [] }));
    expect(await reads(bob, chat)).toBe(WORDS);
  });

  it('в базе открытого чата нет текста переписки: он расшифровывается ключом автора, новые сообщения — тоже', async () => {
    await open(chat, 'public');
    await good(chats.appendMessage(ann, chat, { role: 'person', parts: [{ type: 'text', text: `${WORDS} дважды` }] }));
    const raw = await admin.query<{ x: string }>('SELECT to_jsonb(m)::text AS "x" FROM "chat_message" m WHERE m."chatId" = $1', [chat]);
    expect(raw.rows).toHaveLength(3);
    for (const { x } of raw.rows) expect(x).not.toContain('вечеря');
    const r = await good(chats.readMessages(bob, chat));
    expect(r.messages.find((m) => m.seq === 3)?.parts).toEqual([{ type: 'text', text: `${WORDS} дважды` }]);
    // Писать в чужой чат нельзя и после открытия.
    expect((await chats.appendMessage(bob, chat, { role: 'person', parts: [{ type: 'text', text: 'я' }] })).ok).toBe(false);
  });

  it('возврат «личное»: доступы по запросу сняты, запросы закрыты, названия нет; чат закрыт всем, и Мастеру', async () => {
    await open(chat, 'hidden');
    await good(things.share(ann, chat, bob.id));
    await admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [chat]);
    // Просить доступ к «публичному» чату, который был личным, незачем: он открыт.
    expect(await requests.create(kim, chat)).toMatchObject({ ok: false, error: 'already-open' });
    await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [chat]);
    const request = randomUUID();
    await admin.query(`INSERT INTO "access_request" ("id", "thingId", "title", "requesterId", "state", "decidedAt", "decidedById") VALUES ($1, $2, $3, $4, 'granted', now(), $5)`, [request, chat, TITLE, kim.id, ann.id]);
    await admin.query('INSERT INTO "thing_access" ("thingId", "userId", "grantedById", "requestId") VALUES ($1, $2, $3, $4)', [chat, kim.id, ann.id, request]);
    expect(await reads(kim, chat)).toBe(WORDS);
    journal.records.length = 0;

    const closed = done(await personal.setVisibility(ann, chat, 'personal', undefined));
    expect(closed).toMatchObject({ change: 'narrower', before: { master: true, people: 2 }, after: { master: false, people: 0 } });
    for (const who of [bob, kim, master]) expect([await reads(who, chat), await seesThing(who, chat)]).toEqual(['not-found', 'not-found']);
    expect([await reads(ann, chat), await row(chat)]).toEqual([WORDS, { title: SEALED_CHAT_TITLE, visibility: 'personal', personalOrigin: true }]);
    expect((await admin.query('SELECT "title" FROM "access_request" WHERE "thingId" = $1', [chat])).rows).toEqual([{ title: SEALED_CHAT_TITLE }]);
    expect(actions()).toEqual(['thing.access-revoked', 'chat.made-personal']);
    expect(JSON.stringify(journal.records)).not.toContain(TITLE);
    // Повтор ничего не пишет.
    expect(await personal.setVisibility(ann, chat, 'personal', undefined)).toBeNull();
    expect(actions()).toHaveLength(2);

    // Выданное поимённо осталось строкой, но молча не оживёт: оно в новом предупреждении и в строке подтверждения.
    const again = asked(await personal.setVisibility(ann, chat, 'hidden', undefined));
    expect(again).toMatchObject({ named: [bob], seenAfter: { people: 1 } });
    await good(things.unshare(ann, chat, bob.id));
    const without = asked(await personal.setVisibility(ann, chat, 'hidden', again.confirm));
    expect(without).toMatchObject({ named: [], seenAfter: { people: 0 } });
    done(await personal.setVisibility(ann, chat, 'hidden', without.confirm));
    expect(await reads(bob, chat)).toBe('not-found');
  });

  it('пока агент отвечает, чат не открывается; ответ закончен — открывается', async () => {
    const run = await good(chats.appendMessage(ann, chat, { role: 'agent', parts: [], status: 'streaming' }));
    const { confirm } = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'));
    expect(await personal.setVisibility(ann, chat, 'public', confirm, 'all')).toEqual({ ok: false, error: 'answer-running' });
    expect(await personal.share(ann, chat, bob.id, asked(await personal.share(ann, chat, bob.id, undefined)).confirm)).toEqual({ ok: false, error: 'answer-running' });
    expect(await reads(bob, chat)).toBe('not-found');
    await good(chats.updateMessage(ann, run.id, { parts: [{ type: 'text', text: 'всё' }], status: 'done' }));
    done(await personal.setVisibility(ann, chat, 'public', confirm, 'all'));
  });

  it('журнал не записался — чат не открыт и не возвращён, доступа нет', async () => {
    const { confirm } = asked(await personal.share(ann, chat, bob.id, undefined));
    journal.down = true;
    await expect(personal.share(ann, chat, bob.id, confirm)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    expect(await row(chat)).toMatchObject({ title: SEALED_CHAT_TITLE, personalOrigin: true });
    expect((await admin.query('SELECT 1 FROM "thing_access" WHERE "thingId" = $1', [chat])).rowCount).toBe(0);
    journal.down = false;
    done(await personal.share(ann, chat, bob.id, confirm));
    journal.down = true;
    await expect(personal.setVisibility(ann, chat, 'personal', undefined)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    expect((await row(chat))?.personalOrigin).toBe(false);
  });

  it('пять подтверждений разом — одно открытие и одна запись; открытие и возврат разом — чат в одном из двух целых состояний', async () => {
    const { confirm } = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'));
    const five = await Promise.all([1, 2, 3, 4, 5].map(() => personal.setVisibility(ann, chat, 'public', confirm, 'all')));
    expect(five.filter((r) => r?.ok === true)).toHaveLength(1);
    expect(five.filter((r) => r === null)).toHaveLength(4);
    expect(actions()).toEqual(['chat.shared']);
    done(await personal.setVisibility(ann, chat, 'personal', undefined));
    await Promise.all([personal.setVisibility(ann, chat, 'public', confirm, 'all'), personal.setVisibility(ann, chat, 'personal', undefined)]);
    const now = await row(chat);
    expect(now).toEqual(now?.personalOrigin ? { title: SEALED_CHAT_TITLE, visibility: 'personal', personalOrigin: true } : { title: TITLE, visibility: 'public', personalOrigin: false });
  });

  it('новое название: у закрытого чата — только шифротекст, у открытого — и в списке вещей; чат показывает его в обоих случаях', async () => {
    await good(things.update(ann, chat, { title: 'Развод' }));
    expect((await row(chat))?.title).toBe(SEALED_CHAT_TITLE);
    expect(JSON.stringify(journal.records)).not.toContain('Развод');
    expect((await good(chats.getChat(ann, chat))).title).toBe('Развод');
    await open(chat, 'public');
    expect((await row(chat))?.title).toBe('Развод');
    await good(things.update(ann, chat, { title: 'Переезд' }));
    expect([(await row(chat))?.title, (await good(chats.getChat(bob, chat))).title, (await good(chats.getChat(ann, chat))).title]).toEqual(['Переезд', 'Переезд', 'Переезд']);
    done(await personal.setVisibility(ann, chat, 'personal', undefined));
    expect([(await row(chat))?.title, (await good(chats.getChat(ann, chat))).title]).toEqual([SEALED_CHAT_TITLE, 'Переезд']);
  });

  it('личное автора не попадает в открытый чат: ни из памяти, ни чужим пересказом; возврат снова его открывает', async () => {
    const secret = await bare(ann, 'record', 'personal', true);
    const reader = { actor: ann, agentId: (await chats.defaultAgent(ann)).id, chatId: chat };
    const finds = async (): Promise<boolean> => (await memory.readRecord(reader, `thing:${secret}`)) !== null;
    expect(await finds()).toBe(true);
    await open(chat, 'public');
    expect(await finds()).toBe(false);
    done(await personal.setVisibility(ann, chat, 'personal', undefined));
    expect(await finds()).toBe(true);
  });

  it('пересказ чата, который был личным, коллеги не получают, и в неличные чаты автора он не идёт и после открытия', async () => {
    const plain = await newChat(ann, false);
    const own = await newChat();
    await good(memory.putSummary(ann, chat, { uptoSeq: 2, text: WORDS, responder: { connectionId: null, provider: 'anthropic', model: 'm' } }));
    await open(chat, 'public');
    const agentId = (await chats.defaultAgent(ann)).id;
    expect(await memory.readRecord({ actor: ann, agentId, chatId: plain }, `chat:${chat}`)).toBeNull();
    expect((await memory.readRecord({ actor: ann, agentId, chatId: own }, `chat:${chat}`))?.text).toContain(WORDS);
    const bobs = await newChat(bob);
    expect(await memory.readRecord({ actor: bob, agentId: (await chats.defaultAgent(bob)).id, chatId: bobs }, `chat:${chat}`)).toBeNull();
  });

  it('рабочий файл открывается из истории тем, кто её читает; личный и без ответа закрыты всем, кроме автора (Т05.32, Т16.52)', async () => {
    const [file, mine, unanswered] = [await work(chat, 'смета отпуска.txt'), await upload(chat, 'анализы.txt'), await upload(chat, 'письмо.txt')];
    await good(files.answerOrigin(ann, [mine.id], 'personal'));
    expect([(await files.get(bob, file.id)).ok, (await files.statesFor(bob, [file.id])).size]).toEqual([false, 0]);
    await shareWith(chat, bob);
    const shut = async (): Promise<void> => {
      for (const who of [bob, kim, master]) {
        for (const f of [mine, unanswered]) {
          expect(await files.get(who, f.id)).toEqual({ ok: false, error: 'not-found' });
          expect(await files.access(who, f.id)).toEqual({ ok: false, error: 'not-found' });
        }
        expect((await files.statesFor(who, [mine.id, unanswered.id])).size).toBe(0);
      }
    };
    await shut();
    expect(await files.personalOf([file.id, mine.id, unanswered.id, chat, 'не id'])).toEqual(new Set([mine.id, unanswered.id]));
    const got = await good(files.access(bob, file.id));
    expect(got.file).toMatchObject({ name: 'смета отпуска.txt', ask: false, personal: false });
    expect(got.key).toEqual((await good(files.access(ann, file.id))).key);
    expect(await files.statesFor(bob, [file.id])).toEqual(new Map([[file.id, 'ready']]));
    expect((await files.get(kim, file.id)).ok).toBe(false);
    expect(await files.remove(bob, file.id)).toEqual({ ok: false, error: 'forbidden' });
    expect(await things.canOpen(bob.id, file.id)).toBe(false);
    expect((await things.list(bob)).map((t) => t.id)).not.toContain(file.id);
    // Файл другого, закрытого чата того же автора остаётся закрытым; удалённый — тоже, и отметки о нём нет.
    const elsewhere = await work(await newChat());
    expect((await files.get(bob, elsewhere.id)).ok).toBe(false);
    const [deleted, gone] = [await work(chat), await upload(chat)];
    for (const f of [deleted, gone]) await good(files.remove(ann, f.id));
    expect((await files.get(bob, deleted.id)).ok).toBe(false);
    expect((await files.personalOf([deleted.id, gone.id])).size).toBe(0);
    await open(chat, 'public');
    await shut();
    expect((await files.get(kim, file.id)).ok).toBe(true);
    done(await personal.setVisibility(ann, chat, 'personal', undefined));
    expect([(await files.get(bob, file.id)).ok, (await files.get(master, file.id)).ok, (await files.get(ann, file.id)).ok]).toEqual([false, true, true]);
  });

  it('«только новое»: рабочий файл из прежней части коллеге закрыт, из новой — открыт', async () => {
    const before = await work(chat);
    await say(chat, 'вот смета');
    await open(chat, 'public', ann, 'new');
    const after = await work(chat);
    await say(chat, 'и ещё одна');
    expect([(await files.get(bob, before.id)).ok, (await files.get(bob, after.id)).ok]).toEqual([false, true]);
    expect(asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'))).toMatchObject({ files: 2 });
    await open(chat, 'public', ann, 'all');
    expect((await files.get(bob, before.id)).ok).toBe(true);
  });

  it('модель открытого чата по-прежнему читает файлы этого чата, а личные файлы других чатов — нет', async () => {
    const [here, there] = [await upload(chat), await upload(await newChat())];
    const reader = { actor: ann, agentId: (await chats.defaultAgent(ann)).id, chatId: chat };
    expect((await memory.openFile(reader, there.id))?.file.id).toBe(there.id);
    await open(chat, 'public');
    expect((await memory.openFile(reader, here.id))?.key).toHaveLength(32);
    expect(await memory.openFile(reader, there.id)).toBeNull();
  });

  describe('закрытые ответы (Т05.33, Т05.39, Т05.40, Т05.43)', () => {
    const HIDDEN = 'закрытое слово';
    const OPEN = 'открытое слово';
    /** Чат без сообщений: в нём у каждого ответа есть запись, на что он опирался. */
    const empty = async (owner: Person = ann, title = TITLE): Promise<string> => (await good(chats.createChat(owner, { title, personal: true }))).id;
    /** Ответ агента и что он получил: прочитанное и строки памяти. */
    async function answer(id: string, o: { read?: string[]; line?: string[]; text?: string; owner?: Person; held?: [number, number][] } = {}): Promise<string> {
      const owner = o.owner ?? ann;
      const m = await good(chats.appendMessage(owner, id, { role: 'agent', parts: [{ type: 'text', text: o.text ?? 'ответ' }], responder: { connectionId: null, provider: 'anthropic', model: 'm-1' } }));
      expect(await memory.noteSources(owner, id, m.id, 'line', o.line ?? [])).toBe(true);
      if (o.read) expect(await memory.noteSources(owner, id, m.id, 'read', o.read)).toBe(true);
      if (o.held) expect(await memory.noteRequest(owner, m.id, { held: o.held })).toBe(true);
      return m.id;
    }
    const shutTo = async (who: Person, id: string): Promise<number[]> =>
      (await good(chats.readMessages(who, id, { limit: 100 }))).messages.filter((m) => m.closed).map((m) => m.seq).reverse();
    const ask = async (id: string, hide?: 'read' | 'any', visibility: 'public' | 'hidden' = 'public') => asked(await personal.setVisibility(ann, id, visibility, undefined, visibility === 'public' ? 'all' : undefined, hide));
    async function openAs(id: string, hide: 'read' | 'any' | undefined, visibility: 'public' | 'hidden' = 'public'): Promise<void> {
      const { confirm } = await ask(id, hide, visibility);
      done(await personal.setVisibility(ann, id, visibility, confirm, visibility === 'public' ? 'all' : undefined, hide));
    }
    const found = async (who: Person, q: string): Promise<string[]> => {
      const r = await good(base.search(who.id, { q, types: ['message'] }));
      return r.items.flatMap((i) => (i.kind === 'message' ? [i.messageId] : []));
    };
    /** Пример из Т05.43: десять ответов, строка о чате Б — с третьего, сам Б прочитан для седьмого. */
    async function example(): Promise<{ a: string; b: string }> {
      const [a, b] = [await empty(), await empty(ann, 'Чат Б')];
      for (let i = 1; i <= 10; i += 1) await answer(a, { ...(i === 3 ? { line: [`chat:${b}`] } : {}), ...(i === 7 ? { read: [`chat:${b}`] } : {}) });
      return { a, b };
    }

    it('пример из Т05.43: числа под каждым выбором, что закрыто после него, смена выбора и возврат «личное»', async () => {
      const { a } = await example();
      journal.records.length = 0;
      const usual = await ask(a);
      expect(usual).toMatchObject({ hide: 'read', answers: { total: 10, hidden: { read: 4, any: 8 }, unknown: 0 }, mentioned: { files: 0, chats: 1 } });
      const strict = await ask(a, 'any');
      expect([strict.hide, strict.answers, strict.confirm === usual.confirm]).toEqual(['any', usual.answers, false]);
      // Согласие на один выбор — не согласие на другой.
      asked(await personal.setVisibility(ann, a, 'public', usual.confirm, 'all', 'any'));
      // Посмотреть числа — ничего не поменять.
      expect([(await row(a))?.visibility, (await row(a))?.personalOrigin, await reads(bob, a), actions(), (await good(chats.getChat(ann, a))).hide]).toEqual(['hidden', true, 'not-found', [], null]);

      await openAs(a, undefined);
      expect([await shutTo(bob, a), await shutTo(master, a), await shutTo(ann, a)]).toEqual([[7, 8, 9, 10], [7, 8, 9, 10], []]);
      expect(journal.records.at(-1)?.change).toMatchObject({ hide: { after: 'read' } });
      expect((await good(chats.getChat(ann, a))).hide).toBe('read');
      // Строже — сразу; обратно — с предупреждением, и до подтверждения закрыто то же.
      expect(await personal.setHide(ann, a, 'any', undefined)).toEqual({ ok: true, value: undefined });
      expect(await shutTo(bob, a)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
      const back = asked(await personal.setHide(ann, a, 'read', undefined));
      expect(back).toMatchObject({ visibility: 'public', history: 'all', hide: 'read', answers: { hidden: { read: 4, any: 8 } }, seenAfter: { everyone: true } });
      asked(await personal.setHide(ann, a, 'read', strict.confirm));
      expect(await shutTo(bob, a)).toHaveLength(8);
      done(await personal.setHide(ann, a, 'read', back.confirm));
      expect(await shutTo(bob, a)).toEqual([7, 8, 9, 10]);
      expect(journal.records.slice(-2).map((r) => [r.action, r.change])).toEqual([
        ['chat.shared', { hide: { before: 'read', after: 'any' } }],
        ['chat.shared', { hide: { before: 'any', after: 'read' } }],
      ]);
      // Повтор ничего не пишет; выбирает только автор; незнакомое слово и закрытый чат — отказ.
      const written = journal.records.length;
      done(await personal.setHide(ann, a, 'read', undefined));
      expect(journal.records).toHaveLength(written);
      expect(await personal.setHide(bob, a, 'any', undefined)).toEqual({ ok: false, error: 'forbidden' });
      expect(await personal.setHide(ann, a, 'всё', undefined)).toEqual({ ok: false, error: 'bad-hide' });
      expect(await personal.setHide(ann, chat, 'any', undefined)).toEqual({ ok: false, error: 'bad-hide' });
      expect(await personal.setHide(bob, chat, 'any', undefined)).toBeNull();

      done(await personal.setHide(ann, a, 'any', undefined));
      done(await personal.setVisibility(ann, a, 'personal', undefined));
      expect((await good(chats.getChat(ann, a))).hide).toBeNull();
      expect((await ask(a)).hide).toBe('read');
      expect(await personal.setVisibility(ann, a, 'public', undefined, 'all', 'всё')).toEqual({ ok: false, error: 'bad-hide' });
      expect(await personal.share(ann, a, bob.id, undefined, 'всё')).toEqual({ ok: false, error: 'bad-hide' });
    });

    it('закрытый ответ — только место: ни текста, ни модели; слова человека и ответы до него видны; одно сообщение — тем же правилом', async () => {
      const [a, b] = [await empty(), await empty()];
      await answer(a, { text: OPEN });
      await say(a, 'открой мой чат Б');
      const shut = await answer(a, { read: [`chat:${b}`], text: HIDDEN });
      await say(a, 'а теперь о погоде');
      await openAs(a, undefined);
      const seen = (await good(chats.readMessages(bob, a))).messages;
      expect(seen.map((m) => [m.seq, m.role, m.closed ?? false, m.parts.length, m.responder.model]).reverse()).toEqual([[1, 'agent', false, 1, 'm-1'], [2, 'person', false, 1, null], [3, 'agent', true, 0, null], [4, 'person', false, 1, null]]);
      expect(JSON.stringify(seen)).not.toContain(HIDDEN);
      for (const page of [await good(chats.readMessages(bob, a, { after: 2 })), await good(chats.readMessages(bob, a, { around: shut }))]) {
        expect(page.messages.find((m) => m.id === shut)).toMatchObject({ closed: true, parts: [] });
      }
      expect(await good(chats.getMessage(bob, a, shut))).toMatchObject({ closed: true, parts: [], responder: { provider: null, model: null } });
      expect((await good(chats.getMessage(ann, a, shut))).parts).toEqual([{ type: 'text', text: HIDDEN }]);
    });

    it('личный файл: прочитанный закрывает при любом выборе, строка о нём — только при «строго»; рабочий — кому он закрыт', async () => {
      const elsewhere = await empty();
      const [mine, other] = [await upload(elsewhere, 'анализы.txt'), await work(elsewhere)];
      const a = await empty();
      await answer(a);
      await answer(a, { line: [`thing:${mine.id}`] });
      expect(await ask(a)).toMatchObject({ answers: { total: 2, hidden: { read: 0, any: 1 }, unknown: 0 }, mentioned: { files: 1, chats: 0 } });
      await answer(a, { read: [`file:${mine.id}`] });
      expect(await ask(a)).toMatchObject({ answers: { total: 3, hidden: { read: 1, any: 2 }, unknown: 0 }, mentioned: { files: 1, chats: 0 } });
      await openAs(a, undefined);
      expect(await shutTo(bob, a)).toEqual([3]);
      // Файл стал рабочим: закрыт тем, кто его не открывает (Т05.14), Мастеру открыт.
      await good(files.answerOrigin(ann, [mine.id], 'work'));
      expect([await shutTo(bob, a), await shutTo(master, a)]).toEqual([[3], []]);
      await answer(a, { read: [`file:${other.id}`] });
      expect([await shutTo(bob, a), await shutTo(master, a)]).toEqual([[3, 4], []]);
    });

    it('ответ без записи закрыт при любом выборе вместе со всеми после него, и числа его считают', async () => {
      const a = await empty();
      await good(chats.appendMessage(ann, a, { role: 'agent', parts: [{ type: 'text', text: 'до записи' }] }));
      await answer(a);
      expect(await ask(a)).toMatchObject({ answers: { total: 2, hidden: { read: 2, any: 2 }, unknown: 2 }, mentioned: { files: 0, chats: 0 } });
      await openAs(a, undefined, 'hidden');
      await good(things.share(ann, a, bob.id));
      expect(await shutTo(bob, a)).toEqual([1, 2]);
      // Ответ, который пишется после открытия, без записи тоже закрыт.
      const fresh = await empty();
      await openAs(fresh, undefined);
      const run = await good(chats.appendMessage(ann, fresh, { role: 'agent', parts: [], status: 'streaming' }));
      expect(await good(chats.getMessage(bob, fresh, run.id))).toMatchObject({ closed: true });
      await memory.noteSources(ann, fresh, run.id, 'line', []);
      expect((await good(chats.getMessage(bob, fresh, run.id))).closed).toBeUndefined();
    });

    it('чат Б открыт не всем: закрыто тем, кто его не читает; числа — худший случай по кругу', async () => {
      const [a, b] = [await empty(), await empty(ann, 'Чат Б')];
      await answer(a);
      await answer(a, { read: [`chat:${b}`] });
      const toB = asked(await personal.share(ann, b, bob.id, undefined));
      done(await personal.share(ann, b, bob.id, toB.confirm));
      // Боб и Мастер читают Б, Ким — нет.
      const forBob = asked(await personal.share(ann, a, bob.id, undefined));
      expect(forBob.answers.hidden).toEqual({ read: 0, any: 0 });
      expect((await ask(a)).answers.hidden).toEqual({ read: 1, any: 1 });
      done(await personal.share(ann, a, bob.id, forBob.confirm));
      expect([await shutTo(bob, a), await shutTo(master, a)]).toEqual([[], []]);
      // Ким добавляют в уже открытый чат: ему закрыто больше, чем показали раньше, — снова предупреждение, с числами для него.
      const forKim = asked(await personal.share(ann, a, kim.id, forBob.confirm));
      expect(forKim).toMatchObject({ visibility: 'hidden', history: 'all', answers: { total: 2, hidden: { read: 1, any: 1 } }, seenAfter: { people: 2 } });
      expect(forKim.named.map((p) => p.id).sort()).toEqual([bob.id, kim.id].sort());
      expect(await reads(kim, a)).toBe('not-found');
      expect(await personal.share(ann, a, kim.id, undefined, 'any')).toEqual({ ok: false, error: 'bad-hide' });
      done(await personal.share(ann, a, kim.id, forKim.confirm));
      expect([await shutTo(kim, a), await shutTo(bob, a)]).toEqual([[2], []]);
      // Уже читает — обычная выдача, без вопроса. Б вернули «личное» — закрыто и Бобу.
      expect(await personal.share(ann, a, kim.id, undefined)).toBeNull();
      done(await personal.setVisibility(ann, b, 'personal', undefined));
      expect(await shutTo(bob, a)).toEqual([2]);
    });

    it('Б открыт только с нового сообщения — он закрыт; обычный чат закрывает тем, кто его не читает (Т05.14)', async () => {
      const [a, b, plain] = [await empty(), await empty(), (await good(chats.createChat(ann, { title: 'Общий', personal: false }))).id];
      await answer(a);
      await answer(a, { read: [`chat:${b}`] });
      await say(b, 'прежнее');
      await open(b, 'public', ann, 'new');
      expect((await ask(a)).answers.hidden).toEqual({ read: 1, any: 1 });
      await open(b, 'public', ann, 'all');
      expect((await ask(a)).answers.hidden).toEqual({ read: 0, any: 0 });
      await answer(a, { read: [`chat:${plain}`] });
      expect((await ask(a)).answers.hidden).toEqual({ read: 1, any: 1 });
    });

    it('«только новое»: прежних ответов нет в числах; открыли прежнее — выбор делают с ними', async () => {
      const { a } = await example();
      expect(asked(await personal.setVisibility(ann, a, 'public', undefined, 'new'))).toMatchObject({ answers: { total: 0, hidden: { read: 0, any: 0 }, unknown: 0 }, mentioned: { files: 0, chats: 0 } });
      await open(a, 'public', ann, 'new');
      expect(await shutTo(bob, a)).toEqual([]);
      const later = asked(await personal.setVisibility(ann, a, 'public', undefined, 'all', 'any'));
      expect(later.answers).toMatchObject({ total: 10, hidden: { read: 4, any: 8 } });
      done(await personal.setVisibility(ann, a, 'public', later.confirm, 'all', 'any'));
      expect(await shutTo(bob, a)).toHaveLength(8);
    });

    it('пересказ с закрытым внутри коллеге не отдаётся; пересказ только открытого — отдаётся', async () => {
      const [a, b] = [await empty(), await empty()];
      await answer(a);
      await answer(a, { read: [`chat:${b}`] });
      const sum = (uptoSeq: number) => good(memory.putSummary(ann, a, { uptoSeq, text: HIDDEN, responder: { connectionId: null, provider: 'anthropic', model: 'm' } }));
      await sum(1);
      await openAs(a, undefined);
      expect((await good(memory.getSummary(bob, a)))?.text).toBe(HIDDEN);
      await sum(2);
      expect(await good(memory.getSummary(bob, a))).toBeNull();
      expect((await good(memory.getSummary(ann, a)))?.text).toBe(HIDDEN);
    });

    it('чужой чат приносит в опору и свои источники (5.25)', async () => {
      const his = (await good(chats.createChat(bob, { title: 'Чат Боба', personal: false }))).id;
      const f = await upload(his, 'закупки.txt', bob);
      await answer(his, { owner: bob });
      const a = await empty();
      await answer(a, { read: [`chat:${his}`] });
      const kinds = await admin.query<{ ref: string }>(`SELECT "kind" || ':' || "sourceId" AS "ref" FROM "chat_source" WHERE "chatId" = $1 AND "kind" <> 'agent'`, [a]);
      expect(kinds.rows.map((r) => r.ref).sort()).toEqual([`chat:${his}`, `file:${f.id}`].sort());
    });

    describe('обычный общий чат (5.25, #393; Т05.14–Т05.17)', () => {
      const SECRET = 'ведомость недостач';
      const allow = async (id: string, ...who: Person[]): Promise<void> => {
        for (const w of who) await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, w.id]);
      };
      const deny = (id: string, who: Person) => admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1 AND "userId" = $2', [id, who.id]);
      const plain = async (owner: Person, ...readers: Person[]): Promise<string> => {
        const { id } = await good(chats.createChat(owner, { title: 'Закупки', personal: false }));
        await allow(id, ...readers);
        return id;
      };
      /** Неличный файл Энн, видный названием, вне общего чата. */
      const work = async (...readers: Person[]): Promise<string> => {
        const f = await upload(await plain(ann));
        await admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [f.id]);
        await allow(f.id, ...readers);
        return f.id;
      };

      it('два читателя с разным доступом к файлу: закрыто тому, кому закрыт файл, с этого ответа; доступ дали и забрали — считается при показе', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        await answer(c);
        await say(c, 'слова человека');
        await answer(c, { read: [`file:${f}`], text: SECRET });
        await answer(c);
        expect([await shutTo(ann, c), await shutTo(bob, c), await shutTo(kim, c)]).toEqual([[], [], [3, 4]]);
        const seen = await good(chats.readMessages(kim, c, { limit: 100 }));
        expect(JSON.stringify(seen)).not.toContain(SECRET);
        await allow(f, kim);
        expect(await shutTo(kim, c)).toEqual([]);
        await deny(f, bob);
        expect(await shutTo(bob, c)).toEqual([3, 4]);
      });

      it('цепочка (5.27): закрыт ответ, у которого в запросе лежал закрытый, и дальше; без записи о запросе — закрыт; остальные открыты (Т05.50)', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        expect(await memory.forbidden(ann, c)).toBeNull();
        const ids = [await answer(c, { read: [`file:${f}`] })];
        for (const held of [[], [[1, 1]], [[2, 2]], [[2, 3]], undefined, [[2, 2], [4, 4]]] as ([number, number][] | undefined)[]) ids.push(await answer(c, held ? { held } : {}));
        expect([await shutTo(kim, c), await shutTo(bob, c)]).toEqual([[1, 3, 5, 6], []]);
        expect(await memory.forbidden(ann, c)).toEqual({ sources: [{ kind: 'file', id: f, title: expect.any(String) as string }], answers: [1, 3, 5, 6].map((seq) => ({ id: ids[seq - 1], seq, sources: [f] })) });
        expect(await memory.forbidden(bob, c)).toBeNull();
        // Раскрытый — уже не запретное: его текст открыт всем (Т05.52).
        await good(chats.openAnswer(ann, c, ids[4] ?? '', 'one'));
        expect(await memory.forbidden(ann, c)).toMatchObject({ answers: [{ seq: 1 }, { seq: 3 }, { seq: 6 }] });
        await good(chats.closeAnswer(ann, c, ids[4] ?? '', 'one'));
        // Прежний ответ прочитан инструментом: запись дополняется, чужая и негодная — нет.
        expect(await memory.noteRequest(bob, ids[1] ?? '', { held: [[1, 1]] })).toBe(false);
        expect(await memory.noteRequest(ann, ids[1] ?? '', { held: [[0, 1]] })).toBe(false);
        expect(await shutTo(kim, c)).toEqual([1, 3, 5, 6]);
        await memory.noteRequest(ann, ids[1] ?? '', { held: [[1, 1]] });
        expect(await shutTo(kim, c)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      });

      it('опора — раскрытый ответ: новый открыт, и после «закрыть обратно», и тому, кто потерял доступ позже; следующие — по обычному правилу (Т05.52)', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        const one = await answer(c, { read: [`file:${f}`], held: [] });
        const two = await answer(c, { held: [[1, 1]] });
        await good(chats.openAnswer(ann, c, one, 'one'));
        // 3 — только раскрытый; 4 — файл прочитан снова; 5 — ещё и закрытый второй; 6 — опора не записана.
        const three = await answer(c, { held: [[1, 1]] });
        await answer(c, { read: [`file:${f}`], held: [[1, 1]] });
        await answer(c, { held: [[1, 3]] });
        await answer(c);
        expect([await shutTo(kim, c), await shutTo(bob, c)]).toEqual([[2, 4, 5, 6], []]);
        expect((await memory.forbidden(ann, c))?.answers.map((a) => a.seq)).toEqual([2, 4, 5, 6]);
        // Пока ответ писался, раскрыли второй: получен он был ещё закрытым.
        const late = await answer(c, { held: [[2, 2]] });
        await good(chats.openAnswer(ann, c, two, 'one'));
        await memory.noteRequest(ann, late, { held: [[1, 2]] });
        expect(await shutTo(kim, c)).toEqual([4, 5, 6, 7]);
        await good(chats.closeAnswer(ann, c, one, 'following'));
        await answer(c, { held: [[1, 1]] });
        await answer(c, { held: [[3, 3]] });
        expect(await shutTo(kim, c)).toEqual([1, 2, 4, 5, 6, 7, 8]);
        // Дочитал закрытый: прежняя отметка остаётся, новый закрывает.
        const third = async (): Promise<boolean> => (await shutTo(kim, c)).includes(3);
        expect(await third()).toBe(false);
        await deny(f, bob);
        expect(await shutTo(bob, c)).toEqual([1, 2, 4, 5, 6, 7, 8]);
        await memory.noteRequest(ann, three, { held: [[2, 2]] });
        expect(await third()).toBe(true);
      });

      it('источник раскрытого стал скрытой вещью: закрыт и он, и тот, кто на него опирался (Т05.28, Т05.52)', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        await good(chats.openAnswer(ann, c, await answer(c, { read: [`file:${f}`], held: [] }), 'one'));
        const next = await answer(c, { held: [[1, 1]] });
        expect(await shutTo(kim, c)).toEqual([]);
        await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [f]);
        expect(await chats.getMessage(kim, c, next)).toEqual({ ok: false, error: 'not-found' });
      });

      it('добавили человека без прав: закрыто то, что опиралось на закрытое ему, хотя тогда закрытого не было ни у кого', async () => {
        const [c, f] = [await plain(ann, bob), await work(bob)];
        for (const o of [{ held: [] }, { read: [`file:${f}`], held: [[1, 1]] }, { held: [[1, 1]] }, { held: [[1, 3]] }] as { read?: string[]; held: [number, number][] }[]) await answer(c, o);
        expect(await memory.forbidden(ann, c)).toBeNull();
        await allow(c, kim);
        expect([await shutTo(kim, c), await shutTo(bob, c)]).toEqual([[2, 4], []]);
      });

      it('сверка текста: пока идёт — закрыт; ничего не нашла — открыт; нашла — закрыт тем, кому закрыт найденный источник', async () => {
        const [c, f, g] = [await plain(ann, bob, kim), await work(bob), await work(bob, kim)];
        await answer(c, { read: [`file:${f}`, `file:${g}`] });
        const [two, three] = [await answer(c, { held: [] }), await answer(c, { held: [] })];
        for (const id of [two, three]) await memory.noteRequest(ann, id, { held: [], check: true });
        expect(await shutTo(kim, c)).toEqual([1, 2, 3]);
        expect(await memory.endCheck(bob, two, [])).toBe(false);
        expect(await memory.endCheck(ann, two, [])).toBe(true);
        expect(await memory.endCheck(ann, three, [{ kind: 'file', id: f }])).toBe(true);
        expect([await shutTo(kim, c), await shutTo(bob, c)]).toEqual([[1, 3], []]);
      });

      it('план: записанное в закрытом ответе закрыто тому же читателю; у спросившего забрали доступ — закрыто и ему, и в запрос не идёт (Т07.31, Т05.48)', async () => {
        const c = await plain(bob, ann, kim);
        const f = await work(bob);
        const plan = async (aim: string, o: { read?: string[] } = {}): Promise<void> => {
          const messageId = await say(c, aim, bob);
          const answerId = await answer(c, { ...o, held: [], owner: bob });
          const input = { messageId, answerId, seen: new Map(), reading: { read: new Map(), unreadable: new Set<string>() }, changes: [{ op: 'open', aim, deliverable: `${aim}: ${SECRET}` }] };
          expect(await tasks.change(bob, c, input)).toMatchObject({ ok: true });
        };
        await plan('открытая');
        await plan('по файлу', { read: [`file:${f}`] });
        await plan('снова открытая');
        const aims = async (who: Person): Promise<(string | null)[]> => {
          const r = await tasks.view(who, c);
          if (!r.ok) throw new Error(r.error);
          return r.value.tasks.map((t) => t.aim);
        };
        const asked = async (): Promise<(string | null)[]> => (await good(tasks.current(bob, c))).map((t) => t.doc.aim);
        const all = ['открытая', 'по файлу', 'снова открытая'];
        expect([await aims(ann), await aims(kim), await aims(bob), await asked()]).toEqual([all, ['открытая', null, 'снова открытая'], all, all]);
        await deny(f, bob);
        expect([await aims(bob), await aims(ann)]).toEqual([['открытая', null, 'снова открытая'], all]);
        expect(await asked()).toEqual(['открытая', CLOSED_FIELD, 'снова открытая']);
        // Инструмент и правка человека закрытого не показывают; записанное в базе цело.
        expect(await tasks.one(bob, c, 2)).toMatchObject({ ok: true, value: { doc: { deliverable: CLOSED_FIELD } } });
        const fixed = await tasks.edit(bob, c, 2, 1, [{ op: 'set', path: '', doneWhen: 'подписана' }]);
        expect(fixed).toMatchObject({ ok: true, value: { aim: null, deliverable: null } });
        expect(JSON.stringify(fixed)).not.toContain(SECRET);
        await allow(f, bob);
        expect(await aims(bob)).toEqual(all);
      });

      it('источник — скрытая вещь: читателю нет и места ответа, ни в ленте, ни по ссылке; страницы полные (Т05.28)', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        await answer(c, { text: OPEN });
        const id = await answer(c, { read: [`file:${f}`], text: SECRET });
        await say(c, 'дальше');
        await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [f]);
        expect((await good(chats.readMessages(kim, c, { limit: 2 }))).messages.map((m) => m.seq)).toEqual([3, 1]);
        expect((await good(chats.readMessages(kim, c, { after: 1 }))).messages.map((m) => m.seq)).toEqual([3]);
        expect(await chats.getMessage(kim, c, id)).toEqual({ ok: false, error: 'not-found' });
        expect(await chats.readMessages(kim, c, { around: id })).toEqual({ ok: false, error: 'not-found' });
        expect((await good(chats.readMessages(bob, c))).messages).toHaveLength(3);
      });

      it('строка о закрытом файле ответ не закрывает; Мастер файл открывает — ответ ему открыт', async () => {
        const [c, f] = [await plain(ann, kim, master), await work()];
        await answer(c, { line: [`thing:${f}`] });
        expect(await shutTo(kim, c)).toEqual([]);
        await answer(c, { read: [`file:${f}`] });
        expect([await shutTo(kim, c), await shutTo(master, c)]).toEqual([[2], []]);
      });

      it('файл в корзине закрывает только тем, кто его не открывал; стёртый — всем, кроме спросившего', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        await answer(c, { read: [`file:${f}`] });
        await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [f]);
        expect([await shutTo(bob, c), await shutTo(kim, c)]).toEqual([[], [1]]);
        await admin.query('DELETE FROM "thing" WHERE "id" = $1', [f]);
        expect([await shutTo(ann, c), await shutTo(bob, c)]).toEqual([[], [1]]);
      });

      it('вещь, которая не файл: прочитана — закрывает, как файл; строкой не записывается', async () => {
        const c = await plain(ann, bob, kim);
        const r = await admin.query<{ id: string }>(`INSERT INTO "thing" ("kind", "title", "authorId", "type", "visibility") VALUES ('artifact', 'Прайс', $1, 'document', 'public') RETURNING "id"`, [ann.id]);
        const t = r.rows[0]?.id ?? '';
        await allow(t, bob);
        await answer(c, { line: [`thing:${t}`] });
        expect(await shutTo(kim, c)).toEqual([]);
        await answer(c, { read: [`thing:${t}`] });
        expect([await shutTo(bob, c), await shutTo(kim, c)]).toEqual([[], [2]]);
      });

      it('чужой чат: не читает его или в нём закрыт источник — закрыто; закрытое в чужом чате агенту тоже не отдаётся', async () => {
        const f = await work();
        const his = await plain(ann, bob, kim);
        await answer(his, { text: OPEN });
        await answer(his, { read: [`file:${f}`], text: SECRET });
        // Боб читает чат Энн, но не файл: агент Боба получает только открытое Бобу, и пересказ с закрытым — тоже нет.
        const reader = { actor: bob, agentId: (await chats.defaultAgent(bob)).id };
        const got = async (): Promise<string> => (await memory.readRecord(reader, `chat:${his}`))?.text ?? '';
        expect([(await got()).includes(OPEN), (await got()).includes(SECRET)]).toEqual([true, false]);
        await good(memory.putSummary(ann, his, { uptoSeq: 2, text: SECRET, responder: { connectionId: null, provider: 'anthropic', model: 'm' } }));
        expect(await good(memory.getSummary(bob, his))).toBeNull();
        expect([(await got()).includes(OPEN), (await got()).includes(SECRET)]).toEqual([true, false]);

        const c = await plain(ann, bob, kim, master);
        await answer(c, { read: [`chat:${his}`] });
        expect([await shutTo(kim, c), await shutTo(master, c)]).toEqual([[1], [1]]);
        await allow(f, kim);
        expect(await shutTo(kim, c)).toEqual([]);
        await deny(his, kim);
        expect(await shutTo(kim, c)).toEqual([1]);
      });

      it('название закрытого для сверки — только если вещь открыта спросившему, скрытая тоже; источник из чужого чата остаётся и без названия (Т05.28)', async () => {
        const [secret, shared] = [await work(), await work(bob)];
        const his = await plain(ann, bob);
        await answer(his, { read: [`file:${secret}`, `file:${shared}`] });
        const c = await plain(bob, kim);
        await answer(c, { read: [`chat:${his}`], owner: bob });
        const titles = async (): Promise<(string | null | undefined)[]> => {
          const sources = (await memory.forbidden(bob, c))?.sources ?? [];
          return [secret, shared].map((id) => sources.find((s) => s.id === id)?.title);
        };
        const named = expect.stringMatching(/./) as string;
        expect(await titles()).toEqual([null, named]);
        await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = ANY($1::uuid[])`, [[secret, shared]]);
        expect(await titles()).toEqual([null, named]);
        await deny(shared, bob);
        await allow(secret, bob);
        expect(await titles()).toEqual([named, null]);
      });

      it('пересказ, куда вошёл ответ, закрытый хоть одному читателю, заменяется и меньшим номером; без него — нет (5.27)', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob, kim)];
        const by = { connectionId: null, provider: 'anthropic' as const, model: 'm' };
        await answer(c, { held: [] });
        const two = await answer(c, { read: [`file:${f}`], held: [] });
        await answer(c, { held: [] });
        const put = async (uptoSeq: number, text: string, omitted: number[] = []): Promise<unknown> => {
          const r = await memory.putSummary(ann, c, { uptoSeq, text, omitted, responder: by });
          return r.ok ? [r.value.uptoSeq, r.value.text] : r.error;
        };
        expect(await put(3, 'все три')).toEqual([3, 'все три']);
        expect(await put(1, 'короче')).toEqual([3, 'все три']);
        await deny(f, kim);
        expect(await put(1, 'без второго')).toEqual([1, 'без второго']);
        expect(await put(3, 'без второго, дальше', [2])).toEqual([3, 'без второго, дальше']);
        expect(await put(1, 'короче')).toEqual([3, 'без второго, дальше']);
        // Раскрытый ответ пересказ не портит (Т05.52); закрыли обратно — портит.
        await good(chats.openAnswer(ann, c, two, 'one'));
        await allow(f, kim);
        expect(await put(4, 'снова всё')).toEqual([4, 'снова всё']);
        await deny(f, kim);
        expect(await put(1, 'короче')).toEqual([4, 'снова всё']);
        await good(chats.closeAnswer(ann, c, two, 'one'));
        expect(await put(1, 'и без закрытого обратно')).toEqual([1, 'и без закрытого обратно']);
      });

      it('ответ обычного чата без записи закрыт вместе со следующими', async () => {
        const c = await plain(ann, kim);
        await good(chats.appendMessage(ann, c, { role: 'agent', parts: [] }));
        await answer(c);
        expect([await shutTo(kim, c), await shutTo(ann, c)]).toEqual([[1, 2], []]);
      });

      it('поиск: закрытый ответ не находится, открытый спросившим — находится', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        const id = await answer(c, { read: [`file:${f}`], text: SECRET });
        expect([(await found(bob, SECRET)).includes(id), (await found(kim, SECRET)).includes(id)]).toEqual([true, false]);
        await good(chats.openAnswer(ann, c, id, 'one'));
        expect((await found(kim, SECRET)).includes(id)).toBe(true);
      }, 20_000);

      it('«анблюр»: только спросивший и только этот ответ; запись в журнале без текста; повтор не пишет', async () => {
        const [c, f] = [await plain(ann, bob, kim, master), await work(bob)];
        const id = await answer(c, { read: [`file:${f}`], text: SECRET });
        await answer(c);
        const asks = await say(c, 'вопрос');
        for (const who of [bob, kim, master]) expect(await chats.openAnswer(who, c, id, 'one')).toEqual({ ok: false, error: 'not-found' });
        expect(await chats.openAnswer(ann, c, asks, 'one')).toEqual({ ok: false, error: 'not-found' });
        expect(await shutTo(kim, c)).toEqual([1, 2]);
        journal.records.length = 0;
        await good(chats.openAnswer(ann, c, id, 'one'));
        await good(chats.openAnswer(ann, c, id, 'one'));
        expect(journal.records.map((r) => [r.action, r.person?.id, r.place])).toEqual([['chat.answer-opened', ann.id, { chatId: c, messageId: id }]]);
        expect(JSON.stringify(journal.records)).not.toMatch(new RegExp(`${SECRET}|${f}`));
        expect(await shutTo(kim, c)).toEqual([2]);
        expect(JSON.stringify(await good(chats.getMessage(kim, c, id)))).toContain(SECRET);
        // Сам файл от этого не открылся.
        expect((await files.get(kim, f)).ok).toBe(false);
      });

      it('раскрыть и следующие, закрытые по той же причине; закрыть обратно; спросивший видит пометки, читатель — нет (Т05.47)', async () => {
        const [c, f, g] = [await plain(ann, bob, kim), await work(bob), await work(bob)];
        await answer(c, { read: [`file:${f}`] });
        const two = await answer(c, { read: [`file:${f}`], held: [] });
        await answer(c, { held: [[2, 2]] });
        await answer(c, { held: [] });
        await answer(c, { read: [`file:${g}`], held: [[2, 2]] });
        const marks = async (who: Person): Promise<unknown[]> => (await good(chats.readMessages(who, c))).messages.map((m) => m.forOthers).reverse();
        expect([await marks(ann), await marks(kim)]).toEqual([['closed', 'closed', 'closed', undefined, 'closed'], [undefined, undefined, undefined, undefined, undefined]]);
        journal.records.length = 0;
        expect(await good(chats.openAnswer(ann, c, two, 'following'))).toEqual({ answers: 2 });
        expect([await shutTo(kim, c), await marks(ann)]).toEqual([[1, 5], ['closed', 'opened', 'opened', undefined, 'closed']]);
        for (const who of [bob, kim]) expect(await chats.closeAnswer(who, c, two, 'one')).toEqual({ ok: false, error: 'not-found' });
        expect(await good(chats.closeAnswer(ann, c, two, 'one'))).toEqual({ answers: 1 });
        expect(await shutTo(kim, c)).toEqual([1, 2, 5]);
        expect([await good(chats.closeAnswer(ann, c, two, 'following')), await good(chats.closeAnswer(ann, c, two, 'following'))]).toEqual([{ answers: 1 }, { answers: 0 }]);
        expect(await shutTo(kim, c)).toEqual([1, 2, 3, 5]);
        expect(journal.records.map((r) => [r.action, r.change])).toEqual([['chat.answer-opened', { answers: { after: 2 } }], ['chat.answer-closed', { answers: { after: 1 } }], ['chat.answer-closed', { answers: { after: 1 } }]]);
      });

      it('рабочий файл из личного чата, закрытый читателю ролями: место ответа видно под блюром, раскрыть можно; скрытый файл из базы — как раньше (5.41)', async () => {
        const [c, f] = [await plain(ann, bob, kim), await upload(await empty())];
        await good(files.answerOrigin(ann, [f.id], 'work'));
        expect((await admin.query('SELECT "visibility" FROM "thing" WHERE "id" = $1', [f.id])).rows).toEqual([{ visibility: 'hidden' }]);
        await allow(f.id, bob);
        const id = await answer(c, { read: [`file:${f.id}`], text: SECRET });
        expect([await shutTo(bob, c), await shutTo(kim, c)]).toEqual([[], [1]]);
        expect(JSON.stringify(await chats.readMessages(kim, c))).not.toContain(SECRET);
        expect((await good(chats.getMessage(ann, c, id))).forOthers).toBe('closed');
        await good(chats.openAnswer(ann, c, id, 'one'));
        expect(await shutTo(kim, c)).toEqual([]);
        // Агент коллеги с доступом файл читает, без доступа — нет.
        const reads = async (who: Person) => (await memory.openFile({ actor: who, agentId: (await chats.defaultAgent(who)).id, chatId: await plain(who) }, f.id))?.file.id;
        expect([await reads(bob), await reads(kim)]).toEqual([f.id, undefined]);
        await admin.query(`UPDATE "file" SET "originAnswer" = NULL, "source" = 'base-upload' WHERE "id" = $1`, [f.id]);
        expect(await chats.getMessage(kim, c, id)).toEqual({ ok: false, error: 'not-found' });
      });

      describe('агент считает кодом: записи и готовый файл (6.67; Т16.61, Т16.64–Т16.66)', () => {
        const CODE = 'print("итого 4242")';
        const OUTPUT = 'итого 4242';
        const NAME = 'сводка недостач.xlsx';
        let runs: CodeRuns;
        beforeAll(() => {
          runs = db.openCodeRuns(journal, keys);
        });
        const reader = (chatId: string, messageId: string, who: Person = ann): MemoryReader => ({ actor: who, agentId: 'agent-1', chatId, messageId });
        /** Запуск, как его ведёт сервер: опора ответа, начало, места, итог. */
        async function counted(c: string, id: string, sources: string[], who: Person = ann): Promise<{ personal: boolean; file: string }> {
          expect(await memory.noteSources(who, c, id, 'read', sources.map((s) => `file:${s}`))).toBe(true);
          const begun = await runs.begin(reader(c, id, who), sources);
          if (begun === null) throw new Error('запуск не начат');
          const [place] = await runs.places(who, begun.personal, [NAME]);
          if (!place) throw new Error('нет места');
          expect(await runs.finish(reader(c, id, who), { status: 'ok', ms: 7, code: CODE, output: OUTPUT, outputCut: false, files: [{ ...place, sizeBytes: 10, mime: 'text/csv' }] })).toBe('ok');
          return { personal: begun.personal, file: place.id };
        }
        const opensFile = async (who: Person, id: string): Promise<string> => {
          const r = await files.get(who, id);
          return r.ok ? r.value.name : r.error;
        };
        const seesRun = async (who: Person, id: string) => [(await runs.statuses(who.id, [id])).get(id), (await runs.get(who.id, id))?.output];

        it('рабочий источник: файл рождается «скрытым», пока не проверен — никому из читателей; потом открыт всем, кто видит ответ, и только им', async () => {
          const [c, f] = [await plain(ann, bob, kim), await work(bob)];
          const id = await answer(c, { text: 'посчитано' });
          const { personal: own, file } = await counted(c, id, [f]);
          expect(own).toBe(false);
          expect(await row(file)).toEqual({ title: NAME, visibility: 'hidden', personalOrigin: false });
          expect((await admin.query('SELECT "source", "state", "answerId", "originAnswer" FROM "file" WHERE "id" = $1', [file])).rows).toEqual([{ source: 'agent', state: 'checking', answerId: id, originAnswer: null }]);
          expect(await opensFile(bob, file)).toBe('not-found');
          // Проверка говорит, под каким ответом появился файл; второй раз и у загруженного человеком — ничего.
          expect([await files.pass(file), await files.pass(file), await files.pass(f)]).toEqual([{ chatId: c, messageId: id }, null, null]);
          // Ким закрыт исходный файл, значит, и ответ, и файл под ним.
          expect(await shutTo(kim, c)).toEqual([1]);
          expect([await opensFile(ann, file), await opensFile(master, file), await opensFile(bob, file), await opensFile(kim, file)]).toEqual([NAME, NAME, NAME, 'not-found']);
          expect([...(await files.statesFor(bob, [file])).keys(), ...(await files.statesFor(kim, [file])).keys()]).toEqual([file]);
          // Спросивший раскрыл ответ — открылся и файл; закрыл обратно — закрылся.
          await good(chats.openAnswer(ann, c, id, 'one'));
          expect(await opensFile(kim, file)).toBe(NAME);
          await good(chats.closeAnswer(ann, c, id, 'one'));
          expect(await opensFile(kim, file)).toBe('not-found');
          // Чат у Боба забрали — файла нет.
          await deny(c, bob);
          expect(await opensFile(bob, file)).toBe('not-found');
          // Им можно поделиться отдельно от чата, как всяким файлом (слова владельца 23.12).
          await good(things.share(ann, file, bob.id));
          expect(await opensFile(bob, file)).toBe(NAME);
        });

        it('код и вывод хранятся у удавшегося; новый запуск ответа прежний заменяет; неудачный вывода не хранит', async () => {
          const [c, f] = [await plain(ann, bob), await work(bob)];
          const id = await answer(c);
          await counted(c, id, [f]);
          for (const who of [ann, bob]) expect(await seesRun(who, id)).toEqual(['ok', OUTPUT]);
          expect(await runs.get(bob.id, id)).toEqual({ code: CODE, output: OUTPUT, outputCut: false });
          await runs.begin(reader(c, id), []);
          expect(await seesRun(ann, id)).toEqual([undefined, undefined]);
          for (const status of ['error', 'time', 'memory', 'output', 'input', 'failed', 'busy', 'unavailable'] as const) {
            await runs.finish(reader(c, id), { status, ms: 1 });
            expect(await seesRun(bob, id)).toEqual([status, undefined]);
          }
          await runs.finish(reader(c, id), { status: 'stopped', ms: 1 });
          expect(await seesRun(ann, id)).toEqual([undefined, undefined]);
          expect((await admin.query('SELECT "body", "sealed" FROM "chat_code_run" WHERE "messageId" = $1', [id])).rows).toEqual([{ body: null, sealed: null }]);
        });

        it('хоть один исходный файл личный: итог, код и файл — только запустившему, вопроса «личное или рабочее» нет; в базе всё закрыто ключом (Т16.65)', async () => {
          const c = await empty();
          const [own, id] = [await upload(c), await answer(c)];
          const { personal: mine, file } = await counted(c, id, [own.id]);
          await files.pass(file);
          expect(mine).toBe(true);
          expect(await files.asks(ann, [file])).toEqual(new Set());
          expect(await opensFile(ann, file)).toBe(NAME);
          expect(await seesRun(ann, id)).toEqual(['ok', OUTPUT]);
          const raw = (await admin.query('SELECT f."sealedKey" IS NOT NULL AS "key", f."nameSealed" IS NOT NULL AS "name", t."title", r."body", r."sealed" IS NOT NULL AS "sealed" FROM "file" f JOIN "thing" t ON t."id" = f."id" JOIN "chat_code_run" r ON r."messageId" = f."answerId" WHERE f."id" = $1', [file])).rows;
          expect(raw).toEqual([{ key: true, name: true, title: expect.not.stringContaining('сводка') as string, body: null, sealed: true }]);
          await openAs(c, 'read');
          for (const who of [bob, master]) {
            expect(await opensFile(who, file)).toBe('not-found');
            expect(await seesRun(who, id)).toEqual([undefined, undefined]);
          }
          expect(await things.share(ann, file, bob.id)).toEqual({ ok: false, error: 'forbidden' });
          expect(await seesRun(ann, id)).toEqual(['ok', OUTPUT]);
        });

        it('личным итогом поделились (5.26): открывают коллега и Мастер, а читающим чат ни файл, ни ответ, ни код не открылись', async () => {
          const c = await empty();
          const [own, id] = [await upload(c), await answer(c)];
          const { file } = await counted(c, id, [own.id]);
          await files.pass(file);
          await openAs(c, 'read');
          const personalFiles = db.openPersonalFiles(journal, keys);
          const asked = await personalFiles.share(ann, file, bob.id, undefined);
          if (asked === null || asked.ok || asked.error !== 'confirm-required') throw new Error('подтверждение не спрошено');
          expect(await personalFiles.share(ann, file, bob.id, asked.notice.confirm)).toMatchObject({ ok: true });
          expect([await opensFile(ann, file), await opensFile(bob, file), await opensFile(master, file)]).toEqual([NAME, NAME, NAME]);
          await allow(c, kim);
          await chats.openAnswer(ann, c, id, 'one');
          expect(await opensFile(kim, file)).toBe('not-found');
          for (const who of [bob, master, kim]) expect(await seesRun(who, id)).toEqual([undefined, undefined]);
        });

        it('личный чат: рабочий источник — обычный файл; без источников или после прочитанного личного — личный', async () => {
          const c = await empty();
          const f = await upload(c);
          await good(files.answerOrigin(ann, [f.id], 'work'));
          expect((await counted(c, await answer(c), [f.id])).personal).toBe(false);
          expect((await counted(c, await answer(c), [])).personal).toBe(true);
          const other = await empty(ann, 'Чат Б');
          const id = await answer(c, { read: [`chat:${other}`] });
          expect((await counted(c, id, [f.id])).personal).toBe(true);
          // В обычном чате без источников — обычный: переписку и так читают участники.
          const open_ = await plain(ann);
          expect((await counted(open_, await answer(open_), [])).personal).toBe(false);
        });

        it('один запуск ответа был личным — личный и следующий: прочитанное модель уже знает', async () => {
          const c = await empty();
          const [own, id] = [await upload(c), await answer(c)];
          const f = await upload(c);
          await good(files.answerOrigin(ann, [f.id], 'work'));
          expect((await runs.begin(reader(c, id), [own.id]))?.personal).toBe(true);
          expect((await runs.begin(reader(c, id), [f.id]))?.personal).toBe(true);
        });

        it('личный чат уже открыт: по личному файлу итог всё равно личный, и следующий запуск ответа тоже; раскрытый ответ ни файла, ни кода не открывает', async () => {
          const c = await empty();
          const [own, f] = [await upload(c), await upload(c)];
          await good(files.answerOrigin(ann, [f.id], 'work'));
          await openAs(c, 'read');
          const id = await answer(c);
          expect((await runs.begin(reader(c, id), [f.id]))?.personal).toBe(false);
          expect((await counted(c, id, [own.id])).personal).toBe(true);
          const { personal: mine, file } = await counted(c, id, [f.id]);
          await files.pass(file);
          expect(mine).toBe(true);
          await chats.openAnswer(ann, c, id, 'one');
          for (const who of [bob, master]) expect([await opensFile(who, file), await seesRun(who, id)]).toEqual(['not-found', [undefined, undefined]]);
          expect([await opensFile(ann, file), await seesRun(ann, id)]).toEqual([NAME, ['ok', OUTPUT]]);
        });

        it('журнал: кто, какие файлы, чем кончилось и сколько шло — ни кода, ни вывода, ни имён; не записалось начало — запуска нет (Т16.66)', async () => {
          const [c, f] = [await plain(ann), await work()];
          const id = await answer(c);
          journal.records.length = 0;
          const { file } = await counted(c, id, [f]);
          await runs.finish(reader(c, id), { status: 'time', ms: 60_000 });
          const base_ = { person: { id: ann.id, label: ann.email }, via: { kind: 'agent', id: 'agent-1' }, object: { type: 'thing', id: c }, place: { chatId: c, messageId: id } };
          expect(journal.records.filter((r) => r.action.startsWith('code.'))).toEqual([
            { action: 'code.started', ...base_, change: { 'source-files': { after: [f] } } },
            { action: 'code.finished', ...base_, change: { result: { after: 'code-ok' }, 'duration-ms': { after: 7 }, 'made-files': { after: [file] } } },
            { action: 'code.finished', ...base_, change: { result: { after: 'code-time' }, 'duration-ms': { after: 60_000 } } },
          ]);
          expect(JSON.stringify(journal.records)).not.toMatch(/4242|print|сводка|смета/);
          journal.down = true;
          const two = await answer(c);
          await expect(runs.begin(reader(c, two), [f])).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
          expect((await admin.query('SELECT 1 FROM "chat_code_run" WHERE "messageId" = $1', [two])).rowCount).toBe(0);
          journal.down = false;
          // Не записался итог — нет и файла.
          await runs.begin(reader(c, two), [f]);
          const [place] = await runs.places(ann, false, [NAME]);
          if (!place) throw new Error('нет места');
          journal.down = true;
          await expect(runs.finish(reader(c, two), { status: 'ok', ms: 1, code: CODE, output: OUTPUT, outputCut: false, files: [{ ...place, sizeBytes: 10, mime: 'text/csv' }] })).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
          expect([await row(place.id), await seesRun(ann, two)]).toEqual([undefined, [undefined, undefined]]);
        });

        it('чужой ответ, слова человека и ответ другого чата запуском не занять; места нет — ничего не записано', async () => {
          const [c, other] = [await plain(ann, bob), await plain(ann)];
          const [id, asks] = [await answer(c), await say(c, 'вопрос')];
          expect([await runs.begin(reader(c, id, bob), []), await runs.begin(reader(c, asks), []), await runs.begin(reader(other, id), []), await runs.begin(reader(c, 'x'), [])]).toEqual([null, null, null, null]);
          await runs.begin(reader(c, id), []);
          const [place] = await runs.places(ann, false, [NAME]);
          if (!place) throw new Error('нет места');
          const huge = { ...place, sizeBytes: FILE_LIMITS.totalMax, mime: 'text/csv' };
          expect(await runs.finish(reader(c, id), { status: 'ok', ms: 1, code: CODE, output: OUTPUT, outputCut: false, files: [huge] })).toBe('no-space');
          expect([await row(place.id), await seesRun(ann, id)]).toEqual([undefined, [undefined, undefined]]);
        });

        it('готовый файл в другом ответе: с ним переходит то, из чего он сделан; сам он читателю ответа не закрыт', async () => {
          const [c, f] = [await plain(ann, bob, kim), await work(bob)];
          const id = await answer(c);
          const { file } = await counted(c, id, [f]);
          await files.pass(file);
          await answer(c, { read: [`file:${file}`] });
          expect([await shutTo(bob, c), await shutTo(kim, c)]).toEqual([[], [1, 2]]);
          // И в чате, где исходного файла никто не называл.
          const other = await plain(ann, bob, kim);
          await answer(other, { read: [`file:${file}`] });
          expect(await shutTo(kim, other)).toEqual([1]);
        });

        it('право на исходный файл: второй взгляд видит отнятый доступ и журнал не пишет', async () => {
          const f = await upload(await plain(bob), 'смета.txt', bob);
          await allow(f.id, ann);
          const c = await plain(ann);
          const at = reader(c, await answer(c));
          expect((await memory.openFile(at, f.id))?.file).toMatchObject({ id: f.id, name: 'смета.txt' });
          journal.records.length = 0;
          expect(await memory.stillOpen(at, f.id)).toBe(true);
          await deny(f.id, ann);
          expect([await memory.stillOpen(at, f.id), await memory.stillOpen(at, 'x'), journal.records.length]).toEqual([false, false, 0]);
        });
      });

      it('ответ по скрытой вещи раскрыть нельзя; раскрытый до этого читателю тоже не виден (Т05.28)', async () => {
        const [c, f] = [await plain(ann, bob, kim), await work(bob)];
        const id = await answer(c, { read: [`file:${f}`] });
        await good(chats.openAnswer(ann, c, id, 'one'));
        await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [f]);
        expect(await chats.getMessage(kim, c, id)).toEqual({ ok: false, error: 'not-found' });
        expect((await good(chats.getMessage(ann, c, id))).forOthers).toBe('hidden');
        expect(await chats.openAnswer(ann, c, id, 'following')).toEqual({ ok: false, error: 'hidden-source' });
      });

      it('у спросившего забрали доступ к источнику: ответ закрыт и ему, раскрыть нельзя, поиск и пересказ — тоже нет; вернули — открыт (8005068671)', async () => {
        const f = await upload(await plain(bob), 'смета.txt', bob);
        await admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [f.id]);
        await allow(f.id, ann, kim);
        const c = await plain(ann, bob, kim);
        await answer(c, { text: OPEN, held: [] });
        const id = await answer(c, { read: [`file:${f.id}`], text: SECRET, held: [[1, 1]] });
        await good(memory.putSummary(ann, c, { uptoSeq: 2, text: SECRET, responder: { connectionId: null, provider: 'anthropic', model: 'm' } }));
        expect([await shutTo(ann, c), (await found(ann, SECRET)).includes(id)]).toEqual([[], true]);
        await deny(f.id, ann);
        expect([await shutTo(ann, c), await shutTo(bob, c), await shutTo(kim, c)]).toEqual([[2], [], []]);
        expect(JSON.stringify([await chats.readMessages(ann, c), await chats.getMessage(ann, c, id), await memory.getSummary(ann, c)])).not.toContain(SECRET);
        expect((await found(ann, SECRET)).includes(id)).toBe(false);
        expect(await chats.openAnswer(ann, c, id, 'one')).toEqual({ ok: false, error: 'closed-to-you' });
        // Новый пересказ без закрытого ответа встаёт на место прежнего, и с меньшим номером; с ним, но без отметки — не отдаётся.
        const by = { connectionId: null, provider: 'anthropic' as const, model: 'm' };
        const index = async (): Promise<string> => JSON.stringify((await memory.indexCandidates(ann)).filter((e) => e.ref === `chat:${c}`));
        expect(await index()).not.toContain(SECRET);
        expect(await memory.putSummary(ann, c, { uptoSeq: 2, text: SECRET, responder: by })).toEqual({ ok: false, error: 'not-found' });
        expect(await memory.putSummary(ann, c, { uptoSeq: 1, text: 'без закрытого', omitted: [2], responder: by })).toEqual({ ok: false, error: 'bad-summary' });
        expect((await good(memory.putSummary(ann, c, { uptoSeq: 1, text: 'только первое', responder: by }))).text).toBe('только первое');
        expect(await good(memory.putSummary(ann, c, { uptoSeq: 2, text: 'без закрытого', omitted: [2], responder: by }))).toMatchObject({ uptoSeq: 2, omitted: [2] });
        expect(await good(memory.getSummary(ann, c))).toMatchObject({ text: 'без закрытого', omitted: [2] });
        expect(await index()).toContain('без закрытого');
        await allow(f.id, ann);
        expect(await shutTo(ann, c)).toEqual([]);
        // Стёртого файла и ответа без записи он не теряет.
        await admin.query('DELETE FROM "thing" WHERE "id" = $1', [f.id]);
        await good(chats.appendMessage(ann, c, { role: 'agent', parts: [] }));
        expect([await shutTo(ann, c), await shutTo(kim, c)]).toEqual([[], [2, 3]]);
      }, 20_000);

      it('раскрыл, а доступ забрали потом: остальным ответ открыт, ему закрыт; закрыть обратно можно, раскрыть снова — когда доступ вернут (Т05.51)', async () => {
        const f = await upload(await plain(bob), 'смета.txt', bob);
        await admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [f.id]);
        await allow(f.id, ann);
        const c = await plain(ann, bob, kim);
        const id = await answer(c, { read: [`file:${f.id}`], text: SECRET, held: [] });
        await answer(c, { read: [`file:${f.id}`], held: [] });
        const all = async (): Promise<number[][]> => [await shutTo(ann, c), await shutTo(bob, c), await shutTo(kim, c)];
        await good(chats.openAnswer(ann, c, id, 'one'));
        // Написан по раскрытому, файла не открывал: остальным открыт (Т05.52), спросившему без доступа — нет.
        await answer(c, { text: SECRET, held: [[1, 1]] });
        await good(memory.putSummary(ann, c, { uptoSeq: 3, text: SECRET, omitted: [2], responder: { connectionId: null, provider: 'anthropic', model: 'm' } }));
        expect(await all()).toEqual([[], [], [2]]);
        await deny(f.id, ann);
        expect(await all()).toEqual([[1, 2, 3], [], [2]]);
        expect(JSON.stringify(await chats.getMessage(kim, c, id))).toContain(SECRET);
        expect(JSON.stringify([await chats.readMessages(ann, c), await chats.getMessage(ann, c, id), await memory.getSummary(ann, c)])).not.toContain(SECRET);
        expect([(await found(ann, SECRET)).includes(id), (await found(kim, SECRET)).includes(id)]).toEqual([false, true]);
        // Вернули доступ — открыт и ему, раскрывать заново не нужно.
        await allow(f.id, ann);
        expect(await all()).toEqual([[], [], [2]]);
        await deny(f.id, ann);
        for (const scope of ['one', 'following'] as const) expect(await chats.openAnswer(ann, c, id, scope)).toEqual({ ok: false, error: 'closed-to-you' });
        expect(await good(chats.closeAnswer(ann, c, id, 'one'))).toEqual({ answers: 1 });
        expect(await all()).toEqual([[1, 2, 3], [], [1, 2]]);
        for (const scope of ['one', 'following'] as const) expect(await chats.openAnswer(ann, c, id, scope)).toEqual({ ok: false, error: 'closed-to-you' });
        await allow(f.id, ann);
        expect(await good(chats.openAnswer(ann, c, id, 'following'))).toEqual({ answers: 2 });
        expect(await all()).toEqual([[], [], []]);
      });

      it('что закрыто смотрящему и какие чаты опирались на вещь: по этому открытая страница узнаёт о перемене прав (5.35)', async () => {
        const f = await upload(await plain(bob), 'смета.txt', bob);
        await admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [f.id]);
        await allow(f.id, ann);
        const [c, other] = [await plain(ann, bob), await plain(ann, bob)];
        const id = await answer(c, { read: [`file:${f.id}`], held: [] });
        await answer(other, { held: [] });
        const view = async (who: Person) => {
          const v = await chats.closedView(who, c);
          return v === null ? null : { own: v.own, from: v.from, answers: [...v.answers].map(([a, x]) => [a, x.absent]) };
        };
        expect([await view(ann), await view(bob), await view(kim)]).toEqual([{ own: true, from: 1, answers: [] }, { own: false, from: 1, answers: [] }, null]);
        await deny(f.id, ann);
        await allow(c, kim);
        expect([await view(ann), await view(kim)]).toEqual([{ own: true, from: 1, answers: [[id, false]] }, { own: false, from: 1, answers: [[id, false]] }]);
        await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [f.id]);
        expect((await view(kim))?.answers).toEqual([[id, true]]);
        expect(await chats.closedView(ann, 'не-id')).toBeNull();

        expect(await chats.relyingOn([f.id], [c, other])).toEqual([c]);
        expect([await chats.relyingOn([f.id], [other]), await chats.relyingOn([f.id], []), await chats.relyingOn(['не-id'], [c])]).toEqual([[], [], []]);
        // Только названные сообщения, и по тем же правам: скрытого нет и по id.
        const asked = await say(c, 'вопрос');
        const only = async (who: Person, ids: string[]) => (await good(chats.readMessages(who, c, { only: ids }))).messages.map((m) => m.id);
        expect([await only(bob, [id, asked]), await only(kim, [id, asked]), await only(bob, []), await only(bob, ['не-id'])]).toEqual([[asked, id], [asked], [], []]);
      });

      it('личный чат: доступ к файлу забрали — ответ по нему и всё, что на нём стоит, автору закрыто, открыт чат людям или нет; вернули — открыто (Т05.51, Т16.70)', async () => {
        const f = await upload(await plain(bob), 'смета.txt', bob);
        await admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [f.id]);
        await allow(f.id, ann);
        const [c, other] = [await empty(), await empty()];
        await answer(c, { text: OPEN, held: [] });
        const messageId = await say(c, 'посчитай');
        const id = await answer(c, { read: [`file:${f.id}`], text: SECRET, held: [[1, 2]] });
        const input = { messageId, answerId: id, seen: new Map(), reading: { read: new Map(), unreadable: new Set<string>() }, changes: [{ op: 'open', aim: 'смета', deliverable: SECRET }] };
        expect(await tasks.change(ann, c, input)).toMatchObject({ ok: true });
        await answer(c, { text: SECRET, held: [[1, 3]] });
        await answer(c, { text: OPEN, held: [] });
        await good(memory.putSummary(ann, c, { uptoSeq: 5, text: SECRET, responder: { connectionId: null, provider: 'anthropic', model: 'm' } }));
        const agentId = (await chats.defaultAgent(ann)).id;
        /** Где автор и модель по его просьбе видят текст файла: переписка, поиск, пересказ, план, память и запись из другого чата. */
        const seen = async (): Promise<boolean[]> => [
          JSON.stringify([await chats.readMessages(ann, c), await chats.getMessage(ann, c, id)]).includes(SECRET),
          (await found(ann, SECRET)).includes(id),
          JSON.stringify(await memory.getSummary(ann, c)).includes(SECRET),
          JSON.stringify([await tasks.current(ann, c), await tasks.view(ann, c)]).includes(SECRET),
          JSON.stringify((await memory.indexCandidates(ann, { exceptChatId: other })).filter((e) => e.ref === `chat:${c}`)).includes(SECRET),
          JSON.stringify(await memory.readRecord({ actor: ann, agentId, chatId: other }, `chat:${c}`)).includes(SECRET),
        ];
        const [shown, gone] = [Array<boolean>(6).fill(true), Array<boolean>(6).fill(false)];
        expect([await shutTo(ann, c), await seen()]).toEqual([[], shown]);
        await deny(f.id, ann);
        expect([await shutTo(ann, c), await seen()]).toEqual([[3, 4], gone]);
        await allow(f.id, ann);
        expect([await shutTo(ann, c), await seen()]).toEqual([[], shown]);
        await deny(f.id, ann);
        await openAs(c, undefined);
        expect([await shutTo(ann, c), await seen()]).toEqual([[3, 4], gone]);
        expect([await shutTo(bob, c), await shutTo(kim, c)]).toEqual([[], [3, 4, 5]]);
      }, 20_000);

      it('файл скрыт и доступ забрали: в личном чате место ответа автору видно, в открытом людям и в общем ответа для него нет (Т05.28, Т05.51)', async () => {
        const f = await upload(await plain(bob), 'смета.txt', bob);
        await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [f.id]);
        await allow(f.id, ann);
        const [own, common] = [await empty(), await plain(ann, bob)];
        const [mine, shared] = [await answer(own, { read: [`file:${f.id}`], text: SECRET, held: [] }), await answer(common, { read: [`file:${f.id}`], text: SECRET, held: [] })];
        await deny(f.id, ann);
        expect(await shutTo(ann, own)).toEqual([1]);
        expect(JSON.stringify(await good(chats.getMessage(ann, own, mine)))).not.toContain(SECRET);
        expect(await chats.getMessage(ann, common, shared)).toEqual({ ok: false, error: 'not-found' });
        await openAs(own, undefined);
        expect(await chats.getMessage(ann, own, mine)).toEqual({ ok: false, error: 'not-found' });
      });

      it('журнал не записался — ответ не открыт', async () => {
        const [c, f] = [await plain(ann, kim), await work()];
        const id = await answer(c, { read: [`file:${f}`] });
        journal.down = true;
        await expect(chats.openAnswer(ann, c, id, 'one')).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
        journal.down = false;
        expect(await shutTo(kim, c)).toEqual([1]);
      });

      it('открытый личный чат: до открытия закрыто всё с первого закрытого, после — по записи о запросе', async () => {
        const { a, b } = await example();
        await openAs(a, undefined);
        await answer(a, { held: [] });
        await answer(a);
        await answer(a, { read: [`chat:${b}`] });
        expect(await shutTo(bob, a)).toEqual([7, 8, 9, 10, 12, 13]);
        const tenth = (await good(chats.readMessages(ann, a, { limit: 100 }))).messages.find((m) => m.seq === 10)?.id ?? '';
        await memory.noteRequest(ann, tenth, { held: [] });
        expect(await shutTo(bob, a)).toContain(10);
      });

      it('открытый личный чат: раскрытый ответ виден, возврат «личное» раскрытие стирает', async () => {
        const { a } = await example();
        const seventh = (await good(chats.readMessages(ann, a, { limit: 100 }))).messages.find((m) => m.seq === 7)?.id ?? '';
        expect(await chats.openAnswer(ann, a, seventh, 'one')).toEqual({ ok: false, error: 'not-found' });
        await openAs(a, undefined);
        await good(chats.openAnswer(ann, a, seventh, 'one'));
        expect(await shutTo(bob, a)).toEqual([8, 9, 10]);
        done(await personal.setVisibility(ann, a, 'personal', undefined));
        await openAs(a, undefined);
        expect(await shutTo(bob, a)).toEqual([7, 8, 9, 10]);
      });
    });

    it('строка памяти, которая при «строго» закрыла бы новый ответ, в индекс не идёт; при «обычно» и другим чатам — идёт (5.27, Т05.43)', async () => {
      const a = await empty();
      const other = async (title: string, recorded: boolean): Promise<`chat:${string}`> => {
        const { id } = await good(chats.createChat(ann, { title, personal: false }));
        await good(chats.appendMessage(ann, id, { role: 'person', parts: [{ type: 'text', text: 'вопрос' }] }));
        if (recorded) await answer(id);
        else await good(chats.appendMessage(ann, id, { role: 'agent', parts: [] }));
        return `chat:${id}`;
      };
      const [clean, unknown] = [await other('С записью', true), await other('Без записи', false)];
      const lines = async (exceptChatId: string): Promise<boolean[]> => {
        const refs = (await memory.indexCandidates(ann, { exceptChatId })).map((c) => c.ref);
        return [clean, unknown].map((x) => refs.includes(x));
      };
      expect(await lines(a)).toEqual([true, true]);
      await openAs(a, undefined);
      expect(await lines(a)).toEqual([true, true]);
      done(await personal.setHide(ann, a, 'any', undefined));
      expect(await lines(a)).toEqual([true, false]);
      expect(await lines(clean.slice(5))).toEqual([false, true]);
      // И правда закрыла бы.
      await answer(a, { line: [clean], held: [] });
      await answer(a, { line: [unknown], held: [] });
      expect(await shutTo(bob, a)).toEqual([2]);
    });

    it('граница открытия (sharedFrom): номер первого сообщения после открытия; повторная смена её не двигает, возврат стирает', async () => {
      const from = async (): Promise<unknown> => (await admin.query('SELECT "sharedFrom"::int AS "n" FROM "chat" WHERE "id" = $1', [chat])).rows[0]?.n;
      expect(await from()).toBeNull();
      await openAs(chat, undefined, 'hidden');
      const n = await from();
      const next = await good(chats.appendMessage(ann, chat, { role: 'person', parts: [{ type: 'text', text: 'после' }] }));
      expect(next.seq).toBe(n);
      await openAs(chat, 'any');
      expect(await from()).toBe(n);
      done(await personal.setVisibility(ann, chat, 'personal', undefined));
      expect(await from()).toBeNull();
    });

    it('план открытого чата: закрыто то же, что в переписке, по выбору автора; задач до границы не видно (Т07.31, Т05.34, Т05.43)', async () => {
      const [a, b] = [await empty(), await empty(ann, 'Чат Б')];
      /** Просьба, ответ на неё и задача, которую агент в нём завёл. */
      const plan = async (aim: string, source: { read?: string[]; line?: string[] } = {}): Promise<void> => {
        const messageId = await say(a, aim);
        const answerId = await answer(a, source);
        const changes = [{ op: 'open', aim, deliverable: 'итог' }];
        expect(await tasks.change(ann, a, { messageId, answerId, seen: new Map(), reading: { read: new Map(), unreadable: new Set() }, changes })).toMatchObject({ ok: true });
      };
      const aims = async (who: Person): Promise<(string | null)[]> => {
        const r = await tasks.view(who, a);
        if (!r.ok) throw new Error(r.error);
        return r.value.tasks.map((t) => t.aim);
      };
      await plan('без опоры');
      await plan('по строке', { line: [`chat:${b}`] });
      await plan('по чату Б', { read: [`chat:${b}`] });
      expect(await tasks.view(bob, a)).toEqual({ ok: false, error: 'not-found' });
      await openAs(a, undefined);
      expect([await aims(bob), await aims(master), await aims(ann)]).toEqual([['без опоры', 'по строке', null], ['без опоры', 'по строке', null], ['без опоры', 'по строке', 'по чату Б']]);
      done(await personal.setHide(ann, a, 'any', undefined));
      expect(await aims(bob)).toEqual(['без опоры', null, null]);
      done(await personal.setVisibility(ann, a, 'personal', undefined));
      await open(a, 'public', ann, 'new');
      expect([await aims(bob), await tasks.viewOne(bob, a, 1)]).toEqual([[], { ok: true, value: null, canEdit: false }]);
      await plan('после открытия');
      // Чат Б бобу закрыт, и всё после опоры на него тоже: от новой задачи видно место, прежних нет вовсе.
      expect([await aims(bob), await aims(ann)]).toEqual([[null], ['без опоры', 'по строке', 'по чату Б', 'после открытия']]);
      await openAs(b, undefined);
      expect(await aims(bob)).toEqual(['после открытия']);
    });

    it('открытый чат не получает личного автора из индекса памяти', async () => {
      const b = await empty(ann, 'Чат Б секретный');
      await say(b, 'что-то');
      await good(memory.putSummary(ann, b, { uptoSeq: 1, text: HIDDEN, responder: { connectionId: null, provider: 'anthropic', model: 'm' } }));
      const index = async (): Promise<string> => JSON.stringify(await memory.indexCandidates(ann, { exceptChatId: chat }));
      expect(await index()).toContain(HIDDEN);
      await openAs(chat, undefined);
      expect(await index()).not.toMatch(new RegExp(`${HIDDEN}|секретный`));
    });

    it('поиск: выданный и видимый публичный чат — по словам; закрытый ответ и прежняя часть — нет, и страницей с них тоже; невидимое — нет', async () => {
      const word = `слово${randomUUID().slice(0, 8)}`;
      const [a, b] = [await empty(), await empty()];
      const mine = await say(a, `${word} моё`);
      const ok = await answer(a, { text: `${word} открыто` });
      const shut = await answer(a, { text: `${word} закрыто`, read: [`chat:${b}`] });
      const next = async (who: Person, id: string): Promise<boolean> => (await base.search(who.id, { q: word, cursor: `2m.${id}` })).ok;
      // Чужой личный чат: никому, и Мастеру.
      for (const who of [bob, master]) expect([await found(who, word), await next(who, ok)]).toEqual([[], false]);
      await openAs(a, undefined, 'hidden');
      await good(things.share(ann, a, bob.id));
      for (const who of [bob, master]) {
        expect((await found(who, word)).sort()).toEqual([mine, ok].sort());
        expect([await next(who, ok), await next(who, shut)]).toEqual([true, false]);
      }
      expect(await found(ann, word)).toHaveLength(3);
      expect(await found(kim, word)).toEqual([]);

      // Публичный чат никто не выдавал; прежняя часть закрыта; категория чужой роли прячет его целиком.
      const c = await empty();
      const before = await say(c, `${word} прежнее`);
      await open(c, 'public', ann, 'new');
      const after = await say(c, `${word} новое`);
      expect([await found(kim, word), await next(kim, after), await next(kim, before)]).toEqual([[after], true, false]);
      const category = (await good(things.createCategory(master, { name: `Чужая ${randomUUID()}` }))).id;
      await role(`Роль ${randomUUID()}`, [category], bob);
      await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [c, category]);
      expect([await found(kim, word), await next(kim, after)]).toEqual([[], false]);
      expect(await found(bob, word)).toContain(after);
    }, 30_000);
  });

  it('возврат чата рабочий файл не забирает: он уже компании (Т08.30); сам вопрос — в files.integration.test.ts', async () => {
    const a = await work(chat, 'смета ремонта.txt');
    await open(chat, 'public');
    done(await personal.setVisibility(ann, chat, 'personal', undefined));
    expect([(await files.get(master, a.id)).ok, (await files.get(bob, a.id)).ok]).toEqual([true, false]);
  });

  it('хранилище заперто: предупреждение видно, открыть нельзя; коллега открытый чат не читает; вернуть «личное» можно; после кода всё снова читается', async () => {
    const file = await upload(chat);
    const other = await newChat();
    await open(other, 'public');
    docker('restart', container);
    await waitKeys();
    const { confirm } = asked(await personal.setVisibility(ann, chat, 'public', undefined, 'all'));
    await expect(personal.setVisibility(ann, chat, 'public', confirm, 'all')).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(files.answerOrigin(ann, [file.id], 'work')).rejects.toBeInstanceOf(PersonalClosedError);
    expect([(await row(chat))?.personalOrigin, (await row(file.id))?.personalOrigin]).toEqual([true, true]);
    await expect(chats.readMessages(bob, other)).rejects.toBeInstanceOf(PersonalClosedError);
    done(await personal.setVisibility(ann, other, 'personal', undefined));
    expect(await reads(bob, other)).toBe('not-found');
    expect((await keys.open(code, master)).ok).toBe(true);
    done(await personal.setVisibility(ann, chat, 'public', confirm, 'all'));
    expect(await reads(bob, chat)).toBe(WORDS);
  }, 60_000);
});
