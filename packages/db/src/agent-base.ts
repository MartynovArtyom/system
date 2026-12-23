// Агент и база (карточка 5.10; Т16.06, Т16.08, Т16.33, Т16.36; договор #272 7949171831, решение 7949186165).
// Инструменты модели не меняют ни категорий, ни видимости: они создают предложение. Выполняет его ответ человека — отдельным
// запросом с его сессией, и права при этом считаются заново. Круг видящих стал шире показанного — не выполняется ничего.
// Своего правила видимости здесь нет: opens, grants, placeThing и правка вещи — из things.ts.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { isLooser, loadAccess, loadTree, type CategoryTree } from './access.js';
import { openText } from './base.js';
import { FILE_FORMAT_VERSION, FILE_LIMITS, SPACE_LOCK, usedBytes } from './files.js';
import { isUuid, type FieldChange, type Journal, type JournalActor, type JournalRecord } from './journal.js';
import { thingAllowed, type MemoryReader } from './memory.js';
import { KeysUnavailableError, openSealedNames, vaultShut, type PersonalKeys } from './personal-key.js';
import { cleanIds, grants, isVisibility, opens, type SteppedThings, type ThingError, type ThingKind, type ThingPlan, type ThingStep, type ThingVisibility } from './things.js';
import { SUBTYPED, firstLine, isFileType, loadSubtypes, typeOfFile, withPersonalSubtypes } from './types.js';

/** Пределы исполнителя (договор #272, п. 2), не строки ТЗ. */
export const PROPOSAL_LIMITS = {
  /** Предложений в одном ответе агента. */
  perAnswer: 3,
  /** Неотвеченных в одном чате. */
  openPerChat: 20,
  /** Новых в час на человека. */
  perHour: 30,
  lifeHours: 24,
  /** Категорий в одном списке. */
  categories: 200,
  /** Знаков извлечённого текста в get_thing. */
  text: 4_000,
  /** Последних предложений чата в конце запроса к модели. */
  recent: 5,
  /** Файлов с нераспознанным подтипом там же. */
  untyped: 5,
} as const;

export const PROPOSAL_STATES = ['open', 'accepted', 'declined', 'expired'] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];
export type ProposalKind = 'put' | 'change';

/** Кто видит вещь. Автор видит всегда. */
export interface Audience {
  /** Мастер открывает всё, кроме личного по происхождению. */
  readonly master: boolean;
  readonly roles: readonly { readonly id: string; readonly name: string; readonly builtin: string | null }[];
  /** Со сколькими людьми вещью поделились. */
  readonly people: number;
  /** Остальные видят её название. */
  readonly title: boolean;
}

export interface Proposal {
  readonly id: string;
  readonly messageId: string;
  readonly kind: ProposalKind;
  readonly state: ProposalState;
  /** null — вещи больше нет или она человеку закрыта. */
  readonly thing: { readonly id: string; readonly kind: ThingKind; readonly title: string; readonly type: string; readonly subtype: string | null } | null;
  /** Категории после «да», из видимых человеку: id и путь. */
  readonly categories: readonly CategoryPath[];
  /** Категории сейчас; у личного файла их нет. */
  readonly categoriesNow: readonly CategoryPath[];
  readonly visibility: ThingVisibility;
  readonly seenNow: Audience;
  readonly seenAfter: Audience;
  readonly expiresAt: Date;
  /** Что получилось: вещь или её рабочая копия. */
  readonly resultId: string | null;
}

export interface CategoryPath {
  readonly id: string;
  readonly path: string;
}

/** Кто и где: чат и сообщение агента обязательны, предложение живёт под ответом. */
export interface AgentPlace extends MemoryReader {
  readonly chatId: string;
  readonly messageId: string;
}

export interface AgentThing {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly type: string;
  readonly subtype: string | null;
  readonly visibility: ThingVisibility;
  readonly personal: boolean;
  readonly categories: readonly CategoryPath[];
  /** Начало извлечённого текста (5.6); нет — null. */
  readonly text: string | null;
  readonly more: boolean;
}

export type ProposeError = ThingError | 'too-many' | 'nothing' | 'unknown-type';
export type ProposeResult = { readonly ok: true; readonly value: Proposal } | { readonly ok: false; readonly error: ProposeError };

export interface ProposalAnswer {
  readonly answer: 'yes' | 'no';
  /** Правка перед «да»: полный список категорий и видимость. */
  readonly categoryIds?: unknown;
  readonly visibility?: unknown;
}

/** Байты рабочей копии: их кладёт сервер, шов байтов не видит. */
export interface CopyBytes {
  copy(source: { readonly id: string; readonly sizeBytes: number; readonly key: Buffer }, id: string): Promise<'ok' | 'no-space' | 'missing'>;
  drop(id: string): Promise<void>;
}

export type AnswerError = ThingError | 'answered' | 'expired' | 'changed' | 'no-space' | 'missing';
export type AnswerResult = { readonly ok: true; readonly value: Proposal } | { readonly ok: false; readonly error: AnswerError; readonly proposal?: Proposal };

export interface AgentBase {
  /** Категории, которые человек видит и вправе присвоить. */
  categories(reader: AgentPlace): Promise<{ readonly items: readonly CategoryPath[]; readonly more: boolean }>;
  /** Вещь для агента; чужая, скрытая, удалённая, на проверке и несуществующая — одинаково null. Пишется в журнал. */
  thing(reader: AgentPlace, id: string): Promise<AgentThing | null>;
  /** Предложить положить файл в базу. */
  put(reader: AgentPlace, fileId: string, input: { readonly categoryIds?: unknown; readonly visibility?: unknown; readonly type?: unknown; readonly subtype?: unknown }): Promise<ProposeResult>;
  /** Предложить сменить категории или видимость. */
  change(reader: AgentPlace, id: string, input: { readonly add?: unknown; readonly remove?: unknown; readonly visibility?: unknown }): Promise<ProposeResult>;
  /** Поставить тип: на доступ он не влияет (Т16.35), поэтому сразу. */
  setType(reader: AgentPlace, id: string, type: unknown, subtype: unknown): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: 'not-found' | 'forbidden' | 'unknown-type' }>;
  /** Предложения под сообщениями чата — только тому, кому на них отвечать. */
  ofMessages(actor: JournalActor, messageIds: readonly string[]): Promise<Map<string, Proposal[]>>;
  /** Для конца запроса к модели: последние предложения чата и файлы с нераспознанным подтипом. */
  context(actor: JournalActor, chatId: string): Promise<{ readonly proposals: readonly Proposal[]; readonly untyped: readonly { readonly id: string; readonly title: string }[] }>;
  /** Вещь, о которой пишет человек (about); закрыта ему или чату — null. */
  about(actor: JournalActor, chatId: string, id: string): Promise<{ readonly id: string; readonly title: string; readonly type: string; readonly subtype: string | null } | null>;
  /** Ответ человека. */
  answer(actor: JournalActor, chatId: string, id: string, answer: ProposalAnswer, bytes: CopyBytes): Promise<AnswerResult>;
}

type Q = pg.Pool | pg.PoolClient;

interface Circle {
  readonly categoryIds: readonly string[];
  readonly visibility: ThingVisibility;
  /** Роли, которым вещь открыта. */
  readonly roles: readonly string[];
  readonly people: readonly string[];
}
interface Shown {
  /** null — личный файл: его видит только автор. */
  readonly before: Circle | null;
  readonly after: Circle;
}

interface Row {
  id: string;
  chatId: string;
  messageId: string;
  agentId: string;
  personId: string;
  kind: ProposalKind;
  thingId: string;
  type: string | null;
  subtype: string | null;
  addCategoryIds: string[];
  removeCategoryIds: string[];
  visibility: ThingVisibility | null;
  shown: Shown;
  state: Exclude<ProposalState, 'expired'>;
  resultId: string | null;
  expiresAt: Date;
  expired: boolean;
}

const COLUMNS = `p."id", p."chatId", p."messageId", p."agentId", p."personId", p."kind", p."thingId", p."type", p."subtype",
  p."addCategoryIds"::text[] AS "addCategoryIds", p."removeCategoryIds"::text[] AS "removeCategoryIds", p."visibility", p."shown", p."state", p."resultId", p."expiresAt",
  (p."state" = 'open' AND p."expiresAt" <= now()) AS "expired"`;

/** Стал ли круг видящих шире показанного. */
function wider(shown: Circle, now: Circle): boolean {
  return isLooser(shown.visibility, now.visibility) || now.roles.some((r) => !shown.roles.includes(r)) || now.people.some((p) => !shown.people.includes(p));
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

const pathOf = (tree: CategoryTree, id: string): CategoryPath => ({
  id,
  path: tree
    .up(id)
    .filter((n) => tree.visible(n.id))
    .map((n) => n.name)
    .reverse()
    .join(' / '),
});

export function createAgentBase(pool: pg.Pool, journal: Journal, things: SteppedThings, keys?: PersonalKeys): AgentBase {
  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });
  const via = (agentId: string): NonNullable<JournalRecord['via']> => ({ kind: 'agent', id: agentId });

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

  async function eyes(q: Q, personId: string): Promise<{ master: boolean; tree: CategoryTree }> {
    const access = await loadAccess(q, personId);
    return { master: access.master, tree: await loadTree(q, access) };
  }

  interface Found {
    id: string;
    kind: ThingKind;
    title: string;
    type: string;
    subtype: string | null;
    visibility: ThingVisibility;
    personalOrigin: boolean;
    categoryIds: string[];
    nameSealed: Buffer | null;
    sealedKey: Buffer | null;
    mime: string | null;
    sizeBytes: string | null;
    grants: boolean;
  }

  const FOUND = `t."id", t."kind", t."title", t."type", t."subtype", t."visibility", t."personalOrigin",
    ARRAY(SELECT tc."categoryId"::text FROM "thing_category" tc WHERE tc."thingId" = t."id" ORDER BY tc."categoryId") AS "categoryIds",
    f."nameSealed", f."sealedKey", f."mime", f."sizeBytes"::text AS "sizeBytes"`;

  /**
   * Вещь, которую человек открывает и о которой можно говорить в этом чате (личное — только в личном чате, Т05.26). Имя личного файла
   * раскрыто; хранилище заперто — для агента вещи нет, как в памяти чата, а человеку (strict) — ошибка шва 2.4.
   */
  async function find(q: Q, actor: JournalActor, chatId: string, id: string, { lock = false, strict = false } = {}): Promise<Found | null> {
    if (!isUuid(id) || !isUuid(actor.id) || !isUuid(chatId)) return null;
    const chat = await q.query<{ personal: boolean }>('SELECT "personal" FROM "chat" WHERE "id" = $1 AND "ownerId" = $2', [chatId, actor.id]);
    if (chat.rows[0] === undefined) return null;
    const master = (await loadAccess(q, actor.id)).master;
    const r = await q.query<Found>(
      `SELECT ${FOUND}, ${grants('t', '$2', '$3')} AS "grants" FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
        WHERE t."id" = $1 AND NOT t."system" AND (f."id" IS NULL OR f."state" = 'ready')
          AND ${opens('t', '$2', '$3')} AND ${thingAllowed('t', '$2', chat.rows[0].personal)}
          AND NOT EXISTS (SELECT 1 FROM "chat" c WHERE c."id" = t."id" AND c."personal")${lock ? ' FOR UPDATE OF t' : ''}`,
      [id, actor.id, master],
    );
    const row = r.rows[0];
    if (row === undefined || row.nameSealed === null) return row ?? null;
    try {
      const names = await openSealedNames(keys, actor.id, [{ id: row.id, sealed: row.nameSealed }]);
      const [named] = await withPersonalSubtypes(q, [{ ...row, title: names.get(row.id) ?? row.title }], new Set(names.keys()));
      return named ?? null;
    } catch (err) {
      if (strict || !vaultShut(err)) throw err;
      return null;
    }
  }

  // ---- Карточка ----

  async function circle(q: Q, tree: CategoryTree, thingId: string | null, categoryIds: readonly string[], visibility: ThingVisibility): Promise<Circle> {
    const people = thingId === null ? [] : (await q.query<{ id: string }>('SELECT "userId" AS "id" FROM "thing_access" WHERE "thingId" = $1 ORDER BY 1', [thingId])).rows.map((x) => x.id);
    return { categoryIds, visibility, roles: visibility === 'personal' ? [] : [...tree.rolesOpening(categoryIds)].sort(), people };
  }

  async function shownOf(q: Q, plan: ThingPlan): Promise<Shown> {
    const { before, after, tree, thingId } = plan;
    return {
      before: before === null ? null : await circle(q, tree, thingId, before.categoryIds, before.visibility),
      after: await circle(q, tree, thingId, after.categoryIds, after.visibility),
    };
  }

  async function views(actor: JournalActor, rows: readonly Row[]): Promise<Proposal[]> {
    if (rows.length === 0) return [];
    const { master, tree } = await eyes(pool, actor.id);
    const ids = [...new Set(rows.map((r) => r.thingId))];
    const found = await pool.query<Pick<Found, 'id' | 'kind' | 'title' | 'type' | 'subtype' | 'nameSealed'>>(
      `SELECT t."id", t."kind", t."title", t."type", t."subtype", f."nameSealed" FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
        WHERE t."id" = ANY($3::uuid[]) AND ${opens('t', '$1', '$2')}`,
      [actor.id, master, ids],
    );
    let named = found.rows;
    try {
      const names = await openSealedNames(keys, actor.id, named.flatMap((r) => (r.nameSealed === null ? [] : [{ id: r.id, sealed: r.nameSealed }])));
      named = await withPersonalSubtypes(pool, named.map((r) => ({ ...r, title: names.get(r.id) ?? r.title })), new Set(names.keys()));
    } catch (err) {
      // Хранилище заперто: карточка остаётся, имя личного файла — код вида, как в списке вещей.
      if (!vaultShut(err)) throw err;
    }
    const thingOf = new Map(named.map((r) => [r.id, r]));
    const roles = await pool.query<{ id: string; name: string; builtin: string | null }>('SELECT "id", "name", "builtin" FROM "role" ORDER BY "name", "id"');
    const seen = (c: Circle | null): Audience =>
      c === null
        ? { master: false, roles: [], people: 0, title: false }
        : { master: true, roles: roles.rows.filter((r) => c.roles.includes(r.id)), people: c.people.length, title: c.visibility === 'public' };
    const paths = (c: Circle | null): CategoryPath[] => (c?.categoryIds ?? []).filter((id) => tree.visible(id)).map((id) => pathOf(tree, id));
    return rows.map((r) => {
      const t = thingOf.get(r.thingId);
      return {
        id: r.id,
        messageId: r.messageId,
        kind: r.kind,
        state: r.expired ? 'expired' : r.state,
        thing: t === undefined ? null : { id: t.id, kind: t.kind, title: t.title, type: r.type ?? t.type, subtype: r.type === null ? t.subtype : r.subtype },
        categories: paths(r.shown.after),
        categoriesNow: paths(r.shown.before),
        visibility: r.shown.after.visibility,
        seenNow: seen(r.shown.before),
        seenAfter: seen(r.shown.after),
        expiresAt: r.expiresAt,
        resultId: r.resultId,
      };
    });
  }

  async function one(actor: JournalActor, id: string): Promise<Proposal> {
    const r = await pool.query<Row>(`SELECT ${COLUMNS} FROM "agent_proposal" p WHERE p."id" = $1`, [id]);
    return (await views(actor, r.rows))[0] as Proposal;
  }

  /** Что предложено, для журнала: только id и коды, без имён файлов. */
  function proposed(id: string, kind: ProposalKind, shown: Shown, tree: CategoryTree): Record<string, FieldChange> {
    const names = (c: Circle | null): string[] => (c?.categoryIds ?? []).map((id) => tree.journalName(id)).sort();
    return {
      proposal: { after: id },
      kind: { after: kind },
      categories: { before: names(shown.before), after: names(shown.after) },
      visibility: { ...(shown.before === null ? {} : { before: shown.before.visibility }), after: shown.after.visibility },
    };
  }

  // ---- Предложить ----

  /** Проверки пройдены, вещь не тронута: записать предложение и журнал той же транзакцией. */
  function offer(reader: AgentPlace, kind: ProposalKind, thingId: string, choice: Pick<Row, 'type' | 'subtype' | 'addCategoryIds' | 'removeCategoryIds' | 'visibility'>, made: { id?: string }): ThingStep<'offered' | 'too-many' | 'nothing'> {
    return {
      gate: async (client, plan) => {
        const { before, after } = plan;
        if (before !== null && before.visibility === after.visibility && sameSet(before.categoryIds, after.categoryIds)) return 'nothing';
        // Предложения одного человека — по очереди: иначе пачка разом обошла бы пределы.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`agent-proposal:${reader.actor.id}`]);
        const n = (
          await client.query<{ answer: number; chat: number; hour: number }>(
            `SELECT count(*) FILTER (WHERE "messageId" = $2)::int AS "answer",
                    count(*) FILTER (WHERE "chatId" = $3 AND "state" = 'open' AND "expiresAt" > now())::int AS "chat",
                    count(*) FILTER (WHERE "createdAt" > now() - interval '1 hour')::int AS "hour"
               FROM "agent_proposal" WHERE "personId" = $1 AND "source" = 'agent'`,
            [reader.actor.id, reader.messageId, reader.chatId],
          )
        ).rows[0];
        if (n === undefined || n.answer >= PROPOSAL_LIMITS.perAnswer || n.chat >= PROPOSAL_LIMITS.openPerChat || n.hour >= PROPOSAL_LIMITS.perHour) return 'too-many';
        const shown = await shownOf(client, plan);
        const r = await client.query<{ id: string }>(
          `INSERT INTO "agent_proposal" ("chatId", "messageId", "agentId", "personId", "kind", "thingId", "type", "subtype", "addCategoryIds", "removeCategoryIds", "visibility", "shown", "expiresAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(hours => $13)) RETURNING "id"`,
          [
            reader.chatId, reader.messageId, reader.agentId, reader.actor.id, kind, thingId, choice.type, choice.subtype,
            choice.addCategoryIds, choice.removeCategoryIds, choice.visibility, JSON.stringify(shown), PROPOSAL_LIMITS.lifeHours,
          ],
        );
        made.id = r.rows[0]?.id as string;
        await journal.record({
          action: 'agent.proposed',
          person: person(reader.actor),
          via: via(reader.agentId),
          place: { chatId: reader.chatId, messageId: reader.messageId },
          object: { type: 'thing', id: thingId },
          change: proposed(made.id, kind, shown, plan.tree),
        });
        return 'offered';
      },
    };
  }

  /** Тип и подтип из просьбы: не названы — null; такого нет — unknown-type. */
  async function askedType(type: unknown, subtype: unknown): Promise<{ type: string | null; subtype: string | null } | 'unknown-type'> {
    if (type === undefined && subtype === undefined) return { type: null, subtype: null };
    const t = type ?? SUBTYPED;
    if (!isFileType(t)) return 'unknown-type';
    if (subtype === undefined || subtype === null || subtype === '') return { type: t, subtype: null };
    if (t !== SUBTYPED || typeof subtype !== 'string' || !(await loadSubtypes(pool)).some((s) => s.code === subtype)) return 'unknown-type';
    return { type: t, subtype };
  }

  async function finish(actor: JournalActor, result: { readonly ok: true } | { readonly ok: false; readonly error: ThingError | 'offered' | 'too-many' | 'nothing' }, made: { id?: string }): Promise<ProposeResult> {
    if (result.ok) throw new Error('предложение: вещь изменена без ответа человека');
    if (result.error !== 'offered') return { ok: false, error: result.error };
    return { ok: true, value: await one(actor, made.id as string) };
  }

  /** Полный список категорий после правки, из видимых человеку: такой ждёт правка вещи. */
  async function visibleNow(actor: JournalActor, ids: readonly string[]): Promise<string[]> {
    const { tree } = await eyes(pool, actor.id);
    return ids.filter((id) => tree.visible(id));
  }

  const patchOf = (now: readonly string[], c: Pick<Row, 'addCategoryIds' | 'removeCategoryIds' | 'visibility'>) => ({
    categoryIds: [...new Set([...now, ...c.addCategoryIds])].filter((id) => !c.removeCategoryIds.includes(id)),
    ...(c.visibility !== null ? { visibility: c.visibility } : {}),
  });

  return {
    async categories(reader) {
      if (!isUuid(reader.actor.id)) return { items: [], more: false };
      const { tree } = await eyes(pool, reader.actor.id);
      const all = [...tree.nodes.keys()].filter((id) => tree.canAssign(id)).map((id) => pathOf(tree, id)).sort((a, b) => a.path.localeCompare(b.path));
      return { items: all.slice(0, PROPOSAL_LIMITS.categories), more: all.length > PROPOSAL_LIMITS.categories };
    },

    async thing(reader, id) {
      const t = await find(pool, reader.actor, reader.chatId, id);
      // Журнал — до выдачи: не записалось — агент вещи не получает (как get_record, 3.13).
      await journal.record({
        action: 'memory.read',
        person: person(reader.actor),
        via: via(reader.agentId),
        place: { chatId: reader.chatId, messageId: reader.messageId },
        ...(t !== null ? { object: { type: 'thing', id: t.id } } : {}),
        change: { ref: { after: `thing:${id}`.slice(0, 80) }, result: { after: t !== null ? 'found' : 'denied' } },
      });
      if (t === null) return null;
      let text: string | null = null;
      if (t.mime !== null) {
        const r = await pool.query<{ text: string | null; textSealed: Buffer | null }>(`SELECT left("text", $2) AS "text", "textSealed" FROM "file_text" WHERE "id" = $1`, [t.id, PROPOSAL_LIMITS.text + 1]);
        const row = r.rows[0];
        text = row?.text ?? null;
        if (row?.textSealed && t.sealedKey !== null) {
          if (!keys) throw new KeysUnavailableError('не подключено');
          text = openText(row.textSealed, Buffer.from(await keys.decryptPersonal(reader.actor.id, new Uint8Array(t.sealedKey))), t.id);
        }
      }
      const { tree } = await eyes(pool, reader.actor.id);
      return {
        id: t.id,
        kind: t.kind,
        title: t.title,
        type: t.type,
        subtype: t.subtype,
        visibility: t.visibility,
        personal: t.personalOrigin,
        categories: t.categoryIds.filter((c) => tree.visible(c)).map((c) => pathOf(tree, c)),
        text: text === null ? null : text.slice(0, PROPOSAL_LIMITS.text).toWellFormed(),
        more: text !== null && text.length > PROPOSAL_LIMITS.text,
      };
    },

    async put(reader, fileId, input) {
      const file = await find(pool, reader.actor, reader.chatId, fileId);
      if (file === null || file.kind !== 'file' || file.mime === null) return { ok: false, error: 'not-found' };
      const add = input.categoryIds === undefined ? [] : cleanIds(input.categoryIds);
      if (add === null) return { ok: false, error: 'bad-category' };
      if (input.visibility !== undefined && !isVisibility(input.visibility)) return { ok: false, error: 'bad-visibility' };
      const asked = await askedType(input.type, input.subtype);
      if (asked === 'unknown-type') return { ok: false, error: asked };
      if (asked.type !== null && !file.personalOrigin && !file.grants) return { ok: false, error: 'forbidden' };
      const choice = { ...asked, addCategoryIds: add, removeCategoryIds: [], visibility: input.visibility ?? null };
      const made: { id?: string } = {};
      const step = offer(reader, 'put', file.id, choice, made);
      // Личный файл остаётся личным, в базу ложится рабочая копия (решение #272, п. 5); неличный там уже есть.
      const result = file.personalOrigin
        ? await things.createStep(reader.actor, { kind: 'file', title: file.title, categoryIds: add, ...(input.visibility !== undefined ? { visibility: input.visibility } : {}) }, {}, step)
        : await things.updateStep(reader.actor, file.id, patchOf(await visibleNow(reader.actor, file.categoryIds), choice), step);
      return finish(reader.actor, result, made);
    },

    async change(reader, id, input) {
      const t = await find(pool, reader.actor, reader.chatId, id);
      if (t === null) return { ok: false, error: 'not-found' };
      // Личное по происхождению меняет только сам человек; в базу его кладёт put.
      if (t.personalOrigin) return { ok: false, error: 'forbidden' };
      const add = input.add === undefined ? [] : cleanIds(input.add);
      const remove = input.remove === undefined ? [] : cleanIds(input.remove);
      if (add === null || remove === null) return { ok: false, error: 'bad-category' };
      if (input.visibility !== undefined && !isVisibility(input.visibility)) return { ok: false, error: 'bad-visibility' };
      const now = await visibleNow(reader.actor, t.categoryIds);
      if (remove.some((c) => !now.includes(c))) return { ok: false, error: 'bad-category' };
      const choice = { type: null, subtype: null, addCategoryIds: add, removeCategoryIds: remove, visibility: input.visibility ?? null };
      const made: { id?: string } = {};
      return finish(reader.actor, await things.updateStep(reader.actor, t.id, patchOf(now, choice), offer(reader, 'change', t.id, choice, made)), made);
    },

    async setType(reader, id, type, subtype) {
      const asked = await askedType(type, subtype);
      return inTransaction(async (client) => {
        const t = await find(client, reader.actor, reader.chatId, id, { lock: true });
        if (t === null) return { ok: false, error: 'not-found' };
        // У личного файла подтип не хранится; тип прочих видов вещей — их вид.
        if (t.personalOrigin || !t.grants) return { ok: false, error: 'forbidden' };
        if (t.kind !== 'file' || asked === 'unknown-type' || asked.type === null) return { ok: false, error: 'unknown-type' };
        await client.query('UPDATE "file" SET "typedAt" = now() WHERE "id" = $1', [t.id]);
        if (t.type === asked.type && t.subtype === asked.subtype) return { ok: true };
        await client.query('UPDATE "thing" SET "type" = $2, "subtype" = $3 WHERE "id" = $1', [t.id, asked.type, asked.subtype]);
        await journal.record({
          action: 'thing.changed',
          person: person(reader.actor),
          via: via(reader.agentId),
          place: { chatId: reader.chatId, messageId: reader.messageId },
          object: { type: 'thing', id: t.id },
          change: { type: { before: t.type, after: asked.type }, subtype: { before: t.subtype, after: asked.subtype } },
        });
        return { ok: true };
      });
    },

    async ofMessages(actor, messageIds) {
      const ids = messageIds.filter(isUuid);
      const out = new Map<string, Proposal[]>();
      if (ids.length === 0 || !isUuid(actor.id)) return out;
      const r = await pool.query<Row>(`SELECT ${COLUMNS} FROM "agent_proposal" p WHERE p."messageId" = ANY($1::uuid[]) AND p."personId" = $2 ORDER BY p."createdAt", p."id"`, [ids, actor.id]);
      for (const p of await views(actor, r.rows)) out.set(p.messageId, [...(out.get(p.messageId) ?? []), p]);
      return out;
    },

    async context(actor, chatId) {
      if (!isUuid(actor.id) || !isUuid(chatId)) return { proposals: [], untyped: [] };
      const r = await pool.query<Row>(`SELECT ${COLUMNS} FROM "agent_proposal" p WHERE p."chatId" = $1 AND p."personId" = $2 ORDER BY p."createdAt" DESC, p."id" LIMIT $3`, [chatId, actor.id, PROPOSAL_LIMITS.recent]);
      const master = (await loadAccess(pool, actor.id)).master;
      const untyped = await pool.query<{ id: string; title: string }>(
        `SELECT t."id", t."title" FROM "file" f JOIN "thing" t ON t."id" = f."id"
          WHERE f."chatId" = $3 AND f."state" = 'ready' AND t."type" = '${SUBTYPED}' AND t."subtype" IS NULL AND NOT t."personalOrigin"
            AND ${opens('t', '$1', '$2')} AND ${grants('t', '$1', '$2')}
          ORDER BY t."createdAt" DESC, t."id" LIMIT $4`,
        [actor.id, master, chatId, PROPOSAL_LIMITS.untyped],
      );
      return { proposals: await views(actor, r.rows), untyped: untyped.rows };
    },

    async about(actor, chatId, id) {
      const t = await find(pool, actor, chatId, id);
      return t === null ? null : { id: t.id, title: t.title, type: t.type, subtype: t.subtype };
    },

    async answer(actor, chatId, id, input, bytes) {
      const NOT_FOUND = { ok: false, error: 'not-found' } as const;
      if (!isUuid(actor.id) || !isUuid(chatId) || !isUuid(id)) return NOT_FOUND;
      const load = async (q: Q, lock: boolean): Promise<Row | null> =>
        (await q.query<Row>(`SELECT ${COLUMNS} FROM "agent_proposal" p WHERE p."id" = $1 AND p."chatId" = $2 AND p."personId" = $3${lock ? ' FOR UPDATE' : ''}`, [id, chatId, actor.id])).rows[0] ?? null;
      /** Почему ответить уже нельзя. */
      const shut = (r: Row): 'answered' | 'expired' | null => (r.state !== 'open' ? 'answered' : r.expired ? 'expired' : null);
      const refuse = async (error: AnswerError): Promise<AnswerResult> =>
        error === 'answered' || error === 'expired' || error === 'changed' ? { ok: false, error, proposal: await one(actor, id) } : { ok: false, error };

      const row = await load(pool, false);
      if (row === null) return NOT_FOUND;
      const early = shut(row);
      if (early !== null) return refuse(early);

      if (input.answer === 'no') {
        const error = await inTransaction(async (client) => {
          const r = await load(client, true);
          if (r === null) return 'not-found';
          const closed = shut(r);
          if (closed !== null) return closed;
          await client.query(`UPDATE "agent_proposal" SET "state" = 'declined', "answeredAt" = now() WHERE "id" = $1`, [id]);
          await journal.record({
            action: 'agent.declined',
            person: person(actor),
            via: via(r.agentId),
            place: { chatId: r.chatId, messageId: r.messageId },
            object: { type: 'thing', id: r.thingId },
            change: proposed(r.id, r.kind, r.shown, (await eyes(client, actor.id)).tree),
          });
          return null;
        });
        return error === null ? { ok: true, value: await one(actor, id) } : refuse(error);
      }

      const thing = await find(pool, actor, chatId, row.thingId, { strict: true });
      if (thing === null) return NOT_FOUND;
      const copying = thing.personalOrigin;
      const now = copying ? [] : await visibleNow(actor, thing.categoryIds);
      let choice: Pick<Row, 'addCategoryIds' | 'removeCategoryIds' | 'visibility'> = row;
      if (input.visibility !== undefined) {
        if (!isVisibility(input.visibility)) return { ok: false, error: 'bad-visibility' };
        choice = { ...choice, visibility: input.visibility };
      }
      if (input.categoryIds !== undefined) {
        const list = cleanIds(input.categoryIds);
        if (list === null) return { ok: false, error: 'bad-category' };
        choice = { ...choice, addCategoryIds: list.filter((c) => !now.includes(c)), removeCategoryIds: now.filter((c) => !list.includes(c)) };
      }

      type Stop = 'not-found' | 'answered' | 'expired' | 'changed' | 'no-space' | 'dry';
      /** Последняя проверка под замком: ответа ещё не было, срок не вышел, круг видящих не шире показанного. */
      const gate = (dry: boolean) => async (client: pg.PoolClient, plan: ThingPlan): Promise<Stop | null> => {
        if (copying && !dry) {
          await client.query('SELECT pg_advisory_xact_lock($1)', [SPACE_LOCK]);
          if ((await usedBytes(client)) + Number(thing.sizeBytes) > FILE_LIMITS.totalMax) return 'no-space';
        }
        const r = await load(client, true);
        if (r === null) return 'answered';
        const closed = shut(r);
        if (closed !== null) return closed;
        const shown = await shownOf(client, plan);
        if (wider(r.shown.after, shown.after)) {
          // Карточка обновляется вместе с правкой человека: следующее «да» относится к тому, что он теперь видит.
          await client.query('UPDATE "agent_proposal" SET "shown" = $2, "addCategoryIds" = $3, "removeCategoryIds" = $4, "visibility" = $5 WHERE "id" = $1', [
            id, JSON.stringify(shown), choice.addCategoryIds, choice.removeCategoryIds, choice.visibility,
          ]);
          return 'changed';
        }
        return dry ? 'dry' : null;
      };
      const accepted = async (client: pg.PoolClient, resultId: string, shown: Shown | null): Promise<void> => {
        await client.query(
          `UPDATE "agent_proposal" SET "state" = 'accepted', "answeredAt" = now(), "resultId" = $2, "shown" = coalesce($3::jsonb, "shown") WHERE "id" = $1`,
          [id, resultId, shown === null ? null : JSON.stringify(shown)],
        );
      };
      const entry = { via: via(row.agentId), place: { chatId: row.chatId, messageId: row.messageId }, change: { proposal: { after: id } } } as const;

      if (!copying) {
        let shown: Shown | null = null;
        const step: ThingStep<Stop> = {
          gate: async (client, plan) => {
            const stop = await gate(false)(client, plan);
            if (stop === null) shown = await shownOf(client, plan);
            return stop;
          },
          done: async (client, thingId) => {
            if (row.type !== null) {
              const master = (await loadAccess(client, actor.id)).master;
              await client.query(`UPDATE "thing" t SET "type" = $4, "subtype" = $5 WHERE t."id" = $1 AND ${grants('t', '$2', '$3')}`, [thingId, actor.id, master, row.type, row.subtype]);
              await client.query('UPDATE "file" SET "typedAt" = now() WHERE "id" = $1', [thingId]);
            }
            await accepted(client, thingId, shown);
          },
          entry: { ...entry, change: { ...entry.change, ...(row.type !== null ? { type: { before: thing.type, after: row.type }, subtype: { before: thing.subtype, after: row.subtype } } : {}) } },
        };
        const r = await things.updateStep(actor, thing.id, patchOf(now, choice), step);
        return r.ok ? { ok: true, value: await one(actor, id) } : refuse(r.error === 'dry' ? 'changed' : r.error);
      }

      // Рабочая копия: сначала проверка без записи, потом байты на диск, потом запись. Не записалось — байты убираются.
      const input2 = { kind: 'file', title: thing.title, categoryIds: choice.addCategoryIds, ...(choice.visibility !== null ? { visibility: choice.visibility } : {}) };
      const dry = await things.createStep(actor, input2, {}, { gate: gate(true) });
      if (dry.ok) throw new Error('предложение: копия создана проверкой');
      if (dry.error !== 'dry') return refuse(dry.error);
      if (thing.sealedKey === null || thing.mime === null || !keys) throw new KeysUnavailableError('не подключено');
      const key = Buffer.from(await keys.decryptPersonal(actor.id, new Uint8Array(thing.sealedKey)));
      const copyId = randomUUID();
      const mime = thing.mime;
      const sizeBytes = Number(thing.sizeBytes);
      const placed = await bytes.copy({ id: thing.id, sizeBytes, key }, copyId);
      if (placed !== 'ok') return { ok: false, error: placed };
      let kept = false;
      try {
        const typed = row.type !== null ? { type: row.type, subtype: row.subtype } : await typeOfFile(pool, mime, thing.title, await personalLine(actor, thing.id, key));
        let shown: Shown | null = null;
        const r = await things.createStep(actor, input2, { id: copyId, ...typed }, {
          gate: async (client, plan): Promise<Stop | null> => {
            // Оригинал за это время могли удалить.
            const alive = await client.query(`SELECT 1 FROM "file" f JOIN "thing" t ON t."id" = f."id" WHERE f."id" = $1 AND f."state" = 'ready' AND t."deletedAt" IS NULL AND t."authorId" = $2 FOR SHARE`, [thing.id, actor.id]);
            if (alive.rowCount !== 1) return 'not-found';
            const stop = await gate(false)(client, plan);
            if (stop === null) shown = await shownOf(client, plan);
            return stop;
          },
          done: async (client, thingId) => {
            await client.query(
              `INSERT INTO "file" ("id", "source", "sizeBytes", "mime", "state", "checkedAt", "formatVersion", "typedAt")
               SELECT $1, 'chat-upload', $2, $3, 'ready', o."checkedAt", $4, now() FROM "file" o WHERE o."id" = $5`,
              [thingId, sizeBytes, mime, FILE_FORMAT_VERSION, thing.id],
            );
            await accepted(client, thingId, shown);
          },
          entry: { ...entry, action: 'file.uploaded', change: { ...entry.change, mime: { after: mime }, sizeBytes: { after: sizeBytes } } },
        });
        if (!r.ok) return await refuse(r.error === 'dry' ? 'changed' : r.error);
        kept = true;
        return { ok: true, value: await one(actor, id) };
      } finally {
        if (!kept) await bytes.drop(copyId);
      }
    },
  };

  /** Первая строка текста личного файла — для подтипа рабочей копии. */
  async function personalLine(actor: JournalActor, id: string, key: Buffer): Promise<string | null> {
    const r = await pool.query<{ textSealed: Buffer | null }>('SELECT "textSealed" FROM "file_text" WHERE "id" = $1', [id]);
    const sealed = r.rows[0]?.textSealed;
    return sealed ? firstLine(openText(sealed, key, id)) : null;
  }
}
