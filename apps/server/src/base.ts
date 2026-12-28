// Адреса базы знаний: список, отбор, поиск по словам, карточка, текст документа (карточка 5.6; Т04.03, Т11.16, Т11.23, Т16.09, Т16.15,
// Т16.35, Т16.37, Т16.38; договор #268 7947819782). Что человек видит, решает шов base.ts (@system/db); здесь — вход,
// разбор запроса, пределы и JSON. Слова запроса не пишутся ни в журнал, ни в лог.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Base, BaseCard, BaseClosedItem, BaseItem, BaseMessageItem, BaseQuery, BaseResult, Files, JournalActor } from '@system/db';
import type { WhoAmI } from './auth.js';
import { HttpError, seamThrown, sendJson } from './http.js';
import { RateLimiter, RULES } from './rate-limit.js';

export const BASE_API = '/api/base';
const CARD_RE = new RegExp(`^${BASE_API}/([0-9A-Za-z-]{1,64})(/text)?$`);

/** Одновременных запросов: у одного человека и всего. Поиск по личному занимает память и процессор сервера. */
export const BASE_PARALLEL = { person: 2, all: 6 } as const;

export function isBasePath(path: string): boolean {
  return path === BASE_API || path.startsWith(`${BASE_API}/`);
}

export interface BaseRoutesOptions {
  readonly whoAmI: WhoAmI;
  readonly base?: Base | undefined;
  /** Текст документа отдаёт шов файлов: там право, ключ личного и журнал выдачи содержимого. */
  readonly files?: Pick<Files, 'text'> | undefined;
  /** Поиск по словам ждёт записи ответов, уже показанных законченными: иначе только что пришедший ответ не найдётся (5.11). */
  readonly answersSaved?: ((personId: string) => Promise<void>) | undefined;
}

export type BaseRoutes = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<void>;

const badRequest = (field: string): HttpError => new HttpError(400, { error: 'bad-request', field });

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** День (UTC) или момент ISO. День в to входит целиком. */
function moment(v: string, field: 'from' | 'to'): Date {
  const day = DAY.test(v);
  if (!day && !MOMENT.test(v)) throw badRequest(field);
  const d = new Date(day ? `${v}T00:00:00Z` : v);
  if (Number.isNaN(d.getTime()) || (day && d.toISOString().slice(0, 10) !== v)) throw badRequest(field);
  return day && field === 'to' ? new Date(d.getTime() + 24 * 60 * 60_000) : d;
}

export function parseBaseQuery(params: URLSearchParams): BaseQuery {
  const one = (name: string): string | undefined => {
    const all = params.getAll(name);
    if (all.length > 1) throw badRequest(name);
    return all[0] === undefined || all[0] === '' ? undefined : all[0];
  };
  const many = (name: string): string[] => {
    const all = params.getAll(name).filter((x) => x !== '');
    if (all.length > 20) throw badRequest(name);
    return all;
  };
  const [q, category, author, from, to, limit, cursor] = [one('q'), one('category'), one('author'), one('from'), one('to'), one('limit'), one('cursor')];
  if (limit !== undefined && !/^\d{1,4}$/.test(limit)) throw badRequest('limit');
  return {
    types: many('type'),
    subtypes: many('subtype'),
    ...(q !== undefined ? { q } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(from !== undefined ? { from: moment(from, 'from') } : {}),
    ...(to !== undefined ? { to: moment(to, 'to') } : {}),
    ...(limit !== undefined ? { limit: Number(limit) } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

const openJson = (i: Omit<BaseItem, 'match' | 'snippet' | 'archived'>) => ({
  access: true,
  id: i.id,
  kind: i.kind,
  type: i.type,
  subtype: i.subtype,
  title: i.title,
  author: i.author,
  createdAt: i.createdAt.toISOString(),
  categoryIds: i.categoryIds,
  visibility: i.visibility,
  file: i.file,
});

/** Найденное в архивном чате (6.118); у остального поля нет. */
const archivedJson = (i: { readonly archived?: true }) => (i.archived ? { archived: true } : {});

/** Сообщение своего чата (5.11): открыть его — GET /api/chats/<chatId>/messages?around=<messageId>. */
const messageJson = (m: BaseMessageItem) => ({
  access: true,
  kind: m.kind,
  chatId: m.chatId,
  messageId: m.messageId,
  title: m.title,
  role: m.role,
  createdAt: m.createdAt.toISOString(),
  match: m.match,
  snippet: m.snippet,
  ...archivedJson(m),
});

/** Закрытое — только эти поля (Т11.23). */
const itemJson = (i: BaseItem | BaseClosedItem | BaseMessageItem) => {
  if (!i.access) return { access: false, id: i.id, kind: i.kind, type: i.type, subtype: i.subtype, title: i.title };
  return i.kind === 'message' ? messageJson(i) : { ...openJson(i), match: i.match, snippet: i.snippet, ...archivedJson(i) };
};

const cardJson = (c: BaseCard) => ({ ...openJson(c), chatId: c.chatId, text: c.text });

function value<T>(r: BaseResult<T>): T {
  if (r.ok) return r.value;
  if (r.error === 'not-found') throw new HttpError(404, { error: 'not-found' });
  if (r.error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
  if (r.error === 'busy') throw new HttpError(503, { error: 'busy' }, { 'Retry-After': '5' });
  if (r.error === 'bad-request') throw badRequest(r.field);
  throw new HttpError(400, { error: r.error });
}

export function createBaseRoutes(options: BaseRoutesOptions): BaseRoutes {
  const limit = new RateLimiter(RULES.baseSearch);
  const running = new Map<string, number>();
  let all = 0;

  /** Пределы тяжёлых запросов: частота и число одновременных. */
  async function limited<T>(personId: string, work: () => Promise<T>): Promise<T> {
    if (!limit.take(personId)) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(limit.retryAfterSeconds(personId)) });
    const mine = running.get(personId) ?? 0;
    if (mine >= BASE_PARALLEL.person) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': '1' });
    if (all >= BASE_PARALLEL.all) throw new HttpError(503, { error: 'busy' }, { 'Retry-After': '1' });
    running.set(personId, mine + 1);
    all += 1;
    try {
      return await work();
    } finally {
      all -= 1;
      const left = (running.get(personId) ?? 1) - 1;
      if (left <= 0) running.delete(personId);
      else running.set(personId, left);
    }
  }

  async function search(base: Base, personId: string, params: URLSearchParams) {
    const query = parseBaseQuery(params);
    const page = await limited(personId, async () => {
      if (query.q !== undefined) await options.answersSaved?.(personId);
      return value(await base.search(personId, query));
    });
    return { items: page.items.map(itemJson), next: page.next, personal: page.personal };
  }

  /** Извлечённый текст целиком: он не длиннее BASE_LIMITS.fileChars (1 000 000 знаков). */
  async function text(files: Pick<Files, 'text'>, actor: JournalActor, id: string) {
    const r = await limited(actor.id, () => files.text(actor, id));
    if (r.ok) return { state: r.value.state, text: r.value.text, why: r.value.why };
    if (r.error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
    throw new HttpError(404, { error: 'not-found' });
  }

  return async (req, res, path, method) => {
    const user = await options.whoAmI(req);
    if (!user) throw new HttpError(401, { error: 'not-signed-in' });
    const card = CARD_RE.exec(path);
    if (path !== BASE_API && !card) throw new HttpError(404, { error: 'not-found' });
    if (method !== 'GET') throw new HttpError(405, { error: 'method' }, { Allow: 'GET' });
    const { base, files } = options;
    if (!base || !files) throw new HttpError(503, { error: 'unavailable' });
    try {
      if (card?.[2]) sendJson(res, 200, await text(files, { id: user.id, email: user.email ?? user.id }, card[1] ?? ''));
      else if (card) sendJson(res, 200, cardJson(value(await base.card(user.id, card[1] ?? ''))));
      else sendJson(res, 200, await search(base, user.id, new URL(req.url ?? '/', 'http://localhost').searchParams));
    } catch (err) {
      seamThrown(err);
    }
  };
}
