// Сторож Системы: Cloudflare Worker на бесплатном тарифе. Карточка 0.4, план разработки ред. 9 (раздел 3),
// стыки «сторож — сервер» и «робот — сторож» (ред. 2 и уточнения) из комментариев техлида в карточке #4.
//
// Раз в 5 минут (cron):
//  1. «Жив ли»: читает /health сайта. Два провала подряд — письмо. version сайта расходится с годным
//     хешем дольше 15 минут — письмо, повтор не чаще раза в сутки.
//  2. Запуски GitHub Actions во всех ветках: запуск из файла workflow, которого не было в main, —
//     письмо и issue «сменить ключ ревьюеров». Такие запуски запоминаются: они делают негодными
//     слияния, в окно которых попали.
//  3. Новые правки main по первому родителю, по порядку, порциями (лимит запуска: 50 обращений наружу
//     и 10 мс процессора). Курсор и очередь лежат в Workers KV. Каждая правка: годная, ждёт ручного
//     решения (manual-approved) или негодная (тревога в KV, письмо, issue «откатить»).
//     Годный полный хеш пишется в KV под ключом `approved`, пока нет тревоги и ручных ожиданий.
// GET /approved отдаёт годный хеш серверу.
//
// Весь код в одном файле: в Cloudflare он вставляется через окно редактора. deploy/worker.js —
// этот же файл без типов (см. DEPLOY.md и тест «deploy/worker.js собран из src»).

// ---------- Настройки и стыки ----------

/** Часть Workers KV, которой пользуется сторож. */
export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

/** Привязка отправки почты Cloudflare (send_email). */
export interface Mailer {
  send(message: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export interface Env {
  STATE: KV;
  MAIL?: Mailer;
  /** Ключ GitHub: fine-grained, только этот репозиторий. Секрет Cloudflare. */
  GITHUB_TOKEN: string;
  /** «владелец/репозиторий». */
  REPO: string;
  /** Полный хеш правки main, с которой сторож начинает. Она же первая годная версия. */
  START_SHA: string;
  /** Адрес сайта, например https://example.com. Пусто — «жив ли» выключен. */
  SITE_URL?: string;
  MAIL_FROM?: string;
  /** Получатели писем через запятую: проверенные адреса в Cloudflare. */
  MAIL_TO?: string;
  /** Имена обязательных проверок CI через запятую. По умолчанию «ci». */
  CI_CHECKS?: string;
}

export const MAIN = 'main';
export const MERGE_WORKFLOW = '.github/workflows/merge.yml';
export const REVIEW_WORKFLOW = '.github/workflows/review.yml';
export const PROTECTED_LIST = '.github/robot-protected.json';
export const CHECK_REVIEW = 'review';
export const CHECK_SECURITY = 'security-review';
export const CHECK_INDEPENDENT = 'independent-review';
/** Пути, которые робот не сливает никогда: годными они становятся только через manual-approved. */
export const MANUAL_ONLY = ['.github/', 'ops/watcher/', 'ops/server/'];

/** Бесплатный тариф Workers: 50 обращений наружу за запуск. Берём с запасом. */
export const SUBREQUEST_LIMIT = 47;
/** Обращения, которые держим для issue в конце запуска. */
const RESERVE = 3;
/**
 * Обращения на одну правку в обычном случае: правка, PR, запуски на голове PR, проверки CI, запуски merge.yml,
 * задачи и журнал merge.yml (2), задачи review.yml, дерево .github у источников запусков (до 2).
 */
export const PER_COMMIT = 11;
/** Обращения, оставляемые на просмотр запусков во всех ветках. */
const SCAN_MIN = 4;
const WALK_PER_PAGE = 50;
const WALK_MAX_PAGES = 8;
const RUNS_PER_PAGE = 50;
const HEALTH_MISMATCH_MS = 15 * 60_000;
const HEALTH_REMIND_MS = 24 * 3_600_000;
const FOREIGN_KEEP_MS = 30 * 24 * 3_600_000;
/** Если пуш головы PR неизвестен, ищем запуски ревью за столько до слияния. */
const REVIEW_LOOKBACK_MS = 14 * 24 * 3_600_000;
const SLACK_MS = 5_000;
/** Запас на задержку списка запусков GitHub. */
const LIST_LAG_MS = 60_000;
/** Запуск merge.yml, который «идёт» дольше этого, считаем зависшим и не ждём. */
const STUCK_MS = 3_600_000;
const SHA_RE = /^[0-9a-f]{40}$/;

export const KEY_STATE = 'state';
export const KEY_APPROVED = 'approved';
export const KEY_ALARM = 'alarm';
export const KEY_MANUAL = 'manual-approved';
/** Чужие запуски от PR, которые сами меняют .github/: не тревога, но список для независимого проверяющего. */
export const KEY_FOREIGN = 'foreign-runs';
const FOREIGN_KV_MAX = 200;

// ---------- Состояние в KV ----------

export interface QueueItem {
  sha: string;
  parents: string[];
}

export interface ForeignRunNote {
  id: number;
  created: string;
  file: string;
  ref: string;
}

export interface State {
  v: 1;
  /** Последняя разобранная правка main. */
  cursor: string;
  /** Найденные, ещё не разобранные правки main по первому родителю, от старых к новым. */
  queue: QueueItem[];
  /**
   * Деревья .github/ (tree sha), которым доверяем: у START_SHA и у годных и ручных правок main.
   * Запуск свой, только если дерево .github/ его источника — одно из них (правки PR #11, п. 1).
   */
  trustedTrees: string[];
  /** Список защищённых путей в main на курсоре (= у родителя следующей правки). */
  protectedList: string[];
  /** Последняя правка, которая годна (или ждёт ручного решения и годна при нём). */
  lastOk: string | null;
  /** Правки, которые ждут ручного решения (manual-approved). */
  pendingManual: string[];
  runsCursor: { created: string; id: number };
  /** Запуски из чужих файлов workflow (кроме мягких, см. KEY_FOREIGN): делают негодными слияния, в окно которых попали. */
  foreignRuns: ForeignRunNote[];
  health: { fails: number; mismatchSince: string | null; mismatchMailedAt: string | null };
}

export interface AlarmEntry {
  sha: string;
  reason: string;
  time: string;
  issue: number | null;
}

// ---------- Обращения к GitHub с учётом лимита ----------

export class BudgetExhausted extends Error {}
/** Нужных данных ещё нет (запуск merge.yml не закончился): правку разберём в следующий раз. */
export class Defer extends Error {}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`GitHub ${status} на ${path}`);
  }
}

export class Budget {
  used = 0;
  constructor(readonly limit: number) {}
  left(): number {
    return this.limit - this.used;
  }
  take(reserve: number): void {
    if (this.left() - 1 < reserve) throw new BudgetExhausted('лимит обращений запуска');
    this.used += 1;
  }
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHub {
  constructor(
    private readonly env: Env,
    private readonly fetchFn: FetchFn,
    readonly budget: Budget,
  ) {}

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'system-watcher',
    };
  }

  /** GET по пути внутри репозитория (`/commits?...`). 404 → null. */
  async get<T>(path: string): Promise<{ body: T; link: string | null } | null> {
    this.budget.take(RESERVE);
    const res = await this.fetchFn(`https://api.github.com/repos/${this.env.REPO}${path}`, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubError(res.status, path);
    return { body: (await res.json()) as T, link: res.headers.get('link') };
  }

  async mustGet<T>(path: string): Promise<{ body: T; link: string | null }> {
    const r = await this.get<T>(path);
    if (r === null) throw new GitHubError(404, path);
    return r;
  }

  /** Журнал задачи: GitHub отвечает переадресацией на файл; идём по ней без ключа. */
  async jobLog(jobId: number): Promise<string | null> {
    this.budget.take(RESERVE);
    const path = `/actions/jobs/${jobId}/logs`;
    const res = await this.fetchFn(`https://api.github.com/repos/${this.env.REPO}${path}`, {
      headers: this.headers(),
      redirect: 'manual',
    });
    if (res.status === 404 || res.status === 410) return null;
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      this.budget.take(RESERVE);
      const file = await this.fetchFn(location, { headers: { 'user-agent': 'system-watcher' } });
      if (!file.ok) throw new GitHubError(file.status, `${path} (файл)`);
      return file.text();
    }
    if (res.ok) return res.text();
    throw new GitHubError(res.status, path);
  }

  /** Запись (issue). Может брать обращения из запаса. */
  async send<T>(method: 'POST' | 'PATCH', path: string, data: unknown): Promise<T> {
    this.budget.take(0);
    const res = await this.fetchFn(`https://api.github.com/repos/${this.env.REPO}${path}`, {
      method,
      headers: { ...this.headers(), 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new GitHubError(res.status, path);
    return (await res.json()) as T;
  }
}

// ---------- Виды ответов GitHub (только нужные поля) ----------

export interface GhCommitListItem {
  sha: string;
  parents: { sha: string }[];
  commit: { committer: { date: string } | null; message: string };
}

export interface GhCommit extends GhCommitListItem {
  files?: { filename: string; status: string; sha: string | null; previous_filename?: string }[];
}

/** Элемент ответа /commits/{sha}/pulls. */
export interface GhPull {
  number: number;
  merged_at: string | null;
  merge_commit_sha: string | null;
  head: { sha: string };
  base: { ref: string };
}

export interface GhRun {
  id: number;
  path: string;
  event: string;
  head_branch: string | null;
  head_sha: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  run_started_at?: string;
  html_url: string;
  check_suite_id?: number;
  display_title?: string;
  pull_requests?: { number: number; base?: { ref: string } }[];
}

export interface GhCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  app: { slug: string } | null;
  check_suite?: { id: number } | null;
}

interface GhJob {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

interface GhContent {
  sha: string;
  content?: string;
}

// ---------- Мелкие помощники ----------

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : Number.NaN);
const short = (sha: string): string => sha.slice(0, 7);
const enc = encodeURIComponent;
const isoNoMs = (t: number): string => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** «.github/workflows/merge.yml@main» → путь файла и ссылка. */
export function splitRunPath(path: string): { file: string; ref: string } {
  const at = path.lastIndexOf('@');
  if (at < 0) return { file: path, ref: '' };
  return { file: path.slice(0, at), ref: path.slice(at + 1) };
}

export function isMainRef(ref: string): boolean {
  return ref === MAIN || ref === `refs/heads/${MAIN}`;
}

/** Запуск из файла `file` основной ветки на событии pull_request_target. */
export function isMainTargetRun(run: GhRun, file: string): boolean {
  const p = splitRunPath(run.path);
  return p.file === file && isMainRef(p.ref) && run.event === 'pull_request_target';
}

function hasNext(link: string | null): boolean {
  return link !== null && /rel="next"/.test(link);
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function runStart(r: GhRun): number {
  return ms(r.run_started_at ?? r.created_at);
}

function insideRun(r: GhRun, t: number): boolean {
  return runStart(r) - SLACK_MS <= t && t <= ms(r.updated_at) + SLACK_MS;
}

// ---------- Список защищённых путей (.github/robot-protected.json) ----------

/**
 * Совпадает ли путь с записью списка (стык «робот — сторож», п. 6). Запись с «/» на конце — папка
 * со всем содержимым. Иначе шаблон: `*` — любые знаки, кроме «/»; `**` + `/` в начале — любая глубина.
 */
export function matchProtected(path: string, entry: string): boolean {
  if (entry.endsWith('/')) return path.startsWith(entry);
  let rest = entry;
  let prefix = '^';
  if (rest.startsWith('**/')) {
    prefix = '^(?:.*/)?';
    rest = rest.slice(3);
  }
  const body = rest
    .split('*')
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`${prefix}${body}$`).test(path);
}

export function isProtected(path: string, entries: readonly string[]): boolean {
  return entries.some((e) => matchProtected(path, e));
}

/** Разбор файла списка. Нет файла или он испорчен — защищена только .github/. */
export function parseProtectedList(text: string | null): string[] {
  if (text !== null) {
    try {
      const data = JSON.parse(text) as { paths?: unknown };
      if (Array.isArray(data.paths) && data.paths.length > 0 && data.paths.every((p) => typeof p === 'string')) {
        return data.paths as string[];
      }
    } catch {
      // испорченный файл: ниже — самый строгий вариант
    }
  }
  return ['.github/'];
}

async function readProtectedAt(gh: GitHub, ref: string): Promise<string[]> {
  const r = await gh.get<GhContent>(`/contents/${PROTECTED_LIST}?ref=${ref}`);
  return parseProtectedList(r?.body.content ? decodeBase64Utf8(r.body.content) : null);
}

/** Хеши из ручного списка: только 40 строчных hex; прочее не считается. */
export function parseManualList(text: string | null): Set<string> {
  const out = new Set<string>();
  for (const tok of (text ?? '').split(/[\s,;"'[\]]+/)) if (SHA_RE.test(tok)) out.add(tok);
  return out;
}

// ---------- Письма и issue ----------

async function sendMail(env: Env, subject: string, text: string): Promise<void> {
  const to = (env.MAIL_TO ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!env.MAIL || !env.MAIL_FROM || to.length === 0) {
    console.warn(`письмо не отправлено (почта не настроена): ${subject}`);
    return;
  }
  for (const addr of to) {
    try {
      await env.MAIL.send({ from: env.MAIL_FROM, to: addr, subject: `[Сторож] ${subject}`, text });
    } catch (e) {
      console.error(`письмо не ушло на ${addr}: ${String(e)}`);
    }
  }
}

async function createIssue(gh: GitHub, title: string, body: string): Promise<number | null> {
  try {
    return (await gh.send<{ number: number }>('POST', '/issues', { title, body })).number;
  } catch (e) {
    console.error(`issue не создан: ${title}: ${String(e)}`);
    return null;
  }
}

// ---------- 1. «Жив ли» и совпадение версии ----------

export async function checkHealth(
  env: Env,
  fetchFn: FetchFn,
  budget: Budget,
  state: State,
  approved: string | null,
  now: number,
): Promise<void> {
  if (!env.SITE_URL) return;
  budget.take(RESERVE);
  const url = `${env.SITE_URL.replace(/\/+$/, '')}/health`;
  let version: string | null = null;
  try {
    const res = await fetchFn(url, { headers: { 'cache-control': 'no-cache', 'user-agent': 'system-watcher' } });
    if (res.ok) {
      const data = (await res.json()) as { status?: unknown; version?: unknown };
      if (data.status === 'ok' && typeof data.version === 'string') version = data.version;
    }
  } catch {
    version = null;
  }
  const h = state.health;
  if (version === null) {
    h.fails += 1;
    if (h.fails === 2) {
      await sendMail(env, 'сайт не отвечает', `Две проверки подряд (раз в 5 минут) ${url} не ответил «ok».`);
    }
    return;
  }
  h.fails = 0;
  if (approved === null || version === approved) {
    h.mismatchSince = null;
    h.mismatchMailedAt = null;
    return;
  }
  h.mismatchSince ??= isoNoMs(now);
  const long = now - ms(h.mismatchSince) >= HEALTH_MISMATCH_MS;
  const remind = h.mismatchMailedAt === null || now - ms(h.mismatchMailedAt) >= HEALTH_REMIND_MS;
  if (long && remind) {
    h.mismatchMailedAt = isoNoMs(now);
    await sendMail(
      env,
      'сервер не на годной версии',
      `С ${h.mismatchSince} сайт отдаёт версию ${version}, а годная — ${approved}.\n` +
        'Выкатка не прошла: причина в журнале systemd на сервере.',
    );
  }
}

// ---------- 2. Запуски во всех ветках ----------

/** Дерево .github/ (tree sha) на правке или ветке: строка «.github» в корневом списке. */
export async function githubTreeAt(gh: GitHub, ref: string, cache: Map<string, string | null>): Promise<string | null> {
  if (cache.has(ref)) return cache.get(ref) ?? null;
  const r = await gh.get<{ name: string; sha: string; type: string }[]>(`/contents?ref=${enc(ref)}`);
  const tree = (Array.isArray(r?.body) ? r.body : []).find((e) => e.name === '.github' && e.type === 'dir')?.sha ?? null;
  cache.set(ref, tree);
  return tree;
}

export interface ForeignRun {
  run: GhRun;
  file: string;
  ref: string;
  why: string;
  /** Мягкий: pull_request от PR, который сам меняет .github/ (решение техлида, п. 2) — в KV foreign-runs, не тревога. */
  soft: boolean;
}

export interface ForeignKvEntry {
  run: number;
  pr: number | null;
  file: string;
  time: string;
}

/**
 * Просматривает новые запуски с прошлого раза, от старых к новым. Запуск из файла основной ветки — свой.
 * Из другой ссылки — свой, только если дерево .github/ его источника — доверенное дерево main.
 * pull_request_target с базой не main — всегда тревога (правки PR #11, п. 2).
 */
export async function scanRuns(
  gh: GitHub,
  env: Env,
  state: State,
  alarm: AlarmEntry[],
  softOut: ForeignKvEntry[],
  trees: Map<string, string | null>,
  now: number,
): Promise<ForeignRun[]> {
  const q = `/actions/runs?per_page=${RUNS_PER_PAGE}&created=${enc(`>=${state.runsCursor.created}`)}`;
  const first = await gh.mustGet<{ total_count: number; workflow_runs: GhRun[] }>(`${q}&page=1`);
  const pages = Math.ceil(first.body.total_count / RUNS_PER_PAGE);
  // Новые идут первыми: начинаем с самой старой страницы, где есть непросмотренные; остальное — в следующие разы.
  let fresh: GhRun[] = [];
  let freshPage = 1;
  for (let page = pages; page >= 1 && fresh.length === 0; page--) {
    freshPage = page;
    const runs =
      page === 1
        ? first.body.workflow_runs
        : (await gh.mustGet<{ workflow_runs: GhRun[] }>(`${q}&page=${page}`)).body.workflow_runs;
    fresh = runs.filter((r) => r.id > state.runsCursor.id).sort((a, b) => a.id - b.id);
    if (page > 1 && gh.budget.left() < 2 + PER_COMMIT + RESERVE) break;
  }
  const foreign: ForeignRun[] = [];
  for (const run of fresh) {
    const { file, ref } = splitRunPath(run.path);
    if (file.startsWith('.github/workflows/') && !isMainRef(ref)) {
      // Просмотр запусков не съедает весь лимит: хотя бы одна правка main должна разобраться.
      if (gh.budget.left() < 1 + PER_COMMIT + RESERVE) break;
      if (run.event === 'pull_request_target') {
        // Файл берётся из базовой ветки PR, а база не main: такого быть не должно.
        foreign.push({ run, file, ref, why: `pull_request_target с базой ${ref}, не ${MAIN}`, soft: false });
        alarm.push({
          sha: run.head_sha,
          reason: `запуск ${run.id}: pull_request_target с базой ${ref}`,
          time: isoNoMs(now),
          issue: null,
        });
      } else {
        const tree = await githubTreeAt(gh, run.head_sha, trees);
        if (tree === null || !state.trustedTrees.includes(tree)) {
          const prs = run.pull_requests ?? [];
          const soft = run.event === 'pull_request' && prs.length > 0;
          foreign.push({ run, file, ref, why: tree === null ? 'нет .github/ у источника' : 'дерево .github/ не из main', soft });
          if (soft) softOut.push({ run: run.id, pr: prs[0]?.number ?? null, file, time: run.created_at });
        }
      }
    }
    // dynamic/... и прочее не из .github/workflows — запуски самого GitHub, не из файлов репозитория.
    state.runsCursor = { created: run.created_at, id: run.id };
  }
  if (freshPage <= 1 && (fresh.length === 0 || state.runsCursor.id === fresh.at(-1)?.id)) {
    // Всё просмотрено: окно чужих запусков закрыто до «сейчас» с запасом на задержку списка GitHub.
    state.runsCursor.created = isoNoMs(Math.max(ms(state.runsCursor.created), now - LIST_LAG_MS));
  }
  state.foreignRuns = state.foreignRuns.filter((f) => now - ms(f.created) < FOREIGN_KEEP_MS);
  const hard = foreign.filter((f) => !f.soft);
  for (const f of hard) state.foreignRuns.push({ id: f.run.id, created: f.run.created_at, file: f.file, ref: f.ref });
  if (hard.length > 0) {
    const text = [
      'Запуски GitHub Actions из файлов workflow не из main.',
      'Такой файл мог прочитать ключ ревьюеров (CLAUDE_CODE_OAUTH_TOKEN): ключ нужно сменить.',
      '',
      ...hard.map(
        (f) =>
          `- запуск ${f.run.id} (${f.run.event}, ветка ${f.run.head_branch ?? '?'}): ${f.file}@${f.ref} — ${f.why}; ${f.run.html_url}`,
      ),
      '',
      'Что делать: выполнить готовый текст «сменить ключ ревьюеров», затем закрыть этот issue.',
    ].join('\n');
    await createIssue(gh, `Сменить ключ ревьюеров: запуск из чужого файла workflow (${hard.length})`, text);
    await sendMail(env, 'сменить ключ ревьюеров', text);
  }
  return foreign;
}

// ---------- 3. Новые правки main ----------

/**
 * Дописывает в очередь новые правки main по первому родителю (от старых к новым).
 * false — правки, на которой остановились, больше нет в истории main по первому родителю.
 */
export async function discover(gh: GitHub, state: State): Promise<boolean> {
  const tail = state.queue.at(-1)?.sha ?? state.cursor;
  const seen = new Map<string, GhCommitListItem>();
  let head: string | null = null;
  let reached = false;
  for (let page = 1; page <= WALK_MAX_PAGES; page++) {
    const r = await gh.mustGet<GhCommitListItem[]>(`/commits?sha=${MAIN}&per_page=${WALK_PER_PAGE}&page=${page}`);
    head ??= r.body[0]?.sha ?? null;
    for (const c of r.body) {
      if (c.sha === tail) reached = true;
      seen.set(c.sha, c);
    }
    if (reached || !hasNext(r.link)) break;
  }
  if (head === null) return true;
  if (head === tail) return true;
  if (!reached) {
    if (seen.size >= WALK_PER_PAGE * WALK_MAX_PAGES) {
      throw new Error(`отставание больше ${WALK_PER_PAGE * WALK_MAX_PAGES} правок, разберу в следующий раз`);
    }
    return false;
  }
  // Цепочка по первому родителю от головы до курсора. Правки боковых веток в неё не входят.
  const chain: QueueItem[] = [];
  let at: string | undefined = head;
  while (at !== undefined && at !== tail) {
    const c = seen.get(at);
    if (!c) return false;
    chain.push({ sha: c.sha, parents: c.parents.map((p) => p.sha) });
    at = c.parents[0]?.sha;
  }
  if (at !== tail) return false;
  chain.reverse();
  state.queue.push(...chain);
  return true;
}

interface Ctx {
  env: Env;
  gh: GitHub;
  state: State;
  manual: Set<string>;
  now: number;
  /** Деревья .github/ по правкам и веткам, в пределах запуска. */
  trees: Map<string, string | null>;
}

export type Kind = 'good' | 'manual' | 'bad';

export interface Verdict {
  sha: string;
  kind: Kind;
  reasons: string[];
  protectedTouched: string[];
  /** Дерево .github/ этой правки, если она годная или ручная и меняла .github/. */
  newTrustedTree: string | null;
  /** Список защищённых путей после этой правки, если она его меняла. */
  newProtectedList: string[] | null;
  pr: number | null;
}

/** Запуск привязан к этому PR с базой main (правки PR #11, п. 3). */
export function runForPr(run: GhRun, pr: number): boolean {
  return (run.pull_requests ?? []).some((p) => p.number === pr && p.base?.ref === MAIN);
}

const LOG_TS = String.raw`(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z )?`;
const ROBOT_MERGED_RE = new RegExp(
  String.raw`^${LOG_TS}ROBOT-MERGED pr=(\d+) head=([0-9a-f]{40}) base=([0-9a-f]{40}) main=([0-9a-f]{40})\s*$`,
);
const ROBOT_MERGED_ANY = /ROBOT-MERGED/;

export interface RobotMerged {
  pr: number;
  head: string;
  base: string;
  main: string;
}

/**
 * Строка ROBOT-MERGED в журнале merge.yml (правки PR #11, п. 4): якорь в начале строки (после метки времени
 * журнала Actions), ровно одно упоминание на весь журнал запуска. Иначе — null.
 */
export function parseRobotMerged(log: string): RobotMerged | null {
  const lines = log.split(/\r?\n/).filter((l) => ROBOT_MERGED_ANY.test(l));
  if (lines.length !== 1) return null;
  const m = ROBOT_MERGED_RE.exec(lines[0] ?? '');
  if (!m) return null;
  return { pr: Number(m[1]), head: m[2] ?? '', base: m[3] ?? '', main: m[4] ?? '' };
}

/** Источник запуска из main должен иметь доверенное дерево .github/ (файл workflow = main). */
async function trustedSource(ctx: Ctx, run: GhRun): Promise<boolean> {
  const tree = await githubTreeAt(ctx.gh, run.head_sha, ctx.trees);
  return tree !== null && ctx.state.trustedTrees.includes(tree);
}

/** Запуски review.yml на pull_request_target, созданные в окне [from, to]. */
async function listReviewRuns(ctx: Ctx, fromIso: string, toIso: string): Promise<GhRun[]> {
  const name = REVIEW_WORKFLOW.slice(REVIEW_WORKFLOW.lastIndexOf('/') + 1);
  const r = await ctx.gh.get<{ workflow_runs: GhRun[] }>(
    `/actions/workflows/${name}/runs?event=pull_request_target&per_page=100&created=${enc(`${fromIso}..${toIso}`)}`,
  );
  return r?.body.workflow_runs ?? [];
}

/**
 * Вердикт ревьюера (решение техлида, п. 5): последний законченный до слияния запуск review.yml
 * с display_title «review PR #N @ <голова>», из main, на pull_request_target, привязанный к PR с базой main,
 * с доверенным деревом .github/ источника; в нём успешная задача с именем вердикта.
 * Единственное место, где опознаётся вердикт: если источник поменяется, менять только здесь.
 */
async function reviewVerdicts(
  ctx: Ctx,
  names: string[],
  pull: GhPull,
  headPushed: number,
  mergedAt: number,
): Promise<string[]> {
  // Ревью этой головы запускается только после её пуша: окно поиска — от пуша до слияния.
  const from = isoNoMs(Number.isFinite(headPushed) ? headPushed - 60_000 : mergedAt - REVIEW_LOOKBACK_MS);
  const to = isoNoMs(mergedAt + SLACK_MS);
  const title = `review PR #${pull.number} @ ${pull.head.sha}`;
  const runs = (await listReviewRuns(ctx, from, to))
    .filter(
      (r) =>
        r.display_title === title &&
        isMainTargetRun(r, REVIEW_WORKFLOW) &&
        runForPr(r, pull.number) &&
        r.status === 'completed' &&
        r.conclusion !== 'cancelled' &&
        ms(r.updated_at) <= mergedAt,
    )
    .sort((a, b) => runStart(b) - runStart(a));
  const run = runs[0];
  if (!run) return names.map((n) => `вердикт «${n}» не найден: нет законченного запуска «${title}» из main`);
  if (!(await trustedSource(ctx, run))) return [`запуск ревью ${run.id}: дерево .github/ источника не из main`];
  const jobs = (await ctx.gh.mustGet<{ jobs: GhJob[] }>(`/actions/runs/${run.id}/jobs?per_page=30`)).body.jobs;
  const out: string[] = [];
  for (const n of names) {
    const job = jobs.find((j) => j.name === n);
    if (!job || job.status !== 'completed' || job.conclusion !== 'success') {
      out.push(`вердикт «${n}» в запуске ${run.id}: ${job ? (job.conclusion ?? job.status) : 'задачи нет'}`);
    }
  }
  return out;
}

/**
 * Слил ли PR робот (решение техлида, п. 5; правки PR #11, п. 3–4): успешный запуск merge.yml из main на
 * pull_request_target с display_title «merge PR #N @ <голова>», привязанный к PR с базой main, head_sha запуска =
 * родитель squash-коммита, время слияния внутри запуска, дерево .github/ источника доверенное, и в журнале ровно
 * одна строка ROBOT-MERGED, где pr, head, base (= родитель) и main (= merge_commit_sha) совпадают.
 */
async function robotMergeProblem(ctx: Ctx, pull: GhPull, sha: string, parent: string, mergedAt: number): Promise<string | null> {
  const title = `merge PR #${pull.number} @ ${pull.head.sha}`;
  const list =
    (await ctx.gh.mustGet<{ workflow_runs: GhRun[] }>(`/actions/runs?head_sha=${parent}&event=pull_request_target&per_page=100`))
      .body.workflow_runs ?? [];
  const candidates = list.filter(
    (r) =>
      r.display_title === title &&
      isMainTargetRun(r, MERGE_WORKFLOW) &&
      r.head_sha === parent &&
      runForPr(r, pull.number) &&
      runStart(r) - SLACK_MS <= mergedAt,
  );
  if (candidates.length === 0) return `нет запуска «${title}» из main с источником ${short(parent)} (родитель правки)`;
  let why = `запуск «${title}» не подтвердил слияние`;
  for (const run of candidates) {
    if (run.status !== 'completed') {
      if (ctx.now - runStart(run) < STUCK_MS) throw new Defer(`запуск merge.yml ${run.id} ещё идёт`);
      continue;
    }
    if (run.conclusion !== 'success' || !insideRun(run, mergedAt)) continue;
    if (!(await trustedSource(ctx, run))) {
      why = `запуск слияния ${run.id}: дерево .github/ источника не из main`;
      continue;
    }
    const jobs = (await ctx.gh.mustGet<{ jobs: GhJob[] }>(`/actions/runs/${run.id}/jobs?per_page=30`)).body.jobs;
    let log = '';
    for (const job of jobs) log += `${(await ctx.gh.jobLog(job.id)) ?? ''}\n`;
    const rm = parseRobotMerged(log);
    if (!rm) {
      why = `журнал запуска ${run.id}: нет ровно одной верной строки ROBOT-MERGED`;
      continue;
    }
    if (rm.pr === pull.number && rm.head === pull.head.sha && rm.main === sha && rm.main === pull.merge_commit_sha && rm.base === parent) {
      return null;
    }
    why = `журнал запуска ${run.id}: ROBOT-MERGED не совпадает с PR и правкой`;
  }
  return why;
}

/** Разбор одной правки main. Состояние не меняет: только читает GitHub. */
export async function judge(ctx: Ctx, item: QueueItem): Promise<Verdict> {
  const { gh, state, env } = ctx;
  const reasons: string[] = [];
  const ciChecks = (env.CI_CHECKS ?? 'ci')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const commit = (await gh.mustGet<GhCommit>(`/commits/${item.sha}`)).body;
  const files = commit.files ?? [];
  // Больше 300 файлов GitHub одним ответом не отдаёт: считаем, что затронуто всё.
  const truncated = files.length >= 300;
  const names = files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  const protectedTouched = names.filter((p) => isProtected(p, state.protectedList));
  if (truncated) protectedTouched.push('(больше 300 файлов, список неполный)');
  const manualOnly = truncated || names.some((p) => MANUAL_ONLY.some((m) => p.startsWith(m)));
  const githubTouched = truncated || names.some((p) => p.startsWith('.github/'));
  const newProtectedList = truncated || names.includes(PROTECTED_LIST) ? await readProtectedAt(gh, item.sha) : null;
  const parent = item.parents[0] ?? '';
  const base = { sha: item.sha, protectedTouched, newProtectedList, newTrustedTree: null as string | null };

  if (item.parents.length !== 1) reasons.push('правка не squash (у неё не один родитель)');

  const pulls = (await gh.get<GhPull[]>(`/commits/${item.sha}/pulls`))?.body ?? [];
  const pull = pulls.find((p) => p.merge_commit_sha === item.sha && p.merged_at !== null) ?? null;
  if (!pull || pull.merged_at === null) {
    reasons.push('правка не связана с PR: прямой push в main');
    return { ...base, kind: 'bad', reasons, pr: null };
  }
  if (pull.base.ref !== MAIN) reasons.push(`PR #${pull.number} слит не в ${MAIN}`);
  const mergedAt = ms(pull.merged_at);

  if (manualOnly) {
    // Робот такие PR не сливает; годной правку делает только ручной список (п. 5 стыка).
    const newTrustedTree = githubTouched ? await githubTreeAt(gh, item.sha, ctx.trees) : null;
    if (ctx.manual.has(item.sha)) return { ...base, newTrustedTree, kind: 'good', reasons: [], pr: pull.number };
    return {
      ...base,
      newTrustedTree,
      kind: 'manual',
      reasons: [`PR #${pull.number} задевает ${MANUAL_ONLY.join(', ')}: годной станет только через ${KEY_MANUAL}`],
      pr: pull.number,
    };
  }

  // Окно чужого workflow по всему репозиторию: от последнего пуша в голову PR до слияния (уточнение 3).
  // Запуски на голове PR появляются только после пуша этой головы: самый ранний из них — граница окна.
  // Нет ни одного запуска — окно без начала (строже).
  const headRuns =
    (await gh.mustGet<{ workflow_runs: GhRun[] }>(`/actions/runs?head_sha=${pull.head.sha}&per_page=100`)).body
      .workflow_runs ?? [];
  const windowStart = Math.min(...headRuns.map((r) => ms(r.created_at)));
  const scanned = ms(state.runsCursor.created);
  if (!(scanned >= mergedAt)) throw new Defer('запуски на момент слияния ещё не просмотрены');
  for (const f of state.foreignRuns) {
    const t = ms(f.created);
    if ((Number.isFinite(windowStart) ? t >= windowStart - SLACK_MS : true) && t <= mergedAt + SLACK_MS) {
      reasons.push(`между пушем и слиянием был запуск ${f.id} из чужого файла ${f.file}@${f.ref}`);
    }
  }

  const checks =
    (
      await gh.mustGet<{ check_runs: GhCheckRun[] }>(
        `/commits/${pull.head.sha}/check-runs?filter=latest&per_page=100`,
      )
    ).body.check_runs ?? [];
  for (const name of ciChecks) {
    const c = checks
      .filter((x) => x.name === name && x.app?.slug === 'github-actions')
      .sort((a, b) => ms(b.started_at) - ms(a.started_at))[0];
    if (!c || c.status !== 'completed' || c.conclusion !== 'success' || !(ms(c.completed_at) <= mergedAt)) {
      reasons.push(`проверка «${name}» не была успешной до слияния`);
    }
  }
  for (const c of checks) {
    if (c.app?.slug !== 'github-actions' || c.status !== 'completed' || !(ms(c.completed_at) <= mergedAt)) continue;
    if (!['success', 'skipped', 'neutral'].includes(c.conclusion ?? '')) {
      reasons.push(`проверка «${c.name}» была красной (${c.conclusion ?? '?'}) до слияния`);
    }
  }

  const required = [CHECK_REVIEW, ...(protectedTouched.length > 0 ? [CHECK_SECURITY, CHECK_INDEPENDENT] : [])];
  reasons.push(...(await reviewVerdicts(ctx, required, pull, windowStart, mergedAt)));

  const robot = await robotMergeProblem(ctx, pull, item.sha, parent, mergedAt);
  if (robot) reasons.push(robot);

  return { ...base, kind: reasons.length === 0 ? 'good' : 'bad', reasons, pr: pull.number };
}

function verdictText(v: Verdict, repo: string): string {
  return [
    `Правка main ${v.sha}: ${v.kind === 'bad' ? 'НЕГОДНАЯ' : v.kind === 'manual' ? 'ждёт ручного решения' : 'годная'}.`,
    `https://github.com/${repo}/commit/${v.sha}`,
    v.pr !== null ? `PR: https://github.com/${repo}/pull/${v.pr}` : 'PR: нет',
    ...(v.reasons.length ? ['', 'Причины:', ...v.reasons.map((r) => `- ${r}`)] : []),
    ...(v.protectedTouched.length ? ['', 'Затронуты защищённые файлы:', ...v.protectedTouched.map((p) => `- ${p}`)] : []),
  ].join('\n');
}

/** Применяет решение по правке: состояние, тревога, письма, issue. */
export async function apply(ctx: Ctx, v: Verdict, alarm: AlarmEntry[], now: number): Promise<void> {
  const { gh, env, state } = ctx;
  if (v.kind === 'bad') {
    const text =
      verdictText(v, env.REPO) +
      '\n\nСервер эту версию не получит. Новые годные версии не отмечаются, пока есть тревога в KV сторожа' +
      ` (ключ «${KEY_ALARM}»); снять её можно только руками в Cloudflare после отката.` +
      '\nЧто делать: откатить правку через PR робота, затем попросить Артёма удалить тревогу.';
    const issue = await createIssue(gh, `Откатить правку ${short(v.sha)}: негодная правка main`, text);
    alarm.push({ sha: v.sha, reason: v.reasons.join('; '), time: isoNoMs(now), issue });
    await sendMail(env, `негодная правка main ${short(v.sha)}`, text);
  } else {
    // Деревья .github/, которым доверяем, добавляют только годные и ручные правки.
    if (v.newTrustedTree && !state.trustedTrees.includes(v.newTrustedTree)) state.trustedTrees.push(v.newTrustedTree);
    state.lastOk = v.sha;
    if (v.kind === 'manual') state.pendingManual.push(v.sha);
  }
  if (v.protectedTouched.length > 0 || v.kind === 'manual') {
    await sendMail(env, `правка защищённых файлов в main ${short(v.sha)}`, verdictText(v, env.REPO));
  }
  if (v.newProtectedList) state.protectedList = v.newProtectedList;
  state.cursor = v.sha;
  state.queue.shift();
}

async function readAlarm(env: Env): Promise<{ raw: string | null; list: AlarmEntry[] }> {
  const raw = await env.STATE.get(KEY_ALARM);
  if (raw === null) return { raw, list: [] };
  try {
    const data = JSON.parse(raw) as unknown;
    if (Array.isArray(data)) return { raw, list: data as AlarmEntry[] };
  } catch {
    // запись испорчена или вписана руками: всё равно тревога
  }
  return { raw, list: [{ sha: '', reason: 'запись тревоги не разобрана', time: '', issue: null }] };
}

/** Пока тревога есть, закрытые issue тревоги открываются снова; не созданные — создаются. */
async function keepAlarmIssues(gh: GitHub, alarm: AlarmEntry[]): Promise<void> {
  for (const a of alarm) {
    if (gh.budget.left() < 2 + RESERVE + SCAN_MIN) return;
    if (a.issue === null) {
      a.issue = await createIssue(gh, `Тревога сторожа: ${a.sha ? short(a.sha) : 'запись'}`, `${a.sha}\n${a.reason}`);
      continue;
    }
    const r = await gh.get<{ state: string }>(`/issues/${a.issue}`);
    if (r?.body.state === 'closed') {
      try {
        await gh.send('PATCH', `/issues/${a.issue}`, { state: 'open' });
      } catch (e) {
        console.error(`issue ${a.issue} не открыт заново: ${String(e)}`);
      }
    }
  }
}

async function handleRewrite(gh: GitHub, env: Env, state: State, alarm: AlarmEntry[], now: number): Promise<void> {
  const head = (await gh.mustGet<GhCommitListItem[]>(`/commits?sha=${MAIN}&per_page=1`)).body[0];
  if (!head) return;
  const text =
    `История main переписана: правки ${state.cursor} больше нет в main по первому родителю (force-push?).\n` +
    `Сейчас main = ${head.sha}. Сервер остаётся на прежней годной версии.`;
  const issue = await createIssue(gh, `Откатить: история main переписана (${short(head.sha)})`, text);
  alarm.push({ sha: head.sha, reason: 'история main переписана', time: isoNoMs(now), issue });
  await sendMail(env, 'история main переписана', text);
  state.cursor = head.sha;
  state.queue = [];
  state.pendingManual = [];
  state.lastOk = null;
}

export async function processMain(ctx: Ctx, alarm: AlarmEntry[], now: number): Promise<void> {
  const { gh, env, state } = ctx;
  const ok = await discover(gh, state);
  if (!ok) {
    await handleRewrite(gh, env, state, alarm, now);
    return;
  }
  while (state.queue.length > 0 && gh.budget.left() >= PER_COMMIT + RESERVE) {
    const item = state.queue[0];
    if (!item) break;
    let v: Verdict;
    try {
      v = await judge(ctx, item);
    } catch (e) {
      if (e instanceof Defer) {
        console.log(`правка ${short(item.sha)} отложена: ${e.message}`);
        return;
      }
      throw e;
    }
    await apply(ctx, v, alarm, now);
  }
}

// ---------- Запуск целиком ----------

function initialState(env: Env, now: number): State {
  return {
    v: 1,
    cursor: env.START_SHA,
    queue: [],
    trustedTrees: [],
    protectedList: ['.github/'],
    lastOk: env.START_SHA,
    pendingManual: [],
    runsCursor: { created: isoNoMs(now - 24 * 3_600_000), id: 0 },
    foreignRuns: [],
    health: { fails: 0, mismatchSince: null, mismatchMailedAt: null },
  };
}

export interface RunReport {
  subrequests: number;
  approved: string | null;
  queueLeft: number;
  alarm: number;
  pendingManual: number;
  errors: string[];
}

export async function runOnce(env: Env, fetchFn: FetchFn, now: number): Promise<RunReport> {
  if (!SHA_RE.test(env.START_SHA ?? '')) throw new Error('START_SHA должен быть полным хешем (40 строчных hex)');
  const budget = new Budget(SUBREQUEST_LIMIT);
  const gh = new GitHub(env, fetchFn, budget);
  const errors: string[] = [];

  const rawState = await env.STATE.get(KEY_STATE);
  let approved = await env.STATE.get(KEY_APPROVED);
  let state: State;
  if (rawState === null) {
    // Первая годная версия — START_SHA: её задаёт человек при выкладке сторожа.
    state = initialState(env, now);
    approved = env.START_SHA;
    await env.STATE.put(KEY_APPROVED, approved);
    const tree = await githubTreeAt(gh, env.START_SHA, new Map());
    if (tree) state.trustedTrees.push(tree);
    state.protectedList = await readProtectedAt(gh, env.START_SHA);
  } else {
    state = JSON.parse(rawState) as State;
  }
  const before = JSON.stringify(state);
  const { raw: alarmRaw, list: alarm } = await readAlarm(env);
  const manual = parseManualList(await env.STATE.get(KEY_MANUAL));
  const trees = new Map<string, string | null>();
  const ctx: Ctx = { env, gh, state, manual, now, trees };
  const soft: ForeignKvEntry[] = [];

  try {
    await checkHealth(env, fetchFn, budget, state, approved, now);
  } catch (e) {
    errors.push(`health: ${String(e)}`);
  }
  try {
    await keepAlarmIssues(gh, alarm);
  } catch (e) {
    if (!(e instanceof BudgetExhausted)) errors.push(`alarm: ${String(e)}`);
  }
  // Сначала запуски: решение по слиянию требует, чтобы окно до него было просмотрено.
  try {
    await scanRuns(gh, env, state, alarm, soft, trees, now);
  } catch (e) {
    if (!(e instanceof BudgetExhausted)) errors.push(`runs: ${String(e)}`);
  }
  try {
    await processMain(ctx, alarm, now);
  } catch (e) {
    if (!(e instanceof BudgetExhausted)) errors.push(`main: ${String(e)}`);
  }

  // Ручные решения: хеш должен быть 40 hex и правкой main по первому родителю, которую сторож разобрал.
  state.pendingManual = state.pendingManual.filter((sha) => !manual.has(sha));

  const alarmText = alarm.length > 0 ? JSON.stringify(alarm) : null;
  if (alarmText !== null && alarmText !== alarmRaw) await env.STATE.put(KEY_ALARM, alarmText);

  if (soft.length > 0) {
    // Список для независимого проверяющего и ежедневного списка: последние FOREIGN_KV_MAX записей.
    const raw = await env.STATE.get(KEY_FOREIGN);
    let old: ForeignKvEntry[];
    try {
      old = JSON.parse(raw ?? '[]') as ForeignKvEntry[];
    } catch {
      old = [];
    }
    await env.STATE.put(KEY_FOREIGN, JSON.stringify([...old, ...soft].slice(-FOREIGN_KV_MAX)));
  }

  if (alarm.length === 0 && state.pendingManual.length === 0 && state.lastOk !== null && state.lastOk !== approved) {
    approved = state.lastOk;
    await env.STATE.put(KEY_APPROVED, approved);
  }

  // KV бесплатно: 1000 записей в сутки. Пишем состояние, только если оно поменялось.
  const after = JSON.stringify(state);
  if (after !== before || rawState === null) await env.STATE.put(KEY_STATE, after);
  for (const e of errors) console.error(e);
  return {
    subrequests: budget.used,
    approved,
    queueLeft: state.queue.length,
    alarm: alarm.length,
    pendingManual: state.pendingManual.length,
    errors,
  };
}

export async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };
  if (request.method === 'GET' && url.pathname === '/approved') {
    const sha = await env.STATE.get(KEY_APPROVED);
    if (sha !== null && SHA_RE.test(sha)) return new Response(`${sha}\n`, { status: 200, headers });
    return new Response('нет годной версии\n', { status: 404, headers });
  }
  return new Response('не найдено\n', { status: 404, headers });
}

interface ScheduledCtx {
  waitUntil(p: Promise<unknown>): void;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env);
  },
  scheduled(_event: unknown, env: Env, ctx: ScheduledCtx): void {
    ctx.waitUntil(
      runOnce(env, (input, init) => fetch(input, init), Date.now()).then(
        (r) => console.log(JSON.stringify(r)),
        (e: unknown) => console.error(`запуск сторожа упал: ${String(e)}`),
      ),
    );
  },
};
