// Запрос доступа к вещи, ответ и выданные доступы (карточка 5.5; Т11.23, Т11.24, Т11.27, Т11.29–Т11.36; договор #253
// 7945444432, принят 7945596812). Запросить можно только то, что человек видит названием, но не открывает; отвечает тот,
// кто вправе дать доступ (условие grants в things.ts). Всё, чего человек не видит, — одинаковое not-found.
import type pg from 'pg';
import { lockAccess } from './access.js';
import { answerRequest, type AccessAnswer } from './access-answer.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { notifySystem } from './notifications.js';
import { answersRequests, opens, titleVisible, type ThingKind } from './things.js';

/** Новых запросов на человека в час (предел исполнителя: в ТЗ числа нет). */
export const ACCESS_REQUESTS_PER_HOUR = 20;
/** Через сколько часов после отказа ту же вещь можно запросить снова (предел исполнителя). */
export const ACCESS_DENIED_PAUSE_HOURS = 24;
export const ACCESS_PAGE = 50;
export const MAX_ACCESS_PAGE = 100;

export const ACCESS_REQUEST_STATES = ['open', 'granted', 'denied'] as const;
export type AccessRequestState = (typeof ACCESS_REQUEST_STATES)[number];
export const isAccessRequestState = (v: unknown): v is AccessRequestState =>
  typeof v === 'string' && (ACCESS_REQUEST_STATES as readonly string[]).includes(v);

export interface PersonRef {
  readonly id: string;
  readonly email: string;
}

export interface AccessRequest {
  readonly id: string;
  /** Название — нынешнее, если смотрящий открывает вещь, иначе то, что было при запросе. */
  readonly thing: { readonly id: string; readonly kind: ThingKind; readonly title: string };
  readonly requester: PersonRef;
  readonly state: AccessRequestState;
  readonly createdAt: Date;
  readonly decidedAt: Date | null;
  /** Кто ответил; его учётной записи больше нет — null. */
  readonly decidedBy: PersonRef | null;
}

/** Выданный доступ в карточке вещи (Т11.35). */
export interface ThingGrant {
  readonly person: PersonRef;
  readonly grantedAt: Date;
  /** Кто дал; у доступов, выданных до 5.5, неизвестно — null. */
  readonly grantedBy: PersonRef | null;
  readonly byRequest: boolean;
}

/** Закрытая вещь, видная названием: что показать вместо неё (Т11.24). */
export interface ClosedThing {
  readonly thing: { readonly id: string; readonly kind: ThingKind; readonly title: string; readonly type: string; readonly subtype: string | null };
  /** Мой открытый запрос. */
  readonly request: AccessRequest | null;
}

export type AccessRequestFailure =
  | { readonly ok: false; readonly error: 'not-found' | 'forbidden' | 'already-open' | 'bad-cursor' }
  | { readonly ok: false; readonly error: 'too-many' | 'recently-denied'; readonly retryAt: Date }
  | { readonly ok: false; readonly error: 'already-decided'; readonly request: AccessRequest };
export type AccessRequestResult<T> = { readonly ok: true; readonly value: T } | AccessRequestFailure;

export interface AccessRequests {
  /**
   * Попросить доступ (Т11.24). Открытый запрос уже есть — он же, created: false, новых уведомлений нет. Уведомление
   * получает каждый, кто вправе дать доступ (Т11.29).
   */
  create(actor: JournalActor, thingId: string): Promise<AccessRequestResult<{ readonly request: AccessRequest; readonly created: boolean }>>;
  /** Запросы, на которые человек вправе ответить; mine — его собственные. Новые первыми. */
  list(
    actor: JournalActor,
    options?: { readonly mine?: boolean; readonly state?: AccessRequestState; readonly limit?: number; readonly cursor?: string },
  ): Promise<AccessRequestResult<{ readonly requests: AccessRequest[]; readonly nextCursor: string | null }>>;
  /** Один запрос: тому, кто просил, и тем, кто вправе ответить. */
  get(actor: JournalActor, id: string): Promise<AccessRequestResult<AccessRequest>>;
  /** Ответить (Т11.30, Т11.33). Право проверяется в момент ответа; уже решён — already-decided. */
  answer(actor: JournalActor, id: string, answer: AccessAnswer): Promise<AccessRequestResult<AccessRequest>>;
  /** Кому выдан доступ к вещи (Т11.35): только тем, кто вправе его давать. */
  grantsOf(actor: JournalActor, thingId: string): Promise<AccessRequestResult<ThingGrant[]>>;
  /** Вещь, которую человек видит названием, но не открывает; открывает или не видит — null. */
  closed(actor: JournalActor, thingId: string): Promise<ClosedThing | null>;
  /**
   * Вещь стала личной по происхождению (Т11.36): выданные по запросу доступы стираются, открытые запросы получают
   * отказ — в транзакции client того, кто меняет вещь. Зовёт действие «вернуть личное» (Т05.27, своя карточка).
   */
  dropRequested(client: pg.PoolClient, actor: JournalActor, thingId: string): Promise<void>;
}

type Q = pg.Pool | pg.PoolClient;

interface RequestRow {
  id: string;
  thingId: string;
  kind: ThingKind;
  title: string;
  requesterId: string;
  requesterEmail: string;
  state: AccessRequestState;
  createdAt: Date;
  decidedAt: Date | null;
  decidedById: string | null;
  decidedByEmail: string | null;
  at: string;
}

const MASTER = (viewer: string): string => `EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = ${viewer})`;
const VIEWER = '$1::uuid';
const OPENS = opens('t', VIEWER, MASTER(VIEWER));
const GRANTS = answersRequests('t', VIEWER, MASTER(VIEWER));
const AT = `to_char(r."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Запрос глазами $1. */
const REQUEST = `SELECT r."id", r."thingId", t."kind", CASE WHEN ${OPENS} THEN t."title" ELSE r."title" END AS "title",
    r."requesterId", u."email" AS "requesterEmail", r."state", r."createdAt", r."decidedAt", r."decidedById", d."email" AS "decidedByEmail", ${AT} AS "at"
  FROM "access_request" r JOIN "thing" t ON t."id" = r."thingId" JOIN "user" u ON u."id" = r."requesterId"
  LEFT JOIN "user" d ON d."id" = r."decidedById"`;

const toRequest = (r: RequestRow): AccessRequest => ({
  id: r.id,
  thing: { id: r.thingId, kind: r.kind, title: r.title },
  requester: { id: r.requesterId, email: r.requesterEmail },
  state: r.state,
  createdAt: r.createdAt,
  decidedAt: r.decidedAt,
  decidedBy: r.decidedById === null || r.decidedByEmail === null ? null : { id: r.decidedById, email: r.decidedByEmail },
});

const NOT_FOUND = { ok: false, error: 'not-found' } as const;
const FORBIDDEN = { ok: false, error: 'forbidden' } as const;

export function createAccessRequests(pool: pg.Pool, journal: Journal): AccessRequests {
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

  /** Запрос, если человек просил сам или вправе ответить. */
  async function find(q: Q, viewerId: string, id: string): Promise<AccessRequest | null> {
    const r = await q.query<RequestRow>(`${REQUEST} WHERE r."id" = $2 AND (r."requesterId" = $1 OR ${GRANTS})`, [viewerId, id]);
    return r.rows[0] ? toRequest(r.rows[0]) : null;
  }

  async function openOf(q: Q, viewerId: string, thingId: string): Promise<AccessRequest | null> {
    const r = await q.query<RequestRow>(`${REQUEST} WHERE r."requesterId" = $1 AND r."thingId" = $2 AND r."state" = 'open'`, [viewerId, thingId]);
    return r.rows[0] ? toRequest(r.rows[0]) : null;
  }

  interface Seen {
    id: string;
    kind: ThingKind;
    title: string;
    type: string;
    subtype: string | null;
    open: boolean;
    grants: boolean;
  }

  /** Вещь, если человек её открывает или видит названием. */
  async function see(q: Q, viewerId: string, thingId: string, lock = false): Promise<Seen | null> {
    const r = await q.query<Seen>(
      `SELECT t."id", t."kind", t."title", t."type", t."subtype", ${OPENS} AS "open", ${GRANTS} AS "grants" FROM "thing" t
       WHERE t."id" = $2 AND NOT t."system" AND (${OPENS} OR ${titleVisible('t')})${lock ? ' FOR UPDATE OF t' : ''}`,
      [viewerId, thingId],
    );
    return r.rows[0] ?? null;
  }

  return {
    async create(actor, thingId) {
      if (!isUuid(actor.id) || !isUuid(thingId)) return NOT_FOUND;
      return inTransaction(async (client): Promise<AccessRequestResult<{ request: AccessRequest; created: boolean }>> => {
        await lockAccess(client, 'use');
        // Запросы одного человека — по очереди: иначе пачка разом обошла бы предел.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`access-request:${actor.id}`]);
        const thing = await see(client, actor.id, thingId, true);
        if (thing === null) return NOT_FOUND;
        if (thing.open) return { ok: false, error: 'already-open' };
        const waiting = await openOf(client, actor.id, thing.id);
        if (waiting !== null) return { ok: true, value: { request: waiting, created: false } };

        const denied = await client.query<{ retryAt: Date }>(
          `SELECT "decidedAt" + make_interval(hours => $3) AS "retryAt" FROM "access_request"
           WHERE "requesterId" = $1 AND "thingId" = $2 AND "state" = 'denied' AND "decidedAt" > now() - make_interval(hours => $3)
           ORDER BY "decidedAt" DESC LIMIT 1`,
          [actor.id, thing.id, ACCESS_DENIED_PAUSE_HOURS],
        );
        if (denied.rows[0]) return { ok: false, error: 'recently-denied', retryAt: denied.rows[0].retryAt };
        // Место освобождает самый старый из последних двадцати запросов.
        const recent = await client.query<{ retryAt: Date }>(
          `SELECT "createdAt" + interval '1 hour' AS "retryAt" FROM "access_request"
           WHERE "requesterId" = $1 AND "createdAt" > now() - interval '1 hour' ORDER BY "createdAt" DESC OFFSET $2 LIMIT 1`,
          [actor.id, ACCESS_REQUESTS_PER_HOUR - 1],
        );
        if (recent.rows[0]) return { ok: false, error: 'too-many', retryAt: recent.rows[0].retryAt };

        const made = await client.query<{ id: string }>('INSERT INTO "access_request" ("thingId", "requesterId", "title") VALUES ($1, $2, $3) RETURNING "id"', [
          thing.id,
          actor.id,
          thing.title,
        ]);
        const id = (made.rows[0] as { id: string }).id;
        // Порядок по id: два запроса одним и тем же людям не возьмут их замки навстречу друг другу.
        const answerers = await client.query<PersonRef>(
          `SELECT u."id", u."email" FROM "user" u CROSS JOIN "thing" t WHERE t."id" = $1 AND ${answersRequests('t', 'u."id"', MASTER('u."id"'))} ORDER BY u."id"`,
          [thing.id],
        );
        for (const to of answerers.rows) {
          await notifySystem(client, journal, to, 'access.requested', {
            requestId: id,
            thing: { id: thing.id, kind: thing.kind, title: thing.title },
            person: { id: actor.id, email: actor.email },
          });
        }
        await journal.record({
          action: 'access.requested',
          person: { id: actor.id, label: actor.email },
          object: { type: 'thing', id: thing.id },
          change: { request: { after: id } },
        });
        return { ok: true, value: { request: (await openOf(client, actor.id, thing.id)) as AccessRequest, created: true } };
      });
    },

    async list(actor, options = {}) {
      if (!isUuid(actor.id)) return { ok: true, value: { requests: [], nextCursor: null } };
      const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
      if (options.cursor !== undefined && cursor === null) return { ok: false, error: 'bad-cursor' };
      const limit = Math.min(Math.max(Math.trunc(options.limit ?? ACCESS_PAGE), 1), MAX_ACCESS_PAGE);
      const r = await pool.query<RequestRow>(
        `${REQUEST} WHERE ${options.mine === true ? 'r."requesterId" = $1' : GRANTS} AND ($2::text IS NULL OR r."state" = $2)
           AND ($3::timestamptz IS NULL OR (r."createdAt", r."id") < ($3::timestamptz, $4::uuid))
         ORDER BY r."createdAt" DESC, r."id" DESC LIMIT $5`,
        [actor.id, options.state ?? null, cursor?.at ?? null, cursor?.id ?? null, limit + 1],
      );
      const rows = r.rows.slice(0, limit);
      const last = r.rows.length > limit ? rows[rows.length - 1] : undefined;
      return { ok: true, value: { requests: rows.map(toRequest), nextCursor: last ? encodeCursor(last.at, last.id) : null } };
    },

    async get(actor, id) {
      if (!isUuid(actor.id) || !isUuid(id)) return NOT_FOUND;
      const request = await find(pool, actor.id, id);
      return request === null ? NOT_FOUND : { ok: true, value: request };
    },

    async answer(actor, id, answer) {
      if (!isUuid(actor.id) || !isUuid(id)) return NOT_FOUND;
      return inTransaction(async (client): Promise<AccessRequestResult<AccessRequest>> => {
        await lockAccess(client, 'use');
        // Замки — в том же порядке, что у запроса и «поделиться»: сначала вещь, потом запрос.
        const thing = await client.query<{ id: string; kind: ThingKind; title: string; grants: boolean; own: boolean; personalOrigin: boolean }>(
          `SELECT t."id", t."kind", t."title", t."personalOrigin", ${GRANTS} AS "grants", r."requesterId" = $1 AS "own"
           FROM "access_request" r JOIN "thing" t ON t."id" = r."thingId" WHERE r."id" = $2 FOR UPDATE OF t`,
          [actor.id, id],
        );
        const t = thing.rows[0];
        if (t === undefined || (!t.grants && !t.own)) return NOT_FOUND;
        if (!t.grants) return FORBIDDEN;
        await client.query('SELECT 1 FROM "access_request" WHERE "id" = $1 FOR UPDATE', [id]);
        const r = await client.query<{ title: string; state: AccessRequestState; requesterId: string; email: string }>(
          `SELECT r."title", r."state", r."requesterId", u."email" FROM "access_request" r JOIN "user" u ON u."id" = r."requesterId" WHERE r."id" = $1`,
          [id],
        );
        const request = r.rows[0];
        if (request === undefined) return NOT_FOUND;
        if (request.state !== 'open') {
          return { ok: false, error: 'already-decided', request: (await find(client, actor.id, id)) as AccessRequest };
        }
        // Личный файл открывают только с подтверждением: доступ по запросу даёт personal-files.ts (Т16.65, Т16.69).
        if (answer === 'granted' && t.personalOrigin) return FORBIDDEN;
        await answerRequest(client, journal, actor, t, { id, title: request.title, requester: { id: request.requesterId, email: request.email } }, answer);
        return { ok: true, value: (await find(client, actor.id, id)) as AccessRequest };
      });
    },

    async grantsOf(actor, thingId) {
      if (!isUuid(actor.id) || !isUuid(thingId)) return NOT_FOUND;
      const thing = await pool.query<{ open: boolean; grants: boolean; author: boolean; personalOrigin: boolean }>(
        `SELECT ${OPENS} AS "open", ${GRANTS} AS "grants", t."authorId" = $1 AS "author", t."personalOrigin" FROM "thing" t
         WHERE t."id" = $2 AND NOT t."system" AND (${OPENS} OR ${titleVisible('t')})`,
        [actor.id, thingId],
      );
      const t = thing.rows[0];
      if (t === undefined) return NOT_FOUND;
      // Личное по происхождению не открыто никому, кроме автора, что бы ни лежало в таблице.
      if (t.author && t.personalOrigin) return { ok: true, value: [] };
      if (!t.grants) return FORBIDDEN;
      const r = await pool.query<{ id: string; email: string; grantedAt: Date; byId: string | null; byEmail: string | null; byRequest: boolean }>(
        `SELECT u."id", u."email", a."grantedAt", g."id" AS "byId", g."email" AS "byEmail", a."requestId" IS NOT NULL AS "byRequest"
         FROM "thing_access" a JOIN "user" u ON u."id" = a."userId" LEFT JOIN "user" g ON g."id" = a."grantedById"
         WHERE a."thingId" = $1 ORDER BY a."grantedAt", u."id"`,
        [thingId],
      );
      return {
        ok: true,
        value: r.rows.map((x) => ({
          person: { id: x.id, email: x.email },
          grantedAt: x.grantedAt,
          grantedBy: x.byId === null || x.byEmail === null ? null : { id: x.byId, email: x.byEmail },
          byRequest: x.byRequest,
        })),
      };
    },

    async closed(actor, thingId) {
      if (!isUuid(actor.id) || !isUuid(thingId)) return null;
      const t = await see(pool, actor.id, thingId);
      if (t === null || t.open) return null;
      return { thing: { id: t.id, kind: t.kind, title: t.title, type: t.type, subtype: t.subtype }, request: await openOf(pool, actor.id, t.id) };
    },

    async dropRequested(client, actor, thingId) {
      const found = await client.query<{ id: string; kind: ThingKind; title: string }>('SELECT "id", "kind", "title" FROM "thing" WHERE "id" = $1 FOR UPDATE', [thingId]);
      const thing = found.rows[0];
      if (thing === undefined) return;
      const waiting = await client.query<{ id: string; title: string; requesterId: string; email: string }>(
        `SELECT r."id", r."title", r."requesterId", u."email" FROM "access_request" r JOIN "user" u ON u."id" = r."requesterId"
         WHERE r."thingId" = $1 AND r."state" = 'open' ORDER BY r."requesterId" FOR UPDATE OF r`,
        [thing.id],
      );
      for (const r of waiting.rows) {
        await answerRequest(client, journal, actor, thing, { id: r.id, title: r.title, requester: { id: r.requesterId, email: r.email } }, 'denied');
      }
      const gone = await client.query<{ email: string; requestId: string }>(
        `DELETE FROM "thing_access" a USING "user" u WHERE a."thingId" = $1 AND a."requestId" IS NOT NULL AND u."id" = a."userId"
         RETURNING u."email", a."requestId"`,
        [thing.id],
      );
      for (const g of gone.rows) {
        await journal.record({
          action: 'thing.access-revoked',
          person: { id: actor.id, label: actor.email },
          object: { type: 'thing', id: thing.id },
          change: { 'shared-with': { before: g.email }, request: { before: g.requestId } },
        });
      }
    },
  };
}
