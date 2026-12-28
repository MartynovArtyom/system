-- Up Migration
-- «Агент помнит о личных чатах только факт» (карточка 5.37, Т05.44): выбор человека. Строки нет — не выбирал, действует line.
CREATE TABLE "agent_memory_setting" (
  "personId" uuid NOT NULL PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  -- line — название и строка о чате, fact — только дата.
  "personalChats" text NOT NULL CHECK ("personalChats" IN ('line', 'fact')),
  "updatedAt" timestamptz DEFAULT now() NOT NULL
);
