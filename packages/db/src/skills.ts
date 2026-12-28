// Скиллы (карточка 6.1; Т09.72, Т10.04, Т10.15, Т10.28, Т10.32, Т10.33, Т11.37, Т16.49, Т16.50, Т19.03) и их версии (карточка 6.3;
// Т10.18–Т10.20, Т10.31, Т10.39, Т10.41). Договоры — #292 7960010007 (решения 7960025159 и 7960090709) и #291 7960530275. Скилл — вещь: имя, категории, видимость и правило «кто открывает» — в things.ts, здесь только его текст.
// Создание и правка идут теми же createStep и updateStep, одной транзакцией с вещью и записью журнала.
// Признаки выполнения (карточка 6.87; Т07.18, Т10.19, Т10.42; договор #519) приходят сюда уже проверенными: signs.ts сервера.
import type pg from 'pg';
import { loadAccess, loadTree } from './access.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { isUuid, likePattern, type JournalActor } from './journal.js';
import { lineDiff, type LineChange } from './line-diff.js';
import { sameSigns, type SkillSign } from './skill-signs.js';
import { MARKED_SKILL } from './skill-versions.js';
import { markColumns, markedFrom, readsSince } from './version-readers.js';
import {
  opens,
  ownsAs,
  THING_COLUMNS,
  toThing,
  type SteppedThings,
  type Thing,
  type ThingError,
  type ThingRow,
  type ThingStep,
  type Things,
} from './things.js';

export const SKILL_LIMITS = {
  /** Знаков в тексте скилла. */
  text: 100_000,
  /** Знаков в «когда применять» (Т10.47). */
  whenToUse: 200,
  page: 50,
  pageMax: 200,
} as const;

/** Скилл в списке: вещь и её хозяин (рядом с одноимёнными стоит хозяин, Т10.32), без текста. */
export interface SkillItem extends Thing {
  readonly author: { readonly id: string; readonly email: string };
  readonly mine: boolean;
  /** Правит имя и текст: автор и Мастер, личный скилл — только автор. Уровни доступа к скиллу — карточка 6.6. */
  readonly canEdit: boolean;
  readonly updatedAt: Date;
  /** Когда применять (Т10.47); null — автор не написал. */
  readonly whenToUse: string | null;
  /** Кто-то другой правил скилл с тех пор, как человек его видел или, если не открывал, застал открытым (Т10.19, Т10.43). */
  readonly updated: boolean;
  /** Правки после этой для человека новые: видел до неё или с неё скилл застал; null — сравнивать не с чем. */
  readonly seenRevision: number | null;
}

export interface Skill extends SkillItem {
  readonly text: string;
  /** Признаки выполнения (Т07.18): видны каждому, кому открыт скилл. */
  readonly signs: readonly SkillSign[];
  /** Номер правки имени, текста, «когда применять» или признаков; 0 — скилл создан до 6.1 и ещё не правлен. */
  readonly revision: number;
}

/** Версия — правка имени, текста, «когда применять» или признаков; номер тот же, что revision. Не меняется и не удаляется. */
export interface SkillVersionItem {
  readonly number: number;
  readonly title: string;
  readonly whenToUse: string | null;
  /** Кто правил; null — неизвестно (правка до 6.3) или человека больше нет. */
  readonly author: { readonly id: string; readonly email: string } | null;
  readonly createdAt: Date;
  /** Что изменилось против предыдущей; null — предыдущей в истории нет или она человеку не видна. */
  readonly changed: readonly ('title' | 'text' | 'whenToUse' | 'signs')[] | null;
  /** Версия, текст и признаки которой вернул откат; скрытой от человека версии здесь нет. */
  readonly restoredFrom: number | null;
}

export interface SkillVersion extends SkillVersionItem {
  readonly text: string;
  readonly signs: readonly SkillSign[];
  /** Изменённые места текста против предыдущей версии; null — предыдущей нет или она человеку не видна. */
  readonly diff: readonly LineChange[] | null;
}

export interface SkillVersionPage {
  readonly items: SkillVersionItem[];
  /** Номер, после которого продолжать; null — это всё. */
  readonly next: number | null;
}

export interface NewSkill {
  readonly title: unknown;
  readonly text: unknown;
  /** Нет, null или пустое — не написано. */
  readonly whenToUse?: unknown;
  readonly signs?: readonly SkillSign[];
  readonly categoryIds: unknown;
  readonly visibility?: unknown;
}

export interface SkillPatch {
  /** Номер правки, которую человек видел. */
  readonly revision: number;
  readonly title?: unknown;
  readonly text?: unknown;
  /** null или пустое — убрать. */
  readonly whenToUse?: unknown;
  /** Список целиком; пустой — убрать все. */
  readonly signs?: readonly SkillSign[];
}

export interface SkillQuery {
  readonly mine?: boolean;
  /** Часть имени без учёта регистра. */
  readonly query?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface SkillPage {
  /** chars — длина текста: пустой скилл у сообщения не назвать, большой может не поместиться (6.78). */
  readonly items: (SkillItem & { readonly chars: number })[];
  readonly next: string | null;
}

export type SkillError = ThingError | 'bad-text' | 'bad-when-to-use';
export type SkillFailure =
  | { readonly ok: false; readonly error: SkillError; readonly suggestion?: string }
  /** Скилл успели изменить: ничего не записано, рядом нынешний (Т09.72). */
  | { readonly ok: false; readonly error: 'changed'; readonly skill: Skill }
  /** Откат: текст и признаки и так такие. */
  | { readonly ok: false; readonly error: 'same' };
export type SkillResult<T> = { readonly ok: true; readonly value: T } | SkillFailure;

export interface Skills {
  /** Скиллы, которые человек открывает (Т10.04), новые первыми. Закрытые, видные только названием, — в общем поиске, не здесь. */
  list(actor: JournalActor, query?: SkillQuery): Promise<{ readonly ok: true; readonly value: SkillPage } | { readonly ok: false; readonly error: 'bad-cursor' }>;
  /** Не видит, нет такого или вещь другого вида — not-found; видит только названием — forbidden. */
  get(actor: JournalActor, id: string): Promise<SkillResult<Skill>>;
  /**
   * Создать скилл: нужно право роли (Т11.37). Категорию автор ставит сам, из доступных его роли (Т16.49); без неё — только
   * если доступных нет (Т16.50). Видимость называет человек или даёт выбранная категория, молчаливой видимости
   * по умолчанию нет (Т19.03).
   */
  create(actor: JournalActor, input: NewSkill): Promise<SkillResult<Skill>>;
  /** Исправить имя, текст, «когда применять» и признаки. Категории и видимость меняют общие адреса вещи. */
  update(actor: JournalActor, id: string, patch: SkillPatch): Promise<SkillResult<Skill>>;
  /**
   * Версии, новые первыми. Автор видит все, Мастер — все, кроме написанных, пока скилл был личным; остальные — правки с тех пор, как скилл им открыли, и текст, который
   * тогда застали (Т10.39, Т10.41); более ранних для них нет. before — только версии с меньшим номером.
   */
  versions(actor: JournalActor, id: string, query?: { readonly limit?: number; readonly before?: number }): Promise<SkillResult<SkillVersionPage>>;
  version(actor: JournalActor, id: string, number: number): Promise<SkillResult<SkillVersion>>;
  /** Вернуть текст и признаки прошлой версии новой правкой (Т10.20); имя и «когда применять» остаются нынешними (Т10.42). Кто правит скилл, тот и откатывает. */
  restore(actor: JournalActor, id: string, number: number, revision: number): Promise<SkillResult<Skill>>;
  /** Человек видел скилл до этой правки: пометка снимается, а назад увиденное не идёт. */
  seen(actor: JournalActor, id: string, revision: number): Promise<SkillResult<void>>;
}

interface SkillRow extends ThingRow {
  whenToUse: string | null;
  authorEmail: string;
  updatedAt: Date;
  updated: boolean;
  seenRevision: number | null;
}

interface VersionRow {
  number: number;
  title: string;
  whenToUse: string | null;
  authorId: string | null;
  authorEmail: string | null;
  createdAt: Date;
  restoredFrom: number | null;
  first: boolean;
  newTitle: boolean;
  newText: boolean;
  newWhen: boolean;
  newSigns: boolean;
}

const seenBy = (viewer: string): string => markColumns(MARKED_SKILL, viewer);
const SEEN = (viewer: string): string => markedFrom(MARKED_SKILL, viewer);

/** Номера идут подряд: предыдущая — с номером на единицу меньше. Раньше $2 для человека ничего нет, и сравнить с тем нельзя. */
const VERSION = `v."number", v."title", v."whenToUse", v."authorId", u."email" AS "authorEmail", v."createdAt", CASE WHEN v."restoredFrom" >= $2 THEN v."restoredFrom" END AS "restoredFrom",
  p."number" IS NULL AS "first", v."title" IS DISTINCT FROM p."title" AS "newTitle", v."text" IS DISTINCT FROM p."text" AS "newText", v."whenToUse" IS DISTINCT FROM p."whenToUse" AS "newWhen", v."signs" <> coalesce(p."signs", '[]') AS "newSigns"`;
const VERSIONS = `"skill_version" v LEFT JOIN "skill_version" p ON p."skillId" = v."skillId" AND p."number" = v."number" - 1 AND p."number" >= $2 LEFT JOIN "user" u ON u."id" = v."authorId"`;

const toVersion = (r: VersionRow): SkillVersionItem => ({
  number: r.number,
  title: r.title,
  whenToUse: r.whenToUse,
  author: r.authorId === null || r.authorEmail === null ? null : { id: r.authorId, email: r.authorEmail },
  createdAt: r.createdAt,
  // У первой версии сравнивать не с чем: новым считается всё, что в ней есть.
  changed:
    r.first && r.number !== 1
      ? null
      : [...(r.newTitle ? (['title'] as const) : []), ...(r.newText ? (['text'] as const) : []), ...(r.newWhen ? (['whenToUse'] as const) : []), ...(r.newSigns ? (['signs'] as const) : [])],
  restoredFrom: r.restoredFrom,
});

const AT_TEXT = `to_char(t."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Текст кладётся как написан; пустой или из одних пробелов — не текст. Знак NUL PostgreSQL не хранит. */
function skillText(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' && v.length <= SKILL_LIMITS.text && !v.includes('\0') ? v : null;
}

/** «Когда применять»: пустое — null, негодное — undefined. */
function skillWhen(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.includes('\0')) return undefined;
  const t = v.trim();
  return t.length > SKILL_LIMITS.whenToUse ? undefined : t === '' ? null : t;
}

const NOT_FOUND = { ok: false, error: 'not-found' } as const;

/** То, что правят в самом скилле; имя — у вещи. */
interface Body {
  readonly text: string;
  readonly whenToUse: string | null;
  readonly signs: readonly SkillSign[];
}
const EMPTY: Body = { text: '', whenToUse: null, signs: [] };

/** Журнал знает, что признаки меняли, но не какие: в них слова автора. */
const signsChange = (was: readonly SkillSign[], now: readonly SkillSign[]) =>
  sameSigns(was, now) ? {} : { signs: { after: now.length === 0 ? 'none' : was.length === 0 ? 'set' : 'replaced' } };

export function createSkills(pool: pg.Pool, things: Things & SteppedThings): Skills {
  async function isSkill(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    return ((await pool.query(`SELECT 1 FROM "thing" WHERE "id" = $1 AND "kind" = 'skill'`, [id])).rowCount ?? 0) > 0;
  }

  async function get(actor: JournalActor, id: string): Promise<SkillResult<Skill>> {
    if (!(await isSkill(id))) return NOT_FOUND;
    const thing = await things.get(actor, id);
    if (!thing.ok) return thing;
    const r = await pool.query<{ email: string; master: boolean; text: string | null; whenToUse: string | null; signs: SkillSign[] | null; revision: number | null; updatedAt: Date | null; updated: boolean; seenRevision: number | null }>(
      `SELECT u."email", s."text", s."whenToUse", s."signs", s."revision", s."updatedAt", ${seenBy('$2')},
              EXISTS (SELECT 1 FROM "installation" WHERE "masterUserId" = $2) AS "master"
         FROM "thing" t JOIN "user" u ON u."id" = t."authorId" LEFT JOIN "skill" s ON s."id" = t."id" ${SEEN('$2')} WHERE t."id" = $1`,
      [id, actor.id],
    );
    const row = r.rows[0];
    if (row === undefined) return NOT_FOUND;
    const mine = thing.value.authorId === actor.id;
    return {
      ok: true,
      value: {
        ...thing.value,
        author: { id: thing.value.authorId, email: row.email },
        mine,
        canEdit: ownsAs(row.master, actor.id, thing.value),
        updatedAt: row.updatedAt ?? thing.value.createdAt,
        whenToUse: row.whenToUse,
        updated: row.updated,
        seenRevision: row.seenRevision,
        text: row.text ?? '',
        signs: row.signs ?? [],
        revision: row.revision ?? 0,
      },
    };
  }

  /** Открыт ли скилл человеку: тот же отказ, что у самого скилла. */
  async function opened(actor: JournalActor, id: string): Promise<SkillResult<Thing>> {
    return (await isSkill(id)) ? things.get(actor, id) : NOT_FOUND;
  }

  /** Первая видимая человеку версия (Т10.39, Т10.41): автору — с начала истории, остальным — с открытия; неличный скилл Мастеру открыт сразу. */
  async function firstSeen(q: pg.Pool | pg.PoolClient, actor: JournalActor, id: string): Promise<number> {
    const r = await q.query<{ mine: boolean; revision: number | null }>('SELECT t."authorId" = $2 AS "mine", s."revision" FROM "thing" t LEFT JOIN "skill" s ON s."id" = t."id" WHERE t."id" = $1', [id, actor.id]);
    return r.rows[0]?.mine === true ? 1 : readsSince(q, id, actor.id, r.rows[0]?.revision ?? 1);
  }

  const upsertText = (client: pg.PoolClient, id: string, now: Body, revision: number) =>
    client.query(
      `INSERT INTO "skill" ("id", "text", "whenToUse", "signs", "revision") VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("id") DO UPDATE SET "text" = excluded."text", "whenToUse" = excluded."whenToUse", "signs" = excluded."signs", "revision" = excluded."revision", "updatedAt" = now()`,
      [id, now.text, now.whenToUse, JSON.stringify(now.signs), revision],
    );

  /** Нынешнее содержимое и номер под замком вещи; у скилла прежних версий строки нет. */
  async function current(client: pg.PoolClient, id: string): Promise<Body & { readonly revision: number }> {
    const r = await client.query<Body & { revision: number }>('SELECT "text", "whenToUse", "signs", "revision" FROM "skill" WHERE "id" = $1', [id]);
    return r.rows[0] ?? { ...EMPTY, revision: 0 };
  }

  async function changedNow(actor: JournalActor, id: string): Promise<SkillFailure> {
    const now = await get(actor, id);
    return now.ok ? { ok: false, error: 'changed', skill: now.value } : now;
  }

  return {
    async list(actor, { mine = false, query = '', limit = SKILL_LIMITS.page, cursor } = {}) {
      const from = cursor === undefined ? null : decodeCursor(cursor);
      if (cursor !== undefined && from === null) return { ok: false, error: 'bad-cursor' };
      if (!isUuid(actor.id)) return { ok: true, value: { items: [], next: null } };
      const access = await loadAccess(pool, actor.id);
      const tree = await loadTree(pool, access);
      const size = Math.min(Math.max(1, Math.trunc(limit)), SKILL_LIMITS.pageMax);
      const q = query.trim();
      const r = await pool.query<SkillRow & { at: string; chars: number }>(
        `SELECT ${THING_COLUMNS}, u."email" AS "authorEmail", coalesce(s."updatedAt", t."createdAt") AS "updatedAt", s."whenToUse", coalesce(length(s."text"), 0) AS "chars", ${seenBy('$1')}, ${AT_TEXT} AS "at"
           FROM "thing" t JOIN "user" u ON u."id" = t."authorId" LEFT JOIN "skill" s ON s."id" = t."id" ${SEEN('$1')}
          WHERE t."kind" = 'skill' AND NOT t."system" AND ${opens('t', '$1', '$2')}
            AND (NOT $3::boolean OR t."authorId" = $1)
            AND ($4 = '' OR t."title" ILIKE $5)
            AND ($6::timestamptz IS NULL OR (t."createdAt", t."id") < ($6::timestamptz, $7::uuid))
          ORDER BY t."createdAt" DESC, t."id" DESC LIMIT $8`,
        [actor.id, access.master, mine, q, likePattern(q), from?.at ?? null, from?.id ?? null, size + 1],
      );
      const rows = r.rows.slice(0, size);
      const last = r.rows.length > size ? rows.at(-1) : undefined;
      return {
        ok: true,
        value: {
          items: rows.map((row) => ({
            ...toThing(row, tree),
            author: { id: row.authorId, email: row.authorEmail },
            mine: row.authorId === actor.id,
            canEdit: ownsAs(access.master, actor.id, row),
            updatedAt: row.updatedAt,
            whenToUse: row.whenToUse,
            updated: row.updated,
            seenRevision: row.seenRevision,
            chars: row.chars,
          })),
          next: last ? encodeCursor(last.at, last.id) : null,
        },
      };
    },

    get,

    async create(actor, input) {
      const text = skillText(input.text);
      if (text === null) return { ok: false, error: 'bad-text' };
      const whenToUse = skillWhen(input.whenToUse);
      if (whenToUse === undefined) return { ok: false, error: 'bad-when-to-use' };
      if (!Array.isArray(input.categoryIds)) return { ok: false, error: 'bad-category' };
      const { title, categoryIds, visibility, signs = [] } = input;
      const made = await things.createStep<'bad-visibility' | 'bad-category'>(actor, { kind: 'skill', title, categoryIds, ...(visibility === undefined ? {} : { visibility }) }, {}, {
        gate: async (_client, { after, tree, visibilityFrom }) => {
          // Без категории — только когда выбрать не из чего (Т16.50).
          if (after.categoryIds.length === 0 && [...tree.nodes.keys()].some(tree.canAssignOwn)) return 'bad-category';
          return visibility === undefined && visibilityFrom === null ? 'bad-visibility' : null;
        },
        done: async (client, id) => {
          await client.query('INSERT INTO "skill" ("id", "text", "whenToUse", "signs", "revision") VALUES ($1, $2, $3, $4, 1)', [id, text, whenToUse, JSON.stringify(signs)]);
        },
        // Текст в журнал не пишется: только отметка, что он есть.
        entry: { change: { text: { after: 'set' }, ...(whenToUse === null ? {} : { 'when-to-use': { after: 'set' } }), ...signsChange([], signs) } },
      });
      return made.ok ? get(actor, made.value.id) : made;
    },

    async update(actor, id, patch) {
      const text = patch.text === undefined ? undefined : skillText(patch.text);
      if (text === null) return { ok: false, error: 'bad-text' };
      const whenToUse = skillWhen(patch.whenToUse);
      if (whenToUse === undefined) return { ok: false, error: 'bad-when-to-use' };
      if (!(await isSkill(id))) return NOT_FOUND;
      let writes = false;
      let next = EMPTY;
      const step: { -readonly [K in keyof ThingStep<'changed'>]: ThingStep<'changed'>[K] } = {
        // Вещь уже под замком: правки одного скилла идут по очереди, и номер сверяется с последним записанным.
        gate: async (client) => {
          const now = await current(client, id);
          if (now.revision !== patch.revision) return 'changed';
          next = { text: text ?? now.text, whenToUse: patch.whenToUse === undefined ? now.whenToUse : whenToUse, signs: patch.signs ?? now.signs };
          const change = {
            ...(next.text === now.text ? {} : { text: { after: now.text === '' ? 'set' : 'replaced' } }),
            ...(next.whenToUse === now.whenToUse ? {} : { 'when-to-use': { after: next.whenToUse === null ? 'none' : now.whenToUse === null ? 'set' : 'replaced' } }),
            ...signsChange(now.signs, next.signs),
          };
          writes = Object.keys(change).length > 0;
          if (writes) step.entry = { change };
          return null;
        },
        done: async (client) => {
          // Всё, что изменилось одним сохранением, вместе с именем — одна правка: номер от имени уже мог вырасти.
          if (writes) await upsertText(client, id, next, patch.revision + 1);
        },
      };
      const r = await things.updateStep<'changed'>(actor, id, patch.title === undefined ? {} : { title: patch.title }, step);
      if (r.ok) return get(actor, id);
      if (r.error !== 'changed') return { ok: false, error: r.error, ...(r.suggestion === undefined ? {} : { suggestion: r.suggestion }) };
      return changedNow(actor, id);
    },

    async versions(actor, id, { limit = SKILL_LIMITS.page, before } = {}) {
      const may = await opened(actor, id);
      if (!may.ok) return may;
      const size = Math.min(Math.max(1, Math.trunc(limit)), SKILL_LIMITS.pageMax);
      const r = await pool.query<VersionRow>(
        `SELECT ${VERSION} FROM ${VERSIONS} WHERE v."skillId" = $1 AND v."number" >= $2 AND ($3::integer IS NULL OR v."number" < $3) ORDER BY v."number" DESC LIMIT $4`,
        [id, await firstSeen(pool, actor, id), before ?? null, size + 1],
      );
      const rows = r.rows.slice(0, size);
      return { ok: true, value: { items: rows.map(toVersion), next: r.rows.length > size ? (rows.at(-1)?.number ?? null) : null } };
    },

    async version(actor, id, number) {
      const may = await opened(actor, id);
      if (!may.ok) return may;
      const r = await pool.query<VersionRow & { text: string; signs: SkillSign[]; was: string | null }>(
        `SELECT ${VERSION}, v."text", v."signs", p."text" AS "was" FROM ${VERSIONS} WHERE v."skillId" = $1 AND v."number" >= $2 AND v."number" = $3`,
        [id, await firstSeen(pool, actor, id), number],
      );
      const row = r.rows[0];
      if (row === undefined) return NOT_FOUND;
      return { ok: true, value: { ...toVersion(row), text: row.text, signs: row.signs, diff: row.was === null ? null : lineDiff(row.was, row.text) } };
    },

    async restore(actor, id, number, revision) {
      if (!(await isSkill(id))) return NOT_FOUND;
      let next = EMPTY;
      const step: { -readonly [K in keyof ThingStep<'changed' | 'same' | 'not-found'>]: ThingStep<'changed' | 'same' | 'not-found'>[K] } = {
        gate: async (client) => {
          const now = await current(client, id);
          if (now.revision !== revision) return 'changed';
          // Граница та же, что у просмотра (Т10.41): версии раньше неё для человека нет.
          const v = (await client.query<{ text: string; signs: SkillSign[] }>('SELECT "text", "signs" FROM "skill_version" WHERE "skillId" = $1 AND "number" = $2 AND "number" >= $3', [id, number, await firstSeen(client, actor, id)])).rows[0];
          if (v === undefined) return 'not-found';
          next = { text: v.text, whenToUse: now.whenToUse, signs: v.signs };
          const change = { ...(next.text === now.text ? {} : { text: { after: 'replaced' } }), ...signsChange(now.signs, next.signs) };
          step.entry = { change };
          return Object.keys(change).length === 0 ? 'same' : null;
        },
        done: async (client) => void (await upsertText(client, id, next, revision + 1)),
        restoredFrom: number,
      };
      const r = await things.updateStep(actor, id, {}, step);
      if (r.ok) return get(actor, id);
      return r.error === 'changed' ? changedNow(actor, id) : { ok: false, error: r.error };
    },

    async seen(actor, id, revision) {
      const may = await opened(actor, id);
      if (!may.ok) return may;
      // Номера из будущего нет: увиденным считается не больше нынешнего.
      await pool.query(
        `INSERT INTO "skill_seen" AS n ("skillId", "personId", "revision")
         SELECT t."id", $2, least($3::integer, coalesce(s."revision", 0)) FROM "thing" t LEFT JOIN "skill" s ON s."id" = t."id" WHERE t."id" = $1
         ON CONFLICT ("skillId", "personId") DO UPDATE SET "revision" = greatest(n."revision", excluded."revision")`,
        [id, actor.id, revision],
      );
      return { ok: true, value: undefined };
    },
  };
}
