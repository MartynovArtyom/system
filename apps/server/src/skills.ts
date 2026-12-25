// Адреса скиллов (карточка 6.1; Т09.72, Т10.04, Т10.15, Т10.28, Т10.33, Т19.03) и их версий (карточка 6.3; Т10.19, Т10.20), признаки
// выполнения (карточка 6.87; Т07.18, Т07.21; договор #519).
// Договоры — #292 7960010007 и #291 7960530275. Право, имя и «чего человек не видит — того нет» решает ядро (@system/db, Skills). Категории, видимость и
// «поделиться» у скилла — на общих адресах вещи (things.ts).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { countWords, PERSON_SKILL_LIMITS, SKILL_LIMITS, type AccessRequests, type Auth, type JournalActor, type OwnSkills, type OwnSkillsResult, type PersonSkills, type Skill, type SkillFailure, type SkillItem, type Skills, type SkillSign, type SkillVersion, type SkillVersionItem } from '@system/db';
import { AGENT_TOOLS } from './agent-tools.js';
import { HttpError, readJson, requestHeaders, sendJson } from './http.js';
import { readSigns } from './sign-input.js';
import { conflictingSigns } from './signs.js';
import { failThing, failThingRead, thingJson } from './things.js';

export const SKILLS_API = '/api/skills';
export const isSkillsPath = (path: string): boolean => path === SKILLS_API || path.startsWith(`${SKILLS_API}/`);

const ONE_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})$`);
/** Версии скилла: список, одна версия, откат; отметка «видел». */
const VERSIONS_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})/versions$`);
const VERSION_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})/versions/([1-9]\\d{0,8})(/restore)?$`);
const SEEN_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})/seen$`);
/** Отметка «всегда» (6.61): свои, поставить, убрать. */
const ALWAYS_API = `${SKILLS_API}/always`;
const MARK_RE = new RegExp(`^${SKILLS_API}/([0-9A-Za-z-]{1,64})/always$`);
const UNMARK_RE = new RegExp(`^${ALWAYS_API}/([0-9A-Za-z-]{1,64})$`);
/** Какие инструменты можно назвать в признаке «вызван инструмент» (6.87). */
const SIGN_TOOLS_API = `${SKILLS_API}/sign-tools`;
/** Тело с текстом скилла: 100 000 знаков в UTF-8 и с экранированием JSON. */
const SKILL_BODY_MAX = 1024 * 1024;

export interface SkillRoutesOptions {
  readonly auth: Auth;
  /** Шов; без него адреса отвечают 503. */
  readonly skills?: Skills;
  readonly requests?: AccessRequests;
  /** Отметки «всегда» (6.61). */
  readonly personSkills?: PersonSkills;
}

export type SkillRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const itemJson = (s: SkillItem) => ({ ...thingJson(s), author: s.author, mine: s.mine, canEdit: s.canEdit, updatedAt: s.updatedAt.toISOString(), whenToUse: s.whenToUse, updated: s.updated, seenRevision: s.seenRevision });
const skillJson = (s: Skill) => ({ ...itemJson(s), text: s.text, signs: s.signs, conflicts: conflictingSigns(s.signs), revision: s.revision });
const versionItemJson = (v: SkillVersionItem) => ({ number: v.number, title: v.title, whenToUse: v.whenToUse, author: v.author, createdAt: v.createdAt.toISOString(), changed: v.changed, restoredFrom: v.restoredFrom });
const versionJson = (v: SkillVersion) => ({ ...versionItemJson(v), text: v.text, signs: v.signs, diff: v.diff });

function badRequest(field: string): never {
  throw new HttpError(400, { error: 'bad-request', field });
}

function fail(r: Exclude<SkillFailure, { readonly error: 'changed' }>): never {
  if (r.error === 'same') throw new HttpError(409, { error: r.error });
  if (r.error === 'bad-text' || r.error === 'bad-when-to-use') throw new HttpError(400, { error: r.error });
  failThing({ ...r, error: r.error });
}

/** Лишнее поле — отказ: иначе человек решит, что категория или видимость сменились. */
function onlyFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).find((k) => !allowed.includes(k));
  if (extra !== undefined) badRequest(extra.slice(0, 100));
}

/** Признаки из тела; нет поля — не трогать. */
function signsOf(body: Record<string, unknown>): { signs?: readonly SkillSign[] } {
  if (body['signs'] === undefined) return {};
  const r = readSigns(body['signs']);
  if (!r.ok) throw new HttpError(400, { error: 'bad-signs', ...(r.index === undefined ? {} : { index: r.index }) });
  return { signs: r.signs };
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

/** Список скиллов человека, «всегда» или в одном чате: сколько они занимают в каждом его запросе (Т07.42, Т07.53, Т10.06). */
export const ownSkillsJson = (a: OwnSkills) => ({ items: a.items, chars: a.chars, words: a.words, charsMax: PERSON_SKILL_LIMITS.chars });

export function sendOwnSkills(res: ServerResponse, r: OwnSkillsResult): void {
  if (!r.ok) throw r.error === 'too-many' ? new HttpError(409, { error: r.error, limit: r.limit }) : new HttpError(404, { error: r.error });
  sendJson(res, 200, { ...ownSkillsJson(r.value), ...(r.noRoom ? { warning: 'no-room' } : {}) });
}

export function createSkillRoutes(options: SkillRoutesOptions): SkillRoute {
  /** Карточка скилла: с отметкой человека и тем, что она добавит в каждый его запрос (Т07.42, Т07.53). */
  async function cardJson(actor: JournalActor, s: Skill) {
    const own = options.personSkills;
    if (own === undefined) return skillJson(s);
    const [marked, willFit] = [await own.marked(actor, [s.id]), await own.willFit(actor, s.id, s.text)];
    // checks читает карточка скилла (6.57); уйдёт, когда экран перейдёт на signs (решение в #519).
    return { ...skillJson(s), always: marked.has(s.id), chars: s.text.length, words: countWords(s.text), willFit, checks: [] };
  }

  /** Отказ правки: у «успели изменить» рядом нынешний скилл. */
  async function failEdit(actor: JournalActor, r: SkillFailure): Promise<never> {
    if (r.error === 'changed') throw new HttpError(409, { error: r.error, skill: await cardJson(actor, r.skill) });
    return fail(r);
  }

  return async (req, res, path, method) => {
    if (!isSkillsPath(path)) return false;
    const one = path === ALWAYS_API || path === SIGN_TOOLS_API ? null : ONE_RE.exec(path);
    const [mark, unmark] = [MARK_RE.exec(path), UNMARK_RE.exec(path)];
    const [versions, version, seen] = [VERSIONS_RE.exec(path), VERSION_RE.exec(path), SEEN_RE.exec(path)];
    const allowed =
      path === SKILLS_API ? ['GET', 'POST'] : path === ALWAYS_API || path === SIGN_TOOLS_API ? ['GET'] : unmark ? ['DELETE'] : mark ? ['PUT'] : one ? ['GET', 'PATCH'] : versions ? ['GET'] : version ? [version[3] === undefined ? 'GET' : 'POST'] : seen ? ['PUT'] : null;
    if (allowed !== null && !allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
    const user = await options.auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    if (allowed === null) throw new HttpError(404, { error: 'not-found' });
    if (path === SIGN_TOOLS_API) {
      sendJson(res, 200, { items: AGENT_TOOLS });
      return true;
    }
    const actor = { id: user.id, email: user.email };
    const store = options.skills;
    if (store === undefined) throw new HttpError(503, { error: 'unavailable' });

    if (path === ALWAYS_API || mark || unmark) {
      const own = options.personSkills;
      if (own === undefined) throw new HttpError(503, { error: 'unavailable' });
      if (unmark) sendOwnSkills(res, await own.unmark(actor, unmark[1] ?? ''));
      else if (mark) sendOwnSkills(res, await own.mark(actor, mark[1] ?? ''));
      else sendJson(res, 200, ownSkillsJson(await own.always(actor)));
      return true;
    }

    /** Отказ чтения: у видного только названием — что закрыто и просил ли уже человек. */
    const failRead = (id: string, r: SkillFailure) =>
      r.error === 'forbidden' ? failThingRead(options.requests, actor, id, { ok: false, error: r.error }) : failEdit(actor, r);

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
      if (!r.ok) return failEdit(actor, r);
      sendJson(res, 200, await cardJson(actor, r.value));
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
        const marked = await options.personSkills?.marked(actor, r.value.items.map((s) => s.id));
        sendJson(res, 200, { items: r.value.items.map((s) => ({ ...itemJson(s), chars: s.chars, ...(marked === undefined ? {} : { always: marked.has(s.id) }) })), next: r.value.next });
        return true;
      }
      const body = await readJson(req, SKILL_BODY_MAX);
      onlyFields(body, ['title', 'text', 'whenToUse', 'signs', 'categoryIds', 'visibility']);
      const r = await store.create(actor, {
        title: body['title'],
        text: body['text'],
        ...(body['whenToUse'] === undefined ? {} : { whenToUse: body['whenToUse'] }),
        ...signsOf(body),
        categoryIds: body['categoryIds'],
        ...(body['visibility'] === undefined ? {} : { visibility: body['visibility'] }),
      });
      if (!r.ok) return failEdit(actor, r);
      sendJson(res, 201, await cardJson(actor, r.value));
      return true;
    }

    const id = one[1] ?? '';
    if (method === 'GET') {
      const r = await store.get(actor, id);
      if (!r.ok) return failRead(id, r);
      sendJson(res, 200, await cardJson(actor, r.value));
      return true;
    }
    const body = await readJson(req, SKILL_BODY_MAX);
    onlyFields(body, ['revision', 'title', 'text', 'whenToUse', 'signs']);
    const { title, text, whenToUse } = body;
    const revision = revisionOf(body);
    const signs = signsOf(body);
    if (title === undefined && text === undefined && whenToUse === undefined && signs.signs === undefined) badRequest('body');
    const r = await store.update(actor, id, { revision, ...(title === undefined ? {} : { title }), ...(text === undefined ? {} : { text }), ...(whenToUse === undefined ? {} : { whenToUse }), ...signs });
    if (!r.ok) return failEdit(actor, r);
    sendJson(res, 200, await cardJson(actor, r.value));
    return true;
  };
}
