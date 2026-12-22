// Резервные копии (карточка 2.5; Т01.11, Т01.12, Т13.19): адреса для Мастера и задание очереди backup.run.
// База и журнал — в @system/db (шов): место копий, итог, pg_dump. Здесь — HTTP, проверка ввода, пробная запись
// и сама копия: снять во временный файл, положить в место, оставить последние BACKUP_KEEP.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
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
  type KeysSkipReason,
  type PersonalKeys,
} from '@system/db';
import { canOpenSystem, type WhoAmI } from './auth.js';
import { BACKUP_NAME, KEYS_SNAP_NAME, TargetError, backupName, checkEndpoint, keysSnapName, storeFor, type BackupStore } from './backup-store.js';
import type { FileStore } from './file-store.js';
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
  /** Хранилище ключей личного (карточка 2.13): снимок кладётся рядом с копией. Нет хранилища — снимка нет (none). */
  readonly keys?: Pick<PersonalKeys, 'snapshot'>;
  /** Файлы людей (карточка 5.2): досылаются в место копий после копии базы. Нет — в итоге поля files нет. */
  readonly files?: { readonly ids: () => Promise<string[]>; readonly store: Pick<FileStore, 'pathOf' | 'size'> };
}

/**
 * Коды причин, по которым файлы людей не вошли в копию (карточка 5.2; закрытый список). Копия базы при этом удалась.
 * missing — запись о файле есть, а байтов на диске нет: остальные файлы дослались.
 */
export const FILES_REASON_CODES = ['missing', 'write-failed', 'interrupted'] as const;
export type FilesReasonCode = (typeof FILES_REASON_CODES)[number];
type FilesOutcome = { readonly state: 'included' } | { readonly state: 'skipped'; readonly reason: FilesReasonCode };

/**
 * Дослать файлы людей, которых в месте копий ещё нет. Идёт после копии базы: всё, на что она ссылается, к этому времени
 * уже на диске и в копию попадёт. Файл не меняется, поэтому набор один на все копии, и ротация копий его не трогает.
 */
async function putFiles(files: NonNullable<BackupDeps['files']>, store: BackupStore, name: string, signal: AbortSignal): Promise<FilesOutcome> {
  try {
    const have = await store.listFiles(signal);
    const lost: string[] = [];
    for (const id of await files.ids()) {
      signal.throwIfAborted();
      if (have.has(id)) continue;
      if ((await files.store.size(id)) === null) lost.push(id);
      else await store.putFile(id, files.store.pathOf(id), signal);
    }
    if (lost.length === 0) return { state: 'included' };
    console.error(`копии: копия ${name} записана, на диске нет файлов: ${lost.length} (${lost.slice(0, 20).join(', ')}${lost.length > 20 ? ', …' : ''})`);
    return { state: 'skipped', reason: 'missing' };
  } catch (err) {
    console.error(`копии: копия ${name} записана, файлы к ней — не все: ${messageOf(err)}`);
    return { state: 'skipped', reason: signal.aborted ? 'interrupted' : 'write-failed' };
  }
}

/**
 * Коды причин, по которым снимок хранилища ключей не вошёл в копию (карточка 2.13; закрытый список, экран — по #143).
 * Копия базы при этом удалась: причина — отдельно от error и cleanupError.
 */
export const KEYS_REASON_CODES = ['closed', 'foreign', 'old-policy', 'unavailable', 'write-failed'] as const satisfies readonly (KeysSkipReason | 'write-failed')[];
export type KeysReasonCode = (typeof KEYS_REASON_CODES)[number];
type KeysOutcome = { readonly state: 'included' | 'none' } | { readonly state: 'skipped'; readonly reason: KeysReasonCode };

/**
 * Снимок хранилища ключей рядом с записанной копией базы. Снимается после копии базы: ключ человека, созданный между
 * ними, в снимок попадает, а данных, зашифрованных ключом, которого нет в снимке, в копии базы быть не может.
 */
async function putKeysSnapshot(deps: BackupDeps, store: BackupStore, name: string, work: string, signal: AbortSignal): Promise<KeysOutcome> {
  if (!deps.keys) return { state: 'none' };
  let snap;
  try {
    snap = await deps.keys.snapshot(signal);
  } catch (err) {
    console.error(`копии: снимок ключей к ${name} не снят: ${messageOf(err)}`);
    return { state: 'skipped', reason: 'unavailable' };
  }
  if (snap.state !== 'included') return snap;
  const snapName = keysSnapName(name);
  try {
    const file = join(work, snapName);
    await writeFile(file, snap.bytes, { mode: 0o600 });
    await store.put(snapName, file, signal);
    return { state: 'included' };
  } catch (err) {
    console.error(`копии: копия ${name} записана, снимок ключей к ней — нет: ${messageOf(err)}`);
    await store.remove(snapName, signal).catch(() => undefined);
    return { state: 'skipped', reason: 'write-failed' };
  }
}

/**
 * Коды причин (карточка 2.12, список — #143 7709770218). Экран показывает текст на языке человека по коду, техническую
 * подробность — отдельным полем detail; фраза reason остаётся для журнала.
 * 400 invalid — поля места копий; 400 target-unreachable и итог копии/очистки — TARGET_REASON_CODES из backup-store;
 * только итог копии — dump-failed, interrupted, failed (незнакомая причина).
 */
export const INVALID_REASON_CODES = [
  'kind-invalid',
  'endpoint-missing',
  'endpoint-unreadable',
  'endpoint-credentials',
  'endpoint-query',
  'endpoint-http-public',
  'endpoint-scheme',
  'bucket-invalid',
  'access-id-missing',
  'prefix-invalid',
  'secret-invalid',
  'secret-missing',
] as const;
export type InvalidReasonCode = (typeof INVALID_REASON_CODES)[number];
export const RESULT_ONLY_REASON_CODES = ['dump-failed', 'interrupted', 'failed'] as const;

interface Reason {
  readonly code: string;
  readonly reason: string;
  readonly detail?: string;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Причина сбоя: TargetError несёт свой код; иное — код шага (dump-failed) или failed, сообщение — в подробность. */
function reasonOf(err: unknown, fallback: 'dump-failed' | 'failed', aborted: boolean): Reason {
  if (aborted) return { code: 'interrupted', reason: 'interrupted' };
  if (err instanceof TargetError) return { code: err.reasonCode, reason: err.message, ...(err.detail ? { detail: err.detail } : {}) };
  const message = messageOf(err);
  return { code: fallback, reason: message, detail: message.slice(0, 500) };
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
    let dumped = false;
    try {
      await deps.backups.dump(file, run.signal);
      dumped = true;
      sizeBytes = (await stat(file)).size;
      store = storeOf(deps, await deps.backups.loadTarget());
      await store.put(name, file, run.signal);
    } catch (err) {
      const why = reasonOf(err, dumped ? 'failed' : 'dump-failed', run.signal.aborted);
      const result = { name, sizeBytes, ok: false, error: why.reason, errorCode: why.code, ...(why.detail ? { errorDetail: why.detail } : {}) };
      // Запись итога не должна прятать исходную причину: её сбой — в лог, наружу уходит причина копии.
      await deps.backups.recordResult(result, run.actor).catch((recordErr: unknown) => {
        console.error(`копии: итог неудачи не записан: ${recordErr instanceof Error ? recordErr.message : String(recordErr)}`);
      });
      throw err;
    }
    const keys = await putKeysSnapshot(deps, store, name, work, run.signal);
    const files = deps.files ? await putFiles(deps.files, store, name, run.signal) : undefined;
    let cleanup: Reason | undefined;
    try {
      // Пара «копия + снимок ключей» — одна копия (#154 п. 2): хранятся последние BACKUP_KEEP копий, снимок удаляется
      // вместе со своей копией; снимок без копии (осиротевший после сбоя) удаляется тоже.
      const stored = (await store.list(run.signal)).map((b) => b.name).sort();
      const dumps = stored.filter((n) => BACKUP_NAME.test(n));
      const keep = new Set([...dumps.slice(Math.max(0, dumps.length - BACKUP_KEEP)), name]);
      for (const dump of dumps.filter((n) => !keep.has(n))) await store.remove(dump, run.signal);
      for (const snap of stored.filter((n) => KEYS_SNAP_NAME.test(n) && !keep.has(n.replace(/\.keys\.snap$/, '.dump')))) {
        await store.remove(snap, run.signal);
      }
    } catch (err) {
      cleanup = reasonOf(err, 'failed', run.signal.aborted);
      console.error(`копии: копия ${name} записана, старые не удалены: ${cleanup.reason}`);
    }
    const cleanupFields = cleanup
      ? { cleanupError: cleanup.reason, cleanupErrorCode: cleanup.code, ...(cleanup.detail ? { cleanupErrorDetail: cleanup.detail } : {}) }
      : {};
    await deps.backups.recordResult({ name, sizeBytes, ok: true, ...cleanupFields, keys, ...(files ? { files } : {}) }, run.actor);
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
  if (!last.ok && last.error) {
    out['error'] = last.error;
    // Код причины для экрана (карточка 2.12); копия до 2.12 кода не имеет — экран покажет общий текст и фразу.
    out['errorCode'] = last.errorCode ?? 'failed';
    out['errorDetail'] = last.errorCode ? last.errorDetail : last.error;
  }
  // Копия удалась, старые не удалились (#130 7707133231): отдельное поле, error — только у неудачной.
  if (last.ok && last.cleanupError) {
    out['cleanupError'] = last.cleanupError;
    out['cleanupErrorCode'] = last.cleanupErrorCode ?? 'failed';
    out['cleanupErrorDetail'] = last.cleanupErrorCode ? last.cleanupErrorDetail : last.cleanupError;
  }
  // Вошли ли ключи (карточка 2.13); у копий до 2.13 поля нет — экран ничего не показывает.
  if (last.ok && last.keysState) {
    out['keys'] = last.keysState === 'skipped' ? { state: 'skipped', reason: last.keysReason ?? 'unavailable' } : { state: last.keysState };
  }
  // Вошли ли файлы людей (карточка 5.2); у копий до 5.2 поля нет.
  if (last.ok && last.filesState) {
    out['files'] = last.filesState === 'skipped' ? { state: 'skipped', reason: last.filesReason ?? 'write-failed' } : { state: 'included' };
  }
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
  const bad = (reasonCode: InvalidReasonCode, reason: string): never => {
    throw new HttpError(400, { error: 'invalid', reasonCode, reason });
  };
  if (b['kind'] === 'server') return { kind: 'server' };
  if (b['kind'] !== 's3') return bad('kind-invalid', 'kind: server или s3');
  const endpoint = str(b['endpoint']) ?? '';
  const bucket = str(b['bucket']) ?? '';
  const accessKeyId = str(b['accessKeyId']) ?? '';
  const prefix = b['prefix'] === undefined || b['prefix'] === null ? '' : str(b['prefix']);
  const secret = b['secretAccessKey'];
  if (endpoint === '') bad('endpoint-missing', 'нет адреса хранилища');
  const endpointProblem = checkEndpoint(endpoint);
  if (endpointProblem) bad(endpointProblem.code, endpointProblem.reason);
  if (!BUCKET.test(bucket)) bad('bucket-invalid', 'имя корзины: 3–63 знака, строчные латинские буквы, цифры, точка и дефис');
  if (accessKeyId === '' || accessKeyId.length > 256) bad('access-id-missing', 'нет идентификатора ключа');
  if (prefix === undefined || prefix.length > 512) bad('prefix-invalid', 'префикс — строка до 512 знаков');
  if (secret !== undefined && (typeof secret !== 'string' || secret === '' || secret.length > 512)) bad('secret-invalid', 'секрет ключа — непустая строка');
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
        if (secret === '') return send(res, 400, { error: 'invalid', reasonCode: 'secret-missing', reason: 'нет секрета ключа' });
        probeTarget = { kind: 's3', endpoint: input.endpoint, bucket: input.bucket, prefix: input.prefix, accessKeyId: input.accessKeyId, secretAccessKey: secret };
      } else {
        probeTarget = { kind: 'server' };
      }
      try {
        await storeOf(deps, probeTarget).probe();
      } catch (err) {
        const why = err instanceof TargetError ? { reasonCode: err.reasonCode, reason: err.message, ...(err.detail ? { detail: err.detail } : {}) } : { reasonCode: 'failed', reason: 'место недоступно' };
        return send(res, 400, { error: 'target-unreachable', ...why });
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
