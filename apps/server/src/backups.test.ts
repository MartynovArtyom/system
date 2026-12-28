// Адреса резервных копий, задание backup.run и разбор команды restore (карточка 2.5, договор #130).
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeysRestoreFailedError, RestoreRefusedError, type BackupLast, type BackupLastOk, type BackupResult, type KeysSnapshot, type BackupTarget, type BackupTargetInput, type BackupTargetView, type Backups, type JobActor, type JobQueue, type JobSchedule } from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import { TargetError, backupName, folderStore, keysSnapName, type BackupStore } from './backup-store.js';
import { BACKUP_JOB, INVALID_REASON_CODES, KEYS_REASON_CODES, defineBackupJob, keptBackups, parseTarget, runBackup, scheduleBackups, type BackupDeps } from './backups.js';
import { folderFileStore } from './file-store.js';
import { EXIT, KEYS_STEP, main as restoreMain, parseArgs, resolveSource, restoreFiles, type RestoreSteps } from './restore.js';
import { stubWhoAmI } from './whoami-stub.test.js';
import { folderQuarantine } from './upload-quarantine.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

function fakeBackups(): Backups & {
  saved: BackupTargetInput[];
  results: { result: BackupResult; actor: JobActor }[];
  target: BackupTarget;
  lastValue: BackupLast | null;
  days: number;
  ok: BackupLastOk | null;
  since: Date | null;
} {
  const state = {
    saved: [] as BackupTargetInput[],
    results: [] as { result: BackupResult; actor: JobActor }[],
    target: { kind: 'server' } as BackupTarget,
    lastValue: null as BackupLast | null,
    days: 10,
    ok: null as BackupLastOk | null,
    since: null as Date | null,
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
        keysState: result.keys?.state ?? null,
        keysReason: result.keys?.reason ?? null,
        filesState: result.files?.state ?? null,
        filesReason: result.files?.reason ?? null,
      };
    },
    async dump(file: string) {
      await writeFile(file, 'dump-bytes');
    },
    async viewKeepDays(viewer: { id: string }) {
      if (viewer.id !== 'm1' && viewer.id !== 'keeper') throw Object.assign(new Error('x'), { code: 'BACKUPS_FORBIDDEN' });
      return state.days;
    },
    async saveKeepDays(days: number) {
      state.days = days;
      return days;
    },
    keepDays: async () => state.days,
    lastOk: async () => state.ok,
    okSince: async () => state.since,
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
      listFiles: async () => new Set<string>(),
      putFile: async () => undefined,
      listRemovals: async () => [],
      readRemovals: async () => '',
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
    fetch(base + path, { ...init, headers: { cookie: `system-stub-user=${who ?? 'nobody!'}`, origin: base, ...init.headers } });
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

describe('срок хранения копий (карточка 6.154; Т01.21)', () => {
  const at = (iso: string): string => backupName(new Date(iso), SHA);
  const now = new Date('2026-12-14T03:00:00Z');

  it('старше срока — ни одной, кроме самой новой; в пределах срока — последняя каждого дня и десять самых новых', () => {
    const days = Array.from({ length: 13 }, (_, i) => at(new Date(Date.UTC(2026, 11, 1 + i, 3)).toISOString()));
    // Ровно десять суток — ещё в пределах срока.
    expect([...keptBackups(days, 10, now)].sort()).toEqual(days.slice(3));
    // Одни старые: остаётся последняя, иначе базу поднять не из чего.
    expect([...keptBackups(days.slice(0, 3), 10, now)]).toEqual([days[2]]);
    expect(keptBackups([], 10, now).size).toBe(0);
    // Много ручных копий сегодня прошлые дни не вытесняют и сами не копятся.
    const manual = Array.from({ length: 30 }, (_, i) => at(new Date(Date.UTC(2026, 11, 14, 1, i)).toISOString()));
    const kept = keptBackups([...manual, ...days], 10, now);
    expect(days.slice(3).every((n) => kept.has(n))).toBe(true);
    expect(manual.filter((n) => kept.has(n))).toEqual(manual.slice(-10));
    // Длинный срок: каждый день на месте, из двух копий дня — последняя.
    const long = Array.from({ length: 60 }, (_, i) => at(new Date(Date.UTC(2026, 9, 16 + i, 2)).toISOString()));
    const first = at('2026-10-20T01:00:00Z');
    const all = keptBackups([first, ...long], 60, now);
    expect(all.size).toBe(60);
    expect(all.has(first)).toBe(false);
  });

  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'backup-keep-'));
    return async () => rm(dir, { recursive: true, force: true });
  });
  const seed = async (...isos: string[]): Promise<void> => {
    for (const iso of isos) await writeFile(join(dir, at(iso)), 'old');
  };
  const names = async (): Promise<string[]> => (await folderStore(dir).list()).map((b) => b.name).sort();
  const told: [string, ...unknown[]][] = [];
  const notify = {
    backupMissing: async (...a: [string, Date]) => void told.push(['missing', ...a]),
    backupStale: async (...a: [Date, number]) => void told.push(['stale', ...a]),
  };
  beforeEach(() => void told.splice(0));
  const run = (backups: Backups, extra: Partial<BackupDeps> = {}): Promise<void> =>
    runBackup({ backups, version: SHA, dir, now: () => now, notify, ...extra }, { actor: { kind: 'system' }, signal: new AbortController().signal });

  it('новая копия не удалась: старше срока убраны и тогда, последняя удачная остаётся; копий нет дольше срока — Мастеру', async () => {
    const backups = fakeBackups();
    backups.dump = async () => Promise.reject(new Error('pg_dump: код 1'));
    await seed('2026-11-20T03:00:00Z', '2026-11-21T03:00:00Z', '2026-11-22T03:00:00Z');
    backups.since = new Date('2026-12-05T03:00:00Z');
    await expect(run(backups)).rejects.toThrow('pg_dump');
    expect(await names()).toEqual([at('2026-11-22T03:00:00Z')]);
    expect(told).toEqual([]);
    backups.since = new Date('2026-11-22T03:00:00Z');
    await expect(run(backups)).rejects.toThrow('pg_dump');
    expect(told).toEqual([['stale', backups.since, 10]]);
    expect(await names()).toEqual([at('2026-11-22T03:00:00Z')]);
  });

  it('срок не прочитан — не удалено ничего', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const backups = fakeBackups();
      backups.keepDays = async () => Promise.reject(new Error('база не ответила'));
      await seed('2026-11-20T03:00:00Z', '2026-11-21T03:00:00Z');
      await run(backups);
      expect(await names()).toHaveLength(3);
      expect(backups.results[0]?.result).toMatchObject({ ok: true, cleanupErrorCode: 'failed' });
    } finally {
      errors.mockRestore();
    }
  });

  it('последняя копия пропала из своего места — Мастеру; место сменили, есть новее, копий не было — молчим', async () => {
    const last = { name: at('2026-12-13T03:00:00Z'), at: new Date('2026-12-13T03:00:10Z'), sameTarget: true };
    const backups = fakeBackups();
    await run(backups);
    expect(told).toEqual([]);
    await rm(join(dir, at(now.toISOString())));
    await seed('2026-12-12T03:00:00Z');
    backups.ok = { ...last, sameTarget: false };
    await run(backups);
    expect(told).toEqual([]);
    await rm(join(dir, at(now.toISOString())));
    backups.ok = last;
    await run(backups);
    expect(told).toEqual([['missing', last.name, last.at]]);
    // Сейчас на месте копия новее записанной: базу подняли из копии.
    await run(backups);
    expect(told).toHaveLength(1);
  });

  it('место не ответило на проверку пропажи — копия всё равно снимается', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const backups = fakeBackups();
      backups.lastOk = async () => Promise.reject(new Error('обрыв'));
      await run(backups);
      expect(backups.results[0]?.result.ok).toBe(true);
      expect(told).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('адрес: Мастер и человек с правом видят и меняют срок, остальным 403; вне пределов — 400 days-invalid', async () => {
    const backups = fakeBackups();
    const queue = { define: () => undefined, start: async () => undefined, stop: async () => undefined, enqueue: async () => 'j', schedule: async () => undefined, list: async () => [] } as JobQueue;
    const server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, jobs: queue, backups: { backups, version: SHA, dir } }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/system/backups/keep`;
    const call = (who: string, init: RequestInit = {}): Promise<Response> =>
      fetch(url, { ...init, headers: { cookie: `system-stub-user=${who}`, 'content-type': 'application/json', origin: new URL(url).origin } });
    const put = (who: string, days: unknown): Promise<Response> => call(who, { method: 'PUT', body: JSON.stringify({ days }) });
    try {
      expect((await call('nobody:x')).status).toBe(401);
      expect((await call('employee:u1')).status).toBe(403);
      expect((await put('employee:u1', 5)).status).toBe(403);
      // Право проверяется раньше значения.
      expect((await put('employee:u1', 'x')).status).toBe(403);
      expect(await (await call('master:m1')).json()).toEqual({ days: 10, min: 1, max: 365 });
      expect(await (await put('employee:keeper', 14)).json()).toEqual({ days: 14, min: 1, max: 365 });
      for (const bad of [0, 366, 1.5, '10', null, undefined]) {
        const res = await put('master:m1', bad);
        expect(res.status, String(bad)).toBe(400);
        expect(await res.json(), String(bad)).toMatchObject({ error: 'invalid', reasonCode: 'days-invalid' });
      }
      expect(backups.days).toBe(14);
      expect((await call('master:m1', { method: 'DELETE' })).status).toBe(405);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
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

  it('копия ложится в папку под своим именем; хранятся копии за срок, старше — удаляются', async () => {
    const backups = fakeBackups();
    backups.days = 11;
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
    // Установка без хранилища ключей: снимка нет, кода нет (карточка 2.13).
    expect(backups.results).toEqual([{ result: { name: backupName(now, SHA), sizeBytes: 10, ok: true, keys: { state: 'none' } }, actor: { kind: 'system' } }]);
    expect((await readdir(dir)).filter((n) => n.startsWith('.'))).toEqual([]);
  });

  it('неудача: в журнал с причиной, копии в пределах срока не трогаются, ошибка уходит в очередь (повтор)', async () => {
    const backups = fakeBackups();
    const store = folderStore(dir);
    const src = join(dir, '..', `seed2-${Date.now()}`);
    await writeFile(src, 'old');
    for (let i = 0; i < 12; i++) await store.put(backupName(new Date(Date.UTC(2026, 10, 1 + i, 3)), SHA), src);
    await rm(src);
    backups.days = 12;
    const broken: BackupStore = { ...store, put: async () => Promise.reject(new TargetError('storage-refused', 'копия не записана: хранилище ответило', '507')) };
    await expect(
      runBackup({ backups, version: SHA, dir, now: () => new Date('2026-11-12T04:00:00Z'), storeFor: () => broken }, { actor: { kind: 'person', id: 'm1', email: 'm@example.com' }, signal }),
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
        result: { name: backupName(now, SHA), sizeBytes: 10, ok: true, cleanupError, cleanupErrorCode: 'storage-access-denied', cleanupErrorDetail: '403 AccessDenied', keys: { state: 'none' } },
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

describe('снимок хранилища ключей рядом с копией (карточка 2.13)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'backup-keys-'));
    return async () => rm(dir, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const now = new Date('2026-12-21T03:00:00Z');
  const name = backupName(now, SHA);
  const keysOf = (snap: KeysSnapshot | Error) => ({
    calls: 0,
    async snapshot() {
      this.calls += 1;
      if (snap instanceof Error) throw snap;
      return snap;
    },
  });
  const run = (backups: ReturnType<typeof fakeBackups>, extra: Partial<BackupDeps> = {}) =>
    runBackup({ backups, version: SHA, dir, now: () => now, ...extra }, { actor: { kind: 'system' }, signal });

  it('ключи вошли: снимок лежит рядом под именем копии с .keys.snap, итог — included', async () => {
    const backups = fakeBackups();
    await run(backups, { keys: keysOf({ state: 'included', bytes: new TextEncoder().encode('snap-bytes') }) });
    expect((await readdir(dir)).sort()).toEqual([name, keysSnapName(name)].sort());
    expect(keysSnapName(name)).toBe(name.replace(/\.dump$/, '.keys.snap'));
    expect(backups.results[0]?.result).toEqual({ name, sizeBytes: 10, ok: true, keys: { state: 'included' } });
  });

  it('кода нет — none; нет хранилища у установки — none; снимка нет, копия удалась', async () => {
    for (const keys of [keysOf({ state: 'none' }), undefined]) {
      const backups = fakeBackups();
      await run(backups, keys ? { keys } : {});
      expect(await readdir(dir)).toEqual([name]);
      expect(backups.results[0]?.result).toEqual({ name, sizeBytes: 10, ok: true, keys: { state: 'none' } });
    }
  });

  it('закрыто, чужое, старая политика, не отвечает — копия удалась, причина отдельно от error и cleanupError', async () => {
    for (const reason of ['closed', 'foreign', 'old-policy', 'unavailable'] as const) {
      const backups = fakeBackups();
      await run(backups, { keys: keysOf({ state: 'skipped', reason }) });
      expect(await readdir(dir)).toEqual([name]);
      const result = backups.results[0]?.result;
      expect(result).toEqual({ name, sizeBytes: 10, ok: true, keys: { state: 'skipped', reason } });
      expect(KEYS_REASON_CODES).toContain(reason);
    }
  });

  it('снимок бросил — unavailable; снимок не лёг в место — write-failed, частичного снимка нет; копия удалась', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const backups = fakeBackups();
      await run(backups, { keys: keysOf(new Error('обрыв')) });
      expect(backups.results[0]?.result).toMatchObject({ ok: true, keys: { state: 'skipped', reason: 'unavailable' } });

      const failing = fakeBackups();
      const base = folderStore(dir);
      const removed: string[] = [];
      const store: BackupStore = {
        ...base,
        put: async (n, f, s) => {
          if (n.endsWith('.keys.snap')) throw new TargetError('folder-not-writable', 'нет места', 'ENOSPC');
          return base.put(n, f, s);
        },
        remove: async (n, s) => {
          removed.push(n);
          return base.remove(n, s);
        },
      };
      await rm(join(dir, name), { force: true });
      await run(failing, { storeFor: () => store, keys: keysOf({ state: 'included', bytes: new Uint8Array([1, 2, 3]) }) });
      expect(failing.results[0]?.result).toEqual({ name, sizeBytes: 10, ok: true, keys: { state: 'skipped', reason: 'write-failed' } });
      expect(removed).toContain(keysSnapName(name));
      expect(await readdir(dir)).toEqual([name]);
    } finally {
      errors.mockRestore();
    }
  });

  it('пара — одна копия: пара хранится за срок, снимок удаляется со своей копией, снимок без копии — тоже', async () => {
    const backups = fakeBackups();
    backups.days = 18;
    const store = folderStore(dir);
    const src = join(dir, '..', `seed-keys-${Date.now()}`);
    await writeFile(src, 'old');
    const olds = Array.from({ length: 11 }, (_, i) => backupName(new Date(Date.UTC(2026, 11, 1 + i, 3)), SHA));
    for (const n of olds) {
      await store.put(n, src);
      // У части старых копий снимка нет (код тогда ещё не создан) — это тоже копии.
      if (olds.indexOf(n) % 2 === 0) await store.put(keysSnapName(n), src);
    }
    // Осиротевший снимок: его копии нет.
    const orphan = keysSnapName(backupName(new Date(Date.UTC(2026, 10, 1, 3)), SHA));
    await store.put(orphan, src);
    await rm(src);
    await run(backups, { keys: keysOf({ state: 'included', bytes: new Uint8Array([7]) }) });
    const names = (await store.list()).map((b) => b.name);
    const dumps = names.filter((n) => n.endsWith('.dump'));
    expect(dumps).toHaveLength(10);
    expect(dumps.at(-1)).toBe(name);
    expect(dumps[0]).toBe(olds[2]);
    const snaps = names.filter((n) => n.endsWith('.keys.snap')).sort();
    const expected = [...olds.slice(2).filter((n) => olds.indexOf(n) % 2 === 0), name].map(keysSnapName).sort();
    expect(snaps).toEqual(expected);
    expect(names).not.toContain(orphan);
    expect(names).not.toContain(keysSnapName(olds[0] ?? ''));
  });

  it('GET: у удачной копии — keys; у копии до 2.13 поля нет; у неудачной — нет', async () => {
    const backups = fakeBackups();
    const queue = { define: () => undefined, start: async () => undefined, stop: async () => undefined, enqueue: async () => 'j', schedule: async () => undefined, list: async () => [] } as JobQueue;
    const server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, jobs: queue, backups: { backups, version: SHA, dir } }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const lastOf = async (): Promise<Record<string, unknown>> =>
      ((await (await fetch(`${base}/api/system/backups`, { headers: { cookie: 'system-stub-user=master:m1' } })).json()) as { last: Record<string, unknown> }).last;
    try {
      await backups.recordResult({ name, sizeBytes: 1, ok: true, keys: { state: 'skipped', reason: 'old-policy' } }, { kind: 'system' });
      expect((await lastOf())['keys']).toEqual({ state: 'skipped', reason: 'old-policy' });
      await backups.recordResult({ name, sizeBytes: 1, ok: true, keys: { state: 'included' } }, { kind: 'system' });
      expect((await lastOf())['keys']).toEqual({ state: 'included' });
      await backups.recordResult({ name, sizeBytes: 1, ok: true }, { kind: 'system' });
      expect('keys' in (await lastOf())).toBe(false);
      await backups.recordResult({ name, sizeBytes: null, ok: false, error: 'x', errorCode: 'failed', keys: { state: 'included' } }, { kind: 'system' });
      expect('keys' in (await lastOf())).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('команда restore: пара «копия + снимок ключей» (карточка 2.13)', () => {
  let dir: string;
  let keysServer: Server | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'restore-keys-'));
    return async () => {
      await rm(dir, { recursive: true, force: true });
      if (keysServer) await new Promise<void>((r) => keysServer?.close(() => r()));
      keysServer = undefined;
    };
  });
  const name = backupName(new Date('2026-12-21T03:00:00Z'), SHA);
  /** Подставное хранилище ключей: отвечает только на состояние. */
  async function fakeKeys(initialized: boolean): Promise<string> {
    keysServer = createServer((req, res) => {
      res.writeHead(req.url === '/v1/sys/seal-status' ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ initialized, sealed: true }));
    });
    await new Promise<void>((r) => keysServer?.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(keysServer.address() as AddressInfo).port}`;
  }
  // Без PGHOST шаг подъёма базы бросает «не задан PGHOST»: отказ с кодом раньше него — значит, база не тронута.
  const noDb = { SYSTEM_BACKUP_DIR: '' } as NodeJS.ProcessEnv;

  it('снимок есть, хранилище не пустое — код 4 и понятный текст до подъёма базы', async () => {
    await writeFile(join(dir, name), 'dump');
    await writeFile(join(dir, keysSnapName(name)), 'snap');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const code = await restoreMain(['--from', join(dir, name)], { ...noDb, SYSTEM_KEYS_ADDR: await fakeKeys(true) });
      expect(code).toBe(EXIT.keysNotEmpty);
      expect(EXIT.keysNotEmpty).toBe(4);
      expect(EXIT.serverRunning).toBe(3);
      expect(errors.mock.calls.flat().join(' ')).toMatch(/хранилище ключей уже создано.*база не тронута/);
      expect(errors.mock.calls.flat().join(' ')).toContain(KEYS_STEP);
    } finally {
      errors.mockRestore();
    }
  });

  it('снимок есть, адрес хранилища не задан или оно не отвечает — код 1 до подъёма базы', async () => {
    await writeFile(join(dir, name), 'dump');
    await writeFile(join(dir, keysSnapName(name)), 'snap');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await restoreMain(['--from', join(dir, name)], noDb)).toBe(EXIT.failed);
      expect(errors.mock.calls.flat().join(' ')).toMatch(/SYSTEM_KEYS_ADDR.*база не тронута/);
      const closed = await fakeKeys(false);
      await new Promise<void>((r) => keysServer?.close(() => r()));
      keysServer = undefined;
      expect(await restoreMain(['--from', join(dir, name)], { ...noDb, SYSTEM_KEYS_ADDR: closed })).toBe(EXIT.failed);
      expect(errors.mock.calls.flat().join(' ')).toMatch(/хранилище ключей не ответило.*база не тронута/);
    } finally {
      errors.mockRestore();
    }
  });

  it('снимок есть, хранилище пустое — идёт подъём базы; снимка нет — предупреждение и подъём базы, как прежде', async () => {
    await writeFile(join(dir, name), 'dump');
    await writeFile(join(dir, keysSnapName(name)), 'snap');
    const address = await fakeKeys(false);
    await expect(restoreMain(['--from', join(dir, name)], { ...noDb, SYSTEM_KEYS_ADDR: address })).rejects.toThrow(/PGHOST/);
    await rm(join(dir, keysSnapName(name)));
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(restoreMain(['--from', join(dir, name)], noDb)).rejects.toThrow(/PGHOST/);
      expect(warns.mock.calls.flat().join(' ')).toMatch(/нет снимка хранилища ключей/);
    } finally {
      warns.mockRestore();
    }
  });
});

describe('команда restore: порядок «проверки базы → ключи → база» и код 5 (#154, 7897169446)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'restore-order-'));
    return async () => rm(dir, { recursive: true, force: true });
  });
  const name = backupName(new Date('2026-12-21T03:00:00Z'), SHA);
  const env = { SYSTEM_BACKUP_DIR: '', SYSTEM_KEYS_ADDR: 'http://keys.invalid:8200', PGHOST: 'db.invalid', POSTGRES_PASSWORD: 'x' } as NodeJS.ProcessEnv;
  function steps(over: Partial<RestoreSteps> = {}): RestoreSteps & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      checkDatabase: async () => void calls.push('checkDatabase'),
      keysInitialized: async () => (calls.push('keysInitialized'), false),
      restoreKeys: async () => void calls.push('restoreKeys'),
      restoreDatabase: async () => void calls.push('restoreDatabase'),
      migrate: async () => (calls.push('migrate'), []),
      fileIds: async () => [],
      ...over,
    };
  }
  async function pairFiles(withSnap = true): Promise<string> {
    await writeFile(join(dir, name), 'dump');
    if (withSnap) await writeFile(join(dir, keysSnapName(name)), 'snap');
    return join(dir, name);
  }
  const quiet = () => {
    const spies = (['log', 'warn', 'error'] as const).map((l) => vi.spyOn(console, l).mockImplementation(() => undefined));
    return { text: () => spies.flatMap((x) => x.mock.calls.flat()).join(' '), restore: () => spies.forEach((x) => x.mockRestore()) };
  };

  it('удачный подъём пары: хранилище пустое → проверки базы → ключи → база → миграции', async () => {
    const s = steps();
    const q = quiet();
    try {
      expect(await restoreMain(['--from', await pairFiles()], env, s)).toBe(EXIT.ok);
    } finally {
      q.restore();
    }
    expect(s.calls).toEqual(['keysInitialized', 'checkDatabase', 'restoreKeys', 'restoreDatabase', 'migrate']);
  });

  it('сбой ключей на любом шаге после создания — код 5, база не тронута, текст с шагом', async () => {
    for (const step of ['create', 'open', 'active', 'load'] as const) {
      const s = steps({ restoreKeys: async () => Promise.reject(new KeysRestoreFailedError(step, 'ответ 500')) });
      const q = quiet();
      try {
        expect(await restoreMain(['--from', await pairFiles()], env, s)).toBe(EXIT.keysFailed);
        expect(EXIT.keysFailed).toBe(5);
        expect(s.calls).not.toContain('restoreDatabase');
        expect(q.text()).toContain(`шаг ${step}`);
        expect(q.text()).toMatch(/база не тронута/);
        expect(q.text()).toContain(KEYS_STEP);
      } finally {
        q.restore();
      }
    }
  });

  it('сбой ключей — команда выводит текст ошибки хранилища целиком (карточка 2.25)', async () => {
    const detail = 'ответ 400: cannot unseal: invalid key; *** hidden; a fairly long reason text for the operator';
    const s = steps({ restoreKeys: async () => Promise.reject(new KeysRestoreFailedError('open', detail)) });
    const q = quiet();
    try {
      expect(await restoreMain(['--from', await pairFiles()], env, s)).toBe(EXIT.keysFailed);
      expect(q.text()).toContain(`ключи не подняты: хранилище ключей не поднято (шаг open): ${detail}; база не тронута`);
    } finally {
      q.restore();
    }
  });

  it('отказ по базе (не пустая, работает сервер) — до подъёма ключей: хранилище не тронуто', async () => {
    for (const [reason, code] of [
      ['not-empty', EXIT.notEmpty],
      ['server-running', EXIT.serverRunning],
    ] as const) {
      const s = steps({ checkDatabase: async () => Promise.reject(new RestoreRefusedError(reason, 'нет')) });
      const q = quiet();
      try {
        expect(await restoreMain(['--from', await pairFiles()], env, s)).toBe(code);
      } finally {
        q.restore();
      }
      expect(s.calls).not.toContain('restoreKeys');
      expect(s.calls).not.toContain('restoreDatabase');
    }
  });

  it('без снимка ключи не трогаются: проверки базы → база → миграции', async () => {
    const s = steps();
    const q = quiet();
    try {
      expect(await restoreMain(['--from', await pairFiles(false)], env, s)).toBe(EXIT.ok);
    } finally {
      q.restore();
    }
    expect(s.calls).toEqual(['checkDatabase', 'restoreDatabase', 'migrate']);
  });
});

describe('файлы людей в копии (карточка 5.2)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'backup-files-'));
    return async () => rm(dir, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const now = new Date('2026-12-22T03:00:00Z');
  const one = async function* (text: string) {
    yield Buffer.from(text);
  };
  const run = (backups: ReturnType<typeof fakeBackups>, extra: Partial<BackupDeps>, at = now) =>
    runBackup({ backups, version: SHA, dir, now: () => at, ...extra }, { actor: { kind: 'system' }, signal });

  it('уборка и ротация копий файлы не трогают: 12 копий подряд, остаются 10 за срок, файл на месте', async () => {
    const store = folderFileStore(join(dir, 'files'));
    const id = randomUUID();
    await store.put(id, one('байты'));
    const backups = fakeBackups();
    backups.days = 9;
    for (let i = 0; i < 12; i++) await run(backups, { files: { ids: async () => [id], store } }, new Date(Date.UTC(2026, 11, 1 + i, 3)));
    expect((await folderStore(dir).list()).length).toBe(10);
    expect((await readFile(store.pathOf(id))).toString()).toBe('байты');
    expect(await readdir(join(dir, 'files', id.slice(0, 2)))).toEqual([id]);
    expect(backups.results.at(-1)?.result.files).toEqual({ state: 'included' });
  });

  it('карантин и рабочая папка проверки лежат рядом с файлами, но в копию не входят (5.8; решение #265 7947538156, п. 2)', async () => {
    const store = folderFileStore(join(dir, 'files'));
    const [good, caught] = [randomUUID(), randomUUID()];
    for (const id of [good, caught]) await store.put(id, one(id));
    expect(await folderQuarantine(join(dir, 'quarantine'), store).take(caught)).toBe('kept');
    await mkdir(join(dir, 'scan'), { recursive: true });
    await writeFile(join(dir, 'scan', 'daily.cvd'), 'базы');
    const away = join(dir, 'away');
    const backups = fakeBackups();
    await run(backups, { storeFor: () => folderStore(away), files: { ids: async () => [good], store } });
    expect(backups.results.at(-1)?.result.files).toEqual({ state: 'included' });
    expect((await readdir(away)).sort()).toEqual([backupName(now, SHA), 'files'].sort());
    expect(await folderStore(away).listFiles()).toEqual(new Set([good]));
    expect((await folderStore(dir).list()).map((b) => b.name)).toEqual([]);
  });

  it('в другое место досылаются только новые; потерянный — missing, остальные дошли; сбой — write-failed, копия удалась', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const store = folderFileStore(join(dir, 'files'));
      const target = folderStore(join(dir, 'away'));
      const [a, b, lost] = [randomUUID(), randomUUID(), randomUUID()];
      for (const id of [a, b]) await store.put(id, one(id));
      const sent: string[] = [];
      let broken = false;
      const away: BackupStore = {
        ...target,
        putFile: async (id, path, s) => {
          if (broken) throw new Error('сеть');
          sent.push(id);
          await target.putFile(id, path, s);
        },
      };
      const backups = fakeBackups();
      await run(backups, { storeFor: () => away, files: { ids: async () => [a], store } });
      await run(backups, { storeFor: () => away, files: { ids: async () => [a, lost, b], store } });
      expect(sent).toEqual([a, b]);
      expect(await away.listFiles()).toEqual(new Set([a, b]));
      expect(backups.results.map((r) => r.result.files)).toEqual([{ state: 'included' }, { state: 'skipped', reason: 'missing' }]);
      broken = true;
      const c = randomUUID();
      await store.put(c, one('c'));
      await run(backups, { storeFor: () => away, files: { ids: async () => [c], store } });
      expect(backups.results.at(-1)?.result).toMatchObject({ ok: true, files: { state: 'skipped', reason: 'write-failed' } });
    } finally {
      errors.mockRestore();
    }
  });

  it('подъём: недостающие берутся рядом с копией — по папкам и плоско; чего нет, перечислено; что есть, не трогается', async () => {
    const from = join(dir, 'from');
    const to = join(dir, 'to');
    const [nested, flat, have, lost] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await folderFileStore(from).put(nested, one('n'));
    await mkdir(from, { recursive: true });
    await writeFile(join(from, flat), 'f');
    await folderFileStore(from).put(have, one('другое'));
    await folderFileStore(to).put(have, one('своё'));
    expect(await restoreFiles([nested, flat, have, lost], from, to)).toEqual({ copied: 2, lost: [lost] });
    const text = async (id: string): Promise<string> => (await readFile(folderFileStore(to).pathOf(id))).toString();
    expect([await text(nested), await text(flat), await text(have)]).toEqual(['n', 'f', 'своё']);
  });

  it('команда restore: потерянные файлы — предупреждение со списком, код 0; сбой проверки файлов — код 1', async () => {
    const name = backupName(now, SHA);
    await writeFile(join(dir, name), 'dump');
    const id = randomUUID();
    const steps = (fileIds: () => Promise<string[]>): RestoreSteps => ({
      checkDatabase: async () => undefined,
      keysInitialized: async () => false,
      restoreKeys: async () => undefined,
      restoreDatabase: async () => undefined,
      migrate: async () => [],
      fileIds,
    });
    const env = { SYSTEM_KEYS_ADDR: '', PGHOST: 'db.invalid', POSTGRES_PASSWORD: 'x', SYSTEM_FILES_DIR: join(dir, 'to') } as NodeJS.ProcessEnv;
    const spies = (['log', 'warn', 'error'] as const).map((l) => vi.spyOn(console, l).mockImplementation(() => undefined));
    try {
      expect(await restoreMain(['--from', join(dir, name)], env, steps(async () => [id]))).toBe(EXIT.ok);
      expect(spies.flatMap((s) => s.mock.calls.flat()).join(' ')).toContain(`нет байтов файлов (1): ${id}`);
      expect(await restoreMain(['--from', join(dir, name)], env, steps(async () => Promise.reject(new Error('база'))))).toBe(EXIT.failed);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});
