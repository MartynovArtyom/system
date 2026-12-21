// Адреса очереди заданий и тестовое задание selftest.count (карточка 2.3, договор #126 7699443708).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JobActor, JobInfo, JobQueue, JobRun, JsonValue } from '@system/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { SELFTEST_JOB, selftestHandler } from './jobs.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const JOB: JobInfo = {
  id: '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d10',
  name: SELFTEST_JOB,
  state: 'completed',
  attempts: 2,
  checkpoint: { step: 5, starts: [0, 3] },
  createdAt: new Date('2026-12-14T10:00:00Z'),
  finishedAt: new Date('2026-12-14T10:00:07Z'),
  error: null,
};

const enqueued: { name: string; data: JsonValue; actor: JobActor }[] = [];
const fakeQueue: JobQueue = {
  define: () => undefined,
  start: async () => undefined,
  stop: async () => undefined,
  enqueue: async (name, data, actor) => {
    enqueued.push({ name, data, actor });
    return JOB.id;
  },
  schedule: async () => undefined,
  list: async () => [JOB],
};

let server: Server;
let base: string;
beforeAll(async () => {
  server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, jobs: fakeQueue }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const as = (who: string | null, path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(base + path, { ...init, headers: { ...(who ? { cookie: `system-stub-user=${who}` } : { cookie: 'system-stub-user=nobody!' }), origin: base, ...init.headers } });
const post = (who: string | null, body = '{}', type = 'application/json'): Promise<Response> =>
  as(who, '/api/system/jobs/selftest', { method: 'POST', body, headers: { 'Content-Type': type } });

describe('адреса очереди заданий (Т11.03)', () => {
  it('без входа — 401, не Мастер — 403 на оба адреса', async () => {
    expect((await as(null, '/api/system/jobs')).status).toBe(401);
    expect((await post(null)).status).toBe(401);
    expect((await as('employee:e1', '/api/system/jobs')).status).toBe(403);
    expect((await post('employee:e1')).status).toBe(403);
    expect(enqueued).toHaveLength(0);
  });

  it('Мастер видит список в формате договора', async () => {
    const res = await as('master:m1', '/api/system/jobs');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [
        {
          id: JOB.id,
          name: 'selftest.count',
          state: 'completed',
          attempts: 2,
          checkpoint: { step: 5, starts: [0, 3] },
          createdAt: '2026-12-14T10:00:00.000Z',
          finishedAt: '2026-12-14T10:00:07.000Z',
          error: null,
        },
      ],
    });
    expect((await as('master:m1', '/api/system/jobs', { method: 'DELETE' })).status).toBe(405);
  });

  it('Мастер ставит selftest.count: 202 { id }, от его имени; изменение — только JSON', async () => {
    const res = await post('master:m1');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ id: JOB.id });
    expect(enqueued).toEqual([{ name: 'selftest.count', data: null, actor: { kind: 'person', id: 'm1', email: 'm1' } }]);
    expect((await post('master:m1', '', 'text/plain')).status).toBe(415);
    expect((await as('master:m1', '/api/system/jobs/selftest')).status).toBe(405);
    expect(enqueued).toHaveLength(1);
  });
});

describe('selftest.count', () => {
  function fakeRun(checkpoint: JsonValue | null, abortAfterSteps?: number): { run: JobRun; saved: JsonValue[] } {
    const saved: JsonValue[] = [];
    const ac = new AbortController();
    const run: JobRun = {
      id: JOB.id,
      name: SELFTEST_JOB,
      data: null,
      actor: { kind: 'system' },
      attempt: 1,
      checkpoint,
      signal: ac.signal,
      saveCheckpoint: async (cp) => {
        saved.push(cp);
        const step = (cp as { step: number }).step;
        if (abortAfterSteps !== undefined && step >= abortAfterSteps) ac.abort();
      },
    };
    return { run, saved };
  }

  it('считает до 5 с точкой после каждого шага', async () => {
    const { run, saved } = fakeRun(null);
    await selftestHandler(1)(run);
    expect(saved.at(-1)).toEqual({ step: 5, starts: [0] });
    expect(saved.map((c) => (c as { step: number }).step)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('остановка посреди работы прерывает на шаге, следующий запуск продолжает с точки', async () => {
    const first = fakeRun(null, 2);
    await expect(selftestHandler(1)(first.run)).rejects.toThrow('interrupted');
    expect(first.saved.at(-1)).toEqual({ step: 2, starts: [0] });
    const second = fakeRun(first.saved.at(-1) ?? null);
    await selftestHandler(1)(second.run);
    expect(second.saved.at(-1)).toEqual({ step: 5, starts: [0, 2] });
  });
});
