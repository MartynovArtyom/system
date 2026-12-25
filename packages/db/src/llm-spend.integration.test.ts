// Учёт расхода, таблица цен и лимит трат на подключение (карточка 3.9, договор #214 7919982824) на настоящем
// PostgreSQL: набор цен коробки, правка цен только Мастером с журналом, лимит с журналом, запрет модели без цены,
// сумма расхода в периоде по UTC, оценка без расхода от поставщика, снимок цены. Ключ поставщика здесь не нужен:
// подключения вставляются прямо в таблицу (шифрование ключа проверяет llm-connections.integration.test.ts).
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, type Database, type LlmConnections, type LlmPrices, type OpenSpend } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const OWN_DB = 'system_llm_spend_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};

describe.skipIf(url === '')('учёт расхода, цены и лимит на настоящем PostgreSQL (3.9)', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let llm: LlmConnections;
  let prices: LlmPrices;
  let MASTER = { id: '', email: 'master@example.invalid' };
  let ANNA = { id: '', email: 'anna@example.invalid' };

  async function user(email: string): Promise<{ id: string; email: string }> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id as string, email };
  }
  async function connection(owner: { id: string }, provider: string, defaultModel: string | null = null): Promise<string> {
    const r = await admin.query<{ id: string }>(
      `INSERT INTO "llm_connection" ("ownerId", "provider", "name", "baseUrl", "keySealed", "keyLast4", "defaultModel")
       VALUES ($1, $2, $2, $3, '\\x00', '0000', $4) RETURNING "id"`,
      [owner.id, provider, provider === 'openai-compatible' ? 'http://10.0.0.5/v1' : null, defaultModel],
    );
    return r.rows[0]?.id as string;
  }
  const spend = (id: string, provider: 'openai' | 'anthropic' | 'google' | 'openai-compatible', model: string, over: Partial<Parameters<LlmConnections['recordSpend']>[1]> = {}) =>
    llm.recordSpend(ANNA, { connectionId: id, messageId: null, provider, model, usage: null, inputChars: 0, outputChars: 0, at: new Date(), ...over });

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
    prices = db.openLlmPrices(journal);
    MASTER = await user(MASTER.email);
    ANNA = await user(ANNA.email);
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [MASTER.id]);
  }, 120_000);

  afterAll(async () => {
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  describe('расход запроса, оборванного падением сервера (3.36, Т02.50)', () => {
    const at = new Date('2026-12-23T23:59:58Z');
    const openRows = async (): Promise<number> => Number((await admin.query<{ n: string }>('SELECT count(*) AS n FROM "llm_spend_open"')).rows[0]?.n);
    const rowsOf = async (id: string) => (await admin.query('SELECT "id", "messageId", "inputUnits"::int AS "input", "outputUnits"::int AS "output", "estimated", "at" FROM "llm_spend" WHERE "connectionId" = $1', [id])).rows;
    const open = (id: string, connectionId: string, over: Partial<OpenSpend> = {}) =>
      llm.openSpend(ANNA, { id, connectionId, messageId: null, provider: 'openai', model: 'gpt-6-luna', inputChars: 4000, at, ...over });
    /** Мастер выдал своё подключение Анне. */
    const lend = (id: string) => admin.query('INSERT INTO "llm_share" ("connectionId", "granteeId") VALUES ($1, $2)', [id, ANNA.id]);
    /** Идущий ответ в чате Анны на этом подключении. */
    async function answerOn(connectionId: string | null): Promise<string> {
      const chats = db.openChats(journal, undefined);
      const chat = await chats.createChat(ANNA, { title: 'чат', personal: false });
      if (!chat.ok) throw new Error(chat.error);
      const m = await chats.appendMessage(ANNA, chat.value.id, { role: 'agent', status: 'streaming', parts: [], responder: { connectionId, provider: 'openai', model: 'gpt-6-luna' } });
      if (!m.ok) throw new Error(m.error);
      return m.value.id;
    }
    const leftovers = () => db.openSpendRecovery().spendLeftovers();
    /** Подъём: оборванное — в учёт, как это делает сервер. */
    const recover = async () => {
      for (const l of await leftovers()) await llm.recordSpend(l.actor, l.input);
    };

    it('итог записан — отметки нет; не записан — при подъёме одна строка-оценка своего дня, второй подъём ничего не добавляет', async () => {
      const c = await connection(ANNA, 'openai');
      const [done, cut] = [randomUUID(), randomUUID()];
      await open(done, c);
      await open(cut, c);
      await spend(c, 'openai', 'gpt-6-luna', { id: done, usage: { input: 7, output: 3, extra: null } });
      expect(await openRows()).toBe(1);
      expect(await leftovers()).toEqual([
        { actor: ANNA, input: { id: cut, connectionId: c, messageId: null, provider: 'openai', model: 'gpt-6-luna', usage: null, inputChars: 4000, outputChars: 0, at } },
      ]);
      await recover();
      await recover();
      expect(await openRows()).toBe(0);
      const rows = await rowsOf(c);
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.id === done)).toMatchObject({ input: 7, output: 3, estimated: false });
      const guess = rows.find((r) => r.id === cut);
      expect(guess).toMatchObject({ output: 0, estimated: true, at });
      expect(guess.input).toBeGreaterThan(0);
    });

    it('расход записан, а отметка осталась (вставка опоздала): второй строки нет', async () => {
      const c = await connection(ANNA, 'openai');
      const id = randomUUID();
      await spend(c, 'openai', 'gpt-6-luna', { id, usage: { input: 7, output: 3, extra: null } });
      await open(id, c);
      await recover();
      expect(await openRows()).toBe(0);
      expect(await rowsOf(c)).toMatchObject([{ id, input: 7, estimated: false }]);
    });

    it('повтор без вложений: номер тот же, вход новый', async () => {
      const c = await connection(ANNA, 'openai');
      const id = randomUUID();
      await open(id, c, { inputChars: 90_000 });
      await open(id, c, { inputChars: 10 });
      expect((await leftovers()).map((l) => l.input.inputChars)).toEqual([10]);
      await recover();
    });

    it('расход не записался — отметка цела: одной транзакцией', async () => {
      const c = await connection(ANNA, 'openai');
      const id = randomUUID();
      await open(id, c);
      await admin.query(`CREATE FUNCTION no_spend() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'нет места' USING ERRCODE = '53100'; END $$`);
      await admin.query('CREATE TRIGGER no_spend BEFORE INSERT ON "llm_spend" FOR EACH ROW EXECUTE FUNCTION no_spend()');
      try {
        await expect(recover()).rejects.toMatchObject({ code: '53100' });
        expect(await openRows()).toBe(1);
      } finally {
        await admin.query('DROP FUNCTION no_spend() CASCADE');
      }
      await recover();
      expect(await rowsOf(c)).toHaveLength(1);
    });

    it('подключение удалили — отметка ушла с ним; писать расход чужому некуда — отметка тоже не остаётся', async () => {
      const mine = await connection(ANNA, 'openai');
      await open(randomUUID(), mine);
      await admin.query('DELETE FROM "llm_connection" WHERE "id" = $1', [mine]);
      expect(await openRows()).toBe(0);
      // Доступ забрали посреди запроса, а ответа в чате нет.
      const lent = await connection(MASTER, 'openai');
      await lend(lent);
      await open(randomUUID(), lent);
      await admin.query('DELETE FROM "llm_share" WHERE "connectionId" = $1', [lent]);
      expect(await openRows()).toBe(1);
      await recover();
      expect(await openRows()).toBe(0);
      expect(await rowsOf(lent)).toEqual([]);
    });

    it('чужой: на закрытом ему подключении отметки не создаёт, чужую не переписывает и не удаляет', async () => {
      const NO_ACCESS = { code: 'NO_ACCESS' };
      const hers = await connection(MASTER, 'openai');
      await expect(open(randomUUID(), hers)).rejects.toMatchObject(NO_ACCESS);
      await expect(open(randomUUID(), randomUUID())).rejects.toMatchObject(NO_ACCESS);
      expect(await openRows()).toBe(0);

      const id = randomUUID();
      await llm.openSpend(MASTER, { id, connectionId: hers, messageId: null, provider: 'openai', model: 'gpt-6-luna', inputChars: 4000, at });
      await admin.query('UPDATE "llm_spend_open" SET "outputChars" = 700 WHERE "id" = $1', [id]);
      const before = await leftovers();
      expect(before).toMatchObject([{ actor: MASTER, input: { id, inputChars: 4000, outputChars: 700 } }]);
      // Номер чужой, а подключение своё, закрытое и выданное.
      const mine = await connection(ANNA, 'openai');
      await expect(open(id, mine, { inputChars: 1 })).rejects.toMatchObject(NO_ACCESS);
      await expect(open(id, hers, { inputChars: 1 })).rejects.toMatchObject(NO_ACCESS);
      expect(await spend(hers, 'openai', 'gpt-6-luna', { id })).toEqual({ ok: false, error: 'not-found' });
      await lend(hers);
      await expect(open(id, hers, { inputChars: 1 })).rejects.toMatchObject(NO_ACCESS);
      expect(await leftovers()).toEqual(before);
      // Записать расход под чужим номером отметку тоже не снимает.
      await spend(mine, 'openai', 'gpt-6-luna', { id });
      expect(await leftovers()).toEqual(before);
      await admin.query('DELETE FROM "llm_spend_open"');
    });

    it('кому можно: получателю; тому, у кого доступ забрали, — пока его ответ на этом подключении идёт', async () => {
      const lent = await connection(MASTER, 'openai');
      await lend(lent);
      await open(randomUUID(), lent);
      const [message, other] = [await answerOn(lent), await answerOn(null)];
      await admin.query('DELETE FROM "llm_share" WHERE "connectionId" = $1', [lent]);
      await open(randomUUID(), lent, { messageId: message });
      await expect(open(randomUUID(), lent, { messageId: other })).rejects.toMatchObject({ code: 'NO_ACCESS' });
      expect(await openRows()).toBe(2);
      await admin.query('DELETE FROM "llm_spend_open"');
    });
  });

  it('таблица приходит с коробкой: три поставщика, у «совместимого» цен нет; порог — вместе с ценами выше порога', async () => {
    const all = await prices.list();
    const by = (p: string) => all.filter((x) => x.provider === p).map((x) => x.model);
    expect(by('anthropic')).toEqual(expect.arrayContaining(['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001']));
    expect(by('openai').length).toBeGreaterThan(0);
    expect(by('google')).toEqual(expect.arrayContaining(['gemini-4-carbon', 'gemini-4-argon', 'gemini-3.1-pro-preview', 'gemini-2.5-pro']));
    expect(by('openai-compatible')).toEqual([]);
    for (const p of all) {
      expect(Number.isSafeInteger(p.input) && Number.isSafeInteger(p.output)).toBe(true);
      expect(p.tierThreshold === null).toBe(p.tierInput === null);
    }
    expect(await prices.get('anthropic', 'claude-haiku-5-5')).toMatchObject({ input: 100_000, output: 500_000, tierThreshold: 100_000 });
  });

  it('цену правит только Мастер; журнал — только изменённые поля, повтор без записи; удаление — с прежними значениями', async () => {
    journal.records.length = 0;
    expect(await prices.put(ANNA, { provider: 'openai-compatible', model: 'own', input: 1, output: 2 })).toEqual({ ok: false, error: 'forbidden' });
    expect(await prices.remove(ANNA, 'openai-compatible', 'own')).toEqual({ ok: false, error: 'forbidden' });
    expect(await prices.put(MASTER, { provider: 'openai-compatible', model: 'own', input: -1, output: 2 })).toEqual({ ok: false, error: 'bad-input' });

    const made = await prices.put(MASTER, { provider: 'openai-compatible', model: 'own', input: 1_000_000, output: 2_000_000 });
    expect(made).toMatchObject({ ok: true, value: { provider: 'openai-compatible', model: 'own', input: 1_000_000, output: 2_000_000, cachedInput: null } });
    expect(await prices.put(MASTER, { provider: 'openai-compatible', model: 'own', input: 1_000_000, output: 2_000_000 })).toMatchObject({ ok: true });
    expect(await prices.put(MASTER, { provider: 'openai-compatible', model: 'own', input: 1_000_000, output: 3_000_000 })).toMatchObject({ ok: true });
    expect(await prices.remove(MASTER, 'openai-compatible', 'own')).toEqual({ ok: true, value: undefined });
    expect(await prices.remove(MASTER, 'openai-compatible', 'own')).toEqual({ ok: true, value: undefined });

    const object = { type: 'llm-price', id: 'openai-compatible/own' };
    const person = { id: MASTER.id, label: MASTER.email };
    expect(journal.records).toEqual([
      expect.objectContaining({ action: 'llm-price.changed', person, object, change: { provider: { after: 'openai-compatible' }, model: { after: 'own' }, input: { after: 1_000_000 }, output: { after: 2_000_000 }, cachedInput: { after: null }, cacheWrite: { after: null }, tierThreshold: { after: null }, tierInput: { after: null }, tierOutput: { after: null }, tierCachedInput: { after: null }, tierCacheWrite: { after: null } } }),
      expect.objectContaining({ action: 'llm-price.changed', person, object, change: { provider: { after: 'openai-compatible' }, model: { after: 'own' }, output: { before: 2_000_000, after: 3_000_000 } } }),
      expect.objectContaining({ action: 'llm-price.deleted', person, object, change: { provider: { before: 'openai-compatible' }, model: { before: 'own' }, input: { before: 1_000_000 }, output: { before: 3_000_000 } } }),
    ]);
  });

  it('лимит: поставить, поменять период, снять; журнал limit-changed, повтор без записи; чужое — not-found', async () => {
    const id = await connection(ANNA, 'openai');
    journal.records.length = 0;
    expect(await llm.setLimit(ANNA, id, { amount: 0 })).toEqual({ ok: false, error: 'bad-amount' });
    expect(await llm.setLimit(ANNA, id, { amount: 1e12 + 1 })).toEqual({ ok: false, error: 'bad-amount' });
    expect(await llm.setLimit(ANNA, id, { amount: 5, period: 'week' })).toEqual({ ok: false, error: 'bad-period' });
    expect(await llm.setLimit(MASTER, id, { amount: 5 })).toEqual({ ok: false, error: 'not-found' });

    expect(await llm.setLimit(ANNA, id, { amount: 5_000_000 })).toMatchObject({ ok: true, value: { limitAmount: 5_000_000, limitPeriod: 'month' } });
    expect(await llm.setLimit(ANNA, id, { amount: 5_000_000 })).toMatchObject({ ok: true });
    expect(await llm.setLimit(ANNA, id, { amount: 5_000_000, period: 'day' })).toMatchObject({ ok: true, value: { limitPeriod: 'day' } });
    expect(await llm.setLimit(ANNA, id, null)).toMatchObject({ ok: true, value: { limitAmount: null, limitPeriod: 'day' } });
    expect(await llm.setLimit(ANNA, id, null)).toMatchObject({ ok: true });
    const change = journal.records.map((r) => [r.action, r.change?.['limit'], r.change?.['period']]);
    expect(change).toEqual([
      ['llm-connection.limit-changed', { before: null, after: 5_000_000 }, { before: 'month', after: 'month' }],
      ['llm-connection.limit-changed', { before: 5_000_000, after: 5_000_000 }, { before: 'month', after: 'day' }],
      ['llm-connection.limit-changed', { before: 5_000_000, after: null }, { before: 'day', after: 'day' }],
    ]);
    expect(journal.records[0]).toMatchObject({ object: { type: 'llm-connection', id }, change: { provider: { after: 'openai' }, name: { after: 'openai' } } });
  });

  it('модель без цены на подключении с лимитом: лимит не поставить, модель по умолчанию не выбрать; без лимита — можно', async () => {
    const id = await connection(ANNA, 'openai-compatible', 'no-price-model');
    expect(await llm.setLimit(ANNA, id, { amount: 100 })).toEqual({ ok: false, error: 'no-price' });
    expect(await llm.setDefaultModel(ANNA, id, 'another-unpriced')).toMatchObject({ ok: true });
    await prices.put(MASTER, { provider: 'openai-compatible', model: 'priced', input: 1, output: 1 });
    expect(await llm.setDefaultModel(ANNA, id, 'priced')).toMatchObject({ ok: true });
    expect(await llm.setLimit(ANNA, id, { amount: 100 })).toMatchObject({ ok: true });
    expect(await llm.setDefaultModel(ANNA, id, 'another-unpriced')).toEqual({ ok: false, error: 'no-price' });
    expect(await llm.spendStatus(ANNA, id, 'another-unpriced', new Date())).toMatchObject({ ok: true, value: { priced: false, limit: { amount: 100 } } });
    expect(await llm.spendStatus(ANNA, id, 'priced', new Date())).toMatchObject({ ok: true, value: { priced: true } });
    expect(await llm.spendStatus(MASTER, id, 'priced', new Date())).toEqual({ ok: false, error: 'not-found' });
    await prices.remove(MASTER, 'openai-compatible', 'priced');
  });

  it('расход поставщика по цене таблицы, снимок цены; израсходовано — в периоде по UTC; лимит достигнут при spent >= amount', async () => {
    const id = await connection(ANNA, 'openai', 'gpt-5.4-mini');
    await llm.setLimit(ANNA, id, { amount: 1_000, period: 'day' });
    // gpt-5.4-mini: вход 750 000, из кеша 75 000, выход 4 500 000 µUSD за миллион.
    const usage = { input: 1000, output: 100, extra: { prompt_tokens_details: { cached_tokens: 400 } } };
    const at = new Date('2026-12-31T23:59:59.000Z');
    // (600×750 000 + 400×75 000 + 100×4 500 000) / 1e6 = (450 000 000 + 30 000 000 + 450 000 000) / 1e6 = 930.
    expect(await spend(id, 'openai', 'gpt-5.4-mini', { usage, at })).toEqual({ ok: true, value: { amount: 930, estimated: false } });
    const row = await admin.query('SELECT "inputUnits", "cachedUnits", "outputUnits", "price", "amount", "estimated" FROM "llm_spend" WHERE "connectionId" = $1', [id]);
    expect(row.rows[0]).toEqual({ inputUnits: '600', cachedUnits: '400', outputUnits: '100', price: { input: 750_000, output: 4_500_000, cachedInput: 75_000, cacheWrite: 750_000, tier: false }, amount: '930', estimated: false });

    const before = await llm.spendStatus(ANNA, id, 'gpt-5.4-mini', at);
    expect(before).toMatchObject({ ok: true, value: { limit: { amount: 1000, spent: 930, reached: false, periodStart: new Date('2026-12-31T00:00:00Z'), resetsAt: new Date('2027-01-01T00:00:00Z') } } });
    await spend(id, 'openai', 'gpt-5.4-mini', { usage: { input: 1, output: 20, extra: null }, at });
    const after = await llm.spendStatus(ANNA, id, 'gpt-5.4-mini', at);
    // 930 + ceil((750 000 + 90 000 000)/1e6) = 930 + 91 = 1021 ≥ 1000; перерасход записан целиком.
    expect(after).toMatchObject({ ok: true, value: { limit: { spent: 1021, reached: true } } });
    // Новый день — с нуля, без флажков.
    const next = await llm.spendStatus(ANNA, id, 'gpt-5.4-mini', new Date('2027-01-01T00:00:00.000Z'));
    expect(next).toMatchObject({ ok: true, value: { limit: { spent: 0, reached: false } } });
    // Месяц: тот же расход в декабре, в январе — с нуля.
    await llm.setLimit(ANNA, id, { amount: 1_000, period: 'month' });
    expect((await llm.limits(ANNA, at)).get(id)).toMatchObject({ spent: 1021, reached: true, periodStart: new Date('2026-12-01T00:00:00Z') });
    expect((await llm.limits(ANNA, new Date('2027-01-15T00:00:00Z'))).get(id)).toMatchObject({ spent: 0, reached: false });
    // Подняли лимит — продолжение само.
    await llm.setLimit(ANNA, id, { amount: 2_000, period: 'month' });
    expect((await llm.limits(ANNA, at)).get(id)).toMatchObject({ spent: 1021, reached: false });
  });

  it('OpenAI: запись в кеш идёт по своей цене, ниже и выше порога, и считается в лимит (3.29)', async () => {
    const id = await connection(ANNA, 'openai', 'gpt-6.2-sol');
    // gpt-6.2-sol: вход 2 000 000, из кеша 100 000, запись 2 500 000, выход 10 000 000; выше 272 000 — 4 000 000, 200 000, 5 000 000, 15 000 000.
    await llm.setLimit(ANNA, id, { amount: 15_000, period: 'day' });
    const at = new Date('2026-12-22T12:00:00.000Z');
    const usage = { input: 10_000, output: 100, extra: { prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 5000 } } };
    // 1000×2 + 4000×0,1 + 5000×2,5 + 100×10 = 2000 + 400 + 12 500 + 1000 = 15 900. Без учёта записи было бы 13 400 — ниже лимита.
    expect(await spend(id, 'openai', 'gpt-6.2-sol', { usage, at })).toEqual({ ok: true, value: { amount: 15_900, estimated: false } });
    const row = await admin.query('SELECT "inputUnits", "cachedUnits", "cacheWriteUnits", "outputUnits", "price" FROM "llm_spend" WHERE "connectionId" = $1', [id]);
    expect(row.rows).toEqual([
      { inputUnits: '1000', cachedUnits: '4000', cacheWriteUnits: '5000', outputUnits: '100', price: { input: 2_000_000, output: 10_000_000, cachedInput: 100_000, cacheWrite: 2_500_000, tier: false } },
    ]);
    expect(await llm.spendStatus(ANNA, id, 'gpt-6.2-sol', at)).toMatchObject({ ok: true, value: { limit: { amount: 15_000, spent: 15_900, reached: true } } });
    // Порог сравнивается со входом целиком (272 001 = 1 + 72 000 + 200 000): 4 + 14 400 + 1 000 000 + 1500.
    const long = { input: 272_001, output: 100, extra: { prompt_tokens_details: { cached_tokens: 72_000, cache_write_tokens: 200_000 } } };
    expect(await spend(id, 'openai', 'gpt-6.2-sol', { usage: long, at })).toEqual({ ok: true, value: { amount: 1_015_904, estimated: false } });
  });

  it('OpenAI: цены записи в таблице нет — запись идёт по цене входа (3.29)', async () => {
    const id = await connection(ANNA, 'openai');
    // gpt-5.4-mini: вход 750 000, выход 4 500 000; запись у моделей до GPT-5.6 бесплатна. (1000×750 000 + 100×4 500 000)/1e6 = 1200.
    const usage = { input: 1000, output: 100, extra: { prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 900 } } };
    expect(await spend(id, 'openai', 'gpt-5.4-mini', { usage })).toEqual({ ok: true, value: { amount: 1200, estimated: false } });
  });

  it('без расхода от поставщика — оценка по знакам / 3, estimated; отказ до потока — 0; Anthropic с входом без выхода — оценивается выход', async () => {
    const id = await connection(ANNA, 'anthropic');
    // claude-sonnet-5-5: вход 2 000 000, выход 10 000 000. 30 знаков → 10, 9 знаков → 3: (20 000 000 + 30 000 000)/1e6 = 50.
    expect(await spend(id, 'anthropic', 'claude-sonnet-5-5', { inputChars: 30, outputChars: 9 })).toEqual({ ok: true, value: { amount: 50, estimated: true } });
    expect(await spend(id, 'anthropic', 'claude-sonnet-5-5', { inputChars: 30, outputChars: 0, refusedBeforeStream: true })).toEqual({ ok: true, value: { amount: 0, estimated: false } });
    // Вход из message_start настоящий (100 → 200 µUSD), выход по знакам (9 → 3 → 30 µUSD).
    expect(await spend(id, 'anthropic', 'claude-sonnet-5-5', { usage: { input: 100, output: 0, extra: null }, inputChars: 9999, outputChars: 9 })).toEqual({
      ok: true,
      value: { amount: 230, estimated: true },
    });
    // Выход настоящий, входа нет: вход по знакам (9999 → 3333 → 6666 µUSD), выход 7 → 70 µUSD.
    expect(await spend(id, 'anthropic', 'claude-sonnet-5-5', { usage: { input: 0, output: 7, extra: null }, inputChars: 9999, outputChars: 9 })).toEqual({
      ok: true,
      value: { amount: 6736, estimated: true },
    });
    // Модель без цены (подключение без лимита) — записывается с суммой 0 и без снимка.
    expect(await spend(id, 'anthropic', 'claude-unknown', { usage: { input: 5, output: 5, extra: null } })).toEqual({ ok: true, value: { amount: 0, estimated: false } });
    const r = await admin.query<{ price: unknown }>('SELECT "price" FROM "llm_spend" WHERE "model" = \'claude-unknown\'');
    expect(r.rows[0]?.price).toBeNull();
  });

  it('длинный запрос выше порога — весь ответ по ценам порога', async () => {
    const id = await connection(ANNA, 'google');
    // gemini-3.1-pro-preview: порог 200 000; выше — вход 4 000 000, выход 18 000 000 (Paid tier Standard).
    const p = await prices.get('google', 'gemini-3.1-pro-preview');
    expect(p?.tierThreshold).toBe(200_000);
    const r = await spend(id, 'google', 'gemini-3.1-pro-preview', { usage: { input: 200_001, output: 1000, extra: null } });
    const expected = Math.ceil((200_001 * (p?.tierInput ?? 0) + 1000 * (p?.tierOutput ?? 0)) / 1e6);
    expect(r).toEqual({ ok: true, value: { amount: expected, estimated: false } });
  });

  it('чужое подключение — not-found, учёт не пишется; удаление подключения стирает его учёт (CASCADE)', async () => {
    const id = await connection(ANNA, 'openai');
    expect(await llm.recordSpend(MASTER, { connectionId: id, messageId: null, provider: 'openai', model: 'gpt-5.4-mini', usage: null, inputChars: 3, outputChars: 3, at: new Date() })).toEqual({
      ok: false,
      error: 'not-found',
    });
    await spend(id, 'openai', 'gpt-5.4-mini', { inputChars: 3, outputChars: 3 });
    expect((await admin.query('SELECT 1 FROM "llm_spend" WHERE "connectionId" = $1', [id])).rowCount).toBe(1);
    await admin.query('DELETE FROM "llm_connection" WHERE "id" = $1', [id]);
    expect((await admin.query('SELECT 1 FROM "llm_spend" WHERE "connectionId" = $1', [id])).rowCount).toBe(0);
  });

  it('повтор с тем же номером второй строки не даёт; сообщения уже нет — строка без ссылки (3.34)', async () => {
    const id = await connection(ANNA, 'openai');
    const over = { id: randomUUID(), messageId: randomUUID(), usage: { input: 1_000_000, output: 0, extra: null } };
    const first = await spend(id, 'openai', 'gpt-5.4-mini', over);
    expect(first.ok && first.value.amount > 0).toBe(true);
    expect(await spend(id, 'openai', 'gpt-5.4-mini', over)).toEqual(first);
    const r = await admin.query('SELECT "id", "messageId" FROM "llm_spend" WHERE "connectionId" = $1', [id]);
    expect(r.rows).toEqual([{ id: over.id, messageId: null }]);
  });

  it.each([
    [1e30, 'не помещается: пишется оценка по знакам, лимит не заперт'],
    [Number.NaN, 'не число: пишется оценка по знакам, лимит не заперт'],
    [Number.POSITIVE_INFINITY, 'не помещается: пишется оценка по знакам, лимит не заперт'],
    [9e15, 'огромное, но помещается: пишется как есть, не оценка'],
  ])('число расхода от поставщика %s — %s (3.34)', async (input) => {
    const id = await connection(ANNA, 'openai');
    const estimate = await spend(id, 'openai', 'gpt-5.4-mini', { inputChars: 300, outputChars: 30 });
    expect(await spend(id, 'openai', 'gpt-5.4-mini', { usage: { input, output: 1, extra: null }, inputChars: 300, outputChars: 30 })).toEqual(
      input === 9e15 ? { ok: true, value: { amount: expect.any(Number), estimated: false } } : estimate,
    );
  });

  it('таблица учёта временно не принимает строки: запись — ошибка, лимит виден; позже тот же расход встаёт в свой период (3.34)', async () => {
    const id = await connection(ANNA, 'openai');
    await llm.setLimit(ANNA, id, { amount: 1_000_000, period: 'day' });
    const at = new Date('2026-12-20T23:59:59Z');
    const over = { id: randomUUID(), usage: { input: 1_000_000, output: 0, extra: null }, at };
    const spentOn = async (day: Date) => {
      const r = await llm.spendStatus(ANNA, id, 'gpt-5.4-mini', day);
      return r.ok ? r.value.limit?.spent : null;
    };
    await admin.query(`CREATE FUNCTION refuse_spend() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'нет места' USING ERRCODE = '53100'; END $$`);
    await admin.query('CREATE TRIGGER refuse_spend BEFORE INSERT ON "llm_spend" FOR EACH ROW EXECUTE FUNCTION refuse_spend()');
    try {
      await expect(spend(id, 'openai', 'gpt-5.4-mini', over)).rejects.toMatchObject({ code: '53100' });
      expect(await spentOn(at)).toBe(0);
    } finally {
      await admin.query('DROP FUNCTION refuse_spend CASCADE');
    }
    const r = await spend(id, 'openai', 'gpt-5.4-mini', over);
    expect(r.ok && r.value.amount > 0).toBe(true);
    expect(await spentOn(at)).toBe(r.ok ? r.value.amount : null);
    expect(await spentOn(new Date('2026-12-21T00:00:00Z'))).toBe(0);
  });

  it('расход в журнал не пишется', async () => {
    const id = await connection(ANNA, 'openai');
    journal.records.length = 0;
    await spend(id, 'openai', 'gpt-5.4-mini', { usage: { input: 10, output: 10, extra: null } });
    expect(journal.records).toEqual([]);
  });
});
