// Резервные копии (карточка 2.5; Т01.11, Т01.12, Т13.19): адреса для Мастера и задание очереди backup.run.
// База и журнал — в @system/db (шов): место копий, итог, pg_dump. Здесь — HTTP, проверка ввода, пробная запись
// и сама копия: снять во временный файл, положить в место, оставить последние BACKUP_KEEP.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BACKUP_KEEP,
  BACKUP_SCHEDULE_UTC,
  type BackupLast,
  type BackupTarget,
  type BackupTargetInput,
  type BackupTargetView,
  type Backups,
  type JobQueue,
  type JobRun,
} from '@system/db';
import { canOpenSystem, type WhoAmI } from './auth.js';
import { BACKUP_NAME, TargetError, backupName, checkEndpoint, storeFor, type BackupStore } from './backup-store.js';
import { HttpError, readJson } from './http.js';

export const BACKUPS_API = '/api/system/backups';
export const BACKUP_TARGET_API = '/api/system/backups/target';
export const BACKUP_RUN_API = '/api/system/backups/run';

/** Задание очереди: снять копию (по расписанию — Система, по кнопке — человек). */
export const BACKUP_JOB = 'backup.run';

export function isBackupsPath(path: string): boolean {
  return path === BACKUPS_API || path === BACKUP_TARGET_API || path === BACKUP_RUN_API;
}

export interface BackupDeps {
  readonly backups: Backups;
  /** Полный хеш версии Системы: входит в имя копии. */
  readonly version: string;
  /** Папка места server. */
  readonly dir: string;
  /** Место по описанию (для тестов — подмена). */
  readonly storeFor?: (target: BackupTarget, dir: string) => BackupStore;
  readonly now?: () => Date;
}

const storeOf = (deps: BackupDeps, target: BackupTarget): BackupStore => (deps.storeFor ?? storeFor)(target, deps.dir);

/**
 * Снять копию и положить её в место; после успеха удалить всё старше последних BACKUP_KEEP.
 * Копия записана — значит удалась: сбой очистки старых не делает её неудачной и не ставит повтор,
 * его причина идёт в журнал (cleanup-error) и в лог. Неудача записи — backup.failed и повтор очередью.
 */
export async function runBackup(deps: BackupDeps, run: Pick<JobRun, 'actor' | 'signal'>): Promise<void> {
  const name = backupName((deps.now ?? (() => new Date()))(), deps.version);
  const work = await mkdtemp(join(tmpdir(), 'system-backup-'));
  try {
    const file = join(work, name);
    let sizeBytes: number | null = null;
    let store: BackupStore;
    try {
      await deps.backups.dump(file, run.signal);
      sizeBytes = (await stat(file)).size;
      store = storeOf(deps, await deps.backups.loadTarget());
      await store.put(name, file, run.signal);
    } catch (err) {
      const reason = run.signal.aborted ? 'interrupted' : err instanceof Error ? err.message : String(err);
      // Запись итога не должна прятать исходную причину: её сбой — в лог, наружу уходит причина копии.
      await deps.backups.recordResult({ name, sizeBytes, ok: false, error: reason }, run.actor).catch((recordErr: unknown) => {
        console.error(`копии: итог неудачи не записан: ${recordErr instanceof Error ? recordErr.message : String(recordErr)}`);
      });
      throw err;
    }
    let cleanupError: string | undefined;
    try {
      const all = (await store.list(run.signal)).filter((b) => BACKUP_NAME.test(b.name));
      const old = all.slice(0, Math.max(0, all.length - BACKUP_KEEP)).filter((b) => b.name !== name);
      for (const b of old) await store.remove(b.name, run.signal);
    } catch (err) {
      cleanupError = err instanceof Error ? err.message : String(err);
      console.error(`копии: копия ${name} записана, старые не удалены: ${cleanupError}`);
    }
    await deps.backups.recordResult({ name, sizeBytes, ok: true, ...(cleanupError ? { cleanupError } : {}) }, run.actor);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export function defineBackupJob(queue: JobQueue, deps: BackupDeps): void {
  queue.define({ name: BACKUP_JOB, handler: (run) => runBackup(deps, run), retryLimit: 2, retryDelaySeconds: 60, heartbeatSeconds: 30 });
}

/** Расписание: раз в сутки в 03:00 UTC; пропущенный за простой запуск — один раз (очередь, #126). */
export async function scheduleBackups(queue: JobQueue): Promise<void> {
  await queue.schedule(BACKUP_JOB, { at: BACKUP_SCHEDULE_UTC });
}

function send(res: ServerResponse, status: number, body: unknown, head = false, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(head ? undefined : JSON.stringify(body));
}

function lastView(last: BackupLast | null): Record<string, unknown> | null {
  if (!last) return null;
  const out: Record<string, unknown> = { at: last.at.toISOString(), name: last.name, sizeBytes: last.sizeBytes, ok: last.ok };
  if (!last.ok && last.error) out['error'] = last.error;
  // Копия удалась, старые не удалились (#130 7707133231): отдельное поле, error — только у неудачной.
  if (last.ok && last.cleanupError) out['cleanupError'] = last.cleanupError;
  return out;
}

function stateView(target: BackupTargetView, last: BackupLast | null): Record<string, unknown> {
  return { target, schedule: { everyDayAtUtc: BACKUP_SCHEDULE_UTC }, last: lastView(last) };
}

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v.trim() : undefined);

/** Ввод места копий: неполные или плохие поля — 400 с причиной. */
export function parseTarget(body: unknown): BackupTargetInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const bad = (reason: string): never => {
    throw new HttpError(400, { error: 'invalid', reason });
  };
  if (b['kind'] === 'server') return { kind: 'server' };
  if (b['kind'] !== 's3') return bad('kind: server или s3');
  const endpoint = str(b['endpoint']) ?? '';
  const bucket = str(b['bucket']) ?? '';
  const accessKeyId = str(b['accessKeyId']) ?? '';
  const prefix = b['prefix'] === undefined || b['prefix'] === null ? '' : str(b['prefix']);
  const secret = b['secretAccessKey'];
  if (endpoint === '') bad('нет адреса хранилища');
  const endpointProblem = checkEndpoint(endpoint);
  if (endpointProblem) bad(endpointProblem);
  if (!BUCKET.test(bucket)) bad('имя корзины: 3–63 знака, строчные латинские буквы, цифры, точка и дефис');
  if (accessKeyId === '' || accessKeyId.length > 256) bad('нет идентификатора ключа');
  if (prefix === undefined || prefix.length > 512) bad('префикс — строка до 512 знаков');
  if (secret !== undefined && (typeof secret !== 'string' || secret === '' || secret.length > 512)) bad('секрет ключа — непустая строка');
  return {
    kind: 's3',
    endpoint: endpoint.replace(/\/+$/, ''),
    bucket,
    prefix: prefix ?? '',
    accessKeyId,
    ...(typeof secret === 'string' ? { secretAccessKey: secret } : {}),
  };
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

export async function handleBackups(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  whoAmI: WhoAmI,
  deps: BackupDeps | undefined,
  queue: JobQueue | undefined,
): Promise<void> {
  const head = method === 'HEAD';
  const user = await whoAmI(req);
  if (!user) return send(res, 401, { error: 'not-signed-in' }, head);
  // Право — у Мастера (Т11.03); ядро проверяет его ещё раз (Backups.viewTarget / saveTarget).
  if (!canOpenSystem(user)) return send(res, 403, { error: 'forbidden' }, head);
  if (!deps || !queue) return send(res, 503, { error: 'backups-unavailable' }, head);
  const viewer = { id: user.id };
  try {
    if (path === BACKUPS_API) {
      if (method !== 'GET' && !head) return send(res, 405, { error: 'method' }, false, { Allow: 'GET, HEAD' });
      return send(res, 200, stateView(await deps.backups.viewTarget(viewer), await deps.backups.last(viewer)), head);
    }
    if (path === BACKUP_TARGET_API) {
      if (method !== 'PUT') return send(res, 405, { error: 'method' }, head, { Allow: 'PUT' });
      const input = parseTarget(await readJson(req));
      // Пробная запись и чтение (Т01.11) — до сохранения; секрет без ввода — прежний.
      let probeTarget: BackupTarget;
      if (input.kind === 's3') {
        const current = await deps.backups.loadTarget();
        const secret = input.secretAccessKey ?? (current.kind === 's3' ? current.secretAccessKey : '');
        if (secret === '') return send(res, 400, { error: 'invalid', reason: 'нет секрета ключа' });
        probeTarget = { kind: 's3', endpoint: input.endpoint, bucket: input.bucket, prefix: input.prefix, accessKeyId: input.accessKeyId, secretAccessKey: secret };
      } else {
        probeTarget = { kind: 'server' };
      }
      try {
        await storeOf(deps, probeTarget).probe();
      } catch (err) {
        const reason = err instanceof TargetError ? err.message : 'место недоступно';
        return send(res, 400, { error: 'target-unreachable', reason });
      }
      const target = await deps.backups.saveTarget(input, { id: user.id, email: user.email ?? user.id });
      return send(res, 200, stateView(target, await deps.backups.last(viewer)));
    }
    if (method !== 'POST') return send(res, 405, { error: 'method' }, head, { Allow: 'POST' });
    // Как у всех изменений: только JSON и только со своего адреса.
    await readJson(req);
    await deps.backups.viewTarget(viewer);
    const jobId = await queue.enqueue(BACKUP_JOB, null, { kind: 'person', id: user.id, email: user.email ?? user.id });
    return send(res, 202, { jobId });
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, err.body, false, err.headers);
    if (codeOf(err) === 'BACKUPS_FORBIDDEN' || codeOf(err) === 'JOBS_FORBIDDEN') return send(res, 403, { error: 'forbidden' }, head);
    if (codeOf(err) === 'JOURNAL_UNAVAILABLE') return send(res, 503, { error: 'journal-unavailable' }, false);
    throw err;
  }
}
