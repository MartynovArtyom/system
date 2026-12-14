-- Up Migration
-- Приглашения и почтовый сервис (карточка 1.4; Т03.04, Т03.07, Т03.09, Т03.13, Т01.13–Т01.15).
-- Идентификаторы записей — UUID (правило тимлида).

-- Приглашение: одноразовая ссылка, в базе только хеш её кода (SHA-256), срок жизни 7 дней.
-- Повторное приглашение на тот же адрес гасит прежнее ("revokedAt"); использованное — "usedAt" и "userId".
CREATE TABLE "invitation" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "email" text NOT NULL,
  "tokenHash" text NOT NULL UNIQUE,
  "invitedBy" uuid NOT NULL REFERENCES "user" ("id"),
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "usedAt" timestamptz,
  "revokedAt" timestamptz,
  "userId" uuid REFERENCES "user" ("id")
);
CREATE INDEX "invitation_email_open_idx" ON "invitation" ("email") WHERE "usedAt" IS NULL AND "revokedAt" IS NULL;

-- Почтовый сервис (Э84 «Сторонние сервисы» → «Почтовый сервис»): обычный SMTP, одна строка на Систему.
-- Ключ здесь не хранится: он за швом секретов, в "system_secret" под именем mail.key (как ключ входа в 1.3).
-- "ca" — сертификат сервера (PEM), необязательный: задан — сервер проверяется только по нему (решение тимлида в #39).
CREATE TABLE "mail_settings" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "single" boolean DEFAULT true NOT NULL UNIQUE CHECK ("single"),
  "host" text NOT NULL,
  "port" integer NOT NULL CHECK ("port" BETWEEN 1 AND 65535),
  "user" text NOT NULL DEFAULT '',
  "from" text NOT NULL,
  "ca" text NOT NULL DEFAULT '',
  "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);
