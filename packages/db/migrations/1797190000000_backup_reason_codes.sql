-- Up Migration
-- Причины неудачи копии и сбоя очистки кодом (карточка 2.12): экран показывает текст на языке человека по коду,
-- техническая подробность — отдельно. Прежние столбцы error и cleanup_error остаются фразой для журнала.
ALTER TABLE "backup_last"
  ADD COLUMN "error_code" text,
  ADD COLUMN "error_detail" text,
  ADD COLUMN "cleanup_error_code" text,
  ADD COLUMN "cleanup_error_detail" text;
