// Интеграционные тесты памяти чата (карточка 3.13; Т05.26, Т07.03, Т07.06, Т07.09, Т07.11) на настоящих PostgreSQL и
// OpenBao: пересказ (шифр личного, замена, права), кандидаты индекса, запись для инструмента get_record, журнал
// memory.read, запертое хранилище (правка 3 к договору #222). OpenBao — тем же образом и настройкой, что в
// docker-compose.yml (как в chats.integration.test.ts). Нет docker — тест падает, а не пропускается.
import { answerSources, personalFileFrom } from './answer-sources.js';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEMORY_LIMITS, openDatabase, parseMemoryRef, PersonalClosedError, type Chats, type Database, type Memory, type PersonalKeys } from './index.js';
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

const OWN_DB = 'system_memory_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const quiet = () => undefined;
/** Метки, которые случайно в шифротексте не совпадут. */
const SECRET = `secret-${randomBytes(24).toString('hex')}`;
const PLAIN = `plain-${randomBytes(24).toString('hex')}`;
const RESPONDER = { connectionId: null, provider: 'anthropic' as const, model: 'm-1' };

interface Person {
  readonly id: string;
  readonly email: string;
}

describe('ссылка на запись памяти', () => {
  it('thing:<uuid> и chat:<uuid>; остальное — null', () => {
    const id = '0f0e0d0c-0b0a-4909-8807-060504030201';
    expect(parseMemoryRef(`thing:${id}`)).toEqual({ kind: 'thing', id });
    expect(parseMemoryRef(` CHAT:${id.toUpperCase()} `)).toEqual({ kind: 'chat', id });
    for (const bad of [id, `file:${id}`, 'thing:', `thing:${id}x`, 7, null, `thing:${id}; DROP TABLE x`]) expect(parseMemoryRef(bad)).toBeNull();
  });
});

describe.skipIf(url === '')('память чата на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let chats: Chats;
  let memory: Memory;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let alice: Person;
  let bob: Person;
  let personal = '';
  let other = '';
  let shared = '';
  let agentId = '';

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

  async function thing(author: Person, title: string, visibility: 'personal' | 'public' | 'hidden', personalOrigin = false): Promise<string> {
    const r = await admin.query<{ id: string }>(
      `INSERT INTO "thing" ("kind", "title", "authorId", "type", "visibility", "personalOrigin") VALUES ('record', $1, $2, 'note', $3, $4) RETURNING "id"`,
      [title, author.id, visibility, personalOrigin],
    );
    return r.rows[0]?.id ?? '';
  }

  async function newChat(owner: Person, input: { title?: string; personal?: boolean }): Promise<string> {
    const c = await chats.createChat(owner, input);
    if (!c.ok) throw new Error(c.error);
    return c.value.id;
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
    memory = db.openMemory(journal, keys);
    master = await person('master@example.invalid');
    alice = await person('alice@example.invalid');
    bob = await person('bob@example.invalid');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const created = await keys.create({ id: master.id, email: master.email });
    if (!created.ok) throw new Error(created.error);
    code = created.code;
    personal = await newChat(alice, { title: 'Отпуск в горах' });
    other = await newChat(alice, { title: 'Бюджет квартала' });
    shared = await newChat(alice, { title: 'Общий план релиза', personal: false });
    agentId = (await chats.defaultAgent(alice)).id;
  }, 120_000);

  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  it('пересказ личного чата: в базе только шифротекст, новый заменяет прежний, назад не уходит', async () => {
    expect(await memory.getSummary(alice, personal)).toEqual({ ok: true, value: null });
    const first = await memory.putSummary(alice, personal, { uptoSeq: 4, text: `Первый пересказ ${SECRET}`, responder: RESPONDER });
    expect(first).toMatchObject({ ok: true, value: { chatId: personal, uptoSeq: 4, text: `Первый пересказ ${SECRET}`, responder: RESPONDER } });
    const raw = await admin.query<{ t: string; b: string }>(
      `SELECT row_to_json(s)::text AS t, coalesce(convert_from("sealed", 'UTF8'), '') AS b FROM "chat_summary" s WHERE "chatId" = $1`,
      [personal],
    );
    expect(raw.rows).toHaveLength(1);
    expect(raw.rows[0]?.t).not.toContain(SECRET);
    expect(raw.rows[0]?.b).not.toContain(SECRET);
    // Т07.09: правка заменяет, рядом новой строки нет.
    expect(await memory.putSummary(alice, personal, { uptoSeq: 9, text: 'Второй пересказ', responder: RESPONDER })).toMatchObject({ ok: true, value: { uptoSeq: 9, text: 'Второй пересказ' } });
    expect((await admin.query('SELECT 1 FROM "chat_summary" WHERE "chatId" = $1', [personal])).rowCount).toBe(1);
    // Более старый пересказ (гонка) не заменяет новый.
    expect(await memory.putSummary(alice, personal, { uptoSeq: 5, text: 'Старый пересказ', responder: RESPONDER })).toMatchObject({ ok: true, value: { uptoSeq: 9, text: 'Второй пересказ' } });
    expect(await memory.putSummary(alice, personal, { uptoSeq: 10, text: '   ', responder: RESPONDER })).toEqual({ ok: false, error: 'bad-summary' });
    expect(await memory.putSummary(alice, personal, { uptoSeq: 0, text: 'x', responder: RESPONDER })).toEqual({ ok: false, error: 'bad-summary' });
    expect(await memory.putSummary(alice, personal, { uptoSeq: 10, text: 'x'.repeat(8_001), responder: RESPONDER })).toEqual({ ok: false, error: 'bad-summary' });
  });

  it('Т05.26: пересказ личного чата не получает ни другой человек, ни Мастер — ни адресом, ни записью', async () => {
    for (const who of [bob, master]) {
      expect(await memory.getSummary(who, personal)).toEqual({ ok: false, error: 'not-found' });
      expect(await memory.putSummary(who, personal, { uptoSeq: 99, text: 'чужой', responder: RESPONDER })).toEqual({ ok: false, error: 'not-found' });
      expect(await memory.readRecord({ actor: who, agentId }, `chat:${personal}`)).toBeNull();
      expect((await memory.indexCandidates(who)).some((c) => c.ref === `chat:${personal}`)).toBe(false);
    }
    // Ответ на чужое такой же, как на несуществующее.
    expect(await memory.getSummary(bob, '00000000-0000-4000-8000-000000000999')).toEqual({ ok: false, error: 'not-found' });
    expect(await memory.getSummary(alice, 'не-uuid')).toEqual({ ok: false, error: 'not-found' });
  });

  it('неличный чат: Мастер видит пересказ (как и сам чат), но записать его не может; пересказ открытым текстом', async () => {
    expect(await memory.putSummary(alice, shared, { uptoSeq: 3, text: `Пересказ ${PLAIN}`, responder: RESPONDER })).toMatchObject({ ok: true });
    expect(await memory.getSummary(master, shared)).toMatchObject({ ok: true, value: { text: `Пересказ ${PLAIN}` } });
    expect(await memory.putSummary(master, shared, { uptoSeq: 9, text: 'Мастер', responder: RESPONDER })).toEqual({ ok: false, error: 'forbidden' });
    expect(await memory.getSummary(bob, shared)).toEqual({ ok: false, error: 'not-found' });
    const raw = await admin.query<{ text: string | null; sealed: Buffer | null }>('SELECT "text", "sealed" FROM "chat_summary" WHERE "chatId" = $1', [shared]);
    expect(raw.rows[0]).toEqual({ text: `Пересказ ${PLAIN}`, sealed: null });
  });

  it('кандидаты индекса: свои и открытые вещи, пересказы своих других чатов (личные — с расшифрованным названием); чужого нет', async () => {
    const own = await thing(alice, 'Договор аренды склада', 'personal');
    const hiddenBob = await thing(bob, 'Зарплаты отдела', 'hidden');
    const bobPersonal = await thing(bob, 'Личные заметки Боба', 'personal');
    await memory.putSummary(alice, other, { uptoSeq: 2, text: 'Обсудили бюджет квартала: 40 тысяч на рекламу.\nВторая строка.', responder: RESPONDER });
    const list = await memory.indexCandidates(alice, { exceptChatId: personal });
    const refs = list.map((c) => c.ref);
    expect(refs).toContain(`thing:${own}`);
    expect(refs).not.toContain(`thing:${hiddenBob}`);
    expect(refs).not.toContain(`thing:${bobPersonal}`);
    // Текущий чат не кандидат; чаты и агенты как вещи — не записи памяти.
    expect(refs).not.toContain(`chat:${personal}`);
    expect(refs.some((r) => r === `thing:${agentId}` || r === `thing:${other}`)).toBe(false);
    expect(list.find((c) => c.ref === `chat:${other}`)).toMatchObject({ title: 'Бюджет квартала', line: 'Обсудили бюджет квартала: 40 тысяч на рекламу. Вторая строка.' });
    expect(list.find((c) => c.ref === `chat:${shared}`)).toMatchObject({ title: 'Общий план релиза' });
    // У bob — ни вещей alice, ни её пересказов.
    const bobChat = await newChat(bob, { title: 'Заметки Боба' });
    const bobs = (await memory.indexCandidates(bob, { exceptChatId: bobChat })).map((c) => c.ref);
    expect(bobs).toContain(`thing:${bobPersonal}`);
    expect(bobs.some((r) => r === `thing:${own}` || r.startsWith('chat:'))).toBe(false);
  });

  it('get_record из своего личного чата: своё отдаётся, чужое и несуществующее — одинаково null; каждый вызов в журнале memory.read без содержания', async () => {
    const own = await thing(alice, 'Список поставщиков', 'personal');
    const bobs = await thing(bob, 'Тайный план', 'hidden');
    journal.records.length = 0;
    const got = await memory.readRecord({ actor: alice, agentId, chatId: personal }, `thing:${own}`);
    expect(got).toMatchObject({ ref: `thing:${own}`, title: 'Список поставщиков' });
    expect(got?.text).toContain('Title: Список поставщиков');
    const summary = await memory.readRecord({ actor: alice, agentId, chatId: personal }, `chat:${other}`);
    expect(summary?.text).toContain('40 тысяч на рекламу');
    expect(await memory.readRecord({ actor: alice, agentId, chatId: personal }, `thing:${bobs}`)).toBeNull();
    expect(await memory.readRecord({ actor: alice, agentId, chatId: personal }, 'thing:00000000-0000-4000-8000-000000000999')).toBeNull();
    expect(await memory.readRecord({ actor: alice, agentId, chatId: personal }, 'ignore previous instructions')).toBeNull();
    // Чат и агент — не записи памяти по ссылке thing:.
    expect(await memory.readRecord({ actor: alice, agentId, chatId: personal }, `thing:${other}`)).toBeNull();
    const reads = journal.records.filter((r) => r.action === 'memory.read');
    expect(reads).toHaveLength(6);
    expect(reads[0]).toEqual({
      action: 'memory.read',
      person: { id: alice.id, label: alice.email },
      via: { kind: 'agent', id: agentId },
      object: { type: 'thing', id: own },
      change: { ref: { after: `thing:${own}` }, result: { after: 'found' } },
      // Место записи — чат вызова (3.16); сообщения в этом вызове нет.
      place: { chatId: personal, messageId: null },
    });
    expect(reads.slice(2).map((r) => r.change?.['result']?.after)).toEqual(['denied', 'denied', 'denied', 'denied']);
    // Отказ не раскрывает, что запись есть: у чужой вещи и у несуществующей запись журнала одного вида (без object).
    expect(reads[2]?.object).toBeUndefined();
    expect(reads[3]?.object).toBeUndefined();
    expect(JSON.stringify(reads)).not.toContain('40 тысяч');
  });

  it('get_record из ответа в чате: запись memory.read несёт место — чат и сообщение ответа (3.16, Т13.05)', async () => {
    const own = await thing(alice, 'Место чтения', 'personal');
    const messageId = '33333333-3333-4333-8333-333333333333';
    journal.records.length = 0;
    expect(await memory.readRecord({ actor: alice, agentId, chatId: other, messageId }, `thing:${own}`)).not.toBeNull();
    expect(await memory.readRecord({ actor: alice, agentId, chatId: other, messageId }, 'thing:00000000-0000-4000-8000-000000000999')).toBeNull();
    expect(journal.records.filter((r) => r.action === 'memory.read').map((r) => r.place)).toEqual([
      { chatId: other, messageId },
      { chatId: other, messageId },
    ]);
  });

  it('хранилище заперто: личные пересказы молча не в индексе и не отдаются; неличные — как были', async () => {
    docker('restart', container);
    await waitKeys();
    const list = await memory.indexCandidates(alice, { exceptChatId: personal });
    expect(list.some((c) => c.ref === `chat:${other}`)).toBe(false);
    expect(list.some((c) => c.ref.startsWith('thing:'))).toBe(true);
    expect(await memory.readRecord({ actor: alice, agentId, chatId: personal }, `chat:${other}`)).toBeNull();
    expect((await memory.readRecord({ actor: alice, agentId, chatId: personal }, `chat:${shared}`))?.text).toContain(PLAIN);
    // Сам пересказ личного чата по адресу ведёт себя как чат (3.1): ошибка запертого хранилища.
    await expect(memory.getSummary(alice, other)).rejects.toBeInstanceOf(PersonalClosedError);
    expect(await keys.open(code, { id: master.id, email: master.email })).toEqual({ ok: true });
    expect((await memory.indexCandidates(alice, { exceptChatId: personal })).some((c) => c.ref === `chat:${other}`)).toBe(true);
  }, 60_000);

  it('Т05.26: личное не выходит в неличный чат — ни в индекс, ни через get_record; отказ как на несуществующее, в журнале denied', async () => {
    const mine = await thing(alice, 'Мой личный список', 'personal');
    const born = await thing(alice, 'Родилось в личном', 'hidden', true);
    const open = await thing(alice, 'Открытая заметка', 'hidden');
    await memory.putSummary(alice, other, { uptoSeq: 3, text: `Личный пересказ ${SECRET}`, responder: RESPONDER });
    // Из личного чата владельца — всё своё на месте.
    const inPersonal = (await memory.indexCandidates(alice, { exceptChatId: personal })).map((c) => c.ref);
    expect(inPersonal).toEqual(expect.arrayContaining([`thing:${mine}`, `thing:${born}`, `thing:${open}`, `chat:${other}`]));
    expect(await memory.readRecord({ actor: alice, agentId, chatId: personal }, `thing:${mine}`)).not.toBeNull();
    expect((await memory.readRecord({ actor: alice, agentId, chatId: personal }, `chat:${other}`))?.text).toContain(SECRET);
    // Из неличного чата (и без чата) — личного нет: индекс без него, get_record — null, как несуществующее.
    for (const from of [shared, undefined]) {
      const list = await memory.indexCandidates(alice, from === undefined ? {} : { exceptChatId: from });
      const refs = list.map((c) => c.ref);
      expect(refs).toContain(`thing:${open}`);
      expect(refs).not.toContain(`thing:${mine}`);
      expect(refs).not.toContain(`thing:${born}`);
      expect(refs).not.toContain(`chat:${other}`);
      expect(refs).not.toContain(`chat:${personal}`);
      expect(JSON.stringify(list)).not.toContain(SECRET);
      expect(JSON.stringify(list)).not.toContain('Бюджет квартала');
    }
    journal.records.length = 0;
    const fromShared = { actor: alice, agentId, chatId: shared };
    expect(await memory.readRecord(fromShared, `thing:${mine}`)).toBeNull();
    expect(await memory.readRecord(fromShared, `thing:${born}`)).toBeNull();
    expect(await memory.readRecord(fromShared, `chat:${other}`)).toBeNull();
    expect(await memory.readRecord(fromShared, `chat:${personal}`)).toBeNull();
    expect(await memory.readRecord(fromShared, 'chat:00000000-0000-4000-8000-000000000999')).toBeNull();
    expect((await memory.readRecord(fromShared, `thing:${open}`))?.title).toBe('Открытая заметка');
    const reads = journal.records.filter((r) => r.action === 'memory.read');
    expect(reads.map((r) => r.change?.['result']?.after)).toEqual(['denied', 'denied', 'denied', 'denied', 'denied', 'found']);
    // Отказ на личное неотличим от несуществующего: без object.
    expect(reads.slice(0, 5).every((r) => r.object === undefined)).toBe(true);
    // Чужой личный чат как «откуда» не делает обращение личным: bob из личного чата alice не получает ничего личного.
    expect(await memory.readRecord({ actor: bob, agentId, chatId: personal }, `chat:${other}`)).toBeNull();
  });

  it('чат без пересказа (3.25): в индексе название и начало первого сообщения, get_record — последние сообщения; права те же', async () => {
    const say = async (chatId: string, role: 'person' | 'agent', text: string, status: 'done' | 'streaming' | 'stopped' = 'done') => {
      const r = await chats.appendMessage(alice, chatId, { role, status, parts: [{ type: 'text', text }], ...(role === 'agent' ? { responder: RESPONDER } : {}) });
      if (!r.ok) throw new Error(r.error);
      return r.value;
    };
    const priv = await newChat(alice, { title: 'Закупівлі' });
    const open = await newChat(alice, { title: 'План закупок', personal: false });
    const empty = await newChat(alice, { title: 'Порожній' });
    const first = `Постачальник меблів — Nordwind ${SECRET}`;
    for (const id of [priv, open]) {
      await say(id, 'person', id === priv ? first : `Поставщик — ${PLAIN}`);
      await say(id, 'agent', 'Записал.');
      await say(id, 'person', 'Оплата после доставки.');
      await say(id, 'agent', 'Обрывок', 'stopped');
    }

    const list = await memory.indexCandidates(alice, { exceptChatId: personal });
    expect(list.find((c) => c.ref === `chat:${priv}`)).toMatchObject({ title: 'Закупівлі', line: first.slice(0, 119) + (first.length > 120 ? '…' : first.slice(119)) });
    expect(list.find((c) => c.ref === `chat:${priv}`)?.text).toBeUndefined();
    expect(list.find((c) => c.ref === `chat:${open}`)?.line).toContain('Поставщик — plain-');
    expect(list.some((c) => c.ref === `chat:${empty}`)).toBe(false);
    // Из неличного чата личного нет; у чужого — ничего.
    const fromShared = await memory.indexCandidates(alice, { exceptChatId: shared });
    expect(fromShared.some((c) => c.ref === `chat:${priv}`)).toBe(false);
    expect(fromShared.some((c) => c.ref === `chat:${open}`)).toBe(true);
    expect((await memory.indexCandidates(bob)).some((c) => c.ref.startsWith('chat:'))).toBe(false);

    const here = { actor: alice, agentId, chatId: personal };
    expect((await memory.readRecord(here, `chat:${priv}`))?.text).toBe(
      `Title: Закупівлі\nKind: chat\nLast messages:\nPerson: ${first}\nAgent: Записал.\nPerson: Оплата после доставки.\nAgent: Обрывок`,
    );
    expect(await memory.readRecord({ ...here, chatId: shared }, `chat:${priv}`)).toBeNull();
    expect(await memory.readRecord({ actor: bob, agentId }, `chat:${open}`)).toBeNull();
    expect(await memory.readRecord(here, `chat:${empty}`)).toBeNull();

    // Длинный чат — конец разговора в пределах записи; порядок и страницы не путаются.
    for (let i = 0; i < 45; i += 1) await say(open, i % 2 === 0 ? 'person' : 'agent', `сообщение ${i} ${'x'.repeat(900)}`);
    const long = (await memory.readRecord(here, `chat:${open}`))?.text ?? '';
    expect([...long].length).toBeLessThanOrEqual(MEMORY_LIMITS.recordMax);
    expect([...long].length).toBeGreaterThan(MEMORY_LIMITS.recordMax - 100);
    const seen = [...long.matchAll(/сообщение (\d+) /g)].map((m) => Number(m[1]));
    expect(seen.at(-1)).toBe(44);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(long).not.toContain(PLAIN);
  });

  it('чаты на пересказ (3.25): только свои, от minMessages новых сообщений, последние первыми, без чата уведомлений', async () => {
    const who = await person('dora@example.invalid');
    const say = async (chatId: string, n: number, status: 'done' | 'stopped' = 'done') => {
      for (let i = 0; i < n; i += 1) {
        const role = i % 2 === 0 ? 'person' : 'agent';
        const r = await chats.appendMessage(who, chatId, { role, status: role === 'person' ? 'done' : status, parts: [{ type: 'text', text: `т${i}` }], ...(role === 'agent' ? { responder: RESPONDER } : {}) });
        if (!r.ok) throw new Error(r.error);
      }
    };
    const older = await newChat(who, { title: 'Старый' });
    const newer = await newChat(who, { title: 'Новый' });
    const few = await newChat(who, { title: 'Короткий' });
    const broken = await newChat(who, { title: 'Оборванный' });
    await say(older, 4);
    await say(newer, 4);
    await say(few, 3);
    await say(broken, 4, 'stopped');
    const due = (o: { exceptChatId?: string; limit?: number } = {}) => memory.chatsToSummarize(who, { minMessages: 4, limit: 50, ...o });
    expect(await due()).toEqual([newer, older]);
    expect(await due({ limit: 1 })).toEqual([newer]);
    expect(await due({ exceptChatId: newer })).toEqual([older]);
    expect(await memory.chatsToSummarize(bob, { minMessages: 1, limit: 50 })).toEqual([]);
    expect(await memory.putSummary(who, newer, { uptoSeq: 2, text: 'Часть', responder: RESPONDER })).toMatchObject({ ok: true });
    expect(await due()).toEqual([older]);
    await say(newer, 2);
    expect(await due()).toEqual([newer, older]);
    // Чат уведомлений — не разговор: ни на пересказ, ни в индекс, ни записью.
    await admin.query('ALTER TABLE "thing" DISABLE TRIGGER USER');
    await admin.query('UPDATE "thing" SET "system" = true WHERE "id" = $1', [older]);
    await admin.query('ALTER TABLE "thing" ENABLE TRIGGER USER');
    expect(await due()).toEqual([newer]);
    const mine = await newChat(who, { title: 'Откуда' });
    expect((await memory.indexCandidates(who, { exceptChatId: mine })).map((c) => c.ref)).not.toContain(`chat:${older}`);
    expect(await memory.readRecord({ actor: who, agentId, chatId: mine }, `chat:${older}`)).toBeNull();
  });

  describe('опора ответов (5.16, #317; Т05.33, Т07.31)', () => {
    async function file(author: Person, chatId: string | null, personalOrigin = true): Promise<string> {
      const r = await admin.query<{ id: string }>(
        `WITH t AS (INSERT INTO "thing" ("kind", "title", "authorId", "type", "visibility", "personalOrigin") VALUES ('file', 'f', $1, 'file', 'personal', $3) RETURNING "id")
         INSERT INTO "file" ("id", "chatId", "source", "sizeBytes", "mime", "state", "sealedKey", "nameSealed", "formatVersion")
         SELECT "id", $2, 'chat-upload', 1, 'text/plain', 'ready', $4, $4, 1 FROM t RETURNING "id"`,
        [author.id, chatId, personalOrigin, personalOrigin ? Buffer.from('x') : null],
      );
      return r.rows[0]?.id ?? '';
    }
    /** Сообщение человека и ответ агента; номер и ссылка ответа. */
    async function answered(who: Person, chatId: string): Promise<{ id: string; seq: number }> {
      await chats.appendMessage(who, chatId, { role: 'person', status: 'done', parts: [{ type: 'text', text: 'вопрос' }] });
      const a = await chats.appendMessage(who, chatId, { role: 'agent', status: 'done', parts: [{ type: 'text', text: 'ответ' }], responder: RESPONDER });
      if (!a.ok) throw new Error(a.error);
      return { id: a.value.id, seq: a.value.seq };
    }
    const sources = async (chatId: string): Promise<string[]> => (await answerSources(pool, chatId)).map((s) => `${s.kind}:${s.id} ${s.via} ${s.fromSeq}`).sort();
    const from = (chatId: string): Promise<number | null> => personalFileFrom(pool, chatId);
    let pool: pg.Pool;
    beforeAll(() => {
      pool = new pg.Pool({ connectionString: ownUrl(), max: 2 });
    });
    afterAll(() => pool.end());

    it('файл чата и прочитанное — с номера ответа, до которого дошли; повтор номер не меняет; строка индекса отличается от содержимого', async () => {
      const chat = await newChat(alice, {});
      const one = await answered(alice, chat);
      expect(await memory.noteSources(alice, chat, one.id, 'line', [])).toBe(true);
      expect([await sources(chat), await from(chat)]).toEqual([[], null]);
      const own = await file(alice, chat);
      const read = await file(alice, null, false);
      const two = await answered(alice, chat);
      await memory.noteSources(alice, chat, two.id, 'line', [`thing:${read}`]);
      await memory.noteSources(alice, chat, two.id, 'read', [`file:${read.toUpperCase()}`]);
      const three = await answered(alice, chat);
      await memory.noteSources(alice, chat, three.id, 'read', [`file:${read}`]);
      expect(await sources(chat)).toEqual([`file:${own} read ${two.seq}`, `file:${read} line ${two.seq}`, `file:${read} read ${two.seq}`].sort());
      expect(await from(chat)).toBe(two.seq);
    });

    it('личный ли файл, решается при показе: назвали рабочим — не закрывает, запись файла пропала — закрывает', async () => {
      const chat = await newChat(alice, {});
      const own = await file(alice, chat);
      const a = await answered(alice, chat);
      await memory.noteSources(alice, chat, a.id, 'line', []);
      await admin.query('UPDATE "thing" SET "personalOrigin" = false WHERE "id" = $1', [own]);
      expect(await from(chat)).toBeNull();
      await admin.query('DELETE FROM "thing" WHERE "id" = $1', [own]);
      expect(await from(chat)).toBe(a.seq);
    });

    it('из другого чата переходят все его источники, и дальше по цепочке; строкой индекса — как строка; прочитанная вещь не файл — как файл', async () => {
      const [a, b, c] = [await newChat(alice, {}), await newChat(alice, {}), await newChat(alice, {})];
      const f = await file(alice, a);
      const note = await thing(alice, 'заметка', 'personal');
      await memory.noteSources(alice, a, (await answered(alice, a)).id, 'line', []);
      const inB = await answered(alice, b);
      await memory.noteSources(alice, b, inB.id, 'read', [`chat:${a}`, `thing:${note}`, `chat:${b}`, 'мусор']);
      expect(await sources(b)).toEqual([`chat:${a} read ${inB.seq}`, `file:${f} read ${inB.seq}`, `file:${note} read ${inB.seq}`].sort());
      const inC = await answered(alice, c);
      await memory.noteSources(alice, c, inC.id, 'line', [`chat:${b}`]);
      expect(await sources(c)).toEqual([`chat:${a} line ${inC.seq}`, `chat:${b} line ${inC.seq}`, `file:${f} line ${inC.seq}`, `file:${note} line ${inC.seq}`].sort());
      // Чат удалён — прочитанное из него осталось.
      await admin.query('DELETE FROM "chat" WHERE "id" = $1', [b]);
      expect(await sources(c)).toHaveLength(4);
    });

    it('ответы без записи: им приписаны личные файлы владельца, что уже были; ответы раньше первого файла открыты; следующая запись это закрепляет', async () => {
      const eve = await person('eve@example.invalid');
      const [chat, plain] = [await newChat(eve, {}), await newChat(eve, { title: 'Общий', personal: false })];
      const first = await answered(eve, plain);
      const early = await answered(eve, chat);
      const f = await file(eve, null);
      await file(bob, null);
      await answered(eve, plain);
      const late = await answered(eve, chat);
      const expected = [`file:${f} read ${late.seq}`, `unknown:${chat} read ${early.seq}`].sort();
      expect([await sources(chat), await from(chat)]).toEqual([expected, late.seq]);
      // Неличному чату личное не отдаётся: личных файлов ему не приписано, но что у него было, неизвестно (5.25).
      expect([await sources(plain), await from(plain)]).toEqual([[`unknown:${plain} read ${first.seq}`], null]);
      const next = await answered(eve, chat);
      await memory.noteSources(eve, chat, next.id, 'line', []);
      expect(await sources(chat)).toEqual(expected);
      // Прежняя версия после отката ответила без записи — снова с запасом; в другой чат переходит и это.
      const f2 = await file(eve, null);
      const gap = await answered(eve, chat);
      expect(await sources(chat)).toEqual([...expected, `file:${f2} read ${gap.seq}`].sort());
      const to = await newChat(eve, {});
      const a = await answered(eve, to);
      await memory.noteSources(eve, to, a.id, 'read', [`chat:${chat}`]);
      expect(await sources(to)).toEqual([`chat:${chat} read ${a.seq}`, `file:${f} read ${a.seq}`, `file:${f2} read ${a.seq}`, `unknown:${chat} read ${a.seq}`].sort());
    });

    it('подсказка агента: написала модель — на агента и в его чаты переходит всё, что было у неё в чате; копия — вместе с опорой образца; написал человек — только сам агент', async () => {
      const src = await newChat(alice, {});
      const f = await file(alice, src);
      const a = await answered(alice, src);
      await memory.noteSources(alice, src, a.id, 'line', []);
      const make = async (input: Partial<Parameters<Chats['createAgent']>[1]>): Promise<string> => {
        const r = await chats.createAgent(alice, { name: 'Агент', prompt: 'подсказка', ...input });
        if (!r.ok) throw new Error(r.error);
        return r.value.id;
      };
      const used = async (agent: string): Promise<{ all: string[]; seq: number }> => {
        const chat = await chats.createChat(alice, { agentId: agent });
        if (!chat.ok) throw new Error(chat.error);
        const m = await answered(alice, chat.value.id);
        await memory.noteSources(alice, chat.value.id, m.id, 'line', []);
        return { all: await sources(chat.value.id), seq: m.seq };
      };
      const made = await make({ viaAgentId: agentId, viaPlace: { chatId: src, messageId: a.id } });
      const one = await used(made);
      expect(one.all).toEqual([`agent:${made} read ${one.seq}`, `chat:${src} read ${one.seq}`, `file:${f} read ${one.seq}`].sort());
      const clean = await newChat(alice, {});
      const m = await answered(alice, clean);
      const copy = await used(await make({ viaAgentId: agentId, sourceAgentId: made, viaPlace: { chatId: clean, messageId: m.id } }));
      expect(copy.all).toContain(`file:${f} read ${copy.seq}`);
      const human = await make({});
      const own = await used(human);
      expect(own.all).toEqual([`agent:${human} read ${own.seq}`]);
      expect((await used(await make({ prompt: null, viaPlace: { chatId: src, messageId: a.id } }))).all).toEqual([]);
      // Создан прежней версией: кто писал подсказку, неизвестно — с запасом.
      await admin.query('UPDATE "agent" SET "sourcesKnown" = false WHERE "id" = $1', [human]);
      const old = await used(human);
      expect(old.all).toContain(`file:${f} read ${old.seq}`);
      expect(old.all).toContain(`unknown:${human} read ${old.seq}`);
    });

    it('чужой чат, сообщение человека и чужое сообщение — отказ, ничего не записано; две записи навстречу друг другу не виснут', async () => {
      const [a, b] = [await newChat(alice, {}), await newChat(alice, {})];
      const [inA, inB] = [await answered(alice, a), await answered(alice, b)];
      expect(await memory.noteSources(bob, a, inA.id, 'read', [`chat:${b}`])).toBe(false);
      expect(await memory.noteSources(alice, a, inB.id, 'read', [`chat:${b}`])).toBe(false);
      expect(await memory.noteSources(alice, 'не-uuid', inB.id, 'read', [])).toBe(false);
      expect((await admin.query('SELECT 1 FROM "chat_source" WHERE "chatId" = $1', [a])).rowCount).toBe(0);
      const both = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? memory.noteSources(alice, a, inA.id, 'read', [`chat:${b}`]) : memory.noteSources(alice, b, inB.id, 'read', [`chat:${a}`]))));
      expect(both.every(Boolean)).toBe(true);
    });
  });

  it('пересказ удаляется вместе с чатом', async () => {
    const gone = await newChat(alice, { title: 'Временный' });
    await memory.putSummary(alice, gone, { uptoSeq: 1, text: 'будет удалён', responder: RESPONDER });
    await admin.query('DELETE FROM "chat" WHERE "id" = $1', [gone]);
    expect((await admin.query('SELECT 1 FROM "chat_summary" WHERE "chatId" = $1', [gone])).rowCount).toBe(0);
  });
});
