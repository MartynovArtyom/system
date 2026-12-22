// Э90 «Система → Данные» (карточка 2.5э; Т01.11, Т01.12): на этапе 2 блоки «Копии» и «Код личного» (карточка 2.4э).
// Блока «Выгрузки» нет, пока нет выгрузок (не этап 2).
// Адреса — договор карточки 2.5 (#130); метки data-testid — договор с тестировщиком (#131).
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ApiError,
  getBackups,
  getJobs,
  putBackupTarget,
  runBackup,
  type BackupInfo,
  type BackupKeysInfo,
  type BackupTarget,
  type BackupTargetInput,
  type BackupTargetKind,
  type Backups,
  type JobView,
} from './api';
import { useApp } from './app-context';
import { isKey, type Key } from './i18n';
import { Link, Page } from './layout';
import { FROM_MODELS } from './models-path';
import { PersonalKeyBlock } from './personal-key';
import { useSearch } from './router';

export const DATA_PATH = '/system/data';

/** Поля формы места копий. Секрет ключа на экран не приходит никогда: поле всегда пустое. */
export interface TargetForm {
  kind: BackupTargetKind;
  endpoint: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function formFrom(target: BackupTarget): TargetForm {
  return {
    kind: target.kind,
    endpoint: target.endpoint ?? '',
    bucket: target.bucket ?? '',
    prefix: target.prefix ?? '',
    accessKeyId: target.accessKeyId ?? '',
    secretAccessKey: '',
  };
}

/**
 * Тело PUT /api/system/backups/target. Пустой секрет не отправляется: сервер оставляет прежний (#130).
 * Пустой префикс тоже не отправляется — «без префикса».
 */
export function targetInput(form: TargetForm): BackupTargetInput {
  if (form.kind === 'server') return { kind: 'server' };
  const input: BackupTargetInput = {
    kind: 's3',
    endpoint: form.endpoint.trim(),
    bucket: form.bucket.trim(),
    accessKeyId: form.accessKeyId.trim(),
  };
  if (form.prefix.trim()) input.prefix = form.prefix.trim();
  if (form.secretAccessKey) input.secretAccessKey = form.secretAccessKey;
  return input;
}

/** Размер копии по-человечески: байты, КБ, МБ, ГБ (по 1024). */
export function formatSize(bytes: number, lang: string): string {
  const units = lang === 'uk' ? ['Б', 'КБ', 'МБ', 'ГБ'] : ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const shown = unit === 0 ? String(value) : value.toLocaleString(lang, { maximumFractionDigits: 1 });
  return `${shown} ${units[unit]}`;
}

/** Время копии в UTC, как расписание: «2026-12-14 03:00 UTC». */
export function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Задание копии закончилось (удачно или нет) — пора перечитать «последнюю копию». */
export function jobFinished(job: JobView | undefined): boolean {
  return job !== undefined && (job.state === 'completed' || job.state === 'failed' || job.state === 'cancelled');
}

/** Сколько опросов подряд может не прочитаться список заданий и сколько раз задания может не быть в списке. */
export const MAX_POLL_ERRORS = 5;
export const MAX_POLL_MISSING = 10;

export interface PollCount {
  errors: number;
  missing: number;
}
export type PollOutcome = 'finished' | 'running' | 'missing' | 'error';
export type PollVerdict = 'wait' | 'done' | 'lost';

/**
 * Один опрос задания копии. Сбой чтения списка и отсутствие задания в списке — повод спросить ещё раз,
 * а не конец ожидания: кнопка недоступна, пока задание не закончилось. Но не бесконечно: после
 * MAX_POLL_ERRORS сбоев подряд или MAX_POLL_MISSING опросов без задания экран перестаёт ждать и говорит,
 * что исход копии узнать не удалось («lost»).
 */
export function pollStep(count: PollCount, outcome: PollOutcome): { count: PollCount; verdict: PollVerdict } {
  if (outcome === 'finished') return { count: { errors: 0, missing: 0 }, verdict: 'done' };
  if (outcome === 'running') return { count: { errors: 0, missing: 0 }, verdict: 'wait' };
  const next = outcome === 'error' ? { ...count, errors: count.errors + 1 } : { errors: 0, missing: count.missing + 1 };
  const lost = next.errors >= MAX_POLL_ERRORS || next.missing >= MAX_POLL_MISSING;
  return { count: next, verdict: lost ? 'lost' : 'wait' };
}

/**
 * Причина отказа на языке человека (карточка 2.12, коды — #143 7709770218): известный код — свой текст, незнакомый —
 * общий текст; техническая подробность (код ошибки системы, ответ хранилища) — в скобках, если сервер её дал.
 */
export function reasonText(tr: (k: Key) => string, code: string | undefined, detail?: string | null): string {
  const key = `backupReason.${code ?? 'failed'}`;
  const text = tr(isKey(key) ? key : 'backupReason.failed');
  return detail ? `${text} (${detail})` : text;
}

/** Вошли ли ключи личного в копию (карточка 2.13): текст состояния и, у пропущенных, причина на языке человека. */
export function keysText(tr: (k: Key) => string, keys: BackupKeysInfo): string {
  if (keys.state !== 'skipped') return tr(keys.state === 'included' ? 'backupKeys.included' : 'backupKeys.none');
  const key = `backupKeysReason.${keys.reason ?? 'unavailable'}`;
  return `${tr('backupKeys.skipped')}: ${tr(isKey(key) ? key : 'backupReason.failed')}`;
}

/** Причина отдельным предложением — с заглавной буквы. */
export const asSentence = (text: string): string => text.charAt(0).toLocaleUpperCase() + text.slice(1);

type SaveState = { kind: 'idle' } | { kind: 'saved' } | { kind: 'error'; message: Key; code?: string | undefined; detail?: string | undefined };

export function saveError(err: unknown): SaveState {
  if (!(err instanceof ApiError) || err.status !== 400) return { kind: 'error', message: 'backupSaveFailed' };
  // Без кода (сервер старше 2.12) — общий текст, его фраза — подробностью.
  const why = { code: err.reasonCode ?? 'failed', detail: err.reasonCode ? err.detail : err.reason };
  if (err.code === 'target-unreachable') return { kind: 'error', message: 'backupUnreachable', ...why };
  return { kind: 'error', message: 'backupNotSaved', ...why };
}

const POLL_MS = 1000;

function LastBackup(props: { last: BackupInfo | null }): ReactNode {
  const { tr, lang } = useApp();
  const last = props.last;
  if (!last) {
    return (
      <div className="backup-last" data-testid="backup-last">
        <p>{tr('backupNone')}</p>
      </div>
    );
  }
  return (
    <dl className="backup-last" data-testid="backup-last" data-ok={String(last.ok)}>
      <dt>{tr('backupLast')}</dt>
      <dd>
        <time dateTime={last.at}>{formatWhen(last.at)}</time>
        {' · '}
        <code>{last.name}</code>
        {' · '}
        {formatSize(last.sizeBytes, lang)}
        {' · '}
        <strong className={last.ok ? 'ok' : 'bad'}>{tr(last.ok ? 'backupOk' : 'backupFailed')}</strong>
        {!last.ok && last.error !== undefined ? `: ${reasonText(tr, last.errorCode, last.errorCode ? last.errorDetail : last.error)}` : null}
      </dd>
      {last.cleanupError !== undefined && (
        <dd className="bad" data-testid="backup-cleanup-error">
          {tr('backupCleanupFailed')}: {reasonText(tr, last.cleanupErrorCode, last.cleanupErrorCode ? last.cleanupErrorDetail : last.cleanupError)}
        </dd>
      )}
      {last.ok && last.keys !== undefined && (
        <dd className={last.keys.state === 'skipped' ? 'bad' : undefined} data-testid="backup-keys-state" data-state={last.keys.state}>
          {keysText(tr, last.keys)}
        </dd>
      )}
    </dl>
  );
}

export function DataScreen(): ReactNode {
  const { tr } = useApp();
  // Пришли за кодом с «Моделей» (3.30): он первый на странице, а не под копиями.
  const fromModels = useSearch().includes(FROM_MODELS);
  const [data, setData] = useState<Backups | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [form, setForm] = useState<TargetForm | null>(null);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [saving, setSaving] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [runError, setRunError] = useState<Key | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async (resetForm: boolean): Promise<void> => {
    try {
      const b = await getBackups();
      if (!alive.current) return;
      setData(b);
      setLoadFailed(false);
      if (resetForm) setForm(formFrom(b.target));
    } catch {
      if (alive.current) setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load(true);
  }, [load]);

  // «Делается»: опрос задания копии раз в секунду, после конца — свежая «последняя копия».
  useEffect(() => {
    if (!jobId) return;
    let stop = false;
    let count: PollCount = { errors: 0, missing: 0 };
    const tick = async (): Promise<void> => {
      if (stop) return;
      const outcome: PollOutcome = await getJobs().then(
        (jobs) => {
          const job = jobs.find((j) => j.id === jobId);
          if (!job) return 'missing';
          return jobFinished(job) ? 'finished' : 'running';
        },
        () => 'error',
      );
      if (stop) return;
      const step = pollStep(count, outcome);
      count = step.count;
      if (step.verdict === 'wait') {
        timer = setTimeout(() => void tick(), POLL_MS);
        return;
      }
      // Конец ожидания: задание закончилось или исход узнать не удалось. «Последняя копия» перечитывается в обоих случаях.
      await load(false);
      if (!alive.current) return;
      if (step.verdict === 'lost') setRunError('backupRunLost');
      setJobId(null);
    };
    let timer = setTimeout(() => void tick(), POLL_MS);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [jobId, load]);

  const edit = (patch: Partial<TargetForm>): void => {
    setForm((f) => (f ? { ...f, ...patch } : f));
    setSave({ kind: 'idle' });
  };

  const onSave = async (): Promise<void> => {
    if (!form) return;
    setSaving(true);
    setSave({ kind: 'idle' });
    try {
      const b = await putBackupTarget(targetInput(form));
      if (!alive.current) return;
      setData(b);
      setForm(formFrom(b.target));
      setSave({ kind: 'saved' });
    } catch (err) {
      // Место не сохранилось: на сервере остаётся прежнее, введённое человеком остаётся в форме.
      if (alive.current) setSave(saveError(err));
    } finally {
      if (alive.current) setSaving(false);
    }
  };

  const onRun = async (): Promise<void> => {
    setRunError(null);
    try {
      const id = await runBackup();
      if (alive.current) setJobId(id);
    } catch {
      if (alive.current) setRunError('backupRunFailed');
    }
  };

  const s3 = form?.kind === 's3';
  const hasSecret = data?.target.kind === 's3' && data.target.hasSecret;

  return (
    <Page testId="system-data-page" title={tr('dataTitle')} back={{ fallback: '/system', crumbs: [{ label: 'systemTitle', to: '/system' }, { label: 'dataTitle' }] }}>
      {fromModels && <PersonalKeyBlock />}
      <section className="block backups">
        <h2>{tr('backupsTitle')}</h2>
        {loadFailed && (
          <p role="alert" className="save-error" data-testid="backup-load-error">
            {tr('backupLoadFailed')}
          </p>
        )}
        {form && (
          <form
            className="backup-target"
            onSubmit={(e) => {
              e.preventDefault();
              void onSave();
            }}
          >
            <label className="field">
              <span>{tr('backupTarget')}</span>
              <select
                value={form.kind}
                data-testid="backup-target-kind"
                onChange={(e) => edit({ kind: e.target.value === 's3' ? 's3' : 'server' })}
              >
                <option value="server">{tr('backupTargetServer')}</option>
                <option value="s3">{tr('backupTargetS3')}</option>
              </select>
            </label>
            {s3 && (
              <>
                <label className="field">
                  <span>{tr('backupS3Endpoint')}</span>
                  <input
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    value={form.endpoint}
                    data-testid="backup-s3-endpoint"
                    onChange={(e) => edit({ endpoint: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>{tr('backupS3Bucket')}</span>
                  <input autoComplete="off" value={form.bucket} data-testid="backup-s3-bucket" onChange={(e) => edit({ bucket: e.target.value })} />
                </label>
                <label className="field">
                  <span>{tr('backupS3Prefix')}</span>
                  <input autoComplete="off" value={form.prefix} data-testid="backup-s3-prefix" onChange={(e) => edit({ prefix: e.target.value })} />
                </label>
                <label className="field">
                  <span>{tr('backupS3KeyId')}</span>
                  <input
                    autoComplete="off"
                    value={form.accessKeyId}
                    data-testid="backup-s3-key-id"
                    onChange={(e) => edit({ accessKeyId: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>
                    {tr('backupS3Secret')}
                    {hasSecret && (
                      <>
                        {' · '}
                        <strong data-testid="backup-s3-secret-set">{tr('backupSecretSet')}</strong>
                      </>
                    )}
                  </span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    placeholder={hasSecret ? tr('backupSecretSet') : undefined}
                    value={form.secretAccessKey}
                    data-testid="backup-s3-secret"
                    onChange={(e) => edit({ secretAccessKey: e.target.value })}
                  />
                </label>
                {hasSecret && <p className="hint">{tr('backupSecretKeep')}</p>}
              </>
            )}
            <button type="submit" className="primary" data-testid="backup-save" disabled={saving}>
              {tr('save')}
            </button>
            {save.kind === 'saved' && (
              <p role="status" data-testid="backup-saved">
                {tr('backupSaved')}
              </p>
            )}
            {save.kind === 'error' && (
              <p role="alert" className="save-error" data-testid="backup-save-error">
                {tr(save.message)} {asSentence(reasonText(tr, save.code, save.detail))}
              </p>
            )}
          </form>
        )}
        {data && (
          <>
            <p className="backup-schedule">
              {tr('backupSchedule')}: <span data-testid="backup-schedule">{tr('backupEveryDay').replace('{time}', data.schedule.everyDayAtUtc)}</span>
            </p>
            <LastBackup last={data.last} />
            <button type="button" data-testid="backup-run" disabled={jobId !== null} aria-busy={jobId !== null} onClick={() => void onRun()}>
              {tr(jobId !== null ? 'backupRunning' : 'backupRun')}
            </button>
            {runError && (
              <p role="alert" className="save-error" data-testid="backup-run-error">
                {tr(runError)}
              </p>
            )}
          </>
        )}
      </section>
      {!fromModels && <PersonalKeyBlock />}
      <Link to="/system" testId="system-data-back">
        {tr('backToSystem')}
      </Link>
    </Page>
  );
}
