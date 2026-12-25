// Интеграционные тесты личного файла, которым поделились (карточка 5.26; Т16.64, Т16.65, Т16.51, Т16.52, Т05.32, Т11.36; договор #395
// 8004369365, решения 8004516974 и 8004608887) на настоящих PostgreSQL и OpenBao. Нет docker — тест падает.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  openDatabase, PersonalClosedError, SEALED_FILE_NAME,
  type AccessRequests, type AgentBase, type Base, type Chats, type Database, type FileOpeningNotice, type Files, type Memory, type PersonalChats, type PersonalFileResult, type PersonalFiles, type PersonalKeys,
  type Roles, type StoredFile, type Tasks, type ThingPropertiesStore, type Things,
} from './index.js';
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

const OWN_DB = 'system_personal_files_test';
const ownUrl = (): string => {
  const u = new URL(url);
  u.pathname = `/${OWN_DB}`;
  return u.toString();
};
const quiet = () => undefined;

interface Person {
  readonly id: string;
  readonly email: string;
}

const NAME = 'анализы крови.txt';
const TEXT = 'гемоглобин в норме';

describe.skipIf(url === '')('личный файл на настоящих PostgreSQL и OpenBao', () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: ReturnType<typeof memoryJournal>;
  let keys: PersonalKeys;
  let chats: Chats;
  let things: Things;
  let properties: ThingPropertiesStore;
  let roles: Roles;
  let requests: AccessRequests;
  let memory: Memory;
  let files: Files;
  let base: Base;
  let agentBase: AgentBase;
  let tasks: Tasks;
  let personalChats: PersonalChats;
  let personal: PersonalFiles;
  let container = '';
  let address = '';
  let code = '';
  let master: Person;
  let ann: Person;
  let bob: Person;
  let kim: Person;
  let chat = '';
  let file: StoredFile;

  async function good<T>(p: Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }>): Promise<T> {
    const r = await p;
    if (!r.ok) throw new Error(r.error);
    return r.value;
  }
  async function person(email: string): Promise<Person> {
    const r = await admin.query<{ id: string }>('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [email]);
    return { id: r.rows[0]?.id ?? '', email };
  }
  const newChat = async (isPersonal = true, owner: Person = ann): Promise<string> => (await good(chats.createChat(owner, { title: 'Здоровье', personal: isPersonal }))).id;
  /** Личный файл: загружен в личный чат и отвечено «личное»; answer null — вопрос ещё ждёт ответа. */
  async function upload(chatId: string, answer: 'personal' | 'work' | null = 'personal', name = NAME): Promise<StoredFile> {
    const t = await good(files.beginUpload(ann, chatId, name));
    const f = await good(files.register(ann, t, { sizeBytes: 12, mime: 'text/plain' }));
    await files.pass(f.id);
    await base.saveText(f.id, TEXT, false, t.key);
    if (answer !== null) await good(files.answerOrigin(ann, [f.id], answer));
    return f;
  }
  function asked(r: PersonalFileResult<unknown>): FileOpeningNotice {
    if (r === null || r.ok || r.error !== 'confirm-required') throw new Error(`ждали предупреждение: ${JSON.stringify(r)}`);
    return r.notice;
  }
  const done = <T>(r: PersonalFileResult<T>): T => {
    if (r === null || !r.ok) throw new Error(JSON.stringify(r));
    return r.value;
  };
  async function shareWith(who: Person, id = file.id): Promise<void> {
    const { confirm } = asked(await personal.share(ann, id, who.id, undefined));
    done(await personal.share(ann, id, who.id, confirm));
  }
  /** Что человек получает: имя и ключ байтов или отказ. */
  async function opens(who: Person, id = file.id): Promise<string> {
    const r = await files.access(who, id);
    if (!r.ok) return r.error;
    const own = await good(files.access(ann, id));
    if (r.value.key === null || own.key === null || !r.value.key.equals(own.key)) throw new Error('ключ байтов другой');
    return r.value.file.name;
  }
  const row = async (id = file.id) =>
    (
      await admin.query<{ title: string; visibility: string; personalOrigin: boolean; subtype: string | null; sealed: boolean; named: boolean; plain: boolean }>(
        `SELECT t."title", t."visibility", t."personalOrigin", t."subtype", f."sealedKey" IS NOT NULL AS "sealed", f."nameSealed" IS NOT NULL AS "named", f."plainKey" IS NOT NULL AS "plain"
           FROM "thing" t JOIN "file" f ON f."id" = t."id" WHERE t."id" = $1`,
        [id],
      )
    ).rows[0];
  const CLOSED = { title: SEALED_FILE_NAME, visibility: 'personal', personalOrigin: true, subtype: null, sealed: true, named: true, plain: false };
  /** Только что загруженный: видимость у него ещё прежняя, а закрыт он происхождением. */
  const FRESH = { ...CLOSED, visibility: 'hidden' };
  const OPENED = { title: NAME, visibility: 'hidden', personalOrigin: false, subtype: null, sealed: true, named: true, plain: false };
  /** Ответ агента, прочитавший или упомянувший refs. */
  async function answer(id: string, via: 'read' | 'line', refs: string[], owner: Person = ann): Promise<string> {
    const m = await good(chats.appendMessage(owner, id, { role: 'agent', parts: [{ type: 'text', text: 'ответ' }], responder: { connectionId: null, provider: 'anthropic', model: 'm-1' } }));
    expect(await memory.noteSources(owner, id, m.id, via, refs)).toBe(true);
    return m.id;
  }
  /** Открыть личный чат человеку. */
  async function openChat(id: string, who: Person, hide?: 'any'): Promise<void> {
    const r = await personalChats.share(ann, id, who.id, undefined, hide);
    // Уже открыт, и новому человеку закрыто не больше: обычная выдача.
    if (r === null) return void (await good(things.share(ann, id, who.id)));
    if (r.ok || r.error !== 'confirm-required') throw new Error(JSON.stringify(r));
    expect((await personalChats.share(ann, id, who.id, r.notice.confirm, hide))?.ok).toBe(true);
  }
  const shutTo = async (who: Person, id: string): Promise<number[]> =>
    (await good(chats.readMessages(who, id, { limit: 100 }))).messages.filter((m) => m.closed).map((m) => m.seq).reverse();
  const waitKeys = async (): Promise<void> => {
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(`${address}/v1/sys/seal-status`).then((r) => r.status === 200, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('OpenBao не поднялся за 20 с');
  };

  beforeAll(async () => {
    const port = await freePort();
    address = `http://127.0.0.1:${port}`;
    container = docker('run', '-d', '-p', `127.0.0.1:${port}:8200`, '-e', `BAO_LOCAL_CONFIG=${keysConfig()}`, '--memory', '128m', '--memory-swap', '128m', keysImage(), 'server');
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
    chats = db.openChats(journal, keys);
    things = db.openThings(journal, keys);
    properties = db.openThingProperties(journal, keys);
    roles = db.openRoles(journal);
    requests = db.openAccessRequests(journal);
    memory = db.openMemory(journal, keys);
    files = db.openFiles(journal, keys);
    base = db.openBase(keys);
    agentBase = db.openAgentBase(journal, keys);
    tasks = db.openTasks(journal, keys);
    personalChats = db.openPersonalChats(journal, keys);
    personal = db.openPersonalFiles(journal, keys);
    [master, ann, bob, kim] = [await person('master@example.invalid'), await person('ann@example.invalid'), await person('bob@example.invalid'), await person('kim@example.invalid')];
    await admin.query('INSERT INTO "installation" ("masterUserId") VALUES ($1)', [master.id]);
    const created = await keys.create(master);
    if (!created.ok) throw new Error(created.error);
    code = created.code;
  }, 120_000);
  afterAll(async () => {
    if (container !== '') docker('rm', '-f', '-v', container);
    await db?.close();
    await admin?.end();
    await server.query(`DROP DATABASE IF EXISTS ${OWN_DB} WITH (FORCE)`);
    await server.end();
  });
  beforeEach(async () => {
    journal.down = false;
    chat = await newChat();
    file = await upload(chat);
    journal.records.length = 0;
  });

  it('без подтверждения ничего не меняется и видно, кому откроется; с ним открывают коллега и Мастер, остальным 404, имени в журнале нет', async () => {
    const notice = asked(await personal.share(ann, file.id, bob.id, undefined));
    expect(notice).toEqual({ visibility: 'hidden', titleForAll: false, named: [bob], confirm: notice.confirm, seenAfter: { author: ann, master: true, roles: [], people: 1, title: false, everyone: false } });
    // Чужая строка, строка для другого человека и не строка не подходят.
    const kims = asked(await personal.share(ann, file.id, kim.id, undefined)).confirm;
    for (const bad of [kims, 'да', true, 7]) expect(asked(await personal.share(ann, file.id, bob.id, bad)).confirm).toBe(notice.confirm);
    expect([await row(), await opens(bob), await opens(master), journal.records]).toEqual([FRESH, 'not-found', 'not-found', []]);

    expect(done(await personal.share(ann, file.id, bob.id, notice.confirm))).toBeUndefined();
    expect(await row()).toEqual(OPENED);
    expect([await opens(ann), await opens(bob), await opens(master), await opens(kim)]).toEqual([NAME, NAME, NAME, 'not-found']);
    expect((await good(files.text(bob, file.id))).text).toBe(TEXT);
    expect(journal.records.filter((r) => r.action !== 'file.downloaded')).toEqual([
      { action: 'file.shared', person: { id: ann.id, label: ann.email }, object: { type: 'thing', id: file.id }, change: { visibility: { before: 'personal', after: 'hidden' } } },
      { action: 'thing.access-granted', person: { id: ann.id, label: ann.email }, object: { type: 'thing', id: file.id }, change: { 'shared-with': { after: bob.email } } },
    ]);
    // Второе такое же подтверждение (двойное нажатие) — уже не дело личного файла: обычная выдача, она ничего не добавит.
    expect(await personal.share(ann, file.id, bob.id, notice.confirm)).toBeNull();
    // Чат от этого никому не открылся.
    for (const who of [bob, master]) expect((await chats.transcriptOpen(who, [chat])).size).toBe(0);
  });

  it('поля для экрана: личный — только хозяину; «сделать личным» — только хозяину и только после «поделиться»; «рабочее» не возвращается', async () => {
    const flags = async (who: Person, id = file.id): Promise<unknown> => {
      const r = await files.get(who, id);
      return r.ok ? [r.value.personal, r.value.canMakePersonal] : r.error;
    };
    expect([await flags(ann), await flags(bob)]).toEqual([[true, false], 'not-found']);
    await shareWith(bob);
    expect([await flags(ann), await flags(bob), await flags(master)]).toEqual([[false, true], [false, false], [false, false]]);
    expect([await files.ownPersonal(ann, [file.id]), await files.ownPersonal(bob, [file.id])]).toEqual([new Set(), new Set()]);
    done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    expect([await flags(ann), await files.ownPersonal(ann, [file.id, chat]), await files.ownPersonal(bob, [file.id])]).toEqual([[true, false], new Set([file.id]), new Set()]);

    const work = await upload(chat, 'work');
    expect(await flags(ann, work.id)).toEqual([false, false]);
    expect([await personal.handles(ann, work.id, 'personal'), await personal.setVisibility(ann, work.id, 'personal', undefined), await personal.share(ann, work.id, bob.id, undefined)]).toEqual([false, null, null]);
  });

  it('не отвечено «личное или рабочее» — сначала ответ; не автор, неизвестный человек, сам себе и не файл', async () => {
    const waiting = await upload(chat, null);
    expect(await personal.share(ann, waiting.id, bob.id, undefined)).toEqual({ ok: false, error: 'origin-unanswered' });
    expect((await good(properties.get(ann, waiting.id))).can).toMatchObject({ share: false, visibility: false });
    expect((await good(properties.get(ann, file.id))).can).toMatchObject({ share: true, visibility: true });
    for (const who of [bob, master]) expect(await personal.share(who, file.id, kim.id, undefined)).toBeNull();
    for (const id of [ann.id, 'не id', chat]) expect(await personal.share(ann, file.id, id, undefined)).toEqual({ ok: false, error: 'bad-person' });
    expect(await personal.share(ann, chat, bob.id, undefined)).toBeNull();
    // Обычные пути личный файл не открывают.
    expect(await things.share(ann, file.id, bob.id)).toEqual({ ok: false, error: 'forbidden' });
    expect(await things.update(ann, file.id, { visibility: 'public' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await row()).toEqual(FRESH);
    // Файл, созданный агентом в личном чате, вопроса не ждёт: им делятся сразу.
    await admin.query(`UPDATE "file" SET "source" = 'agent', "originAnswer" = NULL WHERE "id" = $1`, [file.id]);
    await shareWith(bob);
    expect(await opens(bob)).toBe(NAME);
  });

  it('открытый файл: дальше делятся обычным путём; «публичным» и «личным» обычной правкой он не становится; возвращает только автор', async () => {
    await shareWith(bob);
    await good(things.share(ann, file.id, kim.id));
    expect(await opens(kim)).toBe(NAME);
    for (const visibility of ['public', 'personal']) expect(await things.update(ann, file.id, { visibility })).toEqual({ ok: false, error: 'forbidden' });
    expect((await good(properties.get(ann, file.id))).can).toMatchObject({ share: true, visibility: true });
    expect((await good(properties.get(master, file.id))).can).toMatchObject({ visibility: false });
    expect([await personal.handles(ann, file.id, 'personal'), await personal.handles(ann, file.id, 'hidden'), await personal.handles(kim, file.id, 'personal')]).toEqual([true, false, true]);
    for (const who of [master, bob]) expect(await personal.setVisibility(who, file.id, 'personal', undefined)).toEqual({ ok: false, error: 'forbidden' });
    expect(await opens(bob)).toBe(NAME);
  });

  it('возврат: закрыт всем, имя снова шифротекстом; выданное поимённо спит и видно в следующем предупреждении, выданное по запросу снято', async () => {
    await shareWith(bob);
    await admin.query(`INSERT INTO "access_request" ("thingId", "requesterId", "title", "state", "decidedAt", "decidedById") VALUES ($1, $2, $3, 'granted', now(), $4)`, [file.id, kim.id, NAME, ann.id]);
    await admin.query(`INSERT INTO "thing_access" ("thingId", "userId", "grantedById", "requestId") SELECT "thingId", "requesterId", $2, "id" FROM "access_request" WHERE "thingId" = $1`, [file.id, ann.id]);
    expect(await opens(kim)).toBe(NAME);
    journal.records.length = 0;
    const back = done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    expect(back).toMatchObject({ change: 'narrower', before: { master: true, people: 2 }, after: { master: false, people: 0 } });
    expect(await row()).toEqual(CLOSED);
    expect([await opens(ann), await opens(bob), await opens(kim), await opens(master)]).toEqual([NAME, 'not-found', 'not-found', 'not-found']);
    expect((await admin.query('SELECT "title" FROM "access_request" WHERE "thingId" = $1', [file.id])).rows).toEqual([{ title: SEALED_FILE_NAME }]);
    expect(journal.records.at(-1)).toEqual({ action: 'file.made-personal', person: { id: ann.id, label: ann.email }, object: { type: 'thing', id: file.id }, change: { visibility: { before: 'hidden', after: 'personal' }, accesses: { before: 1, after: 0 } } });
    expect(JSON.stringify(journal.records)).not.toContain('анализы');
    expect(await requests.grantsOf(ann, file.id)).toEqual({ ok: true, value: [] });
    // Круг в новом предупреждении: названный и тот, кому выдавали раньше.
    expect(asked(await personal.share(ann, file.id, kim.id, undefined)).named).toEqual([bob, kim]);
    await shareWith(kim);
    expect([await opens(bob), await opens(kim)]).toEqual([NAME, NAME]);
  });

  it('забрали у последнего — предлагается вернуть «личное»; до ответа файл открыт Мастеру (Т16.65)', async () => {
    await shareWith(bob);
    await good(things.share(ann, file.id, kim.id));
    expect(await good(things.unshare(ann, file.id, kim.id))).toEqual({ offerPersonal: false });
    expect(await good(things.unshare(ann, file.id, bob.id))).toEqual({ offerPersonal: true });
    expect([await opens(bob), await opens(master)]).toEqual(['not-found', NAME]);
  });

  it('круг изменился, пока человек читал, — подтверждение не подходит', async () => {
    const { confirm } = asked(await personal.share(ann, file.id, bob.id, undefined));
    const [category] = (await admin.query<{ id: string }>(`INSERT INTO "category" ("name") VALUES ('Здоровье') RETURNING "id"`)).rows;
    const role = await good(roles.createRole(master, { name: 'Врачи' }));
    await good(roles.setRoleAccess(master, role.id, { categoryIds: [category?.id ?? ''] }));
    await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [file.id, category?.id]);
    const again = asked(await personal.share(ann, file.id, bob.id, confirm));
    expect(again.seenAfter.roles.map((r) => r.name)).toContain('Врачи');
    expect([again.confirm === confirm, await row()]).toEqual([false, FRESH]);
    done(await personal.share(ann, file.id, bob.id, again.confirm));
  });

  it('журнал не записался — не изменилось ничего', async () => {
    const { confirm } = asked(await personal.share(ann, file.id, bob.id, undefined));
    journal.down = true;
    await expect(personal.share(ann, file.id, bob.id, confirm)).rejects.toThrow();
    journal.down = false;
    expect([await row(), await opens(bob)]).toEqual([FRESH, 'not-found']);
    await shareWith(bob);
    journal.down = true;
    await expect(personal.setVisibility(ann, file.id, 'personal', undefined)).rejects.toThrow();
    journal.down = false;
    expect([await row(), await opens(bob)]).toEqual([OPENED, NAME]);
  });

  it('«публичное» — с подтверждением: название видят все и могут попросить доступ, содержимое закрыто; после «личного» не видно и названия (Т16.69)', async () => {
    await shareWith(bob);
    journal.records.length = 0;
    const notice = asked(await personal.setVisibility(ann, file.id, 'public', undefined));
    expect(notice).toMatchObject({ visibility: 'public', titleForAll: true, named: [bob], seenAfter: { master: true, people: 1, title: true, everyone: false } });
    const titleFor = async (who: Person): Promise<string | null> => (await things.list(who, 'анализы')).find((t) => t.id === file.id)?.title ?? null;
    const inBase = async (who: Person): Promise<number> => (await good(base.search(who.id, { q: 'анализы' }))).items.filter((i) => i.kind !== 'message' && i.id === file.id).length;
    expect([await titleFor(kim), await inBase(kim), (await row())?.visibility, journal.records]).toEqual([null, 0, 'hidden', []]);
    for (const who of [bob, master]) expect(await personal.setVisibility(who, file.id, 'public', notice.confirm)).toEqual({ ok: false, error: 'forbidden' });

    done(await personal.setVisibility(ann, file.id, 'public', notice.confirm));
    expect(journal.records).toEqual([{ action: 'file.shared', person: { id: ann.id, label: ann.email }, object: { type: 'thing', id: file.id }, change: { visibility: { before: 'hidden', after: 'public' } } }]);
    expect([await titleFor(kim), await inBase(kim), await inBase(ann), await opens(kim), await opens(bob)]).toEqual([NAME, 1, 1, 'forbidden', NAME]);
    expect((await files.text(kim, file.id)).ok).toBe(false);
    expect((await good(properties.get(ann, file.id))).seen).toMatchObject({ title: true, everyone: false });
    expect((await requests.create(kim, file.id)).ok).toBe(true);
    // Забрали у последнего — «личное» предлагается и у «публичного».
    expect(await good(things.unshare(ann, file.id, bob.id))).toEqual({ offerPersonal: true });

    done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    expect([await titleFor(kim), await inBase(kim), await opens(kim), await opens(master), await opens(ann)]).toEqual([null, 0, 'not-found', 'not-found', NAME]);
    expect((await requests.create(kim, file.id)).ok).toBe(false);
    expect(await row()).toEqual(CLOSED);
    // Поделились снова — файл опять «скрытый».
    await shareWith(bob);
    expect([(await row())?.visibility, await titleFor(kim)]).toEqual(['hidden', null]);
  });

  const titleFor = async (who: Person, id = file.id, q = 'анализы'): Promise<string | null> => (await things.list(who, q)).find((t) => t.id === id)?.title ?? null;
  async function publish(id = file.id): Promise<void> {
    const { confirm } = asked(await personal.setVisibility(ann, id, 'public', undefined));
    done(await personal.setVisibility(ann, id, 'public', confirm));
  }
  const TITLED = { ...CLOSED, title: NAME, visibility: 'public' };

  it('«публичное» сразу у личного, без «поделиться»: одно подтверждение, название — всем, содержимое — только автору (Т16.69)', async () => {
    // Обычной правкой нельзя, как и было; чужому и Мастеру личный файл не виден вовсе.
    expect(await things.update(ann, file.id, { visibility: 'public' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await Promise.all([ann, bob, master].map((who) => personal.handles(who, file.id, 'public')))).toEqual([true, false, false]);
    for (const who of [bob, master]) expect(await personal.setVisibility(who, file.id, 'public', undefined)).toBeNull();
    const notice = asked(await personal.setVisibility(ann, file.id, 'public', undefined));
    expect(notice).toMatchObject({ visibility: 'public', titleForAll: true, named: [], seenAfter: { master: false, roles: [], people: 0, title: true, everyone: false } });
    // Подтверждение «поделиться» сюда не подходит: там файл открывают, а название видят не все.
    const { confirm: other } = asked(await personal.share(ann, file.id, bob.id, undefined));
    for (const wrong of [undefined, other, 1]) asked(await personal.setVisibility(ann, file.id, 'public', wrong));
    expect([await row(), await titleFor(kim), journal.records]).toEqual([FRESH, null, []]);
    journal.down = true;
    await expect(personal.setVisibility(ann, file.id, 'public', notice.confirm)).rejects.toThrow();
    journal.down = false;
    expect(await row()).toEqual(FRESH);

    expect(done(await personal.setVisibility(ann, file.id, 'public', notice.confirm))).toMatchObject({ change: 'wider', before: { master: false, title: false }, after: { master: false, title: true } });
    expect(await row()).toEqual(TITLED);
    expect(journal.records).toEqual([{ action: 'file.shared', person: { id: ann.id, label: ann.email }, object: { type: 'thing', id: file.id }, change: { visibility: { before: 'personal', after: 'public' } } }]);
    expect((await good(properties.get(ann, file.id)))).toMatchObject({ seen: { master: false, title: true }, can: { visibility: true, share: true }, visibility: { value: 'public', from: 'own' } });
    expect(await good(files.get(ann, file.id))).toMatchObject({ name: NAME, personal: true, canMakePersonal: true, titleForAll: true });
    expect(await personal.handles(ann, file.id, 'public')).toBe(false);
    // Автор находит его по имени и по словам внутри один раз.
    expect((await things.list(ann, 'анализы')).filter((t) => t.id === file.id)).toHaveLength(1);
    for (const q of ['анализы', 'гемоглобин']) expect((await good(base.search(ann.id, { q }))).items.filter((i) => i.kind !== 'message' && i.id === file.id)).toHaveLength(1);
    // Обычная правка вида «личное» и «скрытое» не ставит: путь один.
    for (const visibility of ['personal', 'hidden']) expect(await things.update(ann, file.id, { visibility })).toEqual({ ok: false, error: 'forbidden' });
    // Новое имя видят все.
    await good(things.update(ann, file.id, { title: 'анализы май.txt' }));
    expect([await titleFor(kim), await opens(ann)]).toEqual(['анализы май.txt', 'анализы май.txt']);

    expect(done(await personal.setVisibility(ann, file.id, 'personal', undefined))).toMatchObject({ change: 'narrower', before: { title: true }, after: { title: false } });
    expect([await row(), await titleFor(kim), await opens(kim), await opens(ann)]).toEqual([CLOSED, null, 'not-found', 'анализы май.txt']);
  });

  it('«публичное» без «поделиться», четыре читателя: содержимое — автору; просьба приходит только ему, и принимает её только он (Т11.34, Т16.69)', async () => {
    // Боб — роль с правом на категорию файла, Ким — посторонний.
    const [category] = (await admin.query<{ id: string }>(`INSERT INTO "category" ("name") VALUES ('Отдел') RETURNING "id"`)).rows;
    const role = await good(roles.createRole(master, { name: 'Отдел' }));
    await admin.query('UPDATE "role" SET "canAssignCategories" = true WHERE "id" = $1', [role.id]);
    await good(roles.setRoleAccess(master, role.id, { categoryIds: [category?.id ?? ''] }));
    const old = (await admin.query<{ roleId: string }>('SELECT "roleId" FROM "person_role" WHERE "userId" = $1', [bob.id])).rows[0]?.roleId ?? null;
    await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2) ON CONFLICT ("userId") DO UPDATE SET "roleId" = $2', [bob.id, role.id]);
    try {
      await admin.query('INSERT INTO "thing_category" ("thingId", "categoryId") VALUES ($1, $2)', [file.id, category?.id]);
      await publish();
      const all = [ann, master, bob, kim];
      expect(await Promise.all(all.map((who) => titleFor(who)))).toEqual([NAME, NAME, NAME, NAME]);
      expect(await Promise.all(all.map((who) => opens(who)))).toEqual([NAME, 'forbidden', 'forbidden', 'forbidden']);
      expect(await Promise.all(all.map(async (who) => (await files.text(who, file.id)).ok))).toEqual([true, false, false, false]);
      expect(await Promise.all(all.map((who) => things.canOpen(who.id, file.id)))).toEqual([true, false, false, false]);

      const told = async (): Promise<string[]> => (await admin.query<{ to: string }>(`SELECT "recipientId" AS "to" FROM "notification" WHERE "code" = 'access.requested'`)).rows.map((x) => x.to);
      const were = await told();
      const { request } = await good(requests.create(kim, file.id));
      expect((await told()).sort()).toEqual([...were, ann.id].sort());
      const listed = async (who: Person): Promise<boolean> => (await good(requests.list(who))).requests.some((r) => r.id === request.id);
      expect(await Promise.all(all.map(listed))).toEqual([true, false, false, false]);
      for (const who of [master, bob]) {
        for (const answer of ['granted', 'denied'] as const) expect(await requests.answer(who, request.id, answer)).toEqual({ ok: false, error: 'not-found' });
        expect(await personal.grant(who, request.id, undefined)).toBeNull();
        expect((await things.share(who, file.id, kim.id)).ok).toBe(false);
      }
      // И автор — не мимо подтверждения, где названы и человек, и Мастер.
      expect(await requests.answer(ann, request.id, 'granted')).toEqual({ ok: false, error: 'forbidden' });
      const notice = asked(await personal.grant(ann, request.id, undefined));
      expect(notice).toMatchObject({ visibility: 'public', titleForAll: true, named: [kim], seenAfter: { master: true, people: 1, title: true } });
      expect(notice.seenAfter.roles.map((r) => r.name)).toEqual(['Отдел']);
      expect((await good(requests.get(kim, request.id))).state).toBe('open');
      done(await personal.grant(ann, request.id, notice.confirm));
      expect(await good(requests.get(kim, request.id))).toMatchObject({ state: 'granted', decidedBy: { id: ann.id } });
      expect(await row()).toEqual({ ...OPENED, visibility: 'public' });
      expect(await Promise.all(all.map((who) => opens(who)))).toEqual([NAME, NAME, NAME, NAME]);
      expect(await personal.grant(ann, request.id, notice.confirm)).toBeNull();
      // Вернули «личное»: выданное по запросу снято, название закрыто.
      done(await personal.setVisibility(ann, file.id, 'personal', undefined));
      expect(await Promise.all(all.map((who) => opens(who)))).toEqual([NAME, 'not-found', 'not-found', 'not-found']);
      expect((await admin.query('SELECT 1 FROM "thing_access" WHERE "thingId" = $1', [file.id])).rows).toEqual([]);
    } finally {
      await admin.query('DELETE FROM "person_role" WHERE "userId" = $1', [bob.id]);
      if (old !== null) await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2)', [bob.id, old]);
    }
  });

  it('отказать на просьбу автор может сразу; доступ, выданный поимённо раньше, от «публичного» не просыпается', async () => {
    await shareWith(bob);
    done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    await publish();
    expect([await opens(bob), await opens(master)]).toEqual(['forbidden', 'forbidden']);
    const { request } = await good(requests.create(kim, file.id));
    expect((await good(requests.answer(ann, request.id, 'denied'))).state).toBe('denied');
    expect(await good(files.get(ann, file.id))).toMatchObject({ titleForAll: true });
    // «Поделиться» с Ким будит и Боба: он назван в предупреждении.
    const notice = asked(await personal.share(ann, file.id, kim.id, undefined));
    expect(notice.named).toEqual([bob, kim]);
    done(await personal.share(ann, file.id, kim.id, notice.confirm));
    expect([await opens(bob), await opens(kim), await opens(master), (await row())?.visibility]).toEqual([NAME, NAME, NAME, 'public']);
    expect((await Promise.all([ann, bob, master].map(async (who) => (await good(files.get(who, file.id))).titleForAll)))).toEqual([true, false, false]);
    done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    expect((await good(files.get(ann, file.id))).titleForAll).toBe(false);
  });

  it('«публичное» у личного: без ответа «личное или рабочее» — сначала ответ; имя файла на проверке и пойманного чужим не видно', async () => {
    const waiting = await upload(chat, null);
    expect(await personal.setVisibility(ann, waiting.id, 'public', undefined)).toEqual({ ok: false, error: 'origin-unanswered' });
    await publish();
    for (const state of ['checking', 'quarantined']) {
      await admin.query('UPDATE "file" SET "state" = $2 WHERE "id" = $1', [file.id, state]);
      expect(await Promise.all([kim, master].map((who) => titleFor(who)))).toEqual([null, null]);
      expect((await requests.create(kim, file.id)).ok).toBe(false);
    }
  });

  it('в открытом чате «публичный» личный файл и ответ по нему остаются закрыты читателю; строка о нём тоже закрывает', async () => {
    const read = await answer(chat, 'read', [`thing:${file.id}`]);
    expect(read).not.toBe('');
    await openChat(chat, bob);
    const before = await shutTo(bob, chat);
    await publish();
    expect([before, await shutTo(bob, chat)]).toEqual([[1], [1]]);
    expect(await opens(bob)).toBe('forbidden');
  });

  describe('журнал: название личного по происхождению не пишется, и пока оно открыто другим (5.40)', () => {
    const NEW = 'кровь.txt';
    const written = (id: string): [string, unknown][] => journal.records.filter((r) => r.object?.id === id).map((r) => [r.action, r.change]);
    const nameless = (): void => {
      const all = JSON.stringify(journal.records);
      for (const name of [NAME, NEW, 'Здоровье', 'Развод']) expect(all).not.toContain(name);
    };
    /** Скачать байты, прочитать текст, переименовать, вернуть «личное», удалить. */
    async function wholeLife(reader: Person): Promise<void> {
      await files.recordDownload(reader, (await good(files.access(reader, file.id))).file);
      await good(files.text(reader, file.id));
      await good(things.update(ann, file.id, { title: NEW }));
      done(await personal.setVisibility(ann, file.id, 'personal', undefined));
      await good(files.remove(ann, file.id));
    }

    it('файлом поделились: скачан, прочитан, переименован, возвращён и удалён — имён в журнале нет', async () => {
      await shareWith(bob);
      await wholeLife(bob);
      nameless();
      const facts = { mime: { after: 'text/plain' }, sizeBytes: { after: 12 } };
      expect(written(file.id).filter(([a]) => ['file.downloaded', 'thing.changed', 'file.deleted'].includes(a))).toEqual([
        ['file.downloaded', facts],
        ['file.downloaded', facts],
        ['thing.changed', { title: { after: 'replaced' } }],
        ['file.deleted', facts],
      ]);
    });

    it('открытый файл удалён, не возвращаясь к «личному», — имени в записи нет', async () => {
      await shareWith(bob);
      await good(files.remove(ann, file.id));
      expect(written(file.id).at(-1)).toEqual(['file.deleted', { mime: { after: 'text/plain' }, sizeBytes: { after: 12 } }]);
      nameless();
    });

    it('название показано всем: переименовать, скачать, вернуть, удалить — имён в журнале нет', async () => {
      const { confirm } = asked(await personal.setVisibility(ann, file.id, 'public', undefined));
      done(await personal.setVisibility(ann, file.id, 'public', confirm));
      expect((await row())?.title).toBe(NAME);
      await wholeLife(ann);
      expect(written(file.id)).toContainEqual(['thing.changed', { title: { after: 'replaced' } }]);
      nameless();
    });

    it('проверка поймала файл, которым уже поделились, — имени в записи нет', async () => {
      await shareWith(bob);
      await admin.query('UPDATE "file" SET "checkedAt" = NULL WHERE "id" = $1', [file.id]);
      expect(await files.block(file.id, 'virus', 'Test.Signature')).toBe(true);
      const blocked = written(file.id).find(([a]) => a === 'file.blocked');
      expect(blocked?.[1]).toMatchObject({ threat: { after: 'virus' }, mime: { after: 'text/plain' } });
      nameless();
    });

    it('открытый личный чат переименован и возвращён — в журнале «заменено», названий нет', async () => {
      await openChat(chat, bob);
      await good(things.update(ann, chat, { title: 'Развод' }));
      expect((await good(chats.getChat(bob, chat))).title).toBe('Развод');
      expect((await personalChats.setVisibility(ann, chat, 'personal', undefined))?.ok).toBe(true);
      expect(written(chat)).toContainEqual(['thing.changed', { title: { after: 'replaced' } }]);
      nameless();
    });

    it('то же название у открытого — менять нечего, записи нет', async () => {
      await shareWith(bob);
      journal.records.length = 0;
      await good(things.update(ann, file.id, { title: NAME }));
      expect(journal.records).toEqual([]);
    });

    it('рабочие вещи: файл рабочего чата, файл с ответом «рабочее» и чат — записи с названиями прежние', async () => {
      const work = await newChat(false);
      const t = await good(files.beginUpload(ann, work, 'смета.txt'));
      const plain = await good(files.register(ann, t, { sizeBytes: 12, mime: 'text/plain' }));
      await files.pass(plain.id);
      const answered = await upload(chat, 'work', 'счёт.txt');
      const facts = { mime: { after: 'text/plain' }, sizeBytes: { after: 12 } };
      for (const [id, was] of [[plain.id, 'смета.txt'], [answered.id, 'счёт.txt']] as const) {
        journal.records.length = 0;
        await files.recordDownload(ann, (await good(files.access(ann, id))).file);
        await good(things.update(ann, id, { title: `новая ${was}` }));
        await good(files.remove(ann, id));
        expect(written(id)).toEqual([
          ['file.downloaded', { ...facts, title: { after: was } }],
          ['thing.changed', { title: { before: was, after: `новая ${was}` } }],
          ['file.deleted', { ...facts, title: { after: `новая ${was}` } }],
        ]);
      }
      journal.records.length = 0;
      await good(things.update(ann, work, { title: 'Планёрка' }));
      expect(written(work)).toEqual([['thing.changed', { title: { before: 'Здоровье', after: 'Планёрка' } }]]);
    });
  });

  it('переименовать открытый: новое имя видят все, после возврата оно закрыто', async () => {
    await shareWith(bob);
    journal.records.length = 0;
    await good(things.update(ann, file.id, { title: 'кровь.txt' }));
    expect([await opens(ann), await opens(bob), (await row())?.title]).toEqual(['кровь.txt', 'кровь.txt', 'кровь.txt']);
    expect(journal.records.at(-1)?.change).toEqual({ title: { after: 'replaced' } });
    done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    expect([await opens(ann), await row()]).toEqual(['кровь.txt', CLOSED]);
    await shareWith(bob);
    expect(await opens(bob)).toBe('кровь.txt');
  });

  it('чат открыт троим, файлом поделились с одним: остальным файл и ответы по нему закрыты, на месте отметка (Т05.32)', async () => {
    const id = await newChat();
    const f = await upload(id);
    await answer(id, 'read', [`file:${f.id}`]);
    for (const who of [bob, kim]) await openChat(id, who);
    expect([await shutTo(bob, id), await shutTo(kim, id), await shutTo(master, id)]).toEqual([[1], [1], [1]]);
    await shareWith(bob, f.id);
    expect([await opens(bob, f.id), await opens(kim, f.id), await opens(master, f.id)]).toEqual([NAME, 'not-found', NAME]);
    expect([(await files.statesFor(bob, [f.id])).size, (await files.statesFor(kim, [f.id])).size, await files.personalOf([f.id])]).toEqual([1, 0, new Set([f.id])]);
    // Ответ открыт тому, кому открыт файл; у остальных он на месте, но закрыт — не исчезает, как ответ по «скрытой» вещи.
    expect([await shutTo(bob, id), await shutTo(kim, id), await shutTo(master, id), await shutTo(ann, id)]).toEqual([[], [1], [], []]);
    done(await personal.setVisibility(ann, f.id, 'personal', undefined));
    expect([await shutTo(bob, id), await shutTo(kim, id), await shutTo(master, id), await shutTo(ann, id)]).toEqual([[1], [1], [1], []]);
  });

  it('строка памяти об открытом файле при «строго» закрывает ответ тем, кто файла не открывает', async () => {
    const id = await newChat();
    await answer(id, 'line', [`file:${file.id}`]);
    await shareWith(bob);
    await openChat(id, bob, 'any');
    await openChat(id, kim);
    expect([await shutTo(bob, id), await shutTo(kim, id)]).toEqual([[], [1]]);
  });

  it('общий чат: ответ модели автора по открытому файлу видит только тот, кому открыт файл', async () => {
    const id = await newChat(false);
    for (const who of [bob, kim]) await good(things.share(ann, id, who.id));
    await shareWith(bob);
    expect((await memory.openFile({ actor: ann, agentId: (await chats.defaultAgent(ann)).id, chatId: id }, file.id))?.key).toHaveLength(32);
    await answer(id, 'read', [`file:${file.id}`]);
    expect([await shutTo(bob, id), await shutTo(kim, id)]).toEqual([[], [1]]);
  });

  it('поиск: по имени находят коллега и Мастер, по словам внутри — только автор и один раз; посторонний не находит', async () => {
    const found = async (who: Person, q: string): Promise<number> => (await good(base.search(who.id, { q }))).items.filter((i) => i.kind !== 'message' && i.id === file.id).length;
    const all = async (q: string) => [await found(ann, q), await found(bob, q), await found(master, q), await found(kim, q)];
    expect([await all('анализы'), await all('гемоглобин')]).toEqual([[1, 0, 0, 0], [1, 0, 0, 0]]);
    await shareWith(bob);
    expect([await all('анализы'), await all('гемоглобин')]).toEqual([[1, 1, 1, 0], [1, 0, 0, 0]]);
    const listed = async (who: Person) => (await things.list(who, 'анализы')).filter((t) => t.id === file.id).map((t) => t.title);
    expect([await listed(ann), await listed(bob), await listed(master), await listed(kim)]).toEqual([[NAME], [NAME], [NAME], []]);
    expect((await good(base.card(bob.id, file.id))).title).toBe(NAME);
    done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    expect([await all('анализы'), await all('гемоглобин')]).toEqual([[1, 0, 0, 0], [1, 0, 0, 0]]);
  });

  it('модель коллеги читает открытый файл ключом автора и называет его по имени', async () => {
    const reader = { actor: bob, agentId: (await chats.defaultAgent(bob)).id, chatId: await newChat(true, bob) };
    expect(await memory.openFile(reader, file.id)).toBeNull();
    await shareWith(bob);
    const got = await memory.openFile(reader, file.id);
    expect(got?.key?.equals((await good(files.access(ann, file.id))).key as Buffer)).toBe(true);
    const text = await memory.openFileText(reader, file.id);
    expect(await text?.read(0, 1000)).toBe(TEXT);
    expect(await agentBase.thing({ ...reader, messageId: await answer(reader.chatId, 'line', [], bob) }, file.id)).toMatchObject({ title: NAME, text: TEXT, personal: false });
    // Файл того же чата: пока чат Бобу закрыт — ничего, открыт — тоже ключом автора.
    expect([await files.modelText(ann, chat, file.id), await files.modelText(bob, chat, file.id)]).toEqual([TEXT, null]);
    await openChat(chat, bob);
    expect(await files.modelText(bob, chat, file.id)).toBe(TEXT);
    expect((await files.ofChat(bob, chat, [file.id])).get(file.id)?.key?.equals(got?.key as Buffer)).toBe(true);
    expect((await files.textInfo(bob, chat, [file.id])).get(file.id)?.chars).toBe(TEXT.length);
  });

  it('план задачи: материал с открытым файлом видит тот, кому открыт файл; остальным и после возврата он закрыт', async () => {
    const said = await good(chats.appendMessage(ann, chat, { role: 'person', parts: [{ type: 'text', text: 'прочитай' }] }));
    const answerId = await answer(chat, 'line', []);
    const plan = { answerId, messageId: said.id, seen: new Map(), reading: { read: new Map(), unreadable: new Set<string>() }, changes: [{ op: 'open', aim: 'a', deliverable: 'b', materials: [{ file: file.id, scope: 'весь' }] }] };
    expect(await tasks.change(ann, chat, plan)).toMatchObject({ ok: true });
    await shareWith(bob);
    for (const who of [bob, kim]) await openChat(chat, who);
    const seen = async (who: Person) => {
      const r = await tasks.view(who, chat);
      return r.ok ? r.value.tasks[0]?.given.materials[0] : r.error;
    };
    for (const who of [ann, bob, master]) expect(await seen(who)).toMatchObject({ closed: false, name: NAME });
    expect(await seen(kim)).toEqual({ closed: true });
    done(await personal.setVisibility(ann, file.id, 'personal', undefined));
    expect(await seen(ann)).toMatchObject({ closed: false, name: NAME });
    for (const who of [bob, kim, master]) expect(await seen(who)).toEqual({ closed: true });
  });

  it('хранилище заперто: предупреждение видно, открыть и прочитать нельзя никому, вернуть «личное» можно', async () => {
    const other = await upload(chat);
    await shareWith(bob);
    const { confirm } = asked(await personal.share(ann, other.id, bob.id, undefined));
    docker('restart', container);
    await waitKeys();
    try {
      expect(asked(await personal.share(ann, other.id, bob.id, undefined)).confirm).toBe(confirm);
      await expect(personal.share(ann, other.id, bob.id, confirm)).rejects.toBeInstanceOf(PersonalClosedError);
      const open = asked(await personal.setVisibility(ann, other.id, 'public', undefined));
      await expect(personal.setVisibility(ann, other.id, 'public', open.confirm)).rejects.toBeInstanceOf(PersonalClosedError);
      for (const who of [ann, bob, master]) await expect(files.access(who, file.id)).rejects.toBeInstanceOf(PersonalClosedError);
      expect((await good(files.get(bob, file.id))).name).toBe(NAME);
      done(await personal.setVisibility(ann, file.id, 'personal', undefined));
      expect(await files.get(bob, file.id)).toEqual({ ok: false, error: 'not-found' });
    } finally {
      expect((await keys.open(code, master)).ok).toBe(true);
    }
    expect((await row(other.id))?.personalOrigin).toBe(true);
  }, 60_000);
});
