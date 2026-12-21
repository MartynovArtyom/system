-- Up Migration
-- Основная и вторая модель человека (карточка 3.6; Т02.21, Т02.30): у подключения роль main, secondary или нет роли.
-- Основная ровно одна, если подключения есть; вторая — не больше одной. Ровно одну держат частичные уникальные
-- индексы; кто становится основной при удалении — решает шов в той же транзакции.
ALTER TABLE "llm_connection"
  ADD COLUMN "role" text NULL CHECK ("role" IS NULL OR "role" IN ('main', 'secondary'));

CREATE UNIQUE INDEX "llm_connection_one_main" ON "llm_connection" ("ownerId") WHERE "role" = 'main';
CREATE UNIQUE INDEX "llm_connection_one_secondary" ON "llm_connection" ("ownerId") WHERE "role" = 'secondary';

-- Подключения, заведённые до 3.6: основной становится самое раннее у каждого человека.
UPDATE "llm_connection" c SET "role" = 'main'
WHERE c."id" = (
  SELECT f."id" FROM "llm_connection" f WHERE f."ownerId" = c."ownerId" ORDER BY f."createdAt", f."id" LIMIT 1
);

