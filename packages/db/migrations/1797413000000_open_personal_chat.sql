-- Up Migration
-- Личный чат открывается с подтверждением, вопрос «личное или рабочее» (карточка 5.15; Т05.27, Т16.26, Т16.45; договор
-- #290 7960013098). Только расширение: прежняя версия Системы с этими столбцами работает как раньше.
-- Открыт ли чат, нового столбца не требует: chat."personal" — содержимое зашифровано ключом владельца, thing."personalOrigin" —
-- закрыто от всех, кроме автора. До этой карточки они всегда совпадали.

-- Ключ байтов файла, который человек назвал рабочим: байты остаются зашифрованными, но ключ больше не закрыт ключом автора.
ALTER TABLE "file" ADD COLUMN "plainKey" bytea NULL CHECK (octet_length("plainKey") = 32);
ALTER TABLE "file" ADD CONSTRAINT "file_one_key" CHECK ("plainKey" IS NULL OR "sealedKey" IS NULL);
-- ask — человека надо спросить; personal, work — его ответ; пусто — вопроса нет (файл не из личного чата или загружен раньше).
ALTER TABLE "file" ADD COLUMN "originAnswer" text NULL CHECK ("originAnswer" IN ('ask', 'personal', 'work'));

-- Граница истории (Т05.34–Т05.37): «публичному» чату автор может открыть только новое. Сообщения с "seq" меньше "openFrom"
-- остальным не отдаются; пусто — открыто всё. Кто до этого уже мог читать чат, сохраняет свою границу: она в отдельной таблице.
ALTER TABLE "chat" ADD COLUMN "openFrom" bigint NULL CHECK ("openFrom" > 0);
CREATE TABLE "chat_earlier_reader" (
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  "userId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "openFrom" bigint NOT NULL CHECK ("openFrom" > 0),
  PRIMARY KEY ("chatId", "userId")
);
CREATE INDEX "chat_earlier_reader_user" ON "chat_earlier_reader" ("userId");

-- Какие ответы закрыты тем, кому открыт чат (Т05.43): read — где модель получила содержимое личного файла или другого личного
-- чата, any — ещё и где была только строка памяти. Пусто — не выбирали: действует read.
ALTER TABLE "chat" ADD COLUMN "hideAnswers" text NULL CHECK ("hideAnswers" IN ('read', 'any'));
-- Номер первого сообщения, написанного после того, как личный чат открыли другим; пусто — чат личный или личным не был.
-- Здесь только запись: по ней 5.25 (#393) отличит ответы, написанные до открытия, от следующих.
ALTER TABLE "chat" ADD COLUMN "sharedFrom" bigint NULL CHECK ("sharedFrom" > 0);
