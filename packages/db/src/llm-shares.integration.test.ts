// Выдача своего подключения другому (карточка 3.10; Т02.04, Т02.05, Т02.15, Т02.16, часть Т02.35; договор #220
// 7926529460, принят 7926540690) на настоящем PostgreSQL: выдача по почте, видимость у получателя без кусков ключа,
// запрет менять чужое, роль у получателя, отзыв и удаление (чаты получателя — без подключения), расход по каждому,
// общий лимит с расходом получателей, лимит человеку и правило «без цены». Ключ поставщика здесь не нужен:
// подключения вставляются прямо в таблицу; расшифровку ключом владельца проверяет llm-connections.integration.test.ts.
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Chats, type Database, type LlmConnections } from './index.js';
import type { JournalRecord } from './journal.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const OWN_DB = 'system_llm_shares_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

type Person = { id: string; email: string };

describe.skipIf(url === '')('выдача своего подключения другому на настоящем PostgreSQL (3.10)', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let llm: LlmConnections;
  let chats: Chats;
  let MASTER: Person = { id: '', email: 'master@example.invalid' };
  let seq = 0;
  /** Модель с ценой из таблицы коробки (openai). */
  let PRICED = '';

  async function user(prefix: string): Promise<Person> {
    seq += 1;
    const email = `${prefix}${seq}@example.invalid`;
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id as string, email };
  }
  async function connection(owner: Person, opts: { role?: 'main' | 'secondary' | null; defaultModel?: string | null; provider?: string } = {}): Promise<string> {
    const provider = opts.provider ?? 'openai';
    const r = await admin.query<{ id: string }>(
      `INSERT INTO "llm_connection" ("ownerId", "provider", "name", "baseUrl", "keySealed", "keyLast4", "defaultModel", "role")
       VALUES ($1, $2, $2, $3, '\\x00', 'Zq9W', $4, $5) RETURNING "id"`,
      [owner.id, provider, provider === 'openai-compatible' ? 'http://10.0.0.5/v1' : null, opts.defaultModel ?? null, opts.role === undefined ? 'main' : opts.role],
    );
    return r.rows[0]?.id as string;
  }
  async function granted(owner: Person, id: string, to: Person): Promise<void> {
    const r = await llm.grant(owner, id, to.email);
    if (!r.ok) throw new Error(r.error);
  }
  /** Записи журнала без создания агента уведомлений получателя (4.1: via system) — оно проверяется в своём тесте. */
  const recorded = (): JournalRecord[] => journal.records.filter((r) => r.via?.kind !== 'system');
  const roles = async (who: Person): Promise<Record<string, string | null>> => Object.fromEntries((await llm.list(who)).map((c) => [c.id, c.role]));
  const spend = (who: Person, id: string, over: Partial<Parameters<LlmConnections['recordSpend']>[1]> = {}) =>
    llm.recordSpend(who, {
      connectionId: id,
      messageId: null,
      provider: 'openai',
      model: PRICED,
      usage: { input: 1_000_000, output: 0, extra: null },
      inputChars: 0,
      outputChars: 0,
      at: new Date(),
      ...over,
    });

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    await db.migrate();
    journal = memoryJournal();
    llm = db.openLlmConnections(journal, undefined);
    chats = db.openChats(journal);
    MASTER = await user('master');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [MASTER.id]);
    const p = await admin.query<{ model: string }>(`SELECT "model" FROM "llm_price" WHERE "provider" = 'openai' AND "input" > 0 ORDER BY "model" LIMIT 1`);
    PRICED = p.rows[0]?.model as string;
  }, 120_000);

  beforeEach(() => {
    journal.records.length = 0;
  });

  afterAll(async () => {
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  it('таблица выдач и «кто потратил»: внешние ключи — выдача уходит с подключением и человеком, человек с расходом не удаляется', async () => {
    const r = await admin.query<{ t: string; fk: string }>(
      `SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS fk FROM pg_constraint
       WHERE contype = 'f' AND conrelid IN ('"llm_share"'::regclass, '"llm_spend"'::regclass) ORDER BY 1, 2`,
    );
    expect(r.rows).toEqual([
      { t: 'llm_share', fk: 'FOREIGN KEY ("connectionId") REFERENCES llm_connection(id) ON DELETE CASCADE' },
      { t: 'llm_share', fk: 'FOREIGN KEY ("granteeId") REFERENCES "user"(id) ON DELETE CASCADE' },
      { t: 'llm_spend', fk: 'FOREIGN KEY ("connectionId") REFERENCES llm_connection(id) ON DELETE CASCADE' },
      { t: 'llm_spend', fk: 'FOREIGN KEY ("messageId") REFERENCES chat_message(id) ON DELETE SET NULL' },
      { t: 'llm_spend', fk: 'FOREIGN KEY ("ownerId") REFERENCES "user"(id) ON DELETE CASCADE' },
      { t: 'llm_spend', fk: 'FOREIGN KEY ("spenderId") REFERENCES "user"(id) ON DELETE RESTRICT' },
    ]);
  });

  it('выдать по почте (без учёта регистра): получатель видит подключение «от кого», без кусков ключа и адреса; журнал shared', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const id = await connection(anna, { provider: 'openai-compatible', defaultModel: 'own-model' });
    const r = await llm.grant(anna, id, `  ${boris.email.toUpperCase()} `);
    expect(r).toMatchObject({ ok: true, value: { created: true, share: { person: { id: boris.id, email: boris.email }, role: 'main', limitAmount: null } } });
    expect(recorded()).toEqual([
      {
        action: 'llm-connection.shared',
        person: { id: anna.id, label: anna.email },
        object: { type: 'llm-connection', id },
        change: { provider: { after: 'openai-compatible' }, name: { after: 'openai-compatible' }, grantee: { after: boris.email }, role: { after: 'main' } },
      },
    ]);
    const [seen] = await llm.list(boris);
    expect(seen).toMatchObject({ id, keyLast4: null, baseUrl: null, defaultModel: 'own-model', role: 'main', shared: { from: { id: anna.id, email: anna.email } } });
    expect(JSON.stringify(await llm.list(boris))).not.toContain('Zq9W');
    expect(JSON.stringify(await llm.list(boris))).not.toContain('10.0.0.5');
    expect(await llm.get(boris, id)).toMatchObject({ ok: true, value: { shared: { from: { id: anna.id } } } });
    expect((await llm.main(boris))?.id).toBe(id);
    // У владельца своё — с последними знаками и без пометки.
    expect((await llm.list(anna))[0]).toMatchObject({ id, keyLast4: 'Zq9W', shared: null });
    // Повтор — та же выдача без записи.
    journal.records.length = 0;
    expect(await llm.grant(anna, id, boris.email)).toMatchObject({ ok: true, value: { created: false } });
    expect(journal.records).toEqual([]);
  });

  it('выдача: нет такого человека — unknown-person, себе и не почта — bad-email; выдать может только владелец', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const vera = await user('vera');
    const id = await connection(anna);
    expect(await llm.grant(anna, id, 'nobody@example.invalid')).toEqual({ ok: false, error: 'unknown-person' });
    expect(await llm.grant(anna, id, anna.email)).toEqual({ ok: false, error: 'bad-email' });
    for (const bad of [42, '', 'без-собаки', null]) expect(await llm.grant(anna, id, bad)).toEqual({ ok: false, error: 'bad-email' });
    await granted(anna, id, boris);
    // Дальше право не передаётся: получатель выдать не может, посторонний не видит.
    expect(await llm.grant(boris, id, vera.email)).toEqual({ ok: false, error: 'forbidden' });
    expect(await llm.grant(vera, id, boris.email)).toEqual({ ok: false, error: 'not-found' });
    expect(await llm.grant(MASTER, id, vera.email)).toEqual({ ok: false, error: 'not-found' });
    expect(recorded().map((r) => r.action)).toEqual(['llm-connection.shared']);
  });

  it('получатель не меняет и не удаляет чужое — forbidden; посторонний — not-found; ничего не записано', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const vera = await user('vera');
    const id = await connection(anna);
    await granted(anna, id, boris);
    journal.records.length = 0;
    for (const [who, error] of [
      [boris, 'forbidden'],
      [vera, 'not-found'],
    ] as const) {
      expect(await llm.remove(who, id)).toEqual({ ok: false, error });
      expect(await llm.setDefaultModel(who, id, PRICED)).toEqual({ ok: false, error });
      expect(await llm.setLimit(who, id, { amount: 5 })).toEqual({ ok: false, error });
      expect(await llm.shares(who, id, new Date())).toEqual({ ok: false, error });
      expect(await llm.revoke(who, id, boris.id)).toEqual({ ok: false, error });
      expect(await llm.setPersonLimit(who, id, boris.id, { amount: 5 })).toEqual({ ok: false, error });
    }
    expect(await llm.get(vera, id)).toEqual({ ok: false, error: 'not-found' });
    expect(await llm.secret(vera, id)).toEqual({ ok: false, error: 'not-found' });
    expect(journal.records).toEqual([]);
    expect((await llm.list(anna)).map((c) => c.id)).toEqual([id]);
  });

  it('роль у получателя: основная у него уже есть — выданное без роли; можно сделать основным и вторым, своё уходит по правилам 3.6', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const shared = await connection(anna);
    const own = await connection(boris);
    await granted(anna, shared, boris);
    expect(await roles(boris)).toEqual({ [shared]: null, [own]: 'main' });
    expect((await llm.setRole(boris, shared, 'secondary')).ok).toBe(true);
    expect(await roles(boris)).toEqual({ [shared]: 'secondary', [own]: 'main' });
    journal.records.length = 0;
    expect((await llm.setRole(boris, shared, 'main')).ok).toBe(true);
    expect(await roles(boris)).toEqual({ [shared]: 'main', [own]: 'secondary' });
    expect(journal.records.map((r) => [r.object?.id, r.change?.['role']])).toEqual([
      [own, { before: 'main', after: 'secondary' }],
      [shared, { before: 'secondary', after: 'main' }],
    ]);
    expect((await llm.main(boris))?.id).toBe(shared);
    expect(await llm.setRole(boris, shared, null)).toEqual({ ok: false, error: 'main-required' });
    // Роль у получателя не трогает роль у владельца.
    expect(await roles(anna)).toEqual({ [shared]: 'main' });
  });

  it('забрали право: чаты и агенты получателя с этим подключением — без подключения (модель остаётся); основной — следующее, причина share-revoked', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const shared = await connection(anna, { defaultModel: PRICED });
    const own = await connection(boris, { role: null });
    // Своё у Бориса без роли (вставлено мимо шва), основное у него — выданное.
    await granted(anna, shared, boris);
    await admin.query(`UPDATE "llm_share" SET "role" = 'main' WHERE "connectionId" = $1`, [shared]);
    const chat = await chats.createChat(boris, { personal: false, title: 'Работа', connectionId: shared, model: PRICED });
    expect(chat.ok).toBe(true);
    const chatId = chat.ok ? chat.value.id : '';
    const agent = await chats.defaultAgent(boris);
    await admin.query('UPDATE "agent" SET "connectionId" = $1, "model" = $2 WHERE "id" = $3', [shared, PRICED, agent.id]);
    // Чужой чат с тем же подключением (самой Анны) не трогается.
    const annaChat = await chats.createChat(anna, { personal: false, title: 'Своё', connectionId: shared, model: PRICED });
    journal.records.length = 0;
    expect(await llm.revoke(anna, shared, boris.id)).toEqual({ ok: true, value: undefined });
    expect(await llm.revoke(anna, shared, boris.id)).toEqual({ ok: false, error: 'not-found' });
    expect((await llm.list(boris)).map((c) => [c.id, c.role])).toEqual([[own, 'main']]);
    const c = await admin.query('SELECT "connectionId", "model" FROM "chat" WHERE "id" = $1', [chatId]);
    expect(c.rows[0]).toEqual({ connectionId: null, model: PRICED });
    const a = await admin.query('SELECT "connectionId", "model" FROM "agent" WHERE "id" = $1', [agent.id]);
    expect(a.rows[0]).toEqual({ connectionId: null, model: PRICED });
    expect((await chats.getChat(boris, chatId)).ok && (await chats.getChat(boris, chatId))).toMatchObject({ value: { connectionId: null, model: PRICED } });
    const other = await admin.query('SELECT "connectionId" FROM "chat" WHERE "id" = $1', [annaChat.ok ? annaChat.value.id : '']);
    expect(other.rows[0]).toEqual({ connectionId: shared });
    expect(journal.records).toEqual([
      {
        action: 'llm-connection.unshared',
        person: { id: anna.id, label: anna.email },
        object: { type: 'llm-connection', id: shared },
        change: { provider: { after: 'openai' }, name: { after: 'openai' }, grantee: { before: boris.email } },
      },
      {
        action: 'llm-connection.role-changed',
        person: { id: anna.id, label: anna.email },
        object: { type: 'llm-connection', id: own },
        change: { provider: { after: 'openai' }, name: { after: 'openai' }, role: { before: null, after: 'main' }, cause: { after: 'share-revoked' } },
      },
    ]);
    expect(await llm.secret(boris, shared)).toEqual({ ok: false, error: 'not-found' });
  });

  it('владелец удалил подключение: у получателя выдача уходит, чат — без подключения, основная — следующее (main-deleted)', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const shared = await connection(anna);
    await granted(anna, shared, boris);
    const second = await connection(anna, { role: null });
    await granted(anna, second, boris);
    expect(await roles(boris)).toEqual({ [shared]: 'main', [second]: null });
    const chat = await chats.createChat(boris, { personal: false, title: 'Работа', connectionId: shared, model: PRICED });
    journal.records.length = 0;
    expect(await llm.remove(anna, shared)).toEqual({ ok: true, value: undefined });
    expect(await roles(boris)).toEqual({ [second]: 'main' });
    expect(await roles(anna)).toEqual({ [second]: 'main' });
    const c = await admin.query('SELECT "connectionId" FROM "chat" WHERE "id" = $1', [chat.ok ? chat.value.id : '']);
    expect(c.rows[0]).toEqual({ connectionId: null });
    expect(journal.records.map((r) => [r.action, r.object?.id, r.change?.['cause']])).toEqual([
      ['llm-connection.deleted', shared, undefined],
      ['llm-connection.role-changed', second, { after: 'main-deleted' }],
      ['llm-connection.role-changed', second, { after: 'main-deleted' }],
    ]);
    expect((await admin.query('SELECT 1 FROM "llm_share" WHERE "connectionId" = $1', [shared])).rowCount).toBe(0);
  });

  it('удалили человека — его выдача уходит (на уровне базы: удаления человека в Системе пока нет)', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const id = await connection(anna);
    await granted(anna, id, boris);
    // Вещи человека держат его строку (3.1); агент и чат уведомлений (4.1) — тоже его вещи.
    await admin.query('DELETE FROM "chat" WHERE "ownerId" = $1', [boris.id]);
    await admin.query('DELETE FROM "agent" WHERE "ownerId" = $1', [boris.id]);
    await admin.query('DELETE FROM "thing" WHERE "authorId" = $1', [boris.id]);
    await admin.query('DELETE FROM "user" WHERE "id" = $1', [boris.id]);
    expect(await llm.shares(anna, id, new Date())).toMatchObject({ ok: true, value: { shares: [] } });
  });

  it('расход получателя — на данные владельца с пометкой «кто»; по каждому за период; строки до 3.10 — владельца (Т02.05, Т02.15)', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const vera = await user('vera');
    const id = await connection(anna, { defaultModel: PRICED });
    await granted(anna, id, boris);
    await granted(anna, id, vera);
    const b = await spend(boris, id);
    expect(b.ok).toBe(true);
    const cost = b.ok ? b.value.amount : 0;
    expect(cost).toBeGreaterThan(0);
    await spend(anna, id);
    await spend(boris, id);
    // Строка до 3.10: пустой «кто» — это владелец.
    await admin.query(
      `INSERT INTO "llm_spend" ("ownerId", "connectionId", "provider", "model", "inputUnits", "cachedUnits", "cacheWriteUnits", "outputUnits", "amount", "at")
       VALUES ($1, $2, 'openai', $3, 0, 0, 0, 0, 5, now())`,
      [anna.id, id, PRICED],
    );
    // Прошлый период не считается.
    await spend(boris, id, { at: new Date(Date.now() - 400 * 86_400_000) });
    const rows = await admin.query<{ ownerId: string; spenderId: string | null }>('SELECT "ownerId", "spenderId" FROM "llm_spend" WHERE "connectionId" = $1 ORDER BY "at"', [id]);
    expect(new Set(rows.rows.map((r) => r.ownerId))).toEqual(new Set([anna.id]));
    const report = await llm.shares(anna, id, new Date());
    expect(report).toMatchObject({ ok: true, value: { period: { period: 'month' }, own: { spent: cost + 5 } } });
    expect(report.ok && report.value.shares.map((s) => [s.share.person.email, s.spent, s.limit])).toEqual([
      [boris.email, 2 * cost, null],
      [vera.email, 0, null],
    ]);
    // Посторонний не пишет расход на чужое подключение.
    const stranger = await user('stranger');
    expect(await spend(stranger, id)).toEqual({ ok: false, error: 'not-found' });
  });

  it('общий лимит подключения считает расход получателей (Т02.35): получатель дотратил — у владельца тоже достигнут; получателю — без сумм', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const id = await connection(anna, { defaultModel: PRICED });
    await granted(anna, id, boris);
    const one = await spend(boris, id);
    const cost = one.ok ? one.value.amount : 0;
    expect((await llm.setLimit(anna, id, { amount: cost })).ok).toBe(true);
    const owner = await llm.spendStatus(anna, id, PRICED, new Date());
    expect(owner).toMatchObject({ ok: true, value: { scope: 'connection', hidden: false, priced: true, limit: { amount: cost, spent: cost, reached: true } } });
    const recipient = await llm.spendStatus(boris, id, PRICED, new Date());
    expect(recipient).toMatchObject({ ok: true, value: { scope: 'connection', hidden: true, limit: { reached: true } } });
    // Свой список получателя показывает лимит человеку, а не общий: его нет.
    expect((await llm.list(boris))[0]?.limitAmount).toBeNull();
    expect((await llm.limits(boris, new Date())).size).toBe(0);
  });

  it('лимит человеку (Т02.16): достигнут — scope person; журнал person-limit-changed; снять; неделя — bad-period', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const id = await connection(anna, { defaultModel: PRICED });
    await granted(anna, id, boris);
    const one = await spend(boris, id);
    const cost = one.ok ? one.value.amount : 0;
    await spend(anna, id);
    expect(await llm.setPersonLimit(anna, id, boris.id, { amount: 5, period: 'week' })).toEqual({ ok: false, error: 'bad-period' });
    expect(await llm.setPersonLimit(anna, id, boris.id, { amount: 0 })).toEqual({ ok: false, error: 'bad-amount' });
    const stranger = await user('stranger');
    expect(await llm.setPersonLimit(anna, id, stranger.id, { amount: 5 })).toEqual({ ok: false, error: 'not-found' });
    journal.records.length = 0;
    const set = await llm.setPersonLimit(anna, id, boris.id, { amount: cost, period: 'day' });
    expect(set).toMatchObject({ ok: true, value: { person: { id: boris.id }, limitAmount: cost, limitPeriod: 'day' } });
    expect(journal.records).toEqual([
      {
        action: 'llm-connection.person-limit-changed',
        person: { id: anna.id, label: anna.email },
        object: { type: 'llm-connection', id },
        change: {
          provider: { after: 'openai' },
          name: { after: 'openai' },
          grantee: { after: boris.email },
          limit: { before: null, after: cost },
          period: { before: 'month', after: 'day' },
        },
      },
    ]);
    // Свой лимит человек видит; расход владельца в него не идёт.
    expect(await llm.spendStatus(boris, id, PRICED, new Date())).toMatchObject({
      ok: true,
      value: { scope: 'person', hidden: false, limit: { amount: cost, spent: cost, period: 'day', reached: true } },
    });
    expect((await llm.limits(boris, new Date())).get(id)).toMatchObject({ amount: cost, spent: cost, reached: true });
    // Владелец своим подключением не упирается в лимит человека.
    expect(await llm.spendStatus(anna, id, PRICED, new Date())).toMatchObject({ ok: true, value: { limit: null } });
    // Тот же лимит — без записи; снять — запись.
    journal.records.length = 0;
    expect((await llm.setPersonLimit(anna, id, boris.id, { amount: cost, period: 'day' })).ok).toBe(true);
    expect(journal.records).toEqual([]);
    expect(await llm.setPersonLimit(anna, id, boris.id, null)).toMatchObject({ ok: true, value: { limitAmount: null } });
    expect(journal.records.map((r) => r.change?.['limit'])).toEqual([{ before: cost, after: null }]);
    expect(await llm.spendStatus(boris, id, PRICED, new Date())).toMatchObject({ ok: true, value: { limit: null } });
  });

  it('достигнуты оба лимита — показывается лимит человека; не достигнут ни один — лимит человека (для правила «без цены»)', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const id = await connection(anna, { defaultModel: PRICED });
    await granted(anna, id, boris);
    const one = await spend(boris, id);
    const cost = one.ok ? one.value.amount : 0;
    expect((await llm.setPersonLimit(anna, id, boris.id, { amount: 10 * cost })).ok).toBe(true);
    expect((await llm.setLimit(anna, id, { amount: 10 * cost })).ok).toBe(true);
    expect(await llm.spendStatus(boris, id, 'no-such-model', new Date())).toMatchObject({ ok: true, value: { scope: 'person', priced: false, limit: { reached: false } } });
    expect((await llm.setLimit(anna, id, { amount: cost })).ok).toBe(true);
    expect(await llm.spendStatus(boris, id, PRICED, new Date())).toMatchObject({ ok: true, value: { scope: 'connection', hidden: true, limit: { reached: true } } });
    expect((await llm.setPersonLimit(anna, id, boris.id, { amount: cost })).ok).toBe(true);
    expect(await llm.spendStatus(boris, id, PRICED, new Date())).toMatchObject({ ok: true, value: { scope: 'person', hidden: false, limit: { reached: true } } });
  });

  it('правило «без цены» (3.9) и для лимита человеку: не ставится при модели без цены; модель без цены не ставится при лимите человеку', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const id = await connection(anna, { defaultModel: 'no-such-model' });
    await granted(anna, id, boris);
    expect(await llm.setPersonLimit(anna, id, boris.id, { amount: 5 })).toEqual({ ok: false, error: 'no-price' });
    expect((await llm.setDefaultModel(anna, id, PRICED)).ok).toBe(true);
    expect((await llm.setPersonLimit(anna, id, boris.id, { amount: 5 })).ok).toBe(true);
    expect(await llm.setDefaultModel(anna, id, 'no-such-model')).toEqual({ ok: false, error: 'no-price' });
    expect((await llm.setDefaultModel(anna, id, null)).ok).toBe(true);
  });

  it('выбор модели чата получателем — выданным подключением можно (3.7), посторонним — unknown-connection', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const vera = await user('vera');
    const id = await connection(anna);
    await granted(anna, id, boris);
    expect((await chats.createChat(boris, { personal: false, title: 'x', connectionId: id, model: PRICED })).ok).toBe(true);
    expect(await chats.createChat(vera, { personal: false, title: 'x', connectionId: id, model: PRICED })).toEqual({ ok: false, error: 'unknown-connection' });
  });

  it('идущий ответ не обрывается: право забрали во время ответа — расход этого ответа всё равно записывается владельцу', async () => {
    const anna = await user('anna');
    const boris = await user('boris');
    const id = await connection(anna, { defaultModel: PRICED });
    await granted(anna, id, boris);
    const chat = await chats.createChat(boris, { personal: false, title: 'x', connectionId: id, model: PRICED });
    const chatId = chat.ok ? chat.value.id : '';
    const msg = await chats.appendMessage(boris, chatId, {
      role: 'agent',
      status: 'streaming',
      parts: [],
      responder: { connectionId: id, provider: 'openai', model: PRICED },
    });
    expect(msg.ok).toBe(true);
    const messageId = msg.ok ? msg.value.id : '';
    expect((await llm.revoke(anna, id, boris.id)).ok).toBe(true);
    // Без сообщения этого ответа — не записать: права больше нет.
    expect(await spend(boris, id)).toEqual({ ok: false, error: 'not-found' });
    const late = await spend(boris, id, { messageId });
    expect(late.ok).toBe(true);
    const report = await llm.shares(anna, id, new Date());
    expect(report.ok && report.value.own.spent).toBe(0);
    const r = await admin.query('SELECT "ownerId", "spenderId", "messageId" FROM "llm_spend" WHERE "connectionId" = $1', [id]);
    expect(r.rows).toEqual([{ ownerId: anna.id, spenderId: boris.id, messageId }]);
  });
});
