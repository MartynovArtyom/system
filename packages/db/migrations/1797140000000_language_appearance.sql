-- Up Migration
-- Язык и оформление (карточка 1.6; Т04.19, Т04.22, Т04.23).
-- user_language: язык, выбранный человеком; нет строки — действует язык встречи установки.
-- installation_appearance: одна строка на установку (singleton всегда true и уникален): язык встречи, основной цвет, логотип.
-- Идентификатор записи — UUID, как у всех записей (правило тимлида в #31).
-- Строки появляются при первом сохранении: после установки таблицы пустые (Т01.01).
CREATE TABLE user_language (
  user_id uuid PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  language text NOT NULL CHECK (language IN ('en', 'uk')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE installation_appearance (
  id uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  singleton boolean NOT NULL DEFAULT true UNIQUE CHECK (singleton),
  language text NOT NULL CHECK (language IN ('en', 'uk')),
  primary_color text CHECK (primary_color ~ '^#[0-9a-f]{6}$'),
  logo_type text CHECK (logo_type IN ('image/png', 'image/svg+xml')),
  logo bytea CHECK (octet_length(logo) <= 524288),
  logo_version uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((logo IS NULL) = (logo_type IS NULL) AND (logo IS NULL) = (logo_version IS NULL))
);
