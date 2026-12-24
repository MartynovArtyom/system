// Запись версии скилла (карточка 6.3; Т10.18–Т10.20, Т10.31, Т14.06; договор #291 7960530275). Зовётся швом вещей после
// любой правки имени, текста или «когда применять», каким бы адресом её ни сделали, — той же транзакцией. Чтение и откат — в skills.ts.
import type pg from 'pg';
import type { Journal, JournalActor } from './journal.js';
import { notifySystem } from './notifications.js';

/**
 * Записать версию, если номер правки вырос, и сообщить тем, кто скилл открывал и открывает сейчас. Скилл уже под замком.
 * opens — правило «кто открывает» для человека u и вещи t. Возвращает номер версии; null — правки не было.
 */
export async function keepVersion(
  client: pg.PoolClient,
  journal: Journal,
  actor: JournalActor,
  skillId: string,
  opens: string,
  restoredFrom: number | null,
): Promise<number | null> {
  const made = await client.query<{ number: number; title: string }>(
    `INSERT INTO "skill_version" ("skillId", "number", "title", "text", "whenToUse", "authorId", "restoredFrom")
     SELECT s."id", s."revision", t."title", s."text", s."whenToUse", $2, $3 FROM "skill" s JOIN "thing" t ON t."id" = s."id" WHERE s."id" = $1
     ON CONFLICT ("skillId", "number") DO NOTHING RETURNING "number", "title"`,
    [skillId, actor.id, restoredFrom],
  );
  const version = made.rows[0];
  if (version === undefined) return null;
  // Своя правка увиденное не портит: видел всё до неё — видел и её. Не видел чужих правок — пометка остаётся.
  await client.query(
    `INSERT INTO "skill_seen" AS n ("skillId", "personId", "revision") VALUES ($1, $2, $3)
     ON CONFLICT ("skillId", "personId") DO UPDATE SET "revision" = excluded."revision" WHERE n."revision" >= excluded."revision" - 1`,
    [skillId, actor.id, version.number],
  );
  // Порядок по id — один для всех, кто пишет уведомления: встречные правки не ждут друг друга.
  const readers = await client.query<{ id: string; email: string }>(
    `SELECT u."id", u."email" FROM "skill_seen" n JOIN "user" u ON u."id" = n."personId" JOIN "thing" t ON t."id" = n."skillId"
      WHERE n."skillId" = $1 AND n."personId" <> $2 AND ${opens} ORDER BY u."id"`,
    [skillId, actor.id],
  );
  const params = { thing: { id: skillId, kind: 'skill', title: version.title }, revision: version.number, by: { id: actor.id, email: actor.email } };
  for (const reader of readers.rows) {
    // Десять правок подряд — одно уведомление; пометка у скилла стоит всегда.
    await notifySystem(client, journal, reader, 'skill.updated', params, { key: `skill.updated:${skillId}`, within: 'hour' });
  }
  return version.number;
}
