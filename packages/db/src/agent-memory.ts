// Личная настройка «агент помнит о личных чатах только факт» (карточка 5.37; Т05.44; договор #357 7992199277). Своя у каждого:
// чужую не читает и не меняет никто, и Мастер тоже. Действует в indexCandidates (memory.ts) со следующего ответа.
import type pg from 'pg';
import { isUuid, type Journal, type JournalActor } from './journal.js';

/** Что агент сам помнит о личных чатах человека: line — название и строку, fact — только дату. */
export const PERSONAL_CHATS_MEMORY = ['line', 'fact'] as const;
export type PersonalChatsMemory = (typeof PERSONAL_CHATS_MEMORY)[number];
export const isPersonalChatsMemory = (v: unknown): v is PersonalChatsMemory => (PERSONAL_CHATS_MEMORY as readonly unknown[]).includes(v);

export interface AgentMemorySettings {
  get(actor: JournalActor): Promise<PersonalChatsMemory>;
  /** Изменение и запись memory.setting-changed — одной транзакцией; то же значение второй раз ничего не пишет. */
  set(actor: JournalActor, value: PersonalChatsMemory): Promise<void>;
}

export async function personalChatsMemory(q: pg.Pool | pg.PoolClient, personId: string): Promise<PersonalChatsMemory> {
  if (!isUuid(personId)) return 'line';
  const r = await q.query<{ personalChats: PersonalChatsMemory }>('SELECT "personalChats" FROM "agent_memory_setting" WHERE "personId" = $1', [personId]);
  return r.rows[0]?.personalChats ?? 'line';
}

export function createAgentMemorySettings(pool: pg.Pool, journal: Journal): AgentMemorySettings {
  return {
    get: (actor) => personalChatsMemory(pool, actor.id),

    async set(actor, value) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Два сохранения сразу идут по очереди: «было» в журнале — то, что заменили.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`agent-memory:${actor.id}`]);
        const before = await personalChatsMemory(client, actor.id);
        if (before !== value) {
          await client.query(
            `INSERT INTO "agent_memory_setting" ("personId", "personalChats") VALUES ($1, $2)
             ON CONFLICT ("personId") DO UPDATE SET "personalChats" = excluded."personalChats", "updatedAt" = now()`,
            [actor.id, value],
          );
          await journal.record({
            action: 'memory.setting-changed',
            person: { id: actor.id, label: actor.email },
            object: { type: 'setting', id: 'agent-memory' },
            change: { 'personal-chats': { before, after: value } },
          });
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
