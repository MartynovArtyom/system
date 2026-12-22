// Обновление таблицы цен миграцией (карточка 3.26, #258; Т02.40) на настоящем PostgreSQL: установка с набором 3.9
// получает недостающие модели и поправленные цены, а изменённое, добавленное и удалённое Мастером остаётся как есть.
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, openDatabase, type LlmPrice } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const OWN_DB = 'system_llm_price_update_test';
const MIGRATION = '1797285000000_llm_price_dec22';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
/** Цены строки без времени правки. */
const values = (p: LlmPrice): Omit<LlmPrice, 'updatedAt'> => {
  const { updatedAt, ...rest } = p;
  void updatedAt;
  return rest;
};

describe.skipIf(url === '')('обновление таблицы цен на установке с набором 3.9 (3.26)', () => {
  const server = new pg.Client({ connectionString: url });
  let old = '';
  let before: LlmPrice[] = [];
  let after: LlmPrice[] = [];
  const find = (all: LlmPrice[], model: string) => all.find((p) => p.model === model);

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    old = await mkdtemp(join(tmpdir(), 'llm-price-old-'));
    for (const f of await readdir(DEFAULT_MIGRATIONS_DIR)) {
      if (f < MIGRATION) await copyFile(join(DEFAULT_MIGRATIONS_DIR, f), join(old, f));
    }

    const was = openDatabase({ connectionString: ownUrl() }, { log: () => undefined, migrationsDir: old });
    try {
      await was.migrate();
      const admin = new pg.Client({ connectionString: ownUrl() });
      await admin.connect();
      const r = await admin.query<{ id: string }>(`INSERT INTO "user" ("name", "email", "emailVerified") VALUES ('m', 'master@example.invalid', true) RETURNING "id"`);
      const master = { id: r.rows[0]?.id as string, email: 'master@example.invalid' };
      await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
      await admin.end();
      const prices = was.openLlmPrices(memoryJournal());
      const put = async (provider: 'anthropic' | 'openai' | 'google', model: string, input: number) =>
        expect(await prices.put(master, { provider, model, input, output: 7 })).toMatchObject({ ok: true });
      await put('anthropic', 'claude-opus-5-6', 1); // новая модель, заведённая Мастером раньше обновления
      await put('openai', 'gpt-6.2-sol', 2); // строка набора, изменённая Мастером
      // Мастер поправил одно поле, остальные — как пришли.
      const luna = find(await prices.list(), 'gpt-6-luna') as LlmPrice;
      expect(await prices.put(master, { ...values(luna), cachedInput: 11_000 })).toMatchObject({ ok: true });
      expect(await prices.remove(master, 'openai', 'gpt-6-sol')).toMatchObject({ ok: true }); // удалённая Мастером
      before = await prices.list();
    } finally {
      await was.close();
    }

    const now = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    try {
      expect(await now.migrate()).toContain(MIGRATION);
      after = await now.openLlmPrices(memoryJournal()).list();
    } finally {
      await now.close();
    }
  }, 120_000);

  afterAll(async () => {
    await rm(old, { recursive: true, force: true });
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  it('недостающие модели появились', () => {
    expect(find(before, 'claude-sonnet-5-6')).toBeUndefined();
    expect(find(after, 'claude-sonnet-5-6')).toMatchObject({ input: 2_000_000, output: 10_000_000, cachedInput: 100_000, cacheWrite: 2_500_000, tierThreshold: null });
    expect(find(after, 'gemini-4-carbon')).toMatchObject({ provider: 'google', input: 4_000_000, output: 20_000_000, cachedInput: 200_000 });
    expect(find(after, 'chat-latest')).toMatchObject({ provider: 'openai', input: 5_000_000, output: 30_000_000 });
  });

  it('нетронутые строки поправлены: запись в кеш у OpenAI, gemini-2.5-pro — по цене 3.8 Flash без порога', () => {
    expect(find(after, 'gpt-6.3-astra')).toMatchObject({ ...values(find(before, 'gpt-6.3-astra') as LlmPrice), cacheWrite: 10_000_000, tierCacheWrite: 20_000_000 });
    expect(values(find(after, 'gemini-2.5-pro') as LlmPrice)).toEqual({ ...values(find(after, 'gemini-3.8-flash') as LlmPrice), model: 'gemini-2.5-pro' });
    const cacheWrites = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
    for (const m of cacheWrites) {
      const p = find(after, m) as LlmPrice;
      expect([p.cacheWrite, p.tierCacheWrite], m).toEqual([p.input * 1.25, (p.tierInput ?? 0) * 1.25]);
    }
    // Остальное не сдвинулось.
    const touched = new Set([...cacheWrites, 'gemini-2.5-pro']);
    for (const p of before) if (!touched.has(p.model)) expect(find(after, p.model), p.model).toEqual(p);
  });

  it('цены Мастера не затёрты, удалённая им модель не вернулась', () => {
    expect(find(after, 'claude-opus-5-6')).toEqual(find(before, 'claude-opus-5-6'));
    expect(find(after, 'claude-opus-5-6')).toMatchObject({ input: 1, output: 7 });
    expect(find(after, 'gpt-6.2-sol')).toMatchObject({ input: 2, output: 7, cacheWrite: null });
    expect(find(after, 'gpt-6-luna')).toMatchObject({ cachedInput: 11_000, cacheWrite: null, tierCacheWrite: null });
    expect(find(after, 'gpt-6-sol')).toBeUndefined();
  });
});
