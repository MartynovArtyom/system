// Свойства вещи и предложение категории (карточка 5.14; Т16.32, Т16.40–Т16.43; договор #281 7952026876, решение
// 7952042671). Своего правила видимости здесь нет: кто открывает и кто вправе ответить — opens и grants из things.ts,
// какие категории видны и доступны — дерево access.ts. Предложение вещь не меняет: её меняет ответ того, кто вправе,
// и права при этом считаются заново. Круг видящих стал шире показанного — не меняется ничего.
import type pg from 'pg';
import { loadAccess, loadTree, lockAccess, type Access, type CategoryTree } from './access.js';
import { circleOf, pathOf, wider, type CategoryPath, type Circle, type Shown } from './circle.js';
import { isUuid, type FieldChange, type Journal, type JournalActor, type JournalRecord } from './journal.js';
import { notifySystem } from './notifications.js';
import {
  cleanIds,
  grants,
  journalNames,
  mayAssign,
  mayWiden,
  moved,
  opens,
  setCategories,
  widens,
  type Place,
  type SteppedThings,
  type Thing,
  type ThingKind,
  type ThingPatch,
  type ThingResult,
  type Things,
  type ThingVisibility,
} from './things.js';

/** Пределы исполнителя (договор #281, п. 7), не строки ТЗ. */
export const CATEGORY_PROPOSAL_LIMITS = {
  /** Новых в час на человека. */
  perHour: 20,
  /** Неотвеченных на одну вещь. */
  openPerThing: 20,
  lifeDays: 14,
  /** Через сколько часов после отказа то же самое можно предложить снова. */
  pauseHours: 24,
  /** Категорий в одном предложении. */
  categories: 10,
  /** Своих последних предложений в свойствах. */
  mine: 5,
} as const;

export interface PersonRef {
  readonly id: string;
  readonly email: string;
}

/** Кто видит вещь. Роли — всем, кто вещь открывает; люди — только числом (решение 7952042671, п. 3). */
export interface Seen {
  readonly author: PersonRef;
  /** Мастер открывает всё, кроме личного по происхождению и файла на проверке. */
  readonly master: boolean;
  readonly roles: readonly { readonly id: string; readonly name: string; readonly builtin: string | null; readonly people: number }[];
  /** Со сколькими людьми вещью поделились. */
  readonly people: number;
  /** Остальные видят её название. */
  readonly title: boolean;
}

/** same — круг прежний; both — одним открылось, другим закрылось. */
export type CircleChange = 'same' | 'wider' | 'narrower' | 'both';

export interface ChangedCircle {
  readonly change: CircleChange;
  readonly before: Seen;
  readonly after: Seen;
}

/** Кто предложил: человек, Система или ревизор. Предложения агента — в agent-base.ts. */
export type CategoryProposalSource = 'person' | 'system' | 'revisor';
export type CategoryProposalState = 'open' | 'accepted' | 'declined' | 'expired';

export interface CategoryProposal {
  readonly id: string;
  readonly source: CategoryProposalSource;
  readonly by: PersonRef | null;
  readonly state: CategoryProposalState;
  readonly thing: { readonly id: string; readonly kind: ThingKind; readonly title: string };
  /** Что предложено добавить. Кто вправе ответить, видит путь и закрытой ему категории: иначе отвечать не на что. */
  readonly categories: readonly CategoryPath[];
  /** Видимость вещи после «да». */
  readonly visibility: ThingVisibility;
  readonly seenNow: Seen;
  readonly seenAfter: Seen;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly decidedAt: Date | null;
  readonly decidedBy: PersonRef | null;
  /** Ответа ещё ждут, и смотрящий вправе ответить. */
  readonly canAnswer: boolean;
}

export interface ThingProperties {
  readonly thing: Thing;
  /** Только видимые человеку. */
  readonly categories: readonly { readonly id: string; readonly path: string; readonly visibility: ThingVisibility | null }[];
  readonly visibility: {
    readonly value: ThingVisibility;
    /** origin — личное по происхождению; category — от категории (null — она человеку не видна); own — своя. */
    readonly from: 'own' | 'category' | 'origin';
    readonly category: CategoryPath | null;
  };
  readonly seen: Seen;
  /** Подсказка экрану: решает всё равно сервер при самом действии. */
  readonly can: {
    readonly addCategories: 'any' | 'not-widening' | 'no';
    readonly removeCategories: boolean;
    readonly visibility: boolean;
    readonly title: boolean;
    readonly share: boolean;
    readonly propose: boolean;
    readonly askType: boolean;
  };
  readonly proposals: readonly CategoryProposal[];
}

export type CategoryProposalFailure =
  | { readonly ok: false; readonly error: 'not-found' | 'forbidden' | 'bad-category' | 'not-needed' | 'too-many' }
  | { readonly ok: false; readonly error: 'too-often' | 'recently-denied'; readonly retryAt: Date }
  | { readonly ok: false; readonly error: 'answered' | 'expired' | 'changed'; readonly proposal: CategoryProposal };
export type CategoryProposalResult<T> = { readonly ok: true; readonly value: T } | CategoryProposalFailure;

export interface ThingPropertiesStore {
  /** Свойства — тому, кто вещь открывает; видит только названием — forbidden, не видит — not-found. */
  get(actor: JournalActor, id: string): Promise<ThingResult<ThingProperties>>;
  /** Правка вещи (Things.update) вместе с тем, как изменился круг видящих. */
  update(actor: JournalActor, id: string, patch: ThingPatch): Promise<ThingResult<{ readonly thing: Thing; readonly circle: ChangedCircle }>>;
  /**
   * Предложить добавить категории (Т16.32): тому, кто вещь открывает и категории видит, но сам добавить их не вправе; вправе —
   * not-needed. Такое же моё уже открыто — оно же, created: false, без нового уведомления.
   */
  propose(actor: JournalActor, thingId: string, categoryIds: unknown): Promise<CategoryProposalResult<{ readonly proposal: CategoryProposal; readonly created: boolean }>>;
  /** Одно предложение: предложившему и тем, кто вправе ответить. */
  proposal(actor: JournalActor, thingId: string, id: string): Promise<CategoryProposalResult<CategoryProposal>>;
  /** Ответ того, кто вправе; право и круг считаются в момент ответа. */
  answer(actor: JournalActor, thingId: string, id: string, answer: 'yes' | 'no'): Promise<CategoryProposalResult<CategoryProposal>>;
  /**
   * Система или ревизор ставит категории вещи (Т16.43): только из доступных её автору. Круг видящих прежний — сразу, иначе —
   * предложение. Личное по происхождению не трогается. Зовёт ревизор (этап 7).
   */
  assignBySystem(source: 'system' | 'revisor', thingId: string, categoryIds: readonly string[]): Promise<'assigned' | 'proposed' | 'nothing' | 'refused'>;
}

type Q = pg.Pool | pg.PoolClient;
type Assigns = (categoryId: string) => boolean;

interface Eyes {
  readonly access: Access;
  readonly tree: CategoryTree;
}

/** Вещь глазами человека: open — открывает, grants — вправе ответить на предложение. */
interface Row extends Place {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly authorId: string;
  readonly authorEmail: string;
  readonly personalOrigin: boolean;
  /** Файл ещё на проверке: его открывает только автор. */
  readonly checking: boolean;
  readonly open: boolean;
  readonly grants: boolean;
}

interface ProposalRow {
  readonly id: string;
  readonly source: CategoryProposalSource;
  readonly byId: string | null;
  readonly byEmail: string | null;
  readonly thingId: string;
  readonly categoryIds: string[];
  readonly shown: Shown;
  readonly state: Exclude<CategoryProposalState, 'expired'>;
  readonly expired: boolean;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly decidedAt: Date | null;
  readonly decidedById: string | null;
  readonly decidedByEmail: string | null;
}

const PROPOSAL = `SELECT p."id", p."source", p."personId" AS "byId", b."email" AS "byEmail", p."thingId", p."addCategoryIds"::text[] AS "categoryIds",
    p."shown", p."state", (p."state" = 'open' AND p."expiresAt" <= now()) AS "expired", p."createdAt", p."expiresAt",
    p."answeredAt" AS "decidedAt", p."decidedById", d."email" AS "decidedByEmail"
  FROM "agent_proposal" p LEFT JOIN "user" b ON b."id" = p."personId" LEFT JOIN "user" d ON d."id" = p."decidedById"
  WHERE p."source" <> 'agent'`;

const NOT_FOUND = { ok: false, error: 'not-found' } as const;
const FORBIDDEN = { ok: false, error: 'forbidden' } as const;

const personOf = (actor: JournalActor) => ({ id: actor.id, label: actor.email });
const viaOf = (source: CategoryProposalSource): Pick<JournalRecord, 'via'> => (source === 'person' ? {} : { via: { kind: 'system', id: source } });
/** Тот же набор категорий: в таблице они лежат по порядку. */
const ordered = (ids: Iterable<string>): string[] => [...ids].sort();

export function createThingProperties(pool: pg.Pool, journal: Journal, things: Things & SteppedThings): ThingPropertiesStore {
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

  async function eyesOf(q: Q, personId: string): Promise<Eyes> {
    const access = await loadAccess(q, personId);
    return { access, tree: await loadTree(q, access) };
  }

  async function rowOf(q: Q, viewerId: string, master: boolean, id: string, lock = false): Promise<Row | null> {
    const r = await q.query<Row>(
      `SELECT t."id", t."kind", t."title", t."authorId", u."email" AS "authorEmail", t."visibility", t."visibilityFrom", t."personalOrigin",
              ARRAY(SELECT tc."categoryId"::text FROM "thing_category" tc WHERE tc."thingId" = t."id" ORDER BY tc."categoryId") AS "categoryIds",
              EXISTS (SELECT 1 FROM "file" f WHERE f."id" = t."id" AND f."state" <> 'ready') AS "checking",
              ${opens('t', '$2', '$3')} AS "open", ${grants('t', '$2', '$3')} AS "grants"
         FROM "thing" t JOIN "user" u ON u."id" = t."authorId" WHERE t."id" = $1 AND NOT t."system"${lock ? ' FOR UPDATE OF t' : ''}`,
      [id, viewerId, master],
    );
    return r.rows[0] ?? null;
  }

  const circle = (q: Q, tree: CategoryTree, id: string, p: Place): Promise<Circle> => circleOf(q, tree, id, p.categoryIds, p.visibility);

  type RoleRow = Seen['roles'][number];
  const rolesOf = async (q: Q): Promise<RoleRow[]> =>
    (
      await q.query<RoleRow>(
        `SELECT r."id", r."name", r."builtin", (SELECT count(*)::int FROM "person_role" p WHERE p."roleId" = r."id") AS "people" FROM "role" r ORDER BY r."name", r."id"`,
      )
    ).rows;

  /** Круг для экрана; вещь, закрытую от всех, кроме автора, не открывают ни роли, ни Мастер. */
  function seenBy(t: Pick<Row, 'authorId' | 'authorEmail' | 'personalOrigin' | 'checking'>, roles: readonly RoleRow[], c: Circle | null): Seen {
    const author = { id: t.authorId, email: t.authorEmail };
    if (c === null || t.personalOrigin || t.checking) return { author, master: false, roles: [], people: 0, title: false };
    return { author, master: true, roles: roles.filter((r) => c.roles.includes(r.id)), people: c.people.length, title: c.visibility === 'public' };
  }

  function changeOf(before: Seen, after: Seen): CircleChange {
    const more = (a: Seen, b: Seen): boolean => (b.title && !a.title) || b.roles.some((r) => !a.roles.some((x) => x.id === r.id));
    const [opened, shut] = [more(before, after), more(after, before)];
    return opened ? (shut ? 'both' : 'wider') : shut ? 'narrower' : 'same';
  }

  /** Какие категории человек ставит на эту вещь сам (Т16.32, Т16.49). */
  const assignsOf = (tree: CategoryTree, t: Pick<Row, 'kind' | 'authorId'>, personId: string): Assigns => mayAssign(tree, t.kind, t.authorId === personId);

  /**
   * Вправе ли человек ответить: ему можно давать доступ к вещи (grants), а каждую категорию вправе присваивать он или
   * предложивший. Право предложившего — на сейчас, а не на день предложения. Система ставит категории сама.
   */
  function mayAnswer(p: Pick<ProposalRow, 'source' | 'categoryIds'>, answers: boolean, tree: CategoryTree, mine: Assigns, proposer: Assigns | null): boolean {
    return answers && p.categoryIds.every((c) => p.source !== 'person' || !tree.nodes.has(c) || mine(c) || proposer?.(c) === true);
  }

  /** Предложения к одной вещи глазами человека; недоступные ему отброшены. Вещь ему закрыта — нет ни одного, и его собственного. */
  async function views(q: Q, viewerId: string, thingId: string, rows: readonly ProposalRow[], eyes?: Eyes): Promise<CategoryProposal[]> {
    if (rows.length === 0) return [];
    const { access, tree } = eyes ?? (await eyesOf(q, viewerId));
    const t = await rowOf(q, viewerId, access.master, thingId);
    if (t === null || !t.open) return [];
    const roles = await rolesOf(q);
    const proposers = new Map<string, Assigns>();
    for (const id of new Set(rows.flatMap((r) => (r.byId === null ? [] : [r.byId])))) proposers.set(id, assignsOf((await eyesOf(q, id)).tree, t, id));
    return rows.flatMap((r): CategoryProposal[] => {
      const may = mayAnswer(r, t.grants, tree, assignsOf(tree, t, viewerId), proposers.get(r.byId ?? '') ?? null);
      if (!may && r.byId !== viewerId) return [];
      const state = r.expired ? 'expired' : r.state;
      const paths = may
        ? r.categoryIds.filter((c) => tree.nodes.has(c)).map((c) => ({ id: c, path: tree.up(c).map((n) => n.name).reverse().join(' / ') }))
        : r.categoryIds.filter((c) => tree.visible(c)).map((c) => pathOf(tree, c));
      return [
        {
          id: r.id,
          source: r.source,
          by: r.byId === null || r.byEmail === null ? null : { id: r.byId, email: r.byEmail },
          state,
          thing: { id: t.id, kind: t.kind, title: t.title },
          categories: paths,
          visibility: r.shown.after.visibility,
          seenNow: seenBy(t, roles, r.shown.before),
          seenAfter: seenBy(t, roles, r.shown.after),
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
          decidedAt: r.decidedAt,
          decidedBy: r.decidedById === null || r.decidedByEmail === null ? null : { id: r.decidedById, email: r.decidedByEmail },
          canAnswer: may && state === 'open',
        },
      ];
    });
  }

  async function one(q: Q, viewerId: string, thingId: string, id: string): Promise<CategoryProposal | null> {
    const r = await q.query<ProposalRow>(`${PROPOSAL} AND p."id" = $1 AND p."thingId" = $2`, [id, thingId]);
    return (await views(q, viewerId, thingId, r.rows))[0] ?? null;
  }

  /** Что изменится, для журнала: у личной категории — только id. */
  const placeChange = (tree: CategoryTree, before: Place, after: Place): Record<string, FieldChange> => ({
    categories: { before: journalNames(tree, before.categoryIds), after: journalNames(tree, after.categoryIds) },
    ...(before.visibility !== after.visibility ? { visibility: { before: before.visibility, after: after.visibility } } : {}),
  });

  /** Категории уже на месте или добавлены сейчас: записать вещь и журнал. Право проверил тот, кто зовёт. */
  async function put(client: pg.PoolClient, t: Row, after: Place, tree: CategoryTree, record: Pick<JournalRecord, 'person' | 'via' | 'change'>): Promise<void> {
    await setCategories(client, t.id, after.categoryIds);
    await client.query('UPDATE "thing" SET "visibility" = $2, "visibilityFrom" = $3 WHERE "id" = $1', [t.id, after.visibility, after.visibilityFrom]);
    await journal.record({ action: 'thing.changed', object: { type: 'thing', id: t.id }, ...record, change: { ...placeChange(tree, t, after), ...record.change } });
  }

  const union = (t: Row, add: readonly string[]): string[] => ordered(new Set([...t.categoryIds, ...add]));

  /** Открыто ли уже такое же и давно ли на такое же ответили «нет»; byId null — предложение Системы. */
  async function same(client: pg.PoolClient, source: CategoryProposalSource, byId: string | null, thingId: string, add: readonly string[]): Promise<{ open: string | null; retryAt: Date | null }> {
    const r = await client.query<{ id: string; open: boolean; retryAt: Date | null }>(
      `SELECT "id", "state" = 'open' AS "open", "answeredAt" + make_interval(hours => $5) AS "retryAt" FROM "agent_proposal"
        WHERE "source" = $1 AND "personId" IS NOT DISTINCT FROM $2::uuid AND "thingId" = $3 AND "addCategoryIds" = $4::uuid[]
          AND (("state" = 'open' AND "expiresAt" > now()) OR ("state" = 'declined' AND "answeredAt" > now() - make_interval(hours => $5)))
        ORDER BY ("state" = 'open') DESC, "answeredAt" DESC LIMIT 1`,
      [source, byId, thingId, add, CATEGORY_PROPOSAL_LIMITS.pauseHours],
    );
    const row = r.rows[0];
    return { open: row?.open === true ? row.id : null, retryAt: row !== undefined && !row.open ? row.retryAt : null };
  }

  async function openCount(client: pg.PoolClient, thingId: string): Promise<number> {
    const r = await client.query<{ n: number }>(
      `SELECT count(*)::int AS "n" FROM "agent_proposal" WHERE "thingId" = $1 AND "source" <> 'agent' AND "state" = 'open' AND "expiresAt" > now()`,
      [thingId],
    );
    return r.rows[0]?.n ?? 0;
  }

  /** Записать предложение, сообщить тому, кто ответит, и в журнал — одной транзакцией. */
  async function offer(client: pg.PoolClient, source: CategoryProposalSource, by: JournalActor | null, t: Row, add: readonly string[], after: Place, tree: CategoryTree): Promise<string> {
    const shown: Shown = { before: await circle(client, tree, t.id, t), after: await circle(client, tree, t.id, after) };
    const made = await client.query<{ id: string }>(
      `INSERT INTO "agent_proposal" ("source", "personId", "kind", "thingId", "addCategoryIds", "removeCategoryIds", "shown", "expiresAt")
       VALUES ($1, $2, 'change', $3, $4, '{}', $5, now() + make_interval(days => $6)) RETURNING "id"`,
      [source, by?.id ?? null, t.id, add, JSON.stringify(shown), CATEGORY_PROPOSAL_LIMITS.lifeDays],
    );
    const id = (made.rows[0] as { id: string }).id;
    const proposal = { source, categoryIds: [...add] };
    const proposer = by === null ? null : assignsOf(tree, t, by.id);
    const answers = async (personId: string): Promise<boolean> => {
      const theirs = (await eyesOf(client, personId)).tree;
      return mayAnswer(proposal, true, theirs, assignsOf(theirs, t, personId), proposer);
    };
    const author: PersonRef = { id: t.authorId, email: t.authorEmail };
    // Отвечает автор. Не вправе он — все, кто вправе; порядок по id, чтобы замки уведомлений не встретились.
    let to: PersonRef[] = [];
    if (await answers(author.id)) to = [author];
    else {
      const all = await client.query<PersonRef>(
        `SELECT u."id", u."email" FROM "user" u CROSS JOIN "thing" t WHERE t."id" = $1
           AND ${grants('t', 'u."id"', `EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = u."id")`)} ORDER BY u."id"`,
        [t.id],
      );
      for (const u of all.rows) if (await answers(u.id)) to.push(u);
    }
    const categories = add.map((c) => ({ id: c, path: tree.up(c).map((n) => n.name).reverse().join(' / ') }));
    for (const person of to) {
      await notifySystem(client, journal, person, 'category.proposed', {
        proposalId: id,
        thing: { id: t.id, kind: t.kind, title: t.title },
        categories,
        source,
        by: by === null ? null : { id: by.id, email: by.email },
      });
    }
    await journal.record({
      action: 'category.proposed',
      person: personOf(by ?? author),
      ...viaOf(source),
      object: { type: 'thing', id: t.id },
      change: { proposal: { after: id }, ...placeChange(tree, t, after) },
    });
    return id;
  }

  return {
    async get(actor, id) {
      const got = await things.get(actor, id);
      if (!got.ok) return got;
      const { access, tree } = await eyesOf(pool, actor.id);
      const t = await rowOf(pool, actor.id, access.master, got.value.id);
      if (t === null || !t.open) return NOT_FOUND;
      const roles = await rolesOf(pool);
      const owner = access.master || t.authorId === actor.id;
      const free = mayWiden(access, tree, t);
      const own = t.authorId === actor.id;
      // Категории, которых на вещи нет, но поставить их на неё в принципе можно.
      const rest = [...tree.nodes.keys()].filter((c) => tree.visible(c) && !t.categoryIds.includes(c) && (own || tree.effectiveVisibility(c) !== 'personal'));
      const mine = assignsOf(tree, t, actor.id);
      const alone = (c: string): boolean => mine(c) && (free || !widens(tree, t, moved(tree, t, union(t, [c]))));
      const rows = await pool.query<ProposalRow>(
        `${PROPOSAL} AND p."thingId" = $1 AND ((p."state" = 'open' AND p."expiresAt" > now()) OR p."id" IN (
           SELECT m."id" FROM "agent_proposal" m WHERE m."thingId" = $1 AND m."source" = 'person' AND m."personId" = $2 ORDER BY m."createdAt" DESC, m."id" LIMIT $3))
         ORDER BY p."createdAt" DESC, p."id"`,
        [t.id, actor.id, CATEGORY_PROPOSAL_LIMITS.mine],
      );
      return {
        ok: true,
        value: {
          thing: got.value,
          categories: t.categoryIds.filter((c) => tree.visible(c)).map((c) => ({ ...pathOf(tree, c), visibility: tree.effectiveVisibility(c) })),
          visibility: {
            value: t.visibility,
            from: t.personalOrigin ? 'origin' : t.visibilityFrom === null ? 'own' : 'category',
            category: !t.personalOrigin && t.visibilityFrom !== null && tree.visible(t.visibilityFrom) ? pathOf(tree, t.visibilityFrom) : null,
          },
          seen: seenBy(t, roles, await circle(pool, tree, t.id, t)),
          can: {
            addCategories: !rest.some(mine) ? 'no' : free ? 'any' : 'not-widening',
            removeCategories: free,
            visibility: owner,
            title: owner,
            share: owner && !t.personalOrigin,
            propose: !t.personalOrigin && rest.some((c) => !alone(c)),
            askType: t.kind === 'file' && !t.checking && t.grants,
          },
          proposals: await views(pool, actor.id, t.id, rows.rows, { access, tree }),
        },
      };
    },

    async update(actor, id, patch) {
      let circleNow: ChangedCircle | null = null;
      const r = await things.updateStep<never>(actor, id, patch, {
        gate: async (client, plan) => {
          const { access } = await eyesOf(client, actor.id);
          const t = await rowOf(client, actor.id, access.master, plan.thingId ?? '');
          if (t === null || plan.before === null) throw new Error('свойства: вещь пропала под замком');
          const roles = await rolesOf(client);
          const before = seenBy(t, roles, await circleOf(client, plan.tree, t.id, plan.before.categoryIds, plan.before.visibility));
          const after = seenBy(t, roles, await circleOf(client, plan.tree, t.id, plan.after.categoryIds, plan.after.visibility));
          circleNow = { change: changeOf(before, after), before, after };
          return null;
        },
      });
      if (!r.ok) return r;
      if (circleNow === null) throw new Error('свойства: круг не посчитан');
      return { ok: true, value: { thing: r.value, circle: circleNow } };
    },

    async propose(actor, thingId, categoryIds) {
      if (!isUuid(actor.id) || !isUuid(thingId)) return NOT_FOUND;
      const made = await inTransaction(async (client): Promise<CategoryProposalFailure | { readonly ok: true; readonly id: string; readonly created: boolean } | 'closed'> => {
        await lockAccess(client, 'use');
        // Предложения одного человека — по очереди: иначе пачка разом обошла бы пределы.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`category-proposal:${actor.id}`]);
        const { access, tree } = await eyesOf(client, actor.id);
        const t = await rowOf(client, actor.id, access.master, thingId, true);
        if (t === null || !t.open) return 'closed';
        if (t.personalOrigin) return FORBIDDEN;
        const ids = cleanIds(categoryIds);
        if (ids === null || ids.length === 0 || ids.length > CATEGORY_PROPOSAL_LIMITS.categories) return { ok: false, error: 'bad-category' };
        if (!ids.every((c) => tree.visible(c))) return { ok: false, error: 'bad-category' };
        const add = ordered(ids.filter((c) => !t.categoryIds.includes(c)));
        if (add.length === 0) return { ok: false, error: 'not-needed' };
        // Своим «Личным» чужую вещь от коллег не закрывают — ни самому, ни через предложение (как в 5.1).
        if (t.authorId !== actor.id && add.some((c) => tree.effectiveVisibility(c) === 'personal')) return FORBIDDEN;
        const after = moved(tree, t, union(t, add));
        if (add.every(assignsOf(tree, t, actor.id)) && (mayWiden(access, tree, t) || !widens(tree, t, after))) return { ok: false, error: 'not-needed' };

        const known = await same(client, 'person', actor.id, t.id, add);
        if (known.open !== null) return { ok: true, id: known.open, created: false };
        if (known.retryAt !== null) return { ok: false, error: 'recently-denied', retryAt: known.retryAt };
        const recent = await client.query<{ retryAt: Date }>(
          `SELECT "createdAt" + interval '1 hour' AS "retryAt" FROM "agent_proposal"
            WHERE "personId" = $1 AND "source" = 'person' AND "createdAt" > now() - interval '1 hour' ORDER BY "createdAt" DESC OFFSET $2 LIMIT 1`,
          [actor.id, CATEGORY_PROPOSAL_LIMITS.perHour - 1],
        );
        if (recent.rows[0]) return { ok: false, error: 'too-often', retryAt: recent.rows[0].retryAt };
        if ((await openCount(client, t.id)) >= CATEGORY_PROPOSAL_LIMITS.openPerThing) return { ok: false, error: 'too-many' };
        return { ok: true, id: await offer(client, 'person', actor, t, add, after, tree), created: true };
      });
      if (made === 'closed') {
        // Видно ли хотя бы название, решает общее правило.
        const r = await things.get(actor, thingId);
        return !r.ok && r.error === 'forbidden' ? FORBIDDEN : NOT_FOUND;
      }
      if (!made.ok) return made;
      const proposal = await one(pool, actor.id, thingId, made.id);
      return proposal === null ? NOT_FOUND : { ok: true, value: { proposal, created: made.created } };
    },

    async proposal(actor, thingId, id) {
      if (!isUuid(actor.id) || !isUuid(thingId) || !isUuid(id)) return NOT_FOUND;
      const p = await one(pool, actor.id, thingId, id);
      return p === null ? NOT_FOUND : { ok: true, value: p };
    },

    async answer(actor, thingId, id, answer) {
      if (!isUuid(actor.id) || !isUuid(thingId) || !isUuid(id)) return NOT_FOUND;
      const error = await inTransaction(async (client): Promise<'not-found' | 'forbidden' | 'bad-category' | 'answered' | 'expired' | 'changed' | null> => {
        await lockAccess(client, 'use');
        const { access, tree } = await eyesOf(client, actor.id);
        // Замки — в том же порядке, что у предложения: сначала вещь, потом строка предложения.
        const t = await rowOf(client, actor.id, access.master, thingId, true);
        await client.query('SELECT 1 FROM "agent_proposal" WHERE "id" = $1 FOR UPDATE', [id]);
        const p = (await client.query<ProposalRow>(`${PROPOSAL} AND p."id" = $1 AND p."thingId" = $2`, [id, thingId])).rows[0];
        if (t === null || !t.open || p === undefined) return 'not-found';
        const proposer = p.byId === null ? null : assignsOf((await eyesOf(client, p.byId)).tree, t, p.byId);
        if (!mayAnswer(p, t.grants, tree, assignsOf(tree, t, actor.id), proposer)) return p.byId === actor.id ? 'forbidden' : 'not-found';
        if (p.state !== 'open') return 'answered';
        if (p.expired) return 'expired';
        const close = (state: 'accepted' | 'declined', shown: Shown) =>
          client.query(
            `UPDATE "agent_proposal" SET "state" = $2, "answeredAt" = now(), "decidedById" = $3, "resultId" = CASE WHEN $2 = 'accepted' THEN "thingId" END, "shown" = $4 WHERE "id" = $1`,
            [p.id, state, actor.id, JSON.stringify(shown)],
          );
        const about = { proposal: { after: p.id }, 'proposed-by': { after: p.byEmail ?? p.source } };
        if (answer === 'no') {
          await close('declined', p.shown);
          await journal.record({
            action: 'category.proposal-declined',
            person: personOf(actor),
            object: { type: 'thing', id: t.id },
            change: { ...about, categories: { after: journalNames(tree, p.categoryIds) } },
          });
          return null;
        }
        // Категорию за это время удалили или сделали личной: чужую вещь ею не закрывают.
        if (p.categoryIds.some((c) => !tree.nodes.has(c) || (p.source === 'person' && p.byId !== t.authorId && tree.effectiveVisibility(c) === 'personal'))) return 'bad-category';
        const after = moved(tree, t, union(t, p.categoryIds));
        const shown: Shown = { before: await circle(client, tree, t.id, t), after: await circle(client, tree, t.id, after) };
        if (wider(p.shown.after, shown.after)) {
          // Карточка обновляется: следующее «да» относится к тому, что человек теперь видит.
          await client.query('UPDATE "agent_proposal" SET "shown" = $2 WHERE "id" = $1', [p.id, JSON.stringify(shown)]);
          return 'changed';
        }
        await close('accepted', shown);
        await put(client, t, after, tree, { person: personOf(actor), change: about });
        return null;
      });
      if (error === 'not-found' || error === 'forbidden' || error === 'bad-category') return { ok: false, error };
      const proposal = await one(pool, actor.id, thingId, id);
      if (proposal === null) return NOT_FOUND;
      return error === null ? { ok: true, value: proposal } : { ok: false, error, proposal };
    },

    async assignBySystem(source, thingId, categoryIds) {
      const ids = cleanIds(categoryIds);
      if (!isUuid(thingId) || ids === null || ids.length > CATEGORY_PROPOSAL_LIMITS.categories) return 'refused';
      return inTransaction(async (client) => {
        await lockAccess(client, 'use');
        const found = await client.query<{ authorId: string }>('SELECT "authorId" FROM "thing" WHERE "id" = $1 AND "deletedAt" IS NULL FOR UPDATE', [thingId]);
        const authorId = found.rows[0]?.authorId;
        if (authorId === undefined) return 'refused';
        const { access, tree } = await eyesOf(client, authorId);
        const t = await rowOf(client, authorId, access.master, thingId);
        if (t === null || !t.open || t.personalOrigin || !ids.every((c) => tree.visible(c))) return 'refused';
        const add = ordered(ids.filter((c) => !t.categoryIds.includes(c)));
        if (add.length === 0) return 'nothing';
        const after = moved(tree, t, union(t, add));
        const [was, now] = [await circle(client, tree, t.id, t), await circle(client, tree, t.id, after)];
        if (!wider(was, now) && !wider(now, was)) {
          await put(client, t, after, tree, { person: { id: t.authorId, label: t.authorEmail }, ...viaOf(source) });
          return 'assigned';
        }
        const known = await same(client, source, null, t.id, add);
        if (known.open !== null) return 'proposed';
        if (known.retryAt !== null || (await openCount(client, t.id)) >= CATEGORY_PROPOSAL_LIMITS.openPerThing) return 'refused';
        await offer(client, source, null, t, add, after, tree);
        return 'proposed';
      });
    },
  };
}
