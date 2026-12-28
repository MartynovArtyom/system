-- Up Migration
-- Срок хранения копий (карточка 6.154; Т01.21): сколько дней живёт копия базы. Нет строки — действует срок по умолчанию.
-- Этот же срок читает на сервере ops/server/deploy.sh, поэтому имена таблицы и столбца — договор с ним.
CREATE TABLE "backup_keep" (
  "single" boolean DEFAULT true NOT NULL PRIMARY KEY CHECK ("single"),
  "days" integer NOT NULL CHECK ("days" BETWEEN 1 AND 365),
  "updated_at" timestamptz DEFAULT now() NOT NULL
);

-- Последняя удачная копия: по ней видно, что её файл пропал и сколько дней копии не снимаются. Строка backup_last
-- после неудачи хранит неудачу. Пусто — удачной с этой версии ещё не было.
ALTER TABLE "backup_last"
  ADD COLUMN "ok_name" text,
  ADD COLUMN "ok_at" timestamptz;

-- Право роли менять срок (Т01.21). У Мастера оно есть всегда.
ALTER TABLE "role" ADD COLUMN "canSetBackupKeep" boolean DEFAULT false NOT NULL;
