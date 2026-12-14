// Адреса резервных копий, задание backup.run и разбор команды restore (карточка 2.5, договор #130).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackupLast, BackupResult, BackupTarget, BackupTargetInput, BackupTargetView, Backups, JobActor, JobQueue, JobSchedule } from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { TargetError, backupName, folderStore, type BackupStore } from './backup-store.js';
import { BACKUP_JOB, INVALID_REASON_CODES, defineBackupJob, parseTarget, runBackup, scheduleBackups, type BackupDeps } from './backups.js';
import { EXIT, main as restoreMain, parseArgs, resolveSource } from './restore.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

function fakeBackups(): Backups & {
  saved: BackupTargetInput[];
  results: { result: BackupResult; actor: JobActor }[];
  target: BackupTarget;
  lastValue: BackupLast | null;
} {
  const state = {
    saved: [] as BackupTargetInput[],
    results: [] as { result: BackupResult; actor: JobActor }[],
    target: { kind: 'server' } as BackupTarget,
    lastValue: null as BackupLast | null,
  };
  const view = (): BackupTargetView =>
    state.target.kind === 'server'
      ? { kind: 'server', hasSecret: false }
      : { kind: 's3', endpoint: state.target.endpoint, bucket: state.target.bucket, prefix: state.target.prefix, accessKeyId: state.target.accessKeyId, hasSecret: true };
  return Object.assign(state, {
    async viewTarget(viewer: { id: string }) {
      if (viewer.id !== 'm1') throw Object.assign(new Error('x'), { code: 'BACKUPS_FORBIDDEN' });
      return view();
    },
    async last() {
      return state.lastValue;
    },
    async loadTarget() {
      return state.target;
    },
    async saveTarget(input: BackupTargetInput) {
      state.saved.push(input);
      state.target =
        input.kind === 'server'
          ? { kind: 'server' }
          : { ...input, secretAccessKey: input.secretAccessKey ?? (state.target.kind === 's3' ? state.target.secretAccessKey : '') };
      return view();
    },
    async recordResult(result: BackupResult, actor: JobActor) {
      state.results.push({ result, actor });
      state.lastValue = {
        at: new Date('2026-12-14T03:00:09Z'),
        name: result.name,
        sizeBytes: result.sizeBytes,
        ok: result.ok,
        error: result.error ?? null,
        cleanupError: result.cleanupError ?? null,
        errorCode: result.errorCode ?? null,
        errorDetail: result.errorDetail ?? null,
        cleanupErrorCode: result.cleanupErrorCode ?? null,
        cleanupErrorDetail: result.cleanupErrorDetail ?? null,
      };
    },
    async dump(file: string) {
      await writeFile(file, 'dump-bytes');
    },
  });
}

describe('адреса копий (Т11.03, Т01.11)', () => {
  const backups = fakeBackups();
  const probes: BackupTarget[] = [];
  let probeFails: TargetError | Error | null = null;
  const enqueued: { name: string; actor: JobActor }[] = [];
  const queue: JobQueue = {
    define: () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    enqueue: async (name, _data, actor) => {
      enqueued.push({ name, actor });
      return 'job-1';
    },
    schedule: async () => undefined,
    list: async () => [],
  };
  const deps: BackupDeps = {
    backups,
    version: SHA,
    dir: '/nope',
    storeFor: (target) => ({
      put: async () => undefined,
      list: async () => [],
      remove: async () => undefined,
      probe: async () => {
        probes.push(target);
        if (probeFails) throw probeFails;
      },
    }),
  };
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, jobs: queue, backups: deps }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => new Promise<void>((r) => server.close(() => r())));

  const as = (who: string | null, path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(base + path, { ...init, headers: { cookie: `system-stub-user=${who ?? 'nobody!'}`, ...init.headers } });
  const json = (who: string | null, path: string, method: string, body: unknown): Promise<Response> =>
    as(who, path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });

  it('без входа 401, не Мастер 403 на все три адреса', async () => {
    for (const who of [null, 'employee:e1']) {
      const want = who ? 403 : 401;
      expect((await as(who, '/api/system/backups')).status).toBe(want);
      expect((await json(who, '/api/system/backups/target', 'PUT', { kind: 'server' })).status).toBe(want);
      expect((await json(who, '/api/system/backups/run', 'POST', {})).status).toBe(want);
    }
    expect(backups.saved).toHaveLength(0);
    expect(enqueued).toHaveLength(0);
  });

  it('GET: место, расписание, последняя копия — по договору', async () => {
    const res = await as('master:m1', '/api/system/backups');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ target: { kind: 'server', hasSecret: false }, schedule: { everyDayAtUtc: '03:00' }, last: null });
    expect((await as('master:m1', '/api/system/backups', { method: 'POST' })).status).toBe(405);
  });

  it('GET: у удачной копии со сбоем очистки — cleanupError с кодом, error нет; у неудачной — код и подробность', async () => {
    const lastOf = async (): Promise<unknown> => ((await (await as('master:m1', '/api/system/backups')).json()) as { last: unknown }).last;
    const at = '2026-12-14T03:00:09.000Z';
    await backups.recordResult(
      { name: 'n.dump', sizeBytes: 5, ok: true, cleanupError: 'не удалено', cleanupErrorCode: 'storage-access-denied', cleanupErrorDetail: '403 AccessDenied' },
      { kind: 'system' },
    );
    expect(await lastOf()).toEqual({
      at, name: 'n.dump', sizeBytes: 5, ok: true, cleanupError: 'не удалено', cleanupErrorCode: 'storage-access-denied', cleanupErrorDetail: '403 AccessDenied',
    });
    await backups.recordResult({ name: 'f.dump', sizeBytes: null, ok: false, error: 'нет места', errorCode: 'folder-not-writable', errorDetail: 'ENOSPC' }, { kind: 'system' });
    expect(await lastOf()).toEqual({ at, name: 'f.dump', sizeBytes: null, ok: false, error: 'нет места', errorCode: 'folder-not-writable', errorDetail: 'ENOSPC' });
    // Итог, записанный до 2.12 (без кода): общий код failed, фраза — подробностью.
    await backups.recordResult({ name: 'g.dump', sizeBytes: null, ok: false, error: 'старая причина' }, { kind: 'system' });
    expect(await lastOf()).toEqual({ at, name: 'g.dump', sizeBytes: null, ok: false, error: 'старая причина', errorCode: 'failed', errorDetail: 'старая причина' });
    await backups.recordResult({ name: 'h.dump', sizeBytes: 1, ok: true, cleanupError: 'старая очистка' }, { kind: 'system' });
    expect(await lastOf()).toEqual({ at, name: 'h.dump', sizeBytes: 1, ok: true, cleanupError: 'старая очистка', cleanupErrorCode: 'failed', cleanupErrorDetail: 'старая очистка' });
    backups.lastValue = null;
  });

  it('PUT s3: пробная запись до сохранения, секрет не возвращается; без секрета — прежний', async () => {
    const res = await json('master:m1', '/api/system/backups/target', 'PUT', {
      kind: 's3',
      endpoint: 'http://172.17.0.1:9000/',
      bucket: 'bkt',
      prefix: 'sys',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET-9',
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('SECRET-9');
    expect(JSON.parse(text)).toEqual({
      target: { kind: 's3', endpoint: 'http://172.17.0.1:9000', bucket: 'bkt', prefix: 'sys', accessKeyId: 'AKID', hasSecret: true },
      schedule: { everyDayAtUtc: '03:00' },
      last: null,
    });
    expect(probes.at(-1)).toMatchObject({ kind: 's3', secretAccessKey: 'SECRET-9' });
    const again = await json('master:m1', '/api/system/backups/target', 'PUT', { kind: 's3', endpoint: 'http://172.17.0.1:9000', bucket: 'bk2', accessKeyId: 'AKID' });
    expect(again.status).toBe(200);
    expect(probes.at(-1)).toMatchObject({ bucket: 'bk2', secretAccessKey: 'SECRET-9' });
  });

  it('недоступное место не сохраняется: 400 target-unreachable с кодом причины и подробностью', async () => {
    const before = backups.saved.length;
    const put = (): Promise<Response> =>
      json('master:m1', '/api/system/backups/target', 'PUT', { kind: 's3', endpoint: 'https://s3.example.com', bucket: 'zz9', accessKeyId: 'A', secretAccessKey: 'S' });
    probeFails = new TargetError('storage-no-answer', 'хранилище не отвечает', 'ECONNREFUSED');
    let res = await put();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'target-unreachable', reasonCode: 'storage-no-answer', reason: 'хранилище не отвечает (ECONNREFUSED)', detail: 'ECONNREFUSED' });
    probeFails = new TargetError('storage-mismatch', 'прочитано не то');
    res = await put();
    expect(await res.json()).toEqual({ error: 'target-unreachable', reasonCode: 'storage-mismatch', reason: 'прочитано не то' });
    probeFails = new Error('что-то иное');
    res = await put();
    expect(await res.json()).toEqual({ error: 'target-unreachable', reasonCode: 'failed', reason: 'место недоступно' });
    probeFails = null;
    expect(backups.saved).toHaveLength(before);
  });

  it('неполные и плохие поля — 400 invalid с кодом причины на каждый случай', async () => {
    const ok = { kind: 's3', endpoint: 'https://s3.example.com', bucket: 'bkt', accessKeyId: 'A', secretAccessKey: 'S' };
    const cases: [unknown, string][] = [
      [{}, 'kind-invalid'],
      [{ kind: 'ftp' }, 'kind-invalid'],
      [{ ...ok, endpoint: undefined }, 'endpoint-missing'],
      [{ ...ok, endpoint: 'not a url' }, 'endpoint-unreadable'],
      [{ ...ok, endpoint: 'https://u:p@s3.example.com' }, 'endpoint-credentials'],
      [{ ...ok, endpoint: 'https://s3.example.com/?x=1' }, 'endpoint-query'],
      [{ ...ok, endpoint: 'http://storage.example.com' }, 'endpoint-http-public'],
      [{ ...ok, endpoint: 'ftp://s3.example.com' }, 'endpoint-scheme'],
      [{ ...ok, bucket: undefined }, 'bucket-invalid'],
      [{ ...ok, bucket: 'BK_bad' }, 'bucket-invalid'],
      [{ ...ok, accessKeyId: undefined }, 'access-id-missing'],
      [{ ...ok, prefix: 'p'.repeat(513) }, 'prefix-invalid'],
      [{ ...ok, secretAccessKey: '' }, 'secret-invalid'],
    ];
    for (const [body, code] of cases) {
      const res = await json('master:m1', '/api/system/backups/target', 'PUT', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      const got = (await res.json()) as { error: string; reasonCode: string; reason: string };
      expect(got.error, JSON.stringify(body)).toBe('invalid');
      expect(got.reasonCode, JSON.stringify(body)).toBe(code);
      expect(got.reason.length, JSON.stringify(body)).toBeGreaterThan(0);
    }
    expect(new Set(cases.map(([, c]) => c)).size).toBe(INVALID_REASON_CODES.length - 1);
    expect((await as('master:m1', '/api/system/backups/target', { method: 'PUT', body: 'kind=server' })).status).toBe(415);
  });

  it('s3 без секрета и без прежнего — 400 invalid secret-missing', async () => {
    const server = await json('master:m1', '/api/system/backups/target', 'PUT', { kind: 'server' });
    expect(server.status).toBe(200);
    const res = await json('master:m1', '/api/system/backups/target', 'PUT', { kind: 's3', endpoint: 'https://s3.example.com', bucket: 'bkt', accessKeyId: 'A' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid', reasonCode: 'secret-missing', reason: 'нет секрета ключа' });
  });

  it('«сделать сейчас»: 202 { jobId }, задание backup.run от имени Мастера', async () => {
    const res = await json('master:m1', '/api/system/backups/run', 'POST', {});
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ jobId: 'job-1' });
    expect(enqueued.at(-1)).toEqual({ name: BACKUP_JOB, actor: { kind: 'person', id: 'm1', email: expect.any(String) } });
    expect((await as('master:m1', '/api/system/backups/run')).status).toBe(405);
  });

  it('PUT server — пробная запись папки и сохранение', async () => {
    const res = await json('master:m1', '/api/system/backups/target', 'PUT', { kind: 'server' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { target: unknown }).target).toEqual({ kind: 'server', hasSecret: false });
    expect(probes.at(-1)).toEqual({ kind: 'server' });
  });
});

describe('parseTarget', () => {
  it('префикс по умолчанию пустой, адрес без хвостового слеша', () => {
    expect(parseTarget({ kind: 's3', endpoint: 'https://s3.example.com//', bucket: 'b.k-1', accessKeyId: ' A ', secretAccessKey: 'S' })).toEqual({
      kind: 's3',
      endpoint: 'https://s3.example.com',
      bucket: 'b.k-1',
      prefix: '',
      accessKeyId: 'A',
      secretAccessKey: 'S',
    });
  });
});

describe('задание backup.run (Т01.12)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'backup-run-'));
    return async () => rm(dir, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;

  it('копия ложится в папку под своим именем; хранятся последние 10, старые удаляются после успешной новой', async () => {
    const backups = fakeBackups();
    const store = folderStore(dir);
    const src = join(dir, '..', `seed-${Date.now()}`);
    await writeFile(src, 'old');
    for (let i = 0; i < 11; i++) await store.put(backupName(new Date(Date.UTC(2026, 11, 1 + i, 3)), SHA), src);
    await rm(src);
    const now = new Date('2026-12-14T03:00:00Z');
    await runBackup({ backups, version: SHA, dir, now: () => now }, { actor: { kind: 'system' }, signal });
    const names = (await store.list()).map((b) => b.name);
    expect(names).toHaveLength(10);
    expect(names.at(-1)).toBe(backupName(now, SHA));
    expect(names[0]).toBe(backupName(new Date(Date.UTC(2026, 11, 3, 3)), SHA));
    expect(backups.results).toEqual([{ result: { name: backupName(now, SHA), sizeBytes: 10, ok: true }, actor: { kind: 'system' } }]);
    expect((await readdir(dir)).filter((n) => n.startsWith('.'))).toEqual([]);
  });

  it('неудача: в журнал с причиной, старые копии не трогаются, ошибка уходит в очередь (повтор)', async () => {
    const backups = fakeBackups();
    const store = folderStore(dir);
    const src = join(dir, '..', `seed2-${Date.now()}`);
    await writeFile(src, 'old');
    for (let i = 0; i < 12; i++) await store.put(backupName(new Date(Date.UTC(2026, 10, 1 + i, 3)), SHA), src);
    await rm(src);
    const broken: BackupStore = { ...store, put: async () => Promise.reject(new TargetError('storage-refused', 'копия не записана: хранилище ответило', '507')) };
    await expect(
      runBackup({ backups, version: SHA, dir, storeFor: () => broken }, { actor: { kind: 'person', id: 'm1', email: 'm@example.com' }, signal }),
    ).rejects.toThrow(/507/);
    expect(backups.results[0]?.result).toMatchObject({
      ok: false,
      error: 'копия не записана: хранилище ответило (507)',
      errorCode: 'storage-refused',
      errorDetail: '507',
      sizeBytes: 10,
    });
    expect(backups.results[0]?.actor).toEqual({ kind: 'person', id: 'm1', email: 'm@example.com' });
    expect(await store.list()).toHaveLength(12);
  });

  it('сбой очистки старых после записанной копии: копия удалась (cleanupError), без повтора, старые на месте', async () => {
    const backups = fakeBackups();
    const store = folderStore(dir);
    const src = join(dir, '..', `seed3-${Date.now()}`);
    await writeFile(src, 'old');
    for (let i = 0; i < 11; i++) await store.put(backupName(new Date(Date.UTC(2026, 9, 1 + i, 3)), SHA), src);
    await rm(src);
    const stuck: BackupStore = {
      ...store,
      remove: async () => Promise.reject(new TargetError('storage-access-denied', 'старая копия не удалена: хранилище ответило', '403 AccessDenied')),
    };
    const now = new Date('2026-12-14T03:00:00Z');
    await runBackup({ backups, version: SHA, dir, now: () => now, storeFor: () => stuck }, { actor: { kind: 'system' }, signal });
    const cleanupError = 'старая копия не удалена: хранилище ответило (403 AccessDenied)';
    expect(backups.results).toEqual([
      {
        result: { name: backupName(now, SHA), sizeBytes: 10, ok: true, cleanupError, cleanupErrorCode: 'storage-access-denied', cleanupErrorDetail: '403 AccessDenied' },
        actor: { kind: 'system' },
      },
    ]);
    expect(await store.list()).toHaveLength(12);
    expect(await backups.last({ id: 'm1' })).toMatchObject({ ok: true, error: null, cleanupError, cleanupErrorCode: 'storage-access-denied' });
  });

  it('сбой pg_dump — dump-failed с подробностью; прерывание — interrupted; незнакомый сбой записи — failed', async () => {
    const backups = fakeBackups();
    backups.dump = async () => Promise.reject(new Error('pg_dump: код 1: connection refused'));
    await expect(runBackup({ backups, version: SHA, dir }, { actor: { kind: 'system' }, signal })).rejects.toThrow(/pg_dump/);
    expect(backups.results.at(-1)?.result).toMatchObject({ ok: false, errorCode: 'dump-failed', errorDetail: 'pg_dump: код 1: connection refused', sizeBytes: null });

    const stop = new AbortController();
    backups.dump = async () => {
      stop.abort();
      throw new Error('aborted');
    };
    await expect(runBackup({ backups, version: SHA, dir }, { actor: { kind: 'system' }, signal: stop.signal })).rejects.toThrow();
    expect(backups.results.at(-1)?.result).toMatchObject({ ok: false, error: 'interrupted', errorCode: 'interrupted' });
    expect(backups.results.at(-1)?.result).not.toHaveProperty('errorDetail');

    const plain = fakeBackups();
    const odd: BackupStore = { ...folderStore(dir), put: async () => Promise.reject(new Error('странное')) };
    await expect(runBackup({ backups: plain, version: SHA, dir, storeFor: () => odd }, { actor: { kind: 'system' }, signal })).rejects.toThrow('странное');
    expect(plain.results.at(-1)?.result).toMatchObject({ ok: false, error: 'странное', errorCode: 'failed', errorDetail: 'странное' });
  });

  it('сбой записи итога неудачи не прячет исходную причину', async () => {
    const backups = fakeBackups();
    backups.recordResult = async () => Promise.reject(new Error('журнал недоступен'));
    const broken: BackupStore = { ...folderStore(dir), put: async () => Promise.reject(new TargetError('storage-refused', 'копия не записана: хранилище ответило', '500')) };
    await expect(runBackup({ backups, version: SHA, dir, storeFor: () => broken }, { actor: { kind: 'system' }, signal })).rejects.toThrow(
      'копия не записана: хранилище ответило (500)',
    );
  });

  it('задание определено с повторами, расписание — раз в сутки в 03:00 UTC', async () => {
    const defined: string[] = [];
    const scheduled: [string, JobSchedule][] = [];
    const queue = {
      define: (d: { name: string }) => defined.push(d.name),
      schedule: async (name: string, s: JobSchedule) => {
        scheduled.push([name, s]);
      },
    } as unknown as JobQueue;
    defineBackupJob(queue, { backups: fakeBackups(), version: SHA, dir });
    await scheduleBackups(queue);
    expect(defined).toEqual(['backup.run']);
    expect(scheduled).toEqual([['backup.run', { at: '03:00' }]]);
  });
});

describe('команда restore', () => {
  it('аргументы: --from обязателен, --force по желанию', () => {
    expect(parseArgs(['--from', 'a.dump'])).toEqual({ from: 'a.dump', force: false });
    expect(parseArgs(['--from=/x/a.dump', '--force'])).toEqual({ from: '/x/a.dump', force: true });
    expect(parseArgs([])).toMatch(/использование/);
    expect(parseArgs(['--what'])).toMatch(/неизвестный аргумент/);
  });

  it('имя — из папки копий, путь — как есть; не имя и не путь — отказ', () => {
    const name = backupName(new Date('2026-12-14T03:00:00Z'), SHA);
    expect(resolveSource(name, '/var/lib/system/backups')).toBe(`/var/lib/system/backups/${name}`);
    expect(resolveSource('/tmp/x.dump', '/d')).toBe('/tmp/x.dump');
    expect(resolveSource('whatever', '/d')).toBeNull();
  });

  it('коды выхода: неверный вызов 64, нет файла 1', async () => {
    expect(await restoreMain([], {})).toBe(EXIT.usage);
    expect(await restoreMain(['--from', '/нет/такого.dump'], {})).toBe(EXIT.failed);
  });
});
