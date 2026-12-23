-- Up Migration
-- На что опирались ответы агента (карточка 5.16, #317; Т05.33, Т07.31). Только расширение.
-- Строка: с ответа "fromSeq" источник был у модели этого чата, и все ответы с этого номера могут на него опираться:
-- прежние ответы идут в каждый следующий запрос или в пересказ. Личный ли источник, решается при показе, а не здесь.
CREATE TABLE "chat_source" (
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  -- file, chat — вещь; agent — подсказка агента, она в каждом запросе; unknown — ответы чата или подсказка агента
  -- "sourceId", написанные без записи опоры: какие чаты за ними, неизвестно.
  "kind" text NOT NULL CHECK ("kind" IN ('file', 'chat', 'agent', 'unknown')),
  -- Без внешнего ключа: источник могут удалить, а ответы по нему останутся. Нет вещи — источник считается личным.
  "sourceId" uuid NOT NULL,
  -- read — модель получила содержимое; line — только строку индекса памяти (название и до 120 знаков).
  "via" text NOT NULL CHECK ("via" IN ('read', 'line')),
  "fromSeq" bigint NOT NULL CHECK ("fromSeq" > 0),
  PRIMARY KEY ("chatId", "sourceId", "kind", "via")
);
-- Подсказку агента могла написать модель (create_agent, 3.14): тогда она опирается на всё, что было у модели в том чате.
CREATE TABLE "agent_source" (
  "agentId" uuid NOT NULL REFERENCES "agent" ("id") ON DELETE CASCADE,
  "kind" text NOT NULL CHECK ("kind" IN ('file', 'chat', 'agent', 'unknown')),
  "sourceId" uuid NOT NULL,
  "via" text NOT NULL CHECK ("via" IN ('read', 'line')),
  PRIMARY KEY ("agentId", "sourceId", "kind", "via")
);
-- false — агент создан версией без этой записи: кто писал подсказку и по чему, неизвестно.
ALTER TABLE "agent" ADD COLUMN "sourcesKnown" boolean NOT NULL DEFAULT false;
-- Последний ответ с записанной опорой. Ответы после него (написанные прежней версией) — без записи.
ALTER TABLE "chat" ADD COLUMN "sourcesTo" bigint NOT NULL DEFAULT 0 CHECK ("sourcesTo" >= 0);
