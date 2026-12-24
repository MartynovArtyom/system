-- Up Migration
-- Ответ агента закрыт читателю общего чата, которому закрыт источник (карточка 5.25, #393; Т05.14–Т05.17). Только расширение.
-- На что опирался каждый ответ (Т05.50): что прочитал сам — chat_answer_source (chat_source хранит только первый ответ с
-- источником), какие прежние сообщения лежали в его запросе — "held". Строки нет или "held" не записан — считается, что лежало всё.
CREATE TABLE "chat_answer" (
  "messageId" uuid PRIMARY KEY REFERENCES "chat_message" ("id") ON DELETE CASCADE,
  -- Номера прежних сообщений этого чата, которые были в запросе сами или в пересказе.
  "held" int8multirange,
  -- Из них ответы, которые в тот момент были раскрыты другим (Т05.52): этот ответ они не закрывают, даже если их закроют обратно.
  "opened" int8multirange NOT NULL DEFAULT '{}',
  -- Сверка текста начата и не закончена: до её конца ответ закрыт, сбой ничего не откроет. Найденное ею — строка chat_answer_source.
  "checking" boolean NOT NULL DEFAULT false
);
-- file — любая вещь, кроме чата, как и в chat_source.
CREATE TABLE "chat_answer_source" (
  "messageId" uuid NOT NULL REFERENCES "chat_answer" ("messageId") ON DELETE CASCADE,
  "kind" text NOT NULL CHECK ("kind" IN ('file', 'chat', 'agent', 'unknown')),
  "sourceId" uuid NOT NULL,
  "via" text NOT NULL CHECK ("via" IN ('read', 'line')),
  PRIMARY KEY ("messageId", "sourceId", "kind", "via")
);

-- Ответ, который открыл спросивший («анблюр», Т05.15). Строка есть — ответ видят все читатели чата, каким бы ни был источник.
CREATE TABLE "chat_answer_opened" (
  "messageId" uuid PRIMARY KEY REFERENCES "chat_message" ("id") ON DELETE CASCADE,
  "openedAt" timestamptz NOT NULL DEFAULT now()
);

-- Номера сообщений, которые в пересказ не вошли (закрытые ответы и оборванные): остальные закрытые ответы закрывают и его.
ALTER TABLE "chat_summary" ADD COLUMN "omitted" bigint[] NOT NULL DEFAULT '{}';

-- Ответы обычных чатов, написанные до записи опоры (5.16). У личных чатов их отмечает noteSources; у обычных отметка sourcesTo
-- могла уже уйти дальше них, поэтому они узнаются по времени установки 5.16.
INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq")
SELECT c."id", 'unknown', c."id", 'read', min(m."seq")
  FROM "chat" c JOIN "chat_message" m ON m."chatId" = c."id" AND m."role" = 'agent'
 WHERE NOT c."personal" AND m."createdAt" < (SELECT p."run_on" FROM "pgmigrations" p WHERE p."name" = '1797390000000_answer_sources')
 GROUP BY c."id"
ON CONFLICT DO NOTHING;
