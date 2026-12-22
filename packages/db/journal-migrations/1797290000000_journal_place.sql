-- Up Migration
-- Место записи в переписке (карточка 3.16; Т13.05, Т13.06; договор #229 7928511351, принят 7928519524): чат и
-- сообщение, где родилось действие. Пусто — места нет (все записи до 3.16 и действия не из чата). Открывается
-- ли место смотрящему, решает ядро при чтении по правилу чтения переписки; сами id наружу закрытому не отдаются.
-- Только добавляющая миграция: запись по-прежнему не правится и не удаляется (триггер не трогается).
ALTER TABLE journal_entry
  ADD COLUMN place_chat_id uuid,
  ADD COLUMN place_message_id uuid,
  ADD CONSTRAINT journal_entry_place_message_with_chat CHECK (place_message_id IS NULL OR place_chat_id IS NOT NULL);
