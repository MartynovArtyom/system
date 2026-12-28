// Кому сообщить о правке скилла (карточка 6.71; Т10.43, Т14.06; договор #459 8070918616): тому, кто им пользуется, и автору.
import type pg from 'pg';
import { ASKED_BY, NOT_SKIPPED } from './answer-person.js';
import { isMasterSql, readsTranscript } from './things.js';

/** Сколько дней после ответа, где скилл назвали или взял агент, человек считается пользующимся: ежемесячная работа укладывается. */
export const SKILL_USE_DAYS = 35;

/** Автору — о каждой чужой правке его скилла, пользуется он им сам или нет (решение координатора, #459 8070970327). */
const AUTHOR_ALWAYS = true;

export interface SkillReader {
  readonly id: string;
  readonly email: string;
  readonly master: boolean;
}

/**
 * Пользуется тот, у кого скилл «всегда» или «в этом агенте», и тот, в чьём ответе он недавно был назван или взят агентом.
 * Поставленный процессом или режимом человек не выбирал. Скилл уже под замком; opens — «кто открывает» для человека u и вещи t.
 */
export async function skillReaders(client: pg.PoolClient, skillId: string, editorId: string, opens: string): Promise<SkillReader[]> {
  const r = await client.query<SkillReader>(
    `SELECT u."id", u."email", ${isMasterSql('u."id"')} AS "master" FROM (
       SELECT o."authorId" AS "id" FROM "thing" o WHERE o."id" = $1 AND $3::boolean
       UNION SELECT w."personId" FROM "person_skill" w WHERE w."skillId" = $1 AND w."on"
       UNION SELECT w."personId" FROM "chat_person_skill" w JOIN "chat" c ON c."id" = w."chatId" JOIN "thing" ct ON ct."id" = c."id"
              WHERE w."skillId" = $1 AND w."here" AND NOT w."off" AND ct."deletedAt" IS NULL AND ${readsTranscript('c', 'ct', 'w."personId"', isMasterSql('w."personId"'))}
       UNION SELECT q."personId" FROM "answer_skill" a JOIN "chat_message" m ON m."id" = a."messageId" CROSS JOIN LATERAL (SELECT ${ASKED_BY} AS "personId") q
              WHERE a."skillId" = $1 AND a."takenAt" > now() - make_interval(days => $4)
                AND (a."named" OR (a."how" = 'chosen' AND ${NOT_SKIPPED('a."skillId"', 'm."chatId"', 'q."personId"')}))
     ) x JOIN "user" u ON u."id" = x."id" JOIN "thing" t ON t."id" = $1
      WHERE u."id" <> $2 AND ${opens} ORDER BY u."id"`,
    [skillId, editorId, AUTHOR_ALWAYS, SKILL_USE_DAYS],
  );
  return r.rows;
}
