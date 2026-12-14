-- Up Migration
-- Очередь заданий (карточка 2.3, Т01.16): точка продолжения задания. Само задание живёт в схеме pgboss
-- (её ставит packages/db/queue-migrations); точку пишет обработчик через шов, и после перезапуска задание
-- продолжается с неё, а не с начала. Идентификатор — id задания pg-boss (UUID).
CREATE TABLE job_checkpoint (
  job_id uuid PRIMARY KEY,
  checkpoint jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Отметки применённых файлов схемы очереди (packages/db/queue-migrations: SQL от pg-boss, ставит migrate()).
CREATE TABLE queue_migration (
  name text PRIMARY KEY,
  run_on timestamptz NOT NULL DEFAULT now()
);
