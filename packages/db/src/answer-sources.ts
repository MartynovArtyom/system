// На что опирались ответы агента (карточка 5.16, #317; Т05.33, Т07.31; договор — #290 7981561188). Источник записывается
// один раз, с номера ответа, до которого он дошёл: дальше он есть в каждом запросе чата — историей или пересказом. Поэтому
// опора ответа и места узла задачи — все источники чата с номером не больше их собственного.
import type pg from 'pg';
import { isUuid, type JournalActor } from './journal.js';
import { historyFrom, isMasterSql, readsTranscript } from './things.js';

/** read — модель получила содержимое; line — только строку индекса памяти. */
export type SourceVia = 'read' | 'line';

export interface AnswerSource {
  /**
   * agent — подсказка агента. unknown — ответы чата или подсказка агента id, написанные без записи опоры: какие чаты были у
   * модели, неизвестно; файлы по ним записаны с запасом.
   */
  readonly kind: 'file' | 'chat' | 'agent' | 'unknown';
  readonly id: string;
  readonly via: SourceVia;
  /** Номер первого ответа, который мог опираться на источник. */
  readonly fromSeq: number;
}

/**
 * Опора чата chat: записанное и ответы без записи (до этой карточки или прежней версией после отката) с номером меньше before.
 * Такому ответу приписаны все личные файлы владельца, которые к тому времени были: другие модель получить не могла, а
 * неличному чату личное не отдаётся вовсе. updatedAt, а не createdAt: файл могли загрузить, пока ответ шёл.
 */
const sourcesOf = (chat: string, before: string): string => `
  SELECT s."kind", s."sourceId", s."via", s."fromSeq" FROM "chat_source" s WHERE s."chatId" = ${chat}
  UNION ALL
  SELECT 'file', f."id", 'read', a."seq"
    FROM "chat" c JOIN "thing" t ON t."authorId" = c."ownerId" AND t."personalOrigin" JOIN "file" f ON f."id" = t."id"
    CROSS JOIN LATERAL (
      SELECT m."seq" FROM "chat_message" m
       WHERE m."chatId" = c."id" AND m."role" = 'agent' AND m."seq" > c."sourcesTo" AND (${before} IS NULL OR m."seq" < ${before})
         AND m."updatedAt" >= t."createdAt"
       ORDER BY m."seq" LIMIT 1
    ) a
   WHERE c."id" = ${chat} AND c."personal"
  UNION ALL
  SELECT 'unknown', c."id", 'read', min(m."seq")
    FROM "chat" c JOIN "chat_message" m ON m."chatId" = c."id" AND m."role" = 'agent' AND m."seq" > c."sourcesTo" AND (${before} IS NULL OR m."seq" < ${before})
   WHERE c."id" = ${chat} AND c."personal" GROUP BY c."id"`;
const SOURCES = sourcesOf('$1', '$2::bigint');

/**
 * Опора подсказки агента $1. Создан без записи — с запасом: личные файлы владельца, что были к его созданию. Позже
 * подсказку меняет только человек, а слова человека опорой не считаются.
 */
const AGENT_SOURCES = `
  SELECT s."kind", s."sourceId", s."via" FROM "agent_source" s WHERE s."agentId" = $1
  UNION ALL
  SELECT 'file', f."id", 'read'
    FROM "agent" a JOIN "thing" own ON own."id" = a."id"
    JOIN "thing" t ON t."authorId" = a."ownerId" AND t."personalOrigin" AND t."createdAt" <= own."createdAt" JOIN "file" f ON f."id" = t."id"
   WHERE a."id" = $1 AND NOT a."sourcesKnown"
  UNION ALL
  SELECT 'unknown', a."id", 'read' FROM "agent" a WHERE a."id" = $1 AND NOT a."sourcesKnown"
  UNION ALL
  SELECT 'agent', $1::uuid, 'read'`;

const KEEP = `ON CONFLICT ("chatId", "sourceId", "kind", "via") DO UPDATE SET "fromSeq" = excluded."fromSeq" WHERE excluded."fromSeq" < "chat_source"."fromSeq"`;

/** Разобрать thing:<id>, file:<id>, chat:<id>; остальное источником не бывает. */
function refOf(ref: string): { chat: boolean; id: string } | null {
  const [kind, id = ''] = ref.toLowerCase().split(':');
  return isUuid(id) && (kind === 'thing' || kind === 'file' || kind === 'chat') ? { chat: kind === 'chat', id } : null;
}

/**
 * Записать, что получила модель для ответа messageId: файлы этого чата, подсказку агента и refs. Вещь, которая не файл, источником не
 * считается. Из другого своего чата переходят все его источники: его пересказ и сообщения могли их передать; чужой записывается
 * только сам. false — чат не этого человека или ответа в нём нет.
 */
export async function noteSources(pool: pg.Pool, actor: JournalActor, chatId: string, messageId: string, via: SourceVia, refs: readonly string[]): Promise<boolean> {
  if (![actor.id, chatId, messageId].every(isUuid)) return false;
  const parsed = refs.map(refOf).filter((r) => r !== null);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query<{ seq: string; agentId: string | null }>(
      `SELECT m."seq", (SELECT a."id" FROM "agent" a WHERE a."id" = c."agentId" AND a."promptSealed" IS NOT NULL) AS "agentId" FROM "chat" c JOIN "chat_message" m ON m."chatId" = c."id" AND m."id" = $3 AND m."role" = 'agent'
        WHERE c."id" = $1 AND c."ownerId" = $2 FOR UPDATE OF c`,
      [chatId, actor.id, messageId],
    );
    const seq = r.rows[0]?.seq;
    if (seq !== undefined) {
      // Сначала закрепить прежние ответы без записи: после отметки sourcesTo они станут неотличимы от записанных.
      await client.query(`INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq") SELECT DISTINCT $1::uuid, x.* FROM (${SOURCES}) x ON CONFLICT DO NOTHING`, [chatId, seq]);
      await client.query('UPDATE "chat" SET "sourcesTo" = $2 WHERE "id" = $1 AND "sourcesTo" < $2', [chatId, seq]);
      await client.query(
        `INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq")
         SELECT $1, 'file', f."id", 'read', $2 FROM "file" f WHERE f."chatId" = $1 ORDER BY f."id" ${KEEP}`,
        [chatId, seq],
      );
      const agentId = r.rows[0]?.agentId ?? null;
      if (agentId !== null) {
        await client.query(
          `INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq")
           SELECT DISTINCT $2::uuid, x."kind", x."sourceId", x."via", $3::bigint FROM (${AGENT_SOURCES}) x WHERE x."sourceId" <> $2::uuid ${KEEP}`,
          [agentId, chatId, seq],
        );
      }
      const files = parsed.filter((p) => !p.chat).map((p) => p.id);
      if (files.length > 0) {
        await client.query(
          `INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq")
           SELECT $1, 'file', f."id", $4, $2 FROM "file" f WHERE f."id" = ANY($3::uuid[]) ORDER BY f."id" ${KEEP}`,
          [chatId, seq, files, via],
        );
      }
      for (const id of new Set(parsed.filter((p) => p.chat && p.id !== chatId.toLowerCase()).map((p) => p.id))) {
        await client.query(
          `INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq")
           SELECT DISTINCT $3::uuid, x."kind", x."sourceId", CASE WHEN $5 = 'line' THEN 'line' ELSE x."via" END, $4::bigint
             FROM (SELECT o.* FROM (${SOURCES}) o WHERE EXISTS (SELECT 1 FROM "chat" own WHERE own."id" = $1 AND own."ownerId" = $6)
                   UNION ALL SELECT 'chat', c."id", $5::text, 1 FROM "chat" c WHERE c."id" = $1) x
            WHERE x."sourceId" <> $3::uuid ${KEEP}`,
          [id, null, chatId, seq, via, actor.id],
        );
      }
    }
    await client.query('COMMIT');
    return seq !== undefined;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Подсказку нового агента написала модель в чате chatId или скопировала у агента fromAgentId (Т05.04): на агента переходит
 * всё, что было у модели. В транзакции создания агента.
 */
export async function noteAgentSources(client: pg.PoolClient, agentId: string, chatId: string, fromAgentId: string | undefined): Promise<void> {
  await client.query(
    `INSERT INTO "agent_source" ("agentId", "kind", "sourceId", "via")
     SELECT DISTINCT $3::uuid, x."kind", x."sourceId", x."via" FROM (${SOURCES} UNION ALL SELECT 'chat', $1::uuid, 'read', 1) x`,
    [chatId, null, agentId],
  );
  if (fromAgentId !== undefined) {
    await client.query(`INSERT INTO "agent_source" ("agentId", "kind", "sourceId", "via") SELECT DISTINCT $2::uuid, x.* FROM (${AGENT_SOURCES}) x ON CONFLICT DO NOTHING`, [fromAgentId, agentId]);
  }
}

/** Источники чата с номерами ответов; права проверяет вызывающий. */
export async function answerSources(q: pg.Pool | pg.PoolClient, chatId: string): Promise<AnswerSource[]> {
  const r = await q.query<{ kind: AnswerSource['kind']; id: string; via: SourceVia; fromSeq: string }>(
    `SELECT x."kind", x."sourceId" AS "id", x."via", min(x."fromSeq") AS "fromSeq" FROM (${SOURCES}) x GROUP BY 1, 2, 3 ORDER BY 4, 1, 2, 3`,
    [chatId, null],
  );
  return r.rows.map((x) => ({ ...x, fromSeq: Number(x.fromSeq) }));
}

/** Какие прежние ответы закрыть, открывая личный чат (5.15, Т05.43): read — «обычно», any — «строго». */
export const HIDE_ANSWERS = ['read', 'any'] as const;
export type HideAnswers = (typeof HIDE_ANSWERS)[number];
export const isHideAnswers = (v: unknown): v is HideAnswers => (HIDE_ANSWERS as readonly unknown[]).includes(v);
export const DEFAULT_HIDE: HideAnswers = 'read';

/** Номер первого закрытого ответа при каждом выборе; закрыты он и все ответы агента после него. null — таких нет. */
export interface ClosedFrom extends Readonly<Record<HideAnswers, number | null>> {
  /** Закрытое при любом выборе: опора ответа не записана. */
  readonly unknown: number | null;
}

const NOTHING_CLOSED: ClosedFrom = { read: null, any: null, unknown: null };

/**
 * Закрыт ли источник x хотя бы одному из людей $2. Личный файл закрыт всем, кроме автора (нет в базе — считается личным). Другой
 * чат, рождённый личным, — пока он личный или этот человек не читает его целиком. Остальные чаты и подсказка агента ответ не закрывают.
 */
const SHUT = `CASE x."kind"
  WHEN 'unknown' THEN true
  WHEN 'file' THEN NOT EXISTS (SELECT 1 FROM "thing" ft WHERE ft."id" = x."sourceId" AND NOT ft."personalOrigin")
  WHEN 'chat' THEN coalesce((
    SELECT bc."personal" AND (bt."personalOrigin" OR EXISTS (
      SELECT 1 FROM unnest($2::uuid[]) AS r(id)
       WHERE NOT (${readsTranscript('bc', 'bt', 'r.id', isMasterSql('r.id'))} AND ${historyFrom('bc', 'r.id')} = 1)))
      FROM "chat" bc JOIN "thing" bt ON bt."id" = bc."id" WHERE bc."id" = x."sourceId"), true)
  ELSE false END`;

/** Что в этих чатах закрыто людям readers — хотя бы одному из них (Т05.33, Т05.39). Чата нет в ответе — не закрыто ничего. */
export async function closedAnswers(q: pg.Pool | pg.PoolClient, chatIds: readonly string[], readers: readonly string[]): Promise<ReadonlyMap<string, ClosedFrom>> {
  if (chatIds.length === 0) return new Map();
  const r = await q.query<{ id: string; read: string | null; any: string | null; unknown: string | null }>(
    `SELECT oc."id", min(x."fromSeq") FILTER (WHERE x."via" = 'read') AS "read", min(x."fromSeq") AS "any",
            min(x."fromSeq") FILTER (WHERE x."via" = 'read' AND x."kind" = 'unknown') AS "unknown"
       FROM "chat" oc CROSS JOIN LATERAL (${sourcesOf('oc."id"', 'NULL::bigint')}) x
      WHERE oc."id" = ANY($1::uuid[]) AND oc."personal" AND ${SHUT}
      GROUP BY oc."id"`,
    [chatIds, readers],
  );
  const n = (v: string | null): number | null => (v === null ? null : Number(v));
  return new Map(r.rows.map((x) => [x.id, { read: n(x.read), any: n(x.any), unknown: n(x.unknown) }]));
}

/** То же для одного чата. */
export async function closedAnswersOf(q: pg.Pool | pg.PoolClient, chatId: string, readers: readonly string[]): Promise<ClosedFrom> {
  return (await closedAnswers(q, [chatId], readers)).get(chatId.toLowerCase()) ?? NOTHING_CLOSED;
}

/** С какого ответа эти чаты закрыты человеку по выбору автора; своих чатов и чатов, где не закрыто ничего, в ответе нет. */
export async function closedToReader(q: pg.Pool | pg.PoolClient, viewerId: string, chatIds: readonly string[]): Promise<ReadonlyMap<string, number>> {
  if (chatIds.length === 0) return new Map();
  const r = await q.query<{ id: string; hide: HideAnswers }>(
    `SELECT "id", coalesce("hideAnswers", '${DEFAULT_HIDE}') AS "hide" FROM "chat" WHERE "id" = ANY($1::uuid[]) AND "ownerId" <> $2 AND "personal"`,
    [chatIds, viewerId],
  );
  const closed = await closedAnswers(q, r.rows.map((x) => x.id), [viewerId]);
  return new Map(r.rows.flatMap((x) => {
    const from = closed.get(x.id)?.[x.hide] ?? null;
    return from === null ? [] : [[x.id, from] as const];
  }));
}

/** Сколько названий видно при «обычно»: личные файлы и чаты, от которых в незакрытых ответах есть только строка памяти (Т05.43). */
export async function namedByLine(q: pg.Pool | pg.PoolClient, chatId: string, readers: readonly string[], before: number | null): Promise<{ files: number; chats: number }> {
  const r = await q.query<{ files: number; chats: number }>(
    `SELECT count(DISTINCT x."sourceId") FILTER (WHERE x."kind" = 'file')::int AS "files", count(DISTINCT x."sourceId") FILTER (WHERE x."kind" = 'chat')::int AS "chats"
       FROM (${sourcesOf('$1', 'NULL::bigint')}) x WHERE x."via" = 'line' AND ($3::bigint IS NULL OR x."fromSeq" < $3) AND ${SHUT}`,
    [chatId, readers, before],
  );
  return r.rows[0] ?? { files: 0, chats: 0 };
}

/**
 * С какого ответа чат опирается на личный файл (Т05.33): этот ответ, все после него и места узла, записанные в них
 * (Т07.31), закрываются тем, кому чат открыли. null — таких нет. Файла в базе уже нет — считается личным.
 */
export async function personalFileFrom(q: pg.Pool | pg.PoolClient, chatId: string): Promise<number | null> {
  const r = await q.query<{ seq: string | null }>(
    `SELECT min(x."fromSeq") AS "seq" FROM (${SOURCES}) x LEFT JOIN "thing" t ON t."id" = x."sourceId"
      WHERE x."kind" = 'file' AND (t."id" IS NULL OR t."personalOrigin")`,
    [chatId, null],
  );
  const seq = r.rows[0]?.seq ?? null;
  return seq === null ? null : Number(seq);
}
