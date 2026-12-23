-- Up Migration
-- Список базы и поиск по словам (карточка 5.6; Т11.23, Т16.09, Т16.15, Т16.35, Т16.38, Н.12; договор #268 7947819782,
-- решение 7947833253). Только расширение: прежняя версия Системы с этой таблицей работает как раньше.

-- Текст, извлечённый из файла. Строки нет — файл ещё не разобран.
CREATE TABLE "file_text" (
  "id" uuid NOT NULL PRIMARY KEY REFERENCES "file" ("id") ON DELETE CASCADE,
  -- ready — весь текст; truncated — начало, дальше предела не читали; none — текста нет или его не извлечь.
  "state" text NOT NULL CHECK ("state" IN ('ready', 'truncated', 'none')),
  "chars" integer NOT NULL CHECK ("chars" >= 0),
  -- Файл, который видят не только автор: текст и слова (название вместе с текстом) для индекса.
  "text" text,
  "words" tsvector,
  -- Личное по происхождению: только шифротекст ключом самого файла; ни текста, ни слов из него в базе нет.
  "textSealed" bytea,
  CHECK ("textSealed" IS NULL OR ("text" IS NULL AND "words" IS NULL)),
  CHECK ("state" <> 'none' OR ("text" IS NULL AND "textSealed" IS NULL AND "chars" = 0))
);
CREATE INDEX "file_text_words_idx" ON "file_text" USING gin ("words");

-- Слова названия. Выражение то же, что searchWords в packages/db/src/search-words.ts: иначе индекс не используется.
CREATE INDEX "thing_title_words_idx" ON "thing" USING gin (to_tsvector('english', translate(normalize("title", NFC), '._-/\:;,@&=?#+()[]{}<>"|~*!%$^`''’ʼ‘', '                               ')));
