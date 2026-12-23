-- Up Migration
-- Простая проверка загружаемых файлов (карточка 5.8; Т17.01, Т17.02, Т17.14, Т17.22, Т17.24, Т14.06; договор #265
-- 7947521175, решение 7947538156). Только расширение: прежняя версия со столбцами работает как раньше.

ALTER TABLE "file"
  -- Когда проверен; пусто — ещё нет (на проверке) или загружен до 5.8: такие проверяются один раз фоном.
  ADD COLUMN "checkedAt" timestamptz,
  -- За что закрыт (state = 'quarantined'). Карточка случая и три действия над файлом — этап 12 (Т17.20).
  ADD COLUMN "threat" text CHECK ("threat" IN ('program', 'macro', 'archive', 'virus')),
  -- Название сигнатуры; у личного файла не хранится: хеш-сигнатура указывает на конкретный файл (Т17.02).
  ADD COLUMN "threatName" text CHECK (length("threatName") <= 200);
CREATE INDEX "file_unchecked_idx" ON "file" ("id") WHERE "checkedAt" IS NULL;

-- Опция роли «уведомления безопасности» (Т14.06, Т17.04, Т17.24). У Мастера она есть всегда.
ALTER TABLE "role" ADD COLUMN "securityNotices" boolean DEFAULT false NOT NULL;
