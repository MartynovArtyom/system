-- Up Migration
-- Подключения к моделям (карточка 3.2; Т02.01, Т02.02, Т02.19): у человека сколько угодно своих подключений.
-- Ключ поставщика открытым текстом здесь не лежит: "keySealed" — шифротекст хранилища ключей, ключом личного
-- владельца (как личное, 2.4). Для показа хранятся только последние 4 знака ключа.
-- Внешний ключ agent/chat."connectionId" → "llm_connection" ставится здесь: 3.1 слита раньше (решение #184 7904661358).
-- Удалённое подключение снимается с агента и чата (SET NULL). У сообщения "connectionId" — история «кто ответил»:
-- без внешнего ключа, поставщик и модель в сообщении остаются.
CREATE TABLE "llm_connection" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "ownerId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "provider" text NOT NULL CHECK ("provider" IN ('anthropic', 'openai', 'google', 'openai-compatible')),
  "name" text NOT NULL CHECK (char_length("name") BETWEEN 1 AND 100),
  "baseUrl" text NULL CHECK ("baseUrl" IS NULL OR char_length("baseUrl") <= 2000),
  "keySealed" bytea NOT NULL,
  "keyLast4" text NOT NULL CHECK (char_length("keyLast4") <= 4),
  "defaultModel" text NULL CHECK ("defaultModel" IS NULL OR char_length("defaultModel") BETWEEN 1 AND 200),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  -- Адрес есть ровно у «совместимого» поставщика.
  CHECK (("provider" = 'openai-compatible') = ("baseUrl" IS NOT NULL))
);
CREATE INDEX "llm_connection_owner" ON "llm_connection" ("ownerId", "createdAt" DESC, "id");
ALTER TABLE "agent" ADD CONSTRAINT "agent_connection_fk" FOREIGN KEY ("connectionId") REFERENCES "llm_connection" ("id") ON DELETE SET NULL;
ALTER TABLE "chat" ADD CONSTRAINT "chat_connection_fk" FOREIGN KEY ("connectionId") REFERENCES "llm_connection" ("id") ON DELETE SET NULL;
