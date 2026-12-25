-- Up Migration
-- Когда действует скилл человека (карточка 6.61; Т07.34, Т07.35, Т07.53, Т10.06; договор #360 7994484260). Обе таблицы — про
-- одного человека: чужим запросам они ничего не добавляют, и другие их не видят.
-- «Всегда»: одна отметка на все чаты.
CREATE TABLE "person_skill" (
  "id" uuid NOT NULL PRIMARY KEY DEFAULT gen_random_uuid(),
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  -- Без внешнего ключа: скилл могут удалить, причина остановки работы остаётся.
  "skillId" uuid NOT NULL,
  -- Сняли — строка остаётся: у прежних ответов в причине есть имя.
  "on" boolean NOT NULL,
  -- Как скилл назывался при отметке: закрыли его — в причине стоит это имя (Т07.38). Видит только сам человек.
  "title" text NOT NULL,
  "markedAt" timestamptz NOT NULL,
  UNIQUE ("personId", "skillId")
);
-- Скилл в одном агенте (чате): человек включил его здесь или отключил. Отключить можно и «всегда», и взятый агентом.
CREATE TABLE "chat_person_skill" (
  "id" uuid NOT NULL PRIMARY KEY DEFAULT gen_random_uuid(),
  "chatId" uuid NOT NULL REFERENCES "chat" ("id") ON DELETE CASCADE,
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "skillId" uuid NOT NULL,
  -- Включён здесь самим человеком. Отключили — остаётся: включат обратно, и скилл снова действует, а не ждёт выбора агента.
  "here" boolean NOT NULL,
  -- Отключён здесь: сильнее и «здесь», и «всегда», и выбора агента.
  "off" boolean NOT NULL,
  "title" text NOT NULL,
  -- Когда включён, а если только отключён — когда отключён: порядок в запросе.
  "markedAt" timestamptz NOT NULL,
  UNIQUE ("chatId", "personId", "skillId")
);
