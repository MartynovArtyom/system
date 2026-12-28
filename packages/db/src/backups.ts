// Резервные копии основной базы (карточка 2.5; Т01.11, Т01.12, Т01.16, Т13.19).
// Здесь — всё, что касается базы: где хранится место копий и итог последней копии, снятие копии (pg_dump)
// и подъём из неё (pg_restore). Куда класть файл (папка или хранилище S3) решает сервер: шов отдаёт ему
// место копий вместе с секретом только через loadTarget. Журнал — отдельная база и в копию не входит.
import { spawn } from 'node:child_process';
import pg from 'pg';
import type { DatabaseConfig } from './config.js';
import { loadAccess } from './access.js';
import { toPoolConfig } from './config.js';
import { isUuid, type FieldChange, type Journal, type JournalActor, type JournalRecord } from './journal.js';
import type { JobActor } from './queue.js';

/** Имя секрета ключа S3 в system_secret (до карточки 2.4 секреты установки живут там). */
export const BACKUP_SECRET = 'backup-s3-secret';

/** Расписание копий (#130): раз в сутки, время UTC. Человек его не настраивает (не входит в 2.5). */
export const BACKUP_SCHEDULE_UTC = '03:00';

/**
 * Инструменты копии и подъёма. В рабочем коде — всегда pg_dump и pg_restore из образа, путь из окружения не читается
 * (карточка 2.16): другие пути передают только тесты, когда на машине другая версия (решение #130 7707705218).
 */
export interface PgTools {
  readonly pgDump: string;
  readonly pgRestore: string;
}
export const PG_TOOLS: PgTools = { pgDump: 'pg_dump', pgRestore: 'pg_restore' };

/** Срок хранения копий в днях (карточка 6.154; Т01.21): его задаёт Мастер или роль с правом, иначе — по умолчанию. */
export const BACKUP_KEEP_DAYS = { default: 10, min: 1, max: 365 } as const;
/** Сколько самых новых копий остаётся в пределах срока сверх последней каждого дня. */
export const BACKUP_KEEP_NEWEST = 10;

// Удачная последняя строка сама и есть последняя удачная: её могла записать версия, которая столбцов ok_* не знает.
const OK_NAME = `CASE WHEN "backup_last"."ok" THEN "backup_last"."name" ELSE "backup_last"."ok_name" END`;
const OK_AT = `CASE WHEN "backup_last"."ok" THEN "backup_last"."at" ELSE "backup_last"."ok_at" END`;

/** Последняя удачная копия. */
export interface BackupLastOk {
  readonly name: string;
  readonly at: Date;
  /** Место копий после неё не меняли: файл должен лежать там, куда смотрит Система. */
  readonly sameTarget: boolean;
}

/** Место копий, как его видит человек: секрет — только признак «задан». */
export type BackupTargetView =
  | { readonly kind: 'server'; readonly hasSecret: false }
  | {
      readonly kind: 's3';
      readonly endpoint: string;
      readonly bucket: string;
      readonly prefix: string;
      readonly accessKeyId: string;
      readonly hasSecret: boolean;
    };

/** Место копий для работы сервера: с секретом. Наружу Системы не отдаётся. */
export type BackupTarget =
  | { readonly kind: 'server' }
  | {
      readonly kind: 's3';
      readonly endpoint: string;
      readonly bucket: string;
      readonly prefix: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
    };

/** Что сохраняет Мастер. Без secretAccessKey у s3 остаётся прежний секрет. */
export type BackupTargetInput =
  | { readonly kind: 'server' }
  | {
      readonly kind: 's3';
      readonly endpoint: string;
      readonly bucket: string;
      readonly prefix: string;
      readonly accessKeyId: string;
      readonly secretAccessKey?: string;
    };

/** Итог последней копии. */
export interface BackupLast {
  readonly at: Date;
  readonly name: string;
  readonly sizeBytes: number | null;
  readonly ok: boolean;
  /** Причина неудачной копии; у удачной — null. */
  readonly error: string | null;
  /** Копия удалась, но старые не удалились (решение тимлида #130 7707133231): причина очистки, иначе null. */
  readonly cleanupError: string | null;
  /** Код причины неудачи и техническая подробность (карточка 2.12); у удачной — null. */
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
  /** Код причины сбоя очистки и подробность; без сбоя — null. */
  readonly cleanupErrorCode: string | null;
  readonly cleanupErrorDetail: string | null;
  /** Снимок хранилища ключей (карточка 2.13): вошёл, не нужен (кода нет) или пропущен; у копий до 2.13 — null. */
  readonly keysState: BackupKeysState | null;
  /** Код причины пропуска снимка; иначе null. */
  readonly keysReason: string | null;
  /** Файлы людей (карточка 5.2): вошли или нет; у копий до 5.2 — null. */
  readonly filesState: BackupFilesState | null;
  readonly filesReason: string | null;
}

export type BackupFilesState = 'included' | 'skipped';
export type BackupKeysState = 'included' | 'none' | 'skipped';

export interface BackupResult {
  readonly name: string;
  readonly sizeBytes: number | null;
  readonly ok: boolean;
  readonly error?: string;
  /** Копия записана, но старые не удалились: копия удалась, причина очистки — в журнал (поле cleanup-error). */
  readonly cleanupError?: string;
  /** Код причины (карточка 2.12) и техническая подробность — для экрана; фраза error/cleanupError — для журнала. */
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly cleanupErrorCode?: string;
  readonly cleanupErrorDetail?: string;
  /** Снимок хранилища ключей рядом с копией (карточка 2.13); причина пропуска — код из закрытого списка сервера. */
  readonly keys?: { readonly state: BackupKeysState; readonly reason?: string };
  /** Файлы людей рядом с копией (карточка 5.2); причина пропуска — код из закрытого списка сервера. */
  readonly files?: { readonly state: BackupFilesState; readonly reason?: string };
}

export class BackupsForbiddenError extends Error {
  readonly code = 'BACKUPS_FORBIDDEN';
  constructor() {
    super('копии: только Мастер');
  }
}

export interface Backups {
  /** Место копий для экрана и адресов (только Мастер). */
  viewTarget(viewer: { id: string }): Promise<BackupTargetView>;
  /** Итог последней копии (только Мастер). */
  last(viewer: { id: string }): Promise<BackupLast | null>;
  /** Место копий с секретом — для пробной записи и самой копии. Только для сервера. */
  loadTarget(): Promise<BackupTarget>;
  /**
   * Сохранить место (пробную запись сервер делает до вызова, по loadTarget + вводу). Смена пишется в журнал
   * (settings.changed, setting backup-target) до фиксации; секрет — только «задан / заменён».
   */
  saveTarget(input: BackupTargetInput, by: JournalActor): Promise<BackupTargetView>;
  /** Срок хранения копий: Мастер и роль с правом менять его. */
  viewKeepDays(viewer: { id: string }): Promise<number>;
  /** Сохранить срок (целое в пределах BACKUP_KEEP_DAYS); смена — в журнал до фиксации. */
  saveKeepDays(days: number, by: JournalActor): Promise<number>;
  /** Действующий срок. Только для сервера: уборка копий и предупреждения об удалении. */
  keepDays(): Promise<number>;
  /** Последняя удачная копия; не было — null. Только для сервера. */
  lastOk(): Promise<BackupLastOk | null>;
  /** С какого времени копий нет: последняя удачная, а без неё — установка Системы. Только для сервера. */
  okSince(): Promise<Date | null>;
  /** Записать итог копии: backup.completed или backup.failed (с причиной) в журнал, затем последний итог. */
  recordResult(result: BackupResult, actor: JobActor): Promise<void>;
  /** Снять копию основной базы в файл (pg_dump, пользовательский формат). Журнала в ней нет: он в другой базе. */
  dump(file: string, signal?: AbortSignal): Promise<void>;
}

const s3Shape = (r: { endpoint: string | null; bucket: string | null; prefix: string | null; access_key_id: string | null }) => ({
  endpoint: r.endpoint ?? '',
  bucket: r.bucket ?? '',
  prefix: r.prefix ?? '',
  accessKeyId: r.access_key_id ?? '',
});

type TargetRow = { kind: 'server' | 's3'; endpoint: string | null; bucket: string | null; prefix: string | null; access_key_id: string | null };

/** «Было → стало» места копий для журнала: только изменённые поля; секрет — «задан / заменён». */
export function backupTargetChange(prev: TargetRow | null, next: BackupTargetInput, hadSecret: boolean): Record<string, FieldChange> {
  const out: Record<string, FieldChange> = {};
  const was = (v: string | null | undefined): string | null => (v === undefined || v === null || v === '' ? null : v);
  const before = prev ?? { kind: 'server' as const, endpoint: null, bucket: null, prefix: null, access_key_id: null };
  const after = next.kind === 's3' ? next : { endpoint: null, bucket: null, prefix: null, accessKeyId: null };
  if (before.kind !== next.kind) out['backup-kind'] = { before: before.kind, after: next.kind };
  const pairs: [string, string | null, string | null][] = [
    ['backup-endpoint', before.endpoint, after.endpoint],
    ['backup-bucket', before.bucket, after.bucket],
    ['backup-prefix', before.prefix, after.prefix],
    ['backup-access-id', before.access_key_id, after.accessKeyId],
  ];
  for (const [field, b, a] of pairs) if (was(b) !== was(a)) out[field] = { before: was(b), after: was(a) };
  if (next.kind === 's3' && next.secretAccessKey !== undefined && next.secretAccessKey !== '') {
    out['backup-secret'] = { before: hadSecret ? 'set' : 'none', after: 'replaced' };
  } else if (next.kind === 'server' && hadSecret) {
    out['backup-secret'] = { before: 'set', after: 'none' };
  }
  return out;
}

function personOf(actor: JobActor): JournalRecord['person'] {
  return actor.kind === 'person' ? { id: actor.id, label: actor.email } : { id: null, label: 'system' };
}

export function createBackups(
  config: DatabaseConfig,
  pool: pg.Pool,
  journal: Journal,
  isMaster: (viewer: { id: string }) => Promise<boolean>,
  tools: PgTools = PG_TOOLS,
): Backups {
  async function requireMaster(viewer: { id: string }): Promise<void> {
    if (!(await isMaster(viewer))) throw new BackupsForbiddenError();
  }

  async function requireKeepRight(q: pg.Pool | pg.PoolClient, viewer: { id: string }): Promise<void> {
    if (!isUuid(viewer.id) || !(await loadAccess(q, viewer.id)).backupKeep) throw new BackupsForbiddenError();
  }

  async function readKeepDays(q: pg.Pool | pg.PoolClient): Promise<number> {
    const r = await q.query<{ days: number }>('SELECT "days" FROM "backup_keep"');
    return r.rows[0]?.days ?? BACKUP_KEEP_DAYS.default;
  }

  async function readTarget(q: pg.Pool | pg.PoolClient, lock = false): Promise<TargetRow | null> {
    const r = await q.query<TargetRow>(
      `SELECT "kind", "endpoint", "bucket", "prefix", "access_key_id" FROM "backup_target"${lock ? ' FOR UPDATE' : ''}`,
    );
    return r.rows[0] ?? null;
  }

  async function readSecret(q: pg.Pool | pg.PoolClient, lock = false): Promise<string> {
    const r = await q.query<{ value: string }>(`SELECT "value" FROM "system_secret" WHERE "name" = $1${lock ? ' FOR UPDATE' : ''}`, [
      BACKUP_SECRET,
    ]);
    return r.rows[0]?.value ?? '';
  }

  function toView(row: TargetRow | null, hasSecret: boolean): BackupTargetView {
    if (row === null || row.kind === 'server') return { kind: 'server', hasSecret: false };
    return { kind: 's3', ...s3Shape(row), hasSecret };
  }

  return {
    async viewTarget(viewer) {
      await requireMaster(viewer);
      return toView(await readTarget(pool), (await readSecret(pool)) !== '');
    },

    async last(viewer) {
      await requireMaster(viewer);
      const r = await pool.query<{
        at: Date;
        name: string;
        size_bytes: string | null;
        ok: boolean;
        error: string | null;
        cleanup_error: string | null;
        error_code: string | null;
        error_detail: string | null;
        cleanup_error_code: string | null;
        cleanup_error_detail: string | null;
        keys_state: BackupKeysState | null;
        keys_reason: string | null;
        files_state: BackupFilesState | null;
        files_reason: string | null;
      }>(
        `SELECT "at", "name", "size_bytes", "ok", "error", "cleanup_error", "error_code", "error_detail", "cleanup_error_code", "cleanup_error_detail",
           "keys_state", "keys_reason", "files_state", "files_reason"
         FROM "backup_last"`,
      );
      const row = r.rows[0];
      if (!row) return null;
      return {
        at: row.at,
        name: row.name,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        ok: row.ok,
        error: row.error,
        cleanupError: row.cleanup_error,
        errorCode: row.error_code,
        errorDetail: row.error_detail,
        cleanupErrorCode: row.cleanup_error_code,
        cleanupErrorDetail: row.cleanup_error_detail,
        keysState: row.keys_state,
        keysReason: row.keys_reason,
        filesState: row.files_state,
        filesReason: row.files_reason,
      };
    },

    async loadTarget() {
      const row = await readTarget(pool);
      if (row === null || row.kind === 'server') return { kind: 'server' };
      return { kind: 's3', ...s3Shape(row), secretAccessKey: await readSecret(pool) };
    },

    async saveTarget(input, by) {
      await requireMaster(by);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const prev = await readTarget(client, true);
        const hadSecret = (await readSecret(client, true)) !== '';
        if (input.kind === 'server') {
          await client.query(
            `INSERT INTO "backup_target" ("kind", "updated_at") VALUES ('server', now())
             ON CONFLICT ("single") DO UPDATE SET "kind" = 'server', "endpoint" = NULL, "bucket" = NULL, "prefix" = NULL,
               "access_key_id" = NULL, "updated_at" = now()`,
          );
          await client.query('DELETE FROM "system_secret" WHERE "name" = $1', [BACKUP_SECRET]);
        } else {
          await client.query(
            `INSERT INTO "backup_target" ("kind", "endpoint", "bucket", "prefix", "access_key_id", "updated_at")
             VALUES ('s3', $1, $2, $3, $4, now())
             ON CONFLICT ("single") DO UPDATE SET "kind" = 's3', "endpoint" = EXCLUDED."endpoint", "bucket" = EXCLUDED."bucket",
               "prefix" = EXCLUDED."prefix", "access_key_id" = EXCLUDED."access_key_id", "updated_at" = now()`,
            [input.endpoint, input.bucket, input.prefix, input.accessKeyId],
          );
          if (input.secretAccessKey !== undefined && input.secretAccessKey !== '') {
            await client.query(
              `INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2)
               ON CONFLICT ("name") DO UPDATE SET "value" = EXCLUDED."value"`,
              [BACKUP_SECRET, input.secretAccessKey],
            );
          } else if (!hadSecret) {
            throw new Error('копии: у места s3 нет секрета ключа');
          }
        }
        const change = backupTargetChange(prev, input, hadSecret);
        if (Object.keys(change).length > 0) {
          await journal.record({
            action: 'settings.changed',
            person: { id: by.id, label: by.email },
            object: { type: 'setting', id: 'backup-target' },
            change,
          });
        }
        await client.query('COMMIT');
        const hasSecret = input.kind === 's3';
        return toView(await readTarget(pool), hasSecret);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async viewKeepDays(viewer) {
      await requireKeepRight(pool, viewer);
      return readKeepDays(pool);
    },

    async saveKeepDays(days, by) {
      if (!Number.isInteger(days) || days < BACKUP_KEEP_DAYS.min || days > BACKUP_KEEP_DAYS.max) throw new Error('копии: срок вне пределов');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await requireKeepRight(client, by);
        // Строки может ещё не быть, поэтому замок — на таблицу: «было» в журнале не расходится с соседней сменой.
        await client.query('LOCK TABLE "backup_keep" IN SHARE ROW EXCLUSIVE MODE');
        const before = await readKeepDays(client);
        if (before !== days) {
          await client.query(
            `INSERT INTO "backup_keep" ("days") VALUES ($1) ON CONFLICT ("single") DO UPDATE SET "days" = EXCLUDED."days", "updated_at" = now()`,
            [days],
          );
          await journal.record({
            action: 'settings.changed',
            person: { id: by.id, label: by.email },
            object: { type: 'setting', id: 'backup-keep' },
            change: { 'backup-days': { before, after: days } },
          });
        }
        await client.query('COMMIT');
        return days;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    keepDays: () => readKeepDays(pool),

    async lastOk() {
      const r = await pool.query<{ name: string; at: Date; same: boolean }>(
        `SELECT "name", "at", NOT EXISTS (SELECT 1 FROM "backup_target" t WHERE t."updated_at" >= l."at") AS "same"
         FROM (SELECT ${OK_NAME} AS "name", ${OK_AT} AS "at" FROM "backup_last") l WHERE "name" IS NOT NULL AND "at" IS NOT NULL`,
      );
      const row = r.rows[0];
      return row ? { name: row.name, at: row.at, sameTarget: row.same } : null;
    },

    async okSince() {
      const r = await pool.query<{ at: Date | null }>(`SELECT coalesce((SELECT ${OK_AT} FROM "backup_last"), (SELECT "installedAt" FROM "installation")) AS "at"`);
      return r.rows[0]?.at ?? null;
    },

    async recordResult(result, actor) {
      const change: Record<string, FieldChange> = { 'backup-name': { after: result.name } };
      if (result.sizeBytes !== null) change['backup-size'] = { after: result.sizeBytes };
      if (!result.ok) change['reason'] = { after: (result.error ?? 'unknown').slice(0, 500) };
      if (result.ok && result.cleanupError) change['cleanup-error'] = { after: result.cleanupError.slice(0, 500) };
      // Вошли ли ключи (#154 п. 7). Имена полей без «key»/«code»: такие журнал прячет как секрет.
      if (result.keys) {
        change['backup-vault'] = { after: result.keys.state };
        if (result.keys.state === 'skipped' && result.keys.reason) change['vault-reason'] = { after: result.keys.reason.slice(0, 64) };
      }
      if (result.files) {
        change['backup-files'] = { after: result.files.state };
        if (result.files.state === 'skipped' && result.files.reason) change['files-reason'] = { after: result.files.reason.slice(0, 64) };
      }
      await journal.record({
        action: result.ok ? 'backup.completed' : 'backup.failed',
        person: personOf(actor),
        via: { kind: 'system', id: 'backup', label: 'backup' },
        object: { type: 'backup', id: result.name },
        change,
      });
      const cut = (v: string | undefined, n: number): string | null => (v ? v.slice(0, n) : null);
      const failed = !result.ok;
      const cleanup = result.ok && Boolean(result.cleanupError);
      const keysState = result.keys?.state ?? null;
      const keysReason = result.keys?.state === 'skipped' ? cut(result.keys.reason ?? 'unavailable', 64) : null;
      const filesState = result.files?.state ?? null;
      const filesReason = result.files?.state === 'skipped' ? cut(result.files.reason ?? 'unavailable', 64) : null;
      await pool.query(
        `INSERT INTO "backup_last" ("at", "name", "size_bytes", "ok", "error", "cleanup_error", "error_code", "error_detail", "cleanup_error_code", "cleanup_error_detail",
           "keys_state", "keys_reason", "files_state", "files_reason", "ok_name", "ok_at")
         VALUES (now(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CASE WHEN $3::boolean THEN $1 END, CASE WHEN $3::boolean THEN now() END)
         ON CONFLICT ("single") DO UPDATE SET "at" = now(), "name" = EXCLUDED."name", "size_bytes" = EXCLUDED."size_bytes",
           "ok" = EXCLUDED."ok", "error" = EXCLUDED."error", "cleanup_error" = EXCLUDED."cleanup_error",
           "error_code" = EXCLUDED."error_code", "error_detail" = EXCLUDED."error_detail",
           "cleanup_error_code" = EXCLUDED."cleanup_error_code", "cleanup_error_detail" = EXCLUDED."cleanup_error_detail",
           "keys_state" = EXCLUDED."keys_state", "keys_reason" = EXCLUDED."keys_reason",
           "files_state" = EXCLUDED."files_state", "files_reason" = EXCLUDED."files_reason",
           "ok_name" = coalesce(EXCLUDED."ok_name", ${OK_NAME}), "ok_at" = coalesce(EXCLUDED."ok_at", ${OK_AT})`,
        [
          result.name,
          result.sizeBytes,
          result.ok,
          failed ? (result.error ?? 'unknown').slice(0, 500) : null,
          cleanup ? cut(result.cleanupError, 500) : null,
          failed ? cut(result.errorCode ?? 'failed', 64) : null,
          failed ? cut(result.errorDetail, 500) : null,
          cleanup ? cut(result.cleanupErrorCode ?? 'failed', 64) : null,
          cleanup ? cut(result.cleanupErrorDetail, 500) : null,
          keysState,
          keysReason,
          filesState,
          filesReason,
        ],
      );
    },

    async dump(file, signal) {
      await runTool(tools.pgDump, ['--format=custom', '--no-password', `--file=${file}`], config, signal);
    },
  };
}

/** Аргументы и окружение для pg_dump / pg_restore: пароль — только в окружении процесса, не в строке команды. */
function toolTarget(config: DatabaseConfig): { args: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { ...process.env, PGAPPNAME: 'system-backup', PGCONNECT_TIMEOUT: '10' };
  if ('connectionString' in config) return { args: [`--dbname=${config.connectionString}`], env };
  env['PGPASSWORD'] = config.password;
  return {
    args: [`--host=${config.host}`, `--port=${config.port}`, `--username=${config.user}`, `--dbname=${config.database}`],
    env,
  };
}

/** Запустить pg_dump / pg_restore; ошибка — с последними строками его вывода ошибок (без пароля: его там нет). */
function runTool(command: string, args: string[], config: DatabaseConfig, signal?: AbortSignal): Promise<void> {
  const target = toolTarget(config);
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args, ...target.args], { env: target.env, stdio: ['ignore', 'ignore', 'pipe'], signal });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.on('error', (err) => reject(new Error(`${command}: ${err.message}`, { cause: err })));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      const tail = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500);
      reject(new Error(`${command}: код ${code ?? 'signal'}${tail ? `: ${tail}` : ''}`));
    });
  });
}

/** Почему restore отказал (код для команды и тестов). */
export class RestoreRefusedError extends Error {
  constructor(
    readonly reason: 'not-empty' | 'server-running',
    message: string,
  ) {
    super(message);
  }
}

/** Имена приложений, которыми подключается работающий сервер Системы (основной пул и очередь). */
const SERVER_APP_NAMES = ['system', 'system-queue'];

/**
 * Проверки до подъёма (карточка 2.13: restore проверяет базу раньше, чем поднимает хранилище ключей): непустая база
 * без force и работающий сервер — RestoreRefusedError. Ничего не меняет.
 */
export async function checkRestoreTarget(config: DatabaseConfig, options: { force?: boolean } = {}): Promise<void> {
  const client = new pg.Client({ ...toPoolConfig(config), application_name: 'system-restore' });
  await client.connect();
  try {
    await refuseUnsafeRestore(client, options);
  } finally {
    await client.end();
  }
}

async function refuseUnsafeRestore(client: pg.Client, options: { force?: boolean }): Promise<void> {
  // Пустая (решение тимлида #130 7701152559): установка не завершена и людей нет, в том числе база без миграций.
  let notEmpty = false;
  for (const table of ['installation', 'user']) {
    const exists = await client.query<{ t: string | null }>('SELECT to_regclass($1)::text AS t', [`public."${table}"`]);
    if (!exists.rows[0]?.t) continue;
    const rows = await client.query(`SELECT 1 FROM "${table}" LIMIT 1`);
    if (rows.rowCount !== 0) notEmpty = true;
  }
  if (notEmpty && !options.force) {
    throw new RestoreRefusedError('not-empty', 'база не пустая (есть установка или люди): подъём из копии сотрёт её данные; повторите с --force');
  }
  // Работающий сервер — после проверки пустоты: на непустой базе без --force ответ всегда «не пустая» (код 2).
  const running = await client.query<{ n: string }>(
    'SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = ANY($1) AND pid <> pg_backend_pid()',
    [SERVER_APP_NAMES],
  );
  if (Number(running.rows[0]?.n ?? 0) > 0) {
    throw new RestoreRefusedError('server-running', 'к базе подключён работающий сервер Системы: остановите его и повторите');
  }
}

/**
 * Подъём основной базы из копии (Т01.16). Пустая база — установка не завершена (нет строки installation);
 * непустую поднимает только force. Пока к базе подключён работающий сервер Системы — отказ даже с force.
 * Схемы public и pgboss сносятся и поднимаются из копии; миграции до версии образа догоняет вызывающий (migrate).
 */
export async function restoreDatabase(
  config: DatabaseConfig,
  file: string,
  options: { force?: boolean; tools?: PgTools } = {},
): Promise<void> {
  const client = new pg.Client({ ...toPoolConfig(config), application_name: 'system-restore' });
  await client.connect();
  try {
    await refuseUnsafeRestore(client, options);
    await client.query('DROP SCHEMA IF EXISTS pgboss CASCADE');
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
  await runTool(
    (options.tools ?? PG_TOOLS).pgRestore,
    ['--no-password', '--exit-on-error', '--no-owner', '--no-privileges', '--single-transaction', file],
    config,
  );
}
