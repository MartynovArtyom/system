-- Up Migration
-- Снимок хранилища ключей в копии (карточка 2.13; Т01.16, Т08.29): вошли ли ключи в последнюю копию и почему нет.
-- Только расширение: у копий до 2.13 оба столбца пусты, экран их не показывает.
ALTER TABLE "backup_last"
  ADD COLUMN "keys_state" text CHECK ("keys_state" IN ('included', 'none', 'skipped')),
  ADD COLUMN "keys_reason" text;
