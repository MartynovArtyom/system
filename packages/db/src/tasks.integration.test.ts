// Узлы задач в чате (карточка 6.43; Т07.28, Т07.29, Т05.26) на настоящих PostgreSQL и OpenBao: шифр у личного чата, слова из
// сообщения, версия, набор целиком, права, запертое хранилище. Нет docker — тест падает, а не пропускается.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDatabase, PersonalClosedError, ROLE_ID_SECRET, SECRET_ID_SECRET, type ChatTask, type Chats, type Database, type Memory, type PersonalKeys, type TaskRead, type Tasks } from './index.js';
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

const OWN_DB = 'system_tasks_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const reading: TaskRead = { read: new Map(), unreadable: new Set() };
const quiet = () => undefined;

interface Person {
  readonly id: string;
  readonly email: string;
}

describe.skipIf(url === '')('узлы задач на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let chats: Chats;
  let tasks: Tasks;
  let memory: Memory;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let alice: Person;
  let bob: Person;

  async function waitKeys(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      try {
        if ((await fetch(`${address}/v1/sys/seal-status`)).status === 200) return;
      } catch {
        // ещё стартует
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('OpenBao не поднялся за 20 с');
  }

  async function person(email: string): Promise<Person> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }

  async function newChat(personal: boolean, owner = alice): Promise<string> {
    const c = await chats.createChat(owner, personal ? {} : { title: 'Общий', personal });
    if (!c.ok) throw new Error(c.error);
    return c.value.id;
  }

  /** Сообщение человека и ответ агента на него. */
  async function turn(chatId: string, text: string, owner = alice): Promise<{ messageId: string; answerId: string }> {
    const said = await chats.appendMessage(owner, chatId, { role: 'person', parts: [{ type: 'text', text }] });
    const answer = await chats.appendMessage(owner, chatId, { role: 'agent', status: 'streaming', parts: [] });
    if (!said.ok || !answer.ok) throw new Error('сообщение не записано');
    // Ответ с записью, на что он опирался: ни на что (5.25). Без записи он закрыт всем, кроме спросившего.
    expect(await memory.noteSources(owner, chatId, answer.value.id, 'line', [])).toBe(true);
    expect(await memory.noteRequest(owner, answer.value.id, { held: [] })).toBe(true);
    return { messageId: said.value.id, answerId: answer.value.id };
  }

  const current = async (chatId: string, who = alice): Promise<readonly ChatTask[]> => {
    const r = await tasks.current(who, chatId);
    if (!r.ok) throw new Error(r.error);
    return r.value;
  };
  const seenOf = (list: readonly ChatTask[]): Map<number, number> => new Map(list.map((t) => [t.number, t.version]));

  beforeAll(async () => {
    const port = await freePort();
    address = `http://127.0.0.1:${port}`;
    container = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${keysConfig()}`,
      '--memory', '128m', '--memory-swap', '128m', keysImage(), 'server');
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
    tasks = db.openTasks(journal, keys);
    memory = db.openMemory(journal, keys);
    master = await person('master@example.invalid');
    alice = await person('alice@example.invalid');
    bob = await person('bob@example.invalid');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const created = await keys.create({ id: master.id, email: master.email });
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

  it('личный чат: в базе ни слова открыто, слова человека — из сообщения целиком; у неличного — открыто', async () => {
    const words = `SECRETWORDS ${'длинно '.repeat(1000)}`;
    for (const personal of [true, false]) {
      const chatId = await newChat(personal);
      const t = await turn(chatId, words);
      const made = await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'SECRETAIM' }] });
      expect(made).toMatchObject({ ok: true, value: [{ number: 1, status: 'filling', version: 1 }] });
      const raw = await admin.query<{ t: string; b: string }>(`SELECT row_to_json(s)::text AS t, coalesce(encode("sealed", 'escape'), '') AS b FROM "chat_task" s WHERE "chatId" = $1`, [chatId]);
      expect(`${raw.rows[0]?.t}${raw.rows[0]?.b}`.includes('SECRETAIM')).toBe(!personal);
      expect(raw.rows[0]?.t).not.toContain('SECRETWORDS');
      const [task] = await current(chatId);
      expect(task?.messages).toMatchObject([{ id: t.messageId, text: words }]);
      expect(task?.doc.aim).toBe('SECRETAIM');
    }
  });

  it('запись по устаревшей версии отклонена и возвращает нынешнюю задачу; из двух сразу проходит одна', async () => {
    const chatId = await newChat(true);
    const t = await turn(chatId, 'задача');
    const change = (seen: Map<number, number>, aim: string) => tasks.change(alice, chatId, { ...t, seen, reading, changes: [{ op: 'fill', node: 'T1', aim }] });
    await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'раз' }] });
    const old = seenOf(await current(chatId));
    expect(await change(old, 'два')).toMatchObject({ ok: true, value: [{ version: 2 }] });
    expect(await change(old, 'три')).toMatchObject({ ok: false, error: 'changed', value: [{ version: 2, doc: { aim: 'два' } }] });
    expect(await change(new Map(), 'три')).toMatchObject({ ok: false, error: 'changed' });
    const now = seenOf(await current(chatId));
    const both = await Promise.all([change(now, 'четыре'), change(now, 'пять')]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    expect((await current(chatId))[0]?.version).toBe(3);
    // Две новые задачи сразу: номер не повторился, проигравший видит отказ, а не сбой.
    const opened = await Promise.all(['a', 'b'].map((aim) => tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim }] })));
    expect(opened.some((r) => r.ok)).toBe(true);
    const numbers = (await current(chatId)).map((x) => x.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('отказ одному изменению — не записано ничего', async () => {
    const chatId = await newChat(true);
    const t = await turn(chatId, 'задача');
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'раз' }, { op: 'status', node: 'new', status: 'done' }] })).toMatchObject({ ok: false, error: 'refused', at: 1, code: 'bad-transition' });
    expect(await current(chatId)).toEqual([]);
  });

  it('после перезапуска — то же; из законченных отдаётся последняя', async () => {
    const chatId = await newChat(true);
    const t = await turn(chatId, 'задача');
    const done = [{ op: 'open', aim: 'a', deliverable: 'b' }, ...['awaiting-ok', 'working', 'done'].map((status) => ({ op: 'status', node: 'new', status }))];
    for (let i = 0; i < 2; i += 1) expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: done })).toMatchObject({ ok: true, value: [{ status: 'done' }] });
    // До приёма ответа в базе «в работе» (6.44, Т07.26); чужой закрыть не может, второй раз закрывать нечего.
    expect((await current(chatId)).map((x) => [x.number, x.status])).toEqual([[1, 'working'], [2, 'working']]);
    expect(await tasks.one(alice, chatId, 1, t.answerId)).toMatchObject({ ok: true, value: { status: 'done' } });
    expect(await tasks.accept(bob, chatId, t.answerId)).toEqual([]);
    expect(await tasks.accept(alice, chatId, t.answerId)).toMatchObject([{ number: 1, status: 'done', version: 2 }, { number: 2, status: 'done', version: 2 }]);
    expect(await tasks.accept(alice, chatId, t.answerId)).toEqual([]);
    await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'идёт' }] });
    const before = await current(chatId);
    expect(before.map((x) => [x.number, x.status])).toEqual([[2, 'done'], [3, 'filling']]);
    const again = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    try {
      expect(await again.openTasks(journal, again.openPersonalKeys(journal, { address })).current(alice, chatId)).toEqual({ ok: true, value: before });
    } finally {
      await again.close();
    }
  });

  it('чужому, Мастеру и в чате уведомлений — как будто чата нет; чужое сообщение и чужой файл не подставить', async () => {
    const chatId = await newChat(false);
    const t = await turn(chatId, 'задача');
    const open = { ...t, seen: new Map<number, number>(), reading, changes: [{ op: 'open' }] };
    for (const who of [bob, master]) {
      expect(await tasks.current(who, chatId)).toEqual({ ok: false, error: 'not-found' });
      expect(await tasks.change(who, chatId, open)).toEqual({ ok: false, error: 'not-found' });
    }
    const other = await turn(await newChat(true), 'другой чат');
    expect(await tasks.change(alice, chatId, { ...open, messageId: other.messageId })).toEqual({ ok: false, error: 'not-found' });
    expect(await tasks.change(alice, chatId, { ...open, changes: [{ op: 'open', materials: [{ file: other.messageId, scope: 'весь' }] }] })).toMatchObject({ ok: false, code: 'unknown-file' });
    await admin.query('ALTER TABLE "thing" DISABLE TRIGGER USER');
    await admin.query('UPDATE "thing" SET "system" = true WHERE "id" = $1', [chatId]);
    await admin.query('ALTER TABLE "thing" ENABLE TRIGGER USER');
    expect(await tasks.current(alice, chatId)).toEqual({ ok: false, error: 'not-found' });
  });

  async function upload(chatId: string, name: string): Promise<string> {
    const files = db.openFiles(journal, keys);
    const ticket = await files.beginUpload(alice, chatId, name);
    if (!ticket.ok) throw new Error(ticket.error);
    const f = await files.register(alice, ticket.value, { sizeBytes: 5, mime: 'text/plain' });
    if (!f.ok) throw new Error(f.error);
    await files.pass(f.value.id);
    return f.value.id;
  }
  it('материал — только живой файл этого чата', async () => {
    const chatId = await newChat(true);
    const [a, b] = [await upload(chatId, 'a.txt'), await upload(chatId, 'b.txt')];
    expect((await db.openFiles(journal, keys).remove(alice, b)).ok).toBe(true);
    const t = await turn(chatId, 'x');
    const open = (file: string) => tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', materials: [{ file, scope: 'весь' }] }] });
    expect(await open(b)).toMatchObject({ ok: false, code: 'unknown-file' });
    expect((await open(a)).ok).toBe(true);
  });

  it('у поля хранится номер ответа, в котором его записали; ответ другого чата — как несуществующий (Т07.31)', async () => {
    const chatId = await newChat(true);
    const first = await turn(chatId, 'x');
    await tasks.change(alice, chatId, { ...first, seen: new Map(), reading, changes: [{ op: 'open', aim: 'a' }] });
    const second = await turn(chatId, 'y');
    await tasks.change(alice, chatId, { ...second, seen: new Map([[1, 1]]), reading, changes: [{ op: 'fill', node: 'T1', deliverable: 'b' }] });
    expect((await current(chatId))[0]?.doc.writtenIn).toEqual({ aim: 2, deliverable: 4 });
    const other = await turn(await newChat(true), 'z');
    expect(await tasks.change(alice, chatId, { ...second, answerId: other.answerId, seen: new Map([[1, 2]]), reading, changes: [{ op: 'fill', node: 'T1', deliverable: 'c' }] })).toEqual({ ok: false, error: 'not-found' });
  });

  it('готовые: список по 50, новые первыми, дальше по номеру; старая открывается поправкой; чужому — как будто чата нет (Т07.26, Т07.33)', async () => {
    const chatId = await newChat(false);
    const t = await turn(chatId, 'задача');
    const made = await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'a', deliverable: 'первая' }, ...['awaiting-ok', 'working', 'done'].map((status) => ({ op: 'status', node: 'new', status }))] });
    expect(made.ok).toBe(true);
    await tasks.accept(alice, chatId, t.answerId);
    await admin.query(`INSERT INTO "chat_task" ("chatId", "number", "status", "formatVersion", "content") SELECT "chatId", n, "status", "formatVersion", "content" FROM "chat_task", generate_series(2, 52) n WHERE "chatId" = $1`, [chatId]);
    const first = await tasks.finished(alice, chatId);
    expect(first).toMatchObject({ ok: true, value: { more: true } });
    if (!first.ok) return;
    expect([first.value.tasks.length, first.value.tasks[0]?.number, first.value.tasks.at(-1)?.number]).toEqual([50, 52, 3]);
    expect(await tasks.finished(alice, chatId, 3)).toEqual({ ok: true, value: { tasks: [2, 1].map((number) => ({ number, deliverable: 'первая', written: [{ seq: 2, text: 'первая' }] })), more: false } });
    const one = await tasks.one(alice, chatId, 1);
    expect(one).toMatchObject({ ok: true, value: { number: 1, status: 'done', messages: [{ text: 'задача' }] } });
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map([[1, 2]]), reading, changes: [{ op: 'fill', node: 'T1', deliverable: 'иначе' }] })).toMatchObject({ ok: true, value: [{ number: 1, status: 'filling' }] });
    expect(await tasks.one(alice, chatId, 99)).toEqual({ ok: true, value: null });
    for (const who of [bob, master]) {
      expect(await tasks.finished(who, chatId)).toEqual({ ok: false, error: 'not-found' });
      expect(await tasks.one(who, chatId, 1)).toEqual({ ok: false, error: 'not-found' });
    }
  });

  it('прочитанное копится в узле; устаревшую и готовую задачу не трогает; недочитанную не закрыть (6.44, Т07.28)', async () => {
    const chatId = await newChat(true);
    const file = await upload(chatId, 'a.txt');
    const t = await turn(chatId, 'прочитай весь');
    const part = (from: number, to: number): TaskRead => ({ read: new Map([[file, { spans: [[from, to]], total: 100 }]]), unreadable: new Set() });
    const open = [{ op: 'open', materials: [{ file, scope: 'весь', whole: true }], aim: 'a', deliverable: 'b' }, ...['awaiting-ok', 'working'].map((status) => ({ op: 'status', node: 'new', status }))];
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: open })).toMatchObject({ ok: true });
    expect(await tasks.markRead(alice, chatId, t.answerId, new Map([[1, 7]]), part(0, 60))).toEqual([]);
    expect(await tasks.markRead(bob, chatId, t.answerId, new Map([[1, 1]]), part(0, 60))).toEqual([]);
    expect(await tasks.markRead(alice, chatId, t.answerId, new Map([[1, 1]]), part(0, 60))).toMatchObject([{ number: 1, version: 2 }]);
    // Того же самого второй раз не пишет.
    expect(await tasks.markRead(alice, chatId, t.answerId, new Map([[1, 2]]), part(10, 60))).toEqual([]);
    const done = (r: TaskRead) => tasks.change(alice, chatId, { ...t, seen: new Map([[1, 2]]), reading: r, changes: [{ op: 'status', node: 'T1', status: 'done' }] });
    expect(await done(reading)).toMatchObject({ ok: false, code: 'not-read', detail: `file ${file}: read 0-60 of 100` });
    expect(await done(part(60, 100))).toMatchObject({ ok: true, value: [{ status: 'done', version: 3 }] });
    await tasks.accept(alice, chatId, t.answerId);
    expect(await tasks.markRead(alice, chatId, t.answerId, new Map([[1, 3]]), part(0, 100))).toEqual([]);
  });

  it('warnOnly (7.5, Т07.61): недочитанная задача закрывается', async () => {
    const chatId = await newChat(true);
    const file = await upload(chatId, 'b.txt');
    const t = await turn(chatId, 'прочитай весь');
    const changes = [{ op: 'open', materials: [{ file, scope: 'весь', whole: true }], aim: 'a', deliverable: 'b' }, ...['awaiting-ok', 'working', 'done'].map((status) => ({ op: 'status', node: 'new', status }))];
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes })).toMatchObject({ ok: false, code: 'not-read' });
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, warnOnly: true, changes })).toMatchObject({ ok: true, value: [{ status: 'done' }] });
  });

  it('правка человека (6.45, Т07.27, Т07.31): версия, журнал без текста, без отличий — ничего; журнал лежит — правки нет', async () => {
    const chatId = await newChat(true);
    const t = await turn(chatId, 'задача');
    const plan = [{ op: 'open', aim: 'a', deliverable: 'b' }, { op: 'plan', node: 'new', items: [{ deliverable: 'раз' }, { deliverable: 'два' }] }];
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: plan })).toMatchObject({ ok: true });
    const records = () => journal.records.filter((r) => r.action === 'chat.task-edited');
    const from = records().length;
    const change = [{ op: 'set', path: '2', deliverable: 'SECRETEDIT' }];
    expect(await tasks.edit(alice, chatId, 1, 1, change)).toMatchObject({ ok: true, value: { version: 2, items: [{ deliverable: 'раз' }, { deliverable: 'SECRETEDIT', byPerson: ['deliverable'] }] } });
    expect(records().slice(from)).toEqual([
      { action: 'chat.task-edited', person: { id: alice.id, label: alice.email }, object: { type: 'thing', id: chatId }, place: { chatId }, change: { task: { after: 1 }, places: { after: 'T1.2 deliverable' } } },
    ]);
    const raw = await admin.query<{ t: string }>('SELECT row_to_json(s)::text AS t FROM "chat_task" s WHERE "chatId" = $1', [chatId]);
    expect(raw.rows[0]?.t).not.toContain('SECRETEDIT');
    // Второй, видевший прежнюю версию, получает нынешнюю.
    expect(await tasks.edit(alice, chatId, 1, 1, [{ op: 'set', path: '', aim: 'x' }])).toMatchObject({ ok: false, error: 'changed', value: { version: 2, aim: 'a' } });
    expect(await tasks.edit(alice, chatId, 1, 2, change)).toMatchObject({ ok: true, value: { version: 2 } });
    expect(await tasks.edit(alice, chatId, 1, 2, [{ op: 'set', path: '7', deliverable: 'x' }])).toEqual({ ok: false, error: 'refused', at: 0, reason: 'unknown-item', field: 'T1.7' });
    expect(await tasks.edit(alice, chatId, 1, 2, [{ op: 'plan', path: '', items: [{ keep: '1' }, { keep: '7' }] }])).toMatchObject({ ok: false, reason: 'unknown-item', item: [1] });
    expect(await tasks.edit(alice, chatId, 9, 1, change)).toEqual({ ok: false, error: 'not-found' });
    for (const who of [bob, master]) expect(await tasks.edit(who, chatId, 1, 2, change)).toEqual({ ok: false, error: 'not-found' });
    journal.down = true;
    try {
      await expect(tasks.edit(alice, chatId, 1, 2, [{ op: 'set', path: '', aim: 'x' }])).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    } finally {
      journal.down = false;
    }
    expect((await current(chatId))[0]).toMatchObject({ version: 2, doc: { aim: 'a' } });
    // Две правки сразу: проходит одна.
    const both = await Promise.all(['x', 'y'].map((aim) => tasks.edit(alice, chatId, 1, 2, [{ op: 'set', path: '', aim }])));
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    // Агент со старой версией правку не затирает.
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map([[1, 2]]), reading, changes: [{ op: 'fill', node: 'T1', aim: 'z' }] })).toMatchObject({ ok: false, error: 'changed' });
  });

  it('план читает владелец и тот, кому открыта переписка; ему закрыто то, что могло опереться на личный файл (Т07.31)', async () => {
    const chatId = await newChat(false);
    const open = (aim: string) => [{ op: 'open', aim, deliverable: 'b' }];
    const before = await turn(chatId, 'раз');
    await tasks.change(alice, chatId, { ...before, seen: new Map(), reading, changes: open('до файла') });
    const after = await turn(chatId, 'два');
    await tasks.change(alice, chatId, { ...after, seen: new Map(), reading, changes: open('после файла') });
    for (const who of [bob, master]) {
      expect(await tasks.view(who, chatId)).toEqual({ ok: false, error: 'not-found' });
      expect(await tasks.viewOne(who, chatId, 1)).toEqual({ ok: false, error: 'not-found' });
    }
    await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [chatId, bob.id]);
    const aims = async (who: Person) => {
      const r = await tasks.view(who, chatId);
      if (!r.ok) throw new Error(r.error);
      return [r.value.closed, r.value.canEdit, r.value.tasks.map((x) => [x.aim, x.closed.length > 0])];
    };
    expect(await aims(bob)).toEqual([false, false, [['до файла', false], ['после файла', false]]]);
    // Источник, которого в базе уже нет, считается личным (5.16).
    const seq = await admin.query<{ seq: string }>('SELECT "seq" FROM "chat_message" WHERE "id" = $1', [after.answerId]);
    const lost = randomUUID();
    await admin.query(`INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq") VALUES ($1, 'file', $3, 'read', $2)`, [chatId, seq.rows[0]?.seq, lost]);
    await admin.query(`INSERT INTO "chat_answer_source" ("messageId", "kind", "sourceId", "via") VALUES ($1, 'file', $2, 'read')`, [after.answerId, lost]);
    expect(await aims(bob)).toEqual([false, false, [['до файла', false], [null, true]]]);
    expect(await aims(alice)).toEqual([false, true, [['до файла', false], ['после файла', false]]]);
    // Правка владельца закрытое не открывает; чужой не правит.
    expect(await tasks.edit(alice, chatId, 2, 1, [{ op: 'set', path: '', aim: 'после файла, поправлено' }])).toMatchObject({ ok: true });
    expect((await aims(bob))[2]).toEqual([['до файла', false], [null, true]]);
    expect(await tasks.edit(bob, chatId, 1, 1, [{ op: 'set', path: '', aim: 'x' }])).toEqual({ ok: false, error: 'not-found' });
    // Опору не проверить — закрыт весь план, и спросившему: доступ к опоре могли забрать и у него (5.25).
    await admin.query('ALTER TABLE "chat_source" RENAME TO "chat_source_off"');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await tasks.view(bob, chatId)).toEqual({ ok: true, value: { tasks: [], finished: [], more: false, canEdit: false, closed: true } });
      expect(await tasks.viewOne(bob, chatId, 1)).toEqual({ ok: true, value: null, canEdit: false });
      expect(await tasks.view(alice, chatId)).toMatchObject({ ok: true, value: { tasks: [], closed: true } });
    } finally {
      log.mockRestore();
      await admin.query('ALTER TABLE "chat_source_off" RENAME TO "chat_source"');
    }
  });

  it('пойманный или ещё не проверенный файл в плане виден только хозяину: другому ни имени, ни номера (5.8, Т17.24)', async () => {
    const chatId = await newChat(false);
    const file = await upload(chatId, 'смета.txt');
    const t = await turn(chatId, 'раз');
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'a', deliverable: 'b', materials: [{ file, scope: 'весь' }] }] })).toMatchObject({ ok: true });
    await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [chatId, bob.id]);
    const seen = async (who: Person) => {
      const r = await tasks.view(who, chatId);
      return r.ok ? r.value.tasks[0]?.given.materials[0] : r.error;
    };
    const open = { closed: false, fileId: file, name: 'смета.txt' };
    for (const state of ['checking', 'quarantined', 'ready']) {
      await admin.query('UPDATE "file" SET "state" = $2 WHERE "id" = $1', [file, state]);
      expect(await seen(alice)).toMatchObject(open);
      if (state === 'ready') expect(await seen(bob)).toMatchObject(open);
      else expect(await seen(bob)).toEqual({ closed: true });
    }
  });

  /** Перевести узлы по порядку до «готово». */
  const finish = (...nodes: string[]) => nodes.flatMap((node) => ['awaiting-ok', 'working', 'done'].map((status) => ({ op: 'status', node, status })));

  it('готовые в плане — страницей, новые первыми, без задач в один шаг (Т07.47); имя личного файла видит владелец', async () => {
    const chatId = await newChat(true);
    const file = await upload(chatId, 'личный.txt');
    const first = await turn(chatId, 'x');
    const open = (deliverable: string) => [
      { op: 'open', aim: 'a', deliverable, materials: [{ file, scope: 'весь' }] },
      { op: 'plan', node: 'new', items: [{ deliverable: 'раз' }, { deliverable: 'два' }] },
      { op: 'status', node: 'new', status: 'awaiting-ok' },
    ];
    for (const d of ['первая', 'вторая']) expect(await tasks.change(alice, chatId, { ...first, seen: new Map(), reading, changes: open(d) })).toMatchObject({ ok: true });
    const t = await turn(chatId, 'ок');
    const changes = [1, 2].flatMap((n) => [{ op: 'status', node: `T${n}`, status: 'working' }, ...finish(`T${n}.1`, `T${n}.2`)]);
    expect(await tasks.change(alice, chatId, { ...t, seen: seenOf(await current(chatId)), reading, changes })).toMatchObject({ ok: true });
    // Задача в один шаг, самая новая: на экране её нет, модель её находит (Т07.33).
    expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'a', deliverable: 'в один шаг' }, ...finish('new')] })).toMatchObject({ ok: true });
    // Пока ответ не принят, экран видит их «в работе» (Т07.26).
    expect(await tasks.view(alice, chatId)).toMatchObject({ ok: true, value: { tasks: [{ number: 1, status: 'working' }, { number: 2, status: 'working' }, { number: 3, status: 'working' }], finished: [] } });
    await tasks.accept(alice, chatId, t.answerId);
    const shown = [{ number: 2, deliverable: 'вторая', closed: false }, { number: 1, deliverable: 'первая', closed: false }];
    expect(await tasks.view(alice, chatId)).toMatchObject({ ok: true, value: { tasks: [], finished: shown, more: false } });
    expect(await tasks.view(alice, chatId, 2)).toMatchObject({ ok: true, value: { tasks: [], finished: [{ number: 1 }] } });
    expect(await tasks.finished(alice, chatId)).toMatchObject({ ok: true, value: { tasks: [{ number: 3 }, { number: 2 }, { number: 1 }] } });
    expect(await tasks.viewOne(alice, chatId, 1)).toMatchObject({ ok: true, canEdit: true, value: { status: 'done', waits: false, given: { messages: [{ text: 'x' }], materials: [{ closed: false, fileId: file, name: 'личный.txt' }] } } });
    expect(await tasks.viewOne(alice, chatId, 99)).toEqual({ ok: true, value: null, canEdit: true });
    // Страница полна и «есть ещё» верно, сколько бы задач в один шаг ни стояло между показанными.
    await admin.query(
      `INSERT INTO "chat_task" ("chatId", "number", "status", "formatVersion", "sealed", "planned")
       SELECT "chatId", n, 'done', "formatVersion", "sealed", n % 2 = 0 FROM "chat_task", generate_series(4, 101) n WHERE "chatId" = $1 AND "number" = 1`,
      [chatId],
    );
    const page = async (before?: number) => {
      const r = await tasks.view(alice, chatId, before);
      return r.ok ? [r.value.finished.map((x) => x.number), r.value.more] : r.error;
    };
    const even = Array.from({ length: 49 }, (_, i) => 100 - 2 * i);
    expect(await page()).toEqual([[...even, 2], true]);
    expect(await page(2)).toEqual([[1], false]);
    // Записано до признака — остаётся в списке.
    await admin.query('UPDATE "chat_task" SET "planned" = NULL WHERE "chatId" = $1 AND "number" = 3', [chatId]);
    expect(await page(4)).toEqual([[3, 2, 1], false]);
  });

  it('агент ждёт человека: после смены плана агентом или правки руками, до нового сообщения (Т07.48)', async () => {
    const chatId = await newChat(true);
    const waits = async (who = alice): Promise<unknown> => {
      const [all, one] = [await tasks.view(who, chatId), await tasks.viewOne(who, chatId, 1)];
      if (!all.ok || !one.ok) throw new Error('план не открыт');
      expect(all.value.tasks[0]?.waits).toBe(one.value?.waits);
      return one.value?.waits;
    };
    const t = await turn(chatId, 'сделай');
    const plan = [{ op: 'plan', node: 'new', items: [{ deliverable: 'раз' }, { deliverable: 'два' }] }];
    await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'a', deliverable: 'b' }, ...plan] });
    // Ещё заполняется: ждать нечего.
    expect(await waits()).toBe(false);
    await tasks.change(alice, chatId, { ...t, seen: seenOf(await current(chatId)), reading, changes: [{ op: 'status', node: 'T1', status: 'awaiting-ok' }] });
    expect(await waits()).toBe(true);
    // Ответил — агент больше не ждёт, хотя статус сменит только в своём ответе.
    const next = await turn(chatId, 'ок');
    expect(await waits()).toBe(false);
    await tasks.change(alice, chatId, { ...next, seen: seenOf(await current(chatId)), reading, changes: [{ op: 'status', node: 'T1', status: 'working' }] });
    expect(await waits()).toBe(false);
    // Правка посреди ответа; ничего не изменившая правка не в счёт.
    const version = (await current(chatId))[0]?.version ?? 0;
    expect(await tasks.edit(alice, chatId, 1, version, [{ op: 'set', path: '', aim: 'a' }])).toMatchObject({ ok: true, value: { version, waits: false } });
    expect(await tasks.edit(alice, chatId, 1, version, [{ op: 'set', path: '1', deliverable: 'иначе' }])).toMatchObject({ ok: true, value: { version: version + 1, waits: true } });
    expect(await waits()).toBe(true);
    // Продолжение того же ответа агента — не слова человека.
    await chats.appendMessage(alice, chatId, { role: 'agent', status: 'done', parts: [{ type: 'text', text: 'ответ' }] });
    expect(await waits()).toBe(true);
    await turn(chatId, 'продолжай');
    expect(await waits()).toBe(false);
  });

  it('человек отправил запрос заново (6.48): «дано» ссылается на новое сообщение; пересланное — только если текст тот же', async () => {
    for (const same of [true, false]) {
      const chatId = await newChat(true);
      const text = 'Ответь. Он пишет: привет всем';
      const t = await turn(chatId, text);
      const forwarded = [{ start: 'привет', end: 'всем' }];
      expect(await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open', aim: 'a', forwarded }] })).toMatchObject({ ok: true });
      await chats.updateMessage(alice, t.answerId, { status: 'done', parts: [{ type: 'text', text: 'плохо' }] });
      const next = same ? text : 'Ответь иначе';
      const put = await chats.replaceLast(alice, chatId, { answerId: t.answerId, edited: !same, person: { role: 'person', parts: [{ type: 'text', text: next }] }, agent: { role: 'agent', status: 'streaming', parts: [] } });
      if (!put.ok) throw new Error(put.error);
      const now = { messageId: put.value.person.id, answerId: put.value.agent.id };
      const [task] = await current(chatId);
      expect(task?.messages).toMatchObject([{ id: now.messageId, text: next }]);
      expect(task?.doc.given.messages).toEqual([now.messageId]);
      expect(task?.doc.given.forwarded.map((f) => f.messageId)).toEqual(same ? [now.messageId] : []);
      // Следующая запись хранит уже новое сообщение, и добавить его ещё раз нельзя.
      expect(await tasks.change(alice, chatId, { ...now, seen: seenOf(await current(chatId)), reading, changes: [{ op: 'fill', node: 'T1', deliverable: 'b' }] })).toMatchObject({ ok: true });
      expect((await current(chatId))[0]?.doc.given.messages).toEqual([now.messageId]);
    }
  });

  describe('план, у которого закрытое коллегам лежит под ключом автора отдельно (6.138, Т19.01)', () => {
    type Closed = { path: string; field: string; value: unknown }[];
    /** Общий ключ пишет только вторая версия, поэтому строку в её виде тест собирает сам, доступом Системы. */
    async function opened(ownerId: string, content: unknown): Promise<Buffer> {
      const ids = new Map((await admin.query<{ name: string; value: string }>('SELECT "name", "value" FROM "system_secret"')).rows.map((r) => [r.name, r.value]));
      const post = async (path: string, body: unknown, token = ''): Promise<{ data: { ciphertext: string }; auth: { client_token: string } }> => {
        const r = await fetch(`${address}/v1/${path}`, { method: 'POST', headers: token === '' ? {} : { 'X-Vault-Token': token }, body: JSON.stringify(body) });
        expect(r.status).toBe(200);
        return (await r.json()) as { data: { ciphertext: string }; auth: { client_token: string } };
      };
      const { client_token } = (await post('auth/approle/login', { role_id: ids.get(ROLE_ID_SECRET), secret_id: ids.get(SECRET_ID_SECRET) })).auth;
      const b64 = (x: string): string => Buffer.from(x).toString('base64');
      const r = await post('personal/encrypt/opened', { plaintext: b64(JSON.stringify(content)), associated_data: b64(ownerId) }, client_token);
      return Buffer.from(`opened:${r.data.ciphertext}`);
    }
    const mine = async (ownerId: string, value: unknown): Promise<Buffer> => Buffer.from(await keys.encryptPersonal(ownerId, Buffer.from(JSON.stringify(value))));
    /** Часть под ключом автора: её место — чат и номер задачи. */
    const own = async (ownerId: string, chatId: string, places: unknown, number = 1): Promise<string> => (await mine(ownerId, { chatId, number, places })).toString('utf8');
    const put = async (chatId: string, sealed: Buffer, version = 2, number = 1): Promise<void> => {
      await admin.query('UPDATE "chat_task" SET "sealed" = $2, "formatVersion" = $3 WHERE "chatId" = $1 AND "number" = $4', [chatId, sealed, version, number]);
    };
    const sealedOf = async (chatId: string, number = 1): Promise<{ sealed: Buffer; formatVersion: number }> =>
      (await admin.query<{ sealed: Buffer; formatVersion: number }>('SELECT "sealed", "formatVersion" FROM "chat_task" WHERE "chatId" = $1 AND "number" = $2', [chatId, number])).rows[0] as never;

    /** Личный чат, открытый Бобу: задача с планом, её «зачем» и «что отдаёт» второго пункта закрыты ему. */
    async function shared(email: string): Promise<{ author: Person; chatId: string; before: readonly ChatTask[]; closed: Closed; doc: Record<string, unknown> }> {
      const author = await person(email);
      const chatId = await newChat(true, author);
      const t = await turn(chatId, 'сделай', author);
      const made = await tasks.change(author, chatId, { ...t, seen: new Map(), reading, changes: [
        { op: 'open', aim: 'ЗАЧЕМ', deliverable: 'отчёт', done_when: 'сдан' },
        { op: 'plan', node: 'new', items: [{ deliverable: 'первый' }, { deliverable: 'ВТОРОЙ' }] },
      ] });
      expect(made).toMatchObject({ ok: true });
      await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [chatId, bob.id]);
      // Как после «поделиться» (5.15): чат больше не личный по происхождению, прежние слова всё ещё зашифрованы.
      await admin.query('UPDATE "thing" SET "personalOrigin" = false WHERE "id" = $1', [chatId]);
      const before = await current(chatId, author);
      const doc = structuredClone(before[0]?.doc) as unknown as { aim: unknown; items: { deliverable: unknown }[] };
      doc.aim = null;
      (doc.items[1] as { deliverable: unknown }).deliverable = null;
      const closed = [{ path: '', field: 'aim', value: 'ЗАЧЕМ' }, { path: '2', field: 'deliverable', value: 'ВТОРОЙ' }];
      return { author, chatId, before, closed, doc: doc as never };
    }
    /** Слова, с которых началась задача, тоже под общим ключом: так их закроет вторая версия. */
    async function openWords(ownerId: string, chatId: string): Promise<void> {
      const r = await admin.query<{ id: string; sealed: Buffer }>(`SELECT "id", "sealed" FROM "chat_message" WHERE "chatId" = $1 AND "sealed" IS NOT NULL AND "role" = 'person'`, [chatId]);
      for (const m of r.rows) {
        const words = JSON.parse(Buffer.from(await keys.decryptPersonal(ownerId, m.sealed)).toString('utf8')) as unknown;
        await admin.query('UPDATE "chat_message" SET "sealed" = $2 WHERE "id" = $1', [m.id, await opened(ownerId, words)]);
      }
    }
    const lostFile = randomUUID();
    const places = (closed: Closed): unknown => closed.map(({ path, field }) => ({ path, field }));
    const seen = async (who: Person, chatId: string) => {
      const r = await tasks.view(who, chatId);
      if (!r.ok) throw new Error(r.error);
      return r.value.tasks.map((x) => ({ aim: x.aim, deliverable: x.deliverable, closed: x.closed, items: x.items.map((i) => [i.deliverable, i.closed]) }));
    };

    it('автору и модели — та же задача; ключ автора стёрт — коллеге видно открытое, остальное закрыто; автор пишет прежним видом', async () => {
      const { author, chatId, before, closed, doc } = await shared('split-a@example.invalid');
      await put(chatId, await opened(author.id, { doc, closed: places(closed), own: await own(author.id, chatId, closed) }));
      expect(await current(chatId, author)).toEqual(before);
      const all = [{ aim: 'ЗАЧЕМ', deliverable: 'отчёт', closed: [], items: [['первый', []], ['ВТОРОЙ', []]] }];
      expect(await seen(author, chatId)).toEqual(all);
      expect(await seen(bob, chatId)).toEqual(all);
      // Правка автора: строка снова целиком под его ключом, ничего не потеряно.
      expect(await tasks.edit(author, chatId, 1, 1, [{ op: 'set', path: '', deliverable: 'отчёт-2' }])).toMatchObject({ ok: true });
      const row = await sealedOf(chatId);
      expect([row.formatVersion, row.sealed.toString('utf8').startsWith('vault:v')]).toEqual([1, true]);
      expect((await current(chatId, author))[0]?.doc).toMatchObject({ aim: 'ЗАЧЕМ', deliverable: 'отчёт-2', items: [{ deliverable: 'первый' }, { deliverable: 'ВТОРОЙ' }] });

      await put(chatId, await opened(author.id, { doc, closed: places(closed), own: await own(author.id, chatId, closed) }));
      await openWords(author.id, chatId);
      await keys.deletePersonalKey(author.id);
      expect(await seen(bob, chatId)).toEqual([{ aim: null, deliverable: 'отчёт', closed: ['aim'], items: [['первый', []], [null, ['deliverable']]] }]);
      expect(await tasks.viewOne(bob, chatId, 1)).toMatchObject({ ok: true, value: { aim: null, deliverable: 'отчёт' } });
      // Автору и модели — отказ: план без этих мест записать нельзя.
      await expect(tasks.current(author, chatId)).rejects.toThrow('ключа нет');
      await expect(tasks.view(author, chatId)).rejects.toThrow('ключа нет');
      await expect(tasks.edit(author, chatId, 1, 2, [{ op: 'set', path: '', deliverable: 'x' }])).rejects.toThrow('ключа нет');
    });

    it('материал закрывается целиком: ни файла, ни объёма, ни прочитанного', async () => {
      const { author, chatId, before, doc } = await shared('split-m@example.invalid');
      const value = { fileId: randomUUID(), scope: 'ГЛАВА 3', read: { whole: true } };
      const given = { ...before[0]?.doc.given, materials: [{ writtenIn: 2 }] };
      const closed = [{ path: 'given.0', field: 'material', value }];
      await put(chatId, await opened(author.id, { doc: { ...doc, given }, closed: places(closed), own: await own(author.id, chatId, closed) }));
      expect((await current(chatId, author))[0]?.doc.given.materials).toEqual([{ ...value, writtenIn: 2 }]);
      // Возвращённое проходит те же правила, что и обычно: файла нет — чужому закрыт.
      expect(await tasks.view(bob, chatId)).toMatchObject({ ok: true, value: { tasks: [{ given: { materials: [{ closed: true }] } }] } });
      await openWords(author.id, chatId);
      await keys.deletePersonalKey(author.id);
      const r = await tasks.view(bob, chatId);
      expect(r).toMatchObject({ ok: true, value: { tasks: [{ given: { materials: [{ closed: true }] } }] } });
      expect(JSON.stringify(r)).not.toContain('ГЛАВА');
    });

    it('место из части под ключом автора закрыто коллеге по правам, хотя часть и открылась', async () => {
      const { author, chatId, before, closed, doc } = await shared('split-r@example.invalid');
      await put(chatId, await opened(author.id, { doc, closed: places(closed), own: await own(author.id, chatId, closed) }));
      const lost = randomUUID();
      const seq = before[0]?.doc.writtenIn.aim;
      const answer = await admin.query<{ id: string }>('SELECT "id" FROM "chat_message" WHERE "chatId" = $1 AND "seq" = $2', [chatId, seq]);
      await admin.query(`INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq") VALUES ($1, 'file', $3, 'read', $2)`, [chatId, seq, lost]);
      await admin.query(`INSERT INTO "chat_answer_source" ("messageId", "kind", "sourceId", "via") VALUES ($1, 'file', $2, 'read')`, [answer.rows[0]?.id, lost]);
      expect((await seen(bob, chatId)).map((x) => x.aim)).toEqual([null]);
      expect((await seen(author, chatId)).map((x) => x.aim)).toEqual(['ЗАЧЕМ']);
    });

    it('части не сходятся, не тот ключ, часть другой задачи или чата — ошибка, а не план с дырой', async () => {
      const { author, chatId, closed, doc } = await shared('split-b@example.invalid');
      const good = await own(author.id, chatId, closed);
      const one = (path: string, field: string, value: unknown = 'x') => ({ path, field, value });
      const whole = async (list: Closed) => ({ doc, closed: places(list), own: await own(author.id, chatId, list) });
      const wrong: [string, unknown][] = [
        ['лишнее место', { doc, closed: places(closed.slice(0, 1)), own: good }],
        ['места не хватает', { doc, closed: places(closed), own: await own(author.id, chatId, closed.slice(0, 1)) }],
        ['дважды одно место', { doc, closed: places(closed), own: await own(author.id, chatId, [closed[0], closed[0]]) }],
        ['нет такого пункта', await whole([one('7', 'result')])],
        ['нет такого поля', await whole([one('', 'items')])],
        ['нет такого материала', await whole([one('given.5', 'material', { fileId: lostFile, scope: '' })])],
        ['материал без файла', await whole([one('given.0', 'material')])],
        ['другой чат', { doc, closed: places(closed), own: await own(author.id, randomUUID(), closed) }],
        ['другая задача', { doc, closed: places(closed), own: await own(author.id, chatId, closed, 2) }],
        ['пустая часть', { doc, closed: places(closed), own: (await mine(author.id, null)).toString('utf8') }],
        ['закрытое под общим ключом', { doc, closed: places(closed), own: (await opened(author.id, { chatId, number: 1, places: closed })).toString('utf8') }],
        ['ключ другого', { doc, closed: places(closed), own: await own(bob.id, chatId, closed) }],
        ['нет части', { doc, closed: places(closed) }],
      ];
      const rows: [string, Buffer][] = [];
      for (const [what, content] of wrong) rows.push([what, await opened(author.id, content)]);
      rows.push(['вся строка под ключом автора', await mine(author.id, { doc, closed: places(closed), own: good })]);
      for (const [what, row] of rows) {
        await put(chatId, row);
        for (const who of [author, bob]) await expect(tasks.view(who, chatId), what).rejects.toThrow();
        await expect(tasks.current(author, chatId), what).rejects.toThrow();
      }
    });

    it('«закрыто» — только когда ключа нет: испорчено и ключ создан заново — ошибка и коллеге', async () => {
      const { author, chatId, closed, doc } = await shared('split-e@example.invalid');
      const part = await own(author.id, chatId, closed);
      const row = await opened(author.id, { doc, closed: places(closed), own: part });
      const at = part.length - 6;
      await put(chatId, await opened(author.id, { doc, closed: places(closed), own: `${part.slice(0, at)}${part[at] === 'A' ? 'B' : 'A'}${part.slice(at + 1)}` }));
      await expect(tasks.view(bob, chatId)).rejects.toThrow(/ответ 400/);
      await put(chatId, row);
      await openWords(author.id, chatId);
      await keys.deletePersonalKey(author.id);
      expect((await seen(bob, chatId)).map((x) => [x.aim, x.deliverable])).toEqual([[null, 'отчёт']]);
      // Ключ с тем же именем появился снова: прежнее им не открыть, и это не «стёрт».
      await keys.encryptPersonal(author.id, Buffer.from('новое'));
      await expect(tasks.view(bob, chatId)).rejects.toThrow(/ответ 400/);
    });

    it('задача до границы истории — целиком под ключом автора: коллега её не видит, и без ключа она не роняет ему остальной план', async () => {
      const { author, chatId } = await shared('split-h@example.invalid');
      const later = await turn(chatId, 'ещё', author);
      expect(await tasks.change(author, chatId, { ...later, seen: new Map(), reading, changes: [{ op: 'open', aim: 'ПОЗЖЕ', deliverable: 'письмо' }] })).toMatchObject({ ok: true });
      const list = [{ path: '', field: 'aim', value: 'ПОЗЖЕ' }];
      const second = (await current(chatId, author))[1]?.doc;
      await put(chatId, await opened(author.id, { doc: { ...second, aim: null }, closed: places(list), own: await own(author.id, chatId, list, 2) }), 2, 2);
      const said = await admin.query<{ seq: string; parts: unknown; sealed: Buffer }>('SELECT "seq", "sealed" FROM "chat_message" WHERE "id" = $1', [later.messageId]);
      await admin.query('UPDATE "chat" SET "openFrom" = $2 WHERE "id" = $1', [chatId, said.rows[0]?.seq]);
      // Сообщение после границы вторая версия тоже закроет общим ключом.
      const words = JSON.parse(Buffer.from(await keys.decryptPersonal(author.id, said.rows[0]?.sealed as Buffer)).toString('utf8')) as unknown;
      await admin.query('UPDATE "chat_message" SET "sealed" = $2 WHERE "id" = $1', [later.messageId, await opened(author.id, words)]);
      expect([(await sealedOf(chatId)).formatVersion, (await sealedOf(chatId)).sealed.toString('utf8').startsWith('vault:v')]).toEqual([1, true]);
      expect((await seen(author, chatId)).map((x) => x.aim)).toEqual(['ЗАЧЕМ', 'ПОЗЖЕ']);
      expect((await seen(bob, chatId)).map((x) => x.aim)).toEqual(['ПОЗЖЕ']);
      await keys.deletePersonalKey(author.id);
      expect((await seen(bob, chatId)).map((x) => [x.aim, x.deliverable])).toEqual([[null, 'письмо']]);
      expect(await tasks.viewOne(bob, chatId, 1)).toEqual({ ok: true, value: null, canEdit: false });
    });

    it('слова, с которых началась задача, под стёртым ключом — задача не видна, а не ошибка', async () => {
      const { author, chatId, closed, doc } = await shared('split-w@example.invalid');
      await put(chatId, await opened(author.id, { doc, closed: places(closed), own: await own(author.id, chatId, closed) }));
      await keys.deletePersonalKey(author.id);
      expect(await seen(bob, chatId)).toEqual([]);
    });

    it('хранилище заперто — ошибка и коллеге, а не «закрыто»', async () => {
      const { author, chatId, closed, doc } = await shared('split-z@example.invalid');
      await put(chatId, await opened(author.id, { doc, closed: places(closed), own: await own(author.id, chatId, closed) }));
      docker('restart', container);
      await waitKeys();
      await expect(tasks.view(bob, chatId)).rejects.toThrow(PersonalClosedError);
      expect(await keys.open(code, { id: master.id, email: master.email })).toMatchObject({ ok: true });
      expect((await seen(bob, chatId)).map((x) => x.aim)).toEqual(['ЗАЧЕМ']);
    });
  });

  it('удаляется вместе с чатом', async () => {
    const chatId = await newChat(true);
    await tasks.change(alice, chatId, { ...(await turn(chatId, 'x')), seen: new Map(), reading, changes: [{ op: 'open' }] });
    await admin.query('DELETE FROM "chat" WHERE "id" = $1', [chatId]);
    expect((await admin.query('SELECT 1 FROM "chat_task" WHERE "chatId" = $1', [chatId])).rowCount).toBe(0);
  });

  it('хранилище заперто: задачи личного чата не читаются и не пишутся', async () => {
    const chatId = await newChat(true);
    const t = await turn(chatId, 'x');
    await tasks.change(alice, chatId, { ...t, seen: new Map(), reading, changes: [{ op: 'open' }] });
    docker('restart', container);
    await waitKeys();
    await expect(tasks.current(alice, chatId)).rejects.toThrow(PersonalClosedError);
    await expect(tasks.change(alice, chatId, { ...t, seen: new Map([[1, 1]]), reading, changes: [{ op: 'fill', node: 'T1', aim: 'x' }] })).rejects.toThrow(PersonalClosedError);
    expect(code).not.toBe('');
  });
});
