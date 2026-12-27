// Когда действует скилл человека (карточка 6.61; Т07.14, Т07.34–Т07.39, Т07.42, Т07.53, Т07.55, Т10.06; договор #360 7994484260):
// «всегда» во всех его чатах, «в этом агенте» — в одном чате, и отключён в одном чате. Всё это — про него одного: чужим запросам не
// добавляется и другим не видно. Права на скилл — его же, на каждом обращении.
import type pg from 'pg';
import { ASKED_BY, openTranscripts } from './chats.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { opens } from './things.js';
import { countWords } from './words.js';

/** Пределы исполнения (договор #360, раздел 5; не строки ТЗ). */
export const PERSON_SKILL_LIMITS = {
  always: 10,
  /** Включённых одним человеком в одном чате. */
  here: 10,
  /** Знаков текста всех скиллов на один ответ: включённых человеком, скиллов задачи и взятых агентом. */
  chars: 100_000,
  /** Названных у одного сообщения (6.78, договор #504 8069578502). */
  named: 5,
} as const;

/** off бывает только в чате: человек отключил скилл здесь. */
export const OWN_SKILL_STATES = ['on', 'off', 'closed', 'deleted', 'no-room'] as const;
export type OwnSkillState = (typeof OWN_SKILL_STATES)[number];
/** Почему предписанный скилл не поставлен в ответ. */
export type SkillStopState = Exclude<OwnSkillState, 'on' | 'off'>;

/** Чем скилл включён; agent — его брал сам агент, а человек отключил. */
export type OwnSkillSource = 'here' | 'always' | 'agent';
/** named — человек назвал его у сообщения (6.78): действует на один запрос, снимать нечего. */
export type SkillStopSource = Exclude<OwnSkillSource, 'agent'> | 'named';

/** Скилл глазами того, кто его включил или отключил. id — только пока скилл ему открыт. source — только в списке чата. */
export interface OwnSkill {
  readonly key: string;
  readonly id?: string;
  readonly title: string;
  readonly owner?: string;
  readonly source?: OwnSkillSource;
  readonly state: OwnSkillState;
  readonly chars: number;
  readonly words: number;
}

export interface OwnSkills {
  readonly items: readonly OwnSkill[];
  /** Сколько уходит в каждый запрос: только действующие. */
  readonly chars: number;
  readonly words: number;
}

export type OwnSkillsResult =
  | { readonly ok: true; readonly value: OwnSkills; readonly noRoom: boolean }
  | { readonly ok: false; readonly error: 'not-found' }
  | { readonly ok: false; readonly error: 'too-many'; readonly limit: number };

/** Причина в записи ответа: id, а не имя — имя подставляется тому, чей это скилл. */
export interface SkillStop {
  readonly skillId: string;
  readonly state: SkillStopState;
  readonly source: SkillStopSource;
}

/** Причина глазами читателя. unavailable — работа стояла, а о скилле ему не говорится (Т07.38). */
export type ShownStop = { readonly key?: string; readonly title: string; readonly state: SkillStopState; readonly source: SkillStopSource } | { readonly state: 'unavailable' };

/** Что показать у скилла под ответом. remove — скилл можно отключить в этом чате; removed — уже отключён. */
export interface SkillMark {
  readonly remove: 'chat' | null;
  readonly removed: boolean;
}

export interface SkillLens {
  mark(messageId: string, skill: { readonly id: string; readonly how: string }): SkillMark;
  /** names — имена названных у сообщения скиллов, какими их видел спросивший (6.78): они в самом сообщении. */
  stops(messageId: string, stored: readonly SkillStop[], names?: ReadonlyMap<string, string>): ShownStop[];
}

export interface PersonSkills {
  always(actor: { readonly id: string }): Promise<OwnSkills>;
  /** Отметить «всегда» открытый человеку скилл, и личный. Повтор — без записи. */
  mark(actor: JournalActor, skillId: string): Promise<OwnSkillsResult>;
  /** Убрать отметку во всех чатах; ref — key или id скилла. Повтор — без записи. */
  unmark(actor: JournalActor, ref: string): Promise<OwnSkillsResult>;
  /** Какие из этих скиллов отмечены им «всегда». */
  marked(actor: { readonly id: string }, skillIds: readonly string[]): Promise<ReadonlySet<string>>;
  /** Поместится ли этот текст вместе с остальными отметками. */
  willFit(actor: { readonly id: string }, skillId: string, text: string): Promise<boolean>;

  /** Свой список в чате: включённые здесь, «всегда» и отключённые; null — чат ему закрыт. */
  inChat(actor: { readonly id: string }, chatId: string): Promise<OwnSkills | null>;
  /** Включить в этом чате (Т10.06): отключённый снова действует. */
  turnOn(actor: JournalActor, chatId: string, ref: string): Promise<OwnSkillsResult>;
  /** Убрать из включённых в этом чате: агент потом может взять его сам. */
  turnOff(actor: JournalActor, chatId: string, ref: string): Promise<OwnSkillsResult>;
  /** Отключить в этом чате (Т07.35): включённый, «всегда» или тот, что был в ответе этому человеку. */
  skip(actor: JournalActor, chatId: string, ref: string): Promise<OwnSkillsResult>;
  /** Отменить отключение: всё, как было до него (Т07.39). */
  restore(actor: JournalActor, chatId: string, ref: string): Promise<OwnSkillsResult>;
  /** Скиллы, из-за которых работа человека в этом чате стоит: над полем ввода (Т07.38). */
  stops(actor: { readonly id: string }, chatId: string): Promise<ShownStop[]>;
  /** Кнопки и причины у ответов одного чата. Чат читателю уже открыт вызывающим. */
  lens(viewer: { readonly id: string }, chatId: string, messageIds: readonly string[]): Promise<SkillLens>;
}

type Q = pg.Pool | pg.PoolClient;

export interface OwnRow {
  readonly key: string;
  readonly skillId: string;
  readonly title: string;
  readonly owner: string | null;
  readonly version: number;
  readonly text: string;
  readonly source: OwnSkillSource;
  readonly off: boolean;
  readonly gone: boolean;
  readonly open: boolean;
}

const NOT_FOUND = { ok: false, error: 'not-found' } as const;

export const isMaster = async (q: Q, id: string): Promise<boolean> =>
  (await q.query<{ master: boolean }>('SELECT EXISTS (SELECT 1 FROM "installation" WHERE "masterUserId" = $1) AS "master"', [id])).rows[0]?.master === true;

/** Скилл не отключён этим человеком в этом чате: условие SQL. */
export const NOT_SKIPPED = (skill: string, chat: string, person: string): string =>
  `NOT EXISTS (SELECT 1 FROM "chat_person_skill" k WHERE k."chatId" = ${chat} AND k."skillId" = ${skill} AND k."personId" = ${person} AND k."off")`;

/**
 * Что человек включил и отключил, сильные первыми (Т07.55): «в этом агенте», потом «всегда», внутри — в порядке включения. Скилл,
 * включённый обоими способами, здесь один раз, как «в этом агенте». Без чата — только «всегда».
 */
export async function ownRows(q: Q, personId: string, chatId: string | null): Promise<OwnRow[]> {
  if (!isUuid(personId) || (chatId !== null && !isUuid(chatId))) return [];
  const r = await q.query<OwnRow>(
    `SELECT x.*, CASE WHEN x."open" THEN x."now" ELSE x."was" END AS "title" FROM (
       SELECT o.*, t."title" AS "now", CASE WHEN t."authorId" <> $1 THEN u."email" END AS "owner",
              coalesce(s."revision", 0) AS "version", coalesce(s."text", '') AS "text", (s."id" IS NULL OR t."deletedAt" IS NOT NULL) AS "gone",
              coalesce(NOT t."system" AND ${opens('t', '$1', '$2')}, FALSE) AS "open"
         FROM (SELECT coalesce(c."skillId", p."skillId") AS "skillId", coalesce(c."off", FALSE) AS "off",
                      CASE WHEN c."here" THEN 'here' WHEN p."id" IS NOT NULL THEN 'always' ELSE 'agent' END AS "source",
                      CASE WHEN c."here" OR p."id" IS NULL THEN c."id" ELSE p."id" END AS "key",
                      CASE WHEN c."here" OR p."id" IS NULL THEN c."title" ELSE p."title" END AS "was",
                      CASE WHEN c."here" OR p."id" IS NULL THEN c."markedAt" ELSE p."markedAt" END AS "markedAt"
                 FROM (SELECT * FROM "person_skill" WHERE "personId" = $1 AND "on") p
                 FULL JOIN (SELECT * FROM "chat_person_skill" WHERE "personId" = $1 AND "chatId" = $3::uuid AND ("here" OR "off")) c ON c."skillId" = p."skillId") o
         LEFT JOIN "thing" t ON t."id" = o."skillId" AND t."kind" = 'skill' LEFT JOIN "skill" s ON s."id" = t."id" LEFT JOIN "user" u ON u."id" = t."authorId") x
      -- Скилл агента, который человеку закрыли, действовать уже не может: показывать нечего.
      WHERE x."source" <> 'agent' OR x."open"
      ORDER BY array_position(ARRAY['here', 'always', 'agent'], x."source"), x."markedAt", x."key"`,
    [personId, await isMaster(q, personId), chatId],
  );
  return r.rows;
}

/** Что из включённого ставится в запрос, а что нет и почему: единственное место. */
export function inForce(rows: readonly OwnRow[], used = 0): { readonly row: OwnRow; readonly state: OwnSkillState }[] {
  // used — сколько знаков уже заняли названные у сообщения (6.78): они сильнее (Т07.55).
  let chars = used;
  return rows.map((row) => {
    // Отключённый работу не держит, что бы с ним ни стало (Т07.36).
    if (row.off) return { row, state: 'off' };
    if (row.gone) return { row, state: 'deleted' };
    if (!row.open) return { row, state: 'closed' };
    if (chars + row.text.length > PERSON_SKILL_LIMITS.chars) return { row, state: 'no-room' };
    chars += row.text.length;
    return { row, state: 'on' };
  });
}

/** Включённые, которых не поставить. */
export const stopsOf = (rows: readonly OwnRow[], used = 0): { readonly row: OwnRow; readonly state: SkillStopState; readonly source: SkillStopSource }[] =>
  inForce(rows, used).flatMap(({ row, state }) => (state === 'on' || state === 'off' || row.source === 'agent' ? [] : [{ row, state, source: row.source }]));

function viewOf(rows: readonly OwnRow[], inChat: boolean): OwnSkills {
  const items = inForce(rows).map(({ row, state }): OwnSkill => {
    const base = { key: row.key, title: row.title, ...(inChat ? { source: row.source } : {}), state };
    // О закрытом — только то, что человек знал сам: имя, каким оно было.
    if (!row.open) return { ...base, chars: 0, words: 0 };
    return { ...base, id: row.skillId, ...(row.owner === null ? {} : { owner: row.owner }), chars: row.text.length, words: countWords(row.text) };
  });
  const on = items.filter((i) => i.state === 'on');
  return { items, chars: on.reduce((n, i) => n + i.chars, 0), words: on.reduce((n, i) => n + i.words, 0) };
}

/** Как скилл попал в ответ, чтобы его можно было отключить: скилл процесса и режима под ответом не снимается (Т07.35). */
const REMOVABLE = ['chosen', 'here', 'always'];

type SkillAction = 'skill.always-on' | 'skill.always-off' | 'skill.here-on' | 'skill.here-off' | 'skill.skipped' | 'skill.returned';

export function createPersonSkills(pool: pg.Pool, journal: Journal): PersonSkills {
  async function inTransaction(work: (client: pg.PoolClient) => Promise<OwnSkillsResult>): Promise<OwnSkillsResult> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const value = await work(client);
      await client.query(value.ok ? 'COMMIT' : 'ROLLBACK');
      return value;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Правки одного человека идут по очереди: предел не обойти двумя запросами сразу. */
  const lockPerson = (client: pg.PoolClient, id: string) => client.query('SELECT 1 FROM "user" WHERE "id" = $1 FOR NO KEY UPDATE', [id]);

  const note = (client: pg.PoolClient, actor: JournalActor, action: SkillAction, skillId: string, chatId?: string) =>
    journal.record({ action, person: { id: actor.id, label: actor.email }, object: { type: 'thing', id: skillId }, ...(chatId === undefined ? {} : { place: { chatId } }) });

  const done = async (q: Q, personId: string, chatId: string | null, added?: string): Promise<OwnSkillsResult> => {
    const rows = await ownRows(q, personId, chatId);
    return { ok: true, value: viewOf(rows, chatId !== null), noRoom: added !== undefined && inForce(rows).some((x) => x.row.skillId === added && x.state === 'no-room') };
  };

  /** Скилл с текстом, который человек открывает: закрытый, и чужой личный Мастеру тоже (Т07.57), включить нельзя. */
  async function openSkill(q: Q, personId: string, skillId: string): Promise<{ id: string; title: string } | undefined> {
    const r = await q.query<{ id: string; title: string }>(
      `SELECT t."id", t."title" FROM "thing" t JOIN "skill" s ON s."id" = t."id" WHERE t."id" = $1 AND t."kind" = 'skill' AND NOT t."system" AND s."text" <> '' AND ${opens('t', '$2', '$3')}`,
      [skillId, personId, await isMaster(q, personId)],
    );
    return r.rows[0];
  }

  const readable = async (personId: string, chatId: string): Promise<boolean> => isUuid(personId) && isUuid(chatId) && (await openTranscripts(pool, personId, [chatId])).has(chatId.toLowerCase());

  interface ChatRow {
    readonly id: string;
    readonly here: boolean;
    readonly off: boolean;
  }

  /** Правка записи чата: ref — key или id скилла; row — нынешняя запись, если она есть. */
  async function change(actor: JournalActor, chatId: string, ref: string, work: (client: pg.PoolClient, chat: string, skillId: string, row: ChatRow | undefined) => Promise<OwnSkillsResult>): Promise<OwnSkillsResult> {
    if (!isUuid(ref) || !(await readable(actor.id, chatId))) return NOT_FOUND;
    return inTransaction(async (client) => {
      await lockPerson(client, actor.id);
      const found = await client.query<{ skillId: string }>(
        `SELECT "skillId" FROM "chat_person_skill" WHERE "personId" = $1 AND "chatId" = $2 AND "id" = $3
         UNION SELECT "skillId" FROM "person_skill" WHERE "personId" = $1 AND "id" = $3`,
        [actor.id, chatId, ref],
      );
      const skillId = found.rows[0]?.skillId ?? ref.toLowerCase();
      const row = await client.query<ChatRow>('SELECT "id", "here", "off" FROM "chat_person_skill" WHERE "personId" = $1 AND "chatId" = $2 AND "skillId" = $3', [actor.id, chatId, skillId]);
      return work(client, chatId.toLowerCase(), skillId, row.rows[0]);
    });
  }

  const save = (client: pg.PoolClient, actor: JournalActor, chatId: string, skillId: string, title: string, to: { readonly here: boolean; readonly off: boolean }) =>
    client.query(
      `INSERT INTO "chat_person_skill" ("chatId", "personId", "skillId", "here", "off", "title", "markedAt") VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())
       ON CONFLICT ("chatId", "personId", "skillId") DO UPDATE SET "here" = excluded."here", "off" = excluded."off", "title" = excluded."title", "markedAt" = excluded."markedAt"`,
      [chatId, actor.id, skillId, to.here, to.off, title],
    );

  return {
    always: async (actor) => viewOf(await ownRows(pool, actor.id, null), false),

    async mark(actor, skillId) {
      if (!isUuid(actor.id) || !isUuid(skillId)) return NOT_FOUND;
      return inTransaction(async (client) => {
        await lockPerson(client, actor.id);
        const skill = await openSkill(client, actor.id, skillId);
        if (skill === undefined) return NOT_FOUND;
        const before = await ownRows(client, actor.id, null);
        if (!before.some((x) => x.skillId === skill.id)) {
          if (before.length >= PERSON_SKILL_LIMITS.always) return { ok: false, error: 'too-many', limit: PERSON_SKILL_LIMITS.always };
          await client.query(
            `INSERT INTO "person_skill" ("personId", "skillId", "on", "title", "markedAt") VALUES ($1, $2, TRUE, $3, clock_timestamp())
             ON CONFLICT ("personId", "skillId") DO UPDATE SET "on" = TRUE, "title" = excluded."title", "markedAt" = excluded."markedAt"`,
            [actor.id, skill.id, skill.title],
          );
          await note(client, actor, 'skill.always-on', skill.id);
        }
        return done(client, actor.id, null, skill.id);
      });
    },

    async unmark(actor, ref) {
      if (!isUuid(actor.id) || !isUuid(ref)) return NOT_FOUND;
      return inTransaction(async (client) => {
        await lockPerson(client, actor.id);
        const r = await client.query<{ id: string; skillId: string; on: boolean }>('SELECT "id", "skillId", "on" FROM "person_skill" WHERE "personId" = $1 AND ("id" = $2 OR "skillId" = $2)', [actor.id, ref]);
        const [row] = r.rows;
        if (row === undefined) return NOT_FOUND;
        if (row.on) {
          await client.query('UPDATE "person_skill" SET "on" = FALSE WHERE "id" = $1', [row.id]);
          await note(client, actor, 'skill.always-off', row.skillId);
        }
        return done(client, actor.id, null);
      });
    },

    async marked(actor, skillIds) {
      if (!isUuid(actor.id)) return new Set();
      const r = await pool.query<{ skillId: string }>('SELECT "skillId" FROM "person_skill" WHERE "personId" = $1 AND "on" AND "skillId" = ANY($2::uuid[])', [actor.id, skillIds.filter(isUuid)]);
      return new Set(r.rows.map((x) => x.skillId));
    },

    async willFit(actor, skillId, text) {
      const rows = inForce(await ownRows(pool, actor.id, null));
      const own = rows.find((x) => x.row.skillId === skillId);
      if (own !== undefined) return own.state === 'on';
      return rows.reduce((n, x) => n + (x.state === 'on' ? x.row.text.length : 0), text.length) <= PERSON_SKILL_LIMITS.chars;
    },

    inChat: async (actor, chatId) => ((await readable(actor.id, chatId)) ? viewOf(await ownRows(pool, actor.id, chatId), true) : null),

    turnOn: (actor, chatId, ref) =>
      change(actor, chatId, ref, async (client, chat, skillId, row) => {
        const skill = await openSkill(client, actor.id, skillId);
        if (skill === undefined) return NOT_FOUND;
        if (row?.here !== true || row.off) {
          const count = await client.query<{ n: number }>('SELECT count(*)::integer AS "n" FROM "chat_person_skill" WHERE "personId" = $1 AND "chatId" = $2 AND "here"', [actor.id, chat]);
          if (row?.here !== true && (count.rows[0]?.n ?? 0) >= PERSON_SKILL_LIMITS.here) return { ok: false, error: 'too-many', limit: PERSON_SKILL_LIMITS.here };
          await save(client, actor, chat, skill.id, skill.title, { here: true, off: false });
          await note(client, actor, 'skill.here-on', skill.id, chat);
        }
        return done(client, actor.id, chat, skill.id);
      }),

    turnOff: (actor, chatId, ref) =>
      change(actor, chatId, ref, async (client, chat, skillId, row) => {
        if (row === undefined) return NOT_FOUND;
        if (row.here) {
          await client.query('UPDATE "chat_person_skill" SET "here" = FALSE WHERE "id" = $1', [row.id]);
          await note(client, actor, 'skill.here-off', skillId, chat);
        }
        return done(client, actor.id, chat);
      }),

    skip: (actor, chatId, ref) =>
      change(actor, chatId, ref, async (client, chat, skillId, row) => {
        if (row?.off !== true) {
          const own = (await ownRows(client, actor.id, chat)).find((x) => x.skillId === skillId);
          if (row?.here === true) await client.query('UPDATE "chat_person_skill" SET "off" = TRUE WHERE "id" = $1', [row.id]);
          else {
            // Не включён самим человеком — был в ответе на его вопрос в этом чате и ещё открыт ему.
            const used = own === undefined
              ? await client.query(
                  `SELECT 1 FROM "answer_skill" a JOIN "chat_message" m ON m."id" = a."messageId" WHERE a."skillId" = $1 AND m."chatId" = $2 AND a."how" = ANY($4::text[]) AND ${ASKED_BY} = $3 LIMIT 1`,
                  [skillId, chat, actor.id, REMOVABLE],
                )
              : null;
            const title = own?.title ?? (used?.rowCount === 1 ? (await openSkill(client, actor.id, skillId))?.title : undefined);
            if (title === undefined) return NOT_FOUND;
            await save(client, actor, chat, skillId, title, { here: false, off: true });
          }
          await note(client, actor, 'skill.skipped', skillId, chat);
        }
        return done(client, actor.id, chat);
      }),

    restore: (actor, chatId, ref) =>
      change(actor, chatId, ref, async (client, chat, skillId, row) => {
        if (row === undefined) return NOT_FOUND;
        if (row.off) {
          await client.query('UPDATE "chat_person_skill" SET "off" = FALSE WHERE "id" = $1', [row.id]);
          await note(client, actor, 'skill.returned', skillId, chat);
        }
        return done(client, actor.id, chat, skillId);
      }),

    async stops(actor, chatId) {
      return stopsOf(await ownRows(pool, actor.id, chatId)).map(({ row, state, source }) => ({ key: row.key, title: row.title, state, source }));
    },

    async lens(viewer, chatId, messageIds) {
      const known = isUuid(viewer.id) && isUuid(chatId);
      const asked = known
        ? await pool.query<{ id: string }>(`SELECT m."id" FROM "chat_message" m WHERE m."chatId" = $1 AND m."id" = ANY($2::uuid[]) AND ${ASKED_BY} = $3`, [chatId, messageIds.filter(isUuid), viewer.id])
        : { rows: [] };
      const mine = new Set(asked.rows.map((r) => r.id));
      const now = new Map((await ownRows(pool, viewer.id, chatId)).map((x) => [x.skillId, x]));
      // Имя, каким его знал сам человек: и после того, как скилл сняли.
      const was = known
        ? await pool.query<{ skillId: string; title: string }>(
            'SELECT "skillId", "title" FROM "person_skill" WHERE "personId" = $1 UNION ALL SELECT "skillId", "title" FROM "chat_person_skill" WHERE "personId" = $1 AND "chatId" = $2',
            [viewer.id, chatId],
          )
        : { rows: [] };
      const titles = new Map(was.rows.map((x) => [x.skillId, x.title]));
      return {
        mark(messageId, { id, how }) {
          if (!mine.has(messageId) || !REMOVABLE.includes(how)) return { remove: null, removed: false };
          return now.get(id)?.off === true ? { remove: null, removed: true } : { remove: 'chat', removed: false };
        },
        stops(messageId, stored, names) {
          if (stored.length === 0) return [];
          if (!mine.has(messageId)) return [{ state: 'unavailable' }];
          return stored.map(({ skillId, state, source }): ShownStop => {
            if (source === 'named') return { title: names?.get(skillId) ?? '', state, source };
            const own = now.get(skillId);
            const title = own?.title ?? titles.get(skillId);
            return title === undefined ? { state: 'unavailable' } : { ...(own === undefined || own.off ? {} : { key: own.key }), title, state, source };
          });
        },
      };
    },
  };
}
