-- Up Migration
-- Журнал действий (карточка 2.2; Т13.01–Т13.04, Т13.07, Т13.10, Т13.18, Н.10). Отдельная база (по умолчанию
-- system_journal) рядом с основной: в резервную копию основной базы она не входит (Т13.19).
-- Миграции этой папки применяет владелец базы журнала; приложение пишет и читает под своей учётной записью,
-- которой выданы только INSERT и SELECT (выдачу делает packages/db/src/journal.ts при старте).
-- Запись нельзя изменить и удалить никому, включая владельца таблицы: UPDATE, DELETE и TRUNCATE отклоняет триггер.
-- Только добавляющие миграции, как в основной базе.
CREATE TABLE journal_entry (
  id uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  -- Порядок записей: номер растёт строго по мере записи (время может совпасть до микросекунды).
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  at timestamptz DEFAULT clock_timestamp() NOT NULL,
  -- Действие: код вида (install.completed, auth.sign-in, …).
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$'),
  -- Кто: у каждой записи есть человек (Т13.01). person_id — UUID человека, если он известен;
  -- person_label — его адрес, а для действий до входа (неудачный вход) — введённый адрес.
  person_id uuid,
  person_label text NOT NULL CHECK (length(btrim(person_label)) > 0),
  -- Через кого: действие человека (person) или агента и процесса от его имени (этапы 3 и 6).
  actor_kind text DEFAULT 'person' NOT NULL CHECK (actor_kind IN ('person', 'agent', 'process', 'system')),
  actor_id text,
  actor_label text,
  -- Объект действия (что затронуто).
  object_type text,
  object_id text,
  -- Что изменилось: «было → стало» { поле: { before, after } }. Хранятся данные, а не готовая фраза: запись
  -- не правится никогда, а фразу на языке человека собирает экран (имена полей и значения закрытых списков — коды).
  change jsonb DEFAULT '{}'::jsonb NOT NULL CHECK (jsonb_typeof(change) = 'object')
);

CREATE INDEX journal_entry_at_idx ON journal_entry (at DESC, seq DESC);
CREATE INDEX journal_entry_action_idx ON journal_entry (action, seq DESC);
CREATE INDEX journal_entry_person_idx ON journal_entry (lower(person_label), seq DESC);

-- Хранилище отклоняет правку и удаление записи (Т13.10, Н.10): и учётной записи приложения, и владельцу таблицы.
CREATE FUNCTION journal_refuse_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'журнал: запись нельзя изменить или удалить (%)', TG_OP USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TRIGGER journal_entry_no_change
  BEFORE UPDATE OR DELETE ON journal_entry
  FOR EACH ROW EXECUTE FUNCTION journal_refuse_change();

CREATE TRIGGER journal_entry_no_truncate
  BEFORE TRUNCATE ON journal_entry
  FOR EACH STATEMENT EXECUTE FUNCTION journal_refuse_change();
