-- Up Migration
-- Скиллы (карточка 6.1; Т10.04, Т10.15, Т09.72; договор #292 7960010007, решение 7960025159). Имя, категории, видимость и
-- доступ скилла — у вещи ("thing"); здесь его текст. У скиллов, созданных раньше, строки нет: текста у них не было.
CREATE TABLE "skill" (
  "id" uuid NOT NULL PRIMARY KEY REFERENCES "thing" ("id") ON DELETE CASCADE,
  "text" text NOT NULL,
  -- «Когда применять» (Т10.47): по нему агент решает, подходит ли скилл. Пусто — автор не написал.
  "whenToUse" text NULL,
  -- Номер правки имени, текста или «когда применять»: по нему видно, что скилл успели изменить (Т09.72).
  "revision" integer NOT NULL CHECK ("revision" >= 1),
  "updatedAt" timestamptz DEFAULT now() NOT NULL
);
-- Право роли создавать скиллы и артефакты (Т11.37; решение 7960090709): включено у прежних и у новых ролей.
ALTER TABLE "role" ADD COLUMN "canCreateSkills" boolean DEFAULT true NOT NULL;
