// Подключения к моделям (карточка 3.2) на настоящих PostgreSQL и OpenBao: ключ поставщика в базе только шифром,
// чужие подключения не видны никому, Мастеру тоже; при запертом хранилище список есть, ключ не расшифровать.
// OpenBao тест поднимает сам тем же образом, что в docker-compose.yml (как personal-key.integration.test.ts).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDatabase, PersonalAbsentError, PersonalClosedError, type Database, type LlmConnections, type PersonalKeys } from './index.js';
import { memoryJournal } from './memory-journal.test.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

function compose(): string {
  return readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
}
function keysImage(): string {
  const m = /^\s+image:\s+(openbao\/openbao:[^\s]+@sha256:[0-9a-f]{64})\s*$/m.exec(compose());
  if (!m?.[1]) throw new Error('в docker-compose.yml нет образа openbao/openbao с digest');
  return m[1];
}
function keysConfig(): string {
  const m = /^\s+BAO_LOCAL_CONFIG:\s+'(.+)'\s*$/m.exec(compose());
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

const OWN_DB = 'system_llm_connections_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
// Не ключ поставщика: метка, которую ищем в базе, журнале и логах.
const KEY = 'test-provider-key-Zq7Lm2Np9Rt4';

describe.skipIf(url === '')('подключения к моделям на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let llm: LlmConnections;
  let container = '';
  let address = '';
  let code = '';
  const logged: string[] = [];
  let MASTER = { id: '', email: 'master@example.invalid' };
  let ANNA = { id: '', email: 'anna@example.invalid' };

  async function waitKeys(): Promise<void> {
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

  async function user(email: string): Promise<{ id: string; email: string }> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id as string, email };
  }

  /** Всё содержимое таблицы подключений и журнала одной строкой: ищем в нём ключ. */
  async function everything(): Promise<string> {
    const rows = await admin.query('SELECT *, encode("keySealed", \'escape\') AS sealed_text FROM "llm_connection"');
    return JSON.stringify(rows.rows) + JSON.stringify(journal.records) + logged.join('\n');
  }

  beforeAll(async () => {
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
    db = openDatabase({ connectionString: ownUrl() }, { log: () => undefined });
    await db.migrate();
    journal = memoryJournal();
    keys = db.openPersonalKeys(journal, { address });
    llm = db.openLlmConnections(journal, keys);
    MASTER = await user(MASTER.email);
    ANNA = await user(ANNA.email);
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [MASTER.id]);
  }, 120_000);

  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
    vi.restoreAllMocks();
  });

  it('код личного не создан: подключение не сохраняется (PersonalAbsentError), в базе пусто', async () => {
    await expect(llm.create(ANNA, { provider: 'anthropic', name: 'Рабочий', key: KEY })).rejects.toBeInstanceOf(PersonalAbsentError);
    expect((await admin.query('SELECT 1 FROM "llm_connection"')).rowCount).toBe(0);
    expect(journal.records).toHaveLength(0);
  });

  it('добавление: ключ только шифром и последними 4 знаками; журнал без ключа; ключ не возвращается', async () => {
    const created = await keys.create(MASTER);
    if (!created.ok) throw new Error(created.error);
    code = created.code;
    journal.records.length = 0;
    const r = await llm.create(ANNA, { provider: 'anthropic', name: '  Рабочий  ', key: KEY });
    if (!r.ok) throw new Error(r.error);
    expect(r.value).toMatchObject({ provider: 'anthropic', name: 'Рабочий', baseUrl: null, keyLast4: '9Rt4', defaultModel: null });
    expect(JSON.stringify(r.value)).not.toContain(KEY);
    const row = await admin.query<{ keySealed: Buffer }>('SELECT "keySealed" FROM "llm_connection" WHERE "id" = $1', [r.value.id]);
    expect(row.rows[0]?.keySealed.toString('utf8')).toMatch(/^vault:v1:/);
    expect(journal.records).toEqual([
      expect.objectContaining({
        action: 'llm-connection.created',
        person: { id: ANNA.id, label: ANNA.email },
        object: { type: 'llm-connection', id: r.value.id },
        change: { provider: { after: 'anthropic' }, name: { after: 'Рабочий' } },
      }),
    ]);
    expect(await everything()).not.toContain(KEY);
    // Ключ расшифровывается только для владельца.
    expect(await llm.secret(ANNA, r.value.id)).toEqual({ ok: true, value: { provider: 'anthropic', key: KEY, baseUrl: null } });
  }, 60_000);

  it('сколько угодно подключений; список свой, от новых к старым; чужое — not-found всем, Мастеру тоже', async () => {
    const second = await llm.create(ANNA, { provider: 'openai', name: 'Личный', key: `${KEY}-2` });
    if (!second.ok) throw new Error(second.error);
    const list = await llm.list(ANNA);
    expect(list.map((c) => c.name)).toEqual(['Личный', 'Рабочий']);
    const id = second.value.id;
    expect(await llm.list(MASTER)).toEqual([]);
    expect(await llm.get(MASTER, id)).toEqual({ ok: false, error: 'not-found' });
    expect(await llm.secret(MASTER, id)).toEqual({ ok: false, error: 'not-found' });
    expect(await llm.setDefaultModel(MASTER, id, 'gpt-x')).toEqual({ ok: false, error: 'not-found' });
    expect(await llm.remove(MASTER, id)).toEqual({ ok: false, error: 'not-found' });
    expect(await llm.get(ANNA, 'не-uuid')).toEqual({ ok: false, error: 'not-found' });
    expect(await llm.get(ANNA, '00000000-0000-4000-8000-0000000000ff')).toEqual({ ok: false, error: 'not-found' });
  });

  it('проверка полей: поставщик, имя, ключ, адрес, модель', async () => {
    const bad = async (input: Parameters<LlmConnections['create']>[1]) => {
      const r = await llm.create(ANNA, input);
      return r.ok ? 'ok' : r.error;
    };
    expect(await bad({ provider: 'yandex', name: 'x', key: KEY })).toBe('bad-provider');
    expect(await bad({ provider: 'anthropic', name: '   ', key: KEY })).toBe('bad-name');
    expect(await bad({ provider: 'anthropic', name: 'я'.repeat(101), key: KEY })).toBe('bad-name');
    expect(await bad({ provider: 'anthropic', name: 'x', key: 'short' })).toBe('bad-key');
    expect(await bad({ provider: 'anthropic', name: 'x', key: 'with space-in-key' })).toBe('bad-key');
    expect(await bad({ provider: 'anthropic', name: 'x', key: 'k'.repeat(501) })).toBe('bad-key');
    expect(await bad({ provider: 'anthropic', name: 'x', key: KEY, baseUrl: 'http://10.0.0.1' })).toBe('bad-url');
    expect(await bad({ provider: 'openai-compatible', name: 'x', key: KEY })).toBe('bad-url');
    expect(await bad({ provider: 'openai-compatible', name: 'x', key: KEY, baseUrl: 'ftp://10.0.0.1' })).toBe('bad-url');
    expect(await bad({ provider: 'openai-compatible', name: 'x', key: KEY, baseUrl: 'http://u:p@10.0.0.1/v1' })).toBe('bad-url');
    const [one] = await llm.list(ANNA);
    expect(await llm.setDefaultModel(ANNA, one?.id as string, '')).toEqual({ ok: false, error: 'bad-model' });
    expect(await llm.setDefaultModel(ANNA, one?.id as string, 'с пробелом')).toEqual({ ok: false, error: 'bad-model' });
  });

  it('«совместимый» заводит только Мастер; адрес хранится без хвостового слеша', async () => {
    expect(await llm.create(ANNA, { provider: 'openai-compatible', name: 'Своя', key: KEY, baseUrl: 'http://10.0.0.5:8080/v1' })).toEqual({
      ok: false,
      error: 'forbidden',
    });
    const r = await llm.create(MASTER, { provider: 'openai-compatible', name: 'Своя', key: KEY, baseUrl: 'http://10.0.0.5:8080/v1/' });
    expect(r).toMatchObject({ ok: true, value: { provider: 'openai-compatible', baseUrl: 'http://10.0.0.5:8080/v1' } });
  });

  it('модель по умолчанию и удаление: записи в журнале без ключа', async () => {
    const [one] = await llm.list(ANNA);
    const id = one?.id as string;
    journal.records.length = 0;
    expect(await llm.setDefaultModel(ANNA, id, 'gpt-test-a')).toMatchObject({ ok: true, value: { defaultModel: 'gpt-test-a' } });
    // То же значение — без записи.
    expect(await llm.setDefaultModel(ANNA, id, 'gpt-test-a')).toMatchObject({ ok: true });
    expect(await llm.setDefaultModel(ANNA, id, null)).toMatchObject({ ok: true, value: { defaultModel: null } });
    expect(await llm.remove(ANNA, id)).toEqual({ ok: true, value: undefined });
    expect(await llm.remove(ANNA, id)).toEqual({ ok: false, error: 'not-found' });
    expect(journal.records.map((e) => [e.action, e.change])).toEqual([
      ['llm-connection.default-model-changed', { model: { before: null, after: 'gpt-test-a' } }],
      ['llm-connection.default-model-changed', { model: { before: 'gpt-test-a', after: null } }],
      ['llm-connection.deleted', { provider: { before: 'openai' }, name: { before: 'Личный' } }],
    ]);
    expect(await everything()).not.toContain(KEY);
  });

  it('журнал не отвечает — изменения не остаются', async () => {
    const [one] = await llm.list(ANNA);
    const broken = db.openLlmConnections(
      { ...journal, record: async () => Promise.reject(Object.assign(new Error('журнал'), { code: 'JOURNAL_UNAVAILABLE' })) },
      keys,
    );
    await expect(broken.create(ANNA, { provider: 'anthropic', name: 'Не сохранится', key: KEY })).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    await expect(broken.remove(ANNA, one?.id as string)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    expect((await llm.list(ANNA)).map((c) => c.name)).toEqual(['Рабочий']);
  });

  it('хранилище заперто: список есть, добавить и расшифровать нельзя (PersonalClosedError); после кода — снова можно', async () => {
    const [one] = await llm.list(ANNA);
    docker('restart', container);
    await waitKeys();
    expect((await llm.list(ANNA)).map((c) => c.name)).toEqual(['Рабочий']);
    await expect(llm.secret(ANNA, one?.id as string)).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(llm.create(ANNA, { provider: 'anthropic', name: 'x', key: KEY })).rejects.toBeInstanceOf(PersonalClosedError);
    expect(await keys.open(code, MASTER)).toEqual({ ok: true });
    expect(await llm.secret(ANNA, one?.id as string)).toMatchObject({ ok: true, value: { key: KEY } });
    expect(await everything()).not.toContain(KEY);
  }, 60_000);

  it('агент и чат (3.1) ссылаются на подключение; удалённое подключение с них снимается (SET NULL)', async () => {
    const r = await admin.query<{ t: string; fk: string }>(
      `SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS fk FROM pg_constraint
       WHERE contype = 'f' AND confrelid = '"llm_connection"'::regclass ORDER BY 1`,
    );
    expect(r.rows).toEqual([
      { t: 'agent', fk: 'FOREIGN KEY ("connectionId") REFERENCES llm_connection(id) ON DELETE SET NULL' },
      { t: 'chat', fk: 'FOREIGN KEY ("connectionId") REFERENCES llm_connection(id) ON DELETE SET NULL' },
    ]);
  });

  it('хранилище не настроено — шифровать нечем: KEYS_UNAVAILABLE', async () => {
    const none = db.openLlmConnections(journal, undefined);
    await expect(none.create(ANNA, { provider: 'anthropic', name: 'x', key: KEY })).rejects.toMatchObject({ code: 'KEYS_UNAVAILABLE' });
  });
});
