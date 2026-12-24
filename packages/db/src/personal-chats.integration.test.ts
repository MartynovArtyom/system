// Интеграционные тесты личного чата (карточка 5.15; Т05.27, Т11.36, Т16.26, Т16.45, Т08.22, Т08.30; договор #290 7960013098 и
// решение тимлида там же) на настоящих PostgreSQL и OpenBao: открытие только с подтверждением, круг, шифрование, возврат,
// файлы вместе с историей, ответ «личное или рабочее». Нет docker — тест падает.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  openDatabase, PersonalClosedError, SEALED_CHAT_TITLE,
  type AccessRequests, type Base, type Chats, type Database, type Files, type Memory, type OpeningHistory, type OpeningNotice, type PersonalChatResult, type PersonalChats, type PersonalKeys,
  type Roles, type StoredFile, type Tasks, type ThingPropertiesStore, type Things,
} from './index.js';
import { openPlaces } from './chats.js';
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
    async function answer(id: string, o: { read?: string[]; line?: string[]; text?: string; owner?: Person } = {}): Promise<string> {
      const owner = o.owner ?? ann;
      const m = await good(chats.appendMessage(owner, id, { role: 'agent', parts: [{ type: 'text', text: o.text ?? 'ответ' }], responder: { connectionId: null, provider: 'anthropic', model: 'm-1' } }));
      expect(await memory.noteSources(owner, id, m.id, 'line', o.line ?? [])).toBe(true);
      if (o.read) expect(await memory.noteSources(owner, id, m.id, 'read', o.read)).toBe(true);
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

    it('личный файл: прочитанный закрывает при любом выборе, строка о нём — только при «строго»; рабочий не закрывает', async () => {
      const elsewhere = await empty();
      const [mine, other] = [await upload(elsewhere, 'анализы.txt'), await work(elsewhere)];
      const a = await empty();
      await answer(a, { read: [`file:${other.id}`] });
      await answer(a, { line: [`thing:${mine.id}`] });
      expect(await ask(a)).toMatchObject({ answers: { total: 2, hidden: { read: 0, any: 1 }, unknown: 0 }, mentioned: { files: 1, chats: 0 } });
      await answer(a, { read: [`file:${mine.id}`] });
      expect(await ask(a)).toMatchObject({ answers: { total: 3, hidden: { read: 1, any: 2 }, unknown: 0 }, mentioned: { files: 1, chats: 0 } });
      await openAs(a, undefined);
      expect(await shutTo(bob, a)).toEqual([3]);
      // Файл стал рабочим — закрывать из-за него нечего.
      await good(files.answerOrigin(ann, [mine.id], 'work'));
      expect(await shutTo(bob, a)).toEqual([]);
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

    it('Б открыт только с нового сообщения — он закрыт; чат, который личным не был, не закрывает', async () => {
      const [a, b, plain] = [await empty(), await empty(), (await good(chats.createChat(ann, { title: 'Общий', personal: false }))).id];
      await answer(a, { read: [`chat:${plain}`] });
      await answer(a, { read: [`chat:${b}`] });
      await say(b, 'прежнее');
      await open(b, 'public', ann, 'new');
      expect((await ask(a)).answers.hidden).toEqual({ read: 1, any: 1 });
      await open(b, 'public', ann, 'all');
      expect((await ask(a)).answers.hidden).toEqual({ read: 0, any: 0 });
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

    it('чужой чат в опоре записывается только сам: его источников и ответов без записи он не приносит', async () => {
      const his = await empty(bob);
      await good(chats.appendMessage(bob, his, { role: 'agent', parts: [] }));
      const a = await empty();
      await answer(a, { read: [`chat:${his}`] });
      const kinds = await admin.query<{ kind: string; sourceId: string }>('SELECT "kind", "sourceId" FROM "chat_source" WHERE "chatId" = $1', [a]);
      expect(kinds.rows.filter((r) => r.kind !== 'agent')).toEqual([{ kind: 'chat', sourceId: his }]);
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

  describe('«личное или рабочее» (Т16.26, Т16.45)', () => {
    const word = async (who: Person, q: string): Promise<string[]> => {
      const r = await base.search(who.id, { q } as never);
      return r.ok ? r.value.items.map((i) => ('messageId' in i ? i.messageId : i.id)) : [r.error];
    };

    it('спрашивается только о файле из личного чата и только автора; «личное» ничего не открывает и больше не спрашивается', async () => {
      const file = await upload(chat);
      const work = await upload(await newChat(ann, false));
      expect([(await good(files.get(ann, file.id))).ask, (await good(files.get(ann, work.id))).ask]).toEqual([true, false]);
      expect(await files.asks(ann, [file.id, work.id])).toEqual(new Set([file.id]));
      expect(await files.asks(bob, [file.id])).toEqual(new Set());
      journal.records.length = 0;
      for (const [who, ids] of [[bob, [file.id]], [master, [file.id]], [ann, [file.id, randomUUID()]], [ann, []], [ann, ['не id']]] as const) {
        expect(await files.answerOrigin(who, ids, 'work')).toEqual({ ok: false, error: 'not-found' });
      }
      expect(await files.answerOrigin(ann, [file.id, work.id], 'work')).toEqual({ ok: false, error: 'answered' });
      expect((await good(files.get(ann, file.id))).ask).toBe(true);
      await good(files.answerOrigin(ann, [file.id], 'personal'));
      expect(await good(files.get(ann, file.id))).toMatchObject({ ask: false, personal: true });
      expect((await files.get(master, file.id)).ok).toBe(false);
      expect(await files.answerOrigin(ann, [file.id], 'work')).toEqual({ ok: false, error: 'answered' });
      expect(journal.records.map((r) => [r.action, r.change])).toEqual([['file.origin-answered', { origin: { after: 'personal' } }]]);
    });

    it('«рабочее»: та же вещь с тем же ключом байтов, коллегам закрыта, Мастеру открыта, получает категории роли и общий поиск', async () => {
      const category = (await good(things.createCategory(master, { name: `Загрузки ${randomUUID()}` }))).id;
      const roleId = await role(`Роль ${randomUUID()}`, [category], ann);
      await admin.query('INSERT INTO "role_upload_category" ("roleId", "categoryId") VALUES ($1, $2)', [roleId, category]);
      const [a, b] = [await upload(chat, 'смета ремонта.txt'), await upload(chat, 'договор.txt')];
      const { key } = await good(files.access(ann, a.id));
      expect(await base.saveText(a.id, 'сумма ремонта крыши', false, key)).toBe('ready');
      journal.records.length = 0;
      await good(files.answerOrigin(ann, [b.id, a.id], 'work'));
      for (const who of [ann, master]) {
        const got = await good(files.access(who, a.id));
        expect([got.key, got.file]).toMatchObject([key, { name: 'смета ремонта.txt', personal: false, ask: false }]);
      }
      expect(await files.get(bob, a.id)).toEqual({ ok: false, error: 'not-found' });
      expect(await row(a.id)).toEqual({ title: 'смета ремонта.txt', visibility: 'personal', personalOrigin: false });
      expect((await good(things.get(ann, a.id))).categoryIds).toEqual([category]);
      const raw = await admin.query('SELECT "sealedKey", "nameSealed", "originAnswer" FROM "file" WHERE "id" = $1', [a.id]);
      expect(raw.rows).toEqual([{ sealedKey: null, nameSealed: null, originAnswer: 'work' }]);
      expect(actions()).toEqual(['file.origin-answered', 'file.origin-answered']);

      // Текст извлекается заново; начатое до ответа извлечение шифротекста не оставит.
      const ids: string[] = [];
      let after: string | null = null;
      for (;;) {
        const next: Awaited<ReturnType<Base['nextPendingText']>> = await base.nextPendingText(after, true);
        if (next === null) break;
        if (next.id === a.id && next.source !== 'locked') expect([next.source.key, next.source.sealed]).toEqual([key, false]);
        ids.push((after = next.id));
      }
      expect(ids).toContain(a.id);
      await base.saveText(a.id, 'сумма ремонта крыши', false, key);
      expect((await admin.query('SELECT 1 FROM "file_text" WHERE "id" = $1', [a.id])).rowCount).toBe(0);
      expect(await base.saveText(a.id, 'сумма ремонта крыши', false, null)).toBe('ready');
      expect((await admin.query('SELECT "textSealed", "text" FROM "file_text" WHERE "id" = $1', [a.id])).rows).toEqual([{ textSealed: null, text: 'сумма ремонта крыши' }]);
      expect([await word(master, 'крыши'), await word(bob, 'крыши')]).toEqual([[a.id], []]);
      // Возврат чата рабочий файл не забирает: он уже компании (Т08.30).
      await open(chat, 'public');
      done(await personal.setVisibility(ann, chat, 'personal', undefined));
      expect([(await files.get(master, a.id)).ok, (await files.get(bob, a.id)).ok]).toEqual([true, false]);
    });

    it('журнал не записался — ни один файл не изменился; два ответа разом — один', async () => {
      const [a, b] = [await upload(chat), await upload(chat)];
      journal.down = true;
      await expect(files.answerOrigin(ann, [a.id, b.id], 'work')).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
      journal.down = false;
      expect(await files.asks(ann, [a.id, b.id])).toEqual(new Set([a.id, b.id]));
      expect((await row(a.id))?.personalOrigin).toBe(true);
      const two = await Promise.all([files.answerOrigin(ann, [a.id, b.id], 'work'), files.answerOrigin(ann, [b.id, a.id], 'personal')]);
      expect(two.filter((r) => r.ok)).toHaveLength(1);
      expect(two.find((r) => !r.ok)).toEqual({ ok: false, error: 'answered' });
    });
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
