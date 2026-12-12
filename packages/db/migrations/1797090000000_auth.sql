-- Up Migration
-- Вход по почте и паролю, установщик, запасной код Мастера (карточка 1.3; Т03.01, Т03.05–Т03.08).
-- Таблицы "user", "session", "account", "verification" — схема Better Auth 1.7 (как её выдаёт
-- getMigrations из better-auth/db/migration для входа по почте и паролю, с generateId: 'uuid').
-- Их ведёт Better Auth. Идентификаторы записей — UUID (правило тимлида в #31).
CREATE TABLE "user" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL,
  "image" text,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE "session" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  "token" text NOT NULL UNIQUE,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz NOT NULL,
  "ipAddress" text,
  "userAgent" text,
  "userId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
);

CREATE TABLE "account" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope" text,
  "password" text,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz NOT NULL
);

CREATE TABLE "verification" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "identifier" text NOT NULL,
  "value" text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE INDEX "session_userId_idx" ON "session" ("userId");
CREATE INDEX "account_userId_idx" ON "account" ("userId");
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");

-- Установка: одна строка на Систему. Есть строка — первый Мастер создан, установщик закрыт (Т03.08).
-- Роли и права приходят позже (этап 10); до того Мастер — тот, кого создал установщик.
CREATE TABLE "installation" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "single" boolean DEFAULT true NOT NULL UNIQUE CHECK ("single"),
  "masterUserId" uuid NOT NULL REFERENCES "user" ("id"),
  "installedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- Запасной код восстановления доступа Мастера (Т03.05, Т03.06): только хеш SHA-256, сам код не хранится.
-- Действующий код один на человека; использованный заменяется новым.
CREATE TABLE "recovery_code" (
  "userId" uuid NOT NULL PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  "codeHash" text NOT NULL,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- Ключ подписи сессий: создаётся самой Системой при первом старте и живёт только в её базе
-- (не в репозитории и не в файлах окружения).
CREATE TABLE "system_secret" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "name" text NOT NULL UNIQUE,
  "value" text NOT NULL,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);
