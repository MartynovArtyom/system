// Уведомления и непрочитанное на настоящем PostgreSQL (карточка 4.1; Т14.01–Т14.04, Т14.06, Т02.14; договор — #245
// 7944319771, решение 7944334934). Хранилище ключей подменено обратимым: здесь важны правила, а не шифр.
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  listMigrations,
  openDatabase,
  PersonalClosedError,
  type Auth,
  type Chats,
  type Database,
  type LlmConnections,
  type Notifications,
  type PersonalKeys,
  type Things,
} from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}
const OWN_DB = 'system_notifications_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
type Person = { id: string; email: string };
const NEWEST = '1797290000000_notifications';

describe.skipIf(url === '')('уведомления на настоящем PostgreSQL (4.1)', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let chats: Chats;
  let things: Things;
  let llm: LlmConnections;
  let auth: Auth;
  let notes: Notifications;
  let master: Person;
  let locked = false;
  let n = 0;
  const flip = (b: Uint8Array): Uint8Array => b.map((x) => x ^ 0x5a);
  const keys = {
    encryptPersonal: async (_: string, v: Uint8Array) => flip(v),
    decryptPersonal: async (_: string, v: Uint8Array) => flip(v),
    decryptPersonalMany: async (_: string, v: Uint8Array[]) => {
      if (locked) throw new PersonalClosedError();
      return v.map(flip);
    },
  } as unknown as PersonalKeys;

  async function person(prefix = 'p'): Promise<Person> {
    n += 1;
    const email = `${prefix}${n}@example.invalid`;
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id as string, email };
  }
  async function connection(owner: Person): Promise<string> {
    const r = await admin.query<{ id: string }>(
      `INSERT INTO "llm_connection" ("ownerId", "provider", "name", "keySealed", "keyLast4", "role") VALUES ($1, 'openai', 'Рабочий', '\\x00', 'Zq9W', 'main') RETURNING "id"`,
      [owner.id],
    );
    return r.rows[0]?.id as string;
  }
  const value = <T>(r: { ok: true; value: T } | { ok: false; error: string }): T => {
    if (!r.ok) throw new Error(r.error);
    return r.value;
  };
  const chat = async (who: Person, title?: string): Promise<string> => value(await chats.createChat(who, title === undefined ? {} : { title })).id;
  const say = async (who: Person, chatId: string): Promise<string> => value(await chats.appendMessage(who, chatId, { role: 'person', parts: [{ type: 'text', text: 'вопрос' }] })).id;
  const begin = async (who: Person, chatId: string): Promise<string> => value(await chats.appendMessage(who, chatId, { role: 'agent', status: 'streaming', parts: [] })).id;
  const end = async (who: Person, id: string, status: 'done' | 'stopped' | 'error' = 'done', seen = false): Promise<void> => {
    value(await chats.updateMessage(who, id, { status, seen, notify: !seen, parts: [{ type: 'text', text: 'ответ' }], ...(status === 'error' ? { errorReason: 'bad-key' } : {}) }));
  };
  /** Вопрос и законченный ответ; watching — человек смотрел. */
  async function answered(who: Person, chatId: string, watching = false): Promise<string> {
    await say(who, chatId);
    const id = await begin(who, chatId);
    await end(who, id, 'done', watching);
    return id;
  }
  const unread = async (who: Person, chatId: string): Promise<number> => value(await chats.getChat(who, chatId)).unread;
  const all = async (who: Person) => value(await notes.list(who)).notifications;
  const events = async (who: Person) => (await all(who)).filter((x) => x.kind === 'system').map((x) => ({ code: x.code, params: x.params }));

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    await db.migrate();
    journal = memoryJournal();
    chats = db.openChats(journal, keys);
    things = db.openThings(journal);
    llm = db.openLlmConnections(journal, keys);
    notes = db.openNotifications(journal, keys);
    auth = await db.openAuth(journal);
    master = await person('master');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    await admin.query(`INSERT INTO "recovery_code" ("userId", "codeHash") VALUES ($1, 'x')`, [master.id]);
  }, 120_000);
  beforeEach(() => {
    journal.records.length = 0;
    journal.down = false;
    locked = false;
  });
  afterAll(async () => {
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  describe('агент и чат уведомлений (Т14.04)', () => {
    it('один на человека и при одновременных обращениях; создание — в журнале от Системы', async () => {
      const anna = await person();
      const homes = await Promise.all(Array.from({ length: 6 }, () => notes.ensure(anna)));
      expect(new Set(homes.map((h) => `${h.agentId} ${h.chatId}`)).size).toBe(1);
      const { agentId, chatId } = homes[0] as { agentId: string; chatId: string };
      expect(journal.records).toEqual([
        { action: 'thing.created', person: { id: anna.id, label: anna.email }, via: { kind: 'system', id: 'notifications' }, object: { type: 'thing', id: agentId }, change: { kind: { after: 'agent' }, title: { after: 'notifications' } } },
        { action: 'thing.created', person: { id: anna.id, label: anna.email }, via: { kind: 'system', id: 'notifications' }, object: { type: 'thing', id: chatId }, change: { kind: { after: 'chat' }, title: { after: 'notifications' } }, place: { chatId } },
      ]);
    });

    it('журнал недоступен — агента нет; потом создаётся', async () => {
      const anna = await person();
      journal.down = true;
      await expect(notes.ensure(anna)).rejects.toThrow();
      expect((await admin.query('SELECT 1 FROM "thing" WHERE "authorId" = $1', [anna.id])).rowCount).toBe(0);
      journal.down = false;
      await notes.ensure(anna);
      expect((await admin.query('SELECT 1 FROM "thing" WHERE "authorId" = $1 AND "system"', [anna.id])).rowCount).toBe(2);
    });

    it('не меняется, новых чатов с ним нет, в общих списках его нет; ни Мастер, ни другой человек его не видят', async () => {
      const anna = await person();
      const { agentId, chatId } = await notes.ensure(anna);
      const id = await connection(anna);
      const refused = { ok: false, error: 'system-agent' };
      expect(await chats.updateAgent(anna, agentId, { name: 'Иначе' })).toEqual(refused);
      expect(await chats.updateAgent(anna, agentId, { prompt: 'другое' })).toEqual(refused);
      expect(await chats.setAgentModel(anna, agentId, { connectionId: id, model: 'm' })).toEqual(refused);
      expect(await chats.setChatModel(anna, chatId, { connectionId: id, model: 'm' })).toEqual(refused);
      expect(await chats.createChat(anna, { agentId })).toEqual(refused);
      expect((await chats.listAgents(anna)).map((a) => a.id)).not.toContain(agentId);
      expect(value(await chats.listChats(anna)).chats.map((c) => c.id)).not.toContain(chatId);
      expect(value(await chats.getAgent(anna, agentId))).toMatchObject({ system: 'notifications', name: 'notifications' });
      expect(value(await chats.getChat(anna, chatId))).toMatchObject({ system: 'notifications', personal: false, unread: 0 });
      for (const who of [anna, master, await person()]) {
        for (const thing of [agentId, chatId]) {
          expect(await things.get(who, thing)).toEqual({ ok: false, error: 'not-found' });
          expect(await things.update(who, thing, { title: 'Иначе' })).toEqual({ ok: false, error: 'not-found' });
          expect(await things.share(who, thing, master.id)).toEqual({ ok: false, error: 'not-found' });
          expect((await things.list(who)).map((t) => t.id)).not.toContain(thing);
        }
        if (who === anna) continue;
        expect(await chats.getChat(who, chatId)).toEqual({ ok: false, error: 'not-found' });
        expect(await chats.readMessages(who, chatId)).toEqual({ ok: false, error: 'not-found' });
        // По этому же правилу журнал открывает место записи (3.16): только самому человеку.
        expect((await chats.transcriptOpen(who, [chatId])).size).toBe(0);
      }
      expect((await chats.transcriptOpen(anna, [chatId])).has(chatId)).toBe(true);
    });

    it('человек пишет — готовый ответ кодом, всё прочитано; в чужой и обычный чат так не написать', async () => {
      const anna = await person();
      const { chatId } = await notes.ensure(anna);
      const r = value(await notes.explain(anna, chatId, 'что это?'));
      const page = value(await chats.readMessages(anna, chatId));
      expect(page.messages.map((m) => ({ id: m.id, role: m.role, status: m.status, parts: m.parts, event: m.event }))).toEqual([
        { id: r.agent.id, role: 'agent', status: 'done', parts: [], event: { code: 'chat.notifications-only', params: {} } },
        { id: r.person.id, role: 'person', status: 'done', parts: [{ type: 'text', text: 'что это?' }], event: null },
      ]);
      expect(await unread(anna, chatId)).toBe(0);
      expect(await all(anna)).toEqual([]);
      expect(await notes.explain(await person(), chatId, 'x')).toEqual({ ok: false, error: 'not-found' });
      expect(await notes.explain(anna, await chat(anna), 'x')).toEqual({ ok: false, error: 'not-found' });
    });
  });

  describe('непрочитанное и ответы (Т14.01, Т14.02)', () => {
    it('ответ без человека — уведомление и непрочитанное; на глазах — ни того, ни другого', async () => {
      const anna = await person();
      const chatId = await chat(anna, 'План');
      await answered(anna, chatId, true);
      expect([await unread(anna, chatId), await notes.counters(anna)]).toEqual([0, { answers: 0, system: 0 }]);
      const id = await answered(anna, chatId);
      expect([await unread(anna, chatId), await notes.counters(anna)]).toEqual([1, { answers: 1, system: 0 }]);
      expect(await all(anna)).toMatchObject([
        { kind: 'answer', code: 'answer.ready', params: {}, chat: { id: chatId, title: 'План', titleHidden: false, system: false }, messageId: id, read: false },
      ]);
      // Повтор той же записи — отказ, второй строки нет.
      expect(await chats.updateMessage(anna, id, { status: 'done', notify: true })).toEqual({ ok: false, error: 'finished' });
      expect(await all(anna)).toHaveLength(1);
      expect(value(await chats.listChats(anna)).chats.map((c) => c.unread)).toEqual([1]);
      // Заперто хранилище: список есть, названия нет; в таблице уведомлений названия личного чата нет вовсе.
      locked = true;
      expect((await all(anna))[0]?.chat).toEqual({ id: chatId, title: null, titleHidden: true, system: false });
      expect(JSON.stringify((await admin.query('SELECT * FROM "notification"')).rows)).not.toContain('План');
    });

    it('ошибка — answer.failed; остановленный, идущий и чужой ответ — ничего', async () => {
      const anna = await person();
      const chatId = await chat(anna);
      await say(anna, chatId);
      const running = await begin(anna, chatId);
      value(await chats.updateMessage(anna, running, { parts: [{ type: 'text', text: 'нач' }], notify: true }));
      await end(anna, running, 'stopped');
      expect([await all(anna), await unread(anna, chatId)]).toEqual([[], 0]);
      await say(anna, chatId);
      const failed = await begin(anna, chatId);
      expect((await chats.updateMessage(await person(), failed, { status: 'done', notify: true })).ok).toBe(false);
      expect(await all(anna)).toEqual([]);
      await end(anna, failed, 'error');
      expect((await all(anna)).map((x) => x.code)).toEqual(['answer.failed']);
      expect(await unread(anna, chatId)).toBe(1);
    });

    it('конец ответа и уведомление — одной транзакцией: не записалось уведомление — ответ не закончен, повтор пишет оба (4.4)', async () => {
      const anna = await person();
      const chatId = await chat(anna);
      await say(anna, chatId);
      for (const [status, code] of [['done', 'answer.ready'], ['error', 'answer.failed']] as const) {
        const id = await begin(anna, chatId);
        await admin.query('ALTER TABLE "notification" ADD CONSTRAINT "broken" CHECK (false) NOT VALID');
        try {
          await expect(end(anna, id, status)).rejects.toThrow(/broken/);
        } finally {
          await admin.query('ALTER TABLE "notification" DROP CONSTRAINT "broken"');
        }
        expect(value(await chats.getMessage(anna, chatId, id)).status).toBe('streaming');
        const before = [await unread(anna, chatId), (await all(anna)).length];
        await end(anna, id, status);
        expect([await unread(anna, chatId), (await all(anna)).length]).toEqual(before.map((n) => n + 1));
        expect((await all(anna))[0]).toMatchObject({ messageId: id, code });
      }
    });

    it('ответ на глазах: конец и «прочитано» — одной транзакцией, непрочитанным его не видно ни миг', async () => {
      const anna = await person();
      const chatId = await chat(anna);
      await say(anna, chatId);
      for (const status of ['done', 'error'] as const) {
        const id = await begin(anna, chatId);
        // Отметку держит чужая транзакция: запись ответа ждёт её целиком, а не показывает конец раньше отметки.
        await admin.query('BEGIN');
        await admin.query('SELECT 1 FROM "chat_read" WHERE "chatId" = $1 FOR UPDATE', [chatId]);
        const ending = end(anna, id, status, true);
        try {
          await expect.poll(async () => (await admin.query(`SELECT 1 FROM pg_locks WHERE NOT granted`)).rowCount).toBeGreaterThan(0);
          expect(value(await chats.getMessage(anna, chatId, id)).status).toBe('streaming');
          expect(await unread(anna, chatId)).toBe(0);
        } finally {
          await admin.query('COMMIT');
        }
        await ending;
        expect(value(await chats.getMessage(anna, chatId, id)).status).toBe(status);
        expect(await unread(anna, chatId)).toBe(0);
      }
      // Отказ одной записью (limit-reached) — тоже сразу прочитан; без seen — непрочитан.
      const refuse = { role: 'agent', status: 'error', errorReason: 'limit-reached', parts: [] };
      value(await chats.appendMessage(anna, chatId, { ...refuse, seen: true }));
      expect(await unread(anna, chatId)).toBe(0);
      value(await chats.appendMessage(anna, chatId, refuse));
      expect(await unread(anna, chatId)).toBe(1);
      expect(await all(anna)).toEqual([]);
    });

    it('прочитано в чате — гаснет уведомление; прочитано уведомление — гаснет чат и более раннее в нём', async () => {
      const anna = await person();
      const chatId = await chat(anna);
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        await admin.query(
          `INSERT INTO "chat_message" ("chatId", "seq", "role", "status", "formatVersion", "sealed") VALUES ($1, $2, 'agent', 'streaming', 1, '\\x00')`,
          [chatId, i + 1],
        );
        const r = await admin.query<{ id: string }>('SELECT "id" FROM "chat_message" WHERE "chatId" = $1 AND "seq" = $2', [chatId, i + 1]);
        ids.push(r.rows[0]?.id as string);
        await end(anna, ids[i] as string);
      }
      expect(await notes.readChat(anna, chatId, ids[0])).toEqual({ ok: true, value: 2 });
      expect((await all(anna)).map((x) => x.read)).toEqual([false, false, true]);
      // Отметка назад не идёт.
      const second = (await all(anna))[1] as { id: string };
      expect(await notes.readOne(anna, second.id)).toEqual({ ok: true, value: undefined });
      expect(await notes.readChat(anna, chatId, ids[0])).toEqual({ ok: true, value: 1 });
      expect(await notes.counters(anna)).toEqual({ answers: 1, system: 0 });
      expect(value(await notes.list(anna, { unread: true })).notifications.map((x) => x.messageId)).toEqual([ids[2]]);
      expect(await notes.readChat(anna, chatId)).toEqual({ ok: true, value: 0 });
      // Чужое и несуществующее — одинаково.
      const boris = await person();
      expect(await notes.readOne(boris, second.id)).toEqual({ ok: false, error: 'not-found' });
      expect(await notes.readChat(boris, chatId)).toEqual({ ok: false, error: 'not-found' });
      expect(await notes.readChat(anna, chatId, second.id)).toEqual({ ok: false, error: 'not-found' });
      expect(await notes.readChat(master, chatId)).toEqual({ ok: false, error: 'not-found' });
    });

    it('чат прочитан во время ответа — сам ответ потом всё равно непрочитан', async () => {
      const anna = await person();
      const chatId = await chat(anna);
      await say(anna, chatId);
      const id = await begin(anna, chatId);
      await notes.readChat(anna, chatId);
      await notes.readChat(anna, chatId, id);
      await end(anna, id);
      expect([await unread(anna, chatId), await notes.counters(anna)]).toEqual([1, { answers: 1, system: 0 }]);
    });

    it('своё сообщение гасит всё до него; счёт не больше 100', async () => {
      const anna = await person();
      const chatId = await chat(anna);
      await admin.query(
        `INSERT INTO "chat_message" ("chatId", "seq", "role", "status", "formatVersion", "sealed")
         SELECT $1, i, 'agent', 'done', 1, '\\x00' FROM generate_series(1, 130) i`,
        [chatId],
      );
      expect(await unread(anna, chatId)).toBe(100);
      await say(anna, chatId);
      expect(await unread(anna, chatId)).toBe(0);
    });

    it('оборванные перезапуском — answer.failed владельцу; число — как прежде', async () => {
      const anna = await person();
      const chatId = await chat(anna);
      await say(anna, chatId);
      const id = await begin(anna, chatId);
      expect(await chats.interruptStreaming()).toBe(1);
      expect(await all(anna)).toMatchObject([{ kind: 'answer', code: 'answer.failed', messageId: id, read: false }]);
      expect(await chats.interruptStreaming()).toBe(0);
    });

    it('прочитать все: одного вида и вместе; список листается без пропусков и повторов', async () => {
      const anna = await person();
      const owner = await person();
      const id = await connection(owner);
      await llm.grant(owner, id, anna.email);
      for (let i = 0; i < 4; i += 1) await answered(anna, await chat(anna));
      expect(await notes.counters(anna)).toEqual({ answers: 4, system: 1 });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = value(await notes.list(anna, { limit: 2, ...(cursor !== undefined ? { cursor } : {}) }));
        seen.push(...page.notifications.map((x) => x.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(seen).toEqual((await all(anna)).map((x) => x.id));
      expect(new Set(seen).size).toBe(5);
      expect(await notes.list(anna, { cursor: 'не-курсор' })).toEqual({ ok: false, error: 'bad-cursor' });
      await notes.readAll(anna, 'answer');
      expect(await notes.counters(anna)).toEqual({ answers: 0, system: 1 });
      await notes.readAll(anna);
      expect(await notes.counters(anna)).toEqual({ answers: 0, system: 0 });
    });
  });

  describe('системные события (Т14.06, Т02.14)', () => {
    it('доступ к ключу: выдан, забран, подключение удалено — получателю; ключа в событии нет', async () => {
      const anna = await person();
      const boris = await person();
      const id = await connection(anna);
      const base = { name: 'Рабочий', provider: 'openai', from: { id: anna.id, email: anna.email } };
      await llm.grant(anna, id, boris.email);
      await llm.grant(anna, id, boris.email);
      await llm.revoke(anna, id, boris.id);
      await llm.grant(anna, id, boris.email);
      await llm.remove(anna, id);
      expect(await events(boris)).toEqual([
        { code: 'llm-access.revoked', params: { ...base, cause: 'connection-deleted' } },
        { code: 'llm-access.granted', params: { ...base, connectionId: id } },
        { code: 'llm-access.revoked', params: { ...base, cause: 'revoked' } },
        { code: 'llm-access.granted', params: { ...base, connectionId: id } },
      ]);
      expect(await events(anna)).toEqual([]);
      expect(JSON.stringify(await all(boris))).not.toContain('Zq9W');
      // Уведомление — сообщение в чате: номер сообщения тот же, второй копии данных нет.
      const { chatId } = await notes.ensure(boris);
      const page = value(await chats.readMessages(boris, chatId));
      expect(page.messages.map((m) => m.id)).toEqual((await all(boris)).map((x) => x.messageId));
      expect(page.messages.every((m) => m.role === 'system' && m.parts.length === 0)).toBe(true);
      expect(await unread(boris, chatId)).toBe(4);
    });

    it('событие не записалось — выдачи нет (одна транзакция)', async () => {
      const anna = await person();
      const boris = await person();
      const id = await connection(anna);
      await admin.query(`ALTER TABLE "notification" ADD CONSTRAINT "broken" CHECK ("code" <> 'llm-access.granted') NOT VALID`);
      await expect(llm.grant(anna, id, boris.email)).rejects.toThrow();
      await admin.query('ALTER TABLE "notification" DROP CONSTRAINT "broken"');
      expect(await llm.list(boris)).toEqual([]);
      expect(await all(boris)).toEqual([]);
    });

    it('ключ не работает у получателя — владельцу, раз в час на причину; у самого владельца — ничего', async () => {
      const anna = await person();
      const boris = await person();
      const id = await connection(anna);
      await llm.grant(anna, id, boris.email);
      await notes.keyTrouble(anna, id, 'bad-key');
      expect(await events(anna)).toEqual([]);
      await Promise.all([1, 2, 3].map(() => notes.keyTrouble(boris, id, 'bad-key')));
      await notes.keyTrouble(boris, id, 'no-funds');
      const row = (reason: string) => ({
        code: 'llm-key.unavailable',
        params: { connectionId: id, name: 'Рабочий', provider: 'openai', person: { id: boris.id, email: boris.email }, reason },
      });
      expect(await events(anna)).toEqual([row('no-funds'), row('bad-key')]);
      await admin.query(`UPDATE "notification" SET "createdAt" = "createdAt" - interval '61 minutes' WHERE "recipientId" = $1`, [anna.id]);
      await notes.keyTrouble(boris, id, 'bad-key');
      expect(await events(anna)).toHaveLength(3);
      // Подключения уже нет — некому и не о чем.
      await llm.remove(anna, id);
      await notes.keyTrouble(boris, id, 'bad-key');
      expect(await events(anna)).toHaveLength(3);
    });

    it('лимит исчерпан получателем — владельцу раз за период; новая сумма, новый период и другой человек — заново', async () => {
      const anna = await person();
      const boris = await person();
      const vera = await person();
      const id = await connection(anna);
      const limit = { amount: 5, period: 'day', periodStart: new Date('2026-12-22T00:00:00Z'), resetsAt: new Date('2026-12-23T00:00:00Z') };
      await notes.limitReached(boris, id, 'person', limit);
      await notes.limitReached(boris, id, 'person', limit);
      expect(await events(anna)).toEqual([
        {
          code: 'llm-limit.reached',
          params: { connectionId: id, name: 'Рабочий', provider: 'openai', person: { id: boris.id, email: boris.email }, scope: 'person', amount: 5, period: 'day', resetsAt: '2026-12-23T00:00:00.000Z' },
        },
      ]);
      await notes.limitReached(anna, id, 'connection', limit);
      expect(await events(anna)).toHaveLength(1);
      await notes.limitReached(boris, id, 'person', { ...limit, amount: 9 });
      await notes.limitReached(boris, id, 'person', { ...limit, periodStart: new Date('2026-12-23T00:00:00Z') });
      await notes.limitReached(boris, id, 'connection', limit);
      await notes.limitReached(vera, id, 'person', limit);
      expect(await events(anna)).toHaveLength(5);
    });

    it('безопасность — только Мастеру: предел попыток входа раз в час на вид, замена запасного кода', async () => {
      const anna = await person();
      await notes.ensure(anna);
      await notes.signInLimit('password', 'who@example.invalid');
      await notes.signInLimit('password', 'other@example.invalid');
      await notes.signInLimit('address', null);
      const code = (await auth.revokeRecoveryCode(master)) as string;
      const redeemed = await auth.redeemRecoveryCode(code);
      expect(redeemed.ok).toBe(true);
      expect(await events(master)).toEqual([
        { code: 'security.recovery-code', params: { cause: 'recovered' } },
        { code: 'security.recovery-code', params: { cause: 'revoked' } },
        { code: 'security.sign-in-limit', params: { kind: 'address', email: null } },
        { code: 'security.sign-in-limit', params: { kind: 'password', email: 'who@example.invalid' } },
      ]);
      expect(await events(anna)).toEqual([]);
      const dump = JSON.stringify(await all(master));
      expect(dump).not.toContain(code);
      if (redeemed.ok) expect(dump).not.toContain(redeemed.newCode);
    });

    it('роль с опцией «уведомления безопасности» получает то же, что Мастер, роль без неё — нет (5.8, Т14.06)', async () => {
      const [guard, plain] = [await person(), await person()];
      for (const [who, on] of [[guard, true], [plain, false]] as const) {
        const role = await admin.query<{ id: string }>('INSERT INTO "role" ("name", "securityNotices") VALUES ($1, $2) RETURNING "id"', [`Роль ${who.email}`, on]);
        await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2)', [who.id, role.rows[0]?.id]);
        await notes.ensure(who);
      }
      const since = new Date('2026-12-20T10:00:00Z');
      // Прошлый тест уже занял час Мастера по этому виду.
      await admin.query('UPDATE "notification" SET "dedupeKey" = NULL WHERE "recipientId" = $1', [master.id]);
      try {
        await notes.signInLimit('password', 'who@example.invalid');
        await notes.signInLimit('password', 'other@example.invalid');
        await notes.checkUnavailable('check', since);
        // Тот же день: ни та же причина, ни другая второго уведомления не дают.
        await notes.checkUnavailable('check', new Date());
        await notes.checkUnavailable('signatures', since);
        const expected = [
          { code: 'security.check-unavailable', params: { reason: 'check', since: since.toISOString() } },
          { code: 'security.sign-in-limit', params: { kind: 'password', email: 'who@example.invalid' } },
        ];
        expect(await events(guard)).toEqual(expected);
        expect((await events(master)).slice(0, 2)).toEqual(expected);
        expect(await events(plain)).toEqual([]);
        // Следующие сутки: вчерашняя отметка новому уведомлению не мешает.
        await admin.query(`UPDATE "notification" SET "dedupeKey" = 'check-unavailable:2000-01-01' WHERE "dedupeKey" LIKE 'check-unavailable:%'`);
        await notes.checkUnavailable('signatures', since);
        expect((await events(guard)).filter((e) => e.code === 'security.check-unavailable')).toHaveLength(2);
      } finally {
        await admin.query('DELETE FROM "person_role" WHERE "userId" = ANY($1::uuid[])', [[guard.id, plain.id]]);
      }
    });

    it('расход не записывается: только Мастеру, раз в сутки (3.34)', async () => {
      const guard = await person();
      const role = await admin.query<{ id: string }>('INSERT INTO "role" ("name", "securityNotices") VALUES ($1, true) RETURNING "id"', [`Роль ${guard.email}`]);
      await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2)', [guard.id, role.rows[0]?.id]);
      await notes.ensure(guard);
      const since = new Date('2026-12-20T10:00:00Z');
      const told = async () => (await events(master)).filter((e) => e.code === 'llm-spend.unrecorded');
      try {
        await notes.spendUnrecorded(since, 3, false);
        await notes.spendUnrecorded(since, 5, true);
        expect(await told()).toEqual([{ code: 'llm-spend.unrecorded', params: { since: since.toISOString(), requests: 3, recorded: false } }]);
        expect(await events(guard)).toEqual([]);
        await admin.query(`UPDATE "notification" SET "dedupeKey" = 'llm-spend-unrecorded:2000-01-01' WHERE "dedupeKey" LIKE 'llm-spend-unrecorded:%'`);
        await notes.spendUnrecorded(since, 5, true);
        expect(await told()).toHaveLength(2);
      } finally {
        await admin.query('DELETE FROM "person_role" WHERE "userId" = $1', [guard.id]);
      }
    });

    it('копия пропала — один раз на копию; копии не снимаются — раз в сутки; только Мастеру (6.154)', async () => {
      const guard = await person();
      const role = await admin.query<{ id: string }>('INSERT INTO "role" ("name", "securityNotices", "canSetBackupKeep") VALUES ($1, true, true) RETURNING "id"', [`Роль ${guard.email}`]);
      await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2)', [guard.id, role.rows[0]?.id]);
      await notes.ensure(guard);
      const at = new Date('2026-12-20T03:00:00Z');
      const told = async (code: string) => (await events(master)).filter((e) => e.code === code).map((e) => e.params);
      try {
        await notes.backupMissing('a.dump', at);
        await notes.backupMissing('a.dump', at);
        expect(await told('backup.missing')).toEqual([{ name: 'a.dump', at: at.toISOString() }]);
        await notes.backupMissing('b.dump', at);
        expect(await told('backup.missing')).toHaveLength(2);
        await notes.backupStale(at, 10);
        await notes.backupStale(at, 10);
        expect(await told('backup.stale')).toEqual([{ since: at.toISOString(), days: 10 }]);
        await admin.query(`UPDATE "notification" SET "dedupeKey" = 'backup-stale:2000-01-01' WHERE "dedupeKey" LIKE 'backup-stale:%'`);
        await notes.backupStale(at, 10);
        expect(await told('backup.stale')).toHaveLength(2);
        expect(await events(guard)).toEqual([]);
      } finally {
        await admin.query('DELETE FROM "person_role" WHERE "userId" = $1', [guard.id]);
      }
    });

    it('само уведомление и «прочитано» в журнал не пишутся', async () => {
      const anna = await person();
      const boris = await person();
      const id = await connection(anna);
      await notes.ensure(boris);
      journal.records.length = 0;
      await llm.grant(anna, id, boris.email);
      await notes.readAll(boris);
      expect(journal.records.map((r) => r.action)).toEqual(['llm-connection.shared']);
    });
  });

  it('обновление: прежние сообщения становятся прочитанными, новые — нет', async () => {
    const name = `${OWN_DB}_upgrade`;
    const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    for (const m of await listMigrations()) if (m < NEWEST) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, `${m}.sql`), join(dir, `${m}.sql`));
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${name}`);
    const target = new URL(url);
    target.pathname = `/${name}`;
    const old = openDatabase({ connectionString: target.toString() }, { log: () => undefined, migrationsDir: dir });
    const sql = new pg.Client({ connectionString: target.toString() });
    const fresh = openDatabase({ connectionString: target.toString() }, { log: () => undefined });
    try {
      await old.migrate();
      await sql.connect();
      const add = (q: string, v: unknown[]) => sql.query<{ id: string }>(`${q} RETURNING "id"`, v).then((r) => r.rows[0]?.id as string);
      const who = await add('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true)', ['old@example.invalid']);
      const thing = (kind: string) => add(`INSERT INTO "thing" ("kind", "title", "authorId", "type", "personalOrigin") VALUES ($1, 'x', $2, $1, true)`, [kind, who]);
      const agentId = await thing('agent');
      await sql.query('INSERT INTO "agent" ("id", "ownerId", "isDefault") VALUES ($1, $2, true)', [agentId, who]);
      const chatId = await thing('chat');
      await sql.query('INSERT INTO "chat" ("id", "ownerId", "agentId", "personal") VALUES ($1, $2, $3, true)', [chatId, who, agentId]);
      const message = (seq: number) =>
        sql.query(`INSERT INTO "chat_message" ("chatId", "seq", "role", "status", "formatVersion", "sealed") VALUES ($1, $2, 'agent', 'done', 1, '\\x00')`, [chatId, seq]);
      await message(1);
      await message(2);
      await fresh.migrate();
      const actor = { id: who, email: 'old@example.invalid' };
      const seen = async (): Promise<number> => value(await fresh.openChats(memoryJournal(), keys).getChat(actor, chatId)).unread;
      expect(await seen()).toBe(0);
      await message(3);
      expect(await seen()).toBe(1);
      expect(await fresh.openNotifications(memoryJournal(), keys).counters(actor)).toEqual({ answers: 0, system: 0 });
    } finally {
      await sql.end();
      await old.close();
      await fresh.close();
      rmSync(dir, { recursive: true, force: true });
      await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  }, 60_000);
});
