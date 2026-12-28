// Запись версии скилла (карточка 6.3; Т10.18–Т10.20, Т10.31, Т14.06; договор #291 7960530275). Зовётся швом вещей после
// любой правки имени, текста, «когда применять» или признаков, каким бы адресом её ни сделали, — той же транзакцией. Чтение и откат — в skills.ts.
import type pg from 'pg';
import type { Journal, JournalActor } from './journal.js';
import { notifySystem } from './notifications.js';
import { skillReaders } from './skill-readers.js';
import { markedFrom, type MarkedKind } from './version-readers.js';

/** Пометка «обновлён» у скилла; правило — общее для вещей с версиями. */
export const MARKED_SKILL: MarkedKind = { seen: 'skill_seen', versions: 'skill_version', id: 'skillId', now: `coalesce((SELECT ns."revision" FROM "skill" ns WHERE ns."id" = t."id"), 0)` };

/**
 * Записать версию, если номер правки вырос, и сообщить автору и тем, кто скиллом пользуется (Т10.43). Скилл уже под замком.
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
    `INSERT INTO "skill_version" ("skillId", "number", "title", "text", "whenToUse", "signs", "authorId", "restoredFrom")
     SELECT s."id", s."revision", t."title", s."text", s."whenToUse", s."signs", $2, $3 FROM "skill" s JOIN "thing" t ON t."id" = s."id" WHERE s."id" = $1
     ON CONFLICT ("skillId", "number") DO NOTHING RETURNING "number", "title"`,
    [skillId, actor.id, restoredFrom],
  );
  const version = made.rows[0];
  if (version === undefined) return null;
  // Своя правка увиденное не портит: видел всё до неё — видел и её. Не видел чужих правок — пометка остаётся.
  await client.query(
    `INSERT INTO "skill_seen" ("skillId", "personId", "revision")
     SELECT t."id", $2, $3 FROM "thing" t ${markedFrom(MARKED_SKILL, '$2')} WHERE t."id" = $1 AND coalesce(sn."revision", $3) >= $3::integer - 1
     ON CONFLICT ("skillId", "personId") DO UPDATE SET "revision" = excluded."revision"`,
    [skillId, actor.id, version.number],
  );
  // Порядок по id — один для всех, кто пишет уведомления: встречные правки не ждут друг друга.
  const readers = await skillReaders(client, skillId, actor.id, opens);
  // Мастеру пометка стоит, если он скиллом пользуется в момент правки: запоминаем, с какой версии. Выключит потом — не пропадёт.
  const master = readers.find((r) => r.master);
  if (master !== undefined) {
    await client.query('INSERT INTO "skill_seen" ("skillId", "personId", "revision") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [skillId, master.id, version.number - 1]);
  }
  const params = { thing: { id: skillId, kind: 'skill', title: version.title }, revision: version.number, by: { id: actor.id, email: actor.email } };
  for (const reader of readers) {
    // Десять правок подряд — одно уведомление; пометка у скилла стоит всегда.
    await notifySystem(client, journal, reader, 'skill.updated', params, { key: `skill.updated:${skillId}`, within: 'hour' });
  }
  return version.number;
}
