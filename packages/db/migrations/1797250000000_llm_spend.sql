-- Up Migration
-- Учёт расхода, таблица цен и лимит трат на подключение (карточка 3.9; Т02.32–Т02.38, Т02.40; договор #214 7919982824,
-- принят 7919994229). Деньги — целые микродоллары (µUSD = 10^-6 USD); цена — µUSD за 1 000 000 единиц поставщика.

-- Таблица цен (Т02.40): приходит с коробкой, правит Мастер (право «Система»). Пустые cachedInput/cacheWrite — по
-- input; tier* — цены выше порога длинного запроса (вход ответа целиком > tierThreshold), задаются вместе с порогом.
CREATE TABLE "llm_price" (
  "provider" text NOT NULL CHECK ("provider" IN ('anthropic', 'openai', 'google', 'openai-compatible')),
  "model" text NOT NULL CHECK (char_length("model") BETWEEN 1 AND 200),
  "input" bigint NOT NULL CHECK ("input" >= 0),
  "output" bigint NOT NULL CHECK ("output" >= 0),
  "cachedInput" bigint NULL CHECK ("cachedInput" >= 0),
  "cacheWrite" bigint NULL CHECK ("cacheWrite" >= 0),
  "tierThreshold" bigint NULL CHECK ("tierThreshold" >= 1),
  "tierInput" bigint NULL CHECK ("tierInput" >= 0),
  "tierOutput" bigint NULL CHECK ("tierOutput" >= 0),
  "tierCachedInput" bigint NULL CHECK ("tierCachedInput" >= 0),
  "tierCacheWrite" bigint NULL CHECK ("tierCacheWrite" >= 0),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("provider", "model"),
  CHECK (("tierThreshold" IS NULL) = ("tierInput" IS NULL) AND ("tierThreshold" IS NULL) = ("tierOutput" IS NULL)),
  CHECK ("tierThreshold" IS NOT NULL OR ("tierCachedInput" IS NULL AND "tierCacheWrite" IS NULL))
);

-- Набор коробки: цены со страниц поставщиков на 21.12.2026 (OpenAI — Standard, Google — Paid tier Standard).
-- «Совместимый» цен в коробке не получает: модели у каждого сервера свои.
INSERT INTO "llm_price" ("provider", "model", "input", "output", "cachedInput", "cacheWrite",
  "tierThreshold", "tierInput", "tierOutput", "tierCachedInput", "tierCacheWrite") VALUES
  -- https://platform.claude.com/docs/en/about-claude/pricing (прочитано 21.12.2026)
  ('anthropic', 'claude-fable-5-2', 8000000, 40000000, 200000, 10000000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-opus-5-5', 4000000, 20000000, 200000, 5000000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-sonnet-5-5', 2000000, 10000000, 100000, 2500000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-haiku-5-5', 100000, 500000, 10000, 125000, 100000, 500000, 2500000, 50000, 625000),
  ('anthropic', 'claude-opus-5', 5000000, 25000000, 500000, 6250000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-sonnet-5', 2000000, 10000000, 200000, 2500000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-opus-4-8', 5000000, 25000000, 500000, 6250000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-opus-4-7', 5000000, 25000000, 500000, 6250000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-opus-4-6', 5000000, 25000000, 500000, 6250000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-sonnet-4-6', 3000000, 15000000, 300000, 3750000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-haiku-4-5', 1000000, 5000000, 100000, 1250000, NULL, NULL, NULL, NULL, NULL),
  ('anthropic', 'claude-haiku-4-5-20251001', 1000000, 5000000, 100000, 1250000, NULL, NULL, NULL, NULL, NULL),
  -- https://developers.openai.com/api/docs/pricing (прочитано 21.12.2026)
  ('openai', 'gpt-6.3-astra', 8000000, 40000000, 400000, NULL, 272000, 16000000, 60000000, 800000, NULL),
  ('openai', 'gpt-6.2-sol', 2000000, 10000000, 100000, NULL, 272000, 4000000, 15000000, 200000, NULL),
  ('openai', 'gpt-6.1-terra', 1000000, 5000000, 50000, NULL, 272000, 2000000, 7500000, 100000, NULL),
  ('openai', 'gpt-6-luna', 100000, 500000, 10000, NULL, 272000, 200000, 750000, 20000, NULL),
  ('openai', 'gpt-6.2-astra', 8000000, 40000000, 400000, NULL, 272000, 16000000, 60000000, 800000, NULL),
  ('openai', 'gpt-6-astra', 10000000, 50000000, 1000000, NULL, 272000, 20000000, 75000000, 2000000, NULL),
  ('openai', 'gpt-6.1-sol', 2000000, 10000000, 100000, NULL, 272000, 4000000, 15000000, 200000, NULL),
  ('openai', 'gpt-6-sol', 2000000, 10000000, 200000, NULL, 272000, 4000000, 15000000, 400000, NULL),
  ('openai', 'gpt-5.6-sol', 5000000, 30000000, 500000, NULL, 272000, 10000000, 45000000, 1000000, NULL),
  ('openai', 'gpt-5.6-terra', 2000000, 12000000, 200000, NULL, 272000, 4000000, 18000000, 400000, NULL),
  ('openai', 'gpt-5.6-luna', 200000, 1200000, 20000, NULL, 272000, 400000, 1800000, 40000, NULL),
  ('openai', 'gpt-5.5', 5000000, 30000000, 500000, NULL, 272000, 10000000, 45000000, 1000000, NULL),
  ('openai', 'gpt-5.5-pro', 30000000, 180000000, NULL, NULL, 272000, 60000000, 270000000, NULL, NULL),
  ('openai', 'gpt-5.4', 2500000, 15000000, 250000, NULL, 272000, 5000000, 22500000, 500000, NULL),
  ('openai', 'gpt-5.4-pro', 30000000, 180000000, NULL, NULL, 272000, 60000000, 270000000, NULL, NULL),
  ('openai', 'gpt-5.4-mini', 750000, 4500000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-5.4-nano', 200000, 1250000, 20000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-5.2', 1750000, 14000000, 175000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-5.2-pro', 21000000, 168000000, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-5.1', 1250000, 10000000, 125000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-4.1', 2000000, 8000000, 500000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-4.1-mini', 400000, 1600000, 100000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-4o', 2500000, 10000000, 1250000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('openai', 'gpt-4o-mini', 150000, 600000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  -- https://ai.google.dev/gemini-api/docs/pricing (прочитано 21.12.2026)
  ('google', 'gemini-4-argon', 4000000, 20000000, 200000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-3.8-flash', 750000, 3750000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-3.6-flash', 750000, 3750000, 75000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-3.5-flash-lite', 300000, 2500000, 30000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-3.1-flash-lite', 250000, 1500000, 25000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-3.1-pro-preview', 2000000, 12000000, 200000, NULL, 200000, 4000000, 18000000, 400000, NULL),
  ('google', 'gemini-3-flash-preview', 500000, 3000000, 50000, NULL, NULL, NULL, NULL, NULL, NULL),
  ('google', 'gemini-2.5-pro', 1250000, 10000000, 125000, NULL, 200000, 2500000, 15000000, 250000, NULL);

-- Лимит трат на подключение (Т02.32, Т02.35, Т02.36): пусто — лимита нет; период — день или месяц (UTC).
ALTER TABLE "llm_connection"
  ADD COLUMN "limitAmount" bigint NULL CHECK ("limitAmount" IS NULL OR "limitAmount" BETWEEN 1 AND 1000000000000),
  ADD COLUMN "limitPeriod" text NOT NULL DEFAULT 'month' CHECK ("limitPeriod" IN ('day', 'month'));

-- Учёт расхода: одна строка — один запрос к модели. Цена на момент запроса — снимком в "price". Удалённое
-- подключение уносит свой учёт; удалённое сообщение оставляет строку без ссылки.
CREATE TABLE "llm_spend" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "ownerId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "connectionId" uuid NOT NULL REFERENCES "llm_connection" ("id") ON DELETE CASCADE,
  "messageId" uuid NULL REFERENCES "chat_message" ("id") ON DELETE SET NULL,
  "provider" text NOT NULL,
  "model" text NOT NULL,
  "inputUnits" bigint NOT NULL CHECK ("inputUnits" >= 0),
  "cachedUnits" bigint NOT NULL CHECK ("cachedUnits" >= 0),
  "cacheWriteUnits" bigint NOT NULL CHECK ("cacheWriteUnits" >= 0),
  "outputUnits" bigint NOT NULL CHECK ("outputUnits" >= 0),
  "price" jsonb NULL,
  "amount" bigint NOT NULL CHECK ("amount" >= 0),
  "estimated" boolean NOT NULL DEFAULT false,
  "at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX "llm_spend_connection_at" ON "llm_spend" ("connectionId", "at");
