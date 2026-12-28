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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MEMORY_LIMITS, openDatabase, parseMemoryRef, PersonalClosedError, type Chats, type Database, type Memory, type PersonalKeys, type PersonSkills, type SkillUse } from './index.js';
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

  it('чат в архиве (6.118): агент его помнит и видит пометку; вернули — пометки нет', async () => {
    const read = async () => (await memory.readRecord({ actor: alice, agentId, chatId: personal }, `chat:${other}`))?.text.split('\n').slice(0, 3);
    const before = await read();
    await admin.query('UPDATE "chat" SET "archivedAt" = now() WHERE "id" = $1', [other]);
    expect((await memory.indexCandidates(alice, { exceptChatId: personal })).some((c) => c.ref === `chat:${other}`)).toBe(true);
    expect(await read()).toEqual([before?.[0], 'Archived: yes', 'Kind: chat summary']);
    await admin.query('UPDATE "chat" SET "archivedAt" = NULL WHERE "id" = $1', [other]);
    expect(await read()).toEqual(before);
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

  it('Т05.44: «только факт» — о личных чатах одна дата, и при запертом хранилище; своя настройка, в журнале «было» и «стало»', async () => {
    const settings = db.openAgentMemorySettings(journal);
    // Свой человек со своими чатами: прочие тесты этих чатов не видят.
    const dana = await person('dana@example.invalid');
    const [here, past, work] = [await newChat(dana, { title: 'Нынешний' }), await newChat(dana, { title: 'Бюджет квартала' }), await newChat(dana, { title: 'План релиза', personal: false })];
    await thing(dana, 'Заметка', 'personal');
    for (const [id, text] of [[past, 'Обсудили 40 тысяч на рекламу.'], [work, 'Выпускаем в мае.']] as const) expect((await memory.putSummary(dana, id, { uptoSeq: 2, text, responder: RESPONDER })).ok).toBe(true);
    await admin.query(`UPDATE "chat" SET "lastMessageAt" = '2026-12-20T10:00:00Z' WHERE "id" = $1`, [past]);
    const before = await memory.indexCandidates(dana, { exceptChatId: here });
    expect(await settings.get(dana)).toBe('line');
    journal.records.length = 0;
    await settings.set(dana, 'line');
    expect(journal.records).toEqual([]);
    await settings.set(dana, 'fact');
    await settings.set(dana, 'fact');
    expect(journal.records).toEqual([
      { action: 'memory.setting-changed', person: { id: dana.id, label: dana.email }, object: { type: 'setting', id: 'agent-memory' }, change: { 'personal-chats': { before: 'line', after: 'fact' } } },
    ]);
    expect([await settings.get(bob), await settings.get(master)]).toEqual(['line', 'line']);
    const fact = { ref: `chat:${past}`, title: 'personal chat', line: '2026-12-20', fact: true, at: '2026-12-20T10:00:00.000Z' };
    const chatsOf = async (exceptChatId?: string) => (await memory.indexCandidates(dana, exceptChatId === undefined ? {} : { exceptChatId })).filter((c) => c.ref.startsWith('chat:'));
    const list = await memory.indexCandidates(dana, { exceptChatId: here });
    expect(list.find((c) => c.ref === `chat:${past}`)).toEqual(fact);
    expect(JSON.stringify(list)).not.toMatch(/Бюджет квартала|40 тысяч/);
    // Вещи и неличные чаты — как были.
    const rest = (l: typeof list) => l.filter((c) => c.ref !== `chat:${past}`);
    expect(rest(list)).toEqual(rest(before));
    // Личный чат открыли — он и дальше одна дата; из неличного чата о личных не видно и её.
    await admin.query(`UPDATE "thing" SET "personalOrigin" = false, "visibility" = 'public' WHERE "id" = $1`, [past]);
    expect((await chatsOf(here)).find((c) => c.ref === `chat:${past}`)).toEqual(fact);
    await admin.query(`UPDATE "thing" SET "personalOrigin" = true, "visibility" = 'personal' WHERE "id" = $1`, [past]);
    for (const from of [work, undefined]) expect((await chatsOf(from)).some((c) => c.fact === true)).toBe(false);
    // Попросил человек — чат открывается целиком.
    expect((await memory.readRecord({ actor: dana, agentId, chatId: here }, `chat:${past}`))?.text).toContain('40 тысяч');
    // Последние десять, новые первыми; чата без слов нет.
    const many: string[] = [];
    for (let i = 1; i <= 11; i += 1) {
      many.unshift(await newChat(dana, { title: `Чат ${i}` }));
      expect((await chats.appendMessage(dana, many[0] ?? '', { role: 'person', status: 'done', parts: [{ type: 'text', text: 'слова' }] })).ok).toBe(true);
      await admin.query(`UPDATE "chat" SET "lastMessageAt" = $2 WHERE "id" = $1`, [many[0], new Date(Date.UTC(2027, 0, i))]);
    }
    await newChat(dana, { title: 'Пустой' });
    const latest = (await chatsOf(here)).filter((c) => c.fact === true).map((c) => c.ref);
    expect(latest).toEqual(many.slice(0, 10).map((id) => `chat:${id}`));
    docker('restart', container);
    await waitKeys();
    expect((await chatsOf(here)).filter((c) => c.fact === true).map((c) => c.ref)).toEqual(latest);
    expect(await keys.open(code, { id: master.id, email: master.email })).toEqual({ ok: true });
    // Журнал не записался — настройка прежняя.
    const broken = db.openAgentMemorySettings({ ...journal, record: () => Promise.reject(new Error('журнал недоступен')) });
    await expect(broken.set(dana, 'line')).rejects.toThrow('журнал недоступен');
    expect(await settings.get(dana)).toBe('fact');
    // Два одинаковых сохранения сразу — одна запись; выключили — название вернулось.
    journal.records.length = 0;
    await Promise.all([settings.set(dana, 'line'), settings.set(dana, 'line')]);
    expect(journal.records).toHaveLength(1);
    expect((await chatsOf(here)).find((c) => c.ref === `chat:${past}`)).toMatchObject({ title: 'Бюджет квартала' });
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

  describe('скиллы в ответах агента (карточка 6.51; Т07.12, Т07.35, Т10.32, Т10.47, Т13.23)', () => {
    let skills: SkillUse;
    const TEXT = 'Шаг 1. Собери цифры.\nШаг 2. Напиши отчёт.';

    async function skill(author: Person, title: string, visibility: 'personal' | 'public' | 'hidden', input: { text?: string; when?: string } = {}): Promise<string> {
      const r = await admin.query<{ id: string }>(
        `INSERT INTO "thing" ("kind", "title", "authorId", "type", "visibility") VALUES ('skill', $1, $2, 'skill', $3) RETURNING "id"`,
        [title, author.id, visibility],
      );
      const id = r.rows[0]?.id ?? '';
      await admin.query('INSERT INTO "skill" ("id", "text", "revision", "whenToUse") VALUES ($1, $2, 1, $3)', [id, input.text ?? TEXT, input.when ?? null]);
      await admin.query('INSERT INTO "skill_version" ("skillId", "number", "title", "text") VALUES ($1, 1, $2, $3)', [id, title, input.text ?? TEXT]);
      return id;
    }
    /** Скилл Боба, которым он поделился с Алисой. */
    async function given(title: string, visibility: 'public' | 'hidden' = 'public', input: { text?: string } = {}): Promise<string> {
      const id = await skill(bob, title, visibility, input);
      await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, alice.id]);
      return id;
    }
    async function edit(id: string, text: string): Promise<void> {
      await admin.query('UPDATE "skill" SET "text" = $2, "revision" = 2 WHERE "id" = $1', [id, text]);
      await admin.query('INSERT INTO "skill_version" ("skillId", "number", "title", "text") SELECT "id", 2, "title", $2 FROM "thing" WHERE "id" = $1', [id, text]);
    }
    async function answered(who: Person, chatId: string): Promise<string> {
      await chats.appendMessage(who, chatId, { role: 'person', parts: [{ type: 'text', text: 'вопрос' }] });
      const m = await chats.appendMessage(who, chatId, { role: 'agent', status: 'streaming', parts: [] });
      if (!m.ok) throw new Error(m.error);
      return m.value.id;
    }
    const by = (who: Person, chatId: string, messageId: string) => ({ actor: who, agentId, chatId, messageId });
    const take = { how: 'chosen', maxChars: 100_000 } as const;
    const rows = async (messageId: string) => (await admin.query('SELECT "skillId", "version", "how", "task", "item" FROM "answer_skill" WHERE "messageId" = $1', [messageId])).rows;

    beforeAll(() => {
      skills = db.openSkillUse(journal);
    });

    it('предлагаются свои и чужие открытые, у чужого — чей он; описание — «когда применять» или начало текста; свой личный — в любом чате, чужой — нигде', async () => {
      const mine = await skill(alice, 'Мой отчёт', 'personal', { when: '  когда просят\nотчёт ' });
      const open = await given('Открытый', 'hidden', { text: `  Начало\n\nтекста ${'слово '.repeat(100)}` });
      const [hidden, titleOnly] = [await skill(bob, 'Скрытый', 'hidden'), await skill(bob, 'Видно только название', 'public')];
      const bobs = await skill(bob, 'Личный Боба', 'personal');
      const gone = await given('Удалённый');
      await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [gone]);
      const here = new Map((await skills.offers(alice, shared)).map((o) => [o.id, o]));
      expect(here.get(mine)).toMatchObject({ title: 'Мой отчёт', hint: 'когда просят отчёт', owner: null, version: 1 });
      expect(here.get(open)).toMatchObject({ owner: bob.email, hint: expect.stringMatching(/^Начало текста слово .*…$/) });
      expect([...(here.get(open)?.hint ?? '')]).toHaveLength(200);
      for (const id of [hidden, titleOnly, bobs, gone]) expect(here.has(id)).toBe(false);
      // Права — на каждом вызове; отказ один и тот же, записей нет.
      const at = await answered(alice, shared);
      for (const id of [hidden, titleOnly, bobs, gone, '00000000-0000-4000-8000-000000000999', 'не-uuid']) expect(await skills.take(by(alice, shared, at), { id, ...take })).toEqual({ ok: false, error: 'not-found' });
      expect(await rows(at)).toEqual([]);
      // Общий чат: личный скилл того, кто спросил, берётся; у коллеги под ответом о нём ничего.
      expect(await skills.take(by(alice, shared, at), { id: mine, ...take })).toMatchObject({ ok: true, title: 'Мой отчёт' });
      expect((await skills.shown(alice, [at])).get(at)).toMatchObject([{ id: mine }]);
      expect((await skills.shown(bob, [at])).size).toBe(0);
    });

    it('чужой личный скилл и Мастер (Т07.57): агент его не берёт и не предлагает, пока хозяин не поделился', async () => {
      const [id, work] = [await skill(bob, 'Личный Боба', 'personal'), await skill(bob, 'Рабочий Боба', 'hidden')];
      const chat = await newChat(master, { title: 'Чат Мастера' });
      const at = await answered(master, chat);
      const offered = async () => (await skills.offers(master, chat)).map((o) => o.id);
      expect(await offered()).toContain(work);
      expect(await offered()).not.toContain(id);
      expect(await skills.take(by(master, chat, at), { id, ...take })).toEqual({ ok: false, error: 'not-found' });
      expect(await rows(at)).toEqual([]);
      await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, master.id]);
      expect(await offered()).toContain(id);
      expect(await skills.take(by(master, chat, at), { id, ...take })).toMatchObject({ ok: true, owner: bob.email });
    });

    it('взятый записан у ответа и в журнал один раз; версия одна на ответ — та, что была в его начале; в следующем ответе новая', async () => {
      const id = await given('Отчёт');
      const at = await answered(alice, shared);
      await edit(id, 'Новый текст');
      journal.records.length = 0;
      const first = await skills.take(by(alice, shared, at), { id, version: 1, task: { number: 3, item: [1, 2] }, ...take });
      expect(first).toEqual({ ok: true, id, title: 'Отчёт', owner: bob.email, version: 1, text: TEXT });
      expect(await skills.take(by(alice, shared, at), { id, version: 2, ...take })).toEqual(first);
      expect(await rows(at)).toEqual([{ skillId: id, version: 1, how: 'chosen', task: 3, item: [1, 2] }]);
      expect(journal.records).toEqual([
        {
          action: 'skill.taken',
          person: { id: alice.id, label: alice.email },
          via: { kind: 'agent', id: agentId },
          object: { type: 'thing', id },
          change: { version: { after: 1 }, how: { after: 'chosen' }, chat: { after: 'work' } },
          place: { chatId: shared, messageId: at },
        },
      ]);
      const next = await answered(alice, personal);
      expect(await skills.take(by(alice, personal, next), { id, ...take })).toMatchObject({ ok: true, version: 2, text: 'Новый текст' });
      // Личный чат отмечен: автору скилла это использование не показывается (Т13.23).
      expect(journal.records.at(-1)?.change).toMatchObject({ chat: { after: 'personal' } });
    });

    it('не помещается, журнал недоступен, чужой ответ, сообщение не этого чата — текста нет и записи нет', async () => {
      const id = await given('Длинный');
      const at = await answered(alice, shared);
      expect(await skills.take(by(alice, shared, at), { id, how: 'chosen', maxChars: TEXT.length - 1 })).toEqual({ ok: false, error: 'too-long', chars: TEXT.length });
      journal.down = true;
      await expect(skills.take(by(alice, shared, at), { id, ...take })).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
      journal.down = false;
      expect(await skills.take(by(alice, personal, at), { id, ...take })).toEqual({ ok: false, error: 'not-found' });
      for (const who of [bob, master]) expect(await skills.take(by(who, shared, at), { id, ...take })).toEqual({ ok: false, error: 'not-found' });
      const said = await chats.appendMessage(alice, shared, { role: 'person', parts: [{ type: 'text', text: 'x' }] });
      expect(said.ok && (await skills.take(by(alice, shared, said.value.id), { id, ...take }))).toEqual({ ok: false, error: 'not-found' });
      expect(await rows(at)).toEqual([]);
      // Два вызова сразу — одна запись.
      const both = await Promise.all([1, 2].map(() => skills.take(by(alice, shared, at), { id, ...take })));
      expect(both.map((r) => r.ok)).toEqual([true, true]);
      expect(await rows(at)).toHaveLength(1);
    });

    it('скиллы идущей работы (6.53): ставится нынешняя версия, по порядку, пока помещается; закрытый и удалённый пропущены; записано до выдачи', async () => {
      const [a, b, closed, gone, big] = [await given('А', 'public', { text: 'а'.repeat(60_000) }), await given('Б'), await given('В', 'hidden'), await given('Г'), await given('Д', 'public', { text: 'д'.repeat(50_000) })];
      await edit(b, 'Новый Б');
      await admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [closed]);
      await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [gone]);
      const node = [a, closed, gone, big, b, a].map((skillId) => ({ skillId, how: 'chosen' as const, task: { number: 2, item: [1] } }));
      const at = await answered(alice, shared);
      const put = await skills.place(by(alice, shared, at), node);
      expect(put.node.map((x) => [x.id, x.version, x.owner])).toEqual([[a, 1, bob.email], [b, 2, bob.email]]);
      expect(put.chars).toBe(60_007);
      expect([put.always, put.stops]).toEqual([[], []]);
      const row = (skillId: string, version: number) => ({ skillId, version, how: 'chosen', task: 2, item: [1] });
      expect(await rows(at)).toEqual([row(a, 1), row(b, 2)]);
      const next = await answered(alice, shared);
      journal.down = true;
      await expect(skills.place(by(alice, shared, next), node)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
      journal.down = false;
      expect(await rows(next)).toEqual([]);
      await expect(skills.place(by(bob, shared, next), node)).rejects.toThrow('ответа нет');
      expect(await skills.place(by(alice, shared, next), [])).toEqual({ named: [], here: [], always: [], node: [], stops: [], chars: 0 });
    });

    it('под ответом — только спросившему: открытый с названием, закрытый без него, скрытого нет вовсе, удалённый — «удалён»; остальным — ничего', async () => {
      const [open, closed, hidden, gone, secret] = [await given('А'), await given('Б'), await given('В'), await given('Г'), await given('Д')];
      const at = await answered(alice, shared);
      for (const id of [open, closed, hidden, gone, secret]) expect(await skills.take(by(alice, shared, at), { id, ...take })).toMatchObject({ ok: true });
      await admin.query('DELETE FROM "thing_access" WHERE "thingId" = ANY($1::uuid[])', [[closed, hidden, secret]]);
      await admin.query(`UPDATE "thing" SET "visibility" = 'personal' WHERE "id" = $1`, [closed]);
      await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = ANY($1::uuid[])`, [[hidden, secret]]);
      await admin.query(`UPDATE "thing" SET "deletedAt" = now() WHERE "id" = ANY($1::uuid[])`, [[gone, secret]]);
      expect((await skills.shown(alice, [at])).get(at)).toEqual([{ id: open, title: 'А', version: 1, how: 'chosen' }, { hidden: true }, { deleted: true }]);
      // У остальных читателей нет ничего: и у Боба, чьи это скиллы, и у Мастера, который их открывает; даже когда чат им открыт.
      await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2) ON CONFLICT DO NOTHING', [shared, bob.id]);
      for (const who of [bob, master]) expect((await skills.shown(who, [at])).size).toBe(0);
      // Спросил потом другой — у прежнего ответа спросивший прежний, у нового новый.
      const said = await chats.appendMessage(alice, shared, { role: 'person', parts: [{ type: 'text', text: 'а мне?' }] });
      await admin.query('UPDATE "chat_message" SET "authorId" = $2 WHERE "id" = $1', [said.ok ? said.value.id : null, bob.id]);
      const next = await chats.appendMessage(alice, shared, { role: 'agent', status: 'streaming', parts: [] });
      expect(next.ok && (await skills.take(by(alice, shared, next.value.id), { id: open, ...take })).ok).toBe(true);
      expect([...(await skills.shown(bob, [at, next.ok ? next.value.id : ''])).keys()]).toEqual([next.ok ? next.value.id : '']);
      expect([...(await skills.shown(alice, [at, next.ok ? next.value.id : ''])).keys()]).toEqual([at]);
      // Вещь стёрта совсем: запись осталась, показывается «удалён».
      await admin.query('DELETE FROM "thing" WHERE "id" = $1', [open]);
      expect((await skills.shown(alice, [at, 'не-uuid'])).get(at)).toContainEqual({ deleted: true });
      expect(await rows(at)).toHaveLength(5);
    });

    describe('когда действует скилл человека (карточка 6.61; Т07.14, Т07.34–Т07.39, Т07.42, Т07.53, Т07.55, Т10.06)', () => {
      let own: PersonSkills;
      let work = '';
      const none = { named: [], here: [], always: [], node: [], stops: [], chars: 0 };
      const close = (id: string) => admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [id]);
      const marks = async (who: Person) => (await own.always(who)).items.map((x) => [x.title, x.state]);
      const question = (who: Person, chatId = work) =>
        admin.query(
          `INSERT INTO "chat_message" ("chatId", "seq", "role", "authorId", "status", "formatVersion", "parts")
           SELECT $1, coalesce(max("seq"), 0) + 1, 'person', $2, 'done', 1, '{"parts":[{"type":"text","text":"?"}]}'::jsonb FROM "chat_message" WHERE "chatId" = $1`,
          [chatId, who.id],
        );
      const list = async (who: Person, chatId = work) => (await own.inChat(who, chatId))?.items.map((x) => [x.title, x.source, x.state]);
      const placedIn = async (chatId = work, node: string[] = []) => {
        const put = await skills.place(by(alice, chatId, await answered(alice, chatId)), node.map((skillId) => ({ skillId, how: 'chosen' as const, task: { number: 1, item: [] } })));
        return [put.here, put.always, put.node].map((x) => x.map((k) => k.title));
      };
      const offered = async (id: string, who: Person = alice, chatId = work) => (await skills.offers(who, chatId)).some((o) => o.id === id);
      beforeAll(() => {
        own = db.openPersonSkills(journal);
      });
      beforeEach(async () => {
        await admin.query('DELETE FROM "person_skill"');
        await admin.query('DELETE FROM "chat_person_skill"');
        const c = await chats.createChat(alice, {});
        if (!c.ok) throw new Error(c.error);
        work = c.value.id;
        // Чат открыт Бобу.
        await admin.query('UPDATE "chat" SET "personal" = false WHERE "id" = $1', [work]);
        await admin.query(`UPDATE "thing" SET "visibility" = 'hidden', "personalOrigin" = false WHERE "id" = $1`, [work]);
        await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [work, bob.id]);
        journal.records.length = 0;
      });

      it('отметить, убрать, повторить: слова и знаки, журнал без чата; закрытый и чужой личный не отметить; журнал недоступен — отметки нет', async () => {
        const [id, mine] = [await given('Отчёт', 'public', { text: 'Кто-то — собери: 3 цифры!' }), await skill(alice, 'Мой', 'personal')];
        const on = await own.mark(alice, id);
        expect(on).toMatchObject({ ok: true, noRoom: false, value: { items: [{ id, title: 'Отчёт', owner: bob.email, state: 'on', chars: 25, words: 4 }], chars: 25, words: 4 } });
        await own.mark(alice, id);
        expect(await own.mark(alice, mine)).toMatchObject({ ok: true, value: { chars: 25 + TEXT.length } });
        expect([...(await own.marked(alice, [id, mine, work, 'не-uuid']))].sort()).toEqual([id, mine].sort());
        expect(await marks(bob)).toEqual([]);
        for (const x of [await skill(bob, 'Закрытый', 'hidden'), await skill(bob, 'Личный', 'personal'), work, 'не-uuid']) expect(await own.mark(alice, x)).toEqual({ ok: false, error: 'not-found' });
        const key = on.ok ? (on.value.items[0]?.key ?? '') : '';
        expect(await own.unmark(bob, key)).toEqual({ ok: false, error: 'not-found' });
        expect(await own.unmark(alice, key)).toMatchObject({ ok: true, value: { items: [{ id: mine }] } });
        expect(await own.unmark(alice, id)).toMatchObject({ ok: true });
        expect(journal.records).toEqual(
          [['skill.always-on', id], ['skill.always-on', mine], ['skill.always-off', id]].map(([action, x]) => ({ action, person: { id: alice.id, label: alice.email }, object: { type: 'thing', id: x } })),
        );
        journal.down = true;
        await expect(own.mark(alice, id)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
        journal.down = false;
        expect(await marks(alice)).toEqual([['Мой', 'on']]);
      });

      it('чужой личный скилл Мастеру не включить ни «всегда», ни «в этом агенте», пока хозяин не поделился; забрал обратно — как закрытый (Т07.57)', async () => {
        const id = await skill(bob, 'Личный Боба', 'personal');
        const chat = await newChat(master, { title: 'Чат Мастера' });
        expect(await own.mark(master, id)).toEqual({ ok: false, error: 'not-found' });
        expect(await own.turnOn(master, chat, id)).toEqual({ ok: false, error: 'not-found' });
        await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, master.id]);
        expect(await own.mark(master, id)).toMatchObject({ ok: true });
        expect(await own.turnOn(master, chat, id)).toMatchObject({ ok: true });
        expect((await own.inChat(master, chat))?.items.map((x) => x.state)).toEqual(['on']);
        await close(id);
        expect(await marks(master)).toEqual([['Личный Боба', 'closed']]);
        expect(await skills.place(by(master, chat, await answered(master, chat)), [])).toMatchObject({ here: [], always: [], stops: [{ skillId: id, state: 'closed' }] });
      });

      it('предел отметок держится и у двух запросов сразу', async () => {
        for (let i = 0; i < 9; i += 1) expect(await own.mark(alice, await skill(alice, `С${i}`, 'hidden'))).toMatchObject({ ok: true });
        const two = await Promise.all([await given('Десятый'), await given('Одиннадцатый')].map((id) => own.mark(alice, id)));
        expect(two.map((r) => r.ok || r.error).sort()).toEqual(['too-many', true]);
        expect(await marks(alice)).toHaveLength(10);
      });

      it('двое в одном чате: ставится только своё, в любом чате и в созданном после отметки; под ответом видит только спросивший', async () => {
        const [a, b] = [await given('Алисин'), await skill(bob, 'Бобов', 'public')];
        await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2) ON CONFLICT DO NOTHING', [b, alice.id]);
        await own.mark(alice, a);
        await own.mark(bob, b);
        const later = await chats.createChat(alice, {});
        if (!later.ok) throw new Error(later.error);
        for (const chatId of [work, personal, later.value.id]) {
          await question(alice, chatId);
          const at = await answered(alice, chatId);
          const put = await skills.place(by(alice, chatId, at), [{ skillId: a, how: 'chosen', task: { number: 1, item: [] } }]);
          expect(put).toMatchObject({ always: [{ id: a, version: 1, text: TEXT }], node: [], stops: [], chars: TEXT.length });
          expect(await rows(at)).toEqual([{ skillId: a, version: 1, how: 'always', task: null, item: null }]);
          expect((await skills.shown(alice, [at])).get(at)).toEqual([{ id: a, title: 'Алисин', version: 1, how: 'always' }]);
          // Скилл Бобу открыт — он его автор, — но чужая отметка не видна; Мастеру тоже.
          for (const who of [bob, master]) expect((await skills.shown(who, [at])).size).toBe(0);
          if (chatId !== work) continue;
          expect((await own.lens(alice, work, [at])).mark(at, { id: a, how: 'always' })).toEqual({ remove: 'chat', removed: false });
          expect((await own.lens(bob, work, [at])).mark(at, { id: a, how: 'always' })).toEqual({ remove: null, removed: false });
        }
        await own.unmark(alice, a);
        expect(await skills.place(by(alice, work, await answered(alice, work)), [])).toEqual(none);
      });

      it('закрыли, удалили, не поместился — работа стоит, причина с прежним именем у отметившего; чужому — только что она стоит; сняли — идёт', async () => {
        const [closed, gone, big, huge] = [await given('Закроют'), await given('Удалят'), await given('Большой', 'public', { text: 'б'.repeat(60_000) }), await given('Ещё больше', 'public', { text: 'е'.repeat(50_000) })];
        for (const id of [closed, gone, big]) await own.mark(alice, id);
        expect(await own.willFit(alice, huge, 'е'.repeat(50_000))).toBe(false);
        expect(await own.willFit(alice, big, 'б')).toBe(true);
        expect(await own.mark(alice, huge)).toMatchObject({ ok: true, noRoom: true });
        await admin.query('UPDATE "thing" SET "authorId" = $2, "title" = $3 WHERE "id" = $1', [closed, master.id, 'Новое имя']);
        await close(closed);
        await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [gone]);
        const all = await own.always(alice);
        expect(all).toMatchObject({ chars: 60_000, words: 1 });
        expect(await marks(alice)).toEqual([['Закроют', 'closed'], ['Удалят', 'deleted'], ['Большой', 'on'], ['Ещё больше', 'no-room']]);
        expect(JSON.stringify(all)).not.toContain(closed);
        await question(alice);
        const at = await answered(alice, work);
        const put = await skills.place(by(alice, work, at), []);
        expect(put.always.map((x) => x.id)).toEqual([big]);
        expect(put.stops).toEqual([{ skillId: closed, state: 'closed' }, { skillId: gone, state: 'deleted' }, { skillId: huge, state: 'no-room' }].map((x) => ({ ...x, source: 'always' })));
        const stop = { key: expect.any(String), source: 'always' };
        const shown = [{ ...stop, title: 'Закроют', state: 'closed' }, { ...stop, title: 'Удалят', state: 'deleted' }, { ...stop, title: 'Ещё больше', state: 'no-room' }];
        expect(await own.stops(alice, work)).toEqual(shown);
        expect((await own.lens(alice, work, [at])).stops(at, put.stops)).toEqual(shown);
        for (const who of [bob, master]) expect((await own.lens(who, work, [at])).stops(at, put.stops)).toEqual([{ state: 'unavailable' }]);
        for (const x of all.items) if (x.state !== 'on') await own.unmark(alice, x.key);
        expect(await own.stops(alice, work)).toEqual([]);
        // У прежнего ответа причина остаётся с именем, снимать уже нечего.
        expect((await own.lens(alice, work, [at])).stops(at, put.stops)[0]).toEqual({ title: 'Закроют', state: 'closed', source: 'always' });
        journal.down = true;
        const last = await answered(alice, work);
        await expect(skills.place(by(alice, work, last), [])).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
        journal.down = false;
        expect(await rows(last)).toEqual([]);
      });

      it('«в этом агенте»: только у включившего и только в этом чате; сильнее «всегда» и ставится один раз; список чужого не виден, закрытый не включить', async () => {
        const [a, both, mine] = [await given('Здесь'), await given('И там, и тут'), await skill(alice, 'Мой', 'personal')];
        await own.mark(alice, both);
        await own.mark(alice, mine);
        journal.records.length = 0;
        const on = await own.turnOn(alice, work, a);
        expect(on).toMatchObject({ ok: true, noRoom: false, value: { items: [{ id: a, title: 'Здесь', owner: bob.email, source: 'here', state: 'on', chars: TEXT.length, words: 8 }, { source: 'always' }, { source: 'always' }] } });
        await own.turnOn(alice, work, a);
        await own.turnOn(alice, work, both);
        expect(await list(alice)).toEqual([['Здесь', 'here', 'on'], ['И там, и тут', 'here', 'on'], ['Мой', 'always', 'on']]);
        expect(await placedIn(work, [a])).toEqual([['Здесь', 'И там, и тут'], ['Мой'], []]);
        expect(await placedIn(personal)).toEqual([[], ['И там, и тут', 'Мой'], []]);
        // Участник чата прав на настройки не имеет, а свой список ведёт; чужого не видит, личного скилла Алисы ему не включить.
        expect(await list(bob)).toEqual([]);
        expect(await own.turnOn(bob, work, mine)).toEqual({ ok: false, error: 'not-found' });
        const bobs = await skill(bob, 'Бобов', 'personal');
        await own.turnOn(bob, work, bobs);
        expect([await list(bob), (await list(alice))?.length]).toEqual([[['Бобов', 'here', 'on']], 3]);
        expect(await own.inChat(bob, personal)).toBeNull();
        for (const f of [own.turnOn, own.turnOff, own.skip, own.restore]) for (const [chatId, ref] of [[personal, bobs], [work, 'не-uuid'], [work, work]] as const) expect(await f(bob, chatId, ref)).toEqual({ ok: false, error: 'not-found' });
        // Убрать: по key; «всегда» остаётся.
        const key = on.ok ? (on.value.items[0]?.key ?? '') : '';
        expect(await own.turnOff(bob, work, key)).toEqual({ ok: false, error: 'not-found' });
        await own.turnOff(alice, work, key);
        await own.turnOff(alice, work, key);
        await own.turnOff(alice, work, both);
        expect(await list(alice)).toEqual([['И там, и тут', 'always', 'on'], ['Мой', 'always', 'on']]);
        expect(await offered(a)).toBe(true);
        expect(journal.records.filter((r) => r.action !== 'skill.taken').map((r) => [r.action, r.person?.id, r.object?.id, r.place])).toEqual(
          [['skill.here-on', alice, a], ['skill.here-on', alice, both], ['skill.here-on', bob, bobs], ['skill.here-off', alice, a], ['skill.here-off', alice, both]].map(([action, who, id]) => [action, (who as Person).id, id, { chatId: work }]),
        );
      });

      it('в чате не больше 10 включённых, и у двух запросов сразу; журнал недоступен — записи нет', async () => {
        for (let i = 0; i < 9; i += 1) expect(await own.turnOn(alice, work, await skill(alice, `Ч${i}`, 'hidden'))).toMatchObject({ ok: true });
        journal.down = true;
        await expect(own.turnOn(alice, work, await given('Не записан'))).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
        journal.down = false;
        const two = await Promise.all([await given('Десятый'), await given('Одиннадцатый')].map((id) => own.turnOn(alice, work, id)));
        expect(two.map((r) => r.ok || r.error).sort()).toEqual(['too-many', true]);
        expect(await list(alice)).toHaveLength(10);
        expect(await own.turnOn(alice, personal, await given('Другой чат'))).toMatchObject({ ok: true });
      });

      it('взятый агентом отключает спросивший, для себя и в этом чате; не предлагается, не берётся, из задачи не ставится; включается обратно', async () => {
        const id = await given('Взятый');
        await question(alice);
        const at = await answered(alice, work);
        await skills.take(by(alice, work, at), { id, ...take });
        const mark = async (who: Person, how = 'chosen') => (await own.lens(who, work, [at])).mark(at, { id, how });
        expect([await mark(alice), await mark(bob), await mark(alice, 'prescribed'), await mark(alice, 'mode')]).toEqual([{ remove: 'chat', removed: false }, ...[1, 2, 3].map(() => ({ remove: null, removed: false }))]);
        // Боб не спрашивал, в личном чате скилла в ответе не было.
        expect(await own.skip(bob, work, id)).toEqual({ ok: false, error: 'not-found' });
        const other = await chats.createChat(alice, {});
        expect(other.ok && (await own.skip(alice, other.value.id, id))).toEqual({ ok: false, error: 'not-found' });
        journal.records.length = 0;
        const off = await own.skip(alice, work, id);
        await own.skip(alice, work, id);
        expect(off).toMatchObject({ ok: true, value: { items: [{ id, title: 'Взятый', source: 'agent', state: 'off' }], chars: 0, words: 0 } });
        expect([await mark(alice), await list(bob), await placedIn(work, [id])]).toEqual([{ remove: null, removed: true }, [], [[], [], []]]);
        expect([await offered(id), await offered(id, alice, personal), await offered(id, bob)]).toEqual([false, true, true]);
        expect(await skills.take(by(alice, work, await answered(alice, work)), { id, ...take })).toEqual({ ok: false, error: 'not-found' });
        const key = off.ok ? (off.value.items[0]?.key ?? '') : '';
        for (let i = 0; i < 2; i += 1) expect(await own.restore(alice, work, key)).toMatchObject({ ok: true, value: { items: [] } });
        expect([await offered(id), await placedIn(work, [id])]).toEqual([true, [[], [], ['Взятый']]]);
        expect(journal.records.filter((r) => r.action !== 'skill.taken').map((r) => [r.action, r.place])).toEqual([['skill.skipped', { chatId: work }], ['skill.returned', { chatId: work }]]);
        // Отключил и потом потерял доступ — показывать нечего; отключить закрытый ему скилл агента нельзя.
        await own.skip(alice, work, id);
        await close(id);
        expect(await list(alice)).toEqual([]);
      });

      it('«всегда» и «в этом агенте» отключаются в одном чате: отметка и включение помнятся, работа без закрытого идёт', async () => {
        const [a, h] = [await given('Всегда'), await given('Здесь')];
        await own.mark(alice, a);
        await own.turnOn(alice, work, h);
        for (const id of [a, h]) await own.skip(alice, work, id);
        expect(await list(alice)).toEqual([['Здесь', 'here', 'off'], ['Всегда', 'always', 'off']]);
        expect([await placedIn(), await placedIn(personal), await marks(alice)]).toEqual([[[], [], []], [[], ['Всегда'], []], [['Всегда', 'on']]]);
        expect([await offered(a), await offered(h)]).toEqual([false, false]);
        for (const id of [a, h]) await own.restore(alice, work, id);
        expect(await placedIn()).toEqual([['Здесь'], ['Всегда'], []]);
        // Закрыли оба: работа стоит, причины названы; отключил по key — идёт дальше.
        await question(alice);
        const at = await answered(alice, work);
        for (const id of [a, h]) await close(id);
        const put = await skills.place(by(alice, work, at), []);
        expect(put.stops).toEqual([{ skillId: h, state: 'closed', source: 'here' }, { skillId: a, state: 'closed', source: 'always' }]);
        const stops = await own.stops(alice, work);
        expect(stops).toEqual([{ key: expect.any(String), title: 'Здесь', state: 'closed', source: 'here' }, { key: expect.any(String), title: 'Всегда', state: 'closed', source: 'always' }]);
        expect((await own.lens(alice, work, [at])).stops(at, put.stops)).toEqual(stops);
        for (const x of stops) expect(await own.skip(alice, work, 'key' in x ? (x.key ?? '') : '')).toMatchObject({ ok: true });
        expect([await own.stops(alice, work), (await own.stops(alice, personal)).length]).toEqual([[], 1]);
        expect((await own.lens(alice, work, [at])).stops(at, put.stops)).toEqual([{ title: 'Здесь', state: 'closed', source: 'here' }, { title: 'Всегда', state: 'closed', source: 'always' }]);
        // Включить обратно закрытый в этом чате — работа снова стоит: включил он его сам.
        await own.restore(alice, work, h);
        expect(await own.stops(alice, work)).toMatchObject([{ title: 'Здесь' }]);
        // Повторное включение отключённого — снова действует.
        const again = await given('Снова');
        await own.turnOn(alice, work, again);
        await own.skip(alice, work, again);
        expect(await own.turnOn(alice, work, again)).toMatchObject({ ok: true, value: { chars: TEXT.length } });
      });

      it('предел знаков общий: сначала «в этом агенте», «всегда» не поместился только в этом чате', async () => {
        const [a, h] = [await given('Всегда', 'public', { text: 'а'.repeat(60_000) }), await given('Здесь', 'public', { text: 'б'.repeat(50_000) })];
        await own.mark(alice, a);
        expect(await own.turnOn(alice, work, h)).toMatchObject({ ok: true, noRoom: false, value: { chars: 50_000 } });
        expect(await list(alice)).toEqual([['Здесь', 'here', 'on'], ['Всегда', 'always', 'no-room']]);
        expect([(await own.stops(alice, work)).length, await own.stops(alice, personal)]).toEqual([1, []]);
      });

      it('названный у сообщения (6.78): только в этом ответе, сильнее включённых и один раз; снятый в чате — тоже; снять под ответом нельзя', async () => {
        const [a, off, h, b] = [await given('Назван и всегда'), await given('Снят здесь'), await given('Здесь'), await given('Назван')];
        await own.mark(alice, a);
        await own.mark(alice, off);
        await own.skip(alice, work, off);
        await own.turnOn(alice, work, h);
        journal.records.length = 0;
        await question(alice);
        const at = await answered(alice, work);
        const node = [b, a].map((skillId) => ({ skillId, how: 'chosen' as const, task: { number: 1, item: [] } }));
        const put = await skills.place(by(alice, work, at), node, [b, off, a, b]);
        expect([put.named, put.here, put.always, put.node, put.stops].map((x) => x.map((k) => ('title' in k ? k.title : k)))).toEqual([['Назван', 'Снят здесь', 'Назван и всегда'], ['Здесь'], [], [], []]);
        expect(put.chars).toBe(4 * TEXT.length);
        const shown = (await skills.shown(alice, [at])).get(at) ?? [];
        expect(shown.map((x) => ('how' in x ? x.how : x)).sort()).toEqual(['here', 'named', 'named', 'named']);
        expect((await skills.shown(bob, [at])).size).toBe(0);
        const lens = await own.lens(alice, work, [at]);
        for (const id of [a, b, off]) expect(lens.mark(at, { id, how: 'named' })).toEqual({ remove: null, removed: false });
        expect(journal.records.map((r) => [r.action, r.object?.id, r.change?.['how']])).toEqual([[b, 'named'], [off, 'named'], [a, 'named'], [h, 'here']].map(([id, how]) => ['skill.taken', id, { after: how }]));
        // Отключение осталось; следующий ответ — без названных.
        expect(await list(alice)).toEqual([['Здесь', 'here', 'on'], ['Назван и всегда', 'always', 'on'], ['Снят здесь', 'always', 'off']]);
        expect(await placedIn()).toEqual([['Здесь'], ['Назван и всегда'], []]);
        // Названного одним сообщением под ответом не снять: он был только в том запросе.
        expect(await own.skip(alice, work, b)).toEqual({ ok: false, error: 'not-found' });
      });

      it('названный не поставить (6.78): закрыт, удалён, не поместился — причина с именем из сообщения и без key; занял место включённого — стоит включённый', async () => {
        const [closed, gone, big, always] = [await given('Закроют'), await given('Удалят'), await given('Большой', 'public', { text: 'б'.repeat(60_000) }), await given('Всегда', 'public', { text: 'а'.repeat(50_000) })];
        const empty = await given('Пустой', 'public', { text: '' });
        const [hidden, foreign] = [await skill(bob, 'Скрытый', 'hidden'), await skill(bob, 'Личный', 'personal')];
        const states = async (who: Person) => [...(await skills.named(who, [big, empty, hidden, foreign, work, 'не-uuid'])).values()].map((x) => [x.title, x.state, x.usable]);
        const NO = [null, 'closed', false];
        expect(await states(alice)).toEqual([['Большой', 'on', true], ['Пустой', 'on', false], NO, NO, [null, 'deleted', false], [null, 'deleted', false]]);
        await own.mark(alice, always);
        await own.mark(alice, closed);
        await close(closed);
        await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [gone]);
        await question(alice);
        const at = await answered(alice, work);
        const other = await given('Другой', 'public', { text: 'в'.repeat(45_000) });
        const put = await skills.place(by(alice, work, at), [], [big, other, gone, hidden, closed]);
        expect([put.named.map((x) => x.id), put.always]).toEqual([[big], []]);
        // Закрытый включён и сам по себе: назван один раз, причиной «всегда», её можно снять.
        expect(put.stops).toEqual([
          { skillId: other, state: 'no-room', source: 'named' },
          { skillId: gone, state: 'deleted', source: 'named' },
          { skillId: hidden, state: 'closed', source: 'named' },
          { skillId: always, state: 'no-room', source: 'always' },
          { skillId: closed, state: 'closed', source: 'always' },
        ]);
        const names = new Map([[other, 'Другой'], [gone, 'Удалят'], [hidden, 'Скрытый']]);
        expect((await own.lens(alice, work, [at])).stops(at, put.stops, names)).toMatchObject([{ title: 'Другой', state: 'no-room', source: 'named' }, { title: 'Удалят' }, { title: 'Скрытый' }, { key: expect.any(String) }, { key: expect.any(String) }]);
        expect((await own.lens(bob, work, [at])).stops(at, put.stops, names)).toEqual([{ state: 'unavailable' }]);
      });
    });

    describe('дословный кусок скилла закрывает ответ (карточка 6.54; Т05.41)', () => {
      const SAID = 'Шаг 1. Собери цифры.';
      let work: string;
      beforeAll(async () => {
        work = await newChat(alice, { title: 'Рабочий', personal: false });
        await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [work, bob.id]);
      });
      /** Ответ, для которого взят скилл; quoted — сверка нашла в нём кусок; undefined — сверки ещё не было. */
      async function by12(id: string, quoted?: boolean, chatId = work): Promise<string> {
        const at = await answered(alice, chatId);
        expect(await memory.noteSources(alice, chatId, at, 'line', [])).toBe(true);
        expect(await memory.noteRequest(alice, at, { held: [] })).toBe(true);
        expect(await skills.take(by(alice, chatId, at), { id, ...take })).toMatchObject({ ok: true });
        expect((await chats.updateMessage(alice, at, { parts: [{ type: 'text', text: SAID }], status: 'done' })).ok).toBe(true);
        if (quoted === true) expect(await memory.noteSources(alice, chatId, at, 'read', [`thing:${id}`])).toBe(true);
        if (quoted !== undefined) expect(await memory.endCheck(alice, at, [])).toBe(true);
        return at;
      }
      /** open — виден целиком, closed — заглушка, none — ответа нет вовсе. */
      async function sees(who: Person, at: string, chatId = work): Promise<'open' | 'closed' | 'none'> {
        const r = await chats.readMessages(who, chatId, { limit: 100 });
        const m = r.ok ? r.value.messages.find((x) => x.id === at) : undefined;
        if (m === undefined) return 'none';
        expect(JSON.stringify(m.parts).includes(SAID)).toBe(m.closed !== true);
        return m.closed === true ? 'closed' : 'open';
      }
      const checking = async (at: string) => (await admin.query<{ checking: boolean }>('SELECT "checking" FROM "chat_answer" WHERE "messageId" = $1', [at])).rows[0]?.checking;

      it('кому скилл закрыт — заглушка, кому открыт и спросившему — ответ; без куска виден всем', async () => {
        const id = await skill(alice, 'Свой открытый', 'public');
        const [quoted, clean] = [await by12(id, true), await by12(id, false)];
        expect(await Promise.all([alice, master, bob].map((w) => sees(w, quoted)))).toEqual(['open', 'open', 'closed']);
        expect(await Promise.all([alice, master, bob].map((w) => sees(w, clean)))).toEqual(['open', 'open', 'open']);
        // Права — на момент показа.
        await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, bob.id]);
        expect(await sees(bob, quoted)).toBe('open');
      });

      it('личный скилл закрыт коллеге и Мастеру (6.70); по скрытому ответа нет вовсе (Т05.28)', async () => {
        const [own, hidden] = [await by12(await skill(alice, 'Личный', 'personal'), true), await by12(await skill(alice, 'Скрытый', 'hidden'), true)];
        expect(await Promise.all([alice, master, bob].map((w) => sees(w, own)))).toEqual(['open', 'closed', 'closed']);
        expect(await Promise.all([alice, bob].map((w) => sees(w, hidden)))).toEqual(['open', 'none']);
      });

      describe('у спросившего забрали доступ: прежние ответы открыты, закрыты новые с куском (слова владельца, #340)', () => {
        /** Ответ без взятого скилла: в запросе была вся переписка, quoted — в нём нашли кусок; доступ — как на этот миг, так делает сервер. */
        async function again(id: string, quoted = true, chatId = work): Promise<string> {
          const at = await answered(alice, chatId);
          const upto = (await admin.query<{ n: number }>('SELECT max("seq")::int AS "n" FROM "chat_message" WHERE "chatId" = $1 AND "id" <> $2', [chatId, at])).rows[0]?.n ?? 1;
          expect(await memory.noteSources(alice, chatId, at, 'line', [])).toBe(true);
          expect(await memory.noteRequest(alice, at, { held: [[1, upto]] })).toBe(true);
          expect((await chats.updateMessage(alice, at, { parts: [{ type: 'text', text: SAID }], status: 'done' })).ok).toBe(true);
          const before = (await skills.quotedBefore(alice, chatId)).filter((s) => s.id === id);
          expect(before.length).toBeGreaterThan(0);
          if (quoted) {
            expect(await memory.noteSources(alice, chatId, at, 'read', [`thing:${id}`])).toBe(true);
            expect(await memory.endCheck(alice, at, [], before.some((s) => !s.open) ? [id] : [])).toBe(true);
          }
          return at;
        }
        const grant = (id: string, who: Person) => admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, who.id]);
        /** Свой чат на случай: ответы соседних случаев не мешают. */
        async function room(): Promise<string> {
          const chatId = await newChat(alice, { title: 'Рабочий', personal: false });
          await grant(chatId, carol);
          return chatId;
        }

        /** Другой читатель чата: скилл ему не открыт. Боб скилл написал и видит всё. */
        let carol: Person;
        beforeAll(async () => {
          carol = await person('carol-654@example.invalid');
        });
        /** Скилл Боба, открытый Алисе не поимённо, а ролью с его категорией. */
        async function byRole(): Promise<{ id: string; role: string; category: string }> {
          const id = await skill(bob, 'По роли', 'public');
          const one = async (sql: string, values: string[]) => (await admin.query<{ id: string }>(sql, values)).rows[0]?.id ?? '';
          const category = await one('INSERT INTO "category" ("name") VALUES ($1) RETURNING "id"', [`Отчёты ${id}`]);
          const role = await one('INSERT INTO "role" ("name") VALUES ($1) RETURNING "id"', [`Роль ${id}`]);
          await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [id, category]);
          await admin.query('INSERT INTO "role_category" ("roleId", "categoryId") VALUES ($1, $2)', [role, category]);
          await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2) ON CONFLICT ("userId") DO UPDATE SET "roleId" = excluded."roleId"', [alice.id, role]);
          return { id, role, category };
        }
        /** Скилл и как у Алисы пропадает и возвращается доступ к нему. */
        type Way = () => Promise<{ id: string; lose: () => Promise<unknown>; giveBack: () => Promise<unknown> }>;
        const ways: [string, Way][] = [
          ['«забрать»', async () => {
            const id = await given('Чужой');
            return { id, lose: () => admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [id]), giveBack: () => grant(id, alice) };
          }],
          ['видимость', async () => {
            const { id } = await byRole();
            const turn = (to: string) => () => admin.query('UPDATE "thing" SET "visibility" = $2 WHERE "id" = $1', [id, to]);
            return { id, lose: turn('personal'), giveBack: turn('public') };
          }],
          ['категорию роли', async () => {
            const { id, role, category } = await byRole();
            return {
              id,
              lose: () => admin.query('DELETE FROM "role_category" WHERE "roleId" = $1', [role]),
              giveBack: () => admin.query('INSERT INTO "role_category" ("roleId", "categoryId") VALUES ($1, $2)', [role, category]),
            };
          }],
        ];
        it.each(ways)('доступ пропал через %s: взятый и «повтори» при доступе открыты навсегда; «повтори» после — закрыт, без куска — открыт; вернули — открыт', async (_, way) => {
          const [{ id, lose, giveBack }, chatId] = [await way(), await room()];
          const taken = await by12(id, true, chatId);
          const clean = await by12(id, false, chatId);
          const repeated = await again(id, true, chatId);
          await lose();
          expect(await Promise.all([taken, clean, repeated].map((at) => sees(alice, at, chatId)))).toEqual(['open', 'open', 'open']);
          expect(await Promise.all([taken, clean, repeated].map((at) => sees(carol, at, chatId)))).toEqual(['closed', 'open', 'closed']);
          const after = await again(id, true, chatId);
          // В запросе лежал и закрытый ответ: сам по себе он спросившему следующего не закрывает.
          const retold = await again(id, false, chatId);
          expect(await Promise.all([taken, repeated, after, retold].map((at) => sees(alice, at, chatId)))).toEqual(['open', 'open', 'closed', 'open']);
          expect(await chats.openAnswer(alice, chatId, after, 'one')).toEqual({ ok: false, error: 'closed-to-you' });
          const found = await db.openBase(keys).search(alice.id, { q: 'Собери цифры', types: ['message'] });
          const ids = found.ok ? found.value.items.flatMap((i) => (i.kind === 'message' ? [i.messageId] : [])) : [];
          expect([taken, repeated, after, retold].map((at) => ids.includes(at))).toEqual([true, true, false, true]);
          expect(await chats.readMessages(alice, chatId, { around: after, limit: 1 })).toMatchObject({ ok: true, value: { messages: [{ id: after, closed: true }] } });
          await giveBack();
          expect(await sees(alice, after, chatId)).toBe('open');
          // И снова забрали: решение записано, прежние по-прежнему открыты.
          await lose();
          expect(await Promise.all([taken, repeated, after].map((at) => sees(alice, at, chatId)))).toEqual(['open', 'open', 'closed']);
        });

        it('скилл стал скрытым: прежний ответ на месте, нового с куском нет вовсе, как и у других (Т05.28)', async () => {
          const [id, chatId] = [await given('Был виден'), await room()];
          const taken = await by12(id, true, chatId);
          await admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [id]);
          await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [id]);
          const after = await again(id, true, chatId);
          expect(await Promise.all([taken, after].map((at) => sees(alice, at, chatId)))).toEqual(['open', 'none']);
          expect(await sees(carol, taken, chatId)).toBe('none');
        });

        it('в своём личном чате, который никому не открыт, — то же (Т05.51, 5.31); скрытый скилл там тоже оставляет заглушку', async () => {
          const alone = await newChat(alice, { title: 'Только мой', personal: true });
          const [id, hidden] = [await given('Чужой для личного'), await given('Станет скрытым')];
          const taken = [await by12(id, true, alone), await by12(hidden, true, alone)];
          const repeated = await again(id, true, alone);
          await admin.query('DELETE FROM "thing_access" WHERE "thingId" = ANY($1::uuid[])', [[id, hidden]]);
          await admin.query(`UPDATE "thing" SET "visibility" = 'hidden' WHERE "id" = $1`, [hidden]);
          const after = [await again(id, true, alone), await again(hidden, true, alone)];
          const clean = await again(id, false, alone);
          expect(await Promise.all([...taken, repeated, ...after, clean].map((at) => sees(alice, at, alone)))).toEqual(['open', 'open', 'open', 'closed', 'closed', 'open']);
          await grant(id, alice);
          expect(await Promise.all(after.map((at) => sees(alice, at, alone)))).toEqual(['open', 'closed']);
        });

        it('кусок из другого чата, который агент прочитал: сверяется и он; строка памяти о чате не считается', async () => {
          const [id, src, here, line] = [await given('Из другого чата'), await room(), await room(), await room()];
          const taken = await by12(id, true, src);
          const read = async (chatId: string, via: 'read' | 'line') => expect(await memory.noteSources(alice, chatId, await answered(alice, chatId), via, [`chat:${src}`])).toBe(true);
          await read(here, 'read');
          await read(line, 'line');
          await admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [id]);
          expect((await skills.quotedBefore(alice, here)).map((s) => [s.id, s.open])).toEqual([[id, false]]);
          expect(await skills.quotedBefore(alice, line)).toEqual([]);
          const after = await again(id, true, here);
          const retold = await again(id, false, here);
          expect([await sees(alice, taken, src), await sees(alice, after, here), await sees(alice, retold, here)]).toEqual(['open', 'closed', 'open']);
        });

        it('прежние скиллы чата: те, чей кусок был в ответе, в выданных версиях; закрытые первыми; чужому и в чужой чат — пусто', async () => {
          const chatId = await room();
          const [lost, open, unquoted] = [await given('Заберут'), await given('Останется'), await given('Без куска')];
          for (const id of [lost, open]) await by12(id, true, chatId);
          await by12(unquoted, false, chatId);
          await admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [lost]);
          const before = await skills.quotedBefore(alice, chatId);
          expect(before.map((s) => [s.id, s.open])).toEqual([[lost, false], [open, true]]);
          expect(before.every((s) => s.text.length > 0)).toBe(true);
          expect(await skills.quotedBefore(bob, chatId)).toEqual([]);
          expect(await skills.quotedBefore(alice, await room())).toEqual([]);
          expect(await skills.quotedBefore(alice, 'не-uuid')).toEqual([]);
        });
      });

      it('спросивший раскрывает и закрывает обратно той же кнопкой; со скрытым скиллом — нельзя', async () => {
        const quoted = await by12(await skill(alice, 'Раскрыть', 'public'), true);
        expect(await chats.openAnswer(alice, work, quoted, 'one')).toMatchObject({ ok: true });
        expect(await sees(bob, quoted)).toBe('open');
        expect(await chats.closeAnswer(alice, work, quoted, 'one')).toMatchObject({ ok: true });
        expect(await sees(bob, quoted)).toBe('closed');
        const hidden = await by12(await skill(alice, 'Не раскрыть', 'hidden'), true);
        expect(await chats.openAnswer(alice, work, hidden, 'one')).toEqual({ ok: false, error: 'hidden-source' });
      });

      it('до сверки ответ закрыт всем читателям, если скилл закрыт хоть одному; открыт каждому — виден сразу; читателей нет — отметка стоит', async () => {
        const closed = await by12(await skill(alice, 'Закрыт Бобу', 'public'));
        expect(await checking(closed)).toBe(true);
        expect(await Promise.all([alice, master, bob].map((w) => sees(w, closed)))).toEqual(['open', 'closed', 'closed']);
        const open = await by12(await given('Открыт всем'));
        expect(await checking(open)).toBe(false);
        expect(await Promise.all([alice, master, bob].map((w) => sees(w, open)))).toEqual(['open', 'open', 'open']);
        const alone = await newChat(alice, { title: 'Только мой', personal: true });
        const mine = await by12(await skill(alice, 'Для себя', 'personal'), undefined, alone);
        expect(await checking(mine)).toBe(true);
        expect(await sees(alice, mine, alone)).toBe('open');
      });

      it('скилл поставила Система: отметка «сверяется» стоит, хотя записи об ответе ещё не было, и запись о запросе её не снимает', async () => {
        const place = async (id: string) => {
          const at = await answered(alice, work);
          expect((await skills.place(by(alice, work, at), [{ skillId: id, how: 'chosen', task: { number: 1, item: [] } }])).node.map((s) => s.id)).toEqual([id]);
          const placed = await checking(at);
          expect(await memory.noteSources(alice, work, at, 'line', [])).toBe(true);
          expect(await memory.noteRequest(alice, at, { held: [] })).toBe(true);
          return [placed, await checking(at)];
        };
        expect(await place(await skill(alice, 'Поставлен, закрыт Бобу', 'public'))).toEqual([true, true]);
        expect(await place(await given('Поставлен, открыт всем'))).toEqual([undefined, false]);
      });

      it('журнал недоступен — ни текста скилла, ни отметки', async () => {
        const id = await skill(alice, 'Без журнала', 'public');
        const at = await answered(alice, work);
        await memory.noteSources(alice, work, at, 'line', []);
        journal.down = true;
        await expect(skills.take(by(alice, work, at), { id, ...take })).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
        journal.down = false;
        expect([await checking(at), await rows(at)]).toEqual([false, []]);
      });
    });
  });

  it('пересказ удаляется вместе с чатом', async () => {
    const gone = await newChat(alice, { title: 'Временный' });
    await memory.putSummary(alice, gone, { uptoSeq: 1, text: 'будет удалён', responder: RESPONDER });
    await admin.query('DELETE FROM "chat" WHERE "id" = $1', [gone]);
    expect((await admin.query('SELECT 1 FROM "chat_summary" WHERE "chatId" = $1', [gone])).rowCount).toBe(0);
  });
});
