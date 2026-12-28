-- Up Migration
-- Когда у человека забрали доступ к скиллу (карточка 6.135; Т05.41; договор #597 8139756859, 8139776040). Только новые таблицы.
-- Строка на каждую потерю: вернули и забрали снова — вторая строка, прежняя цела. Потерь до этой карточки здесь нет.
CREATE TABLE "skill_lost" (
  "skillId" uuid NOT NULL REFERENCES "skill" ("id") ON DELETE CASCADE,
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "lostAt" timestamptz NOT NULL,
  -- С какой версии человек видел историю и какая была нынешней, когда доступ забрали: эти версии он читал.
  "since" integer NOT NULL CHECK ("since" >= 1),
  "revision" integer NOT NULL,
  PRIMARY KEY ("skillId", "personId", "lostAt"),
  CHECK ("revision" >= "since")
);

-- Чужие чаты с кусками этого скилла, которые человек читал в миг потери, и с какого сообщения: прежний ответ остаётся открыт только
-- там, где он мог его прочесть (#597 8140070893). Свой чат сюда не пишется. Чат, открытый уже после потери, — тоже нет.
CREATE TABLE "skill_lost_chat" (
  "skillId" uuid NOT NULL,
  "personId" uuid NOT NULL,
  "lostAt" timestamptz NOT NULL,
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  "fromSeq" bigint NOT NULL CHECK ("fromSeq" >= 1),
  PRIMARY KEY ("skillId", "personId", "lostAt", "chatId"),
  FOREIGN KEY ("skillId", "personId", "lostAt") REFERENCES "skill_lost" ("skillId", "personId", "lostAt") ON DELETE CASCADE
);
CREATE INDEX "skill_lost_chat_chat_idx" ON "skill_lost_chat" ("chatId");
CREATE INDEX "chat_answer_source_source_idx" ON "chat_answer_source" ("sourceId");
