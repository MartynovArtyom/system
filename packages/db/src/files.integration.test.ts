// Интеграционные тесты файлов (карточка 5.2; Т16.03, Т16.09–Т16.12, Т11.20, Т17.14, Т17.20, Т04.05; договор #250
// 7944301976, решение 7944321067) на настоящих PostgreSQL и OpenBao: права, личное имя и ключ, журнал, пределы, удаление,
// файл в списках и памяти. OpenBao — тем же образом и настройкой, что в docker-compose.yml. Нет docker — тест падает.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cleanFileName, FILE_LIMITS, openDatabase, PersonalClosedError, type Base, type Chats, type Roles, type Database, type Files, type Memory, type PersonalKeys, type StoredFile, type Things } from './index.js';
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

const OWN_DB = 'system_files_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const quiet = () => undefined;
const SECRET = `secret-${randomBytes(12).toString('hex')}`;

interface Person {
  readonly id: string;
  readonly email: string;
}

describe('имя файла', () => {
  it('обрезаются пробелы; путь, управляющие и разворачивающие знаки, пустое и длинное — отказ', () => {
    expect(cleanFileName('  отчёт за 2026.txt ')).toBe('отчёт за 2026.txt');
    expect(cleanFileName('x'.repeat(300))).toHaveLength(300);
    for (const bad of ['', '  ', '.', '..', 'a/b', 'a\\b', 'a\nb', 'a\0', 'x\u202etxt.exe', 'x'.repeat(301), 7, null]) expect(cleanFileName(bad)).toBeNull();
  });
});

describe.skipIf(url === '')('файлы на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let chats: Chats;
  let things: Things;
  let memory: Memory;
  let files: Files;
  let base: Base;
  let roles: Roles;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let alice: Person;
  let bob: Person;
  let personal = '';
  let shared = '';

  async function person(email: string): Promise<Person> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }
  async function newChat(owner: Person, isPersonal: boolean): Promise<string> {
    const c = await chats.createChat(owner, { title: 'чат', personal: isPersonal });
    if (!c.ok) throw new Error(c.error);
    return c.value.id;
  }
  async function upload(who: Person, chatId: string, name = 'смета.txt', sizeBytes = 12, settled = true): Promise<StoredFile> {
    const t = await files.beginUpload(who, chatId, name);
    if (!t.ok) throw new Error(t.error);
    const r = await files.register(who, t.value, { sizeBytes, mime: 'text/plain' });
    if (!r.ok) throw new Error(r.error);
    if (settled) await files.pass(r.value.id);
    return r.value;
  }
  const seen = async (who: Person, id: string): Promise<string> => {
    const r = await files.get(who, id);
    return r.ok ? 'open' : r.error;
  };

  beforeAll(async () => {
    const port = await freePort();
    address = `http://127.0.0.1:${port}`;
    container = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${keysConfig()}`, '--memory', '128m', '--memory-swap', '128m', keysImage(), 'server');
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await server.connect();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    admin = new pg.Client({ connectionString: ownUrl() });
    await admin.connect();
    db = openDatabase({ connectionString: ownUrl() }, { log: quiet });
    await db.migrate();
    journal = memoryJournal();
    keys = db.openPersonalKeys(journal, { address });
    chats = db.openChats(journal, keys);
    things = db.openThings(journal, keys);
    memory = db.openMemory(journal, keys);
    files = db.openFiles(journal, keys);
    base = db.openBase(keys);
    roles = db.openRoles(journal);
    master = await person('master@example.invalid');
    alice = await person('alice@example.invalid');
    bob = await person('bob@example.invalid');
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const created = await keys.create({ id: master.id, email: master.email });
    if (!created.ok) throw new Error(created.error);
    code = created.code;
    personal = await newChat(alice, true);
    shared = await newChat(alice, false);
  }, 120_000);
  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(() => {
    journal.records.length = 0;
    journal.down = false;
  });

  it('Т11.20: файл личного чата открывает только автор — ни другой человек, ни Мастер; смена видимости не открывает', async () => {
    const f = await upload(alice, personal);
    expect(f).toMatchObject({ name: 'смета.txt', personal: true, state: 'checking', chatId: personal, source: 'chat-upload' });
    expect(await seen(alice, f.id)).toBe('open');
    await things.update(alice, f.id, { visibility: 'public' });
    for (const who of [bob, master]) {
      expect(await seen(who, f.id)).toBe('not-found');
      expect(await files.access(who, f.id)).toEqual({ ok: false, error: 'not-found' });
      expect(await files.remove(who, f.id)).toEqual({ ok: false, error: 'not-found' });
      expect((await things.list(who)).some((t) => t.id === f.id)).toBe(false);
      expect(await things.canOpen(who.id, f.id)).toBe(false);
      expect((await files.ofChat(who, personal, [f.id])).size).toBe(0);
    }
  });

  it('личный: имени и ключа открыто нет ни в базе, ни в журнале; автор видит имя в карточке, списке, поиске и памяти', async () => {
    const f = await upload(alice, personal, `${SECRET}.txt`);
    const raw = await admin.query<{ t: string; f: string; k: Buffer; n: Buffer }>(
      'SELECT row_to_json(t)::text AS t, row_to_json(f)::text AS f, f."sealedKey" AS k, f."nameSealed" AS n FROM "file" f JOIN "thing" t ON t."id" = f."id" WHERE f."id" = $1',
      [f.id],
    );
    const row = raw.rows[0];
    expect(`${row?.t}${row?.f}${row?.k.toString('latin1')}${row?.n.toString('latin1')}`).not.toContain(SECRET);
    expect(JSON.stringify(journal.records)).not.toContain(SECRET);
    expect(journal.records).toEqual([
      expect.objectContaining({ action: 'file.uploaded', object: { type: 'thing', id: f.id }, place: { chatId: personal }, change: { mime: { after: 'text/plain' }, sizeBytes: { after: 12 } } }),
    ]);
    expect(await files.get(alice, f.id)).toMatchObject({ ok: true, value: { name: `${SECRET}.txt` } });
    expect((await things.list(alice)).find((t) => t.id === f.id)?.title).toBe(`${SECRET}.txt`);
    expect((await things.list(alice, SECRET.toUpperCase())).map((t) => t.id)).toEqual([f.id]);
    // В памяти личное — только для личного чата (3.13).
    expect((await memory.indexCandidates(alice, { exceptChatId: personal })).find((c) => c.ref === `thing:${f.id}`)?.title).toBe(`${SECRET}.txt`);
    expect((await memory.indexCandidates(alice, { exceptChatId: shared })).some((c) => c.ref === `thing:${f.id}`)).toBe(false);
    // Ключ байтов один и тот же при каждом чтении и не лежит открыто.
    const [a, b] = [await files.access(alice, f.id), await files.access(alice, f.id)];
    if (!a.ok || !b.ok || !a.value.key || !b.value.key) throw new Error('нет ключа');
    expect(a.value.key).toHaveLength(32);
    expect(a.value.key.equals(b.value.key)).toBe(true);
    expect(row?.k.includes(a.value.key)).toBe(false);
  });

  it('переименование личного файла: новое имя тоже зашифровано', async () => {
    const f = await upload(alice, personal);
    const next = `${SECRET}-2.txt`;
    expect(await things.update(alice, f.id, { title: next })).toMatchObject({ ok: true });
    expect(await files.get(alice, f.id)).toMatchObject({ ok: true, value: { name: next } });
    expect((await admin.query<{ title: string }>('SELECT "title" FROM "thing" WHERE "id" = $1', [f.id])).rows[0]?.title).toBe('file');
    expect(JSON.stringify(journal.records)).not.toContain(SECRET);
  });

  it('неличный: видимость, категории и доступ — как у чата; Мастер открывает; имя в журнале есть', async () => {
    const c = await things.createCategory(master, { name: 'Склад' });
    if (!c.ok) throw new Error(c.error);
    const chat = await newChat(alice, false);
    await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [chat, c.value.id]);
    await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [chat, bob.id]);
    const f = await upload(alice, chat);
    const vis = await admin.query<{ id: string; visibility: string }>('SELECT "id", "visibility" FROM "thing" WHERE "id" = ANY($1::uuid[])', [[chat, f.id]]);
    expect(new Set(vis.rows.map((r) => r.visibility)).size).toBe(1);
    expect((await admin.query('SELECT 1 FROM "thing_category" WHERE "thingId" = $1 AND "categoryId" = $2', [f.id, c.value.id])).rowCount).toBe(1);
    expect(await seen(master, f.id)).toBe('open');
    expect(await seen(bob, f.id)).toBe('open');
    expect(journal.records.find((r) => r.action === 'file.uploaded')?.change).toMatchObject({ title: { after: 'смета.txt' } });
    expect(await files.access(master, f.id)).toMatchObject({ ok: true, value: { key: null } });
    // Без доступа к чату место рождения не называется.
    await admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [chat]);
    expect(await files.get(bob, f.id)).toMatchObject({ ok: true, value: { chatId: null } });
  });

  it('видимый только названием — forbidden; чужому и постороннему чату — not-found', async () => {
    const f = await upload(alice, shared);
    await things.update(alice, f.id, { visibility: 'hidden' });
    expect(await seen(bob, f.id)).toBe('not-found');
    await things.update(alice, f.id, { visibility: 'public' });
    expect(await seen(bob, f.id)).toBe('forbidden');
    for (const who of [bob, master]) expect(await files.beginUpload(who, shared, 'x')).toEqual({ ok: false, error: 'not-found' });
    expect(await files.beginUpload(alice, 'не-uuid', 'x')).toEqual({ ok: false, error: 'not-found' });
    expect(await files.beginUpload(alice, shared, 'a/b')).toEqual({ ok: false, error: 'bad-name' });
    // В архивный чат новый файл не положить (6.118).
    await admin.query('UPDATE "chat" SET "archivedAt" = now() WHERE "id" = $1', [shared]);
    expect(await files.beginUpload(alice, shared, 'a.txt')).toEqual({ ok: false, error: 'archived' });
    await admin.query('UPDATE "chat" SET "archivedAt" = NULL WHERE "id" = $1', [shared]);
  });

  it('чат уведомлений файлов не принимает: files-not-here до приёма байтов; чужому он — not-found', async () => {
    const home = await db.openNotifications(journal, keys).ensure(alice);
    const before = journal.records.length;
    expect(await files.beginUpload(alice, home.chatId, 'a.txt')).toEqual({ ok: false, error: 'files-not-here' });
    expect(await files.beginUpload(master, home.chatId, 'a.txt')).toEqual({ ok: false, error: 'not-found' });
    expect(journal.records).toHaveLength(before);
  });

  it('до проверки файл видит только автор, пойманный — никто, у автора остаётся карточка; в сообщение на проверке — только автору', async () => {
    const f = await upload(alice, shared, 'x.txt', 1, false);
    expect(await seen(alice, f.id)).toBe('open');
    expect(await seen(master, f.id)).toBe('not-found');
    // Для запроса к модели — только проверенные; приложить свой можно и до проверки.
    expect((await files.ofChat(alice, shared, [f.id])).size).toBe(0);
    expect((await files.ofChat(alice, shared, [f.id], true)).size).toBe(1);
    expect((await files.ofChat(master, shared, [f.id], true)).size).toBe(0);
    expect(await files.unchecked(1000)).toContainEqual(expect.objectContaining({ id: f.id, fresh: true, personal: false }));
    expect((await files.unchecked(1000, [f.id])).map((x) => x.id)).not.toContain(f.id);
    expect(await files.toCheck(f.id)).toEqual({ id: f.id, name: 'x.txt', personal: false, sizeBytes: 1, key: null });
    expect(await files.backupIds()).not.toContain(f.id);
    const before = await files.usedBytes();
    expect(await files.block(f.id, 'virus', 'Eicar-Test-Signature')).toBe(true);
    expect(await files.usedBytes()).toBe(before - 1);
    expect(await files.statesOf([f.id])).toEqual(new Map([[f.id, 'quarantined']]));
    expect(await files.quarantinedIds()).toContain(f.id);
    expect(await files.backupIds()).not.toContain(f.id);
    expect(await files.allIds()).toContain(f.id);
    expect(await files.toCheck(f.id)).toBeNull();
    const closed = async (): Promise<void> => {
      // Лента чата: состояние — тому, кому открыта карточка.
      expect(await files.statesFor(alice, [f.id, f.id, 'мусор'])).toEqual(new Map([[f.id, 'quarantined']]));
      expect((await files.statesFor(master, [f.id])).size).toBe(0);
      expect(await files.get(alice, f.id)).toMatchObject({ ok: true, value: { state: 'quarantined' } });
      expect(await files.access(alice, f.id)).toEqual({ ok: false, error: 'not-found' });
      expect((await files.ofChat(alice, shared, [f.id], true)).size).toBe(0);
      expect((await things.list(alice)).some((t) => t.id === f.id)).toBe(false);
      for (const who of [bob, master]) expect(await seen(who, f.id)).toBe('not-found');
    };
    await closed();
    // Итог проверки один раз: из карантина обратно не выходит, второй раз не ловится.
    await files.pass(f.id);
    await files.lost(f.id);
    expect(await files.block(f.id, 'macro', null)).toBe(false);
    await closed();
  });

  it('пойманный: уведомление Мастеру и роли с опцией, запись file.blocked; у личного — ни имени, ни чата, ни сигнатуры', async () => {
    const role = await admin.query<{ id: string }>(`INSERT INTO "role" ("name", "securityNotices") VALUES ('Безопасность 5.8', true) RETURNING "id"`);
    await admin.query('INSERT INTO "person_role" ("roleId", "userId") VALUES ($1, $2)', [role.rows[0]?.id, bob.id]);
    const events = async (): Promise<{ to: string; params: Record<string, unknown> }[]> =>
      (
        await admin.query<{ to: string; params: Record<string, unknown> }>(
          `SELECT c."ownerId" AS "to", m."event"->'params' AS "params" FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId" WHERE m."event"->>'code' = 'security.file-blocked'`,
        )
      ).rows;
    const before = (await events()).length;
    const open = await upload(alice, shared, 'счёт.docm', 7, false);
    const secret = await upload(alice, personal, `${SECRET}.exe`, 9, false);
    expect(await files.toCheck(secret.id)).toMatchObject({ name: `${SECRET}.exe`, personal: true, key: expect.any(Buffer) as Buffer });
    // Журнал не записал — файл остаётся на проверке, уведомлений нет.
    journal.down = true;
    await expect(files.block(open.id, 'macro', null)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    journal.down = false;
    expect((await files.statesOf([open.id])).get(open.id)).toBe('checking');
    expect(await events()).toHaveLength(before);

    expect(await files.block(open.id, 'macro', null)).toBe(true);
    expect(await files.block(secret.id, 'virus', `Имя.${SECRET}`)).toBe(true);
    const made = (await events()).slice(before);
    expect(made.map((e) => e.to).sort()).toEqual([master.id, master.id, bob.id, bob.id].sort());
    expect(made.filter((e) => e.params['personal'] === false).every((e) => e.params['name'] === 'счёт.docm' && e.params['threat'] === 'macro' && e.params['personId'] === alice.id)).toBe(true);
    expect(JSON.stringify(made)).not.toContain(SECRET);
    const written = journal.records.filter((r) => r.action === 'file.blocked');
    expect(written).toHaveLength(2);
    expect(written[0]).toMatchObject({ person: { id: alice.id }, object: { id: open.id }, change: { threat: { after: 'macro' }, title: { after: 'счёт.docm' } }, place: { chatId: shared } });
    expect(JSON.stringify(written[1])).not.toContain(SECRET);
    expect(written[1]?.place).toBeUndefined();
    expect((await admin.query('SELECT "threatName" FROM "file" WHERE "id" = $1', [secret.id])).rows[0]).toEqual({ threatName: null });
    await admin.query('DELETE FROM "person_role" WHERE "userId" = $1', [bob.id]);
  });

  it('загруженное до проверки: открыто как прежде, проверяется один раз; потерянный файл не держит проверку', async () => {
    const f = await upload(alice, shared, 'старый.txt', 1, false);
    await admin.query(`UPDATE "file" SET "state" = 'ready' WHERE "id" = $1`, [f.id]);
    expect(await files.unchecked(1000)).toContainEqual(expect.objectContaining({ id: f.id, fresh: false }));
    expect(await seen(master, f.id)).toBe('open');
    await files.pass(f.id);
    expect((await files.unchecked(1000)).map((x) => x.id)).not.toContain(f.id);
    const g = await upload(alice, shared, 'без байтов.txt', 1, false);
    await files.lost(g.id);
    expect((await files.statesOf([g.id])).get(g.id)).toBe('ready');
    const removed = await upload(alice, shared, 'удалён.txt', 1, false);
    await files.remove(alice, removed.id);
    expect((await files.unchecked(1000)).map((x) => x.id)).not.toContain(removed.id);
  });

  it('файлы сообщения: только этого чата, готовые и не удалённые', async () => {
    const [a, b, other, gone] = [await upload(alice, personal, 'a'), await upload(alice, personal, 'b'), await upload(alice, shared, 'c'), await upload(alice, personal, 'd')];
    await files.remove(alice, gone.id);
    const got = await files.ofChat(alice, personal, [a.id.toUpperCase(), b.id, other.id, gone.id, 'мусор', '00000000-0000-4000-8000-000000000999']);
    expect([...got.values()].map((x) => x.file.name).sort()).toEqual(['a', 'b']);
    expect([...got.values()].every((x) => x.key?.length === 32)).toBe(true);
  });

  it('инструменты чтения (5.4): право человека, личный — только из своего личного чата, журнал memory.read без имени', async () => {
    const open = await upload(alice, shared, `${SECRET}.txt`);
    const own = await upload(alice, personal);
    const waiting = await upload(alice, shared, 'x.txt', 1, false);
    const gone = await upload(alice, shared);
    await files.remove(alice, gone.id);
    const agentId = '00000000-0000-4000-8000-0000000000aa';
    const messageId = '00000000-0000-4000-8000-0000000000bb';
    const read = async (who: Person, chatId: string, id: string) => memory.openFile({ actor: who, agentId, chatId, messageId }, id);
    journal.records.length = 0;
    expect(await read(alice, shared, open.id)).toEqual({ file: { id: open.id, name: `${SECRET}.txt`, mime: 'text/plain', sizeBytes: 12 }, key: null });
    expect(journal.records).toEqual([
      expect.objectContaining({
        action: 'memory.read',
        via: { kind: 'agent', id: agentId },
        place: { chatId: shared, messageId },
        object: { type: 'thing', id: open.id },
        change: { ref: { after: `file:${open.id}` }, result: { after: 'found' } },
      }),
    ]);
    expect(JSON.stringify(journal.records)).not.toContain(SECRET);
    // Личный: в личном чате автора — с ключом; из неличного, другому и Мастеру — нет.
    expect((await read(alice, personal, own.id))?.key).toHaveLength(32);
    const masters = await newChat(master, true);
    const denied: [Person, string, string][] = [
      [alice, shared, own.id],
      [bob, personal, own.id],
      [master, masters, own.id],
      [bob, shared, open.id],
      [alice, shared, waiting.id],
      [alice, shared, gone.id],
      [alice, shared, shared],
      [alice, shared, '00000000-0000-4000-8000-000000000999'],
      [alice, shared, "мусор' --"],
    ];
    for (const [who, chatId, id] of denied) {
      journal.records.length = 0;
      expect(await read(who, chatId, id)).toBeNull();
      expect(journal.records).toHaveLength(1);
      expect(journal.records[0]).not.toHaveProperty('object');
      expect(journal.records[0]?.change).toMatchObject({ result: { after: 'denied' } });
    }
    expect(await read(master, shared, open.id)).not.toBeNull();
    journal.down = true;
    await expect(read(alice, shared, open.id)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
  });

  it('удаление: автор или Мастер; пропадает из списков, памяти и ответа, место занимает', async () => {
    const f = await upload(alice, shared, 'удалить.txt', 1000);
    const before = await files.usedBytes();
    await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [f.id, bob.id]);
    expect(await files.remove(bob, f.id)).toEqual({ ok: false, error: 'forbidden' });
    expect(await files.remove(master, f.id)).toEqual({ ok: true, value: undefined });
    expect(journal.records.at(-1)).toMatchObject({ action: 'file.deleted', person: { id: master.id }, object: { type: 'thing', id: f.id } });
    for (const who of [alice, bob, master]) {
      expect(await seen(who, f.id)).toBe('not-found');
      expect((await things.list(who)).some((t) => t.id === f.id)).toBe(false);
    }
    expect((await memory.indexCandidates(alice)).some((c) => c.ref === `thing:${f.id}`)).toBe(false);
    expect(await files.remove(alice, f.id)).toEqual({ ok: false, error: 'not-found' });
    expect(await files.usedBytes()).toBe(before);
    expect(await files.allIds()).toContain(f.id);
    expect(await db.fileIds()).toEqual(await files.backupIds());
  });

  it('журнал недоступен: загрузка, удаление и скачивание не проходят, записи не остаётся', async () => {
    const f = await upload(alice, shared);
    const count = (await files.allIds()).length;
    journal.down = true;
    await expect(upload(alice, shared)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    await expect(files.remove(alice, f.id)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    await expect(files.recordDownload(alice, f)).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
    journal.down = false;
    expect(await files.allIds()).toHaveLength(count);
    expect(await seen(alice, f.id)).toBe('open');
  });

  it('общий предел: две загрузки разом у края — проходит одна', async () => {
    const filler = await upload(alice, shared, 'край', 1);
    await admin.query('UPDATE "file" SET "sizeBytes" = $2 WHERE "id" = $1', [filler.id, FILE_LIMITS.totalMax - (await files.usedBytes()) + 1 - 100]);
    const tickets = await Promise.all([files.beginUpload(alice, shared, 'a'), files.beginUpload(alice, shared, 'b')]);
    const done = await Promise.all(tickets.map((t) => (t.ok ? files.register(alice, t.value, { sizeBytes: 100, mime: 'text/plain' }) : Promise.reject(new Error(t.error)))));
    expect(done.map((d) => (d.ok ? 'ok' : d.error)).sort()).toEqual(['no-space', 'ok']);
    await admin.query('UPDATE "file" SET "sizeBytes" = 1 WHERE "id" = $1', [filler.id]);
  });

  it('сообщение с файлом — формат 2, без файла — прежний 1; оба читаются', async () => {
    const f = await upload(alice, personal);
    const part = { type: 'file' as const, fileId: f.id, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes };
    const chat = await newChat(alice, true);
    const a = await chats.appendMessage(alice, chat, { role: 'person', status: 'done', parts: [part, { type: 'text', text: SECRET }] });
    const b = await chats.appendMessage(alice, chat, { role: 'agent', status: 'done', parts: [{ type: 'text', text: 'ответ' }] });
    if (!a.ok || !b.ok) throw new Error('не записано');
    const v = await admin.query<{ v: number }>('SELECT "formatVersion" AS v FROM "chat_message" WHERE "chatId" = $1 ORDER BY "seq"', [chat]);
    expect(v.rows.map((r) => r.v)).toEqual([2, 1]);
    const page = await chats.readMessages(alice, chat);
    if (!page.ok) throw new Error(page.error);
    expect(page.value.messages.map((m) => m.parts)).toEqual([[{ type: 'text', text: 'ответ' }], [part, { type: 'text', text: SECRET }]]);
  });

  it('хранилище заперто: личный — ошибка до приёма байтов, список живёт с заглушкой, неличный и удаление работают', async () => {
    const mine = await upload(alice, personal, `${SECRET}.txt`);
    const open = await upload(alice, shared);
    docker('restart', container);
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await expect(files.beginUpload(alice, personal, 'x')).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(files.access(alice, mine.id)).rejects.toBeInstanceOf(PersonalClosedError);
    await expect(things.update(alice, mine.id, { title: 'новое' })).rejects.toBeInstanceOf(PersonalClosedError);
    expect((await things.list(alice)).find((t) => t.id === mine.id)?.title).toBe('file');
    expect((await memory.indexCandidates(alice, { exceptChatId: personal })).some((c) => c.ref === `thing:${mine.id}`)).toBe(false);
    expect(await seen(alice, open.id)).toBe('open');
    expect(await files.remove(alice, mine.id)).toEqual({ ok: true, value: undefined });
    expect((await keys.open(code, master)).ok).toBe(true);
    expect((await files.beginUpload(alice, personal, 'x')).ok).toBe(true);
  }, 60_000);

  describe('«личное или рабочее» (Т16.26, Т16.45)', () => {
    const good = async <T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> => {
      const r = await p;
      if (!r.ok) throw new Error(r.error);
      return r.value;
    };
    const row = async (id: string) =>
      (await admin.query<{ title: string; visibility: string; personalOrigin: boolean }>('SELECT "title", "visibility", "personalOrigin" FROM "thing" WHERE "id" = $1', [id])).rows[0];
    const word = async (who: Person, q: string): Promise<string[]> => {
      const r = await base.search(who.id, { q } as never);
      return r.ok ? r.value.items.map((i) => ('messageId' in i ? i.messageId : i.id)) : [r.error];
    };

    it('спрашивается только о файле из личного чата и только автора; «личное» ничего не открывает и больше не спрашивается', async () => {
      const file = await upload(alice, personal);
      const work = await upload(alice, shared);
      expect([(await good(files.get(alice, file.id))).ask, (await good(files.get(alice, work.id))).ask]).toEqual([true, false]);
      expect(await files.asks(alice, [file.id, work.id])).toEqual(new Set([file.id]));
      expect(await files.asks(bob, [file.id])).toEqual(new Set());
      journal.records.length = 0;
      for (const [who, ids] of [[bob, [file.id]], [master, [file.id]], [alice, [file.id, randomUUID()]], [alice, []], [alice, ['не id']]] as const) {
        expect(await files.answerOrigin(who, ids, 'work')).toEqual({ ok: false, error: 'not-found' });
      }
      expect(await files.answerOrigin(alice, [file.id, work.id], 'work')).toEqual({ ok: false, error: 'answered' });
      expect((await good(files.get(alice, file.id))).ask).toBe(true);
      await good(files.answerOrigin(alice, [file.id], 'personal'));
      expect(await good(files.get(alice, file.id))).toMatchObject({ ask: false, personal: true });
      expect((await files.get(master, file.id)).ok).toBe(false);
      expect(await files.answerOrigin(alice, [file.id], 'work')).toEqual({ ok: false, error: 'answered' });
      expect(journal.records.map((r) => [r.action, r.change])).toEqual([['file.origin-answered', { origin: { after: 'personal' } }]]);
    });

    it('«рабочее»: та же вещь с тем же ключом байтов, коллегам закрыта, Мастеру открыта, получает категории роли и общий поиск', async () => {
      const category = (await good(things.createCategory(master, { name: `Загрузки ${randomUUID()}` }))).id;
      const roleId = (await good(roles.createRole(master, { name: `Роль ${randomUUID()}` }))).id;
      await good(roles.setRoleAccess(master, roleId, { categoryIds: [category] }));
      await good(roles.assignRole(master, alice.id, roleId));
      await admin.query('INSERT INTO "role_upload_category" ("roleId", "categoryId") VALUES ($1, $2)', [roleId, category]);
      const [a, b] = [await upload(alice, personal, 'смета ремонта.txt'), await upload(alice, personal, 'договор.txt')];
      const { key } = await good(files.access(alice, a.id));
      expect(await base.saveText(a.id, 'сумма ремонта крыши', false, key)).toBe('ready');
      journal.records.length = 0;
      await good(files.answerOrigin(alice, [b.id, a.id], 'work'));
      for (const who of [alice, master]) {
        const got = await good(files.access(who, a.id));
        expect([got.key, got.file]).toMatchObject([key, { name: 'смета ремонта.txt', personal: false, ask: false }]);
      }
      expect(await files.get(bob, a.id)).toEqual({ ok: false, error: 'not-found' });
      expect(await row(a.id)).toEqual({ title: 'смета ремонта.txt', visibility: 'hidden', personalOrigin: false });
      expect((await good(things.get(alice, a.id))).categoryIds).toEqual([category]);
      const raw = await admin.query('SELECT "sealedKey", "nameSealed", "originAnswer" FROM "file" WHERE "id" = $1', [a.id]);
      expect(raw.rows).toEqual([{ sealedKey: null, nameSealed: null, originAnswer: 'work' }]);
      expect(journal.records.map((r) => r.action)).toEqual(['file.origin-answered', 'file.origin-answered']);

      // Текст извлекается заново; начатое до ответа извлечение шифротекста не оставит.
      const ids: string[] = [];
      let after: string | null = null;
      for (;;) {
        const next: Awaited<ReturnType<Base['nextPendingText']>> = await base.nextPendingText(after, true);
        if (next === null) break;
        if (next.id === a.id && next.source !== 'locked') expect([next.source.key, next.source.sealed]).toEqual([key, false]);
        ids.push((after = next.id));
      }
      expect(ids).toContain(a.id);
      await base.saveText(a.id, 'сумма ремонта крыши', false, key);
      expect((await admin.query('SELECT 1 FROM "file_text" WHERE "id" = $1', [a.id])).rowCount).toBe(0);
      expect(await base.saveText(a.id, 'сумма ремонта крыши', false, null)).toBe('ready');
      expect((await admin.query('SELECT "textSealed", "text" FROM "file_text" WHERE "id" = $1', [a.id])).rows).toEqual([{ textSealed: null, text: 'сумма ремонта крыши' }]);
      expect([await word(master, 'крыши'), await word(bob, 'крыши')]).toEqual([[a.id], []]);
    });

    it('«рабочее»: файл видят роли с доступом к категориям загрузок автора, видимость — от категорий; прежний файл сам не открывается (5.41)', async () => {
      const make = async (name: string, over: object = {}): Promise<string> => (await good(things.createCategory(master, { name: `${name} ${randomUUID()}`, ...over }))).id;
      const role = async (who: Person, categoryIds: string[], uploadCategoryIds: string[] = []): Promise<void> => {
        const id = (await good(roles.createRole(master, { name: `Роль ${randomUUID()}` }))).id;
        await good(roles.setRoleAccess(master, id, { categoryIds, upload: ['file'], uploadCategoryIds }));
        await good(roles.assignRole(master, who.id, id));
      };
      const person = async (): Promise<Person> => {
        const email = `${randomUUID()}@example.invalid`;
        return { id: (await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email])).rows[0]?.id ?? '', email };
      };
      const [near, far] = [await person(), await person()];
      const parent = await make('Ремонт');
      const [plain, open, shut] = [await make('Сметы', { parentId: parent }), await make('Общее', { parentId: parent, visibility: 'public' }), await make('Закрытое', { parentId: parent, visibility: 'personal' })];
      // Роль коллеги видит верхнюю категорию, а с ней и подкатегории.
      await role(near, [parent]);
      await role(far, [await make('Чужое')]);
      const work = async (categories: string[]): Promise<string> => {
        await role(alice, [parent], categories);
        const f = await upload(alice, personal, `ремонт ${randomUUID().slice(0, 8)}.txt`);
        await good(files.pass(f.id).then(() => ({ ok: true as const, value: undefined })));
        await good(files.answerOrigin(alice, [f.id], 'work'));
        return f.id;
      };
      const sees = async (id: string): Promise<unknown[]> => [...(await Promise.all([near, far, master].map(async (who) => (await files.access(who, id)).ok))), (await word(near, 'ремонт')).includes(id), (await word(far, 'ремонт')).includes(id)];
      const from = async (id: string) => (await admin.query('SELECT "visibility", "visibilityFrom" FROM "thing" WHERE "id" = $1', [id])).rows[0];

      const hidden = await work([plain]);
      expect([await from(hidden), await sees(hidden)]).toEqual([{ visibility: 'hidden', visibilityFrom: null }, [true, false, true, true, false]]);
      // Публичная категория: постороннему — одно название.
      const named = await work([open]);
      expect([await from(named), await sees(named)]).toEqual([{ visibility: 'public', visibilityFrom: open }, [true, false, true, true, true]]);
      expect(await files.get(far, named)).toEqual({ ok: false, error: 'forbidden' });
      // Самая закрытая из нескольких.
      const closed = await work([open, shut]);
      expect([await from(closed), await sees(closed)]).toEqual([{ visibility: 'personal', visibilityFrom: shut }, [false, false, true, false, false]]);
      const none = await work([]);
      expect([await from(none), await sees(none)]).toEqual([{ visibility: 'hidden', visibilityFrom: null }, [false, false, true, false, false]]);

      // Ответ до этой карточки: «личное» стоит, категории тоже. Открывает его только сам автор или Мастер.
      await admin.query(`UPDATE "thing" SET "visibility" = 'personal' WHERE "id" = $1`, [hidden]);
      await db.migrate();
      expect(await sees(hidden)).toEqual([false, false, true, false, false]);
      await good(things.update(alice, hidden, { visibility: 'hidden' }));
      expect(await sees(hidden)).toEqual([true, false, true, true, false]);
    });

    it('журнал не записался — ни один файл не изменился; два ответа разом — один', async () => {
      const [a, b] = [await upload(alice, personal), await upload(alice, personal)];
      journal.down = true;
      await expect(files.answerOrigin(alice, [a.id, b.id], 'work')).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
      journal.down = false;
      expect(await files.asks(alice, [a.id, b.id])).toEqual(new Set([a.id, b.id]));
      expect((await row(a.id))?.personalOrigin).toBe(true);
      const two = await Promise.all([files.answerOrigin(alice, [a.id, b.id], 'work'), files.answerOrigin(alice, [b.id, a.id], 'personal')]);
      expect(two.filter((r) => r.ok)).toHaveLength(1);
      expect(two.find((r) => !r.ok)).toEqual({ ok: false, error: 'answered' });
    });

    it('хранилище заперто — «рабочее» отвечает отказом, файл остаётся личным', async () => {
      const file = await upload(alice, personal);
      docker('restart', container);
      for (let i = 0; i < 100 && !(await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)); i += 1) await new Promise((resolve) => setTimeout(resolve, 200));
      await expect(files.answerOrigin(alice, [file.id], 'work')).rejects.toBeInstanceOf(PersonalClosedError);
      expect([(await row(file.id))?.personalOrigin, await files.asks(alice, [file.id])]).toEqual([true, new Set([file.id])]);
      expect((await keys.open(code, master)).ok).toBe(true);
      await good(files.answerOrigin(alice, [file.id], 'work'));
      expect((await row(file.id))?.personalOrigin).toBe(false);
    }, 60_000);
  });
});
