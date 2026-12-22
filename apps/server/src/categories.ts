// Адреса категорий (карточка 5.1; Т16.28, Т16.31, Т16.40–Т16.42, Т16.47). Договор — в карточке #249. Право и правила решает
// ядро (@system/db, Categories): здесь вход, разбор запроса и перевод ответа шва в HTTP.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Auth, Categories, CategoryError } from '@system/db';
import { HttpError, readJson, requestHeaders, sendJson } from './http.js';

export const CATEGORIES_API = '/api/categories';

export const isCategoriesPath = (path: string): boolean => path === CATEGORIES_API || path.startsWith(`${CATEGORIES_API}/`);

export interface CategoryRoutesOptions {
  readonly auth: Auth;
  /** Шов; без него адреса отвечают 503. */
  readonly categories?: Categories;
}

export type CategoryRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const ID = '([0-9A-Za-z-]{1,64})';
const ONE_RE = new RegExp(`^${CATEGORIES_API}/${ID}$`);
const PEOPLE_RE = new RegExp(`^${CATEGORIES_API}/${ID}/people$`);
const PERSON_RE = new RegExp(`^${CATEGORIES_API}/${ID}/people/${ID}$`);

const STATUS: Record<CategoryError, number> = {
  'bad-name': 400,
  'bad-parent': 400,
  'bad-visibility': 400,
  'bad-person': 400,
  'bad-rights': 400,
  forbidden: 403,
  'own-role': 403,
  'not-found': 404,
  cycle: 409,
  'has-children': 409,
  'has-things': 409,
};

function fail(r: { readonly error: CategoryError; readonly count?: number }): never {
  throw new HttpError(STATUS[r.error], { error: r.error, ...(r.count === undefined ? {} : { count: r.count }) });
}

function allow(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
}

function noContent(res: ServerResponse): true {
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
  return true;
}

/** ?things=<число>: сколько вещей потеряют категорию, человек уже видел и подтвердил. */
function confirmedThings(req: IncomingMessage): number | undefined {
  const raw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('things');
  return raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
}

export function createCategoryRoutes(options: CategoryRoutesOptions): CategoryRoute {
  async function signedIn(req: IncomingMessage): Promise<{ id: string; email: string }> {
    const user = await options.auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    return { id: user.id, email: user.email };
  }

  function store(): Categories {
    if (options.categories === undefined) throw new HttpError(503, { error: 'unavailable' });
    return options.categories;
  }

  return async (req, res, path, method) => {
    if (path === CATEGORIES_API) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      if (method === 'GET') {
        sendJson(res, 200, { items: await store().listCategories(actor) });
        return true;
      }
      const { name, parentId, visibility } = await readJson(req);
      const r = await store().createCategory(actor, { name, parentId, visibility });
      if (!r.ok) fail(r);
      sendJson(res, 201, r.value);
      return true;
    }

    const one = ONE_RE.exec(path);
    if (one) {
      allow(method, ['PATCH', 'DELETE']);
      const actor = await signedIn(req);
      const id = one[1] ?? '';
      if (method === 'DELETE') {
        const r = await store().deleteCategory(actor, id, confirmedThings(req));
        if (!r.ok) fail(r);
        return noContent(res);
      }
      const { name, parentId, visibility } = await readJson(req);
      const r = await store().changeCategory(actor, id, { name, parentId, visibility });
      if (!r.ok) fail(r);
      sendJson(res, 200, r.value);
      return true;
    }

    const people = PEOPLE_RE.exec(path);
    if (people) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      const r = await store().categoryPeople(actor, people[1] ?? '');
      if (!r.ok) fail(r);
      sendJson(res, 200, { items: r.value });
      return true;
    }

    const person = PERSON_RE.exec(path);
    if (person) {
      allow(method, ['PUT', 'DELETE']);
      const actor = await signedIn(req);
      const [, id = '', personId = ''] = person;
      if (method === 'DELETE') {
        const r = await store().revokeCategory(actor, id, personId);
        if (!r.ok) fail(r);
        return noContent(res);
      }
      const { assign, createSub } = await readJson(req);
      const r = await store().grantCategory(actor, id, personId, { assign, createSub });
      if (!r.ok) fail(r);
      return noContent(res);
    }

    if (!isCategoriesPath(path)) return false;
    await signedIn(req);
    throw new HttpError(404, { error: 'not-found' });
  };
}
