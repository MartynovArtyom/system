-- Up Migration
-- Карточка 1.8: код из приложения (Т03.10) и вход через Google и Microsoft (Т03.02, Т03.03).
-- Секреты (client secret поставщиков, секрет кода каждого человека) здесь не хранятся: они за швом секретов,
-- строками "system_secret" (google.client_secret, microsoft.client_secret, totp.<id человека>), как ключ почты в 1.4.

-- Настройки входа (Э88 «Вход», Э84 «Сторонние сервисы»): одна строка на установку.
CREATE TABLE "login_settings" (
  "id" uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "single" boolean DEFAULT true NOT NULL UNIQUE CHECK ("single"),
  -- Один переключатель на установку; по умолчанию выключен.
  "totpEnabled" boolean DEFAULT false NOT NULL,
  "googleClientId" text DEFAULT '' NOT NULL,
  "microsoftClientId" text DEFAULT '' NOT NULL,
  "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- Код из приложения человека: подтверждён ли секрет и номер последнего принятого шага (защита от повтора кода).
CREATE TABLE "user_totp" (
  "userId" uuid NOT NULL PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  "confirmedAt" timestamptz,
  "lastStep" bigint
);
