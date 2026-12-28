// Поддельный GitHub для модульных тестов сторожа. Ответы строятся по образцу записанных ответов
// настоящего API (ops/watcher/test/recorded/): те же поля и вложенность, лишние поля опущены.
import type { GhCheckRun, GhRun, KV, Mailer } from '../worker.js';

export const REPO = 'MartynovArtyom/system';
const API = `https://api.github.com/repos/${REPO}`;
export const SITE = 'https://site.example';

export interface FileChange {
  filename: string;
  status: 'added' | 'modified' | 'removed' | 'renamed';
  sha: string | null;
  /** Прежнее имя при переименовании (как previous_filename у GitHub). */
  previous_filename?: string;
}

interface Commit {
  sha: string;
  parents: string[];
  date: string;
  message: string;
  files: FileChange[];
}

interface Pull {
  number: number;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string; ref: string; repo?: { full_name: string } | null };
  base: { ref: string };
  state?: string;
  user?: { id: number; type: string };
}

interface Job {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

let counter = 0;
/** Детерминированный «хеш»: 40 строчных hex. */
export function fakeSha(seed: string): string {
  let h = 2166136261;
  const s = `${seed}#${counter++}`;
  let out = '';
  for (let round = 0; out.length < 40; round++) {
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i) ^ round, 16777619) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, 40);
}

/** Чистый хеш строки → 40 hex (для деревьев .github/: одно содержимое — один хеш). */
export function pureSha(text: string): string {
  let out = '';
  for (let round = 0; out.length < 40; round++) {
    let h = 2166136261 ^ round;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, 40);
}

const iso = (t: number): string => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

export class MemoryKV implements KV {
  data = new Map<string, string>();
  puts = 0;
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.puts++;
    this.data.set(key, value);
  }
}

export class MemoryMail implements Mailer {
  sent: { from: string; to: string; subject: string; text: string }[] = [];
  /** Адреса, на которые почта сейчас не уходит. */
  down = new Set<string>();
  async send(m: { from: string; to: string; subject: string; text: string }): Promise<unknown> {
    if (this.down.has(m.to)) throw new Error('почта недоступна');
    this.sent.push(m);
    return { messageId: String(this.sent.length) };
  }
}

export interface MergeOptions {
  files?: FileChange[];
  /** Итог задач ревью в запуске review.yml (по умолчанию review: success). */
  reviews?: Record<string, string>;
  /** База PR в pull_requests запусков CI, ревью и слияния (по умолчанию main). */
  runPrBase?: string;
  /** base.sha в pull_requests этих запусков (по умолчанию голова main в момент PR = родитель правки). */
  runPrBaseSha?: string;
  /** pull_requests запусков целиком (перекрывает runPrBase и runPrBaseSha). */
  runPrs?: GhRun['pull_requests'];
  /** head_sha запуска merge.yml (по умолчанию — голова PR, как у GitHub на pull_request_target). */
  mergeRunHeadSha?: string;
  /** Журнал merge.yml целиком (по умолчанию — верная строка ROBOT-MERGED). */
  mergeLog?: (x: { pr: number; head: string; base: string; main: string }) => string;
  /** Задачи запуска CI (ci.yml на pull_request) и их итог (по умолчанию ci: success). */
  checks?: Record<string, string>;
  /** Откуда запуск ревью: путь в API (по умолчанию из main). */
  reviewPath?: string;
  /** Откуда запуск слияния. null — слил не робот. */
  mergePath?: string | null;
  /** Итог запуска merge.yml. */
  mergeConclusion?: string;
  /** Лишние запуски на голове PR (например, из чужого файла). */
  extraRuns?: Partial<GhRun>[];
  /** Смена базы PR в ленте событий (base_ref_changed). */
  baseChanged?: boolean;
  /** PR открыло и слило приложение: ревью и merge.yml нет (карточка 0.34). branch — по умолчанию master/task-N. */
  app?: { openedBy?: { id: number; type: string }; mergedBy?: { id: number; type: string }; branch?: string; fork?: boolean };
  /** Запуска CI нет вовсе; ещё идёт; закончился после слияния. */
  ci?: 'none' | 'running' | 'late';
  /** Слияние двумя родителями, а не squash. */
  twoParents?: boolean;
  /** Запуски ревью и слияния созданы раньше коммита родителя (на столько мс). */
  targetRunsBeforeParentMs?: number;
}

export class World {
  now = Date.parse('2026-12-12T09:00:00Z');
  commits = new Map<string, Commit>();
  head: string;
  root: string;
  pulls: Pull[] = [];
  runs: GhRun[] = [];
  checks = new Map<string, (GhCheckRun & { id: number })[]>();
  jobs = new Map<number, Job[]>();
  logs = new Map<number, string>();
  branches = new Map<string, string>();
  issues: { number: number; title: string; body: string; state: string }[] = [];
  /** Файлы в начальной правке. */
  baseFiles = new Map<string, string>();
  health: { status: number; body: unknown } | 'down' = { status: 200, body: { status: 'ok', version: '' } };
  calls: string[] = [];
  /** Ответ compare main...<голова ветки>: файлы с текстом правки. По умолчанию — пусто. */
  compares = new Map<string, { filename: string; status: string; patch?: string }[]>();
  /** Лента событий PR (/issues/<n>/events). */
  events = new Map<number, { event: string; created_at: string; actor?: { id: number; type: string } }[]>();
  private nextId = 1000;
  private nextPr = 1;

  constructor() {
    this.root = fakeSha('root');
    this.baseFiles.set('.github/workflows/merge.yml', fakeSha('merge.yml v1'));
    this.baseFiles.set('.github/workflows/review.yml', fakeSha('review.yml v1'));
    this.baseFiles.set('.github/workflows/ci.yml', fakeSha('ci.yml v1'));
    this.baseFiles.set('.github/robot-protected.json', fakeSha('protected v1'));
    this.commits.set(this.root, { sha: this.root, parents: [], date: iso(this.now), message: 'начало', files: [] });
    this.head = this.root;
  }

  tick(ms: number): void {
    this.now += ms;
  }

  protectedListText = JSON.stringify({
    version: 1,
    paths: ['.github/', 'ops/watcher/', 'ops/server/', 'vitest.config.ts', 'tests/support/', '**/tsconfig*.json'],
  });

  /** Содержимое файла на правке: идём по первому родителю до последней правки файла. */
  fileAt(sha: string, path: string): string | null {
    let at: string | undefined = sha;
    while (at) {
      const c = this.commits.get(at);
      if (!c) return null;
      const f = c.files.find((x) => x.filename === path);
      if (f) return f.status === 'removed' ? null : f.sha;
      if (c.parents.length === 0) return this.baseFiles.get(path) ?? null;
      at = c.parents[0];
    }
    return null;
  }

  /** Дерево .github/ на правке: хеш от всех файлов .github/ на ней. null — папки нет. */
  githubTree(sha: string): string | null {
    const paths = new Set<string>([...this.baseFiles.keys()]);
    for (const c of this.commits.values()) for (const f of c.files) paths.add(f.filename);
    const parts = [...paths]
      .filter((p) => p.startsWith('.github/'))
      .sort()
      .map((p) => `${p}=${this.fileAt(sha, p) ?? ''}`)
      .filter((x) => !x.endsWith('='));
    return parts.length ? pureSha(parts.join('\n')) : null;
  }

  private addCommit(parents: string[], files: FileChange[], message: string): string {
    const sha = fakeSha(message);
    this.commits.set(sha, { sha, parents, date: iso(this.now), message, files });
    return sha;
  }

  /** Прямой push в main. */
  push(files: FileChange[] = [{ filename: 'apps/server/src/app.ts', status: 'modified', sha: fakeSha('app') }]): string {
    this.tick(60_000);
    this.head = this.addCommit([this.head], files, 'прямой push');
    return this.head;
  }

  run(partial: Partial<GhRun>): GhRun {
    const id = this.nextId++;
    const r: GhRun = {
      id,
      path: '.github/workflows/ci.yml@main',
      event: 'push',
      head_branch: 'main',
      head_sha: this.head,
      status: 'completed',
      conclusion: 'success',
      created_at: iso(this.now),
      updated_at: iso(this.now + 60_000),
      run_started_at: iso(this.now),
      html_url: `https://github.com/${REPO}/actions/runs/${id}`,
      check_suite_id: id * 10,
      pull_requests: [],
      ...partial,
    };
    this.runs.push(r);
    return r;
  }

  private check(headSha: string, run: GhRun, name: string, conclusion: string): void {
    const list = this.checks.get(headSha) ?? [];
    list.push({
      id: this.nextId++,
      name,
      status: 'completed',
      conclusion,
      started_at: run.run_started_at ?? run.created_at,
      completed_at: run.updated_at,
      app: { slug: 'github-actions' },
      check_suite: { id: run.check_suite_id ?? 0 },
    });
    this.checks.set(headSha, list);
  }

  /** PR, проверенный и слитый (по умолчанию — роботом по всем правилам). Возвращает хеш правки main. */
  merge(opts: MergeOptions = {}): string {
    const n = this.nextPr++;
    const files = opts.files ?? [{ filename: `apps/server/src/f${n}.ts`, status: 'added', sha: fakeSha(`f${n}`) }];
    const branch = opts.app ? (opts.app.branch ?? `master/task-${n}`) : `claude/task-${n}`;
    this.tick(60_000);
    const headSha = fakeSha(`pr${n} head`);
    this.commits.set(headSha, { sha: headSha, parents: [this.head], date: iso(this.now), message: `pr ${n}`, files });
    this.branches.set(branch, headSha);

    const prBase = opts.runPrBase ?? 'main';
    const pr = opts.runPrs ?? [{ number: n, base: { ref: prBase, sha: opts.runPrBaseSha ?? this.head } }];
    const checks = opts.checks ?? { ci: 'success' };
    // CI на pull_request (файл из PR): задачи запуска на голове PR.
    this.tick(30_000);
    const ci = this.run({
      path: `.github/workflows/ci.yml@refs/pull/${n}/merge`,
      event: 'pull_request',
      head_branch: branch,
      head_sha: headSha,
      pull_requests: pr,
      display_title: `PR ${n}`,
      updated_at: iso(this.now + 120_000),
    });
    this.jobs.set(
      ci.id,
      Object.entries(checks).map(([name, c]) => ({ id: this.nextId++, name, status: 'completed', conclusion: c })),
    );
    for (const [name, concl] of Object.entries(checks)) this.check(headSha, ci, name, concl);
    // Ревью на pull_request_target (файл из main): источник — голова main в момент события.
    // Ревью на pull_request_target: файл из базы PR, path без @ref, head_sha = голова PR (живой запуск 12.12).
    const early = opts.targetRunsBeforeParentMs ?? 0;
    const parentDate = Date.parse(this.commits.get(this.head)?.date ?? iso(this.now));
    const review = opts.app ? null : this.run({
      path: opts.reviewPath ?? '.github/workflows/review.yml',
      event: 'pull_request_target',
      head_branch: branch,
      head_sha: headSha,
      ...(early ? { created_at: iso(parentDate - early) } : {}),
      pull_requests: pr,
      display_title: `review PR #${n} @ ${headSha}`,
      updated_at: iso(this.now + 180_000),
    });
    const reviews = opts.reviews ?? { review: 'success' };
    if (review) this.jobs.set(review.id, [
      { id: this.nextId++, name: 'classify', status: 'completed', conclusion: 'success' },
      ...Object.entries(reviews).map(([name, c]) => ({ id: this.nextId++, name, status: 'completed', conclusion: c })),
    ]);
    if (opts.ci === 'none') this.runs = this.runs.filter((r) => r.id !== ci.id);
    if (opts.ci === 'running') Object.assign(ci, { status: 'in_progress', conclusion: null });
    if (opts.ci === 'late') ci.updated_at = iso(this.now + 3_600_000);
    for (const extra of opts.extraRuns ?? []) this.run({ head_sha: headSha, head_branch: branch, ...extra });
    if (opts.baseChanged) {
      this.events.set(n, [
        { event: 'base_ref_changed', created_at: iso(this.now) },
        { event: 'base_ref_changed', created_at: iso(this.now + 1000) },
      ]);
    }

    this.tick(240_000);
    const mergeStart = this.now;
    this.tick(20_000);
    const parent = this.head;
    const sha = fakeSha(`squash pr${n}`);
    this.commits.set(sha, { sha, parents: opts.twoParents ? [parent, headSha] : [parent], date: iso(this.now), message: `PR (#${n})`, files });
    this.head = sha;
    const mergedAt = iso(this.now);
    const owner = { id: 13981931, type: 'User' };
    this.pulls.push({
      number: n,
      merged_at: mergedAt,
      merge_commit_sha: sha,
      head: { sha: headSha, ref: branch, ...(opts.app?.fork ? { repo: { full_name: 'other/system' } } : {}) },
      base: { ref: 'main' },
      user: opts.app?.openedBy ?? owner,
    });
    // У слияния роботом в ленте — github-actions[bot], как на живых PR.
    this.events.set(n, [...(this.events.get(n) ?? []), { event: 'merged', created_at: mergedAt, actor: opts.app ? (opts.app.mergedBy ?? owner) : { id: 41898282, type: 'Bot' } }]);
    if (opts.mergePath !== null && !opts.app) {
      const run = this.run({
        path: opts.mergePath ?? '.github/workflows/merge.yml',
        event: 'pull_request_target',
        head_branch: branch,
        head_sha: opts.mergeRunHeadSha ?? headSha,
        pull_requests: pr,
        display_title: `merge PR #${n} @ ${headSha}`,
        conclusion: opts.mergeConclusion ?? 'success',
        created_at: iso(early ? parentDate - early : mergeStart),
        run_started_at: iso(early ? parentDate - early : mergeStart),
        updated_at: iso(this.now + 10_000),
      });
      const jobId = this.nextId++;
      this.jobs.set(run.id, [{ id: jobId, name: 'merge', status: 'completed', conclusion: run.conclusion }]);
      const fields = { pr: n, head: headSha, base: parent, main: sha };
      const line = `ROBOT-MERGED pr=${n} head=${headSha} base=${parent} main=${sha}`;
      this.logs.set(
        jobId,
        opts.mergeLog
          ? opts.mergeLog(fields)
          : `2026-12-12T09:00:00.0000000Z ##[group]Run node .github/scripts/merge.mjs\n2026-12-12T09:00:01.1234567Z ${line}\n`,
      );
    }
    // run.pull_requests — живой список ОТКРЫТЫХ PR: после слияния этого PR в нём нет.
    for (const r of this.runs) {
      if (r.pull_requests?.some((p) => p.number === n)) r.pull_requests = r.pull_requests.filter((p) => p.number !== n);
    }
    this.tick(60_000);
    return sha;
  }

  // ---------- Ответы API ----------

  private json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  }

  private commitListItem(c: Commit): unknown {
    return {
      sha: c.sha,
      node_id: 'C_x',
      commit: { message: c.message, committer: { name: 'GitHub', email: 'noreply@github.com', date: c.date }, tree: { sha: fakeSha('tree') } },
      url: `${API}/commits/${c.sha}`,
      html_url: `https://github.com/${REPO}/commit/${c.sha}`,
      parents: c.parents.map((p) => ({ sha: p, url: `${API}/commits/${p}` })),
    };
  }

  private mainChain(): Commit[] {
    const out: Commit[] = [];
    let at: string | undefined = this.head;
    while (at) {
      const c = this.commits.get(at);
      if (!c) break;
      out.push(c);
      at = c.parents[0];
    }
    return out;
  }

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${input}`);
    if (input === `${SITE}/health`) {
      if (this.health === 'down') throw new TypeError('network');
      return this.json(this.health.body, this.health.status);
    }
    if (input.startsWith('https://logs.example/')) {
      const id = Number(input.split('/').pop());
      return new Response(this.logs.get(id) ?? '', { status: 200 });
    }
    if (!input.startsWith(API)) return new Response('нет такого адреса', { status: 599 });
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== 'Bearer test-token') return this.json({ message: 'Bad credentials' }, 401);
    const url = new URL(input);
    const p = url.pathname.slice(`/repos/${REPO}`.length);
    const q = url.searchParams;
    let m: RegExpMatchArray | null;

    if (method === 'POST' && p === '/issues') {
      const body = JSON.parse(String(init?.body)) as { title: string; body: string };
      const issue = { number: 100 + this.issues.length, title: body.title, body: body.body, state: 'open' };
      this.issues.push(issue);
      return this.json(issue, 201);
    }
    if ((m = p.match(/^\/issues\/(\d+)\/events$/))) {
      return this.json(this.events.get(Number(m[1])) ?? []);
    }
    if ((m = p.match(/^\/issues\/(\d+)$/))) {
      const issue = this.issues.find((i) => i.number === Number(m?.[1]));
      if (!issue) return this.json({ message: 'Not Found' }, 404);
      if (method === 'PATCH') issue.state = (JSON.parse(String(init?.body)) as { state: string }).state;
      return this.json(issue);
    }
    if (p === '/commits') {
      const chain = this.mainChain();
      const per = Number(q.get('per_page') ?? 30);
      const page = Number(q.get('page') ?? 1);
      const slice = chain.slice((page - 1) * per, page * per);
      const last = Math.max(1, Math.ceil(chain.length / per));
      const link = page < last ? `<${API}/commits?page=${page + 1}>; rel="next", <${API}/commits?page=${last}>; rel="last"` : '';
      return this.json(slice.map((c) => this.commitListItem(c)), 200, link ? { link } : {});
    }
    if ((m = p.match(/^\/commits\/([0-9a-f]{40})\/pulls$/))) {
      const sha = m[1];
      // Как у GitHub для коммита вне main: только открытые и слитые PR; закрытый несмёрженный не виден.
      return this.json(
        this.pulls
          .filter((x) => (x.merge_commit_sha === sha || x.head.sha === sha) && (x.merged_at !== null || x.state === 'open'))
          .map((x) => ({ ...x, state: x.state ?? 'closed', merged_by: undefined })),
      );
    }
    if (p === '/pulls' && q.get('state') === 'all' && q.get('head')) {
      const [owner, branch] = (q.get('head') ?? '').split(':');
      if (owner !== REPO.split('/')[0]) return this.json([]);
      return this.json(this.pulls.filter((x) => x.head.ref === branch).map((x) => ({ ...x, state: x.state ?? 'closed' })));
    }
    if ((m = p.match(/^\/commits\/([0-9a-f]{40})\/check-runs$/))) {
      const list = this.checks.get(m[1] ?? '') ?? [];
      return this.json({ total_count: list.length, check_runs: list });
    }
    if ((m = p.match(/^\/commits\/([0-9a-f]{40})$/))) {
      const c = this.commits.get(m[1] ?? '');
      if (!c) return this.json({ message: 'No commit found' }, 422);
      return this.json({ ...(this.commitListItem(c) as object), files: c.files.map((f) => ({ ...f, additions: 1, deletions: 0, changes: 1 })) });
    }
    if ((m = p.match(/^\/actions\/runs\/(\d+)\/jobs$/))) {
      const jobs = this.jobs.get(Number(m[1])) ?? [];
      return this.json({ total_count: jobs.length, jobs });
    }
    if ((m = p.match(/^\/actions\/jobs\/(\d+)\/logs$/))) {
      if (!this.logs.has(Number(m[1]))) return this.json({ message: 'Not Found' }, 404);
      return new Response(null, { status: 302, headers: { location: `https://logs.example/job/${m[1]}` } });
    }
    if (p === '/actions/runs') {
      let list = [...this.runs];
      if (q.get('head_sha')) list = list.filter((r) => r.head_sha === q.get('head_sha'));
      if (q.get('event')) list = list.filter((r) => r.event === q.get('event'));
      if (q.get('check_suite_id')) list = list.filter((r) => String(r.check_suite_id) === q.get('check_suite_id'));
      const created = q.get('created');
      if (created?.startsWith('>=')) list = list.filter((r) => Date.parse(r.created_at) >= Date.parse(created.slice(2)));
      list.sort((a, b) => b.id - a.id);
      const per = Number(q.get('per_page') ?? 30);
      const page = Number(q.get('page') ?? 1);
      return this.json({ total_count: list.length, workflow_runs: list.slice((page - 1) * per, page * per) });
    }
    if ((m = p.match(/^\/compare\/main\.\.\.([0-9a-f]{40})$/))) {
      return this.json({ status: 'ahead', files: this.compares.get(m[1] ?? '') ?? [] });
    }
    if (p === '/contents') {
      let ref = q.get('ref') ?? 'main';
      if (ref === 'main') ref = this.head;
      else if (this.branches.has(ref)) ref = this.branches.get(ref) ?? ref;
      if (!this.commits.has(ref)) return this.json({ message: 'No commit found for the ref' }, 404);
      const tree = this.githubTree(ref);
      const entries: unknown[] = [{ name: 'apps', path: 'apps', sha: fakeSha('apps'), type: 'dir' }];
      if (tree) entries.unshift({ name: '.github', path: '.github', sha: tree, type: 'dir' });
      return this.json(entries);
    }
    if ((m = p.match(/^\/actions\/workflows\/([^/]+)\/runs$/))) {
      const file = `.github/workflows/${m[1] ?? ''}`;
      let list = this.runs.filter((r) => r.path.split('@')[0] === file);
      if (q.get('event')) list = list.filter((r) => r.event === q.get('event'));
      const created = q.get('created') ?? '';
      if (created.includes('..')) {
        const [a, b] = created.split('..');
        list = list.filter((r) => Date.parse(r.created_at) >= Date.parse(a ?? '') && Date.parse(r.created_at) <= Date.parse(b ?? ''));
      }
      list.sort((x, y) => y.id - x.id);
      const per = Number(q.get('per_page') ?? 30);
      const page = Number(q.get('page') ?? 1);
      return this.json({ total_count: list.length, workflow_runs: list.slice((page - 1) * per, page * per) });
    }
    if ((m = p.match(/^\/contents\/(.+)$/))) {
      const path = decodeURIComponent(m[1] ?? '');
      let ref = q.get('ref') ?? 'main';
      if (ref === 'main') ref = this.head;
      else if (this.branches.has(ref)) ref = this.branches.get(ref) ?? ref;
      if (path === '.github/workflows') {
        const names = ['merge.yml', 'review.yml', 'ci.yml'];
        return this.json(
          names
            .map((n) => ({ name: n, path: `${path}/${n}`, sha: this.fileAt(ref, `${path}/${n}`), type: 'file' }))
            .filter((f) => f.sha !== null),
        );
      }
      const sha = this.fileAt(ref, path);
      if (sha === null) return this.json({ message: 'Not Found' }, 404);
      const content = path === '.github/robot-protected.json' ? btoa(this.protectedListText) : btoa('x');
      return this.json({ type: 'file', encoding: 'base64', path, sha, content });
    }
    return this.json({ message: `нет в подделке: ${method} ${p}` }, 501);
  };
}
