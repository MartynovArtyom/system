-- Up Migration
-- Плитки главного экрана человека (карточка 1.5; Т04.09, Т04.13): набор и порядок, свои у каждого.
-- user_id — UUID человека из таблицы входа "user" (карточка 1.3); человека нет — нет и его плиток.
-- Проверку набора (какие плитки бывают, «Система» только по праву) делает сервер; здесь — только хранение.
CREATE TABLE user_tiles (
  user_id uuid PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  tile_order text[] NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
