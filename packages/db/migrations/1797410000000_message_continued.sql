-- Up Migration
-- Агент идёт по пунктам плана сам (карточка 6.59; Т07.49): этот ответ начат без нового сообщения человека. Отдельным столбцом, а не в
-- outcome: итог бывает только у законченного, а признак нужен с начала ответа и должен пережить остановку сервера.
ALTER TABLE "chat_message" ADD COLUMN "continued" boolean NOT NULL DEFAULT false CHECK (NOT "continued" OR "role" = 'agent');
