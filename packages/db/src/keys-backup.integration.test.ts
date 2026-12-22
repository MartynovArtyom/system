// Снимок хранилища ключей в резервной копии и подъём пары «копия базы + снимок» (карточка 2.13; Т01.16, Т08.29)
// на настоящих PostgreSQL и OpenBao. OpenBao — тем же образом и с той же настройкой, что в docker-compose.yml, через
// docker на время прогона (как personal-key.integration.test.ts). Нет docker — тест падает, а не пропускается.
// Здесь — шов: снимок, подъём, состояние после подъёма. Порядок шагов задания копии и команды restore (отказ до
// подъёма базы, код выхода 4) проверяется в apps/server/src/backups.test.ts на подставных частях.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  keysInitialized,
  KeysNotEmptyError,
  KeysRestoreFailedError,
  KEYS_RESTORE_ATTEMPTS,
  openDatabase,
  restoreDatabase,
  restoreKeysSnapshot,
  ROLE_ID_SECRET,
  SECRET_ID_SECRET,
  type Database,
  type PersonalKeys,
} from './index.js';
import { memoryJournal } from './memory-journal.test.js';
import { ensurePgTools } from './pg-tools.test.js';
import type { PgTools } from './backups.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const COMPOSE = (): string => readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');

function keysImage(): string {
  const m = /^\s+image:\s+(openbao\/openbao:[^\s]+@sha256:[0-9a-f]{64})\s*$/m.exec(COMPOSE());
  if (!m?.[1]) throw new Error('в docker-compose.yml нет образа openbao/openbao с digest');
  return m[1];
}

function keysConfig(): string {
  const m = /^\s+BAO_LOCAL_CONFIG:\s+'(.+)'\s*$/m.exec(COMPOSE());
  if (!m?.[1]) throw new Error('в docker-compose.yml нет BAO_LOCAL_CONFIG');
  return m[1];
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === 'object' && addr ? resolve(addr.port) : reject(new Error('нет порта'))));
    });
  });
}

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Хранилище ключей в своём контейнере со своим томом: id и адрес. */
async function startKeys(): Promise<{ id: string; address: string }> {
  const port = await freePort();
  const address = `http://127.0.0.1:${port}`;
  const id = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${keysConfig()}`,
    '--memory', '128m', '--memory-swap', '128m', keysImage(), 'server');
  await waitKeys(address);
  return { id, address };
}

async function waitKeys(address: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${address}/v1/sys/seal-status`)).status === 200) return;
    } catch {
      // ещё стартует
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('OpenBao не поднялся за 20 с');
}

async function waitActive(address: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if ((await fetch(`${address}/v1/sys/health`)).status === 200) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('OpenBao не стал ведущим за 60 с');
}

const SRC = 'system_keys_backup_test';
const OLD = 'system_keys_backup_old_test';
const urlOf = (name: string): string => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};
const quiet = () => undefined;
/**
 * Метка в личном значении — длинная случайная (карточка 2.17): в разобранном снимке есть суммы SHA-256 в hex и числа
 * в ASCII, короткая строка цифр могла совпасть с ними случайно.
 */
const MARKER = `marker-${randomBytes(24).toString('hex')}`;
const PLAIN = `личная заметка: ${MARKER}`;
const MASTER = { id: '00000000-0000-4000-8000-000000000001', email: 'master@example.invalid' };
const PERSON = '00000000-0000-4000-8000-0000000000aa';
const SYSTEM = { kind: 'system' } as const;
const NAME = '20261221T030000Z-0123456789abcdef0123456789abcdef01234567.dump';

/** Политика Системы до карточки 2.13 — без права на снимок (так создан код на установках до неё). */
const OLD_POLICY = [
  'path "personal/encrypt/+" { capabilities = ["create", "update"] }',
  'path "personal/decrypt/+" { capabilities = ["update"] }',
  'path "personal/keys/+/config" {',
  '  capabilities = ["update"]',
  '  allowed_parameters = { "deletion_allowed" = [true] }',
  '}',
  'path "personal/keys/+" { capabilities = ["delete"] }',
].join('\n');

describe.skipIf(url === '')('снимок хранилища ключей в копии и подъём пары на настоящих PostgreSQL и OpenBao', { timeout: 120_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  const containers: string[] = [];
  let work = '';
  /** pg_dump и pg_restore версии базы — параметром, не окружением (карточка 2.16). */
  let pgTools: PgTools;
  let db: Database | undefined;
  /** Настоящий снимок из первого теста: для проверок сбоев подъёма. */
  let snapshotBytes: Uint8Array | undefined;

  async function fresh(name: string): Promise<void> {
    await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${name}`);
  }

  async function keysOn(name: string, address: string): Promise<{ db: Database; keys: PersonalKeys; journal: ReturnType<typeof memoryJournal> }> {
    await db?.close();
    db = openDatabase({ connectionString: urlOf(name) }, { log: quiet, pgTools });
    const journal = memoryJournal();
    return { db, keys: db.openPersonalKeys(journal, { address }), journal };
  }

  async function keysRow(name: string): Promise<{ keys_state: string | null; keys_reason: string | null } | undefined> {
    const c = new pg.Client({ connectionString: urlOf(name) });
    await c.connect();
    try {
      return (await c.query<{ keys_state: string | null; keys_reason: string | null }>('SELECT "keys_state", "keys_reason" FROM "backup_last"')).rows[0];
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await server.connect();
    work = await mkdtemp(join(tmpdir(), 'system-keys-backup-test-'));
    // pg_dump/pg_restore той же основной версии, что база (#130 7707705218).
    pgTools = (await ensurePgTools(url, work)).tools;
  }, 360_000);

  afterAll(async () => {
    await db?.close();
    for (const id of containers) {
      try {
        docker('rm', '-f', '-v', id);
      } catch {
        // уже удалён тестом
      }
    }
    await server.query(`DROP DATABASE IF EXISTS ${SRC} WITH (FORCE)`);
    await server.query(`DROP DATABASE IF EXISTS ${OLD} WITH (FORCE)`);
    await server.end();
    await rm(work, { recursive: true, force: true });
  });

  it('копия, гибель базы и тома ключей, подъём пары: хранилище заперто, прежний код открывает, личное читается', async () => {
    const a = await startKeys();
    containers.push(a.id);
    await fresh(SRC);
    const first = await keysOn(SRC, a.address);
    const src = first.db;
    let keys = first.keys;
    const journal = first.journal;
    await src.migrate();

    // Кода нет — снимок не нужен.
    expect(await keys.snapshot()).toEqual({ state: 'none' });

    const created = await keys.create(MASTER);
    if (!created.ok) throw new Error(`код не создан: ${created.error}`);
    const code = created.code;
    const ct = await keys.encryptPersonal(PERSON, Buffer.from(PLAIN));

    // Личное закрыто — снимок пропущен с причиной closed, копия базы от этого не зависит.
    docker('restart', a.id);
    await waitKeys(a.address);
    expect(await keys.snapshot()).toEqual({ state: 'skipped', reason: 'closed' });
    expect(await keys.open(code, MASTER)).toEqual({ ok: true });

    // Копия, как в задании backup.run: сначала база, потом снимок рядом, итог с фактом «ключи вошли».
    const dumpFile = join(work, NAME);
    const snapFile = join(work, NAME.replace(/\.dump$/, '.keys.snap'));
    const backups = src.openBackups(journal);
    await backups.dump(dumpFile);
    const snap = await keys.snapshot();
    if (snap.state !== 'included') throw new Error(`снимок не вошёл: ${JSON.stringify(snap)}`);
    await writeFile(snapFile, snap.bytes);
    snapshotBytes = snap.bytes;
    // Снимок зашифрован ключом хранилища: ни открытого текста, ни кода в нём нет. Снимок — gzip поверх tar: смотрим
    // разобранное содержимое, иначе сжатие спрятало бы и незашифрованный текст.
    const raw = Buffer.from(await readFile(snapFile));
    expect(raw.length).toBeGreaterThan(0);
    const unpacked = gunzipSync(raw);
    expect(unpacked.includes(Buffer.from('state.bin'))).toBe(true);
    expect(unpacked.includes(Buffer.from(MARKER))).toBe(false);
    expect(unpacked.includes(Buffer.from(code))).toBe(false);
    expect(raw.includes(Buffer.from(MARKER))).toBe(false);
    await backups.recordResult({ name: NAME, sizeBytes: 1, ok: true, keys: { state: 'included' } }, SYSTEM);
    expect(await keysRow(SRC)).toEqual({ keys_state: 'included', keys_reason: null });
    const done = journal.records.find((r) => r.action === 'backup.completed');
    expect(done?.change?.['backup-vault']).toEqual({ after: 'included' });
    expect(done?.change?.['vault-reason']).toBeUndefined();

    // Сервер погиб: нет ни базы, ни тома ключей.
    await db?.close();
    db = undefined;
    docker('rm', '-f', '-v', a.id);
    await fresh(SRC);
    const b = await startKeys();
    containers.push(b.id);

    // Подъём пары (порядок команды restore): хранилище пустое → база из копии → хранилище из снимка.
    expect(await keysInitialized({ address: b.address })).toBe(false);
    await restoreDatabase({ connectionString: urlOf(SRC) }, dumpFile, { tools: pgTools });
    await restoreKeysSnapshot({ address: b.address }, new Uint8Array(await readFile(snapFile)));

    ({ keys } = await keysOn(SRC, b.address));
    expect(await keys.state(MASTER)).toBe('closed');
    // Временный ключ подъёма хранилище не открывает: только прежний код.
    expect(await keys.open(Buffer.alloc(32, 9).toString('base64'), MASTER)).toEqual({ ok: false, error: 'wrong-code' });
    expect(await keys.open(code, MASTER)).toEqual({ ok: true });
    await waitActive(b.address);
    expect(Buffer.from(await keys.decryptPersonal(PERSON, ct)).toString('utf8')).toBe(PLAIN);
    // Доступ Системы из поднятой базы действует в поднятом хранилище: новое личное шифруется и снимок снимается.
    const ct2 = await keys.encryptPersonal(PERSON, Buffer.from('после подъёма'));
    expect(Buffer.from(await keys.decryptPersonal(PERSON, ct2)).toString('utf8')).toBe('после подъёма');
    expect((await keys.snapshot()).state).toBe('included');

    // В непустое хранилище снимок не поднимается; то, что в нём, остаётся как было.
    await expect(restoreKeysSnapshot({ address: b.address }, new Uint8Array(await readFile(snapFile)))).rejects.toBeInstanceOf(KeysNotEmptyError);
    expect(await keys.state(MASTER)).toBe('open');
    expect(Buffer.from(await keys.decryptPersonal(PERSON, ct2)).toString('utf8')).toBe('после подъёма');
  });

  it('сбой после создания хранилища (открытие, ожидание ведущего, загрузка): повторы, затем KeysRestoreFailedError; после нового тома подъём проходит', async () => {
    if (!snapshotBytes) throw new Error('нет снимка из первого теста');
    const bytes = snapshotBytes;
    /** fetch, который на путь path отвечает сбоем первые times раз. */
    const faulty = (path: string, times: number): { fetch: typeof fetch; hits: () => number } => {
      let n = 0;
      const f = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(input).endsWith(`/v1/${path}`) && n < times) {
          n += 1;
          return new Response(path === 'sys/health' ? '{}' : '{"errors":["сбой"]}', { status: path === 'sys/health' ? 503 : 500 });
        }
        return fetch(input, init);
      }) as typeof fetch;
      return { fetch: f, hits: () => n };
    };
    for (const [path, step] of [
      ['sys/unseal', 'open'],
      ['sys/health', 'active'],
      ['sys/storage/raft/snapshot-force', 'load'],
    ] as const) {
      const k = await startKeys();
      containers.push(k.id);
      const fault = faulty(path, 1000);
      const err = await restoreKeysSnapshot({ address: k.address, fetch: fault.fetch, retryDelayMs: 10, activeTimeoutMs: 300 }, bytes).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KeysRestoreFailedError);
      expect((err as KeysRestoreFailedError).step).toBe(step);
      // Каждая из трёх попыток дошла до этого шага.
      expect(fault.hits()).toBeGreaterThanOrEqual(KEYS_RESTORE_ATTEMPTS);
      // Хранилище осталось созданным: повтор упирается в «не пустое» (код 4 у команды), выход — новый том.
      expect(await keysInitialized({ address: k.address })).toBe(true);
      await expect(restoreKeysSnapshot({ address: k.address }, bytes)).rejects.toBeInstanceOf(KeysNotEmptyError);
      docker('rm', '-f', '-v', k.id);
    }
    // Новый пустой том: подъём проходит, хранилище заперто прежним кодом. Разовый сбой загрузки снимают повторы.
    const fresh2 = await startKeys();
    containers.push(fresh2.id);
    const once = faulty('sys/storage/raft/snapshot-force', 1);
    await restoreKeysSnapshot({ address: fresh2.address, fetch: once.fetch, retryDelayMs: 10 }, bytes);
    expect(once.hits()).toBe(1);
    const st = (await (await fetch(`${fresh2.address}/v1/sys/seal-status`)).json()) as { initialized: boolean; sealed: boolean };
    expect(st).toMatchObject({ initialized: true, sealed: true });
  });

  it('хранилище принимает снимок раньше, чем применит (#264): «открыто» после ответа — не сбой; снимок не применён — загрузка повторяется; не заперлось за срок — ошибка без повтора', async () => {
    if (!snapshotBytes) throw new Error('нет снимка из первого теста');
    const bytes = snapshotBytes;
    const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });
    /** fetch, который после принятой загрузки openTimes раз отвечает «открыто»; lose — первая загрузка до хранилища не доходит. */
    const tracked = (o: { openTimes: number; lose?: boolean }) => {
      let loads = 0;
      let open = 0;
      const f = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const path = String(input).split('/v1/')[1];
        if (path === 'sys/storage/raft/snapshot-force') {
          loads += 1;
          if (o.lose && loads === 1) return new Response(null, { status: 204 });
        }
        if (path === 'sys/seal-status' && loads > 0) {
          if (o.lose && loads === 1) return json({ initialized: true, sealed: true });
          if (open < o.openTimes) {
            open += 1;
            return json({ initialized: true, sealed: false });
          }
        }
        return fetch(input, init);
      }) as typeof fetch;
      return { fetch: f, loads: () => loads };
    };
    const real = async (address: string) => (await (await fetch(`${address}/v1/sys/seal-status`)).json()) as { initialized: boolean; sealed: boolean };
    const vaults = await Promise.all([startKeys(), startKeys(), startKeys()]);
    for (const v of vaults) containers.push(v.id);
    const [early, lost, never] = vaults as [typeof vaults[0], typeof vaults[0], typeof vaults[0]];

    await Promise.all([
      (async () => {
        const t = tracked({ openTimes: 3 });
        await restoreKeysSnapshot({ address: early.address, fetch: t.fetch, retryDelayMs: 10 }, bytes);
        expect(t.loads()).toBe(1);
        expect(await real(early.address)).toMatchObject({ initialized: true, sealed: true });
      })(),
      (async () => {
        const t = tracked({ openTimes: 0, lose: true });
        await restoreKeysSnapshot({ address: lost.address, fetch: t.fetch, retryDelayMs: 10 }, bytes);
        expect(t.loads()).toBe(2);
        expect(await real(lost.address)).toMatchObject({ initialized: true, sealed: true });
      })(),
      (async () => {
        const t = tracked({ openTimes: Number.POSITIVE_INFINITY });
        const err = await restoreKeysSnapshot({ address: never.address, fetch: t.fetch, retryDelayMs: 10, sealTimeoutMs: 600 }, bytes).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(KeysRestoreFailedError);
        expect((err as KeysRestoreFailedError).step).toBe('load');
        expect((err as KeysRestoreFailedError).message).toContain('хранилище не заперлось');
        expect(t.loads()).toBe(1);
      })(),
    ]);
  });

  it('код создан до 2.13 (политика без права на снимок): снимок пропущен с причиной old-policy, личное работает', async () => {
    const c = await startKeys();
    containers.push(c.id);
    await fresh(OLD);
    const { db: old, keys } = await keysOn(OLD, c.address);
    await old.migrate();
    // Создание хранилища так, как его делала Система до этой карточки (#133): та же политика, без снимка.
    const call = async (method: string, path: string, body?: unknown, token?: string): Promise<Record<string, unknown>> => {
      const r = await fetch(`${c.address}/v1/${path}`, {
        method,
        headers: { ...(token ? { 'X-Vault-Token': token } : {}), 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (r.status !== 200 && r.status !== 204) throw new Error(`${path}: ${r.status}`);
      const text = await r.text();
      return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
    };
    const init = await call('PUT', 'sys/init', { secret_shares: 1, secret_threshold: 1 });
    const root = init['root_token'] as string;
    await call('PUT', 'sys/unseal', { key: (init['keys_base64'] as string[])[0] });
    await waitActive(c.address);
    await call('POST', 'sys/mounts/personal', { type: 'transit' }, root);
    await call('PUT', 'sys/policies/acl/system-personal', { policy: OLD_POLICY }, root);
    await call('POST', 'sys/auth/approle', { type: 'approle' }, root);
    await call('POST', 'auth/approle/role/system', { token_policies: ['system-personal'], token_ttl: '1h' }, root);
    const roleId = ((await call('GET', 'auth/approle/role/system/role-id', undefined, root))['data'] as { role_id: string }).role_id;
    const secretId = ((await call('POST', 'auth/approle/role/system/secret-id', undefined, root))['data'] as { secret_id: string }).secret_id;
    await call('POST', 'auth/token/revoke-self', undefined, root);
    const pc = new pg.Client({ connectionString: urlOf(OLD) });
    await pc.connect();
    try {
      await pc.query('INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2), ($3, $4)', [ROLE_ID_SECRET, roleId, SECRET_ID_SECRET, secretId]);
    } finally {
      await pc.end();
    }

    expect(await keys.state(MASTER)).toBe('open');
    const ct = await keys.encryptPersonal(PERSON, Buffer.from(PLAIN));
    expect(await keys.snapshot()).toEqual({ state: 'skipped', reason: 'old-policy' });
    // Пропуск снимка ничего не ломает: личное шифруется и читается, как прежде.
    expect(Buffer.from(await keys.decryptPersonal(PERSON, ct)).toString('utf8')).toBe(PLAIN);
    const journal = memoryJournal();
    await old.openBackups(journal).recordResult({ name: NAME, sizeBytes: 1, ok: true, keys: { state: 'skipped', reason: 'old-policy' } }, SYSTEM);
    expect(await keysRow(OLD)).toEqual({ keys_state: 'skipped', keys_reason: 'old-policy' });
    expect(journal.records[0]?.change?.['backup-vault']).toEqual({ after: 'skipped' });
    expect(journal.records[0]?.change?.['vault-reason']).toEqual({ after: 'old-policy' });
  });

  it('хранилище не отвечает: снимок пропущен с причиной unavailable, а не ошибка копии', async () => {
    const address = `http://127.0.0.1:${await freePort()}`;
    const { db: d } = await keysOn(OLD, address);
    const keys = d.openPersonalKeys(memoryJournal(), { address, reconnectMs: 200 });
    expect(await keys.snapshot()).toEqual({ state: 'skipped', reason: 'unavailable' });
  });
});
