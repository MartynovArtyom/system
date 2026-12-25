// Адреса вещей (карточка 2.1; категории — в categories.ts; Т16.24, Т16.25, Т16.31, Т16.34, Т16.38, Т16.39, Т11.03, Т11.20, Т11.23).
// Договор адресов — в карточке #125 (и уточнение тимлида 7699443350). Право решает ядро (@system/db, Things):
// здесь только вход, разбор запроса и перевод ответа шва в HTTP.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { OPENING_HISTORIES } from '@system/db';
import type { AccessRequests, Auth, CategoryProposal, CategoryProposalFailure, Thing, ThingError, ThingFailure, ThingListItem, ThingProperties, ThingPropertiesStore, Things, PersonalChatFailure, PersonalChats, PersonalFiles } from '@system/db';
import { accessRequestJson, failPersonalFile, failRequest } from './access-requests.js';
import { HttpError, readJson, requestHeaders, seamThrown, sendJson } from './http.js';
import { RateLimiter, RULES } from './rate-limit.js';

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
  /** Свойства вещи и предложения категорий (карточка 5.14); без них их адреса отвечают 503. */
  readonly properties?: ThingPropertiesStore;
  /** Личный чат: открыть с подтверждением и вернуть «личное» (карточка 5.15); без него видимость такого чата не меняется — 403. */
  readonly personalChats?: PersonalChats;
  /** Личный файл: поделиться с подтверждением и вернуть «личное» (карточка 5.26); без него он не выдаётся — 403. */
  readonly personalFiles?: PersonalFiles;
  /** Для тестов; по умолчанию — RULES.thingShare. */
  readonly shareLimit?: RateLimiter;
}

export type ThingRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const ID = '([0-9A-Za-z-]{1,64})';
const THING_RE = new RegExp(`^${THINGS_API}/${ID}$`);
const GRANTS_RE = new RegExp(`^${THINGS_API}/${ID}/access$`);
const ASK_RE = new RegExp(`^${THINGS_API}/${ID}/access-requests$`);
const PROPERTIES_RE = new RegExp(`^${THINGS_API}/${ID}/properties$`);
const PROPOSE_RE = new RegExp(`^${THINGS_API}/${ID}/proposals$`);
const PROPOSAL_RE = new RegExp(`^${THINGS_API}/${ID}/proposals/${ID}$`);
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
  'name-taken': 409,
};

export function failThing({ error, suggestion }: ThingFailure): never {
  if (error === 'not-found') throw new HttpError(404, NOT_FOUND);
  throw new HttpError(STATUS[error], { error, ...(suggestion === undefined ? {} : { suggestion }) });
}

/** Отказ на чтение: закрытая вещь, видная названием, — экрану, что закрыто и просил ли уже человек (Т11.24). */
export async function failThingRead(requests: AccessRequests | undefined, actor: { id: string; email: string }, id: string, failure: ThingFailure): Promise<never> {
  const closed = failure.error === 'forbidden' && requests ? await requests.closed(actor, id) : null;
  if (closed) throw new HttpError(403, { error: 'forbidden', thing: closed.thing, request: closed.request && accessRequestJson(closed.request) });
  failThing(failure);
}

const proposalJson = (p: CategoryProposal) => ({
  id: p.id,
  source: p.source,
  by: p.by,
  state: p.state,
  thing: p.thing,
  categories: p.categories,
  visibility: p.visibility,
  seenNow: p.seenNow,
  seenAfter: p.seenAfter,
  createdAt: p.createdAt.toISOString(),
  expiresAt: p.expiresAt.toISOString(),
  decidedAt: p.decidedAt?.toISOString() ?? null,
  decidedBy: p.decidedBy,
  canAnswer: p.canAnswer,
});

const propertiesJson = (p: ThingProperties) => ({
  thing: thingJson(p.thing),
  categories: p.categories,
  visibility: p.visibility,
  seen: p.seen,
  can: p.can,
  proposals: p.proposals.map(proposalJson),
});

function failProposal(r: CategoryProposalFailure): never {
  switch (r.error) {
    case 'not-found':
      throw new HttpError(404, NOT_FOUND);
    case 'forbidden':
      throw new HttpError(403, { error: r.error });
    case 'bad-category':
      throw new HttpError(400, { error: r.error });
    case 'not-needed':
    case 'too-many':
      throw new HttpError(409, { error: r.error });
    case 'recently-denied':
      throw new HttpError(409, { error: r.error, retryAt: r.retryAt.toISOString() });
    case 'too-often':
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(Math.max(1, Math.ceil((r.retryAt.getTime() - Date.now()) / 1000))) });
    case 'answered':
    case 'changed':
      throw new HttpError(409, { error: r.error, proposal: proposalJson(r.proposal) });
    case 'expired':
      throw new HttpError(410, { error: r.error, proposal: proposalJson(r.proposal) });
  }
}

/** «Какие ответы закрыть» (Т05.43) принимается только там, где личный чат открывается или выбор меняют. */
function badHide(): never {
  throw new HttpError(400, { error: 'bad-request', field: 'hide' });
}

/** Отказ личного чата; без подтверждения — что откроется и кому, и строка, которой это подтверждают (Т05.27). */
function failPersonal(r: PersonalChatFailure): never {
  if (r.error === 'confirm-required') throw new HttpError(409, { error: r.error, ...r.notice });
  if (r.error === 'answer-running') throw new HttpError(409, { error: r.error });
  if (r.error === 'bad-hide') badHide();
  failThing({ ok: false, error: r.error });
}

/** Отказ личного файла (5.26, Т16.65): то же, что у чата; не отвечено «личное или рабочее» — сначала ответ (Т16.52). */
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
  const shareLimit = options.shareLimit ?? new RateLimiter(RULES.thingShare);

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

  function properties(): ThingPropertiesStore {
    if (options.properties === undefined) throw new HttpError(503, { error: 'unavailable' });
    return options.properties;
  }

  /** Выдать доступ: личный чат и личный файл — только с подтверждением, остальное сразу. */
  async function share(actor: { id: string; email: string }, id: string, personId: string, confirm: unknown, hide: unknown): Promise<void> {
    const opened = options.personalChats ? await options.personalChats.share(actor, id, personId, confirm, hide).catch(seamThrown) : null;
    if (opened !== null) {
      if (!opened.ok) failPersonal(opened);
      return;
    }
    if (hide !== undefined) badHide();
    const file = options.personalFiles ? await options.personalFiles.share(actor, id, personId, confirm).catch(seamThrown) : null;
    if (file !== null) {
      if (!file.ok) failPersonalFile(file);
      return;
    }
    const r = await store().share(actor, id, personId);
    if (!r.ok) failThing(r);
  }

  /** То же по почте: id коллеги сотруднику взять негде. Ответ говорит, есть ли такой человек, поэтому попытки считаются. */
  async function shareByEmail(actor: { id: string; email: string }, id: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!shareLimit.take(actor.id)) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(shareLimit.retryAfterSeconds(actor.id)) });
    const { email, confirm, hide } = await readJson(req);
    const r = await store().grantee(actor, id, email);
    if (!r.ok) {
      if (r.error === 'bad-email') throw new HttpError(400, { error: 'bad-request', field: 'email' });
      if (r.error === 'unknown-person') throw new HttpError(404, { error: r.error });
      if (r.error === 'self') throw new HttpError(400, { error: r.error });
      failThing({ ok: false, error: r.error });
    }
    await share(actor, id, r.value.person.id, confirm, hide);
    sendJson(res, r.value.granted ? 200 : 201, { person: r.value.person });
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
      if (!r.ok) failThing(r);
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
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      if (method === 'POST') {
        await shareByEmail(actor, given[1] ?? '', req, res);
        return true;
      }
      const r = await requests().grantsOf(actor, given[1] ?? '');
      if (!r.ok) failRequest(r);
      sendJson(res, 200, {
        items: r.value.map((g) => ({ person: g.person, grantedAt: g.grantedAt.toISOString(), grantedBy: g.grantedBy, byRequest: g.byRequest })),
      });
      return true;
    }

    const about = PROPERTIES_RE.exec(path);
    if (about) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      const r = await properties().get(actor, about[1] ?? '');
      if (!r.ok) return failThingRead(options.requests, actor, about[1] ?? '', r);
      sendJson(res, 200, propertiesJson(r.value));
      return true;
    }

    const propose = PROPOSE_RE.exec(path);
    if (propose) {
      allow(method, ['POST']);
      const actor = await signedIn(req);
      const body = await readJson(req);
      const r = await properties().propose(actor, propose[1] ?? '', body['categoryIds']);
      if (!r.ok) failProposal(r);
      sendJson(res, r.value.created ? 201 : 200, { proposal: proposalJson(r.value.proposal) });
      return true;
    }

    const proposal = PROPOSAL_RE.exec(path);
    if (proposal) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      const [, id = '', proposalId = ''] = proposal;
      if (method === 'GET') {
        const r = await properties().proposal(actor, id, proposalId);
        if (!r.ok) failProposal(r);
        sendJson(res, 200, { proposal: proposalJson(r.value) });
        return true;
      }
      const { answer } = await readJson(req);
      if (answer !== 'yes' && answer !== 'no') throw new HttpError(400, { error: 'bad-request', field: 'answer' });
      const r = await properties().answer(actor, id, proposalId, answer);
      if (!r.ok) failProposal(r);
      sendJson(res, 200, { proposal: proposalJson(r.value) });
      return true;
    }

    const access = ACCESS_RE.exec(path);
    if (access) {
      allow(method, ['PUT', 'DELETE']);
      const actor = await signedIn(req);
      const [, id = '', personId = ''] = access;
      if (method === 'PUT') {
        // Тело необязательно: в нём только подтверждение открыть личный чат или файл и выбор, какие ответы закрыть.
        const { confirm, hide } = req.headers['content-type'] === undefined || !(options.personalChats || options.personalFiles) ? {} : await readJson(req);
        await share(actor, id, personId, confirm, hide);
      }
      if (method === 'DELETE') {
        const r = await store().unshare(actor, id, personId);
        if (!r.ok) failThing(r);
        // Доступ забран у последнего: чат или файл остаётся открытым Мастеру, автору предлагаем вернуть «личное» (Т05.31).
        if (r.value.offerPersonal) {
          sendJson(res, 200, { offer: 'personal' });
          return true;
        }
      }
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
        if (!r.ok) return failThingRead(options.requests, actor, id, r);
        sendJson(res, 200, thingJson(r.value));
        return true;
      }
      const actor = await signedIn(req);
      const body = await readJson(req);
      // Имя личного файла шифруется (5.2): хранилище заперто — 423, как у личного чата.
      const patch = pick(body, ['title', 'visibility', 'categoryIds'] as const);
      // Делая чат «публичным», человек сам выбирает, что открыть (Т05.34); 'all' открывает и прежнюю часть позже (Т05.36).
      const history = OPENING_HISTORIES.find((x) => x === body['history']);
      if (body['history'] !== undefined && (history === undefined || patch.visibility === undefined || (history === 'new' && patch.visibility !== 'public'))) {
        throw new HttpError(400, { error: 'bad-request', field: 'history' });
      }
      const hide = body['hide'];
      if (hide !== undefined && patch.visibility === undefined) {
        // Сменить выбор у открытого чата — отдельным запросом (Т05.43).
        if (Object.keys(patch).length > 0 || !options.personalChats) badHide();
        const changed = await options.personalChats.setHide(actor, id, hide, body['confirm']).catch(seamThrown);
        if (changed !== null && !changed.ok) failPersonal(changed);
        const now = await store().get(actor, id);
        if (!now.ok) failThing(now);
        // Чат человек открывает, но личным он не был: выбирать нечего.
        if (changed === null) badHide();
        sendJson(res, 200, thingJson(now.value));
        return true;
      }
      if (options.personalChats && (await options.personalChats.handles(actor, id, patch.visibility, history))) {
        // Подтверждают ровно то, что показано: другие поля тем же запросом не меняются.
        if (Object.keys(patch).length > 1) throw new HttpError(400, { error: 'bad-request', field: 'visibility' });
        const changed = await options.personalChats.setVisibility(actor, id, patch.visibility, body['confirm'], history, hide).catch(seamThrown);
        if (changed !== null) {
          if (!changed.ok) failPersonal(changed);
          const now = await store().get(actor, id);
          if (!now.ok) failThing(now);
          sendJson(res, 200, { ...thingJson(now.value), circle: changed.value });
          return true;
        }
      }
      if (hide !== undefined) badHide();
      if (options.personalFiles && (await options.personalFiles.handles(actor, id, patch.visibility))) {
        if (Object.keys(patch).length > 1) throw new HttpError(400, { error: 'bad-request', field: 'visibility' });
        const changed = await options.personalFiles.setVisibility(actor, id, patch.visibility, body['confirm']).catch(seamThrown);
        if (changed !== null) {
          if (!changed.ok) failPersonalFile(changed);
          const now = await store().get(actor, id).catch(seamThrown);
          if (!now.ok) failThing(now);
          sendJson(res, 200, { ...thingJson(now.value), circle: changed.value });
          return true;
        }
      }
      if (options.properties) {
        const r = await options.properties.update(actor, id, patch).catch(seamThrown);
        if (!r.ok) failThing(r);
        sendJson(res, 200, { ...thingJson(r.value.thing), circle: r.value.circle });
        return true;
      }
      const r = await store().update(actor, id, patch).catch(seamThrown);
      if (!r.ok) failThing(r);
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
