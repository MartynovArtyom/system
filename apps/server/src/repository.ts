// Подключение репозитория Системы (карточка 7.1; Т18.11; договор #633 8145708232, поля экрана 8148565344): адрес
// /api/system/repository. Только Мастер, остальным — «нет такого адреса». Ключ приходит один раз и наружу не выходит:
// ни в ответ, ни в журнал, ни в ошибку. Проверка прав ничего в репозитории не меняет.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Repository, RepositoryCheck, RepositoryRight, RepositoryView } from '@system/db';
import { canOpenSystem, type WhoAmI } from './auth.js';
import { HttpError, readJson, seamThrown, sendJson, str } from './http.js';
import { RateLimiter, RULES } from './rate-limit.js';
import { createRepoApi, RepoError, type RepoApi, type RepoServer } from './repo-api.js';

export const REPOSITORY_API = '/api/system/repository';

/** За сколько до конца срока экран предупреждает (8148304589, строка 8). */
const EXPIRES_SOON_MS = 7 * 24 * 60 * 60_000;

const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const KEY_RE = /^[A-Za-z0-9_]{20,512}$/;

export interface RepositoryDeps {
  readonly repository: Repository;
  readonly server: RepoServer;
  readonly now?: () => number;
}

export interface KeyFacts extends RepositoryCheck {
  readonly keyExpiresAt: Date | null;
  readonly oldKind: boolean;
  readonly public: boolean;
}

/** «2027-01-31 10:00:00 UTC» или со сдвигом «+0200». Не разобрали — срок неизвестен. */
export function expiryOf(header: string | null): Date | null {
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (?:UTC|([+-]\d\d):?(\d\d))$/.exec(header?.trim() ?? '');
  if (!m) return null;
  const at = new Date(`${m[1]}T${m[2]}${m[3] ? `${m[3]}:${m[4]}` : 'Z'}`);
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * Запрос с пустым телом: право есть — GitHub отвечает «тело негодное» и ничего не создаёт; права нет — 403, у закрытого
 * репозитория бывает и 404. absentOk — 404 здесь означает «такого запуска нет», а не отказ.
 */
async function lacks(send: Promise<unknown>, absentOk = false): Promise<boolean> {
  try {
    await send;
    return false;
  } catch (err) {
    if (!(err instanceof RepoError)) throw err;
    if (err.reason === 'forbidden') return true;
    if (err.reason === 'not-found') return !absentOk;
    if (err.reason === 'invalid' || err.reason === 'conflict') return false;
    throw err;
  }
}

/**
 * Что умеет ключ. Бросает RepoError, если ключ не принят, репозиторий не виден или GitHub недоступен. Право менять
 * .github/workflows/ у ключа нового вида без настоящей записи не узнать: о нём проверка молчит.
 */
export async function checkKey(api: RepoApi): Promise<KeyFacts> {
  const repo = await api.request('GET', '');
  const body = (repo.body ?? {}) as { private?: unknown; default_branch?: unknown; permissions?: { push?: unknown } | null };
  const scopes = repo.headers.get('x-oauth-scopes');
  const branch = typeof body.default_branch === 'string' && body.default_branch !== '' ? body.default_branch : 'main';
  const [contents, pulls, issues, actions, statuses] = await Promise.all([
    lacks(api.post('/git/refs', {})),
    lacks(api.post('/pulls', {})),
    lacks(api.post('/issues', {})),
    lacks(api.post('/actions/runs/1/rerun-failed-jobs', {}), true),
    lacks(api.get(`/commits/${encodeURIComponent(branch)}/status`)),
  ]);
  const missing: RepositoryRight[] = [];
  if (contents || body.permissions?.push === false) missing.push('contents');
  if (pulls) missing.push('pull-requests');
  if (issues) missing.push('issues');
  if (actions) missing.push('actions');
  if (scopes !== null && !scopes.split(',').some((s) => s.trim() === 'workflow')) missing.push('workflows');
  if (statuses) missing.push('statuses');
  return {
    state: missing.length === 0 ? 'connected' : 'missing-rights',
    missingRights: missing,
    keyExpiresAt: expiryOf(repo.headers.get('github-authentication-token-expiration')),
    oldKind: scopes !== null,
    public: body.private === false,
  };
}

const ALL_RIGHTS: readonly RepositoryRight[] = ['contents', 'pull-requests', 'issues', 'actions', 'workflows', 'statuses'];

/** Отказ при проверке уже подключённого ключа — состоянием, а не ошибкой. */
function stateAfter(err: RepoError): RepositoryCheck {
  if (err.reason === 'bad-key') return { state: 'expired', missingRights: [] };
  if (err.reason === 'limited' || err.reason === 'unreachable') return { state: 'unreachable', missingRights: [] };
  return { state: 'missing-rights', missingRights: ALL_RIGHTS };
}

const refusalOf = (err: RepoError): string =>
  err.reason === 'bad-key' ? 'bad-key' : err.reason === 'limited' || err.reason === 'unreachable' ? 'unreachable' : 'not-found';

export function createRepositoryRoute(whoAmI: WhoAmI, deps: RepositoryDeps): (req: IncomingMessage, res: ServerResponse, method: string) => Promise<void> {
  const now = deps.now ?? Date.now;
  const limit = new RateLimiter(RULES.repository, now);
  let checking = 0;

  const json = (v: RepositoryView | null) => {
    const training = deps.server.training;
    if (v === null) {
      const state = checking > 0 ? 'checking' : 'none';
      return { state, kind: null, owner: null, name: null, missingRights: [], keyLast4: null, keyExpiresAt: null, keyExpiresSoon: false, oldKind: false, public: false, training };
    }
    const left = v.keyExpiresAt === null ? Infinity : v.keyExpiresAt.getTime() - now();
    const state = checking > 0 ? 'checking' : !v.readable ? 'reconnect' : left <= 0 ? 'expired' : v.state;
    return {
      state,
      kind: v.kind,
      owner: v.owner,
      name: v.name,
      missingRights: v.missingRights,
      keyLast4: v.keyLast4,
      keyExpiresAt: v.keyExpiresAt?.toISOString() ?? null,
      keyExpiresSoon: left > 0 && left <= EXPIRES_SOON_MS,
      oldKind: v.oldKind,
      public: v.public,
      training,
    };
  };

  async function check(owner: string, name: string, token: string): Promise<KeyFacts> {
    checking += 1;
    try {
      return await checkKey(createRepoApi(deps.server, { owner, name, token }));
    } finally {
      checking -= 1;
    }
  }

  return async (req, res, method) => {
    const head = method === 'HEAD';
    const user = await whoAmI(req);
    if (!user) return sendJson(res, 401, { error: 'not-signed-in' });
    if (!canOpenSystem(user)) return sendJson(res, 404, { error: 'not-found' });
    const actor = { id: user.id, email: user.email ?? user.id };
    if (method === 'GET' || head) return sendJson(res, 200, json(await deps.repository.view(actor)));
    if (method !== 'PUT' && method !== 'DELETE') return sendJson(res, 405, { error: 'method' }, { Allow: 'GET, HEAD, PUT, DELETE' });

    const input = await readJson(req);
    if (method === 'DELETE') {
      if (!(await deps.repository.remove(actor).catch(seamThrown))) throw new HttpError(404, { error: 'not-found' });
      return sendJson(res, 200, json(null));
    }

    const owner = str(input['owner']).trim();
    const name = str(input['name']).trim();
    const key = str(input['key']).trim();
    if (!OWNER_RE.test(owner) || !NAME_RE.test(name) || name === '.' || name === '..') throw new HttpError(400, { error: 'bad-repository' });
    if (key !== '' && !KEY_RE.test(key)) throw new HttpError(400, { error: 'bad-key' });
    if (!limit.take(user.id)) throw new HttpError(429, { error: 'too-many' });

    if (key === '') {
      // Без ключа — проверить прежний ещё раз; к другому репозиторию он сам не переходит.
      const access = await deps.repository.access(true);
      if (!access.ok) throw new HttpError(409, { error: access.error === 'reconnect' ? 'reconnect' : 'key-required' });
      const { owner: o, name: n, token, stamp } = access.value;
      if (`${o}/${n}`.toLowerCase() !== `${owner}/${name}`.toLowerCase()) throw new HttpError(409, { error: 'key-required' });
      try {
        await deps.repository.noteCheck(stamp, await check(o, n, token));
      } catch (err) {
        if (!(err instanceof RepoError)) throw err;
        await deps.repository.noteCheck(stamp, stateAfter(err));
      }
      return sendJson(res, 200, json(await deps.repository.view(actor)));
    }

    let facts: KeyFacts;
    try {
      facts = await check(owner, name, key);
    } catch (err) {
      if (!(err instanceof RepoError)) throw err;
      // Ничего не записано: прежнее подключение, если было, работает дальше.
      throw new HttpError(409, { error: refusalOf(err) });
    }
    if (!(await deps.repository.save(actor, { owner, name, key, ...facts }).catch(seamThrown))) throw new HttpError(404, { error: 'not-found' });
    return sendJson(res, 200, json(await deps.repository.view(actor)));
  };
}
