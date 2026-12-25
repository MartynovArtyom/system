-- Up Migration
-- Запросы к модели, которые ещё идут (карточка 3.36; Т02.50). Строка живёт от начала запроса до записи его расхода: сервер упал
-- посреди ответа — при подъёме она становится строкой учёта с пометкой «оценка». Номер тот же, что у будущей строки "llm_spend",
-- поэтому дважды запрос не считается. Текста и сумм здесь нет. Сообщение — без ссылки: его удаление расход не отменяет.
CREATE TABLE "llm_spend_open" (
  "id" uuid NOT NULL PRIMARY KEY,
  "spenderId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "connectionId" uuid NOT NULL REFERENCES "llm_connection" ("id") ON DELETE CASCADE,
  "messageId" uuid NULL,
  "provider" text NOT NULL,
  "model" text NOT NULL,
  "inputChars" bigint NOT NULL CHECK ("inputChars" >= 0),
  "outputChars" bigint NOT NULL DEFAULT 0 CHECK ("outputChars" >= 0),
  "startedAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL
);
