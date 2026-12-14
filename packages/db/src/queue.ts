// Очередь заданий (карточка 2.3; Т01.16 — незаконченные запуски продолжаются с последней точки).
// Движок — pg-boss (схема pgboss в основной базе, ставится миграциями packages/db/queue-migrations, а не при старте).
// Наружу шва типы pg-boss не выходят: здесь интерфейс JobQueue — определить вид задания, поставить, расписание,
// список для Мастера. Точка продолжения — данные, которые обработчик сохраняет сам (таблица job_checkpoint).
// Постановка, сбой и завершение пишутся в журнал (карточка 2.2).
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { PgBoss } from 'pg-boss';
import { toPoolConfig, type DatabaseConfig } from './config.js';
import type { FieldChange, Journal, JournalRecord, JsonValue } from './journal.js';

/** Схема pg-boss: её ставят только файлы packages/db/queue-migrations (SQL от самой библиотеки). */
export const QUEUE_SCHEMA = 'pgboss';
export const QUEUE_MIGRATIONS_DIR = fileURLToPath(new URL('../queue-migrations/', import.meta.url));
/** Отметки применённых файлов очереди (таблица создаётся основной миграцией 1797160000000_job_checkpoint). */
const QUEUE_MIGRATIONS_TABLE = 'queue_migration';
/** Замок на время установки схемы очереди: два экземпляра сервера при выкатке ждут друг друга. */
const QUEUE_MIGRATE_LOCK = 1_797_160_001;
/** Файл очереди: <номер>_pgboss_v<версия схемы pg-boss>.sql. */
const QUEUE_FILE = /^(\d+)_pgboss_v(\d+)\.sql$/;

/** Имена файлов очереди без расширения, по порядку. */
export async function listQueueMigrations(dir: string = QUEUE_MIGRATIONS_DIR): Promise<string[]> {
  return (await readdir(dir))
    .filter((f) => QUEUE_FILE.test(f))
    .sort()
    .map((f) => f.slice(0, -'.sql'.length));
}

/**
 * Применить файлы очереди, которых ещё нет в отметках. Файл — SQL pg-boss как есть (со своими BEGIN/COMMIT).
 * Если схема уже стоит этой или более новой версии (сбой между файлом и отметкой), файл не повторяется — только отметка.
 */
export async function migrateQueue(client: pg.PoolClient, dir: string = QUEUE_MIGRATIONS_DIR): Promise<string[]> {
  const names = await listQueueMigrations(dir);
  const applied: string[] = [];
  await client.query('SELECT pg_advisory_lock($1)', [QUEUE_MIGRATE_LOCK]);
  try {
    const done = new Set((await client.query<{ name: string }>(`SELECT name FROM ${QUEUE_MIGRATIONS_TABLE}`)).rows.map((r) => r.name));
    for (const name of names) {
      if (done.has(name)) continue;
      const version = Number(QUEUE_FILE.exec(`${name}.sql`)?.[2]);
      if ((await installedQueueVersion(client)) < version) {
        await client.query(await readFile(`${dir}/${name}.sql`, 'utf8'));
      }
      await client.query(`INSERT INTO ${QUEUE_MIGRATIONS_TABLE} (name) VALUES ($1)`, [name]);
      applied.push(name);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [QUEUE_MIGRATE_LOCK]);
  }
  return applied;
}

async function installedQueueVersion(client: pg.PoolClient | pg.Pool): Promise<number> {
  const t = await client.query<{ t: string | null }>('SELECT to_regclass($1) AS t', [`${QUEUE_SCHEMA}.version`]);
  if (t.rows[0]?.t == null) return 0;
  const r = await client.query<{ v: string | null }>(`SELECT max(version::int)::text AS v FROM ${QUEUE_SCHEMA}.version`);
  return Number(r.rows[0]?.v ?? 0);
}

/** Все файлы очереди отмечены. Не бросает. */
export async function queueMigrated(pool: pg.Pool, dir: string = QUEUE_MIGRATIONS_DIR): Promise<boolean> {
  try {
    const names = await listQueueMigrations(dir);
    const r = await pool.query<{ name: string }>(`SELECT name FROM ${QUEUE_MIGRATIONS_TABLE}`);
    const have = new Set(r.rows.map((x) => x.name));
    return names.every((n) => have.has(n));
  } catch {
    return false;
  }
}

/** От чьего имени идёт задание (Т13.01): человек или сама Система. */
export type JobActor = { readonly kind: 'person'; readonly id: string; readonly email: string } | { readonly kind: 'system' };

/** Что видит обработчик. */
export interface JobRun<T extends JsonValue = JsonValue> {
  readonly id: string;
  readonly name: string;
  readonly data: T;
  readonly actor: JobActor;
  /** Номер попытки, с 1. */
  readonly attempt: number;
  /** Последняя сохранённая точка или null, если задание ещё не сохраняло ни одной. */
  readonly checkpoint: JsonValue | null;
  /** Сохранить точку: после перезапуска задание продолжится с неё. */
  saveCheckpoint(checkpoint: JsonValue): Promise<void>;
  /** Сервер останавливается или задание больше не наше: обработчик прекращает работу на ближайшем шаге. */
  readonly signal: AbortSignal;
}

export interface JobDefinition<T extends JsonValue = JsonValue> {
  readonly name: string;
  readonly handler: (run: JobRun<T>) => Promise<void>;
  /** Повторов после сбоя (попыток всего — на одну больше). По умолчанию 3. */
  readonly retryLimit?: number;
  /** Пауза перед повтором, секунды. По умолчанию 0. */
  readonly retryDelaySeconds?: number;
  /** Как часто обработчик подаёт признак жизни; без него дольше этого задание считается брошенным. Не меньше 10. */
  readonly heartbeatSeconds?: number;
}

/** Расписание: каждые N минут или раз в сутки в ЧЧ:ММ (UTC). Пропущенный за простой запуск — один раз. */
export type JobSchedule = { readonly everyMinutes: number } | { readonly at: string };

export type JobState = 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';

export interface JobInfo {
  readonly id: string;
  readonly name: string;
  readonly state: JobState;
  /** Сколько раз обработчик брал задание. */
  readonly attempts: number;
  readonly checkpoint: JsonValue | null;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
  /** Причина последнего сбоя (у «неудачно» — почему). */
  readonly error: string | null;
}

export interface JobQueue {
  /** Вид задания с обработчиком; до start(). */
  define<T extends JsonValue>(definition: JobDefinition<T>): void;
  /** Начать брать задания (и запускать расписания). */
  start(): Promise<void>;
  /** Перестать брать задания; идущие получают signal и прерываются на ближайшем шаге, потом повторяются с точки. */
  stop(): Promise<void>;
  /** Поставить задание; запись в журнал в той же операции: журнал не записал — задание не поставлено. */
  enqueue(name: string, data: JsonValue, actor: JobActor): Promise<string>;
  /** Расписание для вида задания (действующее лицо — Система). Повторный вызов меняет расписание. */
  schedule(name: string, when: JobSchedule, data?: JsonValue): Promise<void>;
  /** Задания для Мастера, новые первыми (не больше limit, по умолчанию 100). Без права — JobsForbiddenError. */
  list(viewer: { readonly id: string }, limit?: number): Promise<JobInfo[]>;
}

export class JobsForbiddenError extends Error {
  readonly code = 'JOBS_FORBIDDEN';
  constructor() {
    super('очередь: нет права');
  }
}

export interface JobQueueOptions {
  /** Как часто проверять брошенные задания и сбои, секунды (по умолчанию 10). */
  readonly superviseIntervalSeconds?: number;
  /** Как часто спрашивать новые задания, секунды (по умолчанию 1). */
  readonly pollingIntervalSeconds?: number;
  /** Как часто проверять расписания, секунды (по умолчанию 30). */
  readonly cronIntervalSeconds?: number;
  /** Сколько ждать, пока обработчики остановятся, мс (по умолчанию 5000). */
  readonly stopTimeoutMs?: number;
  readonly log?: (message: string) => void;
}

/** Данные задания в pg-boss: действующее лицо отдельно от данных обработчика. */
interface Envelope {
  readonly actor: JobActor;
  readonly input: JsonValue;
  /** Поставлено расписанием: запись «поставлено» делается при первом запуске. */
  readonly scheduled?: boolean;
}

const MAX_REASON = 500;
const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function cronFor(when: JobSchedule): string {
  if ('everyMinutes' in when) {
    const n = when.everyMinutes;
    if (!Number.isInteger(n) || n < 1 || n > 59) throw new Error('очередь: everyMinutes — целое от 1 до 59');
    return n === 1 ? '* * * * *' : `*/${n} * * * *`;
  }
  const m = HH_MM.exec(when.at);
  if (!m) throw new Error('очередь: at — время ЧЧ:ММ');
  return `${Number(m[2])} ${Number(m[1])} * * *`;
}

function person(actor: JobActor): JournalRecord['person'] {
  return actor.kind === 'person' ? { id: actor.id, label: actor.email } : { id: null, label: 'system' };
}

function reasonOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON)}…` : text;
}

/** Причина из output pg-boss: ошибка обработчика ({ message }) или сбой надзора ({ value: { message } }). */
function messageOf(output: { message?: unknown; value?: { message?: unknown } } | null): string | null {
  if (typeof output?.message === 'string') return output.message;
  if (typeof output?.value?.message === 'string') return output.value.message;
  return null;
}

export function createJobQueue(
  config: DatabaseConfig,
  pool: pg.Pool,
  journal: Journal,
  isMaster: (viewer: { readonly id: string }) => Promise<boolean>,
  options: JobQueueOptions = {},
): JobQueue {
  const log = options.log ?? ((m: string) => console.log(m));
  const pc = toPoolConfig(config);
  const boss = new PgBoss({
    ...('connectionString' in config
      ? { connectionString: config.connectionString }
      : { host: config.host, port: config.port, user: config.user, password: config.password, database: config.database }),
    schema: QUEUE_SCHEMA,
    application_name: 'system-queue',
    max: 4,
    connectionTimeoutMillis: pc.connectionTimeoutMillis ?? 3000,
    // Схему ставят только миграции (карточка 2.3): при старте pg-boss её не создаёт и не меняет.
    migrate: false,
    createSchema: false,
    supervise: true,
    // Брошенные задания (нет признака жизни) ищет проход надзора; он идёт не чаще обоих интервалов.
    superviseIntervalSeconds: options.superviseIntervalSeconds ?? 10,
    monitorIntervalSeconds: options.superviseIntervalSeconds ?? 10,
    cronMonitorIntervalSeconds: options.cronIntervalSeconds ?? 30,
  });
  boss.on('error', (err: Error) => log(`очередь: ${err.message}`));

  const definitions = new Map<string, JobDefinition>();
  const stopping = new AbortController();
  let started = false;

  async function saveCheckpoint(id: string, checkpoint: JsonValue): Promise<void> {
    await pool.query(
      `INSERT INTO job_checkpoint (job_id, checkpoint) VALUES ($1, $2)
       ON CONFLICT (job_id) DO UPDATE SET checkpoint = EXCLUDED.checkpoint, updated_at = now()`,
      [id, JSON.stringify(checkpoint)],
    );
  }

  async function loadCheckpoint(id: string): Promise<JsonValue | null> {
    const r = await pool.query<{ checkpoint: JsonValue }>('SELECT checkpoint FROM job_checkpoint WHERE job_id = $1', [id]);
    return r.rows[0]?.checkpoint ?? null;
  }

  function entry(action: JournalRecord['action'], actor: JobActor, id: string, change: Record<string, FieldChange>): JournalRecord {
    return { action, person: person(actor), via: { kind: 'system', id: 'queue', label: 'queue' }, object: { type: 'job', id }, change };
  }

  async function runOne(def: JobDefinition, job: { id: string; name: string; data: unknown; retryCount: number; signal: AbortSignal }): Promise<void> {
    const env = job.data as Envelope;
    const attempt = job.retryCount + 1;
    const retryLimit = def.retryLimit ?? 3;
    if (env.scheduled && job.retryCount === 0) {
      await journal.record(entry('job.queued', env.actor, job.id, { job: { after: job.name }, schedule: { after: 'on' } }));
    }
    const signal = AbortSignal.any([job.signal, stopping.signal]);
    try {
      if (signal.aborted) throw new Error('interrupted');
      await def.handler({
        id: job.id,
        name: job.name,
        data: env.input,
        actor: env.actor,
        attempt,
        checkpoint: await loadCheckpoint(job.id),
        saveCheckpoint: (cp) => saveCheckpoint(job.id, cp),
        signal,
      });
    } catch (err) {
      // Остановка сервера или потерянное задание — «прервано», а не ошибка обработчика.
      const reason = signal.aborted ? 'interrupted' : reasonOf(err);
      const final = job.retryCount >= retryLimit;
      await journal
        .record(entry('job.failed', env.actor, job.id, { state: { before: 'active', after: final ? 'failed' : 'retry' }, attempt: { after: attempt }, reason: { after: reason } }))
        .catch((e: unknown) => log(`очередь: сбой задания ${job.id} не записан в журнал: ${reasonOf(e)}`));
      throw err instanceof Error ? err : new Error(reason);
    }
    // Журнал не записал завершение — задание не считается завершённым и повторится (с последней точки).
    await journal.record(entry('job.completed', env.actor, job.id, { state: { before: 'active', after: 'completed' }, attempt: { after: attempt } }));
  }

  async function ensureQueue(def: JobDefinition): Promise<void> {
    const queueOptions = {
      retryLimit: def.retryLimit ?? 3,
      retryDelay: def.retryDelaySeconds ?? 0,
      heartbeatSeconds: def.heartbeatSeconds ?? 10,
    };
    await boss.createQueue(def.name, queueOptions);
    await boss.updateQueue(def.name, { retryLimit: queueOptions.retryLimit, retryDelay: queueOptions.retryDelay });
  }

  return {
    define(definition) {
      if (started) throw new Error('очередь: вид задания определяется до start()');
      if (definitions.has(definition.name)) throw new Error(`очередь: вид задания ${definition.name} уже определён`);
      definitions.set(definition.name, definition as JobDefinition);
    },

    async start() {
      if (started) return;
      started = true;
      await boss.start();
      for (const def of definitions.values()) {
        await ensureQueue(def);
        await boss.work(
          def.name,
          { batchSize: 1, pollingIntervalSeconds: options.pollingIntervalSeconds ?? 1 },
          async (jobs: { id: string; name: string; data: unknown; retryCount: number; signal: AbortSignal }[]) => {
            for (const job of jobs) await runOne(def, job);
          },
        );
      }
    },

    async stop() {
      if (!started) return;
      stopping.abort(new Error('interrupted'));
      await boss.stop({ graceful: true, timeout: options.stopTimeoutMs ?? 5000 });
      started = false;
    },

    async enqueue(name, data, actor) {
      if (!definitions.has(name)) throw new Error(`очередь: неизвестный вид задания ${name}`);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const db = { executeSql: (text: string, values?: unknown[]) => client.query(text, values) };
        const id = await boss.send(name, { actor, input: data } satisfies Envelope, { db });
        if (id === null) throw new Error(`очередь: задание ${name} не поставлено`);
        await journal.record(entry('job.queued', actor, id, { job: { after: name } }));
        await client.query('COMMIT');
        return id;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async schedule(name, when, data = null) {
      if (!definitions.has(name)) throw new Error(`очередь: неизвестный вид задания ${name}`);
      const envelope: Envelope = { actor: { kind: 'system' }, input: data, scheduled: true };
      await boss.schedule(name, cronFor(when), envelope, { tz: 'UTC', missed: 'once' });
    },

    async list(viewer, limit = 100) {
      if (!(await isMaster(viewer))) throw new JobsForbiddenError();
      const r = await pool.query<{
        id: string;
        name: string;
        state: JobState;
        retry_count: number;
        started_on: Date | null;
        created_on: Date;
        completed_on: Date | null;
        output: { message?: unknown; value?: { message?: unknown } } | null;
        checkpoint: JsonValue | null;
      }>(
        `SELECT j.id, j.name, j.state::text AS state, j.retry_count, j.started_on, j.created_on, j.completed_on, j.output, c.checkpoint
         FROM ${QUEUE_SCHEMA}.job AS j LEFT JOIN job_checkpoint AS c ON c.job_id = j.id
         WHERE j.name NOT LIKE '\\_\\_%'
         ORDER BY j.created_on DESC, j.id
         LIMIT $1`,
        [Math.max(1, Math.min(500, Math.trunc(limit)))],
      );
      return r.rows.map((row) => ({
        id: row.id,
        name: row.name,
        state: row.state,
        attempts: row.started_on === null ? 0 : row.retry_count + 1,
        checkpoint: row.checkpoint,
        createdAt: row.created_on,
        finishedAt: row.state === 'completed' || row.state === 'failed' || row.state === 'cancelled' ? row.completed_on : null,
        error: row.state === 'failed' || row.state === 'retry' ? messageOf(row.output) : null,
      }));
    },
  };
}
