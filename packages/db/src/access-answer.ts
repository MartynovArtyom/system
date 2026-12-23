// Ответ на запрос доступа к вещи (карточка 5.5): одно место, где запрос закрывается, доступ появляется, просивший
// узнаёт ответ, а журнал получает запись. Зовут его ответ на запрос (access-requests.ts) и обычное «поделиться»
// (things.ts): вещь, которой поделились, пока запрос ждал, — это ответ на него.
import type pg from 'pg';
import type { Journal, JournalActor } from './journal.js';
import { notifySystem } from './notifications.js';

export type AccessAnswer = 'granted' | 'denied';

/** Вещь под замком строки у того, кто отвечает. */
export interface AnsweredThing {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
}

/** Открытый запрос человека на вещь под замком; нет — null. */
export async function lockOpenRequest(client: pg.PoolClient, thingId: string, requesterId: string): Promise<{ id: string; title: string } | null> {
  const r = await client.query<{ id: string; title: string }>(
    `SELECT "id", "title" FROM "access_request" WHERE "thingId" = $1 AND "requesterId" = $2 AND "state" = 'open' FOR UPDATE`,
    [thingId, requesterId],
  );
  return r.rows[0] ?? null;
}

/**
 * Закрыть открытый запрос ответом — в транзакции того, кто зовёт, под замками вещи и запроса. Право отвечающего уже
 * проверено. Выдача открывает вещь только этому человеку (Т11.32).
 */
export async function answerRequest(
  client: pg.PoolClient,
  journal: Journal,
  actor: JournalActor,
  thing: AnsweredThing,
  request: { readonly id: string; readonly title: string; readonly requester: JournalActor },
  answer: AccessAnswer,
): Promise<void> {
  await client.query('UPDATE "access_request" SET "state" = $2, "decidedAt" = now(), "decidedById" = $3 WHERE "id" = $1', [request.id, answer, actor.id]);
  if (answer === 'granted') {
    await client.query('INSERT INTO "thing_access" ("thingId", "userId", "requestId", "grantedById") VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [
      thing.id,
      request.requester.id,
      request.id,
      actor.id,
    ]);
  }
  // Кому отказали, вещь закрыта: её нынешнего названия он не узнаёт — только то, которое видел, когда просил.
  const title = answer === 'granted' ? thing.title : request.title;
  await notifySystem(client, journal, request.requester, answer === 'granted' ? 'access.granted' : 'access.denied', {
    requestId: request.id,
    thing: { id: thing.id, kind: thing.kind, title },
    by: { id: actor.id, email: actor.email },
  });
  await journal.record({
    action: answer === 'granted' ? 'thing.access-granted' : 'access.denied',
    person: { id: actor.id, label: actor.email },
    object: { type: 'thing', id: thing.id },
    change:
      answer === 'granted'
        ? { 'shared-with': { after: request.requester.email }, request: { after: request.id } }
        : { requester: { after: request.requester.email }, request: { after: request.id } },
  });
}
