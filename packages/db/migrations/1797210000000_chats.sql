-- Up Migration
-- Агенты, чаты и сообщения (карточка 3.1; Т05.03, Т05.05, Т08.22, Т11.04; ADR Р1, Р6, Р7; схема — #183).
-- Агент и чат — вещи (thing, kind agent и chat): id их строк равен thing.id, видимость и доступ — по правилу вещей
-- (packages/db/src/things.ts, opens). Личный чат — thing.personalOrigin: его открывает только владелец, не Мастер.
-- Содержимое сообщения — JSON частей в формате Системы (версия в formatVersion); у личного чата только шифротекст
-- ключом личного владельца (sealed), открытого текста в базе нет. Служебные столбцы (роль, состояние, поставщик,
-- модель, расход) лежат открыто: они нужны учёту трат и экрану, когда хранилище заперто.

CREATE TABLE "agent" (
  "id" uuid NOT NULL PRIMARY KEY REFERENCES "thing" ("id") ON DELETE RESTRICT,
  "ownerId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE RESTRICT,
  -- Подключение к модели (карточка 3.2 добавит внешний ключ) и модель; пусто — умолчание человека (3.6, 3.7).
  "connectionId" uuid,
  "model" text CHECK ("model" IS NULL OR length("model") BETWEEN 1 AND 200),
  "isDefault" boolean NOT NULL DEFAULT false,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX "agent_owner_idx" ON "agent" ("ownerId");
-- Один агент по умолчанию на человека.
CREATE UNIQUE INDEX "agent_default_idx" ON "agent" ("ownerId") WHERE "isDefault";

CREATE TABLE "chat" (
  "id" uuid NOT NULL PRIMARY KEY REFERENCES "thing" ("id") ON DELETE RESTRICT,
  "ownerId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE RESTRICT,
  "agentId" uuid NOT NULL REFERENCES "agent" ("id") ON DELETE RESTRICT,
  "personal" boolean NOT NULL DEFAULT true,
  "connectionId" uuid,
  "model" text CHECK ("model" IS NULL OR length("model") BETWEEN 1 AND 200),
  -- Название личного чата — шифротекст ключом владельца; у неличного название в thing.title.
  "titleSealed" bytea,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "lastMessageAt" timestamptz,
  CHECK ("personal" OR "titleSealed" IS NULL)
);
CREATE INDEX "chat_owner_idx" ON "chat" ("ownerId", "lastMessageAt" DESC NULLS LAST);
CREATE INDEX "chat_agent_idx" ON "chat" ("agentId");

CREATE TABLE "chat_message" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  "seq" bigint NOT NULL CHECK ("seq" > 0),
  "role" text NOT NULL CHECK ("role" IN ('person', 'agent', 'system', 'tool')),
  "authorId" uuid REFERENCES "user" ("id") ON DELETE RESTRICT,
  "status" text NOT NULL CHECK ("status" IN ('streaming', 'done', 'stopped', 'error')),
  "errorReason" text CHECK ("errorReason" ~ '^[a-z][a-z0-9-]{0,63}$'),
  "connectionId" uuid,
  "provider" text CHECK ("provider" IS NULL OR "provider" ~ '^[a-z][a-z0-9-]{0,63}$'),
  "model" text CHECK ("model" IS NULL OR length("model") BETWEEN 1 AND 200),
  "inputUnits" bigint CHECK ("inputUnits" IS NULL OR "inputUnits" >= 0),
  "outputUnits" bigint CHECK ("outputUnits" IS NULL OR "outputUnits" >= 0),
  "usageExtra" jsonb,
  "formatVersion" smallint NOT NULL CHECK ("formatVersion" >= 1),
  -- Ровно одно: шифротекст (личный чат) или части открыто (неличный).
  "sealed" bytea,
  "parts" jsonb,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  CHECK (("sealed" IS NULL) <> ("parts" IS NULL)),
  CHECK (("status" = 'error') = ("errorReason" IS NOT NULL)),
  CHECK ("role" = 'person' OR "authorId" IS NULL),
  UNIQUE ("chatId", "seq")
);
