-- Up Migration
-- Агент считает кодом (карточка 6.67, #385; Т16.61, Т16.64, Т16.65). Только расширение.
-- Ответ, под которым стоит готовый файл: кто видит ответ, видит и файл.
ALTER TABLE "file" ADD COLUMN "answerId" uuid NULL REFERENCES "chat_message" ("id") ON DELETE SET NULL;
CREATE INDEX "file_answer_idx" ON "file" ("answerId") WHERE "answerId" IS NOT NULL;

-- Последний запуск кода в ответе; прежние запуски того же ответа не хранятся.
CREATE TABLE "chat_code_run" (
  "messageId" uuid PRIMARY KEY REFERENCES "chat_message" ("id") ON DELETE CASCADE,
  -- Чем кончился; пусто — ещё идёт, человек остановил ответ или сервер перезапустился: сказать о нём нечего.
  "status" text NULL CHECK ("status" IN ('ok', 'error', 'time', 'memory', 'output', 'input', 'failed', 'busy', 'unavailable')),
  -- Был личный исходный файл: о запуске знает только запустивший.
  "personal" boolean NOT NULL,
  -- Код и вывод — только у удавшегося; у чата, родившегося личным, закрыты ключом владельца, как и сообщения.
  "body" jsonb NULL,
  "sealed" bytea NULL,
  CHECK ("body" IS NULL OR "sealed" IS NULL),
  CHECK (("status" IS NOT DISTINCT FROM 'ok') = ("body" IS NOT NULL OR "sealed" IS NOT NULL))
);
