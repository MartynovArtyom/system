// Интеграционные тесты агентов, чатов и сообщений (карточка 3.1) на настоящих PostgreSQL и OpenBao.
// OpenBao поднимается тем же образом и настройкой, что в docker-compose.yml (как в personal-key.integration.test.ts).
// Нет docker — тест падает, а не пропускается.

import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  KeysUnavailableError,
  MESSAGE_FORMAT_VERSION,
  openDatabase,
  PersonalAbsentError,
  PersonalClosedError,
  SEALED_CHAT_TITLE,
  type Chats,
  type Database,
  type MessagePart,
  type PersonalKeys,
  WAITING_LIMITS,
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

const OWN_DB = 'system_chats_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const quiet = () => undefined;
/** Метка, которая случайно в шифротексте не совпадёт (48 случайных hex-знаков). */
const MARKER = `marker-${randomBytes(24).toString('hex')}`;
const TITLE_MARKER = `title-${randomBytes(24).toString('hex')}`;

interface Person {
  readonly id: string;
  readonly email: string;
}

describe.skipIf(url === '')('агенты, чаты и сообщения на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let chats: Chats;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let alice: Person;
  let bob: Person;
  let aliceChat = '';

  async function waitKeys(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      try {
        const r = await fetch(`${address}/v1/sys/seal-status`);
        if (r.status === 200) return;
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

  /** Весь текст строк таблицы (включая bytea как hex и как текст) — для проверки «открытого текста в базе нет». */
  async function tableText(table: string): Promise<string> {
    const r = await admin.query<{ t: string }>(`SELECT row_to_json(x)::text AS t FROM "${table}" x`);
    const bytes = await admin.query<{ t: string }>(
      table === 'chat_message'
        ? `SELECT coalesce(convert_from("sealed", 'UTF8'), '') AS t FROM "chat_message"`
        : table === 'chat'
          ? `SELECT coalesce(convert_from("titleSealed", 'UTF8'), '') AS t FROM "chat"`
          : `SELECT '' AS t`,
    );
    return [...r.rows, ...bytes.rows].map((x) => x.t).join('\n');
  }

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
    master = await person('master@example.invalid');
    alice = await person('alice@example.invalid');
    bob = await person('bob@example.invalid');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
  }, 120_000);

  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  it('без ключа личного: чат создаётся без названия, сообщение личного чата — PersonalAbsentError', async () => {
    const c = await chats.createChat(bob);
    if (!c.ok) throw new Error(c.error);
    await expect(chats.appendMessage(bob, c.value.id, { role: 'person', parts: [{ type: 'text', text: 'x' }] })).rejects.toBeInstanceOf(
      PersonalAbsentError,
    );
    // Без хранилища вовсе — понятная ошибка шва, а не падение.
    const noKeys = db.openChats(journal);
    await expect(noKeys.appendMessage(bob, c.value.id, { role: 'person', parts: [] })).rejects.toBeInstanceOf(KeysUnavailableError);
    const created = await keys.create({ id: master.id, email: master.email });
    if (!created.ok) throw new Error(created.error);
    code = created.code;
  }, 60_000);

  it('агент по умолчанию: один на человека, и при одновременных первых обращениях; создание — в журнале', async () => {
    journal.records.length = 0;
    const [a, b, c] = await Promise.all([chats.defaultAgent(alice), chats.defaultAgent(alice), chats.defaultAgent(alice)]);
    expect(a.id).toBe(b.id);
    expect(b.id).toBe(c.id);
    expect(a).toMatchObject({ ownerId: alice.id, isDefault: true, connectionId: null, model: null });
    const created = journal.records.filter((e) => e.action === 'thing.created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ person: { id: alice.id, label: alice.email }, object: { type: 'thing', id: a.id }, change: { kind: { after: 'agent' } } });
    const named = await chats.createAgent(alice, { name: '  Помощник  ' });
    expect(named).toMatchObject({ ok: true, value: { name: 'Помощник', isDefault: false } });
    expect((await chats.listAgents(alice)).map((x) => x.isDefault)).toEqual([true, false]);
    // У другого человека агентов alice нет: свой список — только свои.
    const bobAgents = await chats.listAgents(bob);
    const aliceIds = (await chats.listAgents(alice)).map((x) => x.id);
    expect(bobAgents.every((x) => x.ownerId === bob.id)).toBe(true);
    expect(bobAgents.some((x) => aliceIds.includes(x.id))).toBe(false);
    expect(await chats.createAgent(alice, { name: '' })).toEqual({ ok: false, error: 'bad-name' });
  });

  it('личный чат: название зашифровано, в журнале без названия; чужого агента взять нельзя', async () => {
    journal.records.length = 0;
    const c = await chats.createChat(alice, { title: TITLE_MARKER });
    if (!c.ok) throw new Error(c.error);
    aliceChat = c.value.id;
    expect(c.value).toMatchObject({ ownerId: alice.id, personal: true, title: TITLE_MARKER, agentId: (await chats.defaultAgent(alice)).id });
    expect(JSON.stringify(journal.records)).not.toContain(TITLE_MARKER);
    expect(journal.records.find((e) => e.action === 'thing.created')?.change).toEqual({ kind: { after: 'chat' }, visibility: { after: 'personal' } });
    const thing = await admin.query<{ title: string; personalOrigin: boolean }>('SELECT "title", "personalOrigin" FROM "thing" WHERE "id" = $1', [aliceChat]);
    expect(thing.rows[0]).toEqual({ title: SEALED_CHAT_TITLE, personalOrigin: true });
    expect(await chats.getChat(alice, aliceChat)).toMatchObject({ ok: true, value: { title: TITLE_MARKER } });
    const bobAgent = await chats.defaultAgent(bob);
    expect(await chats.createChat(alice, { agentId: bobAgent.id })).toEqual({ ok: false, error: 'bad-agent' });
    expect(await chats.createChat(alice, { personal: false })).toEqual({ ok: false, error: 'bad-title' });
  });

  it('формат версии 1: все виды частей туда и обратно; неизвестный вид и лишнее поле — отказ', async () => {
    const parts: MessagePart[] = [
      { type: 'text', text: `привет ${MARKER}` },
      { type: 'tool-call', id: 'call_1', name: 'find_record', args: { q: MARKER, n: 3, deep: { ok: true } } },
      { type: 'tool-result', callId: 'call_1', isError: false, parts: [{ type: 'text', text: `найдено ${MARKER}` }] },
      { type: 'reasoning', text: `думаю ${MARKER}`, opaque: { provider: 'anthropic', data: `sig-${MARKER}` } },
      { type: 'reasoning', opaque: { provider: 'openai', data: 'enc' } },
    ];
    const r = await chats.appendMessage(alice, aliceChat, {
      role: 'agent',
      parts,
      responder: { provider: 'anthropic', model: 'claude-x' },
      usage: { input: 120, output: 45, extra: { cacheRead: 7 } },
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.value.seq).toBe(1);
    const page = await chats.readMessages(alice, aliceChat);
    if (!page.ok) throw new Error(page.error);
    expect(page.value.messages[0]).toMatchObject({
      role: 'agent',
      status: 'done',
      parts,
      formatVersion: MESSAGE_FORMAT_VERSION,
      responder: { connectionId: null, provider: 'anthropic', model: 'claude-x' },
      usage: { input: 120, output: 45, extra: { cacheRead: 7 } },
      authorId: null,
    });
    const bad = (p: unknown) => chats.appendMessage(alice, aliceChat, { role: 'person', parts: [p] });
    expect(await bad({ type: 'image', url: 'x' })).toEqual({ ok: false, error: 'bad-parts' });
    expect(await bad({ type: 'text', text: 'x', extra: 1 })).toEqual({ ok: false, error: 'bad-parts' });
    expect(await bad({ type: 'reasoning' })).toEqual({ ok: false, error: 'bad-parts' });
    expect(await bad({ type: 'reasoning', opaque: { provider: 'other', data: 'x' } })).toEqual({ ok: false, error: 'bad-parts' });
    expect(await chats.appendMessage(alice, aliceChat, { role: 'robot', parts: [] })).toEqual({ ok: false, error: 'bad-role' });
    expect(await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], status: 'error' })).toEqual({ ok: false, error: 'bad-reason' });
    expect(await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], usage: { input: -1 } })).toEqual({ ok: false, error: 'bad-usage' });
    const own = await chats.appendMessage(alice, aliceChat, { role: 'person', parts: [{ type: 'text', text: 'я' }] });
    if (!own.ok) throw new Error(own.error);
    const mine = await chats.readMessages(alice, aliceChat, { limit: 1 });
    expect(mine.ok && mine.value.messages[0]).toMatchObject({ role: 'person', authorId: alice.id, seq: 2 });
  });

  it('в базе нет открытого текста личного чата: ни содержимого, ни названия', async () => {
    for (const table of ['chat_message', 'chat', 'thing']) {
      const text = await tableText(table);
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain(TITLE_MARKER);
    }
    const raw = await admin.query<{ sealed: Buffer | null; parts: unknown }>('SELECT "sealed", "parts" FROM "chat_message" WHERE "chatId" = $1', [aliceChat]);
    expect(raw.rows.every((r) => r.parts === null && r.sealed !== null && r.sealed.toString('utf8').startsWith('vault:v1:'))).toBe(true);
  });

  it('чужой личный чат не получает никто, и Мастер тоже: ни одной функцией шва', async () => {
    for (const who of [master, bob]) {
      expect(await chats.getChat(who, aliceChat)).toEqual({ ok: false, error: 'not-found' });
      expect(await chats.readMessages(who, aliceChat)).toEqual({ ok: false, error: 'not-found' });
      expect(await chats.appendMessage(who, aliceChat, { role: 'person', parts: [] })).toEqual({ ok: false, error: 'not-found' });
      const list = await chats.listChats(who);
      expect(list.ok && list.value.chats.map((c) => c.id)).not.toContain(aliceChat);
      expect(await chats.listAgents(who)).not.toContainEqual(expect.objectContaining({ ownerId: alice.id }));
    }
    const streaming = await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], status: 'streaming' });
    if (!streaming.ok) throw new Error(streaming.error);
    expect(await chats.updateMessage(master, streaming.value.id, { status: 'done' })).toEqual({ ok: false, error: 'not-found' });
    expect(await chats.updateMessage(alice, streaming.value.id, { status: 'done' })).toMatchObject({ ok: true });
    // Вещи: личный чат и агент другого человека Мастеру не видны и в общем списке вещей.
    const things = await db.openThings(journal).list(master);
    expect(things.map((t) => t.id)).not.toContain(aliceChat);
  });

  it('неличный чат: части лежат открыто, Мастер его открывает по правилу вещей', async () => {
    const c = await chats.createChat(alice, { personal: false, title: 'Общий разбор' });
    if (!c.ok) throw new Error(c.error);
    expect(c.value).toMatchObject({ personal: false, title: 'Общий разбор' });
    const r = await chats.appendMessage(alice, c.value.id, { role: 'person', parts: [{ type: 'text', text: 'открыто' }] });
    expect(r.ok).toBe(true);
    const raw = await admin.query<{ sealed: Buffer | null; parts: unknown }>('SELECT "sealed", "parts" FROM "chat_message" WHERE "chatId" = $1', [c.value.id]);
    expect(raw.rows[0]).toEqual({ sealed: null, parts: { parts: [{ type: 'text', text: 'открыто' }] } });
    expect(await chats.getChat(master, c.value.id)).toMatchObject({ ok: true });
    expect(await chats.getChat(bob, c.value.id)).toEqual({ ok: false, error: 'not-found' });
    // Писать в чужой чат, даже открытый, нельзя (общие чаты — этап 9).
    expect(await chats.appendMessage(master, c.value.id, { role: 'person', parts: [] })).toEqual({ ok: false, error: 'forbidden' });
  });

  it('сообщение правится, только пока «идёт»: поток, затем «стоп»; после завершения — finished', async () => {
    const s = await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], status: 'streaming', responder: { provider: 'openai', model: 'm' } });
    if (!s.ok) throw new Error(s.error);
    const mid = await chats.updateMessage(alice, s.value.id, { parts: [{ type: 'text', text: 'час' }] });
    expect(mid).toMatchObject({ ok: true, value: { status: 'streaming', parts: [{ type: 'text', text: 'час' }], responder: { provider: 'openai', model: 'm' } } });
    const stop = await chats.updateMessage(alice, s.value.id, { parts: [{ type: 'text', text: 'часть' }], status: 'stopped', usage: { input: 10, output: 2 } });
    expect(stop).toMatchObject({ ok: true, value: { status: 'stopped', parts: [{ type: 'text', text: 'часть' }], usage: { input: 10, output: 2, extra: null } } });
    expect(await chats.updateMessage(alice, s.value.id, { parts: [{ type: 'text', text: 'ещё' }] })).toEqual({ ok: false, error: 'finished' });
    expect(await chats.updateMessage(alice, s.value.id, { status: 'streaming' })).toEqual({ ok: false, error: 'finished' });
    const e = await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], status: 'streaming' });
    if (!e.ok) throw new Error(e.error);
    expect(await chats.updateMessage(alice, e.value.id, { status: 'error' })).toEqual({ ok: false, error: 'bad-reason' });
    expect(await chats.updateMessage(alice, e.value.id, { status: 'error', errorReason: 'no-funds' })).toMatchObject({
      ok: true,
      value: { status: 'error', errorReason: 'no-funds' },
    });
    expect(await chats.updateMessage(alice, e.value.id, { status: 'done' })).toEqual({ ok: false, error: 'finished' });
    // Завершённое сообщение, добавленное сразу готовым, тоже не правится.
    const done = await chats.appendMessage(alice, aliceChat, { role: 'person', parts: [] });
    if (!done.ok) throw new Error(done.error);
    expect(await chats.updateMessage(alice, done.value.id, { parts: [] })).toEqual({ ok: false, error: 'finished' });
  });

  it('хранилище заперто: запись и чтение личного чата — PersonalClosedError, список — без названий; после кода всё снова читается', async () => {
    docker('restart', container);
    await waitKeys();
    await expect(chats.appendMessage(alice, aliceChat, { role: 'person', parts: [{ type: 'text', text: 'x' }] })).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(chats.readMessages(alice, aliceChat)).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(chats.getChat(alice, aliceChat)).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(chats.createChat(alice, { title: 'новый' })).rejects.toBeInstanceOf(PersonalClosedError);
    const list = await chats.listChats(alice);
    if (!list.ok) throw new Error(list.error);
    expect(list.value.chats.find((c) => c.id === aliceChat)).toMatchObject({ title: null, titleHidden: true });
    expect(await keys.open(code, { id: master.id, email: master.email })).toEqual({ ok: true });
    const again = await chats.listChats(alice);
    expect(again.ok && again.value.chats.find((c) => c.id === aliceChat)).toMatchObject({ title: TITLE_MARKER, titleHidden: false });
    expect((await chats.readMessages(alice, aliceChat)).ok).toBe(true);
  }, 60_000);

  it('одно сообщение по id: те же права, что у страницы; чужой чат и чужой id — not-found', async () => {
    const m = await chats.appendMessage(alice, aliceChat, { role: 'person', parts: [{ type: 'text', text: 'одно' }] });
    if (!m.ok) throw new Error(m.error);
    expect(await chats.getMessage(alice, aliceChat, m.value.id)).toMatchObject({ ok: true, value: { id: m.value.id, parts: [{ type: 'text', text: 'одно' }] } });
    expect(await chats.getMessage(master, aliceChat, m.value.id)).toEqual({ ok: false, error: 'not-found' });
    const other = await chats.createChat(alice, { title: 'другой' });
    if (!other.ok) throw new Error(other.error);
    expect(await chats.getMessage(alice, other.value.id, m.value.id)).toEqual({ ok: false, error: 'not-found' });
    expect(await chats.getMessage(alice, aliceChat, 'не-id')).toEqual({ ok: false, error: 'not-found' });
  });

  it('знаки идущего запроса пишутся вместе с сообщением; чужому сообщению — нет (3.36)', async () => {
    const m = await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], status: 'streaming' });
    if (!m.ok) throw new Error(m.error);
    const c = await admin.query<{ id: string }>(`INSERT INTO "llm_connection" ("ownerId", "provider", "name", "keySealed", "keyLast4") VALUES ($1, 'openai', '3.36', '\\x00', '0000') RETURNING "id"`, [alice.id]);
    const [mine, other] = [randomUUID(), randomUUID()];
    for (const [id, messageId] of [[mine, m.value.id], [other, randomUUID()]]) {
      await admin.query(`INSERT INTO "llm_spend_open" ("id", "spenderId", "connectionId", "messageId", "provider", "model", "inputChars", "startedAt", "updatedAt") VALUES ($1, $2, $3, $4, 'openai', 'm', 1, '2026-01-01', '2026-01-01')`, [id, alice.id, c.rows[0]?.id, messageId]);
    }
    const parts = [{ type: 'text', text: 'пять!' }];
    for (const id of [other, mine]) expect((await chats.updateMessage(alice, m.value.id, { parts, spend: { id, outputChars: 5 } })).ok).toBe(true);
    expect((await chats.updateMessage(alice, m.value.id, { parts, status: 'done' })).ok).toBe(true);
    const rows = await admin.query('SELECT "id", "outputChars"::int AS n, "updatedAt" > \'2026-02-01\' AS fresh FROM "llm_spend_open" WHERE "id" = ANY($1)', [[mine, other]]);
    expect(rows.rows).toEqual(expect.arrayContaining([{ id: mine, n: 5, fresh: true }, { id: other, n: 0, fresh: false }]));
    await admin.query('DELETE FROM "llm_connection" WHERE "id" = $1', [c.rows[0]?.id]);
  });

  it('учёт расхода ждёт сообщение, а не держит начатый запрос: запись ответа рядом не встаёт намертво (3.36)', async () => {
    const m = await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], status: 'streaming' });
    if (!m.ok) throw new Error(m.error);
    const c = await admin.query<{ id: string }>(`INSERT INTO "llm_connection" ("ownerId", "provider", "name", "keySealed", "keyLast4") VALUES ($1, 'openai', '3.36', '\\x00', '0000') RETURNING "id"`, [alice.id]);
    const connectionId = c.rows[0]?.id as string;
    const llm = db.openLlmConnections(journal, undefined);
    const entry = { id: randomUUID(), connectionId, messageId: m.value.id, provider: 'openai' as const, model: 'm', inputChars: 1, at: new Date() };
    await llm.openSpend(alice, entry);
    await admin.query('BEGIN');
    await admin.query('SELECT 1 FROM "chat_message" WHERE "id" = $1 FOR UPDATE', [m.value.id]);
    const recorded = llm.recordSpend(alice, { ...entry, usage: null, outputChars: 0 });
    try {
      await expect.poll(async () => Number((await admin.query(`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]?.n)).toBe(1);
      // Строка начатого запроса свободна: updateMessage допишет её и отпустит сообщение.
      expect((await admin.query('SELECT 1 FROM "llm_spend_open" WHERE "id" = $1 FOR UPDATE NOWAIT', [entry.id])).rowCount).toBe(1);
    } finally {
      await admin.query('COMMIT');
    }
    expect((await recorded).ok).toBe(true);
    expect((await admin.query('SELECT 1 FROM "llm_spend_open" WHERE "id" = $1', [entry.id])).rowCount).toBe(0);
    expect((await admin.query('SELECT "messageId" FROM "llm_spend" WHERE "id" = $1', [entry.id])).rows).toEqual([{ messageId: m.value.id }]);
    expect((await chats.updateMessage(alice, m.value.id, { status: 'done' })).ok).toBe(true);
    await admin.query('DELETE FROM "llm_connection" WHERE "id" = $1', [connectionId]);
  });

  it('старт сервера: идущие сообщения → ошибка interrupted, при запертом хранилище, без записи в журнал', async () => {
    const a = await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [{ type: 'text', text: 'обрыв' }], status: 'streaming' });
    const b = await chats.appendMessage(alice, aliceChat, { role: 'agent', parts: [], status: 'streaming' });
    if (!a.ok || !b.ok) throw new Error('не добавлено');
    const sealedBefore = await admin.query<{ sealed: Buffer }>('SELECT "sealed" FROM "chat_message" WHERE "id" = $1', [a.value.id]);
    docker('restart', container);
    await waitKeys();
    journal.records.length = 0;
    expect(await chats.interruptStreaming()).toBe(2);
    expect(await chats.interruptStreaming()).toBe(0);
    expect(journal.records).toHaveLength(0);
    const rows = await admin.query<{ id: string; status: string; errorReason: string; sealed: Buffer }>(
      'SELECT "id", "status", "errorReason", "sealed" FROM "chat_message" WHERE "id" = ANY($1::uuid[])',
      [[a.value.id, b.value.id]],
    );
    expect(rows.rows.map((r) => [r.status, r.errorReason])).toEqual([
      ['error', 'interrupted'],
      ['error', 'interrupted'],
    ]);
    // Содержимое не тронуто.
    expect(rows.rows.find((r) => r.id === a.value.id)?.sealed.equals(sealedBefore.rows[0]?.sealed as Buffer)).toBe(true);
    expect(await keys.open(code, { id: master.id, email: master.email })).toEqual({ ok: true });
    expect(await chats.getMessage(alice, aliceChat, a.value.id)).toMatchObject({
      ok: true,
      value: { status: 'error', errorReason: 'interrupted', parts: [{ type: 'text', text: 'обрыв' }] },
    });
  }, 60_000);

  it('размер страницы NaN, бесконечность — страница по умолчанию, а не ошибка базы', async () => {
    const list = await chats.listChats(alice, { limit: Number.NaN });
    expect(list.ok).toBe(true);
    const page = await chats.readMessages(alice, aliceChat, { limit: Number.POSITIVE_INFINITY });
    expect(page.ok && page.value.messages.length).toBeGreaterThan(0);
    const nan = await chats.readMessages(alice, aliceChat, { limit: Number.NaN });
    expect(nan.ok && nan.value.messages.length).toBeGreaterThan(0);
  });

  it('пакетная расшифровка: ошибка одного элемента или неполный ответ хранилища — KeysUnavailableError, а не чужие данные', async () => {
    // Подмена ответа хранилища: настоящий ответ, у которого испорчен один элемент batch_results.
    let mode: 'item-error' | 'short' = 'item-error';
    const spoiled: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!target.includes('/decrypt/') || typeof init?.body !== 'string' || !init.body.includes('batch_input')) return res;
      const body = (await res.json()) as { data: { batch_results: { plaintext?: string; error?: string }[] } };
      const results = body.data.batch_results;
      if (mode === 'item-error') results[results.length - 1] = { error: 'cipher: message authentication failed' };
      else results.pop();
      return new Response(JSON.stringify(body), { status: res.status, headers: res.headers });
    };
    const spoiledKeys = db.openPersonalKeys(journal, { address, fetch: spoiled });
    const spoiledChats = db.openChats(journal, spoiledKeys);
    await expect(spoiledChats.readMessages(alice, aliceChat, { limit: 5 })).rejects.toBeInstanceOf(KeysUnavailableError);
    mode = 'short';
    await expect(spoiledChats.readMessages(alice, aliceChat, { limit: 5 })).rejects.toBeInstanceOf(KeysUnavailableError);
    // Без подмены тот же запрос читается.
    expect((await chats.readMessages(alice, aliceChat, { limit: 5 })).ok).toBe(true);
  });

  it('чат на 5000 сообщений читается страницами по 200: всё по порядку, без пропусков и повторов', async () => {
    const c = await chats.createChat(alice, { title: 'длинный' });
    if (!c.ok) throw new Error(c.error);
    const N = 5000;
    for (let i = 1; i <= N; i += 1) {
      const r = await chats.appendMessage(alice, c.value.id, { role: i % 2 ? 'person' : 'agent', parts: [{ type: 'text', text: `№${i}` }] });
      if (!r.ok) throw new Error(r.error);
    }
    const seen: number[] = [];
    let before: number | undefined;
    let pages = 0;
    for (;;) {
      const page = await chats.readMessages(alice, c.value.id, before === undefined ? { limit: 200 } : { before, limit: 200 });
      if (!page.ok) throw new Error(page.error);
      pages += 1;
      for (const m of page.value.messages) {
        expect(m.parts).toEqual([{ type: 'text', text: `№${m.seq}` }]);
        seen.push(m.seq);
      }
      if (page.value.nextBefore === null) break;
      before = page.value.nextBefore;
    }
    expect(pages).toBe(25);
    expect(seen).toEqual(Array.from({ length: N }, (_, i) => N - i));
    expect(await chats.readMessages(alice, c.value.id, { before: 0 })).toEqual({ ok: false, error: 'bad-cursor' });
  }, 600_000);

  it('список чатов страницами по курсору; кривой курсор — отказ', async () => {
    const first = await chats.listChats(alice, { limit: 2 });
    if (!first.ok) throw new Error(first.error);
    expect(first.value.chats).toHaveLength(2);
    const ids = first.value.chats.map((c) => c.id);
    let cursor = first.value.nextCursor;
    while (cursor !== null) {
      const next = await chats.listChats(alice, { limit: 2, cursor });
      if (!next.ok) throw new Error(next.error);
      ids.push(...next.value.chats.map((c) => c.id));
      cursor = next.value.nextCursor;
    }
    const all = await admin.query<{ id: string }>('SELECT "id" FROM "chat" WHERE "ownerId" = $1', [alice.id]);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(all.rows.map((r) => r.id).sort());
    expect(await chats.listChats(alice, { cursor: 'кривой' })).toEqual({ ok: false, error: 'bad-cursor' });
  });

  it('курсор списка чатов не теряет микросекунды: три чата в одной миллисекунде по одному на страницу — все, по порядку, без повторов', async () => {
    const carol = await person('carol@example.invalid');
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const c = await chats.createChat(carol);
      if (!c.ok) throw new Error(c.error);
      ids.push(c.value.id);
    }
    // Одна миллисекунда .123, разные микросекунды: 401, 402, 403.
    for (const [i, id] of ids.entries()) {
      await admin.query(`UPDATE "chat" SET "createdAt" = $2::timestamptz, "lastMessageAt" = NULL WHERE "id" = $1`, [id, `2030-01-01T00:00:00.12340${i + 1}Z`]);
    }
    const seen: string[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 10; page += 1) {
      const r = await chats.listChats(carol, cursor ? { limit: 1, cursor } : { limit: 1 });
      if (!r.ok) throw new Error(r.error);
      seen.push(...r.value.chats.map((c) => c.id));
      cursor = r.value.nextCursor;
      if (cursor === null) break;
    }
    // Новые раньше: 403, 402, 401.
    expect(seen).toEqual([...ids].reverse());
    // Курсор с временем без микросекунд (как отдал бы Date) — отказ, а не тихая потеря строк.
    const ms = Buffer.from(JSON.stringify(['2030-01-01T00:00:00.123Z', ids[0]]), 'utf8').toString('base64url');
    expect(await chats.listChats(carol, { cursor: ms })).toEqual({ ok: false, error: 'bad-cursor' });
  });

  it('своя модель чата (3.7): при создании и сменой, только своё подключение, журнал без названия, повтор без записи', async () => {
    const conn = async (owner: Person, provider: string): Promise<string> => {
      const r = await admin.query<{ id: string }>(
        `INSERT INTO "llm_connection" ("ownerId", "provider", "name", "baseUrl", "keySealed", "keyLast4")
         VALUES ($1, $2, 'c', $3, '\\x00', '0000') RETURNING "id"`,
        [owner.id, provider, provider === 'openai-compatible' ? 'http://127.0.0.1:1' : null],
      );
      return r.rows[0]?.id ?? '';
    };
    const a = await conn(alice, 'openai');
    const b = await conn(alice, 'anthropic');
    const foreign = await conn(bob, 'openai');
    journal.records.length = 0;

    const c = await chats.createChat(alice, { title: TITLE_MARKER, connectionId: a, model: 'model-a' });
    if (!c.ok) throw new Error(c.error);
    expect(c.value).toMatchObject({ connectionId: a, model: 'model-a', title: TITLE_MARKER });
    expect(journal.records.find((e) => e.action === 'thing.created')?.change).toEqual({
      kind: { after: 'chat' },
      visibility: { after: 'personal' },
      connection: { after: a },
      provider: { after: 'openai' },
      model: { after: 'model-a' },
    });
    // Чужое и несуществующее подключение — один ответ; одно поле без другого — отказ.
    expect(await chats.createChat(alice, { connectionId: foreign, model: 'm' })).toEqual({ ok: false, error: 'unknown-connection' });
    expect(await chats.createChat(alice, { connectionId: '00000000-0000-4000-8000-000000000000', model: 'm' })).toEqual({ ok: false, error: 'unknown-connection' });
    expect(await chats.createChat(alice, { connectionId: a })).toEqual({ ok: false, error: 'bad-model' });
    expect(await chats.createChat(alice, { model: 'm' })).toEqual({ ok: false, error: 'unknown-connection' });

    journal.records.length = 0;
    const changes = () => journal.records.filter((e) => e.action === 'chat.model-changed');
    const changed = await chats.setChatModel(alice, c.value.id, { connectionId: b, model: 'model-b' });
    expect(changed).toMatchObject({ ok: true, value: { connectionId: b, model: 'model-b', title: TITLE_MARKER } });
    expect(changes()).toHaveLength(1);
    expect(changes()[0]).toMatchObject({
      action: 'chat.model-changed',
      person: { id: alice.id },
      object: { type: 'thing', id: c.value.id },
      change: {
        connection: { before: a, after: b },
        provider: { before: 'openai', after: 'anthropic' },
        model: { before: 'model-a', after: 'model-b' },
      },
    });
    expect(JSON.stringify(journal.records)).not.toContain(TITLE_MARKER);
    // Тот же выбор повторно — без записи.
    expect(await chats.setChatModel(alice, c.value.id, { connectionId: b, model: 'model-b' })).toMatchObject({ ok: true });
    expect(changes()).toHaveLength(1);
    expect(await chats.setChatModel(alice, c.value.id, { connectionId: foreign, model: 'x' })).toEqual({ ok: false, error: 'unknown-connection' });
    expect(await chats.setChatModel(alice, c.value.id, { connectionId: b, model: '' })).toEqual({ ok: false, error: 'bad-model' });
    // Чужой чат: не видит — not-found; видит как вещь (неличный у Мастера) — forbidden.
    expect(await chats.setChatModel(bob, c.value.id, null)).toEqual({ ok: false, error: 'not-found' });
    const open = await chats.createChat(alice, { personal: false, title: 'Открытый' });
    if (!open.ok) throw new Error(open.error);
    expect(await chats.setChatModel(master, open.value.id, null)).toEqual({ ok: false, error: 'forbidden' });
    expect(changes()).toHaveLength(1);

    // Вернуть к умолчанию: after — null; повтор без записи.
    expect(await chats.setChatModel(alice, c.value.id, null)).toMatchObject({ ok: true, value: { connectionId: null, model: null } });
    expect(changes()[1]).toMatchObject({
      action: 'chat.model-changed',
      change: { connection: { before: b, after: null }, provider: { before: 'anthropic', after: null }, model: { before: 'model-b', after: null } },
    });
    expect(await chats.setChatModel(alice, c.value.id, null)).toMatchObject({ ok: true });
    expect(changes()).toHaveLength(2);

    // Подключения без модели у чата не бывает (ограничение базы).
    await expect(admin.query('UPDATE "chat" SET "connectionId" = $2, "model" = NULL WHERE "id" = $1', [c.value.id, a])).rejects.toMatchObject({ code: '23514' });
    // Выбранное подключение удалено: модель остаётся, подключения нет (экран покажет «подключение удалено»).
    expect(await chats.setChatModel(alice, c.value.id, { connectionId: b, model: 'model-b' })).toMatchObject({ ok: true });
    await admin.query('DELETE FROM "llm_connection" WHERE "id" = $1', [b]);
    expect(await chats.getChat(alice, c.value.id)).toMatchObject({ ok: true, value: { connectionId: null, model: 'model-b' } });

    // Модель агента (решение #204 7913444006, п. 3): адреса, который её ставит, нет до 3.14 — значение ставится напрямую.
    const agent = await chats.defaultAgent(alice);
    await admin.query('UPDATE "agent" SET "connectionId" = $2, "model" = $3 WHERE "id" = $1', [agent.id, a, 'agent-model']);
    expect((await chats.listAgents(alice)).find((x) => x.id === agent.id)).toMatchObject({ connectionId: a, model: 'agent-model' });
    await admin.query('UPDATE "agent" SET "connectionId" = NULL, "model" = NULL WHERE "id" = $1', [agent.id]);
  });

  it('агенты 3.14: подсказка зашифрована, в журнале без текста; модель и правка — agent.changed; через чат — via и source; чужой — not-found', async () => {
    const PROMPT = 'PROMPT-MARKER-3-14 отвечай как юрист';
    const conn = await admin.query<{ id: string }>(
      `INSERT INTO "llm_connection" ("ownerId", "provider", "name", "baseUrl", "keySealed", "keyLast4")
       VALUES ($1, 'anthropic', 'c', NULL, '\\x00', '0000') RETURNING "id"`,
      [alice.id],
    );
    const a = conn.rows[0]?.id ?? '';
    journal.records.length = 0;
    const made = await chats.createAgent(alice, { name: 'Юрист', prompt: `  ${PROMPT}  `, connectionId: a, model: 'claude-x' });
    if (!made.ok) throw new Error(made.error);
    expect(made.value).toMatchObject({ name: 'Юрист', isDefault: false, connectionId: a, model: 'claude-x', hasPrompt: true });
    // В базе нет открытого текста подсказки; в журнале — только отметка, что она есть.
    const raw = await admin.query<{ p: Buffer }>('SELECT "promptSealed" AS p FROM "agent" WHERE "id" = $1', [made.value.id]);
    expect(raw.rows[0]?.p.toString('utf8')).not.toContain('PROMPT-MARKER');
    expect(JSON.stringify(journal.records)).not.toContain('PROMPT-MARKER');
    expect(journal.records.find((e) => e.action === 'thing.created')?.change).toEqual({
      kind: { after: 'agent' },
      title: { after: 'Юрист' },
      prompt: { after: 'set' },
      connection: { after: a },
      provider: { after: 'anthropic' },
      model: { after: 'claude-x' },
    });
    expect(await chats.agentPrompt(alice, made.value.id)).toEqual({ ok: true, value: PROMPT });
    expect(await chats.getAgent(alice, made.value.id)).toMatchObject({ ok: true, value: { id: made.value.id, hasPrompt: true } });

    // Чужой агент: ни прочитать, ни поменять, ни подсказку — одинаково not-found.
    expect(await chats.getAgent(bob, made.value.id)).toEqual({ ok: false, error: 'not-found' });
    expect(await chats.agentPrompt(bob, made.value.id)).toEqual({ ok: false, error: 'not-found' });
    expect(await chats.updateAgent(bob, made.value.id, { name: 'Чужой' })).toEqual({ ok: false, error: 'not-found' });
    expect(await chats.setAgentModel(bob, made.value.id, null)).toEqual({ ok: false, error: 'not-found' });
    expect(await chats.getAgent(alice, 'not-a-uuid')).toEqual({ ok: false, error: 'not-found' });
    // Чужое подключение и плохие поля.
    const foreign = await admin.query<{ id: string }>(
      `INSERT INTO "llm_connection" ("ownerId", "provider", "name", "baseUrl", "keySealed", "keyLast4") VALUES ($1, 'openai', 'c', NULL, '\\x00', '0000') RETURNING "id"`,
      [bob.id],
    );
    expect(await chats.createAgent(alice, { name: 'X', connectionId: foreign.rows[0]?.id, model: 'm' })).toEqual({ ok: false, error: 'unknown-connection' });
    expect(await chats.setAgentModel(alice, made.value.id, { connectionId: foreign.rows[0]?.id, model: 'm' })).toEqual({ ok: false, error: 'unknown-connection' });
    expect(await chats.createAgent(alice, { name: 'X', prompt: 'x'.repeat(20_001) })).toEqual({ ok: false, error: 'bad-prompt' });
    expect(await chats.updateAgent(alice, made.value.id, { name: '' })).toEqual({ ok: false, error: 'bad-name' });

    journal.records.length = 0;
    const renamed = await chats.updateAgent(alice, made.value.id, { name: 'Юрист-2', prompt: '' });
    expect(renamed).toMatchObject({ ok: true, value: { name: 'Юрист-2', hasPrompt: false } });
    expect(await chats.agentPrompt(alice, made.value.id)).toEqual({ ok: true, value: null });
    const reset = await chats.setAgentModel(alice, made.value.id, null);
    expect(reset).toMatchObject({ ok: true, value: { connectionId: null, model: null } });
    // Повтор того же — без записи.
    await chats.setAgentModel(alice, made.value.id, null);
    await chats.updateAgent(alice, made.value.id, { name: 'Юрист-2', prompt: null });
    expect(journal.records.filter((e) => e.action === 'agent.changed').map((e) => e.change)).toEqual([
      { name: { before: 'Юрист', after: 'Юрист-2' }, prompt: { before: 'set', after: 'none' } },
      { connection: { before: a, after: null }, provider: { before: 'anthropic', after: null }, model: { before: 'claude-x', after: null } },
    ]);

    // Создан через чат: via — агент чата, source — агент-источник.
    journal.records.length = 0;
    const via = (await chats.defaultAgent(alice)).id;
    const askedIn = { chatId: '44444444-4444-4444-8444-444444444444', messageId: '55555555-5555-4555-8555-555555555555' };
    const copy = await chats.createAgent(alice, { name: 'Копия', prompt: 'p', viaAgentId: via, viaPlace: askedIn, sourceAgentId: made.value.id });
    if (!copy.ok) throw new Error(copy.error);
    expect(journal.records.find((e) => e.action === 'thing.created')).toMatchObject({
      via: { kind: 'agent', id: via },
      change: { kind: { after: 'agent' }, title: { after: 'Копия' }, prompt: { after: 'set' }, source: { after: made.value.id } },
      // Место записи — чат и сообщение, где попросили (3.16).
      place: askedIn,
    });
    // Чужой, несуществующий и негодный номер агента в via и source — одинаково not-found, ничего не записано (3.24, З11).
    journal.records.length = 0;
    const own = (await chats.listAgents(alice)).length;
    const bobs = (await chats.defaultAgent(bob)).id;
    journal.records.length = 0;
    for (const id of [bobs, '66666666-6666-4666-8666-666666666666', 'not-a-uuid']) {
      expect(await chats.createAgent(alice, { name: 'Подлог', viaAgentId: via, sourceAgentId: id })).toEqual({ ok: false, error: 'not-found' });
      expect(await chats.createAgent(alice, { name: 'Подлог', viaAgentId: id })).toEqual({ ok: false, error: 'not-found' });
    }
    expect(journal.records).toEqual([]);
    expect(await chats.listAgents(alice)).toHaveLength(own);
    const thing = await admin.query<{ visibility: string; personalOrigin: boolean }>('SELECT "visibility", "personalOrigin" FROM "thing" WHERE "id" = $1', [copy.value.id]);
    expect(thing.rows[0]).toEqual({ visibility: 'hidden', personalOrigin: true });
  });

  it('итог ответа (3.24): cut пишется вместе с окончанием и читается; у прочих сообщений — null', async () => {
    const FILE_ID = '00000000-0000-4000-8000-0000000000f1';
    const LIMIT = { scope: 'connection', amount: 5_000_000, period: 'month', spent: 5_000_100, resetsAt: '2027-01-01T00:00:00.000Z' };
    const chat = await chats.createChat(alice);
    if (!chat.ok) throw new Error(chat.error);
    const start = async (): Promise<string> => {
      const m = await chats.appendMessage(alice, chat.value.id, { role: 'agent', status: 'streaming', parts: [] });
      if (!m.ok) throw new Error(m.error);
      return m.value.id;
    };
    const cut = await start();
    // Без done и с чужими полями — отказ, сообщение ещё идёт.
    for (const patch of [
      { outcome: { cut: 'length' } },
      { status: 'stopped', outcome: { cut: 'length' } },
      { status: 'done', outcome: { cut: 'other' } },
      { status: 'done', outcome: { text: 'x' } },
      { status: 'done', outcome: 'length' },
      { status: 'done', outcome: { filesNotSent: [] } },
      { status: 'done', outcome: { filesNotSent: ['не id'] } },
      { outcome: { filesNotSent: [FILE_ID] } },
      { status: 'done', outcome: { filesUnread: [] } },
      { status: 'done', outcome: { filesUnread: [{ fileId: FILE_ID, reason: 'другое' }] } },
      { status: 'done', outcome: { filesUnread: [{ fileId: 'не id', reason: 'kind' }] } },
      { status: 'done', outcome: { filesUnread: [{ fileId: FILE_ID, reason: 'kind', name: 'x' }] } },
      // Переделки и невыполненные правила (6.44): счёт с единицы, коды — не текст; «не принят» — только законченный ответ.
      { status: 'done', outcome: { redone: 0 } },
      { status: 'done', outcome: { notAccepted: [] } },
      { status: 'done', outcome: { notAccepted: ['not-read'] } },
      { status: 'done', outcome: { warnings: [] } },
      { status: 'done', outcome: { warnings: ['no-task'] } },
      { status: 'done', outcome: { skillsSkipped: [] } },
      { status: 'done', outcome: { skillsSkipped: [{ skillId: FILE_ID }] } },
      { status: 'done', outcome: { notAccepted: [{ rule: 'Не код' }] } },
      { status: 'done', outcome: { notAccepted: [{ rule: 'sign', text: 'есть таблица' }] } },
      { status: 'done', outcome: { notAccepted: [{ rule: 'sign', skillId: FILE_ID }] } },
      { status: 'done', outcome: { notAccepted: [{ rule: 'sign', version: 1 }] } },
      { status: 'done', outcome: { notAccepted: [{ rule: 'sign', sign: 0 }] } },
      { status: 'done', outcome: { notAccepted: [{ rule: 'sign', skillId: FILE_ID, version: 0, sign: 0 }] } },
      { status: 'stopped', outcome: { notAccepted: [{ rule: 'not-read' }] } },
      // Снимок лимита — только у отказа limit-reached и только целиком.
      { status: 'done', outcome: { limit: LIMIT } },
      { status: 'error', errorReason: 'other', outcome: { limit: LIMIT } },
      { status: 'error', errorReason: 'limit-reached', outcome: { limit: { ...LIMIT, email: 'x' } } },
      { status: 'error', errorReason: 'limit-reached', outcome: { limit: { ...LIMIT, spent: -1 } } },
    ]) {
      expect(await chats.updateMessage(alice, cut, patch)).toEqual({ ok: false, error: 'bad-outcome' });
    }
    expect(await chats.updateMessage(alice, cut, { status: 'done', outcome: { cut: 'length' } })).toMatchObject({ ok: true, value: { status: 'done', outcome: { cut: 'length' } } });
    // Правка законченного ответа без outcome (статус, части, «прочитано») отказана, и итог на месте.
    for (const patch of [{ status: 'done' as const }, { parts: [{ type: 'text' as const, text: 'другое' }] }, { seen: true }]) {
      expect(await chats.updateMessage(alice, cut, patch)).toEqual({ ok: false, error: 'finished' });
      expect(await chats.getMessage(alice, chat.value.id, cut)).toMatchObject({ ok: true, value: { outcome: { cut: 'length' } } });
    }
    const whole = await start();
    expect(await chats.updateMessage(alice, whole, { status: 'done' })).toMatchObject({ ok: true, value: { outcome: null } });
    const page = await chats.readMessages(alice, chat.value.id);
    expect(page.ok && page.value.messages.map((m) => m.outcome)).toEqual([null, { cut: 'length' }]);
    expect(await chats.getMessage(alice, chat.value.id, cut)).toMatchObject({ ok: true, value: { outcome: { cut: 'length' } } });
    // Отказ по лимиту: сразу новым сообщением и правкой идущего.
    const refused = await chats.appendMessage(alice, chat.value.id, { role: 'agent', status: 'error', errorReason: 'limit-reached', parts: [], outcome: { limit: LIMIT } });
    if (!refused.ok) throw new Error(refused.error);
    expect(await chats.getMessage(alice, chat.value.id, refused.value.id)).toMatchObject({ ok: true, value: { outcome: { limit: LIMIT } } });
    // Непринятые файлы (5.4) — у любого закончившегося ответа, и вместе с cut.
    for (const [patch, outcome] of [
      [{ status: 'done' }, { cut: 'length', filesNotSent: [FILE_ID] }],
      [{ status: 'stopped' }, { filesNotSent: [FILE_ID] }],
      [{ status: 'done' }, { filesUnread: [{ fileId: FILE_ID, reason: 'no-room' }] }],
      [{ status: 'error', errorReason: 'other' }, { filesUnread: [{ fileId: FILE_ID, reason: 'kind-any' }] }],
      [{ status: 'error', errorReason: 'other' }, { filesNotSent: [FILE_ID] }],
      [{ status: 'done' }, { redone: 2, notAccepted: [{ rule: 'not-read' }, { rule: 'sign', skillId: FILE_ID, version: 3, sign: 0 }] }],
      [{ status: 'stopped' }, { redone: 1 }],
      // Предупреждения Мастеру (7.5) — и у остановленного ответа: действие уже сделано.
      [{ status: 'stopped' }, { warnings: [{ rule: 'no-task' }] }],
      [{ status: 'done' }, { warnings: [{ rule: 'no-task' }, { rule: 'not-read' }], skillsSkipped: [{ skillId: FILE_ID, state: 'closed', source: 'here' }] }],
    ] as const) {
      expect(await chats.updateMessage(alice, await start(), { ...patch, outcome })).toMatchObject({ ok: true, value: { outcome } });
    }
    const midway = await start();
    const hidden = { ...LIMIT, amount: null, spent: null };
    expect(await chats.updateMessage(alice, midway, { status: 'error', errorReason: 'limit-reached', outcome: { limit: hidden } })).toMatchObject({ ok: true, value: { outcome: { limit: hidden } } });
    expect(await chats.appendMessage(alice, chat.value.id, { role: 'person', parts: [{ type: 'text', text: 'x' }], outcome: { cut: 'length' } })).toEqual({ ok: false, error: 'bad-outcome' });
  });

  it('отправка взамен непринятого (6.48, Т07.50): прежняя пара не читается, но остаётся; ссылка на неё ведёт к новой; пересказ с ней удалён', async () => {
    const memory = db.openMemory(journal, keys);
    const make = async (): Promise<string> => {
      const c = await chats.createChat(alice);
      if (!c.ok) throw new Error(c.error);
      return c.value.id;
    };
    const say = (text: string) => ({ role: 'person', parts: [{ type: 'text', text }] });
    const refusedAnswer = (text: string) => ({ role: 'agent', parts: [{ type: 'text', text }], outcome: { notAccepted: [{ rule: 'not-read' }] } });
    const stream = { role: 'agent', status: 'streaming', parts: [] };
    const add = async (chatId: string, message: Parameters<typeof chats.appendMessage>[2]): Promise<string> => {
      const r = await chats.appendMessage(alice, chatId, message);
      if (!r.ok) throw new Error(r.error);
      return r.value.id;
    };
    const replace = async (chatId: string, answerId: string, text: string, edited: boolean, agent: Parameters<typeof chats.appendMessage>[2] = stream) => {
      const r = await chats.replaceLast(alice, chatId, { answerId, edited, person: say(text), agent });
      if (!r.ok) throw new Error(r.error);
      return r.value;
    };
    const texts = async (chatId: string, options = {}) => {
      const r = await chats.readMessages(alice, chatId, options);
      if (!r.ok) throw new Error(r.error);
      return { list: r.value.messages.map((m) => [m.role, m.parts.map((p) => (p.type === 'text' ? p.text : p.type)).join(''), m.edited]), focus: r.value.focus };
    };
    const responder = { connectionId: null, provider: null, model: null };
    const summary = async (chatId: string, uptoSeq: number) => memory.putSummary(alice, chatId, { uptoSeq, text: `до ${uptoSeq}`, responder });

    const chatId = await make();
    await add(chatId, say('начало'));
    await add(chatId, { role: 'agent', parts: [{ type: 'text', text: 'ответ' }] });
    const asked = await add(chatId, say('раз'));
    const first = await add(chatId, refusedAnswer('плохо'));
    expect(await summary(chatId, 4)).toMatchObject({ ok: true });

    const second = await replace(chatId, first, 'два', true, refusedAnswer('опять плохо'));
    expect([second.person.seq, second.agent.seq]).toEqual([5, 6]);
    expect(await memory.getSummary(alice, chatId)).toEqual({ ok: true, value: null });
    expect((await texts(chatId)).list).toEqual([['agent', 'опять плохо', null], ['person', 'два', true], ['agent', 'ответ', null], ['person', 'начало', null]]);
    // Пересказ, начатый до замены, прежнюю пару не вернёт; сделанный после — на месте.
    expect(await summary(chatId, 4)).toEqual({ ok: false, error: 'replaced' });
    expect(await summary(chatId, 2)).toMatchObject({ ok: true });

    // Заменили и вторую: обе прежние указывают на последнюю, пересказ без них остаётся.
    const third = await replace(chatId, second.agent.id, 'два', false);
    expect(await memory.getSummary(alice, chatId)).toMatchObject({ ok: true, value: { uptoSeq: 2 } });
    for (const id of [asked, first, second.person.id, second.agent.id, third.person.id]) expect((await texts(chatId, { around: id })).focus).toBe(third.person.id);
    expect((await texts(chatId, { after: 2 })).list).toEqual([['agent', '', null], ['person', 'два', false]]);
    expect((await texts(chatId, { before: 7 })).list).toHaveLength(2);
    const prior = await chats.replacedAnswers(alice, chatId, third.person.id);
    expect(prior.ok ? prior.value.map((m) => m.id) : prior.error).toEqual([first, second.agent.id]);
    // Сообщения остаются, и остановка сервера связи не теряет.
    await chats.interruptStreaming();
    expect(await chats.getMessage(alice, chatId, first)).toMatchObject({ ok: true, value: { parts: [{ text: 'плохо' }] } });
    expect((await texts(chatId)).list[0]).toEqual(['agent', '', null]);
    // Запись о чате для других чатов — тоже без заменённого.
    await admin.query('DELETE FROM "chat_summary" WHERE "chatId" = $1', [chatId]);
    const record = await memory.readRecord({ actor: alice, agentId: null, chatId } as unknown as Parameters<typeof memory.readRecord>[0], `chat:${chatId}`);
    expect(record?.text).toContain('Person: два');
    expect(record?.text).not.toMatch(/раз|плохо/);

    // Заменить можно только последний ответ своего чата, и только парой «человек — агент». Отказ ничего не пишет.
    const other = await make();
    const bobs = { answerId: third.agent.id, edited: false, person: say('x'), agent: stream };
    expect(await chats.replaceLast(alice, chatId, { ...bobs, answerId: first })).toEqual({ ok: false, error: 'not-last' });
    expect(await chats.replaceLast(alice, chatId, { ...bobs, answerId: third.person.id })).toEqual({ ok: false, error: 'not-last' });
    expect(await chats.replaceLast(alice, other, bobs)).toEqual({ ok: false, error: 'not-last' });
    expect(await chats.replaceLast(alice, chatId, { ...bobs, agent: say('x') })).toEqual({ ok: false, error: 'bad-role' });
    expect(await chats.replaceLast(bob, chatId, bobs)).toMatchObject({ ok: false });
    expect((await texts(chatId)).list).toHaveLength(4);
    expect((await texts(other)).list).toHaveLength(0);
  });

  it('агент шёл по пунктам сам (6.59, Т07.49): признак хранится с начала ответа; взамен последнего ответа меняется только он', async () => {
    const memory = db.openMemory(journal, keys);
    const c = await chats.createChat(alice);
    if (!c.ok) throw new Error(c.error);
    const chatId = c.value.id;
    const add = async (message: Parameters<typeof chats.appendMessage>[2]): Promise<string> => {
      const r = await chats.appendMessage(alice, chatId, message);
      if (!r.ok) throw new Error(r.error);
      return r.value.id;
    };
    const part = (text: string) => [{ type: 'text', text }];
    const stream = { role: 'agent', status: 'streaming', parts: [] };
    const feed = async () => {
      const r = await chats.readMessages(alice, chatId);
      if (!r.ok) throw new Error(r.error);
      return r.value.messages.map((m) => [m.parts.map((p) => (p.type === 'text' ? p.text : p.type)).join(''), m.status, m.continued]).reverse();
    };
    // У сообщения человека признака нет, даже если его прислали.
    await add({ role: 'person', parts: part('ок'), continued: true });
    await add({ role: 'agent', parts: part('раз') });
    const second = await add({ ...stream, continued: true });
    expect(await feed()).toEqual([['ок', 'done', false], ['раз', 'done', false], ['', 'streaming', true]]);
    // Остановка сервера: признак остаётся.
    await chats.interruptStreaming();
    expect((await feed())[2]).toEqual(['', 'error', true]);

    const responder = { connectionId: null, provider: null, model: null };
    expect(await memory.putSummary(alice, chatId, { uptoSeq: 2, text: 'до 2', responder })).toMatchObject({ ok: true });
    const r = await chats.replaceLast(alice, chatId, { answerId: second, edited: true, person: { role: 'person', parts: part('иначе') }, agent: { role: 'agent', parts: part('два') } });
    if (!r.ok) throw new Error(r.error);
    expect(await feed()).toEqual([['ок', 'done', false], ['раз', 'done', false], ['иначе', 'done', false], ['два', 'done', false]]);
    // Пересказ принятого не тронут.
    expect(await memory.getSummary(alice, chatId)).toMatchObject({ ok: true, value: { uptoSeq: 2 } });
    const prior = await chats.replacedAnswers(alice, chatId, r.value.person.id);
    expect(prior.ok ? prior.value.map((m) => m.id) : prior.error).toEqual([second]);
  });

  it('названный скилл (6.78): часть сообщения, версия формата 3; в личном чате имя открытым не лежит, и у ждущего тоже; лишнее поле и у чужого вида — отказ', async () => {
    const c = await chats.createChat(alice);
    if (!c.ok) throw new Error(c.error);
    const parts = [{ type: 'skill', skillId: bob.id, title: `Скилл ${MARKER}` }, { type: 'text', text: 'вопрос' }];
    const r = await chats.appendMessage(alice, c.value.id, { role: 'person', parts });
    expect(r.ok).toBe(true);
    expect((await chats.addWaiting(alice, c.value.id, parts)).ok).toBe(true);
    const page = await chats.readMessages(alice, c.value.id);
    expect(page.ok && page.value.messages).toMatchObject([{ parts, formatVersion: 3 }]);
    expect(await chats.listWaiting(alice, c.value.id)).toMatchObject({ ok: true, value: [{ parts }] });
    const raw = await admin.query<{ t: string }>(
      `SELECT row_to_json(x)::text || convert_from(x."sealed", 'UTF8') AS t FROM (SELECT "sealed", "parts", "formatVersion", "chatId" FROM "chat_message" UNION ALL SELECT "sealed", "parts", "formatVersion", "chatId" FROM "chat_waiting") x WHERE x."chatId" = $1`,
      [c.value.id],
    );
    expect(raw.rows).toHaveLength(2);
    await admin.query('DELETE FROM "chat_waiting" WHERE "chatId" = $1', [c.value.id]);
    expect(raw.rows.map((x) => x.t).join()).not.toContain(MARKER);
    for (const p of [{ ...parts[0], extra: 1 }, { type: 'skill', skillId: 'x', title: 'Имя' }, { type: 'skill', skillId: bob.id, title: '' }]) expect(await chats.appendMessage(alice, c.value.id, { role: 'person', parts: [p] })).toEqual({ ok: false, error: 'bad-parts' });
  });

  it('архив (6.118, Т05.03): список, запись закрыта под замком чата, начатый ответ допишется, ждущие стоят; журнал без названия', async () => {
    const c = await chats.createChat(alice, { title: TITLE_MARKER });
    if (!c.ok) throw new Error(c.error);
    const chatId = c.value.id;
    const parts = [{ type: 'text', text: 'вопрос' }];
    const stream = { role: 'agent', status: 'streaming', parts: [] };
    await chats.appendMessage(alice, chatId, { role: 'person', parts });
    const answer = await chats.appendMessage(alice, chatId, stream);
    if (!answer.ok) throw new Error(answer.error);
    const kept = await chats.addWaiting(alice, chatId, parts);
    if (!kept.ok) throw new Error(kept.error);
    const inList = async (archived?: boolean) => ((r) => (r.ok ? r.value.chats.some((x) => x.id === chatId) : r.error))(await chats.listChats(alice, { limit: 100, ...(archived === undefined ? {} : { archived }) }));
    journal.records.length = 0;
    expect([await inList(), await inList(true), await chats.isArchived(alice, chatId)]).toEqual([true, false, false]);
    for (const who of [bob, master]) expect(await chats.setArchived(who, chatId, true)).toEqual({ ok: false, error: 'not-found' });
    for (const id of ['не-uuid', randomUUID()]) expect(await chats.setArchived(alice, id, true)).toEqual({ ok: false, error: 'not-found' });
    expect(await chats.setArchived(alice, chatId, true)).toEqual({ ok: true, value: { archived: true } });
    expect(await chats.setArchived(alice, chatId, true)).toEqual({ ok: true, value: { archived: true } });
    expect([await inList(), await inList(true), await chats.isArchived(alice, chatId), await chats.isArchived(bob, chatId)]).toEqual([false, true, true, false]);
    expect(await chats.getChat(alice, chatId)).toMatchObject({ ok: true, value: { archived: true, title: TITLE_MARKER } });
    expect(await chats.closedView(alice, chatId)).toMatchObject({ archived: true });

    const no = { ok: false, error: 'archived' };
    expect(await chats.appendMessage(alice, chatId, { role: 'person', parts })).toEqual(no);
    expect(await chats.appendMessage(alice, chatId, { ...stream, continued: true })).toEqual(no);
    expect(await chats.addWaiting(alice, chatId, parts)).toEqual(no);
    expect(await chats.sendWaiting(alice, chatId, { ids: [kept.value.id], agent: stream })).toEqual(no);
    expect(await chats.replaceLast(alice, chatId, { answerId: answer.value.id, edited: false, person: { role: 'person', parts }, agent: stream })).toEqual(no);
    expect(await chats.setChatModel(alice, chatId, null)).toEqual(no);
    // Начатый ответ допишется; ответ на записанное сообщение — тоже начатый.
    expect(await chats.updateMessage(alice, answer.value.id, { status: 'done', parts })).toMatchObject({ ok: true });
    expect(await chats.appendMessage(alice, chatId, stream)).toMatchObject({ ok: true });
    expect(await chats.readMessages(alice, chatId)).toMatchObject({ ok: true });
    // Ждущее стоит с причиной и само не уходит ни сейчас, ни после возврата; снять его можно.
    const mine = async () => (await chats.waitingPeople()).filter((w) => w.chatId === chatId);
    expect([await mine(), await chats.listWaiting(alice, chatId)]).toMatchObject([[], { ok: true, value: [{ id: kept.value.id, problem: 'archived' }] }]);
    expect(await chats.setArchived(alice, chatId, false)).toEqual({ ok: true, value: { archived: false } });
    expect(await chats.setArchived(alice, chatId, false)).toEqual({ ok: true, value: { archived: false } });
    expect([await mine(), await inList(), await inList(true)]).toEqual([[], true, false]);
    expect(await chats.getChat(alice, chatId)).toMatchObject({ ok: true, value: expect.not.objectContaining({ archived: true }) });
    expect(await chats.sendWaiting(alice, chatId, { ids: [kept.value.id], person: { role: 'person', parts }, agent: stream })).toMatchObject({ ok: true });
    const by = { person: { id: alice.id, label: alice.email }, object: { type: 'thing', id: chatId }, place: { chatId } };
    expect(journal.records.filter((e) => e.action.includes('archived'))).toEqual([{ action: 'chat.archived', ...by }, { action: 'chat.unarchived', ...by }]);
    expect(JSON.stringify(journal.records)).not.toContain(TITLE_MARKER);

    // Чужой открытый — нельзя, но видно, что есть.
    const open = await chats.createChat(alice, { personal: false, title: 'Открытый для архива' });
    if (!open.ok) throw new Error(open.error);
    expect(await chats.setArchived(master, open.value.id, true)).toEqual({ ok: false, error: 'forbidden' });
  });

  it('архив и отправка разом (6.118): сообщение либо записано до архива, либо отказано', async () => {
    const c = await chats.createChat(alice);
    if (!c.ok) throw new Error(c.error);
    const parts = [{ type: 'text', text: 'x' }];
    for (let i = 0; i < 10; i += 1) {
      const [said] = await Promise.all([chats.appendMessage(alice, c.value.id, { role: 'person', parts }), chats.setArchived(alice, c.value.id, true)]);
      if (!said.ok) expect(said.error).toBe('archived');
      expect(await chats.appendMessage(alice, c.value.id, { role: 'person', parts })).toEqual({ ok: false, error: 'archived' });
      await chats.setArchived(alice, c.value.id, false);
    }
  });

  it('ждущие сообщения (6.63, Т05.45): до ухода их нет в чате и чужому не видно; уходят разом с теми же id; пределы; в личном — шифротекст', async () => {
    const c = await chats.createChat(alice);
    if (!c.ok) throw new Error(c.error);
    const chatId = c.value.id;
    const part = (text: string) => [{ type: 'text', text }];
    const keep = async (text: string, who = alice): Promise<string> => {
      const r = await chats.addWaiting(who, chatId, part(text));
      if (!r.ok) throw new Error(r.error);
      return r.value.id;
    };
    const list = async (who = alice) => {
      const r = await chats.listWaiting(who, chatId);
      return r.ok ? r.value.map((m) => [m.id, m.parts.map((p) => (p.type === 'text' ? p.text : p.type)).join(''), m.problem]) : r.error;
    };
    const feed = async () => {
      const r = await chats.readMessages(alice, chatId);
      if (!r.ok) throw new Error(r.error);
      return r.value.messages.map((m) => [m.seq, m.id, m.role, m.parts.map((p) => (p.type === 'text' ? p.text : p.type)).join('')]).reverse();
    };
    const mine = async () => (await chats.waitingPeople()).filter((w) => w.chatId === chatId);
    const stream = { role: 'agent', status: 'streaming', parts: [] };
    await chats.appendMessage(alice, chatId, { role: 'person', parts: part('вопрос') });
    const [a, b, d] = [await keep(`первое ${MARKER}`), await keep('второе'), await keep('третье')];
    expect(await feed()).toHaveLength(1);
    expect(await list()).toEqual([[a, `первое ${MARKER}`, null], [b, 'второе', null], [d, 'третье', null]]);
    const raw = await admin.query<{ t: string }>(`SELECT row_to_json(x)::text || convert_from("sealed", 'UTF8') AS t FROM "chat_waiting" x`);
    expect(raw.rows).toHaveLength(3);
    expect(raw.rows.map((x) => x.t).join()).not.toContain(MARKER);
    // Чужой: ни прочитать, ни убрать, ни отправить, ни положить своё.
    for (const who of [bob, master]) {
      expect(await list(who)).toBe('not-found');
      expect(await chats.removeWaiting(who, chatId, a)).toEqual({ ok: false, error: 'not-found' });
      expect(await chats.addWaiting(who, chatId, part('x'))).toEqual({ ok: false, error: 'not-found' });
      expect(await chats.sendWaiting(who, chatId, { ids: [a], agent: stream })).toEqual({ ok: false, error: 'not-found' });
    }
    expect(await mine()).toEqual([{ chatId, person: { id: alice.id, email: alice.email } }]);

    expect(await chats.removeWaiting(alice, chatId, b)).toMatchObject({ ok: true, value: { id: b, parts: part('второе') } });
    expect(await chats.removeWaiting(alice, chatId, b)).toEqual({ ok: false, error: 'not-found' });
    // Собрали на снятое — ничего не записано.
    expect(await chats.sendWaiting(alice, chatId, { ids: [a, b, d], agent: stream })).toEqual({ ok: false, error: 'waiting-changed' });
    expect(await feed()).toHaveLength(1);

    const first = await chats.sendWaiting(alice, chatId, { ids: [a, d], agent: stream });
    if (!first.ok) throw new Error(first.error);
    expect(first.value).toEqual({ person: { id: d, seq: 3 }, agent: { id: expect.any(String), seq: 4 } });
    expect((await feed()).slice(1)).toEqual([[2, a, 'person', `первое ${MARKER}`], [3, d, 'person', 'третье'], [4, first.value.agent.id, 'agent', '']]);
    expect([await list(), await mine()]).toEqual([[], []]);
    // Ушло один раз, сколько ни повторяй.
    expect(await chats.sendWaiting(alice, chatId, { ids: [a, d], agent: stream })).toEqual({ ok: false, error: 'waiting-changed' });
    expect(await chats.getMessage(alice, chatId, a)).toMatchObject({ ok: true, value: { authorId: alice.id, status: 'done' } });

    // Вместе со следующим сообщением: последнее — новое. С причиной само не уходит.
    const e = await keep('ждало');
    await chats.setWaitingProblem(alice, chatId, 'no-model');
    expect([await list(), await mine()]).toEqual([[[e, 'ждало', 'no-model']], []]);
    const more = await chats.sendWaiting(alice, chatId, { ids: [e], person: { role: 'person', parts: part('новое') }, agent: stream });
    if (!more.ok) throw new Error(more.error);
    expect((await feed()).slice(4).map((m) => m[3])).toEqual(['ждало', 'новое', '']);
    expect(more.value.person.seq).toBe(6);

    // Вещь, о которой писали (5.10): хранится; удалили её — сообщение ждёт дальше без неё.
    const thing = await chats.createChat(alice);
    if (!thing.ok) throw new Error(thing.error);
    const about = await chats.addWaiting(alice, chatId, part('о ней'), thing.value.id);
    if (!about.ok) throw new Error(about.error);
    const aboutOf = async () => ((r) => (r.ok ? r.value.map((m) => m.aboutId) : r.error))(await chats.listWaiting(alice, chatId));
    expect(await aboutOf()).toEqual([thing.value.id]);
    await admin.query('DELETE FROM "chat" WHERE "id" = $1', [thing.value.id]);
    await admin.query('DELETE FROM "thing" WHERE "id" = $1', [thing.value.id]);
    expect(await aboutOf()).toEqual([null]);
    await chats.removeWaiting(alice, chatId, about.value.id);

    // Пределы: знаки на все вместе; одиннадцатое.
    await keep('x'.repeat(WAITING_LIMITS.chars - 5));
    expect(await chats.addWaiting(alice, chatId, part('123456'))).toEqual({ ok: false, error: 'too-many-waiting' });
    const many = await Promise.all(Array.from({ length: 12 }, () => chats.addWaiting(alice, chatId, [{ type: 'file', fileId: alice.id, name: 'a', mime: 'text/plain', sizeBytes: 1 }])));
    expect(many.filter((r) => r.ok)).toHaveLength(WAITING_LIMITS.count - 1);
    // Чат удалён — ждущих нет.
    await admin.query('DELETE FROM "chat" WHERE "id" = $1', [chatId]);
    expect((await admin.query('SELECT 1 FROM "chat_waiting" WHERE "chatId" = $1', [chatId])).rowCount).toBe(0);
  });

  it('агенты 3.14: хранилище заперто — агента с подсказкой не создать (ничего не записано), подсказку не прочитать; список работает', async () => {
    const before = (await chats.listAgents(alice)).length;
    const withPrompt = (await chats.listAgents(alice)).find((x) => x.hasPrompt);
    if (!withPrompt) throw new Error('нет агента с подсказкой');
    docker('restart', container);
    await waitKeys();
    await expect(chats.createAgent(alice, { name: 'Заперто', prompt: 'p' })).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(chats.agentPrompt(alice, withPrompt.id)).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(chats.updateAgent(alice, withPrompt.id, { prompt: 'новая' })).rejects.toBeInstanceOf(PersonalClosedError);
    expect((await chats.listAgents(alice)).length).toBe(before);
    expect(await chats.createAgent(alice, { name: 'Без подсказки' })).toMatchObject({ ok: true });
    expect(await keys.open(code, { id: master.id, email: master.email })).toEqual({ ok: true });
    expect((await chats.agentPrompt(alice, withPrompt.id)).ok).toBe(true);
  }, 60_000);
});
