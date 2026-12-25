// Адреса запросов доступа к вещи (карточка 5.5; Т11.24, Т11.27, Т11.29–Т11.34). Договор — #253 7945444432, принят
// 7945596812. «Попросить» и «кому выдано» живут под адресом вещи (things.ts); здесь список запросов и ответ. Право,
// пределы и «чего человек не видит — того нет» решает ядро (@system/db, AccessRequests).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAccessRequestState, type AccessRequest, type AccessRequestFailure, type AccessRequests, type AccessRequestState, type Auth, type PersonalFileFailure, type PersonalFiles } from '@system/db';
import { HttpError, readJson, requestHeaders, seamThrown, sendJson } from './http.js';

export const ACCESS_REQUESTS_API = '/api/access-requests';
export const isAccessRequestsPath = (path: string): boolean => path === ACCESS_REQUESTS_API || path.startsWith(`${ACCESS_REQUESTS_API}/`);

const ID = '([0-9A-Za-z-]{1,64})';
const ONE_RE = new RegExp(`^${ACCESS_REQUESTS_API}/${ID}$`);
const ANSWER_RE = new RegExp(`^${ACCESS_REQUESTS_API}/${ID}/(grant|deny)$`);

export interface AccessRequestRoutesOptions {
  readonly auth: Auth;
  /** Шов; без него адреса отвечают 503. */
  readonly requests?: AccessRequests;
  /** Личный файл, у которого открыто только название: доступ по запросу — «поделиться» с подтверждением (5.26, Т16.69). */
  readonly personalFiles?: Pick<PersonalFiles, 'grant'>;
}

export type AccessRequestRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

export const accessRequestJson = (r: AccessRequest) => ({
  id: r.id,
  thing: r.thing,
  requester: r.requester,
  state: r.state,
  createdAt: r.createdAt.toISOString(),
  decidedAt: r.decidedAt?.toISOString() ?? null,
  decidedBy: r.decidedBy,
});

export function failRequest(r: AccessRequestFailure): never {
  switch (r.error) {
    case 'not-found':
      throw new HttpError(404, { error: r.error });
    case 'forbidden':
      throw new HttpError(403, { error: r.error });
    case 'bad-cursor':
      throw new HttpError(400, { error: 'bad-request', field: 'cursor' });
    case 'already-open':
      throw new HttpError(409, { error: r.error });
    case 'recently-denied':
      throw new HttpError(409, { error: r.error, retryAt: r.retryAt.toISOString() });
    case 'already-decided':
      throw new HttpError(409, { error: r.error, request: accessRequestJson(r.request) });
    case 'too-many':
      throw new HttpError(429, { error: r.error }, { 'Retry-After': String(Math.max(1, Math.ceil((r.retryAt.getTime() - Date.now()) / 1000))) });
  }
}

/** Личный файл не открыт: нужен ответ или подтверждение (409), действует не автор (403), такого человека нет (400). */
export function failPersonalFile(r: PersonalFileFailure): never {
  if (r.error === 'confirm-required') throw new HttpError(409, { error: r.error, ...r.notice });
  throw new HttpError(r.error === 'origin-unanswered' ? 409 : r.error === 'forbidden' ? 403 : 400, { error: r.error });
}

function allow(method: string, allowed: string): void {
  if (method !== allowed) throw new HttpError(405, { error: 'method' }, { Allow: allowed });
}

const badRequest = (field: string): never => {
  throw new HttpError(400, { error: 'bad-request', field });
};

export function createAccessRequestRoutes(options: AccessRequestRoutesOptions): AccessRequestRoute {
  return async (req, res, path, method) => {
    if (!isAccessRequestsPath(path)) return false;
    const user = await options.auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    const actor = { id: user.id, email: user.email };
    const store = options.requests;
    if (store === undefined) throw new HttpError(503, { error: 'unavailable' });

    if (path === ACCESS_REQUESTS_API) {
      allow(method, 'GET');
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const mine = params.get('mine');
      if (mine !== null && mine !== '1') badRequest('mine');
      const rawState = params.get('state');
      if (rawState !== null && !isAccessRequestState(rawState)) badRequest('state');
      const limit = params.get('limit');
      if (limit !== null && !/^([1-9]\d?|100)$/.test(limit)) badRequest('limit');
      const cursor = params.get('cursor');
      if (cursor !== null && (cursor === '' || cursor.length > 200)) badRequest('cursor');
      const r = await store.list(actor, {
        mine: mine === '1',
        ...(rawState !== null ? { state: rawState as AccessRequestState } : {}),
        ...(limit !== null ? { limit: Number(limit) } : {}),
        ...(cursor !== null ? { cursor } : {}),
      });
      if (!r.ok) failRequest(r);
      sendJson(res, 200, { requests: r.value.requests.map(accessRequestJson), nextCursor: r.value.nextCursor });
      return true;
    }

    const one = ONE_RE.exec(path);
    if (one) {
      allow(method, 'GET');
      const r = await store.get(actor, one[1] ?? '');
      if (!r.ok) failRequest(r);
      sendJson(res, 200, { request: accessRequestJson(r.value) });
      return true;
    }

    const answer = ANSWER_RE.exec(path);
    if (answer) {
      allow(method, 'POST');
      // Тело нужно только личному файлу (confirm), но изменяющий запрос принимается только как JSON.
      const { confirm } = await readJson(req);
      if (answer[2] === 'grant') {
        const shared = (await options.personalFiles?.grant(actor, answer[1] ?? '', confirm).catch(seamThrown)) ?? null;
        if (shared !== null) {
          if (!shared.ok) failPersonalFile(shared);
          const now = await store.get(actor, answer[1] ?? '');
          if (!now.ok) failRequest(now);
          sendJson(res, 200, { request: accessRequestJson(now.value) });
          return true;
        }
      }
      const r = await store.answer(actor, answer[1] ?? '', answer[2] === 'grant' ? 'granted' : 'denied');
      if (!r.ok) failRequest(r);
      sendJson(res, 200, { request: accessRequestJson(r.value) });
      return true;
    }
    throw new HttpError(404, { error: 'not-found' });
  };
}
