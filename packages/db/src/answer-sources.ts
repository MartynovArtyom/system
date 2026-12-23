// На что опирались ответы агента (карточка 5.16, #317; Т05.33, Т07.31; договор — #290 7981561188). Источник записывается
// один раз, с номера ответа, до которого он дошёл: дальше он есть в каждом запросе чата — историей или пересказом. Поэтому
// опора ответа и места узла задачи — все источники чата с номером не больше их собственного.
import type pg from 'pg';
import { isUuid, type JournalActor } from './journal.js';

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
 * Опора чата $1: записанное и ответы без записи (до этой карточки или прежней версией после отката) с номером меньше $2.
 * Такому ответу приписаны все личные файлы владельца, которые к тому времени были: другие модель получить не могла, а
 * неличному чату личное не отдаётся вовсе. updatedAt, а не createdAt: файл могли загрузить, пока ответ шёл.
 */
const SOURCES = `
  SELECT s."kind", s."sourceId", s."via", s."fromSeq" FROM "chat_source" s WHERE s."chatId" = $1
  UNION ALL
  SELECT 'file', f."id", 'read', a."seq"
    FROM "chat" c JOIN "thing" t ON t."authorId" = c."ownerId" AND t."personalOrigin" JOIN "file" f ON f."id" = t."id"
    CROSS JOIN LATERAL (
      SELECT m."seq" FROM "chat_message" m
       WHERE m."chatId" = c."id" AND m."role" = 'agent' AND m."seq" > c."sourcesTo" AND ($2::bigint IS NULL OR m."seq" < $2::bigint)
         AND m."updatedAt" >= t."createdAt"
       ORDER BY m."seq" LIMIT 1
    ) a
   WHERE c."id" = $1 AND c."personal"
  UNION ALL
  SELECT 'unknown', c."id", 'read', min(m."seq")
    FROM "chat" c JOIN "chat_message" m ON m."chatId" = c."id" AND m."role" = 'agent' AND m."seq" > c."sourcesTo" AND ($2::bigint IS NULL OR m."seq" < $2::bigint)
   WHERE c."id" = $1 AND c."personal" GROUP BY c."id"`;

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
 * считается. Из другого чата переходят все его источники: его пересказ и сообщения могли их передать. false — чат не
 * этого человека или ответа в нём нет.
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
             FROM (${SOURCES} UNION ALL SELECT 'chat', c."id", $5::text, 1 FROM "chat" c WHERE c."id" = $1) x
            WHERE x."sourceId" <> $3::uuid ${KEEP}`,
          [id, null, chatId, seq, via],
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
