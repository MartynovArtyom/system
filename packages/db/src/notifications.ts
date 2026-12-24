// Уведомления и непрочитанное (карточка 4.1; Т14.01–Т14.04, Т14.06, Т02.14; договор — #245 7944319771, принят
// 7944334934). Системное уведомление — сообщение с событием { code, params } в чате агента уведомлений человека и
// строка notification со ссылкой на него; ответ агента, законченный без человека, — только строка со ссылкой.
// «Прочитано» отдельно не хранится: оно выводится из отметки чата chat_read, поэтому гаснет сразу везде.
// Новых видов журнала нет: действие, вызвавшее событие, уже записано; пишется только создание агента и чата.
import type pg from 'pg';
import { securityRecipients } from './access.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { isUuid, type JsonValue, type Journal, type JournalActor } from './journal.js';
import { KeysUnavailableError, type PersonalKeys } from './personal-key.js';

export const NOTIFICATIONS_SYSTEM = 'notifications';
/** Имя агента и чата уведомлений — код; на язык человека переводит экран. */
export const NOTIFICATIONS_NAME = 'notifications';
/** Непрочитанного больше этого не считаем: 100 значит «100 и больше» (предел исполнителя). */
export const UNREAD_MAX = 100;

export const NOTIFICATION_KINDS = ['answer', 'system'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const SYSTEM_EVENTS = [
  'llm-access.granted',
  'llm-access.revoked',
  'llm-key.unavailable',
  'llm-limit.reached',
  'llm-spend.unrecorded',
  'security.sign-in-limit',
  'security.recovery-code',
  'security.file-blocked',
  'security.check-unavailable',
  'access.requested',
  'access.granted',
  'access.denied',
  'category.proposed',
  'skill.updated',
] as const;
export type SystemEventCode = (typeof SYSTEM_EVENTS)[number];
/** Ответ агента уведомлений на сообщение человека: модель здесь не отвечает. */
export const NOTIFICATIONS_ONLY = 'chat.notifications-only';

/** Причины сбоя ключа, о которых узнаёт его владелец (Т02.14). */
export const KEY_TROUBLES = ['bad-key', 'no-funds', 'provider-unavailable'] as const;
export type KeyTrouble = (typeof KEY_TROUBLES)[number];
export type SignInLimitKind = 'password' | 'code' | 'address' | 'recovery';

export interface MessageEvent {
  readonly code: string;
  readonly params: { readonly [key: string]: JsonValue };
}

export interface NotificationsHome {
  readonly agentId: string;
  readonly chatId: string;
}

export interface Notification {
  readonly id: string;
  readonly kind: NotificationKind;
  readonly code: string;
  readonly params: { readonly [key: string]: JsonValue };
  readonly chat: { readonly id: string; readonly title: string | null; readonly titleHidden: boolean; readonly system: boolean };
  readonly messageId: string;
  readonly createdAt: Date;
  readonly read: boolean;
}

export interface NotificationCounters {
  readonly answers: number;
  readonly system: number;
}

export type NotificationResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: 'not-found' | 'bad-cursor' };

export interface Notifications {
  /** Агент уведомлений и его чат; нет — создать (один на человека, пишется в журнал). */
  ensure(actor: JournalActor): Promise<NotificationsHome>;
  list(
    actor: JournalActor,
    options?: { readonly kind?: NotificationKind; readonly unread?: boolean; readonly limit?: number; readonly cursor?: string },
  ): Promise<NotificationResult<{ readonly notifications: Notification[]; readonly nextCursor: string | null }>>;
  counters(actor: JournalActor): Promise<NotificationCounters>;
  /** Прочитать одно: отметка его чата — до этого сообщения. Чужое и несуществующее — not-found. */
  readOne(actor: JournalActor, id: string): Promise<NotificationResult<void>>;
  /** Прочитать все (или все одного вида). */
  readAll(actor: JournalActor, kind?: NotificationKind): Promise<void>;
  /** Отметить свой чат прочитанным до сообщения (без него — до последнего); возвращает непрочитанное чата. */
  readChat(actor: JournalActor, chatId: string, messageId?: string): Promise<NotificationResult<number>>;
  /**
   * Ответ агента закончился (done или error), а человек в чат не смотрит — уведомление answer. Остановленный,
   * незаписанный или уже отмеченный ответ ничего не даёт. Ответ на глазах сюда не приходит: его «прочитано»
   * пишется вместе с ним (seen в чатах).
   */
  answerFinished(actor: JournalActor, chatId: string, messageId: string): Promise<void>;
  /** Человек написал в чат уведомлений: его сообщение и готовый ответ кодом, без модели. */
  explain(
    actor: JournalActor,
    chatId: string,
    text: string,
  ): Promise<NotificationResult<{ readonly person: { id: string; seq: number }; readonly agent: { id: string; seq: number }; readonly event: MessageEvent }>>;
  /** Сбой выданного ключа у получателя — его владельцу, раз в час на подключение и причину. Своё подключение — ничего. */
  keyTrouble(actor: JournalActor, connectionId: string, reason: KeyTrouble): Promise<void>;
  /** Получателю отказано из-за лимита — владельцу, раз за период на подключение, чей лимит, человека и сумму. */
  limitReached(
    actor: JournalActor,
    connectionId: string,
    scope: 'person' | 'connection',
    limit: { readonly amount: number; readonly period: string; readonly periodStart: Date; readonly resetsAt: Date },
  ): Promise<void>;
  /**
   * Расход моделей не записывается в учёт дольше пяти минут (3.34) — только Мастеру, не чаще раза в сутки (UTC). since — с какого
   * времени, requests — сколько запросов, recorded — пока уведомление ждало базу, всё уже записалось.
   */
  spendUnrecorded(since: Date, requests: number, recorded: boolean): Promise<void>;
  /** Сработал предел попыток входа — Мастеру, раз в час на вид. */
  signInLimit(kind: SignInLimitKind, email: string | null): Promise<void>;
  /**
   * Проверка загрузок не работает (карточка 5.8): файлы ждут или сигнатуры устарели. Тем же получателям, не чаще раза в
   * сутки (UTC) на человека. since — с какого времени.
   */
  checkUnavailable(reason: 'check' | 'signatures', since: Date): Promise<void>;
}

type Q = pg.Pool | pg.PoolClient;

/** Сдвинуть отметку чата вперёд; за идущий ответ она не заходит — иначе он закончился бы уже прочитанным. */
export async function advanceRead(q: Q, chatId: string, personId: string, seq: number): Promise<void> {
  await q.query(
    `INSERT INTO "chat_read" ("chatId", "personId", "seq")
     SELECT $1::uuid, $2::uuid, least($3::bigint, coalesce((SELECT min(m."seq") - 1 FROM "chat_message" m WHERE m."chatId" = $1::uuid AND m."status" = 'streaming'), $3::bigint))
     ON CONFLICT ("chatId", "personId") DO UPDATE SET "seq" = greatest("chat_read"."seq", EXCLUDED."seq"), "updatedAt" = now()
     WHERE "chat_read"."seq" < EXCLUDED."seq"`,
    [chatId, personId, seq],
  );
}

/** Непрочитанное чата c его владельцем: законченные ответы агента и системные сообщения после отметки. */
export const UNREAD_SQL = `(SELECT count(*)::int FROM (SELECT 1 FROM "chat_message" um WHERE um."chatId" = c."id"
  AND um."seq" > coalesce((SELECT cr."seq" FROM "chat_read" cr WHERE cr."chatId" = c."id" AND cr."personId" = c."ownerId"), 0)
  AND um."role" IN ('agent', 'system') AND um."status" IN ('done', 'error') LIMIT ${UNREAD_MAX}) u)`;

async function findHome(q: Q, personId: string): Promise<NotificationsHome | null> {
  const r = await q.query<NotificationsHome>(
    `SELECT a."id" AS "agentId", c."id" AS "chatId" FROM "agent" a JOIN "chat" c ON c."agentId" = a."id"
     WHERE a."ownerId" = $1 AND a."system" = '${NOTIFICATIONS_SYSTEM}'`,
    [personId],
  );
  return r.rows[0] ?? null;
}

/** Агент и чат уведомлений в открытой транзакции; замок человека держит и второго создателя, и порядок сообщений. */
async function ensureIn(client: pg.PoolClient, journal: Journal, actor: JournalActor): Promise<NotificationsHome> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`notifications:${actor.id}`]);
  const existing = await findHome(client, actor.id);
  if (existing) return existing;
  const thing = async (kind: 'agent' | 'chat'): Promise<string> => {
    const r = await client.query<{ id: string }>(
      `INSERT INTO "thing" ("kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin", "system")
       VALUES ($1, $2, $3, $1, NULL, 'hidden', FALSE, TRUE) RETURNING "id"`,
      [kind, NOTIFICATIONS_NAME, actor.id],
    );
    return (r.rows[0] as { id: string }).id;
  };
  const record = (id: string, kind: 'agent' | 'chat') =>
    journal.record({
      action: 'thing.created',
      person: { id: actor.id, label: actor.email },
      via: { kind: 'system', id: NOTIFICATIONS_SYSTEM },
      object: { type: 'thing', id },
      change: { kind: { after: kind }, title: { after: NOTIFICATIONS_NAME } },
      ...(kind === 'chat' ? { place: { chatId: id } } : {}),
    });
  const agentId = await thing('agent');
  await client.query('INSERT INTO "agent" ("id", "ownerId", "isDefault", "system") VALUES ($1, $2, FALSE, $3)', [agentId, actor.id, NOTIFICATIONS_SYSTEM]);
  const chatId = await thing('chat');
  await client.query('INSERT INTO "chat" ("id", "ownerId", "agentId", "personal") VALUES ($1, $2, $3, FALSE)', [chatId, actor.id, agentId]);
  await record(agentId, 'agent');
  await record(chatId, 'chat');
  return { agentId, chatId };
}

/** Сообщение в чат уведомлений (неличный: части открыто). */
async function insertMessage(
  client: pg.PoolClient,
  chatId: string,
  m: { role: 'person' | 'agent' | 'system'; authorId?: string; text?: string; event?: MessageEvent },
): Promise<{ id: string; seq: number }> {
  // Номер сообщения — под замком чата, как при записи шва чатов.
  await client.query('SELECT 1 FROM "chat" WHERE "id" = $1 FOR UPDATE', [chatId]);
  const r = await client.query<{ id: string; seq: string }>(
    `INSERT INTO "chat_message" ("chatId", "seq", "role", "authorId", "status", "formatVersion", "parts", "event")
     SELECT $1, coalesce(max("seq"), 0) + 1, $2, $3, 'done', 1, $4::jsonb, $5::jsonb FROM "chat_message" WHERE "chatId" = $1
     RETURNING "id", "seq"`,
    [
      chatId,
      m.role,
      m.authorId ?? null,
      JSON.stringify({ parts: m.text === undefined ? [] : [{ type: 'text', text: m.text }] }),
      m.event === undefined ? null : JSON.stringify(m.event),
    ],
  );
  await client.query('UPDATE "chat" SET "lastMessageAt" = now() WHERE "id" = $1', [chatId]);
  const row = r.rows[0] as { id: string; seq: string };
  return { id: row.id, seq: Number(row.seq) };
}

/**
 * Системное уведомление в открытой транзакции действия: не записалось — действия нет. dedupe — не чаще: за последний
 * час (hour) или один раз на ключ (ever); повтор не записывается.
 */
export async function notifySystem(
  client: pg.PoolClient,
  journal: Journal,
  recipient: JournalActor,
  code: SystemEventCode,
  params: { readonly [key: string]: JsonValue },
  dedupe?: { readonly key: string; readonly within: 'hour' | 'ever' },
): Promise<void> {
  const { chatId } = await ensureIn(client, journal, recipient);
  if (dedupe) {
    const seen = await client.query(
      `SELECT 1 FROM "notification" WHERE "recipientId" = $1 AND "dedupeKey" = $2 AND ($3::boolean OR "createdAt" > now() - interval '1 hour') LIMIT 1`,
      [recipient.id, dedupe.key, dedupe.within === 'ever'],
    );
    if (seen.rowCount !== 0) return;
  }
  const message = await insertMessage(client, chatId, { role: 'system', event: { code, params } });
  await client.query(
    `INSERT INTO "notification" ("recipientId", "kind", "code", "chatId", "messageId", "dedupeKey") VALUES ($1, 'system', $2, $3, $4, $5)`,
    [recipient.id, code, chatId, message.id, dedupe?.key ?? null],
  );
}

async function transaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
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

/** Агент и чат уведомлений человека; готовые — одним чтением, без замка. */
export async function ensureNotifications(pool: pg.Pool, journal: Journal, actor: JournalActor): Promise<NotificationsHome> {
  if (!isUuid(actor.id)) throw new Error('уведомления: неверный человек');
  return (await findHome(pool, actor.id)) ?? (await transaction(pool, (client) => ensureIn(client, journal, actor)));
}

const HIDDEN_CODES: readonly unknown[] = ['PERSONAL_CLOSED', 'PERSONAL_ABSENT', 'KEYS_UNAVAILABLE'];

export function createNotifications(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Notifications {
  /** Уведомления с признаком «прочитано» по отметке чата. */
  const FROM = `FROM "notification" n JOIN "chat_message" m ON m."id" = n."messageId"
    LEFT JOIN "chat_read" r ON r."chatId" = n."chatId" AND r."personId" = n."recipientId"`;
  const READ = `(m."seq" <= coalesce(r."seq", 0))`;
  const AT = `to_char(n."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

  /** Названия личных чатов человека; заперто или недоступно — null (список есть и тогда). */
  async function titles(ownerId: string, sealed: readonly Buffer[]): Promise<unknown[] | null> {
    if (sealed.length === 0) return [];
    try {
      if (!keys) throw new KeysUnavailableError('не подключено');
      const plain = await keys.decryptPersonalMany(ownerId, sealed.map((b) => new Uint8Array(b)));
      return plain.map((p) => JSON.parse(Buffer.from(p).toString('utf8')) as unknown);
    } catch (err) {
      if (!HIDDEN_CODES.includes((err as { code?: unknown } | null)?.code)) throw err;
      return null;
    }
  }

  async function sharedOwner(client: pg.PoolClient, connectionId: string, personId: string) {
    if (!isUuid(connectionId)) return null;
    const r = await client.query<{ ownerId: string; email: string; name: string; provider: string }>(
      `SELECT c."ownerId", u."email", c."name", c."provider" FROM "llm_connection" c JOIN "user" u ON u."id" = c."ownerId"
       WHERE c."id" = $1 AND c."ownerId" <> $2`,
      [connectionId, personId],
    );
    return r.rows[0] ?? null;
  }

  return {
    ensure: (actor) => ensureNotifications(pool, journal, actor),

    async list(actor, options = {}) {
      if (!isUuid(actor.id)) return { ok: true, value: { notifications: [], nextCursor: null } };
      const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
      const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
      if (options.cursor !== undefined && cursor === null) return { ok: false, error: 'bad-cursor' };
      const r = await pool.query<{
        id: string;
        kind: NotificationKind;
        code: string;
        event: MessageEvent | null;
        chatId: string;
        messageId: string;
        createdAt: Date;
        at: string;
        read: boolean;
        personal: boolean;
        title: string;
        titleSealed: Buffer | null;
        system: boolean;
      }>(
        `SELECT n."id", n."kind", n."code", m."event", n."chatId", n."messageId", n."createdAt", ${AT} AS "at", ${READ} AS "read",
           c."personal", t."title", c."titleSealed", t."system"
         ${FROM} JOIN "chat" c ON c."id" = n."chatId" JOIN "thing" t ON t."id" = n."chatId"
         WHERE n."recipientId" = $1 AND ($2::text IS NULL OR n."kind" = $2) AND (NOT $3::boolean OR NOT ${READ})
           AND ($4::timestamptz IS NULL OR (n."createdAt", n."id") < ($4::timestamptz, $5::uuid))
         ORDER BY n."createdAt" DESC, n."id" DESC LIMIT $6`,
        [actor.id, options.kind ?? null, options.unread === true, cursor?.at ?? null, cursor?.id ?? null, limit + 1],
      );
      const rows = r.rows.slice(0, limit);
      // Одно название на чат: у нескольких уведомлений одного чата расшифровка одна.
      const sealed = new Map(rows.filter((x) => x.personal && x.titleSealed !== null).map((x) => [x.chatId, x.titleSealed as Buffer]));
      const opened = await titles(actor.id, [...sealed.values()]);
      const byChat = new Map([...sealed.keys()].map((id, i) => [id, opened?.[i]]));
      const last = r.rows.length > limit ? rows[rows.length - 1] : undefined;
      return {
        ok: true,
        value: {
          notifications: rows.map((x) => {
            const own = byChat.get(x.chatId);
            return {
              id: x.id,
              kind: x.kind,
              code: x.code,
              params: x.event?.params ?? {},
              chat: {
                id: x.chatId,
                title: !x.personal ? x.title : typeof own === 'string' ? own : null,
                titleHidden: sealed.has(x.chatId) && opened === null,
                system: x.system,
              },
              messageId: x.messageId,
              createdAt: x.createdAt,
              read: x.read,
            };
          }),
          nextCursor: last ? encodeCursor(last.at, last.id) : null,
        },
      };
    },

    async counters(actor) {
      if (!isUuid(actor.id)) return { answers: 0, system: 0 };
      const count = (kind: NotificationKind) =>
        `(SELECT count(*)::int FROM (SELECT 1 ${FROM} WHERE n."recipientId" = $1 AND n."kind" = '${kind}' AND NOT ${READ} LIMIT ${UNREAD_MAX}) x)`;
      const r = await pool.query<NotificationCounters>(`SELECT ${count('answer')} AS "answers", ${count('system')} AS "system"`, [actor.id]);
      return r.rows[0] as NotificationCounters;
    },

    async readOne(actor, id) {
      if (!isUuid(actor.id) || !isUuid(id)) return { ok: false, error: 'not-found' };
      const r = await pool.query<{ chatId: string; seq: string }>(
        `SELECT n."chatId", m."seq" FROM "notification" n JOIN "chat_message" m ON m."id" = n."messageId" WHERE n."id" = $1 AND n."recipientId" = $2`,
        [id, actor.id],
      );
      const row = r.rows[0];
      if (!row) return { ok: false, error: 'not-found' };
      await advanceRead(pool, row.chatId, actor.id, Number(row.seq));
      return { ok: true, value: undefined };
    },

    async readAll(actor, kind) {
      if (!isUuid(actor.id)) return;
      const r = await pool.query<{ chatId: string; seq: string }>(
        `SELECT n."chatId", max(m."seq") AS "seq" ${FROM}
         WHERE n."recipientId" = $1 AND ($2::text IS NULL OR n."kind" = $2) AND NOT ${READ} GROUP BY n."chatId" ORDER BY n."chatId"`,
        [actor.id, kind ?? null],
      );
      for (const row of r.rows) await advanceRead(pool, row.chatId, actor.id, Number(row.seq));
    },

    async readChat(actor, chatId, messageId) {
      if (!isUuid(actor.id) || !isUuid(chatId) || (messageId !== undefined && !isUuid(messageId))) return { ok: false, error: 'not-found' };
      const own = await pool.query('SELECT 1 FROM "chat" WHERE "id" = $1 AND "ownerId" = $2', [chatId, actor.id]);
      if (own.rowCount !== 1) return { ok: false, error: 'not-found' };
      const r = await pool.query<{ seq: string | null }>(
        'SELECT max("seq") AS "seq" FROM "chat_message" WHERE "chatId" = $1 AND ($2::uuid IS NULL OR "id" = $2::uuid)',
        [chatId, messageId ?? null],
      );
      const seq = r.rows[0]?.seq ?? null;
      if (seq === null && messageId !== undefined) return { ok: false, error: 'not-found' };
      if (seq !== null) await advanceRead(pool, chatId, actor.id, Number(seq));
      const u = await pool.query<{ unread: number }>(`SELECT ${UNREAD_SQL} AS "unread" FROM "chat" c WHERE c."id" = $1`, [chatId]);
      return { ok: true, value: u.rows[0]?.unread ?? 0 };
    },

    async answerFinished(actor, chatId, messageId) {
      const r = await pool.query<{ status: string }>(
        `SELECT m."status" FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId"
         WHERE m."id" = $1 AND c."id" = $2 AND c."ownerId" = $3 AND m."status" IN ('done', 'error')`,
        [messageId, chatId, actor.id],
      );
      const row = r.rows[0];
      if (!row) return;
      await pool.query(
        `INSERT INTO "notification" ("recipientId", "kind", "code", "chatId", "messageId") VALUES ($1, 'answer', $2, $3, $4)
         ON CONFLICT ("messageId") DO NOTHING`,
        [actor.id, row.status === 'done' ? 'answer.ready' : 'answer.failed', chatId, messageId],
      );
    },

    async explain(actor, chatId, text) {
      return transaction(pool, async (client) => {
        const home = await ensureIn(client, journal, actor);
        if (home.chatId !== chatId) return { ok: false, error: 'not-found' };
        const event: MessageEvent = { code: NOTIFICATIONS_ONLY, params: {} };
        const person = await insertMessage(client, chatId, { role: 'person', authorId: actor.id, text });
        const agent = await insertMessage(client, chatId, { role: 'agent', event });
        // Человек сам в этом чате: всё до ответа включительно прочитано.
        await advanceRead(client, chatId, actor.id, agent.seq);
        return { ok: true, value: { person, agent, event } };
      });
    },

    async keyTrouble(actor, connectionId, reason) {
      await transaction(pool, async (client) => {
        const owner = await sharedOwner(client, connectionId, actor.id);
        if (!owner) return;
        await notifySystem(
          client,
          journal,
          { id: owner.ownerId, email: owner.email },
          'llm-key.unavailable',
          { connectionId, name: owner.name, provider: owner.provider, person: { id: actor.id, email: actor.email }, reason },
          { key: `llm-key:${connectionId}:${reason}`, within: 'hour' },
        );
      });
    },

    async limitReached(actor, connectionId, scope, limit) {
      await transaction(pool, async (client) => {
        const owner = await sharedOwner(client, connectionId, actor.id);
        if (!owner) return;
        await notifySystem(
          client,
          journal,
          { id: owner.ownerId, email: owner.email },
          'llm-limit.reached',
          {
            connectionId,
            name: owner.name,
            provider: owner.provider,
            person: { id: actor.id, email: actor.email },
            scope,
            amount: limit.amount,
            period: limit.period,
            resetsAt: limit.resetsAt.toISOString(),
          },
          { key: `llm-limit:${connectionId}:${scope}:${actor.id}:${limit.period}:${limit.periodStart.toISOString()}:${limit.amount}`, within: 'ever' },
        );
      });
    },

    async spendUnrecorded(since, requests, recorded) {
      const day = new Date().toISOString().slice(0, 10);
      await transaction(pool, async (client) => {
        const r = await client.query<{ id: string; email: string }>('SELECT u."id", u."email" FROM "installation" i JOIN "user" u ON u."id" = i."masterUserId"');
        for (const master of r.rows) {
          await notifySystem(client, journal, master, 'llm-spend.unrecorded', { since: since.toISOString(), requests, recorded }, { key: `llm-spend-unrecorded:${day}`, within: 'ever' });
        }
      });
    },

    async signInLimit(kind, email) {
      await transaction(pool, async (client) => {
        for (const to of await securityRecipients(client)) {
          await notifySystem(client, journal, to, 'security.sign-in-limit', { kind, email }, { key: `sign-in-limit:${kind}`, within: 'hour' });
        }
      });
    },

    async checkUnavailable(reason, since) {
      const day = new Date().toISOString().slice(0, 10);
      await transaction(pool, async (client) => {
        for (const to of await securityRecipients(client)) {
          await notifySystem(client, journal, to, 'security.check-unavailable', { reason, since: since.toISOString() }, { key: `check-unavailable:${day}`, within: 'ever' });
        }
      });
    },
  };
}
