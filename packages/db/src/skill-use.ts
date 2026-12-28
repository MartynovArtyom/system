// Скилл в ответе агента (карточка 6.51; Т07.12, Т07.35, Т10.32, Т10.47, Т13.23; договор #336 7986373986, решения 7986476447):
// какие скиллы агенту предложить, отдать текст взятого и записать это у ответа. Права — человека чата, на каждом обращении; прав
// самому агенту скилл не добавляет. Нет, удалён или закрыт — один ответ. Личный — из пула спросившего, в любом его чате (Т07.12).
import type pg from 'pg';
import { ASKED_BY, NOT_SKIPPED } from './answer-person.js';
import { holdForSkill } from './answer-sources.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { inForce, isMaster, ownRows, PERSON_SKILL_LIMITS, stopsOf, type SkillStop } from './person-skills.js';
import { isMasterSql, opens, opensKept } from './things.js';

export const SKILL_USE_LIMITS = {
  /** Скиллов-кандидатов за один запрос, новые первыми. */
  candidates: 500,
  /** Знаков описания: поле «когда применять» или начало текста. */
  hint: 200,
  /** Знаков текста всех скиллов на один ответ: поставленных Системой и взятых агентом. */
  chars: PERSON_SKILL_LIMITS.chars,
  /** Текстов прежних скиллов, с которыми сверяется один ответ. */
  quoted: 20,
} as const;

/** Как скилл попал в ответ. */
export const SKILL_WAYS = ['chosen', 'named', 'here', 'always', 'prescribed', 'mode'] as const;
export type SkillWay = (typeof SKILL_WAYS)[number];

/** Скилл, который агент может взять. */
export interface SkillOffer {
  readonly id: string;
  readonly title: string;
  /** «Когда применять», а если автор его не написал — начало текста (Т10.47). */
  readonly hint: string;
  /** Чей он; null — самого человека (Т10.32). */
  readonly owner: string | null;
  readonly version: number;
  readonly updatedAt: string;
}

export interface SkillTaker {
  readonly actor: JournalActor;
  readonly agentId: string;
  readonly chatId: string;
  /** Ответ агента, для которого скилл взят. */
  readonly messageId: string;
}

export interface TakeSkill {
  readonly id: string;
  readonly how: SkillWay;
  /** Версия, действовавшая в начале ответа; нет — нынешняя. */
  readonly version?: number;
  /** Знаков, которые ещё помещаются в ответ: длиннее — не отдаётся и не записывается. */
  readonly maxChars: number;
  readonly task?: { readonly number: number; readonly item: readonly number[] };
}

export type TakenSkill =
  | { readonly ok: true; readonly id: string; readonly title: string; readonly owner: string | null; readonly version: number; readonly text: string }
  | { readonly ok: false; readonly error: 'not-found' }
  | { readonly ok: false; readonly error: 'too-long'; readonly chars: number };

/** Скилл пункта или задачи, который пора поставить в ответ (6.53). */
export interface NodeSkillUse {
  readonly skillId: string;
  readonly how: SkillWay;
  readonly task: { readonly number: number; readonly item: readonly number[] };
}

/** Скилл, текст которого Система ставит в запрос сама. */
export interface PutSkill {
  readonly id: string;
  readonly title: string;
  readonly owner: string | null;
  readonly version: number;
  readonly text: string;
}

export interface PlacedSkills {
  /** Названные у сообщения (6.78, Т07.34): сильнее остальных, на один запрос. */
  readonly named: readonly PutSkill[];
  /** Включённые спросившим в этом чате (6.61, Т10.06) и «всегда» (Т07.53): сильные первыми. */
  readonly here: readonly PutSkill[];
  readonly always: readonly PutSkill[];
  readonly node: readonly PutSkill[];
  /** Включённые, которых поставить нельзя: работа стоит (Т07.14). */
  readonly stops: readonly SkillStop[];
  /** Сколько знаков занято из SKILL_USE_LIMITS.chars. */
  readonly chars: number;
}

/** Скилл под ответом глазами спросившего (Т07.35). Скрытого здесь нет вовсе. */
export type ShownSkill =
  | { readonly id: string; readonly title: string; readonly version: number; readonly how: SkillWay }
  | { readonly hidden: true }
  | { readonly deleted: true };

/** Скилл, названный у сообщения, глазами назвавшего (6.78). Имя — только открытого. usable — его можно назвать: открыт и не пуст. */
export interface NamedSkill {
  readonly title: string | null;
  readonly state: 'on' | 'closed' | 'deleted';
  readonly usable: boolean;
}

export interface SkillUse {
  /** Каковы сейчас эти скиллы для человека: до отправки и для отметок у сообщений (6.78). Отключение в чате здесь ни при чём (Т07.39). Несуществующий — deleted. */
  named(viewer: { readonly id: string }, skillIds: readonly string[]): Promise<ReadonlyMap<string, NamedSkill>>;
  /** Скиллы, открытые человеку: и свои, и чужие (Т07.12); отключённых им в этом чате нет (Т07.35). Скиллов без текста здесь нет. */
  offers(actor: JournalActor, chatId: string): Promise<SkillOffer[]>;
  /**
   * Отдать текст скилла, записать его у ответа и в журнал (skill.taken) и отложить показ ответа до сверки (holdForSkill) — одной операцией, до выдачи текста: не записалось —
   * ошибка, текста нет. Второй раз в том же ответе — та же версия, новой записи нет.
   */
  take(taker: SkillTaker, input: TakeSkill): Promise<TakenSkill>;
  /**
   * Поставить в ответ названные у сообщения скиллы (6.78), включённые спросившим (6.61) и скиллы идущей работы (6.53), нынешними версиями
   * (Т10.18), пока помещаются, в порядке силы. Скилл ставится один раз. Названный действует и отключённым в чате (Т07.39).
   * Названный или включённый не поставить — причина в stops; закрытый, удалённый и отключённый скилл работы пропускается.
   * Записано у ответа и в журнал до выдачи текста: не записалось — ошибка, текста нет.
   */
  place(taker: SkillTaker, node: readonly NodeSkillUse[], named?: readonly string[]): Promise<PlacedSkills>;
  /**
   * Скиллы, кусок которых уже был в ответах этого чата и чатов, которые он прочитал (Т05.41), в версиях, что там выдавали; open —
   * открыт ли скилл человеку сейчас. Кусок в новом ответе мог прийти из переписки. Не больше SKILL_USE_LIMITS.quoted, сначала
   * закрытые, потом новые.
   */
  quotedBefore(actor: JournalActor, chatId: string): Promise<readonly { readonly id: string; readonly text: string; readonly open: boolean }[]>;
  /** Скиллы под ответами на вопросы этого человека, по его правам (Т07.35). Чужие ответы и чаты, которых он не открывает, пропускаются. */
  shown(viewer: { readonly id: string }, messageIds: readonly string[]): Promise<ReadonlyMap<string, readonly ShownSkill[]>>;
}

/** Записать скилл у ответа и в журнал (skill.taken) и отложить показ ответа до сверки (holdForSkill). Второй раз в том же ответе — без записи. */
async function recordTaken(
  client: pg.PoolClient,
  journal: Journal,
  taker: SkillTaker,
  skill: { readonly id: string; readonly version: number },
  how: SkillWay,
  personal: boolean,
  task?: TakeSkill['task'],
): Promise<void> {
  const r = await client.query('INSERT INTO "answer_skill" ("messageId", "skillId", "version", "how", "task", "item", "named") VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING', [
    taker.messageId,
    skill.id,
    skill.version,
    // Названный предписан (Т07.34); что он назван — отдельным столбцом (миграция 1797535000000).
    how === 'named' ? 'prescribed' : how,
    task?.number ?? null,
    task === undefined ? null : [...task.item],
    how === 'named',
  ]);
  if (r.rowCount === 0) return;
  await holdForSkill(client, taker.chatId, taker.messageId, skill.id);
  await journal.record({
    action: 'skill.taken',
    person: { id: taker.actor.id, label: taker.actor.email },
    via: { kind: 'agent', id: taker.agentId },
    object: { type: 'thing', id: skill.id },
    // Личный ли чат — для показа автору скилла: использование в чужом личном чате ему не показывается (Т13.23).
    change: { version: { after: skill.version }, how: { after: how }, chat: { after: personal ? 'personal' : 'work' } },
    place: { chatId: taker.chatId, messageId: taker.messageId },
  });
}

/** Чат ответа личный? Не ответ этого чата или чат не этого человека — null. Замок: записи одного ответа идут по очереди. */
async function lockAnswer(client: pg.PoolClient, { actor, chatId, messageId }: SkillTaker): Promise<boolean | null> {
  const r = await client.query<{ personal: boolean }>(
    `SELECT c."personal" FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId" WHERE m."id" = $1 AND m."role" = 'agent' AND c."id" = $2 AND c."ownerId" = $3 FOR UPDATE OF m`,
    [messageId, chatId, actor.id],
  );
  return r.rows[0]?.personal ?? null;
}

const NOT_FOUND = { ok: false, error: 'not-found' } as const;

/** Начало текста одной строкой. */
export function skillHint(whenToUse: string | null, start: string): string {
  const said = (whenToUse ?? '').replace(/\s+/g, ' ').trim();
  const all = [...(said === '' ? start.replace(/\s+/g, ' ').trim() : said)];
  return all.length > SKILL_USE_LIMITS.hint ? `${all.slice(0, SKILL_USE_LIMITS.hint - 1).join('')}…` : all.join('');
}

export function createSkillUse(pool: pg.Pool, journal: Journal): SkillUse {
  /** Скиллы по id глазами человека; text — только у открытых. */
  async function look(q: pg.Pool | pg.PoolClient, personId: string, ids: readonly string[]): Promise<Map<string, PutSkill & { readonly open: boolean; readonly gone: boolean }>> {
    const wanted = ids.filter(isUuid);
    if (!isUuid(personId) || wanted.length === 0) return new Map();
    const r = await q.query<PutSkill & { open: boolean; gone: boolean }>(
      `SELECT x."id", x."gone", x."open", x."version", CASE WHEN x."open" THEN x."title" ELSE '' END AS "title", CASE WHEN x."open" THEN x."text" ELSE '' END AS "text", x."owner"
         FROM (SELECT t."id", t."title", s."text", s."revision" AS "version", CASE WHEN t."authorId" <> $2 THEN u."email" END AS "owner",
                      t."deletedAt" IS NOT NULL AS "gone", coalesce(NOT t."system" AND ${opens('t', '$2', '$3')}, FALSE) AS "open"
                 FROM "thing" t JOIN "skill" s ON s."id" = t."id" JOIN "user" u ON u."id" = t."authorId"
                WHERE t."id" = ANY($1::uuid[]) AND t."kind" = 'skill') x`,
      [wanted, personId, await isMaster(q, personId)],
    );
    return new Map(r.rows.map((x) => [x.id, x]));
  }

  return {
    async named(viewer, skillIds) {
      const seen = await look(pool, viewer.id, skillIds);
      return new Map(
        skillIds.map((id): [string, NamedSkill] => {
          const s = seen.get(id);
          if (s === undefined || s.gone) return [id, { title: null, state: 'deleted', usable: false }];
          return [id, s.open ? { title: s.title, state: 'on', usable: s.text !== '' } : { title: null, state: 'closed', usable: false }];
        }),
      );
    },

    async offers(actor, chatId) {
      if (!isUuid(actor.id)) return [];
      const master = await isMaster(pool, actor.id);
      const r = await pool.query<{ id: string; title: string; whenToUse: string | null; start: string; owner: string | null; revision: number; updatedAt: Date }>(
        `SELECT t."id", t."title", s."whenToUse", left(s."text", $4) AS "start", CASE WHEN t."authorId" <> $1 THEN u."email" END AS "owner", s."revision", s."updatedAt"
           FROM "thing" t JOIN "skill" s ON s."id" = t."id" JOIN "user" u ON u."id" = t."authorId"
          WHERE t."kind" = 'skill' AND NOT t."system" AND s."text" <> '' AND ${opens('t', '$1', '$2')} AND ${NOT_SKIPPED('t."id"', '$5', '$1')}
          ORDER BY s."updatedAt" DESC, t."id" LIMIT $3`,
        // Начало берётся с запасом: переводы строк и отступы сожмутся.
        [actor.id, master, SKILL_USE_LIMITS.candidates, SKILL_USE_LIMITS.hint * 3, isUuid(chatId) ? chatId : null],
      );
      return r.rows.map((x) => ({ id: x.id, title: x.title, hint: skillHint(x.whenToUse, x.start), owner: x.owner, version: x.revision, updatedAt: x.updatedAt.toISOString() }));
    },

    async take(taker, input) {
      const { actor, chatId, messageId } = taker;
      if (![actor.id, chatId, messageId, input.id].every(isUuid)) return NOT_FOUND;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const personal = await lockAnswer(client, taker);
        const master = await isMaster(client, actor.id);
        const before = await client.query<{ version: number }>('SELECT "version" FROM "answer_skill" WHERE "messageId" = $1 AND "skillId" = $2', [messageId, input.id]);
        const taken = before.rows[0]?.version;
        const r = await client.query<{ id: string; title: string; owner: string | null; version: number; text: string }>(
          `SELECT t."id", t."title", CASE WHEN t."authorId" <> $2 THEN u."email" END AS "owner", v."number" AS "version", v."text"
             FROM "thing" t JOIN "skill" s ON s."id" = t."id" JOIN "user" u ON u."id" = t."authorId"
             JOIN "skill_version" v ON v."skillId" = s."id" AND v."number" = coalesce($4::integer, s."revision")
            WHERE t."id" = $1 AND t."kind" = 'skill' AND NOT t."system" AND s."text" <> '' AND ${opens('t', '$2', '$3')} AND ${NOT_SKIPPED('t."id"', '$5', '$2')}`,
          [input.id, actor.id, master, taken ?? input.version ?? null, chatId],
        );
        const skill = r.rows[0];
        if (personal === null || skill === undefined) {
          await client.query('ROLLBACK');
          return NOT_FOUND;
        }
        if (skill.text.length > input.maxChars) {
          await client.query('ROLLBACK');
          return { ok: false, error: 'too-long', chars: skill.text.length };
        }
        if (taken === undefined) {
          await recordTaken(client, journal, taker, skill, input.how, personal, input.task);
        }
        await client.query('COMMIT');
        return { ok: true, id: skill.id, title: skill.title, owner: skill.owner, version: skill.version, text: skill.text };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async place(taker, node, named = []) {
      if (![taker.actor.id, taker.chatId, taker.messageId].every(isUuid)) throw new Error('скиллы ответа: ответа нет');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const personal = await lockAnswer(client, taker);
        if (personal === null) throw new Error('скиллы ответа: ответа нет');
        const master = await isMaster(client, taker.actor.id);
        const placed = new Map<string, PutSkill>();
        const own = await ownRows(client, taker.actor.id, taker.chatId);
        const byPerson = { here: [] as PutSkill[], always: [] as PutSkill[] };
        let chars = 0;
        const said: PutSkill[] = [];
        const stops: SkillStop[] = [];
        const seen = await look(client, taker.actor.id, named);
        for (const skillId of new Set(named)) {
          const s = seen.get(skillId);
          const state = s === undefined || s.gone ? 'deleted' : !s.open ? 'closed' : chars + s.text.length > SKILL_USE_LIMITS.chars ? 'no-room' : null;
          if (s === undefined || state !== null) {
            // Включён и сам по себе — причину назовёт включение ниже: его можно отключить, и дважды о нём не говорится.
            if (!own.some((r) => r.skillId === skillId && !r.off && r.source !== 'agent')) stops.push({ skillId, state: state ?? 'deleted', source: 'named' });
            continue;
          }
          const skill = { id: s.id, title: s.title, owner: s.owner, version: s.version, text: s.text };
          await recordTaken(client, journal, taker, skill, 'named', personal);
          placed.set(skill.id, skill);
          said.push(skill);
          chars += skill.text.length;
        }
        const rest = own.filter((r) => !placed.has(r.skillId));
        const forced = inForce(rest, chars);
        stops.push(...stopsOf(rest, chars).map(({ row, state, source }) => ({ skillId: row.skillId, state, source })));
        for (const { row, state } of forced) {
          if (state !== 'on' || row.source === 'agent') continue;
          const skill = { id: row.skillId, title: row.title, owner: row.owner, version: row.version, text: row.text };
          await recordTaken(client, journal, taker, skill, row.source, personal);
          placed.set(skill.id, skill);
          byPerson[row.source].push(skill);
          chars += skill.text.length;
        }
        const forWork: PutSkill[] = [];
        for (const { skillId, how, task } of node) {
          if (!isUuid(skillId) || placed.has(skillId)) continue;
          const r = await client.query<PutSkill>(
            `SELECT t."id", t."title", CASE WHEN t."authorId" <> $2 THEN u."email" END AS "owner", s."revision" AS "version", s."text"
               FROM "thing" t JOIN "skill" s ON s."id" = t."id" JOIN "user" u ON u."id" = t."authorId"
              WHERE t."id" = $1 AND t."kind" = 'skill' AND NOT t."system" AND s."text" <> '' AND ${opens('t', '$2', '$3')} AND ${NOT_SKIPPED('t."id"', '$4', '$2')}`,
            [skillId, taker.actor.id, master, taker.chatId],
          );
          const [skill] = r.rows;
          if (skill === undefined || chars + skill.text.length > SKILL_USE_LIMITS.chars) continue;
          await recordTaken(client, journal, taker, skill, how, personal, task);
          placed.set(skillId, skill);
          forWork.push(skill);
          chars += skill.text.length;
        }
        await client.query('COMMIT');
        return { named: said, ...byPerson, node: forWork, stops, chars };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async quotedBefore(actor, chatId) {
      if (![actor.id, chatId].every(isUuid)) return [];
      const r = await pool.query<{ id: string; text: string; open: boolean }>(
        `SELECT t."id", v."text", ${opensKept('t', '$1::uuid', isMasterSql('$1::uuid'))} AS "open"
           FROM (SELECT k."skillId", k."version", max(k."takenAt") AS "at"
                   FROM (SELECT c."id" FROM "chat" c WHERE c."id" = $2 AND c."ownerId" = $1
                         UNION
                         SELECT o."sourceId" FROM "chat_source" o JOIN "chat" c ON c."id" = o."chatId" AND c."ownerId" = $1
                          WHERE o."chatId" = $2 AND o."kind" = 'chat' AND o."via" = 'read') r
                   JOIN "chat_message" m ON m."chatId" = r."id" JOIN "answer_skill" k ON k."messageId" = m."id"
                  WHERE EXISTS (SELECT 1 FROM "chat_source" s WHERE s."chatId" = $2 AND s."sourceId" = k."skillId" AND s."via" = 'read')
                  GROUP BY 1, 2) k
           JOIN "thing" t ON t."id" = k."skillId" JOIN "skill_version" v ON v."skillId" = k."skillId" AND v."number" = k."version"
          ORDER BY 3, k."at" DESC LIMIT $3`,
        [actor.id, chatId, SKILL_USE_LIMITS.quoted],
      );
      return r.rows;
    },

    async shown(viewer, messageIds) {
      const ids = messageIds.filter(isUuid);
      const out = new Map<string, ShownSkill[]>();
      if (!isUuid(viewer.id) || ids.length === 0) return out;
      const master = await isMaster(pool, viewer.id);
      const r = await pool.query<{ messageId: string; skillId: string; version: number; how: SkillWay; title: string | null; open: boolean | null; gone: boolean; secret: boolean | null }>(
        `SELECT a."messageId", a."skillId", a."version", CASE WHEN a."named" THEN 'named' ELSE a."how" END AS "how", t."title", ${opens('t', '$1', '$2')} AS "open",
                (t."id" IS NULL OR (t."deletedAt" IS NOT NULL AND (t."authorId" = $1 OR t."visibility" <> 'hidden'))) AS "gone",
                (t."visibility" = 'hidden' OR t."system") AS "secret"
           FROM "answer_skill" a JOIN "chat_message" m ON m."id" = a."messageId" JOIN "chat" c ON c."id" = m."chatId" JOIN "thing" ct ON ct."id" = c."id"
           LEFT JOIN "thing" t ON t."id" = a."skillId"
          WHERE a."messageId" = ANY($3::uuid[]) AND ${opens('ct', '$1', '$2')} AND ${ASKED_BY} = $1
          ORDER BY a."takenAt", a."skillId"`,
        [viewer.id, master, ids],
      );
      for (const x of r.rows) {
        const skill: ShownSkill | null = x.gone
          ? { deleted: true }
          : x.open === true
            ? { id: x.skillId, title: x.title ?? '', version: x.version, how: x.how }
            : // О скрытом читателю не говорится вовсе (Т10.11, Т05.28).
              x.secret === true
              ? null
              : { hidden: true };
        if (skill !== null) out.set(x.messageId, [...(out.get(x.messageId) ?? []), skill]);
      }
      return out;
    },
  };
}
