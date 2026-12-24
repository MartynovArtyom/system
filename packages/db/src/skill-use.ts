// Скилл в ответе агента (карточка 6.51; Т07.12, Т07.35, Т10.32, Т10.47, Т13.23; договор #336 7986373986, решения 7986476447):
// какие скиллы агенту предложить, отдать текст взятого и записать это у ответа. Права — человека чата, на каждом обращении; прав
// самому агенту скилл не добавляет. Нет, удалён или закрыт — один ответ. Личный — из пула спросившего, в любом его чате (Т07.12).
import type pg from 'pg';
import { ASKED_BY } from './chats.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { opens } from './things.js';

export const SKILL_USE_LIMITS = {
  /** Скиллов-кандидатов за один запрос, новые первыми. */
  candidates: 500,
  /** Знаков описания: поле «когда применять» или начало текста. */
  hint: 200,
} as const;

/** Как скилл попал в ответ. */
export const SKILL_WAYS = ['chosen', 'here', 'always', 'prescribed', 'mode'] as const;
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

/** Скилл под ответом глазами спросившего (Т07.35). Скрытого здесь нет вовсе. */
export type ShownSkill =
  | { readonly id: string; readonly title: string; readonly version: number; readonly how: SkillWay }
  | { readonly hidden: true }
  | { readonly deleted: true };

export interface SkillUse {
  /** Скиллы, открытые человеку: и свои, и чужие (Т07.12). Скиллов без текста здесь нет. */
  offers(actor: JournalActor): Promise<SkillOffer[]>;
  /**
   * Отдать текст скилла и записать его у ответа и в журнал (skill.taken) — одной операцией, до выдачи текста: не записалось —
   * ошибка, текста нет. Второй раз в том же ответе — та же версия, новой записи нет.
   */
  take(taker: SkillTaker, input: TakeSkill): Promise<TakenSkill>;
  /** Скиллы под ответами на вопросы этого человека, по его правам (Т07.35). Чужие ответы и чаты, которых он не открывает, пропускаются. */
  shown(viewer: { readonly id: string }, messageIds: readonly string[]): Promise<ReadonlyMap<string, readonly ShownSkill[]>>;
}

const NOT_FOUND = { ok: false, error: 'not-found' } as const;
const MASTER = 'SELECT EXISTS (SELECT 1 FROM "installation" WHERE "masterUserId" = $1) AS "master"';

/** Начало текста одной строкой. */
export function skillHint(whenToUse: string | null, start: string): string {
  const said = (whenToUse ?? '').replace(/\s+/g, ' ').trim();
  const all = [...(said === '' ? start.replace(/\s+/g, ' ').trim() : said)];
  return all.length > SKILL_USE_LIMITS.hint ? `${all.slice(0, SKILL_USE_LIMITS.hint - 1).join('')}…` : all.join('');
}

export function createSkillUse(pool: pg.Pool, journal: Journal): SkillUse {
  const isMaster = async (q: pg.Pool | pg.PoolClient, id: string): Promise<boolean> => (await q.query<{ master: boolean }>(MASTER, [id])).rows[0]?.master === true;

  return {
    async offers(actor) {
      if (!isUuid(actor.id)) return [];
      const master = await isMaster(pool, actor.id);
      const r = await pool.query<{ id: string; title: string; whenToUse: string | null; start: string; owner: string | null; revision: number; updatedAt: Date }>(
        `SELECT t."id", t."title", s."whenToUse", left(s."text", $4) AS "start", CASE WHEN t."authorId" <> $1 THEN u."email" END AS "owner", s."revision", s."updatedAt"
           FROM "thing" t JOIN "skill" s ON s."id" = t."id" JOIN "user" u ON u."id" = t."authorId"
          WHERE t."kind" = 'skill' AND NOT t."system" AND s."text" <> '' AND ${opens('t', '$1', '$2')}
          ORDER BY s."updatedAt" DESC, t."id" LIMIT $3`,
        // Начало берётся с запасом: переводы строк и отступы сожмутся.
        [actor.id, master, SKILL_USE_LIMITS.candidates, SKILL_USE_LIMITS.hint * 3],
      );
      return r.rows.map((x) => ({ id: x.id, title: x.title, hint: skillHint(x.whenToUse, x.start), owner: x.owner, version: x.revision, updatedAt: x.updatedAt.toISOString() }));
    },

    async take(taker, input) {
      const { actor, chatId, messageId } = taker;
      if (![actor.id, chatId, messageId, input.id].every(isUuid)) return NOT_FOUND;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Ответ этого чата, а чат этого человека; замок — два вызова одного ответа идут по очереди.
        const answer = await client.query<{ personal: boolean }>(
          `SELECT c."personal" FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId" WHERE m."id" = $1 AND m."role" = 'agent' AND c."id" = $2 AND c."ownerId" = $3 FOR UPDATE OF m`,
          [messageId, chatId, actor.id],
        );
        const master = await isMaster(client, actor.id);
        const before = await client.query<{ version: number }>('SELECT "version" FROM "answer_skill" WHERE "messageId" = $1 AND "skillId" = $2', [messageId, input.id]);
        const taken = before.rows[0]?.version;
        const r = await client.query<{ id: string; title: string; owner: string | null; version: number; text: string }>(
          `SELECT t."id", t."title", CASE WHEN t."authorId" <> $2 THEN u."email" END AS "owner", v."number" AS "version", v."text"
             FROM "thing" t JOIN "skill" s ON s."id" = t."id" JOIN "user" u ON u."id" = t."authorId"
             JOIN "skill_version" v ON v."skillId" = s."id" AND v."number" = coalesce($4::integer, s."revision")
            WHERE t."id" = $1 AND t."kind" = 'skill' AND NOT t."system" AND s."text" <> '' AND ${opens('t', '$2', '$3')}`,
          [input.id, actor.id, master, taken ?? input.version ?? null],
        );
        const skill = r.rows[0];
        if ((answer.rowCount ?? 0) === 0 || skill === undefined) {
          await client.query('ROLLBACK');
          return NOT_FOUND;
        }
        if (skill.text.length > input.maxChars) {
          await client.query('ROLLBACK');
          return { ok: false, error: 'too-long', chars: skill.text.length };
        }
        if (taken === undefined) {
          await client.query('INSERT INTO "answer_skill" ("messageId", "skillId", "version", "how", "task", "item") VALUES ($1, $2, $3, $4, $5, $6)', [
            messageId,
            skill.id,
            skill.version,
            input.how,
            input.task?.number ?? null,
            input.task === undefined ? null : [...input.task.item],
          ]);
          await journal.record({
            action: 'skill.taken',
            person: { id: actor.id, label: actor.email },
            via: { kind: 'agent', id: taker.agentId },
            object: { type: 'thing', id: skill.id },
            // Личный ли чат — для показа автору скилла: использование в чужом личном чате ему не показывается (Т13.23).
            change: { version: { after: skill.version }, how: { after: input.how }, chat: { after: answer.rows[0]?.personal === true ? 'personal' : 'work' } },
            place: { chatId, messageId },
          });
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

    async shown(viewer, messageIds) {
      const ids = messageIds.filter(isUuid);
      const out = new Map<string, ShownSkill[]>();
      if (!isUuid(viewer.id) || ids.length === 0) return out;
      const master = await isMaster(pool, viewer.id);
      const r = await pool.query<{ messageId: string; skillId: string; version: number; how: SkillWay; title: string | null; open: boolean | null; gone: boolean; secret: boolean | null }>(
        `SELECT a."messageId", a."skillId", a."version", a."how", t."title", ${opens('t', '$1', '$2')} AS "open",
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
