// Уведомления (карточка 4.1; Т14.02–Т14.04, Т04.25): список, счётчики, «прочитано». Договор адресов — #245 7944319771,
// принят 7944334934. Хранение, право и правило «прочитано» — в шве (Notifications); здесь HTTP и предел запросов.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { NOTIFICATION_KINDS, type JournalActor, type Notification, type NotificationKind, type Notifications, type SignInLimitKind } from '@system/db';
import type { WhoAmI } from './auth.js';
import { HttpError, readJson, sendJson } from './http.js';
import { RateLimiter, RULES } from './rate-limit.js';

export const NOTIFICATIONS_API = '/api/notifications';

export function isNotificationsPath(path: string): boolean {
  return path === NOTIFICATIONS_API || path.startsWith(`${NOTIFICATIONS_API}/`);
}

export interface NotificationRoutesOptions {
  readonly whoAmI: WhoAmI;
  /** Без шва адреса отвечают 503. */
  readonly notifications?: Notifications | undefined;
  /** Предел на человека; общий с «прочитать чат» (адреса чатов). */
  readonly limit?: RateLimiter;
}

export type NotificationRoutes = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<void>;

const ONE_RE = new RegExp(`^${NOTIFICATIONS_API}/([0-9A-Za-z-]{1,64})/read$`);

const badRequest = (field: string): never => {
  throw new HttpError(400, { error: 'bad-request', field });
};

function kindOf(v: unknown): NotificationKind | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !(NOTIFICATION_KINDS as readonly string[]).includes(v)) return badRequest('kind');
  return v as NotificationKind;
}

function allow(method: string, allowed: string): void {
  if (method !== allowed) throw new HttpError(405, { error: 'method' }, { Allow: allowed });
}

/** Засчитать запрос человека; предел исчерпан — 429. */
export function takeNotificationsLimit(limit: RateLimiter, personId: string): void {
  if (!limit.take(personId)) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(limit.retryAfterSeconds(personId)) });
}

const json = (n: Notification) => ({
  id: n.id,
  kind: n.kind,
  code: n.code,
  params: n.params,
  chat: n.chat,
  messageId: n.messageId,
  createdAt: n.createdAt.toISOString(),
  read: n.read,
});

export function createNotificationRoutes(options: NotificationRoutesOptions): NotificationRoutes {
  const limit = options.limit ?? new RateLimiter(RULES.notifications);
  return async (req, res, path, method) => {
    const user = await options.whoAmI(req);
    if (!user) throw new HttpError(401, { error: 'not-signed-in' });
    const actor: JournalActor = { id: user.id, email: user.email ?? user.id };
    const store = options.notifications;
    if (!store) throw new HttpError(503, { error: 'unavailable' });
    takeNotificationsLimit(limit, actor.id);

    if (path === NOTIFICATIONS_API) {
      allow(method, 'GET');
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const kind = kindOf(params.get('kind'));
      const unread = params.get('unread');
      if (unread !== null && unread !== '1') badRequest('unread');
      const rawLimit = params.get('limit');
      if (rawLimit !== null && !/^([1-9]\d?|100)$/.test(rawLimit)) badRequest('limit');
      const cursor = params.get('cursor');
      if (cursor !== null && (cursor === '' || cursor.length > 200)) badRequest('cursor');
      // Чат уведомлений не создался — список всё равно отдаётся, как список чатов (3.24, #245): в лог только код.
      try {
        await store.ensure(actor);
      } catch (err) {
        console.error(`уведомления: создание агента не записано (${String((err as { code?: unknown } | null)?.code ?? 'ошибка')})`);
      }
      const page = await store.list(actor, {
        ...(kind !== undefined ? { kind } : {}),
        unread: unread === '1',
        ...(rawLimit !== null ? { limit: Number(rawLimit) } : {}),
        ...(cursor !== null ? { cursor } : {}),
      });
      if (!page.ok) return badRequest('cursor');
      sendJson(res, 200, { notifications: page.value.notifications.map(json), nextCursor: page.value.nextCursor });
      return;
    }
    if (path === `${NOTIFICATIONS_API}/counters`) {
      allow(method, 'GET');
      sendJson(res, 200, await store.counters(actor));
      return;
    }
    if (path === `${NOTIFICATIONS_API}/read-all`) {
      allow(method, 'POST');
      const body = await readJson(req);
      await store.readAll(actor, kindOf(body['kind']));
      sendJson(res, 200, { counters: await store.counters(actor) });
      return;
    }
    const one = ONE_RE.exec(path);
    if (one) {
      allow(method, 'POST');
      // Тело не нужно, но изменяющий запрос принимается только как JSON.
      await readJson(req);
      if (!(await store.readOne(actor, one[1] ?? '')).ok) throw new HttpError(404, { error: 'not-found' });
      sendJson(res, 200, { counters: await store.counters(actor) });
      return;
    }
    throw new HttpError(404, { error: 'not-found' });
  };
}

/**
 * Событие «сработал предел попыток входа» Мастеру. Под перебором отказов много: к базе уходит не больше одного
 * обращения в час на вид (тот же предел в шве переживает перезапуск). Сбой записи ответ не меняет.
 */
export function signInLimitReporter(store: Pick<Notifications, 'signInLimit'>, now: () => number = Date.now): (kind: SignInLimitKind, email: string | null) => void {
  const told = new Map<SignInLimitKind, number>();
  return (kind, email) => {
    const last = told.get(kind);
    if (last !== undefined && now() - last < 60 * 60_000) return;
    told.set(kind, now());
    store.signInLimit(kind, email).catch(() => {
      told.delete(kind);
      console.error('уведомления: событие security.sign-in-limit не записано');
    });
  };
}
