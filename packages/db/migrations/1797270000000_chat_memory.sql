-- Up Migration
-- Пересказ старой части чата (карточка 3.13; Т05.06, Т05.26, Т07.09; договор #222 7926545440 с правками 7926566815).
-- Одна строка на чат: новый пересказ заменяет прежний. Удаляется вместе с чатом. Пересказ личного чата — только
-- шифротекст ключом личного владельца (sealed), как сообщения (3.1); у неличного — открытый текст.

CREATE TABLE "chat_summary" (
  "chatId" uuid NOT NULL PRIMARY KEY REFERENCES "chat" ("id") ON DELETE CASCADE,
  -- Последнее сообщение (seq), вошедшее в пересказ.
  "uptoSeq" integer NOT NULL CHECK ("uptoSeq" >= 1),
  "formatVersion" integer NOT NULL CHECK ("formatVersion" = 1),
  "sealed" bytea,
  "text" text CHECK ("text" IS NULL OR length("text") BETWEEN 1 AND 20000),
  -- Кто пересказал: подключение и модель чата в момент пересказа.
  "connectionId" uuid,
  "provider" text,
  "model" text CHECK ("model" IS NULL OR length("model") BETWEEN 1 AND 200),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CHECK (("sealed" IS NULL) <> ("text" IS NULL))
);
