// Узлы задач в чате (карточка 6.43; Т07.28, Т07.29, Т05.26) на настоящих PostgreSQL и OpenBao: шифр у личного чата, слова из
// сообщения, версия, набор целиком, права, запертое хранилище. Нет docker — тест падает, а не пропускается.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, PersonalClosedError, type ChatTask, type Chats, type Database, type PersonalKeys, type TaskRead, type Tasks } from './index.js';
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
    tasks = db.openTasks(keys);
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
      expect(await again.openTasks(again.openPersonalKeys(journal, { address })).current(alice, chatId)).toEqual({ ok: true, value: before });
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
    await files.settle(f.value.id, 'ready');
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
    expect(await tasks.finished(alice, chatId, 3)).toEqual({ ok: true, value: { tasks: [{ number: 2, deliverable: 'первая' }, { number: 1, deliverable: 'первая' }], more: false } });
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
