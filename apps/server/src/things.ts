// Адреса вещей (карточка 2.1; категории — в categories.ts; Т16.24, Т16.25, Т16.31, Т16.34, Т16.38, Т16.39, Т11.03, Т11.20, Т11.23).
// Договор адресов — в карточке #125 (и уточнение тимлида 7699443350). Право решает ядро (@system/db, Things):
// здесь только вход, разбор запроса и перевод ответа шва в HTTP.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccessRequests, Auth, Thing, ThingError, ThingListItem, Things } from '@system/db';
import { accessRequestJson, failRequest } from './access-requests.js';
import { HttpError, readJson, requestHeaders, seamThrown, sendJson } from './http.js';

export const THINGS_API = '/api/things';

export function isThingsPath(path: string): boolean {
  return path === THINGS_API || path.startsWith(`${THINGS_API}/`);
}

export interface ThingRoutesOptions {
  readonly auth: Auth;
  /** Шов вещей; без него адреса отвечают 503. */
  readonly things?: Things;
  /** Запросы доступа (карточка 5.5); без них закрытая вещь отвечает 403 без названия, а адреса запроса — 503. */
  readonly requests?: AccessRequests;
}

export type ThingRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const ID = '([0-9A-Za-z-]{1,64})';
const THING_RE = new RegExp(`^${THINGS_API}/${ID}$`);
const GRANTS_RE = new RegExp(`^${THINGS_API}/${ID}/access$`);
const ASK_RE = new RegExp(`^${THINGS_API}/${ID}/access-requests$`);
const ACCESS_RE = new RegExp(`^${THINGS_API}/${ID}/access/${ID}$`);

/** Ответ «нет такой вещи» один и тот же, есть она или её не видят. */
const NOT_FOUND = { error: 'not-found' } as const;

const STATUS: Record<ThingError, number> = {
  'bad-kind': 400,
  'bad-title': 400,
  'bad-visibility': 400,
  'bad-category': 400,
  'bad-person': 400,
  'not-found': 404,
  forbidden: 403,
  'upload-forbidden': 403,
  'widens-access': 403,
};

function fail(error: ThingError): never {
  if (error === 'not-found') throw new HttpError(404, NOT_FOUND);
  throw new HttpError(STATUS[error], { error });
}

function allow(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
}

export const thingJson = (t: Thing) => ({
  id: t.id,
  kind: t.kind,
  title: t.title,
  authorId: t.authorId,
  type: t.type,
  subtype: t.subtype,
  visibility: t.visibility,
  categoryIds: t.categoryIds,
  createdAt: t.createdAt.toISOString(),
});

/** Элемент списка: открытая вещь целиком с access: true; public без доступа — только название, access: false. */
export const listItemJson = (i: ThingListItem) =>
  i.access
    ? { ...thingJson(i), access: true }
    : { id: i.id, kind: i.kind, title: i.title, type: i.type, subtype: i.subtype, access: false };

/** Только известные поля тела; прочие (в том числе «личное по происхождению») не передаются в ядро. */
function pick<K extends string>(body: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, unknown>> {
  const out: Partial<Record<K, unknown>> = {};
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(body, k)) out[k] = body[k];
  return out;
}

export function createThingRoutes(options: ThingRoutesOptions): ThingRoute {
  const { auth } = options;

  /** Вошедший человек. Не вошёл — 401. */
  async function signedIn(req: IncomingMessage): Promise<{ id: string; email: string }> {
    const user = await auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    return { id: user.id, email: user.email };
  }

  function store(): Things {
    if (options.things === undefined) throw new HttpError(503, { error: 'unavailable' });
    return options.things;
  }

  function requests(): AccessRequests {
    if (options.requests === undefined) throw new HttpError(503, { error: 'unavailable' });
    return options.requests;
  }

  return async (req, res, path, method) => {
    if (path === THINGS_API) {
      allow(method, ['GET', 'POST']);
      if (method === 'GET') {
        const actor = await signedIn(req);
        const q = new URL(req.url ?? '/', 'http://localhost').searchParams.get('q') ?? '';
        const items = await store().list(actor, q.slice(0, 300));
        sendJson(res, 200, { items: items.map(listItemJson) });
        return true;
      }
      const actor = await signedIn(req);
      const body = await readJson(req);
      const input = pick(body, ['kind', 'title', 'visibility', 'categoryIds'] as const);
      const r = await store().create(actor, { kind: input.kind, title: input.title, ...input });
      if (!r.ok) fail(r.error);
      sendJson(res, 201, thingJson(r.value));
      return true;
    }

    const ask = ASK_RE.exec(path);
    if (ask) {
      allow(method, ['POST']);
      const actor = await signedIn(req);
      // Тело не нужно, но изменяющий запрос принимается только как JSON.
      await readJson(req);
      const r = await requests().create(actor, ask[1] ?? '');
      if (!r.ok) failRequest(r);
      sendJson(res, r.value.created ? 201 : 200, { request: accessRequestJson(r.value.request) });
      return true;
    }

    const given = GRANTS_RE.exec(path);
    if (given) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      const r = await requests().grantsOf(actor, given[1] ?? '');
      if (!r.ok) failRequest(r);
      sendJson(res, 200, {
        items: r.value.map((g) => ({ person: g.person, grantedAt: g.grantedAt.toISOString(), grantedBy: g.grantedBy, byRequest: g.byRequest })),
      });
      return true;
    }

    const access = ACCESS_RE.exec(path);
    if (access) {
      allow(method, ['PUT', 'DELETE']);
      const actor = await signedIn(req);
      const [, id = '', personId = ''] = access;
      const r = method === 'PUT' ? await store().share(actor, id, personId) : await store().unshare(actor, id, personId);
      if (!r.ok) fail(r.error);
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }

    const one = THING_RE.exec(path);
    if (one) {
      allow(method, ['GET', 'PATCH']);
      const id = one[1] ?? '';
      if (method === 'GET') {
        const actor = await signedIn(req);
        const r = await store().get(actor, id);
        if (!r.ok) {
          // Закрытая вещь, видная названием: экрану — что закрыто и просил ли уже человек (Т11.24).
          const closed = r.error === 'forbidden' && options.requests ? await options.requests.closed(actor, id) : null;
          if (closed) throw new HttpError(403, { error: 'forbidden', thing: closed.thing, request: closed.request && accessRequestJson(closed.request) });
          fail(r.error);
        }
        sendJson(res, 200, thingJson(r.value));
        return true;
      }
      const actor = await signedIn(req);
      const body = await readJson(req);
      // Имя личного файла шифруется (5.2): хранилище заперто — 423, как у личного чата.
      const r = await store().update(actor, id, pick(body, ['title', 'visibility', 'categoryIds'] as const)).catch(seamThrown);
      if (!r.ok) fail(r.error);
      sendJson(res, 200, thingJson(r.value));
      return true;
    }

    // Прочие адреса под /api/things — как несуществующая вещь (после входа).
    if (path.startsWith(`${THINGS_API}/`)) {
      await signedIn(req);
      throw new HttpError(404, NOT_FOUND);
    }
    return false;
  };
}
