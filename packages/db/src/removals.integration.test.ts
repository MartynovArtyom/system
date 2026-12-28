// Список стёртого и снятых прав (карточка 7.11, #652; Т01.23) на настоящем PostgreSQL: что пишет сама база при любом действии, перенос
// в базу журнала и сторож: ни таблицы, ни столбца без решения, попадают ли они в список.
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { noteRemoval, openDatabase, removalHash, type Database, type OpenedJournal, type Removal, type Removals } from './index.js';

const url = process.env['TEST_DATABASE_URL'] ?? '';
if (url === '' && process.env['CI']) {
  throw new Error('TEST_DATABASE_URL не задан: в CI интеграционные тесты базы обязаны идти на настоящем PostgreSQL');
}

const OWN_DB = 'system_removals_test';
const OWN_JOURNAL = 'system_removals_journal_test';
const OWN_ROLE = 'system_removals_test_app';
const urlOf = (database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

/** Таблицы, строки которых в список не попадают, и почему подъём из копии ими ничего не откроет и не вернёт. */
const NOT_LISTED: Readonly<Record<string, string>> = {
  removal: 'сам список',
  pgmigrations: 'отметки миграций',
  queue_migration: 'отметки миграций',
  job_checkpoint: 'ход заданий',
  backup_last: 'итог копии',
  personal_key_notice: 'отметка о письме',
  thing_subtype: 'общий список подтипов',
  installation_appearance: 'оформление',
  user_language: 'своя настройка вида',
  user_tiles: 'своя настройка вида',
  llm_price: 'общая таблица цен',
  llm_spend: 'учёт расхода: строки только добавляются',
  llm_spend_open: 'расход идущего ответа',
  session: 'после подъёма стираются все',
  verification: 'после подъёма стираются все',
  access_request: 'сам запрос ничего не открывает: доступ даёт строка thing_access',
  agent_proposal: 'предложение живёт сутки и само ничего не открывает',
  agent_source: 'опора: только закрывает',
  chat_answer: 'опора ответа: пишется, пока он пишется, и только закрывает',
  chat_answer_source: 'опора ответа: только закрывает',
  chat_source: 'опора: только закрывает',
  answer_skill: 'что взял ответ: исчезает только вместе с сообщением',
  chat_code_run: 'исчезает только вместе с сообщением',
  chat_task: 'исчезает только вместе с чатом',
  chat_summary: 'пересказ исчезает вместе с чатом; стёртое из него сообщение — дело применения списка',
  chat_read: 'что прочитано',
  chat_person_skill: 'свой выбор скиллов, прав не даёт',
  person_skill: 'свой выбор скиллов, прав не даёт',
  skill_seen: 'что прочитано',
  file_text: 'текст файла: Система достаёт его заново, исчезает вместе с файлом',
  notification: 'ссылка на сообщение: прав не даёт',
  login_closed: 'подъём сам закрывает вход каждому, чей вход сменился после копии (closeLogins)',
  login_kept: 'отложенные способы входа: обычный вход их не читает',
  personal_seal: 'ссылка погасила прежние пароль и привязки, они в списке: подъём закроет вход, а новая ссылка — личное',
};

/** Столбцы таблиц со списком, которые в него не попадают, и почему. */
const NOT_NOTED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  thing: { kind: 'не меняется', title: 'имя: закрывает его personalOrigin', type: 'вид для поиска', subtype: 'вид для поиска', projectId: 'прав не даёт', createdAt: 'не меняется', system: 'не меняется' },
  thing_access: { grantedAt: 'когда дали', requestId: 'по какому запросу', grantedById: 'кто дал' },
  agent: { ownerId: 'не меняется', connectionId: 'доступ к ключу — llm_share', model: 'выбор модели', isDefault: 'не меняется', createdAt: 'не меняется', promptSealed: 'текст', system: 'не меняется', sourcesKnown: 'не меняется' },
  file: {
    chatId: 'доступ — у вещи', source: 'не меняется', sizeBytes: 'не меняется', mime: 'не меняется', sealedKey: 'ключ: уходит с файлом', nameSealed: 'имя', formatVersion: 'не меняется',
    checkedAt: 'когда проверен', threat: 'следует за state', threatName: 'следует за state', typedAt: 'вид для поиска', plainKey: 'ключ: уходит с файлом', answerId: 'доступ — у вещи',
  },
  skill: { text: 'текст', whenToUse: 'текст', signs: 'содержимое, прав не даёт', revision: 'номер правки', updatedAt: 'когда правили' },
  skill_version: { title: 'текст', text: 'текст', whenToUse: 'текст', signs: 'содержимое, прав не даёт', authorId: 'не меняется', createdAt: 'не меняется', restoredFrom: 'не меняется' },
  chat: { agentId: 'не меняется', connectionId: 'доступ к ключу — llm_share', model: 'выбор модели', titleSealed: 'имя', createdAt: 'не меняется', lastMessageAt: 'порядок в списке', sourcesTo: 'опора: только закрывает', archivedAt: 'архив прав не меняет' },
  chat_message: {
    seq: 'не меняется', role: 'не меняется', authorId: 'не меняется', status: 'ход ответа', errorReason: 'ход ответа', connectionId: 'учёт', provider: 'учёт', model: 'учёт',
    inputUnits: 'учёт', outputUnits: 'учёт', usageExtra: 'учёт', formatVersion: 'не меняется', sealed: 'текст', parts: 'текст', createdAt: 'не меняется', updatedAt: 'ход ответа', event: 'не меняется',
    outcome: 'ход ответа', replacedBy: 'прежний вариант виден так же', edited: 'пометка', continued: 'пометка',
  },
  chat_answer_opened: { openedAt: 'когда раскрыли' },
  chat_waiting: { seq: 'порядок', chars: 'длина', formatVersion: 'не меняется', sealed: 'текст', parts: 'текст', aboutId: 'не меняется', problem: 'почему стоит', createdAt: 'не меняется' },
  category: { name: 'имя', createdAt: 'не меняется', authorId: 'не меняется' },
  category_grant: { grantedBy: 'кто дал', grantedAt: 'когда дали' },
  role: { name: 'имя', createdAt: 'не меняется', builtin: 'не меняется' },
  user: { name: 'имя', emailVerified: 'прав не даёт', image: 'картинка', createdAt: 'не меняется', updatedAt: 'когда правили' },
  installation: { single: 'не меняется', installedAt: 'не меняется' },
  invitation: { email: 'не меняется', tokenHash: 'не меняется', invitedBy: 'не меняется', createdAt: 'не меняется' },
  account: { accessToken: 'Система его не хранит', refreshToken: 'Система его не хранит', idToken: 'Система его не хранит', accessTokenExpiresAt: 'срок', refreshTokenExpiresAt: 'срок', scope: 'прав в Системе не даёт', createdAt: 'не меняется', updatedAt: 'когда правили' },
  recovery_code: { createdAt: 'когда выдан' },
  user_totp: { lastStep: 'какой код уже введён' },
  login_settings: { single: 'не меняется', updatedAt: 'когда правили' },
  agent_memory_setting: { updatedAt: 'когда правили' },
  system_secret: { id: 'не меняется', createdAt: 'не меняется' },
  mail_settings: { single: 'не меняется', updatedAt: 'когда правили' },
  backup_target: { updated_at: 'когда правили' },
  backup_keep: { updated_at: 'когда правили' },
  repository: {
    keyLast4: 'следует за ключом', keyExpiresAt: 'срок', oldKind: 'следует за ключом', public: 'вид репозитория', state: 'итог проверки', missingRights: 'итог проверки', stamp: 'следует за ключом',
    createdAt: 'не меняется', updatedAt: 'когда правили',
  },
  llm_connection: { provider: 'не меняется', name: 'имя', keyLast4: 'следует за ключом', defaultModel: 'выбор модели', createdAt: 'не меняется', updatedAt: 'когда правили', role: 'выбор модели' },
  llm_share: { role: 'выбор модели', createdAt: 'не меняется', updatedAt: 'когда правили' },
};

interface Note {
  readonly kind: string;
  readonly subject: Record<string, unknown>;
  readonly state: Record<string, unknown> | null;
  readonly changed: readonly string[];
}

describe.skipIf(url === '')('список стёртого и снятых прав', { timeout: 60_000 }, () => {
  const server = new pg.Client({ connectionString: url });
  let admin: pg.Client;
  let db: Database;
  let journal: OpenedJournal;
  let removals: Removals;
  let store: pg.Client;

  const one = async (sql: string, args: unknown[] = []): Promise<string> => (await admin.query<{ id: string }>(sql, args)).rows[0]?.id ?? '';
  const person = (name: string): Promise<string> => one('INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"', [`${name}-${crypto.randomUUID()}@example.invalid`]);
  const thing = (authorId: string, kind = 'artifact'): Promise<string> =>
    one(`INSERT INTO "thing" ("kind", "title", "authorId", "type", "visibility") VALUES ($1, 'Секретна назва', $2, $1, 'hidden') RETURNING "id"`, [kind, authorId]);
  const category = (name = 'Продажі'): Promise<string> => one('INSERT INTO "category" ("name") VALUES ($1) RETURNING "id"', [`${name} ${crypto.randomUUID()}`]);
  const role = (): Promise<string> => one('INSERT INTO "role" ("name") VALUES ($1) RETURNING "id"', [`Роль ${crypto.randomUUID()}`]);
  async function chat(ownerId: string, messages = 0): Promise<string> {
    const [agentId, id] = [await thing(ownerId, 'agent'), await thing(ownerId, 'chat')];
    await admin.query('INSERT INTO "agent" ("id", "ownerId") VALUES ($1, $2)', [agentId, ownerId]);
    await admin.query('INSERT INTO "chat" ("id", "ownerId", "agentId", "personal") VALUES ($1, $2, $3, true)', [id, ownerId, agentId]);
    await admin.query(
      `INSERT INTO "chat_message" ("chatId", "seq", "role", "authorId", "status", "formatVersion", "sealed") SELECT $1, n, 'person', $2, 'done', 1, '\\x00' FROM generate_series(1, $3::int) n`,
      [id, ownerId, messages],
    );
    return id;
  }
  const seqNow = async (): Promise<string> => (await admin.query<{ n: string }>('SELECT coalesce(max("seq"), 0) AS n FROM "removal"')).rows[0]?.n ?? '0';
  /** Что записала база, пока шло действие. */
  async function noted(act: () => Promise<unknown>, q: pg.Client = admin): Promise<Note[]> {
    const from = await seqNow();
    await act();
    return (await q.query<Note>('SELECT "kind", "subject", "state", "changed" FROM "removal" WHERE "seq" > $1 ORDER BY "seq"', [from])).rows;
  }
  const own = async (): Promise<Removal[]> => removals.range(1, await removals.last());

  beforeAll(async () => {
    await server.connect();
    for (const name of [OWN_DB, OWN_JOURNAL]) await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.query(`CREATE DATABASE ${OWN_DB}`);
    db = openDatabase({ connectionString: urlOf(OWN_DB) }, { log: () => undefined });
    await db.migrate();
    journal = await db.openJournal({ database: OWN_JOURNAL, appRole: OWN_ROLE });
    removals = db.openRemovals(journal);
    admin = new pg.Client({ connectionString: urlOf(OWN_DB) });
    store = new pg.Client({ connectionString: urlOf(OWN_JOURNAL) });
    await admin.connect();
    await store.connect();
  });
  beforeEach(async () => {
    await admin.query("SELECT set_config('system.removals', '', false)");
  });
  afterAll(async () => {
    await admin?.end();
    await store?.end();
    await journal?.close();
    await db?.close();
    for (const name of [OWN_DB, OWN_JOURNAL]) await server.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await server.query(`DROP ROLE IF EXISTS ${OWN_ROLE}`);
    await server.end();
  });

  describe('сторож: решение есть о каждой таблице и о каждом столбце', () => {
    it('таблица либо со своим триггером, либо в перечне исключений; столбец — в списке либо с причиной', async () => {
      const columns = await admin.query<{ t: string; c: string }>(
        `SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' ORDER BY 1, c.ordinal_position`,
      );
      // Какие столбцы берёт триггер, видно по тексту его функции: OLD."имя" и NEW."имя".
      const watched = new Map(
        (
          await admin.query<{ t: string; body: string }>(
            `SELECT c.relname AS t, p.prosrc AS body FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_proc p ON p.oid = g.tgfoid WHERE g.tgname = 'removal_note' AND g.tgenabled = 'O'`,
          )
        ).rows.map((r) => [r.t, new Set([...r.body.matchAll(/\b(?:OLD|NEW)\.(?:"([^"]+)"|(\w+))/g)].map((m) => m[1] ?? m[2] ?? ''))]),
      );
      const unsolved: string[] = [];
      for (const { t, c } of columns.rows) {
        const taken = watched.get(t);
        if (t in NOT_LISTED) {
          if (taken) unsolved.push(`${t}: и триггер, и исключение`);
        } else if (!taken) unsolved.push(`${t}: нет ни триггера, ни исключения`);
        else if (taken.has(c) === c in (NOT_NOTED[t] ?? {})) unsolved.push(`${t}.${c}: ${taken.has(c) ? 'и в функции триггера, и в исключениях' : 'нет ни в списке, ни в исключениях'}`);
      }
      expect([...new Set(unsolved)]).toEqual([]);
      const names = new Set(columns.rows.map((r) => `${r.t}.${r.c}`));
      const stale = [
        ...Object.keys(NOT_LISTED).filter((t) => !columns.rows.some((r) => r.t === t)),
        ...Object.entries(NOT_NOTED).flatMap(([t, cs]) => Object.keys(cs).map((c) => `${t}.${c}`).filter((n) => !names.has(n))),
      ];
      expect(stale).toEqual([]);
    });

    it('у таблицы со списком запрещена очистка целиком, и родитель, вместе с которым строка исчезает молча, сам в списке', async () => {
      const r = await admin.query<{ t: string; notes: boolean; keeps: boolean; body: string }>(
        `SELECT c.relname AS t, bool_or(g.tgname = 'removal_note') AS notes, bool_or(g.tgname = 'removal_no_truncate') AS keeps, string_agg(p.prosrc, ' ') AS body
           FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_proc p ON p.oid = g.tgfoid WHERE g.tgname LIKE 'removal\\_no%' GROUP BY 1`,
      );
      const listed = new Set(r.rows.map((x) => x.t));
      expect(listed.size).toBeGreaterThan(30);
      expect(r.rows.filter((x) => !x.notes || !x.keeps)).toEqual([]);
      const parents = r.rows.flatMap((x) => [...x.body.matchAll(/SELECT 1 FROM "?(\w+)"? p WHERE/g)].map((m) => m[1] ?? ''));
      expect(parents.length).toBeGreaterThan(10);
      expect(parents.filter((p) => !listed.has(p))).toEqual([]);
      await expect(admin.query('TRUNCATE "thing_access"')).rejects.toThrow(/запрещено/);
      await expect(admin.query('TRUNCATE "removal"')).rejects.toThrow(/запрещено/);
      // Построчный запрет виден только на непустом списке.
      await noteRemoval(admin as unknown as pg.PoolClient, 'personal-key', { userId: crypto.randomUUID() }, null);
      await expect(admin.query('DELETE FROM "removal"')).rejects.toThrow(/запрещено/);
    });
  });

  describe('что пишет база', () => {
    it('доступ к вещи: дали, сняли, дали снова — последней стоит то, что действует', async () => {
      const [ann, bob] = [await person('ann'), await person('bob')];
      const id = await thing(ann);
      const give = (): Promise<unknown> => admin.query('INSERT INTO "thing_access" ("thingId", "userId", "grantedById") VALUES ($1, $2, $3)', [id, bob, ann]);
      const take = (): Promise<unknown> => admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [id]);
      const pair = { kind: 'thing_access', subject: { thingId: id, userId: bob }, changed: [] };
      expect(await noted(give)).toEqual([{ ...pair, state: {} }]);
      expect(await noted(take)).toEqual([{ ...pair, state: null }]);
      expect(await noted(give)).toEqual([{ ...pair, state: {} }]);
    });

    it('право сменилось: в списке значение, а не «дали» и «сняли»; то же самое право второй раз не пишется', async () => {
      const [ann, id] = [await person('ann'), await category()];
      const set = (assign: boolean, sub: boolean) => (): Promise<unknown> =>
        admin.query(
          `INSERT INTO "category_grant" ("categoryId", "userId", "canAssign", "canCreateSub") VALUES ($1, $2, $3, $4)
           ON CONFLICT ("categoryId", "userId") DO UPDATE SET "canAssign" = excluded."canAssign", "canCreateSub" = excluded."canCreateSub"`,
          [id, ann, assign, sub],
        );
      expect(await noted(set(true, true))).toMatchObject([{ state: { canAssign: true, canCreateSub: true } }]);
      expect(await noted(set(true, false))).toMatchObject([{ kind: 'category_grant', subject: { categoryId: id, userId: ann }, state: { canAssign: true, canCreateSub: false } }]);
      expect(await noted(set(true, false))).toEqual([]);
    });

    it('роль человека сменили на другую: прежняя снята, новая дана', async () => {
      const [ann, first, second] = [await person('ann'), await role(), await role()];
      await admin.query('INSERT INTO "person_role" ("userId", "roleId") VALUES ($1, $2)', [ann, first]);
      expect(await noted(() => admin.query('UPDATE "person_role" SET "roleId" = $2 WHERE "userId" = $1', [ann, second]))).toEqual([
        { kind: 'person_role', subject: { userId: ann, roleId: first }, state: null, changed: [] },
        { kind: 'person_role', subject: { userId: ann, roleId: second }, state: {}, changed: [] },
      ]);
    });

    it('вещь: в корзину и обратно, видимость; переименование не пишется', async () => {
      const id = await thing(await person('ann'));
      expect(await noted(() => admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [id]))).toMatchObject([{ kind: 'thing', state: { deletedAt: expect.any(String) as string } }]);
      expect(await noted(() => admin.query('UPDATE "thing" SET "deletedAt" = NULL WHERE "id" = $1', [id]))).toMatchObject([{ state: { deletedAt: null, visibility: 'hidden' } }]);
      expect(await noted(() => admin.query(`UPDATE "thing" SET "visibility" = 'public' WHERE "id" = $1`, [id]))).toMatchObject([{ state: { visibility: 'public' } }]);
      expect(await noted(() => admin.query(`UPDATE "thing" SET "title" = 'Нова назва' WHERE "id" = $1`, [id]))).toEqual([]);
    });

    it('вход и ключи: что сменилось — видно, ни отпечатка, ни секрета, ни адреса в списке нет', async () => {
      const ann = await person('ann');
      const notes = await noted(async () => {
        await admin.query(`INSERT INTO "account" ("accountId", "providerId", "userId", "password", "updatedAt") VALUES ('acc-777', 'credential', $1, 'HASH-OLD', now())`, [ann]);
        await admin.query(`UPDATE "account" SET "password" = 'HASH-NEW' WHERE "userId" = $1`, [ann]);
        await admin.query(`UPDATE "account" SET "password" = NULL WHERE "userId" = $1`, [ann]);
        await admin.query(`INSERT INTO "recovery_code" ("userId", "codeHash") VALUES ($1, 'CODE-HASH')`, [ann]);
        await admin.query(`INSERT INTO "system_secret" ("name", "value") VALUES ($1, 'SECRET-VALUE')`, [`totp.${ann}`]);
        await admin.query('DELETE FROM "system_secret" WHERE "name" = $1', [`totp.${ann}`]);
        await admin.query(`UPDATE "user" SET "email" = 'new-address@example.invalid' WHERE "id" = $1`, [ann]);
      });
      expect(notes.map((n) => [n.kind, n.state, n.changed])).toEqual([
        ['account', { userId: ann, providerId: 'credential', accountId: true, password: true }, ['password']],
        ['account', { userId: ann, providerId: 'credential', accountId: true, password: false }, ['password']],
        ['recovery_code', { codeHash: true }, ['codeHash']],
        ['system_secret', { value: true }, ['value']],
        ['system_secret', null, []],
        ['user', { email: true }, ['email']],
      ]);
      const text = JSON.stringify((await admin.query('SELECT * FROM "removal"')).rows);
      for (const secret of ['HASH', 'SECRET', 'acc-777', 'example.invalid', 'Секретна', 'Нова назва', 'Продажі', 'Роль']) expect(text).not.toContain(secret);
    });

    it('репозиторий Системы: подключили, сменили ключ, отключили; проверка ключа не пишется, ни ключа, ни имени в списке нет', async () => {
      const ann = await person('ann');
      const notes = await noted(async () => {
        await admin.query(
          `INSERT INTO "repository" ("ownerId", "kind", "owner", "name", "keySealed", "keyLast4", "oldKind", "public", "state") VALUES ($1, 'key', 'repo-owner', 'repo-name', 'SEALED-1', 'QQ11', false, true, 'connected')`,
          [ann],
        );
        await admin.query(`UPDATE "repository" SET "state" = 'expired', "updatedAt" = now()`);
        await admin.query(`UPDATE "repository" SET "keySealed" = 'SEALED-2', "keyLast4" = 'QQ22', "stamp" = gen_random_uuid()`);
        await admin.query('DELETE FROM "repository"');
      });
      const [subject, state] = [{ only: true }, { ownerId: ann, kind: 'key', keySealed: true, owner: true, name: true }];
      expect(notes).toEqual([
        { kind: 'repository', subject, state, changed: ['keySealed', 'owner', 'name'] },
        { kind: 'repository', subject, state, changed: ['keySealed'] },
        { kind: 'repository', subject, state: null, changed: [] },
      ]);
      const text = JSON.stringify((await admin.query('SELECT * FROM "removal"')).rows);
      for (const secret of ['repo-owner', 'repo-name', 'SEALED', 'QQ11', 'QQ22']) expect(text).not.toContain(secret);
    });

    it('чат стёрт целиком — одна строка о чате; стёрто одно сообщение — строка о нём', async () => {
      const id = await chat(await person('ann'), 3);
      const mid = (await admin.query<{ id: string }>('SELECT "id" FROM "chat_message" WHERE "chatId" = $1 AND "seq" = 2', [id])).rows[0]?.id;
      expect(await noted(() => admin.query('DELETE FROM "chat_message" WHERE "id" = $1', [mid]))).toEqual([{ kind: 'chat_message', subject: { id: mid }, state: null, changed: [] }]);
      expect(await noted(() => admin.query('DELETE FROM "chat" WHERE "id" = $1', [id]))).toEqual([{ kind: 'chat', subject: { id }, state: null, changed: [] }]);
    });

    it('удаление чата с пятью тысячами сообщений остаётся быстрым', async () => {
      const ann = await person('ann');
      const took = async (id: string): Promise<number> => {
        const from = performance.now();
        await admin.query('DELETE FROM "chat" WHERE "id" = $1', [id]);
        return performance.now() - from;
      };
      const [a, b] = [await chat(ann, 5000), await chat(ann, 5000)];
      const on = await took(a);
      await admin.query("SELECT set_config('system.removals', 'off', false)");
      const off = await took(b);
      console.log(`список стёртого: удаление чата с 5000 сообщений — ${on.toFixed(0)} мс, без записи — ${off.toFixed(0)} мс`);
      expect(on).toBeLessThan(5_000);
    });

    it('действие отменено — строки нет; запись выключена на время применения списка — тоже', async () => {
      const [ann, bob] = [await person('ann'), await person('bob')];
      const id = await thing(ann);
      const give = 'INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)';
      expect(
        await noted(async () => {
          await admin.query('BEGIN');
          await admin.query(give, [id, bob]);
          await admin.query('ROLLBACK');
        }),
      ).toEqual([]);
      await admin.query("SELECT set_config('system.removals', 'off', false)");
      expect(await noted(() => admin.query(give, [id, bob]))).toEqual([]);
      await admin.query("SELECT set_config('system.removals', '', false)");
      expect(await noted(() => admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [id]))).toHaveLength(1);
    });
  });

  describe('два соединения сразу', () => {
    let other: pg.Client;
    beforeAll(async () => {
      other = new pg.Client({ connectionString: urlOf(OWN_DB) });
      await other.connect();
    });
    afterAll(() => other.end());

    it('одно снимает у роли раздел, другое даёт ей другой: ни одна отметка чужую правку не отменяет', async () => {
      const [r, sales, staff] = [await role(), await category(), await category()];
      await admin.query('INSERT INTO "role_category" ("roleId", "categoryId") VALUES ($1, $2)', [r, sales]);
      const notes = await noted(async () => {
        await admin.query('BEGIN');
        await other.query('BEGIN');
        await admin.query('DELETE FROM "role_category" WHERE "roleId" = $1 AND "categoryId" = $2', [r, sales]);
        await other.query('INSERT INTO "role_category" ("roleId", "categoryId") VALUES ($1, $2)', [r, staff]);
        await admin.query('COMMIT');
        await other.query('COMMIT');
      });
      expect(new Map(notes.map((n) => [n.subject['categoryId'], n.state]))).toEqual(new Map([[sales, null], [staff, {}]]));
    });

    it('одно снимает доступ, другое даёт тот же: позже стоит то, что случилось позже', async () => {
      const [ann, bob] = [await person('ann'), await person('bob')];
      const id = await thing(ann);
      await admin.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, bob]);
      const notes = await noted(async () => {
        await admin.query('BEGIN');
        await admin.query('DELETE FROM "thing_access" WHERE "thingId" = $1', [id]);
        const again = other.query('INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)', [id, bob]);
        await new Promise((r) => setTimeout(r, 200));
        await admin.query('COMMIT');
        await again;
      });
      expect(notes.map((n) => n.state)).toEqual([null, {}]);
      expect((await admin.query('SELECT 1 FROM "thing_access" WHERE "thingId" = $1', [id])).rowCount).toBe(1);
    });

    it('перенос не теряет строку, чья операция началась раньше, а закончилась позже', async () => {
      const [ann, bob] = [await person('ann'), await person('bob')];
      const [first, second] = [await thing(ann), await thing(ann)];
      const give = 'INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2)';
      await other.query('BEGIN');
      await other.query(give, [first, bob]);
      await admin.query(give, [second, bob]);
      await removals.carry();
      await other.query('COMMIT');
      expect(await removals.carry()).toBe(1);
      expect((await own()).at(-1)?.subject).toContain(first);
    });
  });

  describe('перенос в базу журнала', () => {
    it('номера сплошные, хотя у отменённых операций свои пропали, и отпечатки сходятся', async () => {
      const [ann, id] = [await person('ann'), await category()];
      for (let i = 0; i < 4; i += 1) {
        await admin.query('BEGIN');
        await admin.query('INSERT INTO "category_grant" ("categoryId", "userId", "canAssign", "canCreateSub") VALUES ($1, $2, true, false)', [id, ann]);
        await admin.query('DELETE FROM "category_grant" WHERE "categoryId" = $1', [id]);
        await admin.query(i % 2 === 0 ? 'ROLLBACK' : 'COMMIT');
      }
      await removals.carry();
      const rows = await own();
      expect(rows.length).toBeGreaterThan(4);
      expect(rows.map((r) => r.number)).toEqual(rows.map((_, i) => i + 1));
      let previous = '';
      for (const row of rows) {
        expect(row.hash).toBe(removalHash(previous, row));
        previous = row.hash;
      }
      // Основная база знает, какие строки перенесены: снятая с неё копия несёт номер последней.
      const main = await admin.query<{ n: string; left: string }>('SELECT max("number") AS n, count(*) FILTER (WHERE "number" IS NULL) AS left FROM "removal"');
      expect(main.rows[0]).toEqual({ n: String(rows.length), left: '0' });
      expect(await removals.origin()).toBe(rows[0]?.id);
      expect(await removals.carry()).toBe(0);
    });

    it('перенос оборвался между базами: строка узнаётся и второй раз не пишется', async () => {
      const id = await thing(await person('ann'));
      await admin.query('UPDATE "thing" SET "deletedAt" = now() WHERE "id" = $1', [id]);
      await removals.carry();
      const last = await removals.last();
      await admin.query('UPDATE "removal" SET "number" = NULL WHERE "number" = $1', [last]);
      expect(await removals.carry()).toBe(1);
      expect(await removals.last()).toBe(last);
      expect((await admin.query('SELECT 1 FROM "removal" WHERE "number" = $1', [last])).rowCount).toBe(1);
    });

    describe('база журнала заведена заново: сервер подняли из копии, журнал в неё не входит', () => {
      const FRESH = `${OWN_JOURNAL}_fresh`;
      let again: OpenedJournal;
      let fresh: Removals;
      beforeEach(async () => {
        await removals.carry();
        again = await db.openJournal({ database: FRESH, appRole: OWN_ROLE });
        fresh = db.openRemovals(again);
      });
      afterEach(async () => {
        await again.close();
        const root = new pg.Client({ connectionString: url });
        await root.connect();
        await root.query(`DROP DATABASE IF EXISTS "${FRESH}" WITH (FORCE)`);
        await root.end();
        // Прежний журнал догоняет: его видят остальные тесты.
        await removals.carry();
      });
      const add = async (): Promise<void> => noteRemoval(admin as unknown as pg.PoolClient, 'personal-key', { userId: await person('ann') }, null);
      const all = async (): Promise<Removal[]> => fresh.range(1, await fresh.last());
      const inMain = async (): Promise<string[]> => (await admin.query<{ id: string }>('SELECT "id" FROM "removal" ORDER BY "number" NULLS LAST')).rows.map((r) => r.id);

      it('прежние строки ложатся первыми под теми же номерами и отпечатками, новая — следом', async () => {
        await add();
        await removals.carry();
        const before = await own();
        await add();
        expect(await fresh.carry()).toBeGreaterThan(before.length);
        const after = await all();
        expect(after.slice(0, before.length)).toEqual(before);
        expect(after.map((r) => r.number)).toEqual(after.map((_, i) => i + 1));
        expect(await fresh.origin()).toBe(before[0]?.id);
        expect(await inMain()).toEqual(after.map((r) => r.id));
        expect(await fresh.carry()).toBe(0);
      });

      it('в копии была дыра: номера снова сплошные, перенос не встаёт, даже если оборвался до отметки', async () => {
        for (let i = 0; i < 4; i += 1) await add();
        await removals.carry();
        const n = await removals.last();
        await admin.query('UPDATE "removal" SET "number" = NULL WHERE "number" = $1', [n - 2]);
        const holed = (await admin.query('SELECT "id", "number" FROM "removal" WHERE "number" > $1', [n - 3])).rows;
        await fresh.carry();
        // Обрыв: в журнале строки уже есть, в основной базе — номера как в копии.
        await admin.query('UPDATE "removal" SET "number" = NULL WHERE "number" > $1', [n - 3]);
        for (const row of holed) await admin.query('UPDATE "removal" SET "number" = $2 WHERE "id" = $1', [row.id, row.number]);
        await add();
        await fresh.carry();
        await fresh.carry();
        const after = await all();
        expect(after.map((r) => r.number)).toEqual(after.map((_, i) => i + 1));
        expect(await inMain()).toEqual(after.map((r) => r.id));
        expect(await fresh.carry()).toBe(0);
      });
    });

    it('двое переносят сразу (две версии при выкатке): каждая строка один раз', async () => {
      const [ann, id] = [await person('ann'), await category()];
      for (let i = 0; i < 20; i += 1) await admin.query('INSERT INTO "category_grant" ("categoryId", "userId", "canAssign", "canCreateSub") VALUES ($1, $2, true, $3) ON CONFLICT ("categoryId", "userId") DO UPDATE SET "canCreateSub" = excluded."canCreateSub"', [id, ann, i % 2 === 0]);
      const before = await removals.last();
      await Promise.all([removals.carry(), removals.carry(), removals.carry()]);
      expect(await removals.last()).toBe(before + 20);
    });

    it('строку там не изменить и не удалить даже владельцу', async () => {
      expect(await removals.last()).toBeGreaterThan(0);
      for (const sql of [`UPDATE removal SET kind = 'x'`, 'DELETE FROM removal', 'TRUNCATE removal']) await expect(store.query(sql)).rejects.toThrow(/нельзя изменить или удалить/);
    });

    it('отметка о том, чего база не видит, идёт тем же путём', async () => {
      const ann = await person('ann');
      expect(await noted(() => noteRemoval(admin as unknown as pg.PoolClient, 'personal-key', { userId: ann }, null))).toEqual([{ kind: 'personal-key', subject: { userId: ann }, state: null, changed: [] }]);
      await removals.carry();
      expect((await own()).at(-1)).toMatchObject({ kind: 'personal-key', state: null });
    });
  });
});
