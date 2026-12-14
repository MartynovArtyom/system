-- Up Migration
-- Вещи, категории, доступ и роли ↔ категории (карточка 2.1; Т16.24, Т16.25, Т16.31, Т16.34, Т16.38, Т16.39, Т11.20).
-- «Кто видит» решает одна функция шва (packages/db/src/things.ts), не интерфейс (Т11.03).
-- Идентификаторы записей — UUID (правило тимлида в #31). После установки таблицы пусты (Т01.01).

-- Категория: закрытый список Мастера, вложенная (parentId).
CREATE TABLE "category" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "name" text NOT NULL CHECK (length(btrim("name")) BETWEEN 1 AND 200),
  "parentId" uuid REFERENCES "category" ("id") ON DELETE RESTRICT,
  "createdAt" timestamptz DEFAULT now() NOT NULL,
  CHECK ("parentId" IS NULL OR "parentId" <> "id")
);
CREATE INDEX "category_parent_idx" ON "category" ("parentId");

-- Вещь: общая запись для всего, что лежит в базе. Тип и подтип ставит Система (Т16.34).
-- personalOrigin («личное по происхождению», Т16.24) ставит только Система, из запроса не принимается.
-- projectId есть, но до проектов (этап 9) всегда пусто.
CREATE TABLE "thing" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "kind" text NOT NULL CHECK ("kind" IN ('record', 'file', 'chat', 'project', 'process', 'skill', 'artifact', 'agent')),
  "title" text NOT NULL CHECK (length(btrim("title")) BETWEEN 1 AND 300),
  "authorId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE RESTRICT,
  "type" text NOT NULL,
  "subtype" text,
  "visibility" text NOT NULL DEFAULT 'hidden' CHECK ("visibility" IN ('personal', 'public', 'hidden')),
  "personalOrigin" boolean NOT NULL DEFAULT false,
  "projectId" uuid,
  "createdAt" timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX "thing_author_idx" ON "thing" ("authorId");

-- Вещь ↔ категории: много ко многим (Т16.25).
CREATE TABLE "thing_category" (
  "thingId" uuid NOT NULL REFERENCES "thing" ("id") ON DELETE CASCADE,
  "categoryId" uuid NOT NULL REFERENCES "category" ("id") ON DELETE RESTRICT,
  PRIMARY KEY ("thingId", "categoryId")
);
CREATE INDEX "thing_category_category_idx" ON "thing_category" ("categoryId");

-- Доступ: с человеком поделились вещью.
CREATE TABLE "thing_access" (
  "thingId" uuid NOT NULL REFERENCES "thing" ("id") ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "grantedAt" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("thingId", "userId")
);
CREATE INDEX "thing_access_user_idx" ON "thing_access" ("userId");

-- Роли и их категории (Т16.31). Экрана и адресов на этапе 2 нет (этап 5); участвуют в правиле «кто видит».
CREATE TABLE "role" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "name" text NOT NULL CHECK (length(btrim("name")) BETWEEN 1 AND 200),
  "createdAt" timestamptz DEFAULT now() NOT NULL
);
CREATE TABLE "person_role" (
  "userId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "roleId" uuid NOT NULL REFERENCES "role" ("id") ON DELETE CASCADE,
  PRIMARY KEY ("userId", "roleId")
);
CREATE INDEX "person_role_role_idx" ON "person_role" ("roleId");
CREATE TABLE "role_category" (
  "roleId" uuid NOT NULL REFERENCES "role" ("id") ON DELETE CASCADE,
  "categoryId" uuid NOT NULL REFERENCES "category" ("id") ON DELETE CASCADE,
  PRIMARY KEY ("roleId", "categoryId")
);
CREATE INDEX "role_category_category_idx" ON "role_category" ("categoryId");
