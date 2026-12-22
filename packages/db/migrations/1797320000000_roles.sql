-- Up Migration
-- Роли, вложенные категории и доступ ролей (карточка 5.1; Т11.16–Т11.18, Т11.26, Т16.28, Т16.31, Т16.40–Т16.42).
-- Правило «кто открывает вещь» (2.1) не меняется: оно уже читает person_role и role_category.
-- Мастер — тот, кого записал установщик ("installation"): второго источника нет, строки person_role у него нет.
ALTER TABLE "role"
  ADD COLUMN "builtin" text NULL CHECK ("builtin" IN ('master', 'user')),
  ADD COLUMN "canCreateCategories" boolean DEFAULT false NOT NULL,
  ADD COLUMN "canAssignCategories" boolean DEFAULT false NOT NULL,
  ADD COLUMN "canGrantAccess" boolean DEFAULT false NOT NULL,
  ADD COLUMN "uploadKinds" text[] DEFAULT '{}' NOT NULL CHECK ("uploadKinds" <@ ARRAY['file', 'record']::text[]);
CREATE UNIQUE INDEX "role_builtin_idx" ON "role" ("builtin");

-- Одна роль у человека (решение тимлида в #249).
CREATE UNIQUE INDEX "person_role_one_idx" ON "person_role" ("userId");

-- Что Система ставит на загруженное ролью: так задаётся, кому оно видно (Т11.18).
CREATE TABLE "role_upload_category" (
  "roleId" uuid NOT NULL REFERENCES "role" ("id") ON DELETE CASCADE,
  "categoryId" uuid NOT NULL REFERENCES "category" ("id") ON DELETE CASCADE,
  PRIMARY KEY ("roleId", "categoryId")
);
CREATE INDEX "role_upload_category_category_idx" ON "role_upload_category" ("categoryId");

-- У категорий, созданных до 5.1, автора нет: ими управляет Мастер.
ALTER TABLE "category"
  ADD COLUMN "authorId" uuid NULL REFERENCES "user" ("id") ON DELETE SET NULL,
  ADD COLUMN "visibility" text NULL CHECK ("visibility" IN ('personal', 'public', 'hidden'));

-- Право человеку на категорию и всё под ней: присваивать и создавать подкатегории (Т16.28).
CREATE TABLE "category_grant" (
  "categoryId" uuid NOT NULL REFERENCES "category" ("id") ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "canAssign" boolean NOT NULL,
  "canCreateSub" boolean NOT NULL,
  "grantedBy" uuid NULL REFERENCES "user" ("id") ON DELETE SET NULL,
  "grantedAt" timestamptz DEFAULT now() NOT NULL,
  PRIMARY KEY ("categoryId", "userId"),
  CHECK ("canAssign" OR "canCreateSub")
);
CREATE INDEX "category_grant_user_idx" ON "category_grant" ("userId");

-- Две роли коробки (Т11.26). Имя на экране — по "builtin", на языке человека.
INSERT INTO "role" ("name", "builtin") VALUES ('Master', 'master'), ('User', 'user');

-- Все, кто уже есть, кроме Мастера, — пользователи.
INSERT INTO "person_role" ("userId", "roleId")
SELECT u."id", r."id" FROM "user" u CROSS JOIN "role" r
WHERE r."builtin" = 'user'
  AND NOT EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "person_role" p WHERE p."userId" = u."id");
