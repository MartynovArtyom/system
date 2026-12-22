// Интеграционные тесты ключа личного (карточка 2.4) на настоящих PostgreSQL и OpenBao.
// OpenBao тест поднимает сам тем же образом и digest, что в docker-compose.yml, через docker на время прогона
// и убирает после (решение тимлида, #133 комментарий 7701738744). Нет docker — тест падает, а не пропускается.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  openDatabase,
  PersonalAbsentError,
  PersonalClosedError,
  ROLE_ID_SECRET,
  SECRET_ID_SECRET,
  type Database,
  type PersonalKeys,
} from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

/** Образ хранилища — ровно тот, что в docker-compose.yml (один источник). */
function keysImage(): string {
  const compose = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
  const m = /^\s+image:\s+(openbao\/openbao:[^\s]+@sha256:[0-9a-f]{64})\s*$/m.exec(compose);
  if (!m?.[1]) throw new Error('в docker-compose.yml нет образа openbao/openbao с digest');
  return m[1];
}

/** Настройка хранилища — ровно та, что в docker-compose.yml. */
function keysConfig(): string {
  const compose = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
  const m = /^\s+BAO_LOCAL_CONFIG:\s+'(.+)'\s*$/m.exec(compose);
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

const OWN_DB = 'system_personal_key_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const quiet = () => undefined;
const PLAIN = 'личная заметка: пароль от сейфа 4711';
const MASTER = { id: '00000000-0000-4000-8000-000000000001', email: 'master@example.invalid' };
const PERSON = '00000000-0000-4000-8000-0000000000aa';
const OTHER = '00000000-0000-4000-8000-0000000000bb';

describe.skipIf(url === '')('ключ личного на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let container = '';
  let address = '';
  let code = '';
  const logged: string[] = [];

  async function waitKeys(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      try {
        const r = await fetch(`${address}/v1/sys/seal-status`);
        if (r.status === 200) return;
      } catch {
        // ещё стартует
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('OpenBao не поднялся за 20 с');
  }

  /** Перезапуск сервиса хранилища, как compose restart keys: после него хранилище заперто. */
  async function restartKeys(): Promise<void> {
    docker('restart', container);
    await waitKeys();
  }

  beforeAll(async () => {
    // Всё, что пишут шов и тест в консоль, — сюда: потом проверяем, что кода и открытого текста там нет.
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    }
    const port = await freePort();
    address = `http://127.0.0.1:${port}`;
    container = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${keysConfig()}`,
      '--memory', '128m', '--memory-swap', '128m', keysImage(), 'server');
    await waitKeys();
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    keys = db.openPersonalKeys(journal, { address });
  }, 120_000);

  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
    vi.restoreAllMocks();
  });

  it('до создания: absent, шифровать нечем, открыть нечего', async () => {
    expect(await keys.state(MASTER)).toBe('absent');
    await expect(keys.encryptPersonal(PERSON, Buffer.from(PLAIN))).rejects.toBeInstanceOf(PersonalAbsentError);
    expect(await keys.open('что угодно', MASTER)).toEqual({ ok: false, error: 'not-created' });
    expect(journal.records).toHaveLength(0);
  });

  it('создание: код один раз, состояние open, запись personal-key.created без кода; второй раз — exists', async () => {
    const created = await keys.create(MASTER);
    if (!created.ok) throw new Error(`не создан: ${created.error}`);
    code = created.code;
    expect(code).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(await keys.state(MASTER)).toBe('open');
    expect(await keys.create(MASTER)).toEqual({ ok: false, error: 'exists' });
    expect(journal.records.map((e) => e.action)).toEqual(['personal-key.created']);
    expect(journal.records[0]?.person).toEqual({ id: MASTER.id, label: MASTER.email });
    // Доступ Системы лежит рядом с секретами установки; кода в базе нет нигде.
    const secrets = await admin.query<{ name: string; value: string }>('SELECT "name", "value" FROM "system_secret"');
    expect(secrets.rows.map((r) => r.name).sort()).toEqual([ROLE_ID_SECRET, SECRET_ID_SECRET].sort());
    expect(JSON.stringify(secrets.rows)).not.toContain(code);
  }, 60_000);

  it('шифрование: свой ключ на человека, чужим ключом не расшифровать, открытого текста в шифре нет', async () => {
    const ct = await keys.encryptPersonal(PERSON, Buffer.from(PLAIN));
    expect(Buffer.from(ct).toString('utf8')).toMatch(/^vault:v1:/);
    expect(Buffer.from(ct).toString('utf8')).not.toContain('4711');
    expect(Buffer.from(await keys.decryptPersonal(PERSON, ct)).toString('utf8')).toBe(PLAIN);
    await keys.encryptPersonal(OTHER, Buffer.from('другое'));
    await expect(keys.decryptPersonal(OTHER, ct)).rejects.toThrow();
  });

  it('порции (2.26): набор больше предела хранилища по числу и по объёму расшифрован по порядку, хранилище живо и открыто', async () => {
    const seal = async (text: string) => keys.encryptPersonal(PERSON, Buffer.from(text));
    const small = await Promise.all(Array.from({ length: 30 }, (_, i) => seal(`имя ${i}`)));
    // Одним запросом хранилище столько не принимает: больше 499 штук.
    const many = await keys.decryptPersonalMany(PERSON, Array.from({ length: 1234 }, (_, i) => small[i % 30] as Uint8Array));
    expect(many.map((x) => Buffer.from(x).toString())).toEqual(Array.from({ length: 1234 }, (_, i) => `имя ${i % 30}`));

    // Около 30 МБ шифротекста в вызове и пять вызовов сразу; одна штука больше порции.
    const letters = 'абвгдежз';
    const large = await Promise.all([...letters].map((c) => seal(c.repeat(200_000))));
    const huge = await seal('ю'.repeat(1_500_000));
    expect(huge.length).toBeGreaterThan(3_900_000);
    const set = [...Array.from({ length: 48 }, (_, i) => large[i % 8] as Uint8Array), huge];
    expect(set.reduce((n, x) => n + x.length, 0)).toBeGreaterThan(25_000_000);
    const calls = await Promise.all(Array.from({ length: 5 }, async () => (await keys.decryptPersonalMany(PERSON, set)).map((x) => `${Buffer.from(x.subarray(0, 2)).toString()}${x.length}`)));
    const want = [...Array.from({ length: 48 }, (_, i) => `${letters[i % 8] as string}400000`), 'ю3000000'];
    for (const got of calls) expect(got).toEqual(want);

    expect(docker('inspect', container, '--format', '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}')).toBe('running false 0');
    expect(await keys.state(MASTER)).toBe('open');
  }, 120_000);

  it('доступ Системы — только свои операции: в управление хранилищем её токен не пускают', async () => {
    const ids = await admin.query<{ name: string; value: string }>('SELECT "name", "value" FROM "system_secret"');
    const get = (n: string): string => ids.rows.find((r) => r.name === n)?.value ?? '';
    const login = await fetch(`${address}/v1/auth/approle/login`, {
      method: 'POST',
      body: JSON.stringify({ role_id: get(ROLE_ID_SECRET), secret_id: get(SECRET_ID_SECRET) }),
    });
    const token = ((await login.json()) as { auth: { client_token: string } }).auth.client_token;
    const tryAs = async (method: string, path: string, body?: unknown): Promise<number> =>
      (await fetch(`${address}/v1/${path}`, { method, headers: { 'X-Vault-Token': token }, ...(body ? { body: JSON.stringify(body) } : {}) })).status;
    expect(await tryAs('GET', 'sys/mounts')).toBe(403);
    expect(await tryAs('PUT', 'sys/seal')).toBe(403);
    expect(await tryAs('POST', 'sys/policies/acl/x', { policy: '' })).toBe(403);
    expect(await tryAs('POST', `personal/export/encryption-key/p-${PERSON}`)).toBe(403);
    // Настройку ключа можно менять только в части «разрешить удаление»: выгрузку ключа включить нельзя.
    expect(await tryAs('POST', `personal/keys/p-${PERSON}/config`, { exportable: true })).toBe(403);
  });

  it('перезапуск хранилища: closed, шифрование — PersonalClosedError; неверный код отклонён; верный открывает, старое читается', async () => {
    const before = await keys.encryptPersonal(PERSON, Buffer.from(PLAIN));
    journal.records.length = 0;
    await restartKeys();
    expect(await keys.state(MASTER)).toBe('closed');
    await expect(keys.encryptPersonal(PERSON, Buffer.from(PLAIN))).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(keys.decryptPersonal(PERSON, before)).rejects.toBeInstanceOf(PersonalClosedError);

    const wrong = Buffer.alloc(32, 7).toString('base64');
    expect(await keys.open(wrong, MASTER)).toEqual({ ok: false, error: 'wrong-code' });
    expect(await keys.open('', MASTER)).toEqual({ ok: false, error: 'wrong-code' });
    expect(await keys.open('x'.repeat(10_000), MASTER)).toEqual({ ok: false, error: 'wrong-code' });
    expect(await keys.state(MASTER)).toBe('closed');

    expect(await keys.open(` ${code} `, MASTER)).toEqual({ ok: true });
    expect(await keys.state(MASTER)).toBe('open');
    expect(Buffer.from(await keys.decryptPersonal(PERSON, before)).toString('utf8')).toBe(PLAIN);
    expect(journal.records.map((e) => e.action)).toEqual([
      'personal-key.open-failed',
      'personal-key.open-failed',
      'personal-key.open-failed',
      'personal-key.opened',
    ]);
    // Уже открыто: повторный ввод ничего не пишет.
    expect(await keys.open(code, MASTER)).toEqual({ ok: true });
    expect(journal.records).toHaveLength(4);
  }, 60_000);

  it('обновление сервиса system (новый процесс с тем же хранилищем) личное не закрывает', async () => {
    const again = db.openPersonalKeys(journal, { address });
    expect(await again.state(MASTER)).toBe('open');
    const ct = await again.encryptPersonal(PERSON, Buffer.from(PLAIN));
    expect(Buffer.from(await keys.decryptPersonal(PERSON, ct)).toString('utf8')).toBe(PLAIN);
  });

  it('письмо о закрытом личном — одно за закрытие: отметка ставится один раз и снимается вводом кода', async () => {
    expect(await keys.claimClosedNotice()).toBe(true);
    expect(await keys.claimClosedNotice()).toBe(false);
    await restartKeys();
    expect(await keys.open(code, MASTER)).toEqual({ ok: true });
    expect(await keys.claimClosedNotice()).toBe(true);
    // Письмо не ушло — отметку снимают, и следующая попытка снова получает право отправить.
    await keys.releaseClosedNotice();
    expect(await keys.claimClosedNotice()).toBe(true);
  }, 60_000);

  it('удаление ключа человека: зашифрованное им больше не расшифровать; ключа нет — не ошибка', async () => {
    const ct = await keys.encryptPersonal(OTHER, Buffer.from('удалить'));
    await keys.deletePersonalKey(OTHER);
    await expect(keys.decryptPersonal(OTHER, ct)).rejects.toThrow();
    await keys.deletePersonalKey('00000000-0000-4000-8000-0000000000cc');
    await expect(keys.encryptPersonal('не uuid', Buffer.from('x'))).rejects.toThrow('personId не UUID');
  });

  it('чужое хранилище: доступа Системы нет — foreign, создание и ввод кода — foreign, запись один раз', async () => {
    const saved = await admin.query('SELECT "name", "value" FROM "system_secret"');
    await admin.query('DELETE FROM "system_secret"');
    journal.records.length = 0;
    const fresh = db.openPersonalKeys(journal, { address });
    expect(await fresh.state(MASTER)).toBe('foreign');
    expect(await fresh.create(MASTER)).toEqual({ ok: false, error: 'foreign' });
    expect(await fresh.open(code, MASTER)).toEqual({ ok: false, error: 'foreign' });
    await expect(fresh.encryptPersonal(PERSON, Buffer.from(PLAIN))).rejects.toBeInstanceOf(PersonalClosedError);
    expect(journal.records.map((e) => e.action)).toEqual(['personal-key.foreign']);
    for (const row of saved.rows as { name: string; value: string }[]) {
      await admin.query('INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2)', [row.name, row.value]);
    }
    expect(await fresh.state(MASTER)).toBe('open');
  });

  it('ни кода, ни открытого текста нет ни в журнале, ни в консоли', () => {
    const all = JSON.stringify(journal.records) + logged.join('\n');
    expect(code).not.toBe('');
    expect(all).not.toContain(code);
    expect(all).not.toContain('4711');
    expect(all).not.toContain(Buffer.from(PLAIN).toString('base64'));
  });
});
