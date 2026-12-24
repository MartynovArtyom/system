-- Up Migration
-- Вопрос «личное или рабочее» о файле из личного чата (карточка 5.15, первая часть; Т16.26, Т16.45; договор #290 7960013098).
-- Только расширение: прежняя версия Системы с этими столбцами работает как раньше.

-- Ключ байтов файла, который человек назвал рабочим: байты остаются зашифрованными, но ключ больше не закрыт ключом автора.
ALTER TABLE "file" ADD COLUMN "plainKey" bytea NULL CHECK (octet_length("plainKey") = 32);
ALTER TABLE "file" ADD CONSTRAINT "file_one_key" CHECK ("plainKey" IS NULL OR "sealedKey" IS NULL);
-- ask — человека надо спросить; personal, work — его ответ; пусто — вопроса нет (файл не из личного чата или загружен раньше).
ALTER TABLE "file" ADD COLUMN "originAnswer" text NULL CHECK ("originAnswer" IN ('ask', 'personal', 'work'));
