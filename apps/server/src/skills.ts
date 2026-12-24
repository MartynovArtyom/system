// Адреса скиллов (карточка 6.1; Т09.72, Т10.04, Т10.15, Т10.28, Т10.33, Т19.03). Договор — #292 7960010007, решение
// 7960025159. Право, имя и «чего человек не видит — того нет» решает ядро (@system/db, Skills). Категории, видимость и
// «поделиться» у скилла — на общих адресах вещи (things.ts).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SKILL_LIMITS, type AccessRequests, type Auth, type Skill, type SkillFailure, type SkillItem, type Skills } from '@system/db';
import { HttpError, readJson, requestHeaders, sendJson } from './http.js';
import { failThing, failThingRead, thingJson } from './things.js';

export const SKILLS_API = '/api/skills';
export const isSkillsPath = (path: string): boolean => path === SKILLS_API || path.startsWith(`${SKILLS_API}/`);

const ONE_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})$`);
/** Тело с текстом скилла: 100 000 знаков в UTF-8 и с экранированием JSON. */
const SKILL_BODY_MAX = 1024 * 1024;

export interface SkillRoutesOptions {
  readonly auth: Auth;
  /** Шов; без него адреса отвечают 503. */
  readonly skills?: Skills;
  readonly requests?: AccessRequests;
}

export type SkillRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const itemJson = (s: SkillItem) => ({ ...thingJson(s), author: s.author, mine: s.mine, canEdit: s.canEdit, updatedAt: s.updatedAt.toISOString(), whenToUse: s.whenToUse });
const skillJson = (s: Skill) => ({ ...itemJson(s), text: s.text, revision: s.revision });

function badRequest(field: string): never {
  throw new HttpError(400, { error: 'bad-request', field });
}

function fail(r: SkillFailure): never {
  if (r.error === 'changed') throw new HttpError(409, { error: r.error, skill: skillJson(r.skill) });
  if (r.error === 'bad-text' || r.error === 'bad-when-to-use') throw new HttpError(400, { error: r.error });
  failThing({ ...r, error: r.error });
}

/** Лишнее поле — отказ: иначе человек решит, что категория или видимость сменились. */
function onlyFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).find((k) => !allowed.includes(k));
  if (extra !== undefined) badRequest(extra.slice(0, 100));
}

export function createSkillRoutes(options: SkillRoutesOptions): SkillRoute {
  return async (req, res, path, method) => {
    if (!isSkillsPath(path)) return false;
    const one = ONE_RE.exec(path);
    const allowed = path === SKILLS_API ? ['GET', 'POST'] : one ? ['GET', 'PATCH'] : null;
    if (allowed !== null && !allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
    const user = await options.auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    if (allowed === null) throw new HttpError(404, { error: 'not-found' });
    const actor = { id: user.id, email: user.email };
    const store = options.skills;
    if (store === undefined) throw new HttpError(503, { error: 'unavailable' });

    if (one === null) {
      if (method === 'GET') {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const mine = params.get('mine');
        if (mine !== null && mine !== 'true' && mine !== 'false') badRequest('mine');
        const q = params.get('q') ?? '';
        if (q.length > 300 || q.includes('\0')) badRequest('q');
        const limit = params.get('limit');
        if (limit !== null && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > SKILL_LIMITS.pageMax)) badRequest('limit');
        const cursor = params.get('cursor');
        const r = await store.list(actor, {
          mine: mine === 'true',
          query: q,
          ...(limit === null ? {} : { limit: Number(limit) }),
          ...(cursor === null ? {} : { cursor }),
        });
        if (!r.ok) badRequest('cursor');
        sendJson(res, 200, { items: r.value.items.map(itemJson), next: r.value.next });
        return true;
      }
      const body = await readJson(req, SKILL_BODY_MAX);
      onlyFields(body, ['title', 'text', 'whenToUse', 'categoryIds', 'visibility']);
      const r = await store.create(actor, {
        title: body['title'],
        text: body['text'],
        ...(body['whenToUse'] === undefined ? {} : { whenToUse: body['whenToUse'] }),
        categoryIds: body['categoryIds'],
        ...(body['visibility'] === undefined ? {} : { visibility: body['visibility'] }),
      });
      if (!r.ok) fail(r);
      sendJson(res, 201, skillJson(r.value));
      return true;
    }

    const id = one[1] ?? '';
    if (method === 'GET') {
      const r = await store.get(actor, id);
      if (!r.ok) {
        if (r.error === 'forbidden') return failThingRead(options.requests, actor, id, { ok: false, error: r.error });
        fail(r);
      }
      sendJson(res, 200, skillJson(r.value));
      return true;
    }
    const body = await readJson(req, SKILL_BODY_MAX);
    onlyFields(body, ['revision', 'title', 'text', 'whenToUse']);
    const { revision, title, text, whenToUse } = body;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) badRequest('revision');
    if (title === undefined && text === undefined && whenToUse === undefined) badRequest('body');
    const r = await store.update(actor, id, { revision, ...(title === undefined ? {} : { title }), ...(text === undefined ? {} : { text }), ...(whenToUse === undefined ? {} : { whenToUse }) });
    if (!r.ok) fail(r);
    sendJson(res, 200, skillJson(r.value));
    return true;
  };
}
