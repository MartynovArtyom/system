-- Up Migration
-- Файлы (карточка 5.2; Т16.03, Т16.09–Т16.12, Т17.14, Т17.20; договор #250 7944301976, решение 7944321067).
-- Байтов в базе нет: они лежат за интерфейсом FileStore сервера, имя файла на диске — id вещи. Здесь — запись о файле.
-- Только расширение: прежняя версия Системы с этими столбцами и таблицей работает как раньше.

-- Удалённая вещь не открывается и не находится (правило opens в things.ts); стирание байтов — этап 10.
ALTER TABLE "thing" ADD COLUMN "deletedAt" timestamptz;

CREATE TABLE "file" (
  "id" uuid NOT NULL PRIMARY KEY REFERENCES "thing" ("id") ON DELETE CASCADE,
  -- Чат, в котором файл родился; чат удалён — пусто.
  "chatId" uuid REFERENCES "chat" ("id") ON DELETE SET NULL,
  "source" text NOT NULL CHECK ("source" IN ('chat-upload', 'base-upload', 'agent', 'connector')),
  "sizeBytes" bigint NOT NULL CHECK ("sizeBytes" > 0),
  "mime" text NOT NULL CHECK (length("mime") BETWEEN 1 AND 200),
  -- Рождается checking; ready и quarantined ставит проверка (до карточки 5.8 сервер сразу ставит ready).
  "state" text NOT NULL DEFAULT 'checking' CHECK ("state" IN ('checking', 'ready', 'quarantined')),
  -- Личное по происхождению: ключ байтов и имя закрыты ключом личного автора; у неличного оба пусты.
  "sealedKey" bytea,
  "nameSealed" bytea,
  -- Как записаны байты: 1 — как есть (неличное) или куски AES-256-GCM (личное).
  "formatVersion" smallint NOT NULL CHECK ("formatVersion" >= 1),
  CHECK (("sealedKey" IS NULL) = ("nameSealed" IS NULL))
);
CREATE INDEX "file_chat_idx" ON "file" ("chatId");
-- Файлы, ждущие проверки или закрытые ею: их мало, правило видимости смотрит на них у каждой вещи.
CREATE INDEX "file_not_ready_idx" ON "file" ("id") WHERE "state" <> 'ready';

-- Вошли ли файлы в последнюю копию и почему нет (как keys_state, карточка 2.13).
ALTER TABLE "backup_last"
  ADD COLUMN "files_state" text CHECK ("files_state" IN ('included', 'skipped')),
  ADD COLUMN "files_reason" text;
