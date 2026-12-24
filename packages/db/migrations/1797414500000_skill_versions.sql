-- Up Migration
-- Версии скилла (карточка 6.3; Т10.19, Т10.20, Т10.39, Т10.41; договор #291 7960530275). Только новые таблицы.

-- Каждая правка имени, текста или «когда применять»; номер — "revision" скилла после неё. Строки не меняются и не удаляются.
CREATE TABLE "skill_version" (
  "skillId" uuid NOT NULL REFERENCES "skill" ("id") ON DELETE CASCADE,
  "number" integer NOT NULL CHECK ("number" >= 1),
  "title" text NOT NULL,
  "text" text NOT NULL,
  "whenToUse" text NULL,
  -- Кто правил; пусто — неизвестно (правка до 6.3) или человека больше нет.
  "authorId" uuid NULL REFERENCES "user" ("id") ON DELETE SET NULL,
  "createdAt" timestamptz DEFAULT now() NOT NULL,
  -- Версия, текст которой вернул откат.
  "restoredFrom" integer NULL CHECK ("restoredFrom" < "number"),
  PRIMARY KEY ("skillId", "number")
);

-- До какой правки человек видел скилл. Строка есть только у тех, кто его открывал: им и приходит весть об обновлении.
CREATE TABLE "skill_seen" (
  "skillId" uuid NOT NULL REFERENCES "thing" ("id") ON DELETE CASCADE,
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "revision" integer NOT NULL CHECK ("revision" >= 0),
  PRIMARY KEY ("skillId", "personId")
);

-- С какой версии человек видит историю вещи: той, что была нынешней, когда вещь ему открыли (Т10.39, Т10.41). Автор и
-- Мастер видят всю. Нет строки — с тех пор правок не было. Таблица общая для всех вещей с версиями.
CREATE TABLE "version_reader" (
  "thingId" uuid NOT NULL REFERENCES "thing" ("id") ON DELETE CASCADE,
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "since" integer NOT NULL CHECK ("since" >= 1),
  PRIMARY KEY ("thingId", "personId")
);

-- Нынешний текст — первая запись истории; прежние правки не сохранялись.
INSERT INTO "skill_version" ("skillId", "number", "title", "text", "whenToUse", "authorId", "createdAt")
SELECT s."id", s."revision", t."title", s."text", s."whenToUse", CASE WHEN s."revision" = 1 THEN t."authorId" END, s."updatedAt"
  FROM "skill" s JOIN "thing" t ON t."id" = s."id";
INSERT INTO "skill_seen" ("skillId", "personId", "revision")
SELECT t."id", t."authorId", coalesce(s."revision", 0) FROM "thing" t LEFT JOIN "skill" s ON s."id" = t."id" WHERE t."kind" = 'skill';
