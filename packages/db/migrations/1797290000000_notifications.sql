-- Up Migration
-- Уведомления и непрочитанное (карточка 4.1; Т14.01–Т14.04, Т14.06, Т02.14; договор #245 7944319771, принят 7944334934).
-- Системная вещь (агент уведомлений и его чат): видит только сам человек, через адреса вещей не отдаётся никому.
ALTER TABLE "thing" ADD COLUMN "system" boolean NOT NULL DEFAULT false;
ALTER TABLE "agent" ADD COLUMN "system" text CHECK ("system" IS NULL OR "system" = 'notifications');
CREATE UNIQUE INDEX "agent_system_idx" ON "agent" ("ownerId", "system") WHERE "system" IS NOT NULL;

-- Событие сообщения: { code, params } — код и данные, фразу на языке человека собирает экран (как в журнале).
ALTER TABLE "chat_message" ADD COLUMN "event" jsonb
  CHECK ("event" IS NULL OR (jsonb_typeof("event") = 'object' AND "event" ? 'code' AND "role" IN ('agent', 'system')));

-- «Прочитано до» на пару человек — чат. Единственный источник «прочитано» и для чатов, и для уведомлений.
CREATE TABLE "chat_read" (
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "seq" bigint NOT NULL CHECK ("seq" >= 0),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("chatId", "personId")
);
-- Всё, что было до обновления, считается прочитанным.
INSERT INTO "chat_read" ("chatId", "personId", "seq")
  SELECT c."id", c."ownerId", max(m."seq") FROM "chat" c JOIN "chat_message" m ON m."chatId" = c."id" GROUP BY c."id", c."ownerId";

-- Уведомление: ссылка на сообщение (второй копии нет, Т14.03); данные события лежат в самом сообщении.
CREATE TABLE "notification" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "recipientId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "kind" text NOT NULL CHECK ("kind" IN ('answer', 'system')),
  "code" text NOT NULL CHECK ("code" ~ '^[a-z][a-z0-9.-]{0,63}$'),
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  "messageId" uuid NOT NULL UNIQUE REFERENCES "chat_message" ("id") ON DELETE CASCADE,
  "dedupeKey" text,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX "notification_recipient_idx" ON "notification" ("recipientId", "createdAt" DESC, "id" DESC);
CREATE INDEX "notification_chat_idx" ON "notification" ("chatId");
CREATE INDEX "notification_dedupe_idx" ON "notification" ("recipientId", "dedupeKey", "createdAt" DESC) WHERE "dedupeKey" IS NOT NULL;
