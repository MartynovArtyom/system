-- Up Migration
-- Вход после подъёма базы из копии (карточка 7.11, #652; Т01.24, Т01.25). Три новые таблицы, прежние не меняются.
-- Вход закрыт: пока строка есть, сеанс человеку не создаётся, чем бы он ни входил. Снимает её вход по ссылке.
CREATE TABLE "login_closed" (
  "personId" uuid PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  "since" timestamptz NOT NULL DEFAULT now()
);
-- Прежние способы входа, отложенные при закрытии: обычный вход их не читает. value — то же, что лежало на месте: отпечаток пароля,
-- секрет кода из приложения, номер учётной записи поставщика. changed — человек сменил или снял способ уже после копии.
CREATE TABLE "login_kept" (
  "personId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "kind" text NOT NULL CHECK ("kind" IN ('password', 'totp', 'google', 'microsoft')),
  "value" text NOT NULL,
  "changed" boolean NOT NULL,
  PRIMARY KEY ("personId", "kind")
);
-- Личное после входа по ссылке. generation — номер ключа, которым закрывается новое личное человека. closedAt — момент входа по ссылке:
-- личное до него закрыто, пока человек не доказал, что это он; доказал — пусто, а номер остаётся.
CREATE TABLE "personal_seal" (
  "personId" uuid PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  "generation" integer NOT NULL CHECK ("generation" >= 2),
  "closedAt" timestamptz
);
