// Адреса скиллов (карточка 6.1; Т09.72, Т10.04, Т10.15, Т10.28, Т10.33, Т19.03) и их версий (карточка 6.3; Т10.19, Т10.20).
// Договоры — #292 7960010007 и #291 7960530275. Право, имя и «чего человек не видит — того нет» решает ядро (@system/db, Skills). Категории, видимость и
// «поделиться» у скилла — на общих адресах вещи (things.ts).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SKILL_LIMITS, type AccessRequests, type Auth, type Skill, type SkillFailure, type SkillItem, type Skills, type SkillVersion, type SkillVersionItem } from '@system/db';
import { HttpError, readJson, requestHeaders, sendJson } from './http.js';
import { failThing, failThingRead, thingJson } from './things.js';

export const SKILLS_API = '/api/skills';
export const isSkillsPath = (path: string): boolean => path === SKILLS_API || path.startsWith(`${SKILLS_API}/`);

const ONE_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})$`);
/** Версии скилла: список, одна версия, откат; отметка «видел». */
const VERSIONS_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})/versions$`);
const VERSION_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})/versions/([1-9]\\d{0,8})(/restore)?$`);
const SEEN_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})/seen$`);
/** Тело с текстом скилла: 100 000 знаков в UTF-8 и с экранированием JSON. */
const SKILL_BODY_MAX = 1024 * 1024;

export interface SkillRoutesOptions {
  readonly auth: Auth;
  /** Шов; без него адреса отвечают 503. */
  readonly skills?: Skills;
  readonly requests?: AccessRequests;
}

export type SkillRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const itemJson = (s: SkillItem) => ({ ...thingJson(s), author: s.author, mine: s.mine, canEdit: s.canEdit, updatedAt: s.updatedAt.toISOString(), whenToUse: s.whenToUse, updated: s.updated, seenRevision: s.seenRevision });
const skillJson = (s: Skill) => ({ ...itemJson(s), text: s.text, revision: s.revision });
const versionItemJson = (v: SkillVersionItem) => ({ number: v.number, title: v.title, whenToUse: v.whenToUse, author: v.author, createdAt: v.createdAt.toISOString(), changed: v.changed, restoredFrom: v.restoredFrom });
const versionJson = (v: SkillVersion) => ({ ...versionItemJson(v), text: v.text, diff: v.diff });

function badRequest(field: string): never {
  throw new HttpError(400, { error: 'bad-request', field });
}

function fail(r: SkillFailure): never {
  if (r.error === 'changed') throw new HttpError(409, { error: r.error, skill: skillJson(r.skill) });
  if (r.error === 'same') throw new HttpError(409, { error: r.error });
  if (r.error === 'bad-text' || r.error === 'bad-when-to-use') throw new HttpError(400, { error: r.error });
  failThing({ ...r, error: r.error });
}

/** Лишнее поле — отказ: иначе человек решит, что категория или видимость сменились. */
function onlyFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).find((k) => !allowed.includes(k));
  if (extra !== undefined) badRequest(extra.slice(0, 100));
}

function pageLimit(params: URLSearchParams): { limit?: number } {
  const limit = params.get('limit');
  if (limit === null) return {};
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > SKILL_LIMITS.pageMax) badRequest('limit');
  return { limit: Number(limit) };
}

function revisionOf(body: Record<string, unknown>): number {
  const { revision } = body;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0 || revision > 2_147_483_647) badRequest('revision');
  return revision;
}

export function createSkillRoutes(options: SkillRoutesOptions): SkillRoute {
  return async (req, res, path, method) => {
    if (!isSkillsPath(path)) return false;
    const one = ONE_RE.exec(path);
    const [versions, version, seen] = [VERSIONS_RE.exec(path), VERSION_RE.exec(path), SEEN_RE.exec(path)];
    const allowed =
      path === SKILLS_API ? ['GET', 'POST'] : one ? ['GET', 'PATCH'] : versions ? ['GET'] : version ? [version[3] === undefined ? 'GET' : 'POST'] : seen ? ['PUT'] : null;
    if (allowed !== null && !allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
    const user = await options.auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    if (allowed === null) throw new HttpError(404, { error: 'not-found' });
    const actor = { id: user.id, email: user.email };
    const store = options.skills;
    if (store === undefined) throw new HttpError(503, { error: 'unavailable' });

    /** Отказ чтения: у видного только названием — что закрыто и просил ли уже человек. */
    const failRead = (id: string, r: SkillFailure) =>
      r.error === 'forbidden' ? failThingRead(options.requests, actor, id, { ok: false, error: r.error }) : fail(r);

    if (versions) {
      const id = versions[1] ?? '';
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const cursor = params.get('cursor');
      if (cursor !== null && !/^[1-9]\d{0,8}$/.test(cursor)) badRequest('cursor');
      const r = await store.versions(actor, id, { ...pageLimit(params), ...(cursor === null ? {} : { before: Number(cursor) }) });
      if (!r.ok) return failRead(id, r);
      sendJson(res, 200, { items: r.value.items.map(versionItemJson), next: r.value.next === null ? null : String(r.value.next) });
      return true;
    }
    if (version) {
      const [id, number] = [version[1] ?? '', Number(version[2])];
      if (version[3] === undefined) {
        const r = await store.version(actor, id, number);
        if (!r.ok) return failRead(id, r);
        sendJson(res, 200, versionJson(r.value));
        return true;
      }
      const body = await readJson(req);
      onlyFields(body, ['revision']);
      const r = await store.restore(actor, id, number, revisionOf(body));
      if (!r.ok) fail(r);
      sendJson(res, 200, skillJson(r.value));
      return true;
    }
    if (seen) {
      const id = seen[1] ?? '';
      const body = await readJson(req);
      onlyFields(body, ['revision']);
      const r = await store.seen(actor, id, revisionOf(body));
      if (!r.ok) return failRead(id, r);
      res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
      return true;
    }

    if (one === null) {
      if (method === 'GET') {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const mine = params.get('mine');
        if (mine !== null && mine !== 'true' && mine !== 'false') badRequest('mine');
        const q = params.get('q') ?? '';
        if (q.length > 300 || q.includes('\0')) badRequest('q');
        const cursor = params.get('cursor');
        const r = await store.list(actor, {
          mine: mine === 'true',
          query: q,
          ...pageLimit(params),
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
      if (!r.ok) return failRead(id, r);
      sendJson(res, 200, skillJson(r.value));
      return true;
    }
    const body = await readJson(req, SKILL_BODY_MAX);
    onlyFields(body, ['revision', 'title', 'text', 'whenToUse']);
    const { title, text, whenToUse } = body;
    const revision = revisionOf(body);
    if (title === undefined && text === undefined && whenToUse === undefined) badRequest('body');
    const r = await store.update(actor, id, { revision, ...(title === undefined ? {} : { title }), ...(text === undefined ? {} : { text }), ...(whenToUse === undefined ? {} : { whenToUse }) });
    if (!r.ok) fail(r);
    sendJson(res, 200, skillJson(r.value));
    return true;
  };
}
