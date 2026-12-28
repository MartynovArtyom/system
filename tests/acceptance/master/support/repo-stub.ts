// Заглушка репозитория Системы для пути Мастера (карточка 7.2, #634): REST GitHub в объёме, нужном агенту Мастера.
// Вид ответов — https://docs.github.com/en/rest. Адрес, которого заглушка не знает, отвечает 501 и попадает в unknown:
// тест видит, что Система просит лишнее, а не молча получает 404.
// Как у настоящего: слияние с чужим хешем головы — 409, ключ без права — 403, журнал задачи — перенаправление на другой адрес.
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { hostForSystem } from '../../stage1/support/smtp';

export const OWNER = 'stub-owner';
export const REPO = 'stub-system';
export const MAIN = 'main';

type Files = ReadonlyMap<string, string>;
interface Commit {
  readonly sha: string;
  readonly tree: string;
  readonly parents: readonly string[];
  readonly message: string;
}
export type Conclusion = 'success' | 'failure';
interface Job {
  readonly id: number;
  readonly name: string;
  readonly conclusion: Conclusion;
  readonly log: string;
}
interface Run {
  readonly id: number;
  readonly sha: string;
  readonly branch: string;
  readonly jobs: readonly Job[];
}
interface Comment {
  readonly id: number;
  readonly body: string;
  readonly login: string;
}
interface Issue {
  readonly number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  readonly comments: Comment[];
  readonly pull?: { readonly head: string; readonly base: string; merged: string | null; draft: boolean };
}
export interface RepoCall {
  readonly method: string;
  /** Путь после /repos/<владелец>/<репозиторий>, со строкой запроса. */
  readonly path: string;
  readonly body: string;
}

export interface RepoStub {
  readonly origin: string;
  readonly calls: readonly RepoCall[];
  /** Запросы, которых заглушка не знает. */
  readonly unknown: readonly string[];
  /** Что пришло на адрес, куда перенаправлен журнал задачи: ключ туда уходить не должен. */
  readonly logRequests: ReadonlyArray<{ readonly authorization: string | null }>;
  filesOf(branch: string): Files;
  headOf(branch: string): string;
  branches(): string[];
  issue(n: number): Issue | undefined;
  issues(): readonly Issue[];
  /** Чужой комментарий под карточкой или PR. */
  comment(n: number, login: string, body: string): void;
  /** Проверки на голове ветки; журнал отдаётся по каждой задаче. */
  finishChecks(branch: string, jobs: ReadonlyArray<{ readonly name: string; readonly conclusion: Conclusion; readonly log?: string }>): void;
  /** Новая правка в ветке мимо агента. */
  push(branch: string, changes: Readonly<Record<string, string>>): string;
  /** Ключ отозван (401) или без права на запись (403); null — снова годен. */
  refuse(how: 'revoked' | 'read-only' | null): void;
  close(): Promise<void>;
}

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');
const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

/** Архив версии (tar.gz), как у GitHub: все пути лежат в одной папке. */
function tarball(files: Files, root: string): Buffer {
  const parts: Buffer[] = [];
  for (const [path, text] of files) {
    const body = Buffer.from(text, 'utf8');
    const name = `${root}/${path}`;
    if (Buffer.byteLength(name) > 99) throw new Error(`в заглушке слишком длинный путь: ${path}`);
    const head = Buffer.alloc(512);
    for (const [at, value] of [[0, name], [100, '0000644'], [108, '0000000'], [116, '0000000'], [124, body.length.toString(8).padStart(11, '0')], [136, '00000000000'], [148, '        '], [156, '0'], [257, 'ustar'], [263, '00']] as const) head.write(value, at);
    head.write(`${head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(head, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts).toString('utf8');
}

async function listen(server: Server, port = 0): Promise<string> {
  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  return `http://${hostForSystem()}:${(server.address() as AddressInfo).port}`;
}

export async function startRepoStub(key: string, start: Readonly<Record<string, string>>, port = 0): Promise<RepoStub> {
  const blobs = new Map<string, string>();
  const trees = new Map<string, Files>();
  const commits = new Map<string, Commit>();
  const refs = new Map<string, string>();
  const issues = new Map<number, Issue>();
  const runs: Run[] = [];
  const calls: RepoCall[] = [];
  const unknown: string[] = [];
  const logRequests: Array<{ authorization: string | null }> = [];
  let refused: 'revoked' | 'read-only' | null = null;
  let nextId = 1000;
  const id = (): number => (nextId += 1);

  const blob = (text: string): string => {
    const sha = sha1(`blob ${text}`);
    blobs.set(sha, text);
    return sha;
  };
  const tree = (files: Files): string => {
    const sha = sha1(`tree ${JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : 1)))}`);
    trees.set(sha, files);
    for (const text of files.values()) blob(text);
    return sha;
  };
  const commit = (treeSha: string, parents: readonly string[], message: string): Commit => {
    const c = { sha: sha1(`commit ${treeSha} ${parents.join()} ${message} ${randomUUID()}`), tree: treeSha, parents, message };
    commits.set(c.sha, c);
    return c;
  };
  refs.set(MAIN, commit(tree(new Map(Object.entries(start))), [], 'start').sha);

  /** Ветка, хеш целиком или его начало не короче семи знаков. */
  const resolveRef = (ref: string): Commit | undefined => {
    const name = ref.replace(/^refs\/heads\/|^heads\//, '');
    return commits.get(refs.get(name) ?? name) ?? (/^[0-9a-f]{7,40}$/.test(name) ? [...commits.values()].find((c) => c.sha.startsWith(name)) : undefined);
  };
  const filesAt = (c: Commit): Files => trees.get(c.tree) as Files;
  const history = (c: Commit | undefined): Commit[] => {
    const out: Commit[] = [];
    for (let at = c; at; at = commits.get(at.parents[0] ?? '')) out.push(at);
    return out;
  };
  const changed = (from: Files, to: Files) =>
    [...new Set([...from.keys(), ...to.keys()])]
      .filter((p) => from.get(p) !== to.get(p))
      .sort()
      .map((filename) => {
        const [was, now] = [from.get(filename), to.get(filename)];
        const lines = (t: string | undefined, sign: string) => (t === undefined ? [] : t.split('\n').map((l) => `${sign}${l}`));
        return {
          filename,
          sha: now === undefined ? null : blob(now),
          status: was === undefined ? 'added' : now === undefined ? 'removed' : 'modified',
          additions: lines(now, '+').length,
          deletions: lines(was, '-').length,
          changes: lines(now, '+').length + lines(was, '-').length,
          patch: ['@@', ...lines(was, '-'), ...lines(now, '+')].join('\n'),
        };
      });
  const baseOf = (a: Commit, b: Commit): Commit => {
    const seen = new Set(history(a).map((c) => c.sha));
    return history(b).find((c) => seen.has(c.sha)) ?? a;
  };
  const write = (branch: string, changes: ReadonlyMap<string, string | null>, message: string): Commit => {
    const head = resolveRef(branch) as Commit;
    const files = new Map(filesAt(head));
    for (const [p, text] of changes) if (text === null) files.delete(p);
    else files.set(p, text);
    const c = commit(tree(files), [head.sha], message);
    refs.set(branch, c.sha);
    return c;
  };

  const commitJson = (c: Commit) => ({ sha: c.sha, commit: { message: c.message, tree: { sha: c.tree } }, parents: c.parents.map((sha) => ({ sha })) });
  const commentJson = (c: Comment) => ({ id: c.id, body: c.body, user: { login: c.login, type: 'User' }, author_association: c.login === OWNER ? 'OWNER' : 'NONE', html_url: `https://github.com/${OWNER}/${REPO}/issues/comments/${c.id}` });
  const issueJson = (i: Issue) => ({
    number: i.number, title: i.title, body: i.body, state: i.state, user: { login: OWNER, type: 'User' }, author_association: 'OWNER', comments: i.comments.length,
    html_url: `https://github.com/${OWNER}/${REPO}/${i.pull ? 'pull' : 'issues'}/${i.number}`,
  });
  const pullJson = (i: Issue) => {
    const p = i.pull as NonNullable<Issue['pull']>;
    return {
      ...issueJson(i),
      draft: p.draft,
      merged: p.merged !== null,
      merge_commit_sha: p.merged,
      mergeable: true,
      mergeable_state: 'clean',
      head: { ref: p.head, sha: (resolveRef(p.head) as Commit).sha, repo: { full_name: `${OWNER}/${REPO}` } },
      base: { ref: p.base, sha: (resolveRef(p.base) as Commit).sha, repo: { full_name: `${OWNER}/${REPO}` } },
    };
  };
  const worst = (r: Run): Conclusion => (r.jobs.some((j) => j.conclusion === 'failure') ? 'failure' : 'success');
  const runJson = (r: Run) => ({ id: r.id, name: 'ci', path: '.github/workflows/ci.yml', head_sha: r.sha, head_branch: r.branch, event: 'pull_request', status: 'completed', conclusion: worst(r) });
  const jobJson = (r: Run, j: Job) => ({ id: j.id, run_id: r.id, name: j.name, head_sha: r.sha, status: 'completed', conclusion: j.conclusion });

  type Reply = { status: number; json?: unknown; location?: string; bytes?: Buffer };
  const ok = (json: unknown, status = 200): Reply => ({ status, json });
  const fail = (status: number, message: string): Reply => ({ status, json: { message, status: String(status) } });
  const missing = fail(404, 'Not Found');

  const logs = createServer((req, res) => {
    logRequests.push({ authorization: req.headers.authorization ?? null });
    const job = runs.flatMap((r) => r.jobs).find((j) => req.url === `/log/${j.id}`);
    res.writeHead(job ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8' }).end(job?.log ?? '');
  });
  const logOrigin = await listen(logs);

  function answer(method: string, path: string, query: URLSearchParams, raw: string): Reply | null {
    const body = (raw === '' ? {} : JSON.parse(raw)) as Record<string, unknown>;
    const text = (k: string): string => String(body[k] ?? '');
    const at = `${method} ${path}`;
    let m: RegExpExecArray | null;
    const is = (re: RegExp): boolean => (m = re.exec(at)) !== null;
    const arg = (n = 1): string => decodeURIComponent(m?.[n] ?? '');

    if (is(/^GET $/)) return ok({ full_name: `${OWNER}/${REPO}`, private: false, default_branch: MAIN, permissions: { pull: true, push: refused !== 'read-only', admin: false } });
    if (is(/^GET \/branches$/)) return ok([...refs].map(([name, sha]) => ({ name, commit: { sha } })));
    if (is(/^GET \/branches\/(.+)$/)) return refs.has(arg()) ? ok({ name: arg(), commit: commitJson(resolveRef(arg()) as Commit) }) : missing;

    // Данные Git: дерево, файл, коммит, ветка.
    if (is(/^GET \/git\/(?:ref|matching-refs)\/heads\/(.+)$/)) return refs.has(arg()) ? ok({ ref: `refs/heads/${arg()}`, object: { type: 'commit', sha: refs.get(arg()) } }) : missing;
    if (is(/^POST \/git\/refs$/)) {
      const name = text('ref').replace(/^refs\/heads\//, '');
      if (!commits.has(text('sha'))) return fail(422, 'Object does not exist');
      if (refs.has(name)) return fail(422, 'Reference already exists');
      refs.set(name, text('sha'));
      return ok({ ref: `refs/heads/${name}`, object: { type: 'commit', sha: text('sha') } }, 201);
    }
    if (is(/^PATCH \/git\/refs\/heads\/(.+)$/)) {
      const to = commits.get(text('sha'));
      if (!refs.has(arg()) || !to) return fail(422, 'Reference does not exist');
      if (!history(to).some((c) => c.sha === refs.get(arg()))) return fail(422, 'Update is not a fast forward');
      refs.set(arg(), to.sha);
      return ok({ ref: `refs/heads/${arg()}`, object: { type: 'commit', sha: to.sha } });
    }
    if (is(/^DELETE \/git\/refs\/heads\/(.+)$/)) return refs.delete(arg()) ? { status: 204 } : fail(422, 'Reference does not exist');
    if (is(/^GET \/git\/trees\/(.+)$/)) {
      const files = trees.get(arg()) ?? (resolveRef(arg()) ? filesAt(resolveRef(arg()) as Commit) : undefined);
      return files ? ok({ sha: arg(), truncated: false, tree: [...files].map(([p, t]) => ({ path: p, mode: '100644', type: 'blob', sha: blob(t), size: Buffer.byteLength(t) })) }) : missing;
    }
    if (is(/^POST \/git\/trees$/)) {
      const files = new Map(trees.get(text('base_tree')) ?? (resolveRef(text('base_tree')) ? filesAt(resolveRef(text('base_tree')) as Commit) : []));
      for (const e of body['tree'] as Array<{ path: string; content?: string; sha?: string | null }>) {
        const now = e.content ?? (e.sha ? blobs.get(e.sha) : undefined);
        if (e.sha === null) files.delete(e.path);
        else if (now === undefined) return fail(422, 'tree.sha is not a valid blob');
        else files.set(e.path, now);
      }
      return ok({ sha: tree(files) }, 201);
    }
    if (is(/^GET \/git\/blobs\/(\w+)$/)) return blobs.has(arg()) ? ok({ sha: arg(), encoding: 'base64', content: b64(blobs.get(arg()) as string) }) : missing;
    if (is(/^POST \/git\/blobs$/)) return ok({ sha: blob(body['encoding'] === 'base64' ? Buffer.from(text('content'), 'base64').toString('utf8') : text('content')) }, 201);
    if (is(/^GET \/git\/commits\/(\w+)$/)) {
      const c = commits.get(arg());
      return c ? ok({ sha: c.sha, message: c.message, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }) : missing;
    }
    if (is(/^POST \/git\/commits$/)) {
      if (!trees.has(text('tree'))) return fail(422, 'Tree SHA does not exist');
      const c = commit(text('tree'), body['parents'] as string[], text('message'));
      return ok({ sha: c.sha, message: c.message, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })) }, 201);
    }

    // Файлы, история, сравнение.
    if (is(/^GET \/tarball\/(.+)$/)) {
      const c = resolveRef(arg());
      return c ? { status: 200, bytes: tarball(filesAt(c), `${OWNER}-${REPO}-${c.sha.slice(0, 7)}`) } : missing;
    }
    if (is(/^GET \/contents\/?(.*)$/)) {
      const c = resolveRef(query.get('ref') ?? MAIN);
      if (!c) return missing;
      const files = filesAt(c);
      const file = files.get(arg());
      if (file !== undefined) return ok({ type: 'file', path: arg(), name: arg().split('/').at(-1), sha: blob(file), size: Buffer.byteLength(file), encoding: 'base64', content: b64(file) });
      const dir = arg() === '' ? '' : `${arg()}/`;
      const inside = [...files.keys()].filter((p) => p.startsWith(dir)).map((p) => p.slice(dir.length).split('/'));
      if (inside.length === 0) return missing;
      return ok([...new Map(inside.map((p) => [p[0] as string, p.length > 1 ? 'dir' : 'file']))].map(([name, type]) => ({ type, name, path: `${dir}${name}` })));
    }
    if (is(/^(PUT|DELETE) \/contents\/(.+)$/)) {
      const branch = text('branch') || MAIN;
      const head = resolveRef(branch);
      if (!head || !refs.has(branch)) return fail(404, `Branch ${branch} not found`);
      const was = filesAt(head).get(arg(2));
      if (was !== undefined && body['sha'] !== blob(was)) return fail(409, `${arg(2)} does not match`);
      const now = arg(1) === 'PUT' ? Buffer.from(text('content'), 'base64').toString('utf8') : null;
      const c = write(branch, new Map([[arg(2), now]]), text('message'));
      return ok({ content: now === null ? null : { path: arg(2), sha: blob(now) }, commit: { sha: c.sha } }, was === undefined ? 201 : 200);
    }
    if (is(/^GET \/commits$/)) return ok(history(resolveRef(query.get('sha') ?? MAIN)).map(commitJson));
    if (is(/^GET \/commits\/([^/]+)$/)) {
      const c = resolveRef(arg());
      if (!c) return missing;
      const parent = commits.get(c.parents[0] ?? '');
      return ok({ ...commitJson(c), files: changed(parent ? filesAt(parent) : new Map(), filesAt(c)) });
    }
    if (is(/^GET \/commits\/([^/]+)\/status$/)) return resolveRef(arg()) ? ok({ state: 'success', statuses: [], total_count: 0 }) : missing;
    if (is(/^GET \/compare\/(.+?)\.\.\.(.+)$/)) {
      const [a, b] = [resolveRef(arg(1)), resolveRef(arg(2))];
      if (!a || !b) return missing;
      const base = baseOf(a, b);
      const ahead = history(b).slice(0, history(b).findIndex((c) => c.sha === base.sha));
      return ok({ status: 'ahead', ahead_by: ahead.length, merge_base_commit: commitJson(base), commits: ahead.reverse().map(commitJson), files: changed(filesAt(base), filesAt(b)) });
    }

    // Карточки, PR, комментарии.
    if (is(/^POST \/issues$/) || is(/^POST \/pulls$/)) {
      // Пустое тело — так проверяют право, ничего не создавая.
      if (text('title') === '') return fail(422, 'Validation Failed');
      const pull = path === '/pulls' ? { head: text('head').replace(`${OWNER}:`, ''), base: text('base'), merged: null, draft: body['draft'] === true } : undefined;
      if (pull && (!refs.has(pull.head) || !refs.has(pull.base))) return fail(422, 'Validation Failed');
      const i: Issue = { number: issues.size + 1, title: text('title'), body: text('body'), state: 'open', comments: [], ...(pull ? { pull } : {}) };
      issues.set(i.number, i);
      return ok(pull ? pullJson(i) : issueJson(i), 201);
    }
    if (is(/^GET \/issues$/)) return ok([...issues.values()].map(issueJson));
    if (is(/^GET \/pulls$/)) return ok([...issues.values()].filter((i) => i.pull && (query.get('state') === 'all' || i.state === (query.get('state') ?? 'open'))).map(pullJson));
    if (is(/^(GET|PATCH|POST|PUT) \/(issues|pulls)\/(\d+)(\/[a-z]+)?$/)) {
      const i = issues.get(Number(arg(3)));
      if (!i || (arg(2) === 'pulls' && !i.pull)) return missing;
      const json = (x: Issue) => (arg(2) === 'pulls' ? pullJson(x) : issueJson(x));
      const what = `${arg(1)}${arg(4)}`;
      if (what === 'GET') return ok(json(i));
      if (what === 'PATCH') {
        if (body['title'] !== undefined) i.title = text('title');
        if (body['body'] !== undefined) i.body = text('body');
        if (body['state'] === 'open' || body['state'] === 'closed') i.state = body['state'];
        return ok(json(i));
      }
      if (what === 'GET/comments') return ok(arg(2) === 'pulls' ? [] : i.comments.map(commentJson));
      if (what === 'POST/comments' && arg(2) === 'issues') {
        i.comments.push({ id: id(), body: text('body'), login: OWNER });
        return ok(commentJson(i.comments.at(-1) as Comment), 201);
      }
      if (what === 'GET/reviews') return ok([]);
      if (i.pull && what === 'GET/files') {
        const [head, base] = [resolveRef(i.pull.head) as Commit, resolveRef(i.pull.base) as Commit];
        return ok(changed(filesAt(baseOf(base, head)), filesAt(head)));
      }
      if (i.pull && what === 'PUT/merge') {
        const head = resolveRef(i.pull.head) as Commit;
        const base = resolveRef(i.pull.base) as Commit;
        if (i.state !== 'open') return fail(405, 'Pull Request is not mergeable');
        if (body['sha'] !== undefined && body['sha'] !== head.sha) return fail(409, 'Head branch was modified. Review and try the merge again.');
        const from = filesAt(baseOf(base, head));
        const into = write(i.pull.base, new Map(changed(from, filesAt(head)).map((f) => [f.filename, filesAt(head).get(f.filename) ?? null])), text('commit_title') || i.title);
        i.pull.merged = into.sha;
        i.state = 'closed';
        return ok({ sha: into.sha, merged: true, message: 'Pull Request successfully merged' });
      }
      return null;
    }

    // Проверки: у ключа с точными правами права Checks нет, итог берут из Actions.
    if (/^GET \/commits\/[^/]+\/check-(runs|suites)$/.test(at)) return fail(403, 'Resource not accessible by personal access token');
    if (is(/^GET \/actions\/(?:workflows\/[^/]+\/)?runs$/)) {
      const [sha, branch] = [query.get('head_sha'), query.get('branch')];
      const found = runs.filter((r) => (sha === null || r.sha === sha) && (branch === null || r.branch === branch)).reverse();
      return ok({ total_count: found.length, workflow_runs: found.map(runJson) });
    }
    if (is(/^GET \/actions\/runs\/(\d+)$/)) {
      const r = runs.find((x) => x.id === Number(arg()));
      return r ? ok(runJson(r)) : missing;
    }
    if (is(/^GET \/actions\/runs\/(\d+)\/jobs$/)) {
      const r = runs.find((x) => x.id === Number(arg()));
      return r ? ok({ total_count: r.jobs.length, jobs: r.jobs.map((j) => jobJson(r, j)) }) : missing;
    }
    if (is(/^GET \/actions\/jobs\/(\d+)\/logs$/)) return runs.some((r) => r.jobs.some((j) => j.id === Number(arg()))) ? { status: 302, location: `${logOrigin}/log/${arg()}` } : missing;
    if (is(/^POST \/actions\/runs\/(\d+)\/rerun-failed-jobs$/)) return runs.some((r) => r.id === Number(arg())) ? ok({}, 201) : missing;
    return null;
  }

  const prefix = `/repos/${OWNER}/${REPO}`;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://stub');
      const method = req.method ?? 'GET';
      const raw = await bodyOf(req);
      const send = (r: Reply): void => {
        res.writeHead(r.status, { 'content-type': r.bytes ? 'application/x-gzip' : 'application/json; charset=utf-8', ...(r.location ? { location: r.location } : {}) });
        res.end(r.bytes ?? (r.json === undefined ? undefined : JSON.stringify(r.json)));
      };
      if (!new RegExp(`^(Bearer|token) ${key}$`).test(req.headers.authorization ?? '') || refused === 'revoked') return send(fail(401, 'Bad credentials'));
      if (method === 'GET' && url.pathname === '/user') return send(ok({ login: OWNER, type: 'User' }));
      const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : null;
      if (method === 'GET' && url.pathname === '/search/code') {
        const words = (url.searchParams.get('q') ?? '').split(/\s+/).filter((w) => w !== '' && !/^\w+:/.test(w)).map((w) => w.replaceAll('"', ''));
        const items = [...filesAt(resolveRef(MAIN) as Commit)].filter(([, t]) => words.every((w) => t.includes(w))).map(([p, t]) => ({ path: p, name: p.split('/').at(-1), sha: blob(t) }));
        return send(ok({ total_count: items.length, incomplete_results: false, items }));
      }
      calls.push({ method, path: `${path ?? url.pathname}${url.search}`, body: raw });
      if (path === null) return send(missing);
      if (refused === 'read-only' && method !== 'GET') return send(fail(403, 'Resource not accessible by personal access token'));
      const r = answer(method, path, url.searchParams, raw);
      if (r === null) unknown.push(`${method} ${path}`);
      send(r ?? fail(501, `заглушка не знает: ${method} ${path}`));
    })().catch((err: unknown) => {
      unknown.push(`${req.method} ${req.url}: ${String(err)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  const origin = await listen(server, port);

  const need = (branch: string): Commit => {
    const c = refs.has(branch) ? resolveRef(branch) : undefined;
    if (!c) throw new Error(`в заглушке нет ветки ${branch}`);
    return c;
  };
  return {
    origin,
    calls,
    unknown,
    logRequests,
    filesOf: (branch) => filesAt(need(branch)),
    headOf: (branch) => need(branch).sha,
    branches: () => [...refs.keys()],
    issue: (n) => issues.get(n),
    issues: () => [...issues.values()],
    comment: (n, login, body) => {
      const i = issues.get(n);
      if (!i) throw new Error(`в заглушке нет карточки ${n}`);
      i.comments.push({ id: id(), body, login });
    },
    finishChecks: (branch, jobs) => {
      runs.push({ id: id(), sha: need(branch).sha, branch, jobs: jobs.map((j) => ({ id: id(), name: j.name, conclusion: j.conclusion, log: j.log ?? '' })) });
    },
    push: (branch, changes) => {
      need(branch);
      return write(branch, new Map(Object.entries(changes)), 'правка мимо агента').sha;
    },
    refuse: (how) => {
      refused = how;
    },
    close: async () => {
      for (const s of [server, logs]) {
        s.closeAllConnections();
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    },
  };
}
