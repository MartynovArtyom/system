-- Up Migration
-- Узел задачи в чате (карточка 6.43; Т07.22–Т07.29; договор #315 7980874309, решения 7980895738 и 7980951000).
-- Одна строка — одна задача чата вместе с пунктами плана: пункты меняются разом с задачей и под одной версией. Содержимое
-- — JSON в формате formatVersion; у личного чата только шифротекст ключом личного владельца (sealed), как у сообщений
-- (3.1) и пересказа (3.13). Номер, статус задачи и версия открыты. Удаляется вместе с чатом.

CREATE TABLE "chat_task" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  -- Номер задачи в чате, с 1: по нему её называют модель и человек.
  "number" integer NOT NULL CHECK ("number" >= 1),
  "status" text NOT NULL CHECK ("status" IN ('filling', 'asked', 'awaiting-ok', 'working', 'done')),
  -- Растёт с каждой записью; запись по устаревшей версии отклоняется.
  "version" integer NOT NULL DEFAULT 1 CHECK ("version" >= 1),
  "formatVersion" smallint NOT NULL CHECK ("formatVersion" >= 1),
  "sealed" bytea,
  "content" jsonb,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CHECK (("sealed" IS NULL) <> ("content" IS NULL)),
  UNIQUE ("chatId", "number")
);
