// Интеграционные тесты очереди заданий на настоящем PostgreSQL (карточка 2.3, #126 «Готово, когда»):
// задание с точкой продолжено после убитого исполнителя; два исполнителя не берут одно задание; исчерпанные
// попытки дают «неудачно» с причиной; пропущенное расписание выполняется один раз; постановка, сбой и
// завершение — в журнале; схема очереди ставится миграцией и повторно не ставится.
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Auth, type Database, type JobQueue, type JobRun } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const quiet = () => undefined;
const PASSWORD = 'p'.repeat(16);
const OWN_DB = 'system_queue_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const FAST = { superviseIntervalSeconds: 1, pollingIntervalSeconds: 0.5, cronIntervalSeconds: 1, stopTimeoutMs: 3000 } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`не дождался: ${what}`);
    await sleep(200);
  }
}

describe.skipIf(url === '')('очередь заданий на настоящем PostgreSQL', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  const opened: { db: Database; queue?: JobQueue }[] = [];
  let auth: Auth;
  let masterId: string;

  async function executor(define: (q: JobQueue) => void, journal = memoryJournal()): Promise<{ queue: JobQueue; journal: ReturnType<typeof memoryJournal> }> {
    const db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    const queue = db.openJobs(journal, { ...FAST, log: quiet });
    define(queue);
    await queue.start();
    opened.push({ db, queue });
    return { queue, journal };
  }

  /**
   * Дождаться, чтобы до конца текущей минуты по часам базы оставалось не меньше needSeconds; ждёт не дольше
   * needSeconds + 0,5 с. Строка в консоли — с какой секунды начал и сколько ждал: по ней видно, какие минуты
   * выпали в прогонах и проходила ли ветка ожидания.
   */
  async function inOneMinute(needSeconds: number): Promise<void> {
    const r = await admin.query<{ s: number }>('SELECT extract(second FROM now())::float8 AS s');
    const second = Number(r.rows[0]?.s ?? 0);
    const left = 60 - second;
    const waitMs = left < needSeconds ? Math.ceil(left * 1000) + 500 : 0;
    console.info(`очередь: секунда минуты по часам базы ${second.toFixed(1)}, ждём ${waitMs} мс`);
    if (waitMs > 0) await sleep(waitMs);
  }

  beforeAll(async () => {
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    await admin.query('DROP SCHEMA IF EXISTS pgboss CASCADE');
    await admin.query('DROP SCHEMA public CASCADE');
    await admin.query('CREATE SCHEMA public');
    const db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    opened.push({ db });
    await db.migrate();
    auth = await db.openAuth(memoryJournal());
    const m = await auth.createMaster('master@example.com', PASSWORD);
    if (!m.ok) throw new Error('установщик не прошёл');
    masterId = m.userId;
    return async () => {
      for (const o of opened.splice(0).reverse()) {
        await o.queue?.stop().catch(() => undefined);
        await o.db.close();
      }
    };
  });

  it('схема очереди ставится миграцией (pg-boss при старте её не создаёт), повтор ничего не ставит', async () => {
    const db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    opened.push({ db });
    expect(await db.migrate()).toEqual([]);
    expect(await db.isReady()).toBe(true);
    const marks = await admin.query<{ name: string }>('SELECT name FROM queue_migration');
    expect(marks.rows.map((r) => r.name)).toEqual(['1797160000000_pgboss_v49']);
    expect((await admin.query('SELECT max(version) AS v FROM pgboss.version')).rows[0]).toEqual({ v: 49 });
    // Сбой между файлом и отметкой: схема стоит, отметки нет — файл не повторяется, ставится только отметка.
    await admin.query('DELETE FROM queue_migration');
    expect(await db.isReady()).toBe(false);
    expect(await db.migrate()).toEqual(['1797160000000_pgboss_v49']);
    expect(await db.isReady()).toBe(true);
  });

  it('задание продолжается с последней точки после убитого исполнителя', async () => {
    const runs: { attempt: number; checkpoint: unknown }[] = [];
    const define = (q: JobQueue) =>
      q.define<{ upTo: number }>({
        name: 'test.count',
        retryLimit: 3,
        heartbeatSeconds: 10,
        handler: async (run: JobRun<{ upTo: number }>) => {
          runs.push({ attempt: run.attempt, checkpoint: run.checkpoint });
          let step = (run.checkpoint as { step?: number } | null)?.step ?? 0;
          while (step < run.data.upTo) {
            step += 1;
            await run.saveCheckpoint({ step });
          }
        },
      });
    // Исполнитель A — голый pg-boss в этом же процессе: берёт задание, доходит до шага 2 и «умирает»
    // (больше не подаёт признак жизни и не завершает задание).
    const deadBoss = new PgBoss({ connectionString: ownUrl(), schema: 'pgboss', migrate: false, createSchema: false, supervise: false, schedule: false });
    deadBoss.on('error', quiet);
    await deadBoss.start();
    try {
      const db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
      const journal = memoryJournal();
      const queue = db.openJobs(journal, { ...FAST, log: quiet });
      opened.push({ db, queue });
      define(queue);
      // Очередь создаётся при start(); задание ставится до того, как B начнёт брать.
      await queue.start();
      await queue.stop();
      const id = await queue.enqueue('test.count', { upTo: 5 }, { kind: 'person', id: masterId, email: 'master@example.com' });
      const [claimed] = await deadBoss.fetch('test.count');
      expect(claimed?.id).toBe(id);
      await admin.query(`INSERT INTO job_checkpoint (job_id, checkpoint) VALUES ($1, '{"step":2}')`, [id]);

      // Исполнитель B поднимается и ждёт: задание брошено, после срока признака жизни оно повторяется с точки.
      const b = await executor(define);
      const done = await until(
        'завершения задания',
        async () => {
          const items = await b.queue.list({ id: masterId });
          const j = items.find((x) => x.id === id);
          return j?.state === 'completed' ? j : undefined;
        },
        45_000,
      );
      expect(runs).toEqual([{ attempt: 2, checkpoint: { step: 2 } }]);
      expect(done.checkpoint).toEqual({ step: 5 });
      expect(done.attempts).toBe(2);
      expect(done.finishedAt).toBeInstanceOf(Date);
      // Журнал: постановка (кто — Мастер) и завершение (исполнитель A ничего не записал).
      expect(journal.records.map((r) => r.action)).toEqual(['job.queued']);
      expect(journal.records[0]).toMatchObject({ person: { id: masterId, label: 'master@example.com' }, object: { type: 'job', id }, change: { job: { after: 'test.count' } } });
      expect(b.journal.records).toEqual([
        expect.objectContaining({ action: 'job.completed', object: { type: 'job', id }, change: { state: { before: 'active', after: 'completed' }, attempt: { after: 2 } } }),
      ]);
    } finally {
      await deadBoss.stop({ graceful: false });
    }
  }, 60_000);

  it('остановка сервера посреди задания: задание прерывается и следующий исполнитель продолжает с точки', async () => {
    const starts: number[] = [];
    const define = (q: JobQueue) =>
      q.define({
        name: 'test.slow',
        retryLimit: 3,
        handler: async (run) => {
          let step = (run.checkpoint as { step?: number } | null)?.step ?? 0;
          starts.push(step);
          while (step < 4) {
            if (run.signal.aborted) throw new Error('interrupted');
            await sleep(300);
            step += 1;
            await run.saveCheckpoint({ step });
          }
        },
      });
    const a = await executor(define);
    const id = await a.queue.enqueue('test.slow', null, { kind: 'system' });
    await until('шага 2', async () => ((await admin.query('SELECT checkpoint FROM job_checkpoint WHERE job_id = $1', [id])).rows[0]?.checkpoint?.step >= 2 ? true : undefined));
    await a.queue.stop();
    expect(a.journal.records.map((r) => [r.action, r.change?.['reason']?.after])).toEqual([
      ['job.queued', undefined],
      ['job.failed', 'interrupted'],
    ]);
    expect(a.journal.records[0]?.person).toEqual({ id: null, label: 'system' });
    const b = await executor(define);
    const job = await until('завершения', async () => (await b.queue.list({ id: masterId })).find((x) => x.id === id && x.state === 'completed'));
    expect(job.checkpoint).toEqual({ step: 4 });
    expect(starts.length).toBe(2);
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThan(0);
  }, 60_000);

  it('два исполнителя не берут одно задание', async () => {
    const ran: string[] = [];
    const define = (q: JobQueue) =>
      q.define({
        name: 'test.once',
        handler: async (run) => {
          ran.push(run.id);
          await sleep(150);
        },
      });
    const a = await executor(define);
    await executor(define);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await a.queue.enqueue('test.once', { i }, { kind: 'system' }));
    await until('всех заданий', async () => ((await a.queue.list({ id: masterId })).filter((x) => x.state === 'completed').length === 12 ? true : undefined));
    expect([...ran].sort()).toEqual([...ids].sort());
  }, 60_000);

  it('исчерпанные попытки дают «неудачно» с причиной; каждый сбой — в журнале', async () => {
    let calls = 0;
    const a = await executor((q) =>
      q.define({
        name: 'test.boom',
        retryLimit: 1,
        handler: async () => {
          calls += 1;
          throw new Error(`boom ${calls}`);
        },
      }),
    );
    const id = await a.queue.enqueue('test.boom', null, { kind: 'system' });
    const job = await until('неудачи', async () => (await a.queue.list({ id: masterId })).find((x) => x.id === id && x.state === 'failed'));
    expect(calls).toBe(2);
    expect(job.attempts).toBe(2);
    expect(job.error).toBe('boom 2');
    expect(job.finishedAt).toBeInstanceOf(Date);
    const failed = a.journal.records.filter((r) => r.action === 'job.failed').map((r) => r.change);
    expect(failed).toEqual([
      { state: { before: 'active', after: 'retry' }, attempt: { after: 1 }, reason: { after: 'boom 1' } },
      { state: { before: 'active', after: 'failed' }, attempt: { after: 2 }, reason: { after: 'boom 2' } },
    ]);
  }, 60_000);

  it('пропущенный за простой запуск по расписанию выполняется один раз, а не пачкой', async () => {
    let runs = 0;
    const define = (q: JobQueue) =>
      q.define({
        name: 'test.tick',
        handler: async () => {
          runs += 1;
        },
      });
    // Запуски расписания привязаны к минутам часов базы: на границе минуты законно приходит следующий запуск,
    // и тогда заданий честно два (так тест падал под нагрузкой, карточка 2.11, #142). Пачка от простоя —
    // это 30 заданий сразу, а не второе через минуту. Поэтому весь тест, от постановки расписания до проверки,
    // держим внутри одной минуты по часам базы: если до её конца меньше 20 с, ждём начала следующей.
    // Тест идёт около 4 с даже при полной загрузке машины, так что 20 с — запас 5 раз.
    await inOneMinute(20);
    const a = await executor(define);
    await a.queue.schedule('test.tick', { everyMinutes: 1 });
    await a.queue.stop();
    // Простой: последний проход расписаний был 30 минут назад — пропущено 30 запусков.
    await admin.query("UPDATE pgboss.version SET cron_on = now() - interval '30 minutes'");
    await admin.query("UPDATE pgboss.schedule SET sent_on = now() - interval '30 minutes'");
    const b = await executor(define);
    await until('запуска по расписанию', async () => (runs >= 1 ? true : undefined));
    await sleep(3000);
    const jobs = (await b.queue.list({ id: masterId })).filter((x) => x.name === 'test.tick');
    expect(jobs.length).toBe(1);
    expect(runs).toBe(1);
    // Поставлено расписанием — от имени Системы.
    expect(b.journal.records.find((r) => r.action === 'job.queued')).toMatchObject({ person: { id: null, label: 'system' }, change: { schedule: { after: 'on' } } });
    // Предел 60 с: до 20,5 с ожидания начала минуты (inOneMinute) плюс сам тест — около 4 с даже при полной
    // загрузке машины; остаётся запас больше 10 раз на работу теста.
  }, 60_000);

  it('журнал недоступен — задание не поставлено; список — только Мастеру', async () => {
    const a = await executor((q) => q.define({ name: 'test.noop', handler: async () => undefined }));
    a.journal.down = true;
    await expect(a.queue.enqueue('test.noop', null, { kind: 'system' })).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    expect((await admin.query("SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'test.noop'")).rows[0]).toEqual({ n: 0 });
    await expect(a.queue.list({ id: '00000000-0000-4000-8000-000000000009' })).rejects.toMatchObject({ code: 'JOBS_FORBIDDEN' });
    await expect(a.queue.list({ id: 'not-a-uuid' })).rejects.toMatchObject({ code: 'JOBS_FORBIDDEN' });
  });
});
