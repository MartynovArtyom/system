// С какой версии человек видит историю вещи (ответ владельца 22.12, #291 7963369114): автор — всю, Мастер — всю, кроме написанного, пока скилл был личным, остальные —
// с той, что была нынешней, когда вещь им открыли. Открыть её можно по-разному (поделились, роль, категория, видимость), и
// время каждого пути не хранится. Поэтому перед каждой правкой вещи запоминаем, кто её открывает и какая версия сейчас
// нынешняя: до следующей правки новых версий не бывает, и момент открытия с точностью до версии известен.
// Годится любой вещи с версиями; opens передаёт things.ts, который стоит на этом файле.
import type pg from 'pg';

type Q = pg.Pool | pg.PoolClient;

/** Условие «человек открывает вещь» (opens из things.ts). */
type Opens = (thing: string, viewer: string, master: string) => string;

const isMaster = (person: string): string => `EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = ${person})`;

/**
 * Запомнить читающих — под замком вещи и до самой правки: иначе открытое этой же правкой показало бы прежнюю версию.
 * Автор видит всю историю и без этого. Мастер — как все: ему вещь открыта с рождения, а личный скилл — нет (Т07.57).
 */
export async function rememberReaders(client: pg.PoolClient, thingId: string, revision: number, opens: Opens): Promise<void> {
  if (revision < 1) return;
  await client.query(
    `INSERT INTO "version_reader" ("thingId", "personId", "since")
     SELECT t."id", u."id", $2 FROM "thing" t CROSS JOIN "user" u
      WHERE t."id" = $1 AND u."id" <> t."authorId" AND ${opens('t', 'u."id"', isMaster('u."id"'))}
     ON CONFLICT DO NOTHING`,
    [thingId, revision],
  );
}

/**
 * Забыть тех, кому вещь больше не открыта: откроют снова — история начнётся заново (Т10.41). Зовётся в конце каждого
 * действия, которое доступ забирает; без thingId — по всем вещам: так меняют роли и категории.
 */
export async function forgetReaders(client: pg.PoolClient, opens: Opens, thingId: string | null = null): Promise<void> {
  await client.query(
    `DELETE FROM "version_reader" vr USING "thing" t
      WHERE t."id" = vr."thingId" AND ($1::uuid IS NULL OR vr."thingId" = $1) AND NOT ${opens('t', 'vr."personId"', isMaster('vr."personId"'))}`,
    [thingId],
  );
}

/** Первая версия, которую видит человек, открывающий вещь; открыли после последней правки — только нынешняя. */
export async function readsSince(q: Q, thingId: string, personId: string, revision: number): Promise<number> {
  const r = await q.query<{ since: number }>('SELECT "since" FROM "version_reader" WHERE "thingId" = $1 AND "personId" = $2', [thingId, personId]);
  return r.rows[0]?.since ?? revision;
}

/** Где у вещей этого вида лежит увиденное, версии и нынешний номер. */
export interface MarkedKind {
  /** Таблица «до какой версии человек видел» и её столбец с id вещи. */
  readonly seen: string;
  readonly versions: string;
  readonly id: string;
  /** Нынешний номер версии вещи t — выражение SQL. */
  readonly now: string;
}

/**
 * С какой версии чужие правки для человека новые — sn."revision"; вещь зовётся t. Пометку «обновлён» получает и тот, кому вещь
 * открыта, а он её не открывал (Т10.43): счёт — с версии, которую он застал. Доступ забрали и вернули — раньше дня возврата для
 * него ничего нет (Т10.41). Мастеру открыто почти всё, поэтому ему — только если с ним поделились по имени или он видел сам.
 * Автору вещь открыта всегда: у него только то, что он видел. NULL — пометки быть не может.
 */
export const markedFrom = (kind: MarkedKind, viewer: string): string => `LEFT JOIN LATERAL (
  SELECT CASE WHEN n."revision" IS NULL AND r."since" IS NULL THEN NULL
              WHEN t."authorId" = ${viewer} THEN n."revision"
              WHEN n."revision" IS NULL AND ${isMaster(viewer)}
                   AND NOT EXISTS (SELECT 1 FROM "thing_access" na WHERE na."thingId" = t."id" AND na."userId" = ${viewer}) THEN NULL
              ELSE greatest(n."revision", coalesce(r."since", ${kind.now})) END AS "revision"
    FROM (SELECT 1) one LEFT JOIN "${kind.seen}" n ON n."${kind.id}" = t."id" AND n."personId" = ${viewer}
    LEFT JOIN "version_reader" r ON r."thingId" = t."id" AND r."personId" = ${viewer}) sn ON true`;

/** Столбцы "seenRevision" и "updated" при markedFrom: своя правка пометки не даёт. */
export const markColumns = (kind: MarkedKind, viewer: string): string => `sn."revision" AS "seenRevision", (sn."revision" IS NOT NULL AND EXISTS (
  SELECT 1 FROM "${kind.versions}" nv WHERE nv."${kind.id}" = t."id" AND nv."number" > sn."revision" AND nv."authorId" IS DISTINCT FROM ${viewer})) AS "updated"`;
