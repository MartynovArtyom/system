// Скиллы (карточка 6.1; Т09.72, Т10.04, Т10.15, Т10.28, Т10.32, Т10.33, Т11.37, Т16.49, Т16.50, Т19.03). Договор — #292
// 7960010007, решения 7960025159 и 7960090709. Скилл — вещь: имя, категории, видимость и правило «кто открывает» — в things.ts, здесь только его текст.
// Создание и правка идут теми же createStep и updateStep, одной транзакцией с вещью и записью журнала.
import type pg from 'pg';
import { loadAccess, loadTree } from './access.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { isUuid, likePattern, type JournalActor } from './journal.js';
import {
  opens,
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
  /** Правит имя и текст: автор и Мастер. Уровни доступа к скиллу — карточка 6.6. */
  readonly canEdit: boolean;
  readonly updatedAt: Date;
  /** Когда применять (Т10.47); null — автор не написал. */
  readonly whenToUse: string | null;
}

export interface Skill extends SkillItem {
  readonly text: string;
  /** Номер правки имени, текста или «когда применять»; 0 — скилл создан до 6.1 и ещё не правлен. */
  readonly revision: number;
}

export interface NewSkill {
  readonly title: unknown;
  readonly text: unknown;
  /** Нет, null или пустое — не написано. */
  readonly whenToUse?: unknown;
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
}

export interface SkillQuery {
  readonly mine?: boolean;
  /** Часть имени без учёта регистра. */
  readonly query?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface SkillPage {
  readonly items: SkillItem[];
  readonly next: string | null;
}

export type SkillError = ThingError | 'bad-text' | 'bad-when-to-use';
export type SkillFailure =
  | { readonly ok: false; readonly error: SkillError; readonly suggestion?: string }
  /** Скилл успели изменить: ничего не записано, рядом нынешний (Т09.72). */
  | { readonly ok: false; readonly error: 'changed'; readonly skill: Skill };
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
  /** Исправить имя, текст и «когда применять». Категории и видимость меняют общие адреса вещи. */
  update(actor: JournalActor, id: string, patch: SkillPatch): Promise<SkillResult<Skill>>;
}

interface SkillRow extends ThingRow {
  whenToUse: string | null;
  authorEmail: string;
  updatedAt: Date;
}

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

export function createSkills(pool: pg.Pool, things: Things & SteppedThings): Skills {
  async function isSkill(id: string): Promise<boolean> {
    if (!isUuid(id)) return false;
    return ((await pool.query(`SELECT 1 FROM "thing" WHERE "id" = $1 AND "kind" = 'skill'`, [id])).rowCount ?? 0) > 0;
  }

  async function get(actor: JournalActor, id: string): Promise<SkillResult<Skill>> {
    if (!(await isSkill(id))) return NOT_FOUND;
    const thing = await things.get(actor, id);
    if (!thing.ok) return thing;
    const r = await pool.query<{ email: string; master: boolean; text: string | null; whenToUse: string | null; revision: number | null; updatedAt: Date | null }>(
      `SELECT u."email", s."text", s."whenToUse", s."revision", s."updatedAt",
              EXISTS (SELECT 1 FROM "installation" WHERE "masterUserId" = $2) AS "master"
         FROM "thing" t JOIN "user" u ON u."id" = t."authorId" LEFT JOIN "skill" s ON s."id" = t."id" WHERE t."id" = $1`,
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
        canEdit: mine || row.master,
        updatedAt: row.updatedAt ?? thing.value.createdAt,
        whenToUse: row.whenToUse,
        text: row.text ?? '',
        revision: row.revision ?? 0,
      },
    };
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
      const r = await pool.query<SkillRow & { at: string }>(
        `SELECT ${THING_COLUMNS}, u."email" AS "authorEmail", coalesce(s."updatedAt", t."createdAt") AS "updatedAt", s."whenToUse", ${AT_TEXT} AS "at"
           FROM "thing" t JOIN "user" u ON u."id" = t."authorId" LEFT JOIN "skill" s ON s."id" = t."id"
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
            canEdit: row.authorId === actor.id || access.master,
            updatedAt: row.updatedAt,
            whenToUse: row.whenToUse,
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
      const { title, categoryIds, visibility } = input;
      const made = await things.createStep<'bad-visibility' | 'bad-category'>(actor, { kind: 'skill', title, categoryIds, ...(visibility === undefined ? {} : { visibility }) }, {}, {
        gate: async (_client, { after, tree, visibilityFrom }) => {
          // Без категории — только когда выбрать не из чего (Т16.50).
          if (after.categoryIds.length === 0 && [...tree.nodes.keys()].some(tree.canAssignOwn)) return 'bad-category';
          return visibility === undefined && visibilityFrom === null ? 'bad-visibility' : null;
        },
        done: async (client, id) => {
          await client.query('INSERT INTO "skill" ("id", "text", "whenToUse", "revision") VALUES ($1, $2, $3, 1)', [id, text, whenToUse]);
        },
        // Текст в журнал не пишется: только отметка, что он есть.
        entry: { change: { text: { after: 'set' }, ...(whenToUse === null ? {} : { 'when-to-use': { after: 'set' } }) } },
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
      let next: { text: string; whenToUse: string | null } = { text: '', whenToUse: null };
      const step: { -readonly [K in keyof ThingStep<'changed'>]: ThingStep<'changed'>[K] } = {
        // Вещь уже под замком: правки одного скилла идут по очереди, и номер сверяется с последним записанным.
        gate: async (client) => {
          const r = await client.query<{ text: string; whenToUse: string | null; revision: number }>('SELECT "text", "whenToUse", "revision" FROM "skill" WHERE "id" = $1', [id]);
          const now = r.rows[0] ?? { text: '', whenToUse: null, revision: 0 };
          if (now.revision !== patch.revision) return 'changed';
          next = { text: text ?? now.text, whenToUse: patch.whenToUse === undefined ? now.whenToUse : whenToUse };
          const change = {
            ...(next.text === now.text ? {} : { text: { after: now.text === '' ? 'set' : 'replaced' } }),
            ...(next.whenToUse === now.whenToUse ? {} : { 'when-to-use': { after: next.whenToUse === null ? 'none' : now.whenToUse === null ? 'set' : 'replaced' } }),
          };
          writes = Object.keys(change).length > 0;
          if (writes) step.entry = { change };
          return null;
        },
        done: async (client) => {
          if (!writes) return;
          // Имя, текст и «когда применять» одним сохранением — одна правка: номер от имени уже мог вырасти.
          await client.query(
            `INSERT INTO "skill" ("id", "text", "whenToUse", "revision") VALUES ($1, $2, $3, $4)
             ON CONFLICT ("id") DO UPDATE SET "text" = excluded."text", "whenToUse" = excluded."whenToUse", "revision" = excluded."revision", "updatedAt" = now()`,
            [id, next.text, next.whenToUse, patch.revision + 1],
          );
        },
      };
      const r = await things.updateStep<'changed'>(actor, id, patch.title === undefined ? {} : { title: patch.title }, step);
      if (r.ok) return get(actor, id);
      if (r.error !== 'changed') return { ok: false, error: r.error, ...(r.suggestion === undefined ? {} : { suggestion: r.suggestion }) };
      const now = await get(actor, id);
      return now.ok ? { ok: false, error: 'changed', skill: now.value } : now;
    },
  };
}
