// Подключения к моделям (карточка 3.2) на настоящих PostgreSQL и OpenBao: ключ поставщика в базе только шифром,
// чужие подключения не видны никому, Мастеру тоже; при запертом хранилище список есть, ключ не расшифровать.
// Карточка 3.6: основная и вторая (роли, обмен, удаление основной, гонки), «совместимый» вне частной сети.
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

  it('без ключа (3.31): хватает адреса, хранилище ключей не нужно; умолчание Системы не перезаписывает выбор человека', async () => {
    const input = { provider: 'openai-compatible', name: 'Своя', baseUrl: 'https://models.example.com/v1', privateNetwork: false };
    const r = await llm.create(ANNA, input);
    if (!r.ok) throw new Error(r.error);
    expect(r.value).toMatchObject({ keyLast4: null, baseUrl: input.baseUrl });
    expect(await llm.secret(ANNA, r.value.id)).toEqual({ ok: true, value: { provider: 'openai-compatible', key: '', baseUrl: input.baseUrl } });
    expect(await llm.create(ANNA, { provider: 'anthropic', name: 'x' })).toEqual({ ok: false, error: 'bad-key' });
    // Проверка до записи (3.31): не прошла — ни строки, ни журнала; чужая частная сеть — отказ раньше проверки.
    const before = [journal.records.length, (await llm.list(ANNA)).length];
    const refuse = vi.fn(async () => Promise.reject(new Error('ключ не подошёл')));
    await expect(llm.create(ANNA, { ...input, verify: refuse })).rejects.toThrow('ключ не подошёл');
    expect(await llm.create(ANNA, { ...input, privateNetwork: true, verify: refuse })).toEqual({ ok: false, error: 'forbidden' });
    expect(refuse).toHaveBeenCalledTimes(1);
    expect([journal.records.length, (await llm.list(ANNA)).length]).toEqual(before);
    expect(await llm.setDefaultModel(ANNA, r.value.id, 'middle', { ifEmpty: true })).toMatchObject({ ok: true, value: { defaultModel: 'middle' } });
    const n = journal.records.length;
    expect(await llm.setDefaultModel(ANNA, r.value.id, 'other', { ifEmpty: true })).toMatchObject({ ok: true, value: { defaultModel: 'middle' } });
    expect(journal.records).toHaveLength(n);
    expect((await llm.remove(ANNA, r.value.id)).ok).toBe(true);
    journal.records.length = 0;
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
        change: { provider: { after: 'anthropic' }, name: { after: 'Рабочий' }, role: { after: 'main' } },
      }),
    ]);
    // Первое подключение человека — основное само (Т02.30).
    expect(r.value.role).toBe('main');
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
    // Вне частной сети (решает сервер, 3.6) — любой человек; без пометки — по умолчанию строже.
    expect(await llm.create(ANNA, { provider: 'openai-compatible', name: 'Внешний', key: KEY, baseUrl: 'https://api.example.com/v1', privateNetwork: true })).toEqual({
      ok: false,
      error: 'forbidden',
    });
    const pub = await llm.create(ANNA, { provider: 'openai-compatible', name: 'Внешний', key: KEY, baseUrl: 'https://api.example.com/v1', privateNetwork: false });
    expect(pub).toMatchObject({ ok: true, value: { provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', role: null } });
    if (pub.ok) expect(await llm.remove(ANNA, pub.value.id)).toEqual({ ok: true, value: undefined });
  });

  it('google заводит любой человек', async () => {
    const g = await llm.create(ANNA, { provider: 'google', name: 'Gemini', key: KEY });
    expect(g).toMatchObject({ ok: true, value: { provider: 'google', baseUrl: null } });
    if (g.ok) expect(await llm.remove(ANNA, g.value.id)).toEqual({ ok: true, value: undefined });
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
      ['llm-connection.deleted', { provider: { before: 'openai' }, name: { before: 'Личный' }, role: { before: null } }],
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

  it('выданное (3.10, договор #220, п. 6): получателю ключ расшифровывается ключом владельца; заперто — PersonalClosedError, как владельцу', async () => {
    const [one] = await llm.list(ANNA);
    const id = one?.id as string;
    const vera = await user('vera@example.invalid');
    const stranger = await user('stranger@example.invalid');
    expect((await llm.grant(ANNA, id, vera.email)).ok).toBe(true);
    // У получателя своего ключа личного нет: нужен только ключ владельца.
    expect(await llm.secret(vera, id)).toMatchObject({ ok: true, value: { provider: 'anthropic', key: KEY } });
    expect(await llm.secret(stranger, id)).toEqual({ ok: false, error: 'not-found' });
    expect(JSON.stringify(await llm.list(vera))).not.toContain(KEY.slice(-4));
    docker('restart', container);
    await waitKeys();
    await expect(llm.secret(vera, id)).rejects.toBeInstanceOf(PersonalClosedError);
    expect(await keys.open(code, MASTER)).toEqual({ ok: true });
    expect(await llm.secret(vera, id)).toMatchObject({ ok: true, value: { key: KEY } });
    expect((await llm.revoke(ANNA, id, vera.id)).ok).toBe(true);
    expect(await llm.secret(vera, id)).toEqual({ ok: false, error: 'not-found' });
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
      // Выдача другому (3.10, договор #220 7926529460, п. 7): удаление подключения забирает выдачи.
      { t: 'llm_share', fk: 'FOREIGN KEY ("connectionId") REFERENCES llm_connection(id) ON DELETE CASCADE' },
      // Учёт расхода (3.9, решение #214 7919994229, п. 7): удаление подключения стирает его учёт.
      { t: 'llm_spend', fk: 'FOREIGN KEY ("connectionId") REFERENCES llm_connection(id) ON DELETE CASCADE' },
      // Начатые запросы (3.36): без подключения учёта нет, и дописывать его некуда.
      { t: 'llm_spend_open', fk: 'FOREIGN KEY ("connectionId") REFERENCES llm_connection(id) ON DELETE CASCADE' },
    ]);
  });

  describe('основная и вторая (карточка 3.6; Т02.21, Т02.30)', () => {
    const roles = async (who: { id: string; email: string }): Promise<Record<string, string | null>> =>
      Object.fromEntries((await llm.list(who)).map((c) => [c.name, c.role]));
    const made = async (who: { id: string; email: string }, name: string): Promise<string> => {
      const r = await llm.create(who, { provider: 'anthropic', name, key: KEY });
      if (!r.ok) throw new Error(r.error);
      return r.value.id;
    };

    it('первое — основное; вторая; обмен местами; смена основной; снять вторую — с записями журнала', async () => {
      const boris = await user('boris@example.invalid');
      const a = await made(boris, 'A');
      const b = await made(boris, 'B');
      const c = await made(boris, 'C');
      expect(await roles(boris)).toEqual({ A: 'main', B: null, C: null });
      journal.records.length = 0;
      const r = await llm.setRole(boris, b, 'secondary');
      expect(r.ok && r.value.map((x) => [x.name, x.role])).toEqual([
        ['C', null],
        ['B', 'secondary'],
        ['A', 'main'],
      ]);
      expect((await llm.setRole(boris, b, 'main')).ok).toBe(true);
      expect(await roles(boris)).toEqual({ A: 'secondary', B: 'main', C: null });
      expect((await llm.setRole(boris, c, 'main')).ok).toBe(true);
      expect(await roles(boris)).toEqual({ A: 'secondary', B: null, C: 'main' });
      expect((await llm.setRole(boris, b, 'secondary')).ok).toBe(true);
      expect(await roles(boris)).toEqual({ A: null, B: 'secondary', C: 'main' });
      expect((await llm.setRole(boris, b, null)).ok).toBe(true);
      // Та же роль — без записи.
      expect((await llm.setRole(boris, b, null)).ok).toBe(true);
      const rc = (id: string, before: string | null, after: string | null) => [
        id,
        { provider: { after: 'anthropic' }, name: { after: id === a ? 'A' : id === b ? 'B' : 'C' }, role: { before, after }, cause: { after: 'person' } },
      ];
      expect(journal.records.map((e) => [e.object?.id, e.change])).toEqual([
        rc(b, null, 'secondary'),
        rc(a, 'main', 'secondary'),
        rc(b, 'secondary', 'main'),
        rc(b, 'main', null),
        rc(c, null, 'main'),
        rc(a, 'secondary', null),
        rc(b, null, 'secondary'),
        rc(b, 'secondary', null),
      ]);
      expect(journal.records.every((e) => e.action === 'llm-connection.role-changed')).toBe(true);
      expect(await everything()).not.toContain(KEY);
    });

    it('основную нельзя снять или сделать второй; чужое — not-found; неверная роль — bad-role', async () => {
      const dina = await user('dina@example.invalid');
      const a = await made(dina, 'A');
      expect(await llm.setRole(dina, a, null)).toEqual({ ok: false, error: 'main-required' });
      expect(await llm.setRole(dina, a, 'secondary')).toEqual({ ok: false, error: 'main-required' });
      expect(await llm.setRole(dina, a, 'first')).toEqual({ ok: false, error: 'bad-role' });
      expect(await llm.setRole(MASTER, a, 'main')).toEqual({ ok: false, error: 'not-found' });
      expect(await llm.main(dina)).toMatchObject({ id: a, role: 'main' });
      expect(await llm.main(await user('hal@example.invalid'))).toBeNull();
    });

    it('удалили основную — основной становится вторая, без второй — самое раннее; запись с причиной main-deleted', async () => {
      const eva = await user('eva@example.invalid');
      const a = await made(eva, 'A');
      await made(eva, 'B');
      const c = await made(eva, 'C');
      await made(eva, 'D');
      expect((await llm.setRole(eva, c, 'secondary')).ok).toBe(true);
      journal.records.length = 0;
      expect(await llm.remove(eva, a)).toEqual({ ok: true, value: undefined });
      expect(await roles(eva)).toEqual({ B: null, C: 'main', D: null });
      expect(journal.records.map((e) => [e.action, e.object?.id, e.change?.['role'], e.change?.['cause']])).toEqual([
        ['llm-connection.deleted', a, { before: 'main' }, undefined],
        ['llm-connection.role-changed', c, { before: 'secondary', after: 'main' }, { after: 'main-deleted' }],
      ]);
      expect(await llm.remove(eva, c)).toEqual({ ok: true, value: undefined });
      expect(await roles(eva)).toEqual({ B: 'main', D: null });
    });

    it('гонки: одновременные первые подключения и одновременная смена основной — основная ровно одна', async () => {
      const fil = await user('fil@example.invalid');
      const created = await Promise.all(['A', 'B', 'C', 'D'].map((n) => llm.create(fil, { provider: 'anthropic', name: n, key: KEY })));
      expect(created.every((r) => r.ok)).toBe(true);
      expect(Object.values(await roles(fil)).filter((x) => x === 'main')).toHaveLength(1);
      const ids = (await llm.list(fil)).map((c) => c.id);
      const results = await Promise.all(ids.map((id, i) => llm.setRole(fil, id, i % 2 === 0 ? 'main' : 'secondary')));
      expect(results.every((r) => r.ok || r.error === 'main-required')).toBe(true);
      const after = Object.values(await roles(fil));
      expect(after.filter((x) => x === 'main')).toHaveLength(1);
      expect(after.filter((x) => x === 'secondary').length).toBeLessThanOrEqual(1);
      const idx = await admin.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'llm_connection' AND indexname LIKE 'llm_connection_one_%' ORDER BY 1`,
      );
      expect(idx.rows.map((x) => x.indexname)).toEqual(['llm_connection_one_main', 'llm_connection_one_secondary']);
    });

    it('миграция: подключениям до 3.6 основной ставится самое раннее у каждого человека', async () => {
      const gus = await user('gus@example.invalid');
      await made(gus, 'A');
      await made(gus, 'B');
      await admin.query('UPDATE "llm_connection" SET "role" = NULL WHERE "ownerId" = $1', [gus.id]);
      await admin.query('UPDATE "llm_connection" SET "createdAt" = now() - interval \'1 day\' WHERE "ownerId" = $1 AND "name" = \'B\'', [gus.id]);
      const sql = readFileSync(new URL('../migrations/1797230000000_llm_connection_roles.sql', import.meta.url), 'utf8');
      const update = /UPDATE "llm_connection"[\s\S]+?\);/.exec(sql)?.[0];
      expect(update).toBeDefined();
      // Только этот человек: у других роли уже менялись (как после миграции их уже не тронут — у них есть основная).
      await admin.query(`${(update as string).slice(0, -1)} AND c."ownerId" = $1`, [gus.id]);
      expect(await roles(gus)).toEqual({ A: null, B: 'main' });
    });
  });

  it('хранилище не настроено — шифровать нечем: KEYS_UNAVAILABLE', async () => {
    const none = db.openLlmConnections(journal, undefined);
    await expect(none.create(ANNA, { provider: 'anthropic', name: 'x', key: KEY })).rejects.toMatchObject({ code: 'KEYS_UNAVAILABLE' });
  });
});
