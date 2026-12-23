-- Up Migration
-- Агент и база (карточка 5.10; Т16.06, Т16.33, Т16.34, Т16.36, Т16.48; договор #272 7949171831, решение 7949186165).
-- Только расширение: прежняя версия Системы с этими таблицами работает как раньше.

-- Подтипы вещей. У типа «Документ» в коробке пять; остальные добавляет Мастер. code не меняется: его хранит thing."subtype".
CREATE TABLE "thing_subtype" (
  "code" text NOT NULL PRIMARY KEY CHECK (length("code") BETWEEN 1 AND 40),
  "type" text NOT NULL CHECK ("type" = 'document'),
  "nameEn" text NOT NULL CHECK (length("nameEn") BETWEEN 1 AND 60),
  "nameUk" text NOT NULL CHECK (length("nameUk") BETWEEN 1 AND 60),
  "builtin" boolean NOT NULL DEFAULT false,
  "position" integer NOT NULL GENERATED ALWAYS AS IDENTITY
);
INSERT INTO "thing_subtype" ("code", "type", "nameEn", "nameUk", "builtin") VALUES
  ('report', 'document', 'Report', 'Звіт', true),
  ('regulation', 'document', 'Regulation', 'Регламент', true),
  ('procedure', 'document', 'Procedure', 'Процедура', true),
  ('book', 'document', 'Book', 'Книга', true),
  ('article', 'document', 'Article', 'Стаття', true);

-- Когда Система поставила файлу тип; пусто — файл загружен до 5.10, тип ставится фоном один раз.
ALTER TABLE "file" ADD COLUMN "typedAt" timestamptz;
CREATE INDEX "file_untyped_idx" ON "file" ("id") WHERE "typedAt" IS NULL;

-- Предложение: что сделать с вещью по «да» человека. Названий здесь нет, только id и выбор. Таблица одна и для
-- предложений не от агента (5.14, #281): у них чата, сообщения и агента нет, поэтому эти столбцы допускают пусто.
CREATE TABLE "agent_proposal" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  -- Кто предложил: агент (5.10), человек, Система или ревизор (5.14).
  "source" text NOT NULL DEFAULT 'agent' CHECK ("source" IN ('agent', 'person', 'system', 'revisor')),
  "chatId" uuid REFERENCES "chat" ("id") ON DELETE CASCADE,
  "messageId" uuid REFERENCES "chat_message" ("id") ON DELETE CASCADE,
  "agentId" uuid,
  -- У агента — для кого он работал: ответить может только этот человек.
  "personId" uuid REFERENCES "user" ("id") ON DELETE CASCADE,
  -- put — положить файл в базу (личный — рабочей копией); change — категории и видимость вещи.
  "kind" text NOT NULL CHECK ("kind" IN ('put', 'change')),
  "thingId" uuid NOT NULL REFERENCES "thing" ("id") ON DELETE CASCADE,
  "type" text,
  "subtype" text,
  "addCategoryIds" uuid[] NOT NULL,
  "removeCategoryIds" uuid[] NOT NULL,
  -- Пусто — видимость человек и агент не называли: её дают категории (Т16.41).
  "visibility" text CHECK ("visibility" IN ('personal', 'hidden', 'public')),
  -- Что показано человеку: категории, видимость и круг видящих до и после. Стал шире — «да» не выполняется.
  "shown" jsonb NOT NULL,
  "state" text NOT NULL DEFAULT 'open' CHECK ("state" IN ('open', 'accepted', 'declined')),
  -- Что получилось: вещь или её рабочая копия.
  "resultId" uuid REFERENCES "thing" ("id") ON DELETE SET NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "expiresAt" timestamptz NOT NULL,
  "answeredAt" timestamptz,
  CHECK (("state" = 'open') = ("answeredAt" IS NULL)),
  CHECK ("source" <> 'agent' OR ("chatId" IS NOT NULL AND "messageId" IS NOT NULL AND "agentId" IS NOT NULL AND "personId" IS NOT NULL))
);
CREATE INDEX "agent_proposal_message_idx" ON "agent_proposal" ("messageId", "createdAt");
CREATE INDEX "agent_proposal_chat_idx" ON "agent_proposal" ("chatId", "createdAt" DESC);
CREATE INDEX "agent_proposal_person_idx" ON "agent_proposal" ("personId", "createdAt" DESC);
