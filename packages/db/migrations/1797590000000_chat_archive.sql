-- Up Migration
-- Архив чатов (карточка 6.118; Т05.03; договор #553 8077941611, раздел 3): читать можно, писать нельзя, срока нет. NULL — чат обычный.
ALTER TABLE "chat" ADD COLUMN "archivedAt" timestamptz;
