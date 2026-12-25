-- Up Migration
-- Личный файл отмечен «публичным» без «поделиться» (карточка 5.26, #395; Т16.69, Т11.34): название видят все, содержимое — только автор,
-- и Мастеру оно не открыто. Только расширение: без признака такой файл — обычный личный, закрыт целиком.
ALTER TABLE "thing" ADD COLUMN "titleOpen" boolean NOT NULL DEFAULT false;
ALTER TABLE "thing" ADD CONSTRAINT "thing_titleOpen_check" CHECK (NOT "titleOpen" OR ("personalOrigin" AND "visibility" = 'public' AND "kind" = 'file'));
