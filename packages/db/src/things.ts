// Вещи, категории и доступ (карточка 2.1; Т16.24, Т16.25, Т16.31, Т16.34, Т16.38, Т16.39, Т11.03, Т11.20).
// По правилу шва SQL живёт здесь, в packages/db. Каждая операция над вещью принимает действующее лицо, и право
// проверяется здесь, в ядре (Т11.03): «открывает ли человек вещь» решает одно место — условие opens ниже.
import type pg from 'pg';
import { isUuid as isUuidText, likePattern, type FieldChange, type Journal, type JournalActor } from './journal.js';
import { KeysUnavailableError, openSealedNames, vaultShut, type PersonalKeys } from './personal-key.js';

export const THING_KINDS = ['record', 'file', 'chat', 'project', 'process', 'skill', 'artifact', 'agent'] as const;
export type ThingKind = (typeof THING_KINDS)[number];

export const THING_VISIBILITIES = ['personal', 'public', 'hidden'] as const;
export type ThingVisibility = (typeof THING_VISIBILITIES)[number];

/** Видимость по умолчанию (договор карточки 2.1). */
export const DEFAULT_VISIBILITY: ThingVisibility = 'hidden';

export const MAX_TITLE = 300;
export const MAX_CATEGORY_NAME = 200;
/** Сколько вещей отдаёт один список (поиск по названию). */
export const MAX_LIST = 200;
/** Сколько своих личных файлов (новые первыми) просматривает поиск по имени: имя расшифровывается (карточка 5.2). */
export const MAX_SEALED_SEARCH = 1000;

export interface Thing {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly authorId: string;
  readonly type: string;
  readonly subtype: string | null;
  readonly visibility: ThingVisibility;
  readonly categoryIds: string[];
  readonly createdAt: Date;
}

/** Вещь, которую человек видит только названием (public без доступа; Т11.23, Т16.38). */
export interface ThingTitle {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly type: string;
  readonly subtype: string | null;
}

/** Элемент списка: открытая вещь целиком или только название. */
export type ThingListItem = ({ readonly access: true } & Thing) | ({ readonly access: false } & ThingTitle);

export interface Category {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
}

export interface NewThing {
  readonly kind: unknown;
  readonly title: unknown;
  readonly visibility?: unknown;
  readonly categoryIds?: unknown;
}

export interface ThingPatch {
  readonly title?: unknown;
  readonly visibility?: unknown;
  readonly categoryIds?: unknown;
}

/** Что Система ставит сама, не из запроса человека. */
export interface SystemMarks {
  /** «Личное по происхождению» (Т16.24): родилось в личном месте. Из запроса не принимается. */
  readonly personalOrigin?: boolean;
}

/**
 * Ошибки. 'not-found' — нет такой вещи ИЛИ человек её не видит: ответ одинаковый (кто не видит, не узнаёт,
 * что вещь есть). 'forbidden' — видит, но менять не может. Остальные — неверный запрос.
 */
export type ThingError =
  | 'bad-kind'
  | 'bad-title'
  | 'bad-visibility'
  | 'bad-category'
  | 'bad-person'
  | 'bad-name'
  | 'bad-parent'
  | 'not-found'
  | 'forbidden';

export type ThingResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ThingError };

export interface Things {
  /** Создать вещь; автор — действующее лицо. Тип ставит Система по виду (Т16.34). Пишется в журнал (thing.created). */
  create(actor: JournalActor, input: NewThing, marks?: SystemMarks): Promise<ThingResult<Thing>>;
  /** Вещь, если человек её открывает; видит только названием — forbidden; не видит или нет такой — not-found. */
  get(actor: JournalActor, id: string): Promise<ThingResult<Thing>>;
  /** Видимые человеку вещи (открытые целиком, public без доступа — названием); query — часть названия без учёта регистра. */
  list(actor: JournalActor, query?: string): Promise<ThingListItem[]>;
  /** Изменить название, видимость, категории. Не видит — not-found; видит, но не автор и не Мастер — forbidden. */
  update(actor: JournalActor, id: string, patch: ThingPatch): Promise<ThingResult<Thing>>;
  /** Поделиться вещью с человеком; права как у update. Пишется в журнал (thing.access-granted), если доступа не было. */
  share(actor: JournalActor, id: string, personId: string): Promise<ThingResult<void>>;
  /** Забрать доступ; права как у update. Пишется в журнал (thing.access-revoked), если доступ был. */
  unshare(actor: JournalActor, id: string, personId: string): Promise<ThingResult<void>>;
  /** Правило «кто открывает» для одной вещи (то же условие, что у get, list и изменений). */
  canOpen(personId: string, thingId: string): Promise<boolean>;
  /** Все категории (видит любой вошедший). */
  listCategories(): Promise<Category[]>;
  /** Создать категорию: только Мастер (проверка здесь). Пишется в журнал (category.created). */
  createCategory(actor: JournalActor, input: { readonly name: unknown; readonly parentId?: unknown }): Promise<ThingResult<Category>>;
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && isUuidText(v);

export const isThingKind = (v: unknown): v is ThingKind => typeof v === 'string' && (THING_KINDS as readonly string[]).includes(v);
export const isVisibility = (v: unknown): v is ThingVisibility =>
  typeof v === 'string' && (THING_VISIBILITIES as readonly string[]).includes(v);

/** Тип вещи по её виду (Т16.34: без действий человека). Подтипа на этапе 2 нет: подсказку даёт агент на этапе 3. */
export function typeOfKind(kind: ThingKind): { type: string; subtype: string | null } {
  return { type: kind, subtype: null };
}

/** Название: строка, после обрезки пробелов 1..max знаков. */
function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= max ? t : null;
}

/** Список id категорий: массив UUID без повторов; иначе null. */
function cleanIds(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > 50 || !v.every(isUuid)) return null;
  return [...new Set(v.map((x) => x.toLowerCase()))];
}

/**
 * Правило «кто открывает вещь» (ТЗ рев. 536: Т16.24, Т16.31, Т16.38, Т16.39, Т11.20; уточнение тимлида в #125,
 * комментарий 7699443350) — единственное место. Человек $viewer открывает вещь t, если:
 *   — «личное по происхождению» (флаг Системы): только автор; Мастер и все остальные — нет;
 *   — personal (поставил человек): автор, тот, с кем поделились, Мастер; роль по категории не действует (Т16.24);
 *   — hidden и public: автор, тот, с кем поделились, тот, чьей роли открыта хотя бы одна категория вещи или
 *     любой её предок по дереву (Т16.31), Мастер ($master = true).
 *   — системная (агент уведомлений и его чат, 4.1): только сам человек; ни Мастер, ни роли.
 * Участник проекта — с проектами (этап 9); поле projectId пока всегда пусто.
 * Поверх этого (карточка 5.2) для всех, включая автора и Мастера: удалённая вещь не открывается; файл в карантине не
 * открывает никто (Т17.20); файл, который ещё проверяется, открывает только автор (Т17.14).
 */
export function opens(t: string, viewer: string, master: string): string {
  return `(${t}."deletedAt" IS NULL AND NOT EXISTS (
    SELECT 1 FROM "file" nr WHERE nr."id" = ${t}."id" AND nr."state" <> 'ready'
      AND (nr."state" = 'quarantined' OR ${t}."authorId" <> ${viewer})
  ) AND (
    ${t}."authorId" = ${viewer}
    OR (NOT ${t}."personalOrigin" AND NOT ${t}."system" AND (
      EXISTS (SELECT 1 FROM "thing_access" a WHERE a."thingId" = ${t}."id" AND a."userId" = ${viewer})
      OR ${master}
      OR (${t}."visibility" <> 'personal' AND EXISTS (
        WITH RECURSIVE up(id) AS (
          SELECT tc."categoryId" FROM "thing_category" tc WHERE tc."thingId" = ${t}."id"
          UNION
          SELECT c."parentId" FROM "category" c JOIN up ON c."id" = up.id WHERE c."parentId" IS NOT NULL
        )
        SELECT 1 FROM up
        JOIN "role_category" rc ON rc."categoryId" = up.id
        JOIN "person_role" pr ON pr."roleId" = rc."roleId" AND pr."userId" = ${viewer}
      ))
    ))
  ))`;
}

/**
 * Кто не открывает, тот видит вещь только названием, если она public и не личная по происхождению (Т11.23, Т16.38):
 * в списке и поиске { id, kind, title, type, subtype, access: false }, по адресу — отказ 403.
 * hidden, чужая personal и личное по происхождению не видны вовсе: в списке их нет, по адресу — как несуществующая.
 * Удалённая вещь и файл не в состоянии ready не видны и названием (карточка 5.2).
 */
export function titleVisible(t: string): string {
  return `(${t}."visibility" = 'public' AND NOT ${t}."personalOrigin" AND ${t}."deletedAt" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "file" nr WHERE nr."id" = ${t}."id" AND nr."state" <> 'ready'))`;
}

interface ThingRow {
  id: string;
  kind: ThingKind;
  title: string;
  authorId: string;
  type: string;
  subtype: string | null;
  visibility: ThingVisibility;
  createdAt: Date;
  categoryIds: string[] | null;
  open: boolean;
  /** Имя личного файла шифротекстом (карточка 5.2); тогда title — код вида, а не имя. */
  nameSealed: Buffer | null;
}

const THING_COLUMNS = `t."id", t."kind", t."title", t."authorId", t."type", t."subtype", t."visibility", t."createdAt",
  ARRAY(SELECT tc."categoryId"::text FROM "thing_category" tc WHERE tc."thingId" = t."id" ORDER BY tc."categoryId") AS "categoryIds",
  (SELECT f."nameSealed" FROM "file" f WHERE f."id" = t."id") AS "nameSealed"`;

const toThing = (r: ThingRow): Thing => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  authorId: r.authorId,
  type: r.type,
  subtype: r.subtype,
  visibility: r.visibility,
  categoryIds: r.categoryIds ?? [],
  createdAt: r.createdAt,
});


export function createThings(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Things {
  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Мастер — тот, кого записал установщик (роли с правами — этап 10). Решает ядро, не тот, кто зовёт шов. */
  async function isMaster(q: pg.Pool | pg.PoolClient, personId: string): Promise<boolean> {
    const r = await q.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

  /** Вещь, как её видит человек (системные, 4.1, здесь не отдаются никому): open — открывает целиком; null — не видит вовсе (или нет такой). */
  async function lookup(q: pg.Pool | pg.PoolClient, personId: string, id: string, lock = false): Promise<ThingRow | null> {
    if (!isUuid(id) || !isUuid(personId)) return null;
    const master = await isMaster(q, personId);
    const r = await q.query<ThingRow>(
      `SELECT ${THING_COLUMNS}, ${opens('t', '$2', '$3')} AS "open" FROM "thing" t
       WHERE t."id" = $1 AND NOT t."system" AND (${opens('t', '$2', '$3')} OR ${titleVisible('t')})${lock ? ' FOR UPDATE OF t' : ''}`,
      [id, personId, master],
    );
    return r.rows[0] ?? null;
  }

  /** Все ли категории существуют. */
  async function categoriesExist(q: pg.PoolClient, ids: string[]): Promise<boolean> {
    if (ids.length === 0) return true;
    const r = await q.query<{ n: string }>('SELECT count(*) AS n FROM "category" WHERE "id" = ANY($1::uuid[])', [ids]);
    return Number(r.rows[0]?.n) === ids.length;
  }

  async function categoryNames(q: pg.PoolClient, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const r = await q.query<{ name: string }>('SELECT "name" FROM "category" WHERE "id" = ANY($1::uuid[]) ORDER BY "name", "id"', [ids]);
    return r.rows.map((x) => x.name);
  }

  async function setCategories(q: pg.PoolClient, thingId: string, ids: string[]): Promise<void> {
    await q.query('DELETE FROM "thing_category" WHERE "thingId" = $1', [thingId]);
    if (ids.length > 0) {
      await q.query('INSERT INTO "thing_category" ("thingId", "categoryId") SELECT $1, unnest($2::uuid[])', [thingId, ids]);
    }
  }

  /**
   * Найти вещь для изменения: не видит — not-found; видит только названием или открывает, но не автор и не Мастер —
   * forbidden.
   */
  async function editable(q: pg.PoolClient, actor: JournalActor, id: string): Promise<ThingResult<ThingRow>> {
    const row = await lookup(q, actor.id, id, true);
    if (row === null) return { ok: false, error: 'not-found' };
    if (!row.open) return { ok: false, error: 'forbidden' };
    if (row.authorId !== actor.id && !(await isMaster(q, actor.id))) return { ok: false, error: 'forbidden' };
    return { ok: true, value: row };
  }

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  /**
   * Имена личных файлов, которые открыл их автор, — вместо кода вида (карточка 5.2); у раскрытых nameSealed снят.
   * Личное по происхождению открывает только автор, поэтому ключ — его. Хранилище заперто или недоступно — вещь
   * отдаётся с кодом вида, без имени.
   */
  async function withNames(viewerId: string, rows: ThingRow[]): Promise<ThingRow[]> {
    const own = rows.filter((r) => r.open !== false && r.nameSealed !== null && r.authorId === viewerId);
    if (own.length === 0) return rows;
    let names: Map<string, string>;
    try {
      names = await openSealedNames(keys, viewerId, own.map((r) => ({ id: r.id, sealed: r.nameSealed as Buffer })));
    } catch (err) {
      if (!vaultShut(err)) throw err;
      return rows;
    }
    return rows.map((r) => (names.has(r.id) ? { ...r, title: names.get(r.id) as string, nameSealed: null } : r));
  }

  const thingOf = async (viewerId: string, row: ThingRow): Promise<Thing> => toThing((await withNames(viewerId, [row]))[0] as ThingRow);

  return {
    async create(actor, input, marks = {}) {
      if (!isThingKind(input.kind)) return { ok: false, error: 'bad-kind' };
      const title = cleanText(input.title, MAX_TITLE);
      if (title === null) return { ok: false, error: 'bad-title' };
      const visibility = input.visibility === undefined ? DEFAULT_VISIBILITY : input.visibility;
      if (!isVisibility(visibility)) return { ok: false, error: 'bad-visibility' };
      const categoryIds = input.categoryIds === undefined ? [] : cleanIds(input.categoryIds);
      if (categoryIds === null) return { ok: false, error: 'bad-category' };
      const kind = input.kind;
      const { type, subtype } = typeOfKind(kind);
      return inTransaction(async (client): Promise<ThingResult<Thing>> => {
        if (!(await categoriesExist(client, categoryIds))) return { ok: false, error: 'bad-category' };
        const r = await client.query<{ id: string }>(
          `INSERT INTO "thing" ("kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin")
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING "id"`,
          [kind, title, actor.id, type, subtype, visibility, marks.personalOrigin === true],
        );
        const id = r.rows[0]?.id;
        if (id === undefined) throw new Error('вещь: база не вернула id');
        await setCategories(client, id, categoryIds);
        await journal.record({
          action: 'thing.created',
          person: person(actor),
          object: { type: 'thing', id },
          change: {
            kind: { after: kind },
            title: { after: title },
            visibility: { after: visibility },
            categories: { after: await categoryNames(client, categoryIds) },
          },
        });
        const row = await client.query<ThingRow>(`SELECT ${THING_COLUMNS} FROM "thing" t WHERE t."id" = $1`, [id]);
        return { ok: true, value: toThing(row.rows[0] as ThingRow) };
      });
    },

    async get(actor, id) {
      const row = await lookup(pool, actor.id, id);
      if (row === null) return { ok: false, error: 'not-found' };
      if (!row.open) return { ok: false, error: 'forbidden' };
      return { ok: true, value: await thingOf(actor.id, row) };
    },

    async list(actor, query) {
      if (!isUuid(actor.id)) return [];
      const master = await isMaster(pool, actor.id);
      const q = (query ?? '').trim();
      const r = await pool.query<ThingRow>(
        `SELECT ${THING_COLUMNS}, ${opens('t', '$1', '$2')} AS "open" FROM "thing" t
         WHERE NOT t."system" AND (${opens('t', '$1', '$2')} OR ${titleVisible('t')}) AND ($3 = '' OR t."title" ILIKE $4)
         ORDER BY t."createdAt" DESC, t."id" LIMIT ${MAX_LIST}`,
        [actor.id, master, q, likePattern(q)],
      );
      let rows = q === '' ? await withNames(actor.id, r.rows) : r.rows.filter((x) => x.nameSealed === null);
      if (q !== '') {
        // Имя личного файла база не видит: искать по нему можно только после расшифровки, у себя (карточка 5.2).
        const sealed = await pool.query<ThingRow>(
          `SELECT ${THING_COLUMNS}, true AS "open" FROM "thing" t
           WHERE ${opens('t', '$1', '$2')} AND t."authorId" = $1
             AND EXISTS (SELECT 1 FROM "file" f WHERE f."id" = t."id" AND f."nameSealed" IS NOT NULL)
           ORDER BY t."createdAt" DESC, t."id" LIMIT ${MAX_SEALED_SEARCH}`,
          [actor.id, master],
        );
        const needle = q.toLowerCase();
        // Код вида вместо имени совпадением не считается: берутся только раскрытые имена.
        const named = (await withNames(actor.id, sealed.rows)).filter((x) => x.nameSealed === null && x.title.toLowerCase().includes(needle));
        rows = [...rows, ...named]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, MAX_LIST);
      }
      return rows.map((row): ThingListItem =>
        row.open
          ? { access: true, ...toThing(row) }
          : { access: false, id: row.id, kind: row.kind, title: row.title, type: row.type, subtype: row.subtype },
      );
    },

    async update(actor, id, patch) {
      const title = patch.title === undefined ? undefined : cleanText(patch.title, MAX_TITLE);
      if (title === null) return { ok: false, error: 'bad-title' };
      const visibility = patch.visibility;
      if (visibility !== undefined && !isVisibility(visibility)) return { ok: false, error: 'bad-visibility' };
      const categoryIds = patch.categoryIds === undefined ? undefined : cleanIds(patch.categoryIds);
      if (categoryIds === null) return { ok: false, error: 'bad-category' };
      // Новое имя личного файла шифруется до транзакции: заперто — ничего не меняется (как название личного чата).
      let nameSealed: Buffer | null = null;
      if (title !== undefined) {
        const now = await lookup(pool, actor.id, id);
        if (now?.open === true && now.nameSealed !== null && now.authorId === actor.id) {
          if (!keys) throw new KeysUnavailableError('не подключено');
          nameSealed = Buffer.from(await keys.encryptPersonal(actor.id, new Uint8Array(Buffer.from(JSON.stringify(title), 'utf8'))));
        }
      }
      return inTransaction(async (client): Promise<ThingResult<Thing>> => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        const before = found.value;
        if (categoryIds !== undefined && !(await categoriesExist(client, categoryIds))) return { ok: false, error: 'bad-category' };
        const change: Record<string, FieldChange> = {};
        if (nameSealed !== null) {
          // Имя личного файла — ни в базе открытым текстом, ни в журнале: только отметка, что оно сменилось.
          await client.query('UPDATE "file" SET "nameSealed" = $2 WHERE "id" = $1', [before.id, nameSealed]);
          change['title'] = { after: 'replaced' };
        } else if (title !== undefined && title !== before.title) {
          await client.query('UPDATE "thing" SET "title" = $2 WHERE "id" = $1', [before.id, title]);
          change['title'] = { before: before.title, after: title };
        }
        if (visibility !== undefined && visibility !== before.visibility) {
          await client.query('UPDATE "thing" SET "visibility" = $2 WHERE "id" = $1', [before.id, visibility]);
          change['visibility'] = { before: before.visibility, after: visibility };
        }
        if (categoryIds !== undefined) {
          const was = [...(before.categoryIds ?? [])].sort();
          const now = [...categoryIds].sort();
          if (was.join() !== now.join()) {
            const namesBefore = await categoryNames(client, was);
            await setCategories(client, before.id, now);
            change['categories'] = { before: namesBefore, after: await categoryNames(client, now) };
          }
        }
        if (Object.keys(change).length > 0) {
          await journal.record({ action: 'thing.changed', person: person(actor), object: { type: 'thing', id: before.id }, change });
        }
        const row = await client.query<ThingRow>(`SELECT ${THING_COLUMNS} FROM "thing" t WHERE t."id" = $1`, [before.id]);
        return { ok: true, value: await thingOf(actor.id, row.rows[0] as ThingRow) };
      });
    },

    async share(actor, id, personId) {
      return inTransaction(async (client): Promise<ThingResult<void>> => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        if (!isUuid(personId)) return { ok: false, error: 'bad-person' };
        const who = await client.query<{ email: string }>('SELECT "email" FROM "user" WHERE "id" = $1', [personId]);
        const email = who.rows[0]?.email;
        if (email === undefined) return { ok: false, error: 'bad-person' };
        const r = await client.query(
          'INSERT INTO "thing_access" ("thingId", "userId") VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [found.value.id, personId],
        );
        if ((r.rowCount ?? 0) > 0) {
          await journal.record({
            action: 'thing.access-granted',
            person: person(actor),
            object: { type: 'thing', id: found.value.id },
            change: { 'shared-with': { after: email } },
          });
        }
        return { ok: true, value: undefined };
      });
    },

    async unshare(actor, id, personId) {
      return inTransaction(async (client): Promise<ThingResult<void>> => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        if (!isUuid(personId)) return { ok: false, error: 'bad-person' };
        const r = await client.query<{ email: string }>(
          `DELETE FROM "thing_access" a USING "user" u
           WHERE a."thingId" = $1 AND a."userId" = $2 AND u."id" = a."userId" RETURNING u."email"`,
          [found.value.id, personId],
        );
        const email = r.rows[0]?.email;
        if (email !== undefined) {
          await journal.record({
            action: 'thing.access-revoked',
            person: person(actor),
            object: { type: 'thing', id: found.value.id },
            change: { 'shared-with': { before: email } },
          });
        }
        return { ok: true, value: undefined };
      });
    },

    async canOpen(personId, thingId) {
      return (await lookup(pool, personId, thingId))?.open === true;
    },

    async listCategories() {
      const r = await pool.query<Category>('SELECT "id", "name", "parentId" FROM "category" ORDER BY "name", "id"');
      return r.rows.map((c) => ({ id: c.id, name: c.name, parentId: c.parentId }));
    },

    async createCategory(actor, input) {
      const name = cleanText(input.name, MAX_CATEGORY_NAME);
      if (!isUuid(actor.id) || !(await isMaster(pool, actor.id))) return { ok: false, error: 'forbidden' };
      if (name === null) return { ok: false, error: 'bad-name' };
      const parentId = input.parentId === undefined || input.parentId === null ? null : input.parentId;
      if (parentId !== null && !isUuid(parentId)) return { ok: false, error: 'bad-parent' };
      return inTransaction(async (client): Promise<ThingResult<Category>> => {
        let parentName: string | null = null;
        if (parentId !== null) {
          const p = await client.query<{ name: string }>('SELECT "name" FROM "category" WHERE "id" = $1', [parentId]);
          if (p.rows[0] === undefined) return { ok: false, error: 'bad-parent' };
          parentName = p.rows[0].name;
        }
        const r = await client.query<Category>(
          'INSERT INTO "category" ("name", "parentId") VALUES ($1, $2) RETURNING "id", "name", "parentId"',
          [name, parentId],
        );
        const c = r.rows[0] as Category;
        await journal.record({
          action: 'category.created',
          person: person(actor),
          object: { type: 'category', id: c.id },
          change: { name: { after: name }, parent: { after: parentName } },
        });
        return { ok: true, value: { id: c.id, name: c.name, parentId: c.parentId } };
      });
    },
  };
}
