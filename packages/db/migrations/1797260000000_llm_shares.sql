-- Up Migration
-- Выдача своего подключения к модели другому человеку (карточка 3.10; Т02.04, Т02.05, Т02.15, Т02.16, часть Т02.35;
-- договор #220 7926529460, принят 7926540690). Выдаёт только владелец подключения, дальше право не передаётся.
-- Удалили подключение или человека — выдача исчезает. Роль подключения у получателя (основная, вторая) и лимит
-- человеку живут в выдаче; ровно одну основную у человека по своим и выданным держит шов под замком ролей.
CREATE TABLE "llm_share" (
  "connectionId" uuid NOT NULL REFERENCES "llm_connection" ("id") ON DELETE CASCADE,
  "granteeId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "role" text NULL CHECK ("role" IS NULL OR "role" IN ('main', 'secondary')),
  "limitAmount" bigint NULL CHECK ("limitAmount" IS NULL OR "limitAmount" BETWEEN 1 AND 1000000000000),
  "limitPeriod" text NOT NULL DEFAULT 'month' CHECK ("limitPeriod" IN ('day', 'month')),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("connectionId", "granteeId")
);
CREATE INDEX "llm_share_grantee" ON "llm_share" ("granteeId");
CREATE UNIQUE INDEX "llm_share_one_main" ON "llm_share" ("granteeId") WHERE "role" = 'main';
CREATE UNIQUE INDEX "llm_share_one_secondary" ON "llm_share" ("granteeId") WHERE "role" = 'secondary';

-- Кто потратил (Т02.15). "ownerId" остаётся владельцем подключения: расход идёт на его данные (Т02.05). Пусто —
-- строки до 3.10, их потратил сам владелец: миграции только добавляющие, шов читает пустое как владельца. Человек с
-- расходом не удаляется (как с чатами, RESTRICT): расход владельца не теряет, кто его сделал.
ALTER TABLE "llm_spend" ADD COLUMN "spenderId" uuid NULL REFERENCES "user" ("id") ON DELETE RESTRICT;
CREATE INDEX "llm_spend_connection_spender_at" ON "llm_spend" ("connectionId", "spenderId", "at");
