-- Up Migration
-- Список стёртого и снятых прав (карточка 7.11, #652): вторая его копия, рядом с журналом. Строки приходят из таблицы "removal"
-- основной базы (packages/db/src/removals.ts) и здесь получают сплошной номер и отпечаток прошлой строки: по ним видно, что список
-- целый. Как и запись журнала, строку нельзя изменить и удалить никому.
CREATE TABLE removal (
  number bigint PRIMARY KEY CHECK (number > 0),
  -- id строки основной базы: повторный перенос её узнаёт.
  id uuid NOT NULL UNIQUE,
  at timestamptz NOT NULL,
  kind text NOT NULL,
  subject jsonb NOT NULL,
  state jsonb,
  changed text[] NOT NULL,
  -- sha256 от прошлого отпечатка и этой строки.
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$')
);

CREATE TRIGGER removal_no_change
  BEFORE UPDATE OR DELETE ON removal
  FOR EACH ROW EXECUTE FUNCTION journal_refuse_change();

CREATE TRIGGER removal_no_truncate
  BEFORE TRUNCATE ON removal
  FOR EACH STATEMENT EXECUTE FUNCTION journal_refuse_change();
