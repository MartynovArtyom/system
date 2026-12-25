-- Up Migration
-- Сообщение, написанное, пока агент отвечает (карточка 6.63; Т05.45; договор #367 7994879236). Ждёт здесь, а не среди сообщений чата:
-- до ухода его нет ни в ленте, ни в разговоре с моделью, ни в пересказе, и видит его только автор.
CREATE TABLE "chat_waiting" (
  -- С этим же id оно станет сообщением чата.
  "id" uuid NOT NULL PRIMARY KEY DEFAULT gen_random_uuid(),
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  -- Порядок ухода: в каком написаны.
  "seq" bigint NOT NULL GENERATED ALWAYS AS IDENTITY,
  "chars" integer NOT NULL CHECK ("chars" >= 0),
  -- Содержимое — как у сообщения чата: личное зашифровано.
  "formatVersion" integer NOT NULL,
  "sealed" bytea,
  "parts" jsonb,
  -- Вещь, о которой пишет человек (5.10): в сообщении чата её нет, но модели она нужна, когда оно уйдёт.
  "aboutId" uuid REFERENCES "thing" ("id") ON DELETE SET NULL,
  -- Почему уйти не вышло. С причиной само не уходит — только со следующим сообщением человека; перезапуск её не стирает.
  "problem" text CHECK ("problem" ~ '^[a-z-]{1,40}$'),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  CHECK (("sealed" IS NULL) <> ("parts" IS NULL))
);
CREATE INDEX "chat_waiting_chat" ON "chat_waiting" ("chatId", "personId", "seq");
