-- Up Migration
-- Итог ответа сверх статуса (карточка 3.24; Т05.24, Т02.12, Т02.38; договор #256 7945651940, решения 7945666177 и
-- 7945879159): { cut } — законченный ответ неполный; { limit } — снимок лимита трат на момент отказа. Прежние сообщения —
-- NULL: узнать про них уже нельзя. Остановленный ответ пока без итога; ему понадобится filesNotSent карточки 5.4.
ALTER TABLE "chat_message" ADD COLUMN "outcome" jsonb
  CHECK ("outcome" IS NULL OR (jsonb_typeof("outcome") = 'object' AND "role" = 'agent' AND "status" IN ('done', 'error', 'stopped')));
