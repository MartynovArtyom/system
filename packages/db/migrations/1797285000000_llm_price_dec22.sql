-- Up Migration
-- Таблица цен: нынешние модели поставщиков (карточка 3.26, #258; Т02.40). Цены — со страниц поставщиков на 22.12.2026,
-- µUSD за 1 000 000 единиц (OpenAI — Standard, Google — Paid tier Standard).

-- Недостающие модели. Строку с такой моделью Мастер мог уже завести сам — его цена остаётся.
INSERT INTO "llm_price" ("provider", "model", "input", "output", "cachedInput", "cacheWrite",
  "tierThreshold", "tierInput", "tierOutput", "tierCachedInput", "tierCacheWrite") VALUES
  -- https://platform.claude.com/docs/en/about-claude/pricing (запись в кеш — на 5 минут, как запрашивает Система)
  ('anthropic', 'claude-opus-5-6', 4000000, 20000000, 200000, 5000000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-sonnet-5-6', 2000000, 10000000, 100000, 2500000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-mythos-5-2', 8000000, 40000000, 200000, 10000000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-fable-5-1', 10000000, 50000000, 250000, 12500000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-mythos-5-1', 10000000, 50000000, 250000, 12500000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-fable-5', 10000000, 50000000, 1000000, 12500000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-mythos-5', 10000000, 50000000, 1000000, 12500000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-opus-4-5', 5000000, 25000000, 500000, 6250000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-opus-4-5-20251101', 5000000, 25000000, 500000, 6250000, NULL, NULL, NULL, NULL, NULL),
  -- https://developers.openai.com/api/docs/models/chat-latest
  ('openai', 'chat-latest', 5000000, 30000000, 500000, NULL, NULL, NULL, NULL, NULL, NULL),
  -- https://ai.google.dev/gemini-api/docs/pricing
  ('google', 'gemini-4-carbon', 4000000, 20000000, 200000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-4-neon', 3000000, 15000000, 150000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-helium', 1500000, 7500000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-4-hydrogen', 1500000, 7500000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-3.1-pro-preview-customtools', 2000000, 12000000, 200000, NULL, 200000, 4000000, 18000000, 400000, NULL),
  ('google', 'gemini-2.5-flash-lite', 100000, 400000, 10000, NULL, NULL, NULL, NULL, NULL, NULL),
  -- Прежние имена, которые Google сам переводит на новую модель (https://ai.google.dev/gemini-api/docs/deprecations):
  -- 3.7-flash → 3.8-flash, 3.5-flash → 3.6-flash, 2.5-flash → 3.5-flash-lite; цена — новой модели.
  ('google', 'gemini-3.7-flash', 750000, 3750000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-3.5-flash', 750000, 3750000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-2.5-flash', 300000, 2500000, 30000, NULL, NULL, NULL, NULL, NULL, NULL)
ON CONFLICT ("provider", "model") DO NOTHING;

-- Поправки к набору 3.9. Меняется только строка, в которой все цены до сих пор ровно те, что пришли с коробкой:
-- изменённую Мастером не трогаем, удалённую им не возвращаем.
-- OpenAI: на страницах моделей есть цена записи в кеш (1,25 от входа), в наборе 3.9 её не было.
INSERT INTO "llm_price" ("provider", "model", "input", "output", "cachedInput", "cacheWrite",
  "tierThreshold", "tierInput", "tierOutput", "tierCachedInput", "tierCacheWrite")
SELECT p."provider", p."model", p."input", p."output", p."cachedInput", box."cacheWrite",
  p."tierThreshold", p."tierInput", p."tierOutput", p."tierCachedInput", box."tierCacheWrite"
FROM (VALUES
  -- модель, вход, выход, из кеша; то же выше порога 272 000; новое: запись в кеш, запись выше порога
  ('gpt-6.3-astra', 8000000, 40000000, 400000, 16000000, 60000000, 800000, 10000000, 20000000),
  ('gpt-6.2-astra', 8000000, 40000000, 400000, 16000000, 60000000, 800000, 10000000, 20000000),
  ('gpt-6.2-sol', 2000000, 10000000, 100000, 4000000, 15000000, 200000, 2500000, 5000000),
  ('gpt-6.1-terra', 1000000, 5000000, 50000, 2000000, 7500000, 100000, 1250000, 2500000),
  ('gpt-6-luna', 100000, 500000, 10000, 200000, 750000, 20000, 125000, 250000),
  ('gpt-6-astra', 10000000, 50000000, 1000000, 20000000, 75000000, 2000000, 12500000, 25000000),
  ('gpt-6.1-sol', 2000000, 10000000, 100000, 4000000, 15000000, 200000, 2500000, 5000000),
  ('gpt-6-sol', 2000000, 10000000, 200000, 4000000, 15000000, 400000, 2500000, 5000000),
  ('gpt-5.6-sol', 5000000, 30000000, 500000, 10000000, 45000000, 1000000, 6250000, 12500000),
  ('gpt-5.6-terra', 2000000, 12000000, 200000, 4000000, 18000000, 400000, 2500000, 5000000),
  ('gpt-5.6-luna', 200000, 1200000, 20000, 400000, 1800000, 40000, 250000, 500000)
) AS box("model", "input", "output", "cachedInput", "tierInput", "tierOutput", "tierCachedInput", "cacheWrite", "tierCacheWrite")
JOIN "llm_price" p ON p."provider" = 'openai' AND p."model" = box."model"
  AND p."input" = box."input" AND p."output" = box."output" AND p."cachedInput" = box."cachedInput" AND p."cacheWrite" IS NULL
  AND p."tierThreshold" = 272000 AND p."tierInput" = box."tierInput" AND p."tierOutput" = box."tierOutput"
  AND p."tierCachedInput" = box."tierCachedInput" AND p."tierCacheWrite" IS NULL
ON CONFLICT ("provider", "model") DO UPDATE
  SET "cacheWrite" = EXCLUDED."cacheWrite", "tierCacheWrite" = EXCLUDED."tierCacheWrite", "updatedAt" = now();

-- Google: gemini-2.5-pro с 01.12.2026 переводится на gemini-3.8-flash и считается по его цене, порога у неё нет.
INSERT INTO "llm_price" ("provider", "model", "input", "output", "cachedInput")
SELECT p."provider", p."model", 750000, 3750000, 75000 FROM "llm_price" p
WHERE p."provider" = 'google' AND p."model" = 'gemini-2.5-pro'
  AND p."input" = 1250000 AND p."output" = 10000000 AND p."cachedInput" = 125000 AND p."cacheWrite" IS NULL
  AND p."tierThreshold" = 200000 AND p."tierInput" = 2500000 AND p."tierOutput" = 15000000
  AND p."tierCachedInput" = 250000 AND p."tierCacheWrite" IS NULL
ON CONFLICT ("provider", "model") DO UPDATE
  SET "input" = EXCLUDED."input", "output" = EXCLUDED."output", "cachedInput" = EXCLUDED."cachedInput",
      "tierThreshold" = NULL, "tierInput" = NULL, "tierOutput" = NULL, "tierCachedInput" = NULL, "updatedAt" = now();
