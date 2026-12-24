-- Up Migration
-- Вид извлечённого текста (карточка 5.20, #331; Т16.54–Т16.60). Только расширение: прежняя версия пишет строки без этих
-- столбцов, они получают вид 1 и после обновления переразбираются.
ALTER TABLE "file_text"
  -- Номер вида: 1 — слова подряд, для поиска (5.6); 2 — таблицы, листы, заголовки (5.20).
  ADD COLUMN "view" integer NOT NULL DEFAULT 1 CHECK ("view" > 0),
  -- Почему текста нет. old-format — старый .doc, .xls или .ppt; unreadable — пароль, повреждён, одни картинки, вышел за пределы;
  -- not-document — не документ.
  ADD COLUMN "why" text CHECK ("why" IN ('old-format', 'unreadable', 'not-document')),
  -- Файл — таблица: Excel или таблица OpenDocument.
  ADD COLUMN "isTable" boolean NOT NULL DEFAULT false;
