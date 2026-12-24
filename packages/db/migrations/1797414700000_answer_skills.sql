-- Up Migration
-- Какие скиллы взял ответ агента (карточка 6.51; Т07.12, Т07.35, Т13.23; договор #336 7986373986). Только id и номера: имя
-- подставляется при показе, по правам того, кто смотрит.
CREATE TABLE "answer_skill" (
  "messageId" uuid NOT NULL REFERENCES "chat_message" ("id") ON DELETE CASCADE,
  -- Без внешнего ключа: скилл могут удалить, запись о том, что он был взят, остаётся.
  "skillId" uuid NOT NULL,
  -- Версия, действовавшая в начале ответа. Одна на весь ответ.
  "version" integer NOT NULL CHECK ("version" >= 1),
  -- chosen — взял агент; here и always — человек включил себе в этом чате или везде (6.61); prescribed и mode — процесс и режим.
  "how" text NOT NULL CHECK ("how" IN ('chosen', 'here', 'always', 'prescribed', 'mode')),
  -- Задача и место пункта в её плане (с 1), какими они были в этот момент. Нет задачи — пусто.
  "task" integer NULL CHECK ("task" >= 1),
  "item" integer[] NULL CHECK ("item" IS NULL OR "task" IS NOT NULL),
  "takenAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("messageId", "skillId")
);
