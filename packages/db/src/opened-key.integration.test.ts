// Общий ключ открытого (карточка 6.138, Т19.01; договор #605 8141600783, условия 8141702232), первый шаг — чтение обоих видов
// шифротекста, на настоящих PostgreSQL и OpenBao из docker-compose.yml. Пишет под общий ключ только второй шаг, поэтому
// шифротекст готовит сам тест — доступом Системы, то есть с её правами.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KeysUnavailableError, openDatabase, PersonalClosedError, ROLE_ID_SECRET, SECRET_ID_SECRET, type Database, type PersonalKeys } from './index.js';
import { KeyGoneError } from './personal-key.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const compose = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
/** Образ и настройка хранилища — ровно те, что в docker-compose.yml. */
function fromCompose(re: RegExp): string {
  const m = re.exec(compose);
  if (!m?.[1]) throw new Error('в docker-compose.yml нет хранилища ключей');
  return m[1];
}
const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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

const OWN_DB = 'system_opened_key_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const MASTER = { id: '00000000-0000-4000-8000-000000000001', email: 'master@example.invalid' };
const ANN = '00000000-0000-4000-8000-0000000000aa';
const BOB = '00000000-0000-4000-8000-0000000000bb';
const text = (b: Uint8Array): string => Buffer.from(b).toString('utf8');

describe.skipIf(url === '')('общий ключ открытого: чтение обоих видов', { timeout: 60_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let keys: PersonalKeys;
  let container = '';
  let address = '';
  let token = '';

  async function waitKeys(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      const up = await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false);
      if (up) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('OpenBao не поднялся за 20 с');
  }
  async function bao(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown>; auth: { client_token: string } }> {
    const r = await fetch(`${address}/v1/${path}`, { method: 'POST', headers: token === '' ? {} : { 'X-Vault-Token': token }, body: JSON.stringify(body) });
    return { status: r.status, ...((await r.json()) as { data: Record<string, unknown>; auth: { client_token: string } }) };
  }
  /** Строка владельца под общим ключом; bound: false — без привязки к владельцу. */
  async function opened(ownerId: string, plain: string, bound = true): Promise<Buffer> {
    const r = await bao('personal/encrypt/opened', {
      plaintext: Buffer.from(plain).toString('base64'),
      ...(bound ? { associated_data: Buffer.from(ownerId).toString('base64') } : {}),
    });
    expect(r.status).toBe(200);
    return Buffer.from(`opened:${String(r.data['ciphertext'])}`);
  }

  beforeAll(async () => {
    const port = await freePort();
    address = `http://127.0.0.1:${port}`;
    container = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${fromCompose(/^\s+BAO_LOCAL_CONFIG:\s+'(.+)'\s*$/m)}`,
      '--memory', '128m', '--memory-swap', '128m', fromCompose(/^\s+image:\s+(openbao\/openbao:[^\s]+@sha256:[0-9a-f]{64})\s*$/m), 'server');
    await waitKeys();
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    await db.migrate();
    keys = db.openPersonalKeys(memoryJournal(), { address });
    const created = await keys.create(MASTER);
    if (!created.ok) throw new Error(created.error);
    const ids = new Map((await admin.query<{ name: string; value: string }>('SELECT "name", "value" FROM "system_secret"')).rows.map((r) => [r.name, r.value]));
    token = (await bao('auth/approle/login', { role_id: ids.get(ROLE_ID_SECRET), secret_id: ids.get(SECRET_ID_SECRET) })).auth.client_token;
  }, 120_000);
  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });

  it('оба вида вперемешку, больше одной порции: тексты на своих местах; id владельца — в любом регистре', async () => {
    const [own, open] = [await Promise.all(['а', 'б'].map((x) => keys.encryptPersonal(ANN, Buffer.from(x)))), await Promise.all(['В', 'Г'].map((x) => opened(ANN, x)))];
    const mixed = Array.from({ length: 1_000 }, (_, i) => (i % 3 === 0 ? open[i % 2] : own[i % 2]) as Uint8Array);
    const want = Array.from({ length: 1_000 }, (_, i) => (i % 3 === 0 ? 'ВГ' : 'аб')[i % 2]);
    expect((await keys.decryptPersonalMany(ANN, mixed)).map(text)).toEqual(want);
    expect(text(await keys.decryptPersonal(ANN.toUpperCase(), open[0] as Buffer))).toBe('В');
    expect(text(await keys.decryptPersonal(ANN, own[0] as Uint8Array))).toBe('а');
  });

  it('открытое одного под именем другого не читается, без привязки к владельцу — тоже; рядом с чужим не отдаётся и своё', async () => {
    const [ann, bob, loose] = [await opened(ANN, 'Анино'), await opened(BOB, 'Борино'), await opened(ANN, 'ничьё', false)];
    expect(text(await keys.decryptPersonal(BOB, bob))).toBe('Борино');
    for (const foreign of [ann, loose]) {
      await expect(keys.decryptPersonal(BOB, foreign)).rejects.toBeInstanceOf(KeysUnavailableError);
      await expect(keys.decryptPersonalMany(BOB, [bob, foreign])).rejects.toBeInstanceOf(KeysUnavailableError);
    }
  });

  it('отметку убрали или приписали — отказ, другой ключ не пробуется', async () => {
    const [own, open] = [Buffer.from(await keys.encryptPersonal(ANN, Buffer.from('личное'))), await opened(ANN, 'открытое')];
    for (const forged of [open.subarray('opened:'.length), Buffer.concat([Buffer.from('opened:'), own])]) {
      await expect(keys.decryptPersonal(ANN, forged)).rejects.toBeInstanceOf(KeysUnavailableError);
      await expect(keys.decryptPersonalMany(ANN, [own, forged])).rejects.toBeInstanceOf(KeysUnavailableError);
    }
  });

  it('ключ автора удалён: личное не читается, открытое читается; дотянуться до общего ключа удалением нельзя', async () => {
    const [own, open] = [await keys.encryptPersonal(BOB, Buffer.from('личное')), await opened(BOB, 'открытое')];
    await keys.deletePersonalKey(BOB);
    await expect(keys.decryptPersonal(BOB, own)).rejects.toBeInstanceOf(KeysUnavailableError);
    expect(text(await keys.decryptPersonal(BOB, open))).toBe('открытое');
    for (const name of ['opened', '../keys/opened', `${BOB}/../opened`]) await expect(keys.deletePersonalKey(name)).rejects.toThrow('personId не UUID');
    expect(text(await keys.decryptPersonal(BOB, open))).toBe('открытое');
  });

  it('«ключа нет» — своя ошибка, и только для стёртого: испорчено и ключ создан заново — обычная (П4)', async () => {
    const CAT = '00000000-0000-4000-8000-0000000000cc';
    const own = Buffer.from(await keys.encryptPersonal(CAT, Buffer.from('личное')));
    const at = own.length - 6;
    const spoiled = Buffer.from(own);
    spoiled[at] = own[at] === 65 ? 66 : 65;
    const both = async (row: Buffer): Promise<unknown[]> => Promise.all([keys.decryptPersonal(CAT, row), keys.decryptPersonalMany(CAT, [row])].map((p) => p.then(() => null, (e: unknown) => e)));
    const plain = (e: unknown): boolean => e instanceof KeysUnavailableError && !(e instanceof KeyGoneError);
    expect((await both(spoiled)).map(plain)).toEqual([true, true]);
    await keys.deletePersonalKey(CAT);
    expect((await both(own)).map((e) => e instanceof KeyGoneError)).toEqual([true, true]);
    await keys.encryptPersonal(CAT, Buffer.from('новое'));
    expect((await both(own)).map(plain)).toEqual([true, true]);
  });

  it('хранилище заперто — открытое закрыто вместе с личным, как и до этой карточки', async () => {
    const open = await opened(ANN, 'открытое');
    docker('restart', container);
    await waitKeys();
    await expect(keys.decryptPersonal(ANN, open)).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(keys.decryptPersonalMany(ANN, [open])).rejects.toBeInstanceOf(PersonalClosedError);
  });
});
