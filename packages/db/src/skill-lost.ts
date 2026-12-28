// Когда у человека забрали доступ к скиллу (карточка 6.135; Т05.41; договор #597 8139756859): прежний ответ с куском скилла остаётся открыт
// тому, кто мог его прочесть до этого дня. Прежних прав база не хранит, поэтому каждое действие, которое может доступ забрать, сначала
// запоминает, кому скиллы открыты (skillHolders), а после правки записывает, кто перестал их открывать (noteLost). Читает запись 6.105.
import type pg from 'pg';
import { historyFrom, isMasterSql, opensKept, readsTranscript } from './things.js';

/** Кого и что правка может задеть. Пустое поле — всех: чем уже круг, тем дешевле снимок. */
export interface LossScope {
  readonly thingId?: string;
  readonly personId?: string;
  /** Люди этой роли. */
  readonly roleId?: string;
  /** Скиллы этих категорий и всего, что под ними. */
  readonly categoryIds?: readonly string[];
}

/** Скилл, открытый человеку перед правкой: с какой версии он видит историю и какая сейчас нынешняя. */
export interface SkillHolder {
  readonly skillId: string;
  readonly personId: string;
  readonly since: number;
  readonly revision: number;
}

/** Чужой чат с куском скилла, который человек читает: с какого сообщения. */
interface HolderChat {
  readonly skillId: string;
  readonly personId: string;
  readonly chatId: string;
  readonly fromSeq: string;
}

/** Снимок перед правкой. */
export interface SkillHolders {
  readonly holders: readonly SkillHolder[];
  readonly chats: readonly HolderChat[];
}

/** Чат, как если бы он не лежал в корзине: корзина ни скилл, ни чат не отбирает. */
const KEPT_CHAT = `(SELECT "id", "kind", "authorId", "visibility", "personalOrigin", "system", NULL::timestamptz AS "deletedAt" FROM "thing")`;

/**
 * Кому открыты скиллы и какие чужие чаты с их кусками эти люди читают — до правки, в её транзакции и под её замками: одна правка роли
 * может забрать и скилл, и чат. Автор доступа не теряет, его здесь нет.
 */
export async function skillHolders(client: pg.PoolClient, scope: LossScope): Promise<SkillHolders> {
  const r = await client.query<SkillHolder>(
    `SELECT t."id" AS "skillId", u."id" AS "personId", coalesce(vr."since", s."revision") AS "since", s."revision"
       FROM "thing" t JOIN "skill" s ON s."id" = t."id" CROSS JOIN "user" u
       LEFT JOIN "version_reader" vr ON vr."thingId" = t."id" AND vr."personId" = u."id"
      WHERE u."id" <> t."authorId"
        AND ($1::uuid IS NULL OR t."id" = $1) AND ($2::uuid IS NULL OR u."id" = $2)
        AND ($3::uuid IS NULL OR u."id" IN (SELECT pr."userId" FROM "person_role" pr WHERE pr."roleId" = $3))
        AND ($4::uuid[] IS NULL OR t."id" IN (
          WITH RECURSIVE down(id) AS (
            SELECT unnest($4::uuid[]) UNION SELECT c."id" FROM "category" c JOIN down ON c."parentId" = down.id
          ) SELECT tc."thingId" FROM "thing_category" tc JOIN down ON tc."categoryId" = down.id))
        AND ${opensKept('t', 'u."id"', isMasterSql('u."id"'))}`,
    [scope.thingId ?? null, scope.personId ?? null, scope.roleId ?? null, scope.categoryIds ?? null],
  );
  if (r.rows.length === 0) return { holders: [], chats: [] };
  const chats = await client.query<HolderChat>(
    `WITH held AS (SELECT * FROM unnest($1::uuid[], $2::uuid[]) AS h("skillId", "personId")),
       quoted AS MATERIALIZED (
         SELECT DISTINCT a."sourceId" AS "skillId", m."chatId" FROM "chat_answer_source" a JOIN "chat_message" m ON m."id" = a."messageId"
          WHERE a."via" = 'read' AND a."sourceId" = ANY($1::uuid[])),
       pairs AS MATERIALIZED (SELECT DISTINCT h."personId", q."chatId" FROM held h JOIN quoted q USING ("skillId")),
       reads AS MATERIALIZED (
         SELECT p."personId", p."chatId", ${historyFrom('c', 'p."personId"')} AS "fromSeq"
           FROM pairs p JOIN "chat" c ON c."id" = p."chatId" JOIN ${KEPT_CHAT} ct ON ct."id" = c."id"
          WHERE c."ownerId" <> p."personId" AND ${readsTranscript('c', 'ct', 'p."personId"', isMasterSql('p."personId"'))})
     SELECT h."skillId", h."personId", q."chatId", r."fromSeq" FROM held h JOIN quoted q USING ("skillId") JOIN reads r USING ("personId", "chatId")`,
    [r.rows.map((h) => h.skillId), r.rows.map((h) => h.personId)],
  );
  return { holders: r.rows, chats: chats.rows };
}

/** Записать, кто из before скилл больше не открывает, — после правки, в той же транзакции: не записалось — доступ не забран. */
export async function noteLost(client: pg.PoolClient, before: SkillHolders | null): Promise<void> {
  if (before === null || before.holders.length === 0) return;
  const { holders, chats } = before;
  await client.query(
    `WITH lost AS (
       INSERT INTO "skill_lost" ("skillId", "personId", "lostAt", "since", "revision")
       SELECT b."skillId", b."personId", statement_timestamp(), b."since", b."revision"
         FROM unnest($1::uuid[], $2::uuid[], $3::integer[], $4::integer[]) AS b("skillId", "personId", "since", "revision")
         JOIN "thing" t ON t."id" = b."skillId"
        WHERE NOT ${opensKept('t', 'b."personId"', isMasterSql('b."personId"'))}
       RETURNING "skillId", "personId", "lostAt")
     INSERT INTO "skill_lost_chat" ("skillId", "personId", "lostAt", "chatId", "fromSeq")
     SELECT l."skillId", l."personId", l."lostAt", c."chatId", c."fromSeq"
       FROM lost l JOIN unnest($5::uuid[], $6::uuid[], $7::uuid[], $8::bigint[]) AS c("skillId", "personId", "chatId", "fromSeq") USING ("skillId", "personId")`,
    [
      holders.map((h) => h.skillId), holders.map((h) => h.personId), holders.map((h) => h.since), holders.map((h) => h.revision),
      chats.map((c) => c.skillId), chats.map((c) => c.personId), chats.map((c) => c.chatId), chats.map((c) => c.fromSeq),
    ],
  );
}
