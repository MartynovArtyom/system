// Очередь заданий (карточка 2.3; Т01.16): адреса для проверки и тестовое задание selftest.count.
// Очередь — в @system/db (шов, pg-boss за ним); здесь только HTTP, право и обработчик тестового задания.
// Экрана заданий на этапе 2 нет (#126).
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JobInfo, JobQueue, JobRun, JsonValue } from '@system/db';
import { canOpenSystem, type WhoAmI } from './auth.js';
import { HttpError, readJson } from './http.js';

export const JOBS_API = '/api/system/jobs';
export const SELFTEST_API = '/api/system/jobs/selftest';

/** Тестовое задание приёмки (#126, договор 7699443708): считает до 5, шаг — 1 секунда, точка после каждого шага. */
export const SELFTEST_JOB = 'selftest.count';
export const SELFTEST_STEPS = 5;

export function isJobsPath(path: string): boolean {
  return path === JOBS_API || path === SELFTEST_API;
}

/** Точка selftest.count: step — сколько шагов сделано, starts — с какого шага начинался каждый запуск обработчика. */
export interface SelftestCheckpoint {
  readonly step: number;
  readonly starts: number[];
}

function asCheckpoint(value: JsonValue | null): SelftestCheckpoint {
  const v = value as { step?: unknown; starts?: unknown } | null;
  const step = typeof v?.step === 'number' && Number.isInteger(v.step) && v.step >= 0 ? v.step : 0;
  const starts = Array.isArray(v?.starts) ? v.starts.filter((x): x is number => typeof x === 'number') : [];
  return { step, starts };
}

/** Пауза, которую прерывает остановка сервера. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('interrupted'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('interrupted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Обработчик selftest.count: продолжает с сохранённой точки, а не с начала. */
export function selftestHandler(stepMs = 1000): (run: JobRun) => Promise<void> {
  return async (run) => {
    const first = asCheckpoint(run.checkpoint);
    let step = first.step;
    const starts = [...first.starts, step];
    await run.saveCheckpoint({ step, starts });
    while (step < SELFTEST_STEPS) {
      await pause(stepMs, run.signal);
      step += 1;
      await run.saveCheckpoint({ step, starts });
    }
  };
}

export function defineSelftest(queue: JobQueue, stepMs = 1000): void {
  queue.define({ name: SELFTEST_JOB, handler: selftestHandler(stepMs), retryLimit: 5, heartbeatSeconds: 10 });
}

function send(res: ServerResponse, status: number, body: unknown, head = false, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(head ? undefined : JSON.stringify(body));
}

function view(job: JobInfo): Record<string, unknown> {
  return {
    id: job.id,
    name: job.name,
    state: job.state,
    attempts: job.attempts,
    checkpoint: job.checkpoint,
    createdAt: job.createdAt.toISOString(),
    finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
    error: job.error,
  };
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

export async function handleJobs(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  whoAmI: WhoAmI,
  queue: JobQueue | undefined,
): Promise<void> {
  const head = method === 'HEAD';
  const user = await whoAmI(req);
  if (!user) return send(res, 401, { error: 'not-signed-in' }, head);
  // Право — у Мастера (Т11.03); ядро проверяет его ещё раз (JobQueue.list).
  if (!canOpenSystem(user)) return send(res, 403, { error: 'forbidden' }, head);
  if (!queue) return send(res, 503, { error: 'jobs-unavailable' }, head);
  try {
    if (path === JOBS_API) {
      if (method !== 'GET' && !head) return send(res, 405, { error: 'method' }, false, { Allow: 'GET, HEAD' });
      return send(res, 200, { items: (await queue.list({ id: user.id })).map(view) }, head);
    }
    if (method !== 'POST') return send(res, 405, { error: 'method' }, head, { Allow: 'POST' });
    // Как у всех изменений: только JSON и только со своего адреса (кросс-сайтовая форма так не отправит).
    await readJson(req);
    const id = await queue.enqueue(SELFTEST_JOB, null, { kind: 'person', id: user.id, email: user.email ?? user.id });
    return send(res, 202, { id });
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, err.body, false, err.headers);
    if (codeOf(err) === 'JOBS_FORBIDDEN') return send(res, 403, { error: 'forbidden' }, head);
    if (codeOf(err) === 'JOURNAL_UNAVAILABLE') return send(res, 503, { error: 'journal-unavailable' }, false);
    throw err;
  }
}
