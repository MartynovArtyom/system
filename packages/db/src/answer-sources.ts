// На что опирались ответы агента (карточка 5.16, #317; Т05.33, Т07.31; договор — #290 7981561188). Источник записывается
// один раз, с номера ответа, до которого он дошёл: дальше он есть в каждом запросе чата — историей или пересказом. Поэтому
// опора ответа и места узла задачи — все источники чата с номером не больше их собственного.
import type pg from 'pg';
import { isUuid, type JournalActor } from './journal.js';
import { historyFrom, isMasterSql, opensKept, readsAnswerOf, readsTranscript } from './things.js';

/** read — модель получила содержимое; line — только строку индекса памяти. */
export type SourceVia = 'read' | 'line';

export interface AnswerSource {
  /**
   * file — файл или другая вещь, кроме чата. agent — подсказка агента. unknown — ответы чата или подсказка агента id, написанные
   * без записи опоры: какие чаты были у модели, неизвестно; файлы по ним записаны с запасом.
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
 * неличному чату личное не отдаётся вовсе. Что было у обычного чата, неизвестно совсем: только unknown. updatedAt, а не createdAt: файл могли загрузить, пока ответ шёл.
 */
const sourcesOf = (chat: string, before: string): string => `
  SELECT s."kind", s."sourceId", s."via", s."fromSeq" FROM "chat_source" s WHERE s."chatId" = ${chat}
  UNION ALL
  SELECT 'file', f."id", 'read', a."seq"
    FROM "chat" c JOIN "thing" t ON t."authorId" = c."ownerId" JOIN "file" f ON f."id" = t."id" AND (t."personalOrigin" OR f."sealedKey" IS NOT NULL)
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
   WHERE c."id" = ${chat} GROUP BY c."id"`;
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
    JOIN "thing" t ON t."authorId" = a."ownerId" AND t."createdAt" <= own."createdAt" JOIN "file" f ON f."id" = t."id" AND (t."personalOrigin" OR f."sealedKey" IS NOT NULL)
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
 * Записать, что получила модель для ответа messageId: файлы этого чата, подсказку агента и refs. Вещь, которая не файл, — источник,
 * только если прочитана (read). С прочитанным готовым файлом агента (6.67) переходит и то, на что опирался ответ, где он сделан. Из другого чата, своего и чужого, переходят все его источники: его пересказ и сообщения могли
 * их передать, а открыт ли сам чат, об этом не говорит. false — чат не этого человека или ответа в нём нет.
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
      const own = `INSERT INTO "chat_answer_source" ("messageId", "kind", "sourceId", "via") SELECT DISTINCT $1::uuid, x."kind", x."sourceId", x."via" FROM `;
      await client.query('INSERT INTO "chat_answer" ("messageId") VALUES ($1) ON CONFLICT DO NOTHING', [messageId]);
      if (agentId !== null) await client.query(`${own}(${AGENT_SOURCES.replaceAll('$1', '$2')}) x ON CONFLICT DO NOTHING`, [messageId, agentId]);
      const files = parsed.filter((p) => !p.chat).map((p) => p.id);
      if (files.length > 0) {
        await client.query(
          `INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq")
           SELECT $1, 'file', t."id", $4, $2 FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
            WHERE t."id" = ANY($3::uuid[]) AND t."kind" NOT IN ('chat', 'agent') AND (f."id" IS NOT NULL OR $4 = 'read') ORDER BY t."id" ${KEEP}`,
          [chatId, seq, files, via],
        );
        await client.query(
          `${own}(SELECT 'file' AS "kind", t."id" AS "sourceId", $3::text AS "via" FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
            WHERE t."id" = ANY($2::uuid[]) AND t."kind" NOT IN ('chat', 'agent') AND (f."id" IS NOT NULL OR $3 = 'read')) x ON CONFLICT DO NOTHING`,
          [messageId, files, via],
        );
        if (via === 'read') {
          const made = `SELECT b."kind", b."sourceId", b."via" FROM "file" f JOIN "chat_answer_source" b ON b."messageId" = f."answerId" WHERE f."id" = ANY($2::uuid[])`;
          await client.query(
            `INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq") SELECT DISTINCT $1::uuid, x."kind", x."sourceId", x."via", $3::bigint FROM (${made}) x WHERE x."sourceId" <> $1::uuid ${KEEP}`,
            [chatId, files, seq],
          );
          await client.query(`${own}(${made}) x WHERE x."sourceId" <> $3::uuid ON CONFLICT DO NOTHING`, [messageId, files, chatId]);
        }
      }
      for (const id of new Set(parsed.filter((p) => p.chat && p.id !== chatId.toLowerCase()).map((p) => p.id))) {
        await client.query(
          `INSERT INTO "chat_source" ("chatId", "kind", "sourceId", "via", "fromSeq")
           SELECT DISTINCT $3::uuid, x."kind", x."sourceId", CASE WHEN $5 = 'line' THEN 'line' ELSE x."via" END, $4::bigint
             FROM (${SOURCES}
                   UNION ALL SELECT 'chat', c."id", $5::text, 1 FROM "chat" c WHERE c."id" = $1) x
            WHERE x."sourceId" <> $3::uuid ${KEEP}`,
          [id, null, chatId, seq, via],
        );
        await client.query(
          `${own}(SELECT o."kind", o."sourceId", CASE WHEN $4 = 'line' THEN 'line' ELSE o."via" END AS "via" FROM (${sourcesOf('$2', '$3::bigint')}) o
                  UNION ALL SELECT 'chat', c."id", $4::text FROM "chat" c WHERE c."id" = $2) x WHERE x."sourceId" <> $5::uuid ON CONFLICT DO NOTHING`,
          [messageId, id, null, via, chatId],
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

/** Условие: ответ m открыл спросивший (Т05.15). */
export const answerOpened = (m: string): string => `EXISTS (SELECT 1 FROM "chat_answer_opened" ao WHERE ao."messageId" = ${m}."id")`;

/** Есть ли среди людей $2 тот, кто не читает чат bc целиком. */
const UNREAD = `EXISTS (SELECT 1 FROM unnest($2::uuid[]) AS r(id)
  WHERE NOT (${readsTranscript('bc', 'bt', 'r.id', isMasterSql('r.id'))} AND ${historyFrom('bc', 'r.id')} = 1))`;

/** Личный файл ft, которым автор поделился: сам он уже не личный, а ключ его байтов — автора (5.26). */
const LENT = `EXISTS (SELECT 1 FROM "file" lf WHERE lf."id" = ft."id" AND lf."sealedKey" IS NOT NULL)`;

/**
 * Закрыт ли источник x хотя бы одному из людей $2 (Т05.14, Т05.33, Т05.39). Личный файл закрыт всем, кроме автора; другой файл и
 * вещь — кто их не открывает; чат — кто не читает его целиком. Нет в базе или записи не было — закрыто. Одна строка о неличном
 * (название) не закрывает; о личном файле, которым поделились (5.26), — закрывает тем, кто его не открывает. Подсказка агента сама не закрывает: её источники записаны рядом.
 * Так и готовый файл агента (6.67) не закрыт тому, кто читает переписку до ответа с ним: из чего файл сделан, записано рядом с ним (noteSources).
 */
const shutSql = (asker: boolean): string => `CASE x."kind"
  WHEN 'unknown' THEN ${String(!asker)}
  WHEN 'agent' THEN false
  WHEN 'chat' THEN coalesce((
    SELECT ${asker ? '' : '(bc."personal" AND bt."personalOrigin") OR '}((bc."personal" OR x."via" = 'read') AND ${UNREAD})
      FROM "chat" bc JOIN "thing" bt ON bt."id" = bc."id" WHERE bc."id" = x."sourceId"), ${String(!asker)})
  ELSE coalesce((
    SELECT ${asker ? '' : 'ft."personalOrigin" OR '}((x."via" = 'read'${asker ? '' : ` OR ${LENT}`}) AND EXISTS (
      SELECT 1 FROM unnest($2::uuid[]) AS r(id) WHERE NOT (${opensKept('ft', 'r.id', isMasterSql('r.id'))} OR ${readsAnswerOf('ft', 'r.id', isMasterSql('r.id'))})))
      FROM "thing" ft WHERE ft."id" = x."sourceId"), ${String(!asker)}) END`;
const SHUT = shutSql(false);
/** То же спросившему, $2 — он один: закрыто только то, к чему доступ у него забрали (решение 8005068671). Чего уже нет и о чём нет записи, он видел. */
const SHUT_ASKER = shutSql(true);

/**
 * Скрытая вещь в общем чате не показывается и под блюром (Т05.28): ответа по ней для читателя нет вовсе. false — заглушка.
 * Файл из личного чата тоже бывает «скрытым», но его ответ остаётся заглушкой: и когда личным поделились (5.26), и когда автор ответил
 * «рабочее» (5.41, решение координатора).
 */
const HIDDEN_ABSENT = true;
const HIDDEN = HIDDEN_ABSENT ? `EXISTS (SELECT 1 FROM "thing" ht WHERE ht."id" = x."sourceId" AND ht."visibility" = 'hidden' AND NOT ht."personalOrigin" AND ht."kind" <> 'chat' AND NOT EXISTS (SELECT 1 FROM "file" hf WHERE hf."id" = ht."id" AND (hf."sealedKey" IS NOT NULL OR hf."originAnswer" = 'work')))` : 'false';
/** Спросившему в личном чате, пока тот никому не открыт, место ответа видно: Т05.28 — об общем чате. */
const HIDDEN_ASKER = `(${HIDDEN} AND NOT EXISTS (SELECT 1 FROM "thing" pt WHERE pt."id" = oc."id" AND pt."personalOrigin"))`;

/** Закрытый ответ агента. */
export interface ShutAnswer {
  readonly seq: number;
  /** Читателю нет и места ответа: источник — скрытая вещь. */
  readonly absent: boolean;
  /** Закрыт, потому что опора не записана: таким он будет при любом выборе. */
  readonly unknown: boolean;
  /** Из-за каких источников закрыт; пусто — только сверка не закончена. */
  readonly sources: readonly string[];
}

/** Закрытые ответы чатов: чат → id ответа → чем закрыт. */
export type ShutAnswers = ReadonlyMap<string, ReadonlyMap<string, ShutAnswer>>;

const inRanges = (ranges: readonly (readonly [number, number])[], seq: number): boolean => ranges.some(([from, to]) => seq >= from && seq < to);

/** Запись об одном ответе: с чем он писался. */
export interface AnswerRecord {
  readonly seq: number;
  /** Закрытое, которое ответ прочитал сам; null — нет такого. */
  readonly own: ShutBy | null;
  /** Прежние сообщения, которые были в запросе: пары «с какого, по какой не включая», по возрастанию. null — не записано. */
  readonly held: readonly (readonly [number, number])[] | null;
  /** Из held — ответы, которые тогда были раскрыты другим (Т05.52). */
  readonly opened: readonly (readonly [number, number])[];
  /** Сверка текста не закончена. */
  readonly checking: boolean;
}
type ShutBy = Omit<ShutAnswer, 'seq'>;

/**
 * Что закрывает ответ, кроме прочитанного им самим: own — больше ничего; request — в запросе лежал ответ, который прочитал закрытое
 * сам; chain — в запросе лежал любой закрытый ответ (решение 8004931571).
 */
export type ClosingRule = 'own' | 'request' | 'chain';

/**
 * Правило обычных чатов; у открытого личного чата — всегда chain. С 5.27 (#396) закрытое в запрос не кладётся, модель читает его
 * инструментом: поэтому chain не закрывает нынешним читателям всё подряд, а только ответы, которые закрытое открывали.
 */
export const CLOSING: { shared: ClosingRule } = { shared: 'chain' };

/**
 * Какие ответы чата закрыты (Т05.14, Т05.50): прочитал закрытое сам, опирался на закрытое по правилу rule или сверка не закончена.
 * Ответ, раскрытый в момент запроса, того, кто на него опирался, не закрывает, пока источник не скрытая вещь (Т05.52, Т05.28).
 * earlier — закрытое, что было в чате с номера seq: ответ без записи о запросе считается видевшим его при любом правиле.
 * answers — по возрастанию номера.
 */
export function closedAnswers(answers: readonly AnswerRecord[], earlier: readonly (ShutBy & { readonly seq: number })[], rule: ClosingRule): readonly ShutAnswer[] {
  const shut: ShutAnswer[] = [];
  /** Закрытые, которые закрывают и того, у кого лежали в запросе. */
  const spreads: ShutAnswer[] = [];
  for (const a of answers) {
    const by: ShutBy[] = a.own === null ? [] : [a.own];
    if (a.held === null) by.push(...earlier.filter((e) => e.seq <= a.seq), ...spreads);
    else by.push(...spreads.filter((s) => inRanges(a.held ?? [], s.seq) && (s.absent || !inRanges(a.opened, s.seq))));
    if (by.length === 0 && !a.checking) continue;
    const s = { seq: a.seq, absent: by.some((x) => x.absent), unknown: by.some((x) => x.unknown), sources: [...new Set(by.flatMap((x) => x.sources))] };
    shut.push(s);
    if (rule === 'chain' || (rule === 'request' && (a.own !== null || a.held === null))) spreads.push(s);
  }
  return shut;
}

/** «{[1,5),[7,9)}» — в пары номеров; в базе диапазоны всегда в таком виде. */
const rangesOf = (text: string): (readonly [number, number])[] => [...text.matchAll(/\[(\d+),(\d+)\)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);

/**
 * Какие ответы агента в чатах закрыты хотя бы одному из людей readers: права на источники считаются сейчас, дальше — closedAnswers.
 * У ответов личного чата до его открытия запись не применяется (правило 5.15): закрыты все с первого, у которого было закрытое.
 * Личному чату выбор автора: any — закрывает и строка памяти; hide — вместо записанного выбора. opened — ответ открыл спросивший.
 * asker — readers это сам спросивший: о чём нет записи, ему не закрыто, и сверки он не ждёт (Т05.48). Раскрытое другим ему не открывает
 * ни сам ответ, ни написанное по нему (Т05.51, Т16.70). Скилл закрывает ему только ответ с отметкой askerShut и дальше не
 * распространяется: прежние ответы открыты навсегда (6.54, слова владельца в #340).
 */
async function everyShut(q: pg.Pool | pg.PoolClient, chatIds: readonly string[], readers: readonly string[], hide: HideAnswers | null, asker = false): Promise<ReadonlyMap<string, ReadonlyMap<string, ShutAnswer & { readonly opened: boolean }>>> {
  if (chatIds.length === 0 || readers.length === 0) return new Map();
  const strict = (c: string): string => `(${c}."personal" AND coalesce($3, ${c}."hideAnswers", '${DEFAULT_HIDE}') = 'any')`;
  const src = await q.query<{ chatId: string; kind: string; sourceId: string; via: SourceVia; seq: string; absent: boolean; unknown: boolean }>(
    `SELECT oc."id" AS "chatId", x."kind", x."sourceId", x."via", min(x."fromSeq") AS "seq", ${asker ? HIDDEN_ASKER : HIDDEN} AS "absent", x."kind" = 'unknown' AND x."via" = 'read' AS "unknown"
       FROM "chat" oc CROSS JOIN LATERAL (${sourcesOf('oc."id"', 'NULL::bigint')}) x
      WHERE oc."id" = ANY($1::uuid[]) AND (x."via" = 'read' OR ${strict('oc')}) AND ${asker ? SHUT_ASKER : SHUT} GROUP BY 1, 2, 3, 4`,
    [chatIds, readers, hide],
  );
  const keyOf = (x: { chatId: string; kind: string; sourceId: string; via: string }): string => `${x.chatId}:${x.kind}:${x.sourceId}:${x.via}`;
  const bad = new Map(src.rows.map((x) => [keyOf(x), { absent: x.absent, unknown: x.unknown, sources: [x.sourceId] }]));
  const r = await q.query<{ chatId: string; id: string; seq: string; held: string | null; shown: string; checking: boolean; opened: boolean; personal: boolean; own: { kind: string; sourceId: string; via: string; skill: boolean; askerShut: boolean }[] | null }>(
    `SELECT m."chatId", m."id", m."seq", CASE WHEN $4 OR NOT c."personal" OR m."seq" >= c."sharedFrom" THEN coalesce(a."held"::text, CASE WHEN $4 THEN '{}' END) END AS "held", coalesce(a."opened"::text, '{}') AS "shown", NOT $4 AND coalesce(a."checking", false) AS "checking",
            ${answerOpened('m')} AS "opened", c."personal",
            (SELECT json_agg(json_build_object('kind', o."kind", 'sourceId', o."sourceId", 'via', o."via", 'askerShut', o."askerShut",
              'skill', EXISTS (SELECT 1 FROM "thing" k WHERE k."id" = o."sourceId" AND k."kind" = 'skill'))) FROM "chat_answer_source" o WHERE o."messageId" = m."id" AND o."sourceId" = ANY($2::uuid[])) AS "own"
       FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId" LEFT JOIN "chat_answer" a ON a."messageId" = m."id"
      WHERE m."role" = 'agent' AND (m."chatId" = ANY($1::uuid[]) OR (m."chatId" = ANY($3::uuid[]) AND a."checking")) ORDER BY m."chatId", m."seq"`,
    [[...new Set(src.rows.map((x) => x.chatId))], [...new Set(src.rows.map((x) => x.sourceId))], chatIds, asker],
  );
  const chats = new Map<string, typeof r.rows>();
  for (const x of r.rows) chats.set(x.chatId, [...(chats.get(x.chatId) ?? []), x]);
  const out = new Map<string, Map<string, ShutAnswer & { opened: boolean }>>();
  for (const [chatId, rows] of chats) {
    const records = rows.map((x): AnswerRecord => {
      const own = (x.own ?? []).filter((o) => !(asker && o.skill)).map((o) => bad.get(keyOf({ chatId, ...o }))).filter((o) => o !== undefined);
      return { seq: Number(x.seq), own: own.length === 0 ? null : { absent: own.some((o) => o.absent), unknown: own.some((o) => o.unknown), sources: own.flatMap((o) => o.sources) }, held: x.held === null ? null : rangesOf(x.held), opened: asker ? [] : rangesOf(x.shown), checking: x.checking };
    });
    const shut = new Map(closedAnswers(records, src.rows.filter((s) => s.chatId === chatId).map((s) => ({ seq: Number(s.seq), absent: s.absent, unknown: s.unknown, sources: [s.sourceId] })), rows[0]?.personal === true ? 'chain' : CLOSING.shared).map((s) => [s.seq, s]));
    const chat = new Map<string, ShutAnswer & { opened: boolean }>();
    for (const x of rows) {
      const lost = (x.own ?? []).filter((o) => asker && o.skill && o.askerShut).map((o) => bad.get(keyOf({ chatId, ...o }))).filter((o) => o !== undefined);
      const by = shut.get(Number(x.seq));
      const s = lost.length === 0 ? by : { seq: Number(x.seq), absent: by?.absent === true || lost.some((o) => o.absent), unknown: by?.unknown ?? false, sources: [...new Set([...(by?.sources ?? []), ...lost.flatMap((o) => o.sources)])] };
      if (s !== undefined) chat.set(x.id, { ...s, opened: x.opened });
    }
    if (chat.size > 0) out.set(chatId, chat);
  }
  return out;
}

/** Закрытые ответы чатов. Открытых спросившим среди них нет; ответа по скрытой вещи раскрытие не открывает (Т05.28), а ему самому — никакого (Т05.51). */
export async function shutAnswers(q: pg.Pool | pg.PoolClient, chatIds: readonly string[], readers: readonly string[], hide: HideAnswers | null = null, asker = false): Promise<ShutAnswers> {
  const all = [...(await everyShut(q, chatIds, readers, hide, asker))].map(([id, answers]) => [id, new Map([...answers].filter(([, a]) => asker || !a.opened || a.absent))] as const);
  return new Map(all.filter(([, answers]) => answers.size > 0));
}

/** Ответы своего чата, закрытые хоть одному его читателю, вместе с раскрытыми: спросивший видит, что закрыто и что он открыл. */
export async function shutToOthers(q: pg.Pool | pg.PoolClient, chatId: string): Promise<ReadonlyMap<string, ShutAnswer & { readonly opened: boolean }>> {
  const readers = (await q.query<{ id: string }>(READERS, [chatId])).rows.map((x) => x.id);
  return (await everyShut(q, [chatId], readers, null)).get(chatId.toLowerCase()) ?? new Map<string, ShutAnswer & { opened: boolean }>();
}

/**
 * Что в этих чатах закрыто человеку. В своём чате, личном тоже, — ответы, доступ к опоре которых у него забрали, раскрыл он их другим или
 * нет (Т05.51).
 */
export async function closedToReader(q: pg.Pool | pg.PoolClient, viewerId: string, chatIds: readonly string[]): Promise<ShutAnswers> {
  if (chatIds.length === 0) return new Map();
  const r = await q.query<{ id: string; own: boolean }>(
    'SELECT c."id", c."ownerId" = $2 AS "own" FROM "chat" c WHERE c."id" = ANY($1::uuid[])',
    [chatIds, viewerId],
  );
  const of = (own: boolean): string[] => r.rows.filter((x) => x.own === own).map((x) => x.id);
  return new Map([...(await shutAnswers(q, of(false), [viewerId])), ...(await shutAnswers(q, of(true), [viewerId], null, true))]);
}

/** Номер первого закрытого ответа; null — закрытых нет. */
export const firstShut = (answers: ReadonlyMap<string, ShutAnswer> | undefined): number | null =>
  answers === undefined || answers.size === 0 ? null : Math.min(...[...answers.values()].map((a) => a.seq));

/** Кто, кроме владельца, читает переписку чата $1 сейчас. */
const READERS = `SELECT u."id" FROM "chat" rc JOIN "thing" rt ON rt."id" = rc."id" CROSS JOIN "user" u
  WHERE rc."id" = $1 AND u."id" <> rc."ownerId" AND ${readsTranscript('rc', 'rt', 'u."id"', isMasterSql('u."id"'))}`;

/** Что в чате закрыто хоть одному его читателю: это нельзя переносить в новый ответ (Т05.46). */
export interface Forbidden {
  /**
   * title — название вещи, если она открыта спросившему и не зашифрована; иначе null. Нужно только сверке готового ответа
   * на сервере (closed-check): в запрос к модели, в ответ API и в журнал не идёт.
   */
  readonly sources: readonly { readonly kind: AnswerSource['kind']; readonly id: string; readonly title: string | null }[];
  /** Закрытые ответы по порядку и источники, из-за которых они закрыты. */
  readonly answers: readonly { readonly id: string; readonly seq: number; readonly sources: readonly string[] }[];
}

/** Запретное для нового ответа. null — закрытого нет ни у кого, сверять ответ не с чем. */
export async function forbiddenIn(q: pg.Pool | pg.PoolClient, chatId: string): Promise<Forbidden | null> {
  const readers = (await q.query<{ id: string }>(READERS, [chatId])).rows.map((x) => x.id);
  if (readers.length === 0) return null;
  const r = await q.query<{ kind: AnswerSource['kind']; id: string; title: string | null }>(
    `SELECT DISTINCT x."kind", x."sourceId" AS "id", (SELECT nt."title" FROM "thing" nt WHERE nt."id" = x."sourceId" AND nt."kind" NOT IN ('chat', 'agent') AND NOT nt."personalOrigin"
              AND ${opensKept('nt', 'oc."ownerId"', isMasterSql('oc."ownerId"'))}) AS "title"
       FROM "chat" oc CROSS JOIN LATERAL (${sourcesOf('oc."id"', 'NULL::bigint')}) x
      WHERE oc."id" = ANY($1::uuid[]) AND (x."via" = 'read' OR (oc."personal" AND coalesce(oc."hideAnswers", '${DEFAULT_HIDE}') = 'any')) AND ${SHUT} ORDER BY 1, 2`,
    [[chatId], readers],
  );
  if (r.rows.length === 0) return null;
  const shut = [...((await shutAnswers(q, [chatId], readers)).get(chatId.toLowerCase()) ?? new Map<string, ShutAnswer>())];
  return { sources: r.rows, answers: shut.map(([id, a]) => ({ id, seq: a.seq, sources: a.sources })).sort((a, b) => a.seq - b.seq) };
}

/**
 * Из вещей и чатов ids — те, чья строка в памяти сама закрыла бы новый ответ чата: у открытого личного чата с выбором «строго» закрывает
 * и она (Т05.43). Такую строку в запрос не кладут (5.27). Чат вносит и свои источники, как в noteSources.
 */
export async function closingLines(q: pg.Pool | pg.PoolClient, chatId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set();
  const strict = await q.query(`SELECT 1 FROM "chat" c WHERE c."id" = $1 AND c."personal" AND coalesce(c."hideAnswers", '${DEFAULT_HIDE}') = 'any'`, [chatId]);
  if (strict.rows.length === 0) return new Set();
  const readers = (await q.query<{ id: string }>(READERS, [chatId])).rows.map((x) => x.id);
  if (readers.length === 0) return new Set();
  const r = await q.query<{ id: string }>(
    `SELECT l."id" FROM unnest($1::uuid[]) AS l("id") WHERE EXISTS (
       SELECT 1 FROM (
         SELECT 'file' AS "kind", f."id" AS "sourceId", 'line' AS "via" FROM "file" f WHERE f."id" = l."id"
         UNION ALL SELECT 'chat', c."id", 'line' FROM "chat" c WHERE c."id" = l."id"
         UNION ALL SELECT o."kind", o."sourceId", 'line' FROM "chat" lc CROSS JOIN LATERAL (${sourcesOf('lc."id"', 'NULL::bigint')}) o WHERE lc."id" = l."id"
       ) x WHERE x."sourceId" <> $3::uuid AND ${SHUT})`,
    [ids, readers, chatId],
  );
  return new Set(r.rows.map((x) => x.id));
}

/** Что было в запросе ответа. */
export interface AnswerRequest {
  /** Номера прежних сообщений, которые ушли модели сами или в пересказе: пары «с какого, по какой включительно». */
  readonly held: readonly (readonly [number, number])[];
  /** Ответ надо сверить с закрытым: до endCheck он закрыт читателям. */
  readonly check?: boolean;
}

/**
 * Записать, какие прежние сообщения модель получает для своего ответа messageId (после noteSources, до запроса; ещё раз — когда прежний
 * ответ прочитан инструментом: записи складываются). Не записано — ответ считается видевшим всю переписку.
 * Тем же запросом отмечаются те, что сейчас раскрыты (Т05.52); полученный раньше ещё закрытым раскрытым уже не станет.
 */
export async function noteRequest(q: pg.Pool | pg.PoolClient, ownerId: string, messageId: string, request: AnswerRequest): Promise<boolean> {
  const ok = request.held.every(([from, to]) => Number.isSafeInteger(from) && Number.isSafeInteger(to) && from > 0 && to >= from);
  if (!isUuid(ownerId) || !isUuid(messageId) || !ok) return false;
  const r = await q.query(
    `UPDATE "chat_answer" a SET "held" = coalesce(a."held", '{}') + $3::int8multirange, "checking" = a."checking" OR $4,
            "opened" = a."opened" + (coalesce((SELECT range_agg(int8range(om."seq", om."seq", '[]')) FROM "chat_message" om
              WHERE om."chatId" = m."chatId" AND om."seq" <@ $3::int8multirange AND ${answerOpened('om')}), '{}') - (coalesce(a."held", '{}') - a."opened"))
       FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId" WHERE a."messageId" = $1 AND m."id" = a."messageId" AND c."ownerId" = $2`,
    [messageId, ownerId, `{${request.held.map(([from, to]) => `[${from},${to}]`).join(',')}}`, request.check === true],
  );
  return r.rowCount === 1;
}

/**
 * Скилл отдают модели для ответа messageId (Т05.41, карточка 6.54): в ответе может оказаться его дословный кусок, поэтому до endCheck
 * ответ закрыт читателям. Скилл открыт каждому нынешнему читателю — ответ виден сразу; читателей нет — отметка никому не мешает и
 * остаётся, если сервер упадёт посреди ответа. Скилл, который ставит сама Система, приходит раньше записи о запросе. Вызывать до выдачи текста, в одной операции с записью о скилле.
 */
export async function holdForSkill(q: pg.PoolClient, chatId: string, messageId: string, skillId: string): Promise<void> {
  await q.query(
    `WITH readers AS (${READERS})
     INSERT INTO "chat_answer" ("messageId", "checking") SELECT $2::uuid, true
      WHERE (NOT EXISTS (SELECT 1 FROM readers)
         OR EXISTS (SELECT 1 FROM readers r JOIN "thing" t ON t."id" = $3 WHERE t."personalOrigin" OR NOT ${opensKept('t', 'r."id"', isMasterSql('r."id"'))}))
     ON CONFLICT ("messageId") DO UPDATE SET "checking" = true`,
    [chatId, messageId, skillId],
  );
}

/**
 * Сверка своего ответа закончена; used — закрытые источники, которые она в нём нашла: теперь это его опора. lost — скиллы из его опоры,
 * к которым у спросившего уже нет доступа: ответ закрыт и ему, пока доступ не вернут (Т05.41). Решается один раз, здесь.
 */
export async function endCheck(q: pg.Pool | pg.PoolClient, ownerId: string, messageId: string, used: readonly Pick<AnswerSource, 'kind' | 'id'>[], lost: readonly string[] = []): Promise<boolean> {
  if (![ownerId, messageId, ...used.map((x) => x.id), ...lost].every(isUuid)) return false;
  const r = await q.query(
    `WITH done AS (
       UPDATE "chat_answer" a SET "checking" = false FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId"
        WHERE a."messageId" = $1 AND m."id" = a."messageId" AND c."ownerId" = $2 RETURNING a."messageId"),
     found AS (
       INSERT INTO "chat_answer_source" ("messageId", "kind", "sourceId", "via")
       SELECT d."messageId", x."kind", x."id", 'read' FROM done d, unnest($3::text[], $4::uuid[]) AS x("kind", "id") ON CONFLICT DO NOTHING),
     shut AS (UPDATE "chat_answer_source" o SET "askerShut" = true FROM done d WHERE o."messageId" = d."messageId" AND o."sourceId" = ANY($5::uuid[]) AND o."via" = 'read')
     SELECT 1 FROM done`,
    [messageId, ownerId, used.map((x) => x.kind), used.map((x) => x.id), lost],
  );
  return r.rowCount === 1;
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
