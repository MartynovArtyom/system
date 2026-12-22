-- Up Migration
-- Запрос доступа к вещи и выданные по запросу доступы (карточка 5.5; Т11.23, Т11.24, Т11.27, Т11.29–Т11.36;
-- договор #253 7945444432, принят 7945596812).
CREATE TABLE "access_request" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  "thingId" uuid NOT NULL REFERENCES "thing" ("id") ON DELETE CASCADE,
  "requesterId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  -- Название на момент запроса: просивший не узнаёт новое название вещи, которая ему закрыта.
  "title" text NOT NULL,
  "state" text NOT NULL DEFAULT 'open' CHECK ("state" IN ('open', 'granted', 'denied')),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "decidedAt" timestamptz NULL,
  "decidedById" uuid NULL REFERENCES "user" ("id") ON DELETE SET NULL,
  CHECK (("state" = 'open') = ("decidedAt" IS NULL)),
  CHECK ("state" <> 'open' OR "decidedById" IS NULL)
);
-- Один открытый запрос на человека и вещь.
CREATE UNIQUE INDEX "access_request_open_idx" ON "access_request" ("thingId", "requesterId") WHERE "state" = 'open';
CREATE INDEX "access_request_requester_idx" ON "access_request" ("requesterId", "createdAt" DESC);
CREATE INDEX "access_request_created_idx" ON "access_request" ("createdAt" DESC, "id" DESC);

-- requestId — доступ выдан по запросу; пусто — вещью поделились. grantedById — кто дал (у прежних строк неизвестно).
ALTER TABLE "thing_access"
  ADD COLUMN "requestId" uuid NULL REFERENCES "access_request" ("id") ON DELETE SET NULL,
  ADD COLUMN "grantedById" uuid NULL REFERENCES "user" ("id") ON DELETE SET NULL;
