-- Up Migration
-- Скилл, названный у сообщения (карточка 6.78; Т07.34; договор #504 8069578502). Он предписан, поэтому "how" у него 'prescribed', а что
-- именно названный — здесь: прежний список значений "how" без удаления ограничения не расширить, миграции же только добавляют.
ALTER TABLE "answer_skill" ADD COLUMN "named" boolean NOT NULL DEFAULT false CHECK (NOT "named" OR "how" = 'prescribed');
