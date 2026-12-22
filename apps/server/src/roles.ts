// Адреса ролей (карточка 5.1; Т11.16–Т11.18, Т11.25, Т11.26). Договор — в карточке #249. Право решает ядро (@system/db, Roles).
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Auth, RoleError, Roles } from '@system/db';
import { HttpError, readJson, requestHeaders, sendJson } from './http.js';

export const ROLES_API = '/api/system/roles';

const ID = '([0-9A-Za-z-]{1,64})';
const ONE_RE = new RegExp(`^${ROLES_API}/${ID}$`);
const ACCESS_RE = new RegExp(`^${ROLES_API}/${ID}/access$`);
const PERSON_RE = new RegExp(`^/api/people/${ID}/role$`);

export const isRolesPath = (path: string): boolean => path === ROLES_API || path.startsWith(`${ROLES_API}/`) || PERSON_RE.test(path);

export interface RoleRoutesOptions {
  readonly auth: Auth;
  /** Шов; без него адреса отвечают 503. */
  readonly roles?: Roles;
}

export type RoleRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const STATUS: Record<RoleError, number> = {
  'bad-name': 400,
  'bad-rights': 400,
  'bad-upload': 400,
  'bad-category': 400,
  'bad-role': 400,
  forbidden: 403,
  'own-role': 403,
  'builtin-role': 403,
  'not-found': 404,
  'role-in-use': 409,
};

function fail(r: { readonly error: RoleError; readonly count?: number }): never {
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

export function createRoleRoutes(options: RoleRoutesOptions): RoleRoute {
  async function signedIn(req: IncomingMessage): Promise<{ id: string; email: string }> {
    const user = await options.auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    return { id: user.id, email: user.email };
  }

  function store(): Roles {
    if (options.roles === undefined) throw new HttpError(503, { error: 'unavailable' });
    return options.roles;
  }

  return async (req, res, path, method) => {
    if (path === ROLES_API) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      if (method === 'GET') {
        const r = await store().listRoles(actor);
        if (!r.ok) fail(r);
        sendJson(res, 200, { items: r.value });
        return true;
      }
      const { name } = await readJson(req);
      const r = await store().createRole(actor, { name });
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
        const r = await store().deleteRole(actor, id);
        if (!r.ok) fail(r);
        return noContent(res);
      }
      const { name, rights } = await readJson(req);
      const r = await store().changeRole(actor, id, { name, rights });
      if (!r.ok) fail(r);
      sendJson(res, 200, r.value);
      return true;
    }

    const access = ACCESS_RE.exec(path);
    if (access) {
      allow(method, ['PUT']);
      const actor = await signedIn(req);
      const { categoryIds, upload, uploadCategoryIds } = await readJson(req);
      const r = await store().setRoleAccess(actor, access[1] ?? '', { categoryIds, upload, uploadCategoryIds });
      if (!r.ok) fail(r);
      sendJson(res, 200, r.value);
      return true;
    }

    const person = PERSON_RE.exec(path);
    if (person) {
      allow(method, ['PUT']);
      const actor = await signedIn(req);
      const { roleId } = await readJson(req);
      const r = await store().assignRole(actor, person[1] ?? '', roleId);
      if (!r.ok) fail(r);
      return noContent(res);
    }

    if (!isRolesPath(path)) return false;
    await signedIn(req);
    throw new HttpError(404, { error: 'not-found' });
  };
}
