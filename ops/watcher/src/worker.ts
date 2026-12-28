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
//     решения (manual-approved; с карточки 2.7 — только правка .github/, ops/watcher/, ops/server/, слитая
//     не роботом) или негодная (тревога в KV, письмо, issue «откатить»). Правка Мастера, слитая приложением Системы
//     из ветки master/…, годная при любом итоге CI, о ней и об итоге — письмо (карточка 0.34).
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
  /**
   * Номера учётных записей приложения Системы на GitHub через запятую (id у «имя[bot]»). Пусто — приложения нет,
   * любое слияние не роботом разбирается как раньше. Именно номер: имя приложения может взять другой.
   */
  MASTER_APP_USERS?: string;
}

/** Ветки, в которых Система готовит правки Мастера (карточка 0.34, #648). */
export const MASTER_BRANCH = 'master/';

export const MAIN = 'main';
export const MERGE_WORKFLOW = '.github/workflows/merge.yml';
export const REVIEW_WORKFLOW = '.github/workflows/review.yml';
export const CI_WORKFLOW = '.github/workflows/ci.yml';
export const PROTECTED_LIST = '.github/robot-protected.json';
export const CHECK_REVIEW = 'review';
export const CHECK_SECURITY = 'security-review';
export const CHECK_INDEPENDENT = 'independent-review';
/**
 * Правила робота, сторож, выкатка. До карточки 2.7 (#158) годными становились только через manual-approved;
 * теперь робот сливает их при четырёх зелёных проверках, и сторож признаёт такое слияние по тем же признакам,
 * что обычное (ROBOT-MERGED в прогоне merge.yml из main), плюс зелёная independent-review на этой голове.
 * manual-approved остаётся запасным путём (правка, названная в нём, годная сразу).
 */
export const ROBOT_RULES = ['.github/', 'ops/watcher/', 'ops/server/'];
/** Код приложения: вместе с ROBOT_RULES в одном PR нельзя (правило робота, карточка 2.7, п. 3). */
export const APP_CODE = ['apps/', 'packages/'];
/**
 * Робот такие файлы пока не сливает (замечание безопасности В2 по #158): сервер запускает ops/server/smoke.sh из
 * каталога версии от пользователя с доступом к docker. Правка с ними годной становится только через manual-approved.
 */
export const MANUAL_ONLY_FILES = ['ops/server/smoke.sh'];

/** Бесплатный тариф Workers: 50 обращений наружу за запуск. Берём с запасом. */
export const SUBREQUEST_LIMIT = 47;
/** Обращения, которые держим для issue в конце запуска. */
const RESERVE = 3;
/**
 * Обращения на одну правку в обычном случае: правка, PR, запуски на голове PR, проверки CI, запуски merge.yml,
 * задачи и журнал merge.yml (2), задачи review.yml, дерево .github у источников запусков (до 2).
 */
export const PER_COMMIT = 12;
/** Обращения, оставляемые на просмотр запусков во всех ветках. */
const SCAN_MIN = 4;
const WALK_PER_PAGE = 50;
const WALK_MAX_PAGES = 8;
const RUNS_PER_PAGE = 50;
const HEALTH_MISMATCH_MS = 15 * 60_000;
const HEALTH_REMIND_MS = 24 * 3_600_000;
const FOREIGN_KEEP_MS = 30 * 24 * 3_600_000;
/** Если пуш головы PR неизвестен, ищем запуски ревью за столько до слияния. */
const SLACK_MS = 5_000;
const EVENTS_MAX_PAGES = 3;
const LETTERS_PER_RUN = 3;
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
  /** Дата коммиттера первого родителя (из списка правок main); нет — берётся отдельным запросом. */
  parentDate?: string;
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
  /** Список защищённых путей в main на курсоре (= у родителя следующей правки). null — список испорчен: отказ. */
  protectedList: string[] | null;
  /** Последняя правка, которая годна (или ждёт ручного решения и годна при нём). */
  lastOk: string | null;
  /** Правки, которые ждут ручного решения (manual-approved), и их дерево .github/ (доверять только после него). */
  pendingManual: Decided[];
  /**
   * Была негодная правка (W4): дальше годной может стать только правка из manual-approved. Здесь — все правки,
   * разобранные с тех пор, по порядку. null — негодных не было или ручное решение уже принято.
   */
  afterBad: Decided[] | null;
  runsCursor: { created: string; id: number };
  /** Запуски из чужих файлов workflow (кроме мягких, см. KEY_FOREIGN): делают негодными слияния, в окно которых попали. */
  foreignRuns: ForeignRunNote[];
  health: { fails: number; mismatchSince: string | null; mismatchMailedAt: string | null };
  /** Письма, которые нельзя потерять: не ушло — повтор в следующий запуск. У состояния прежней версии поля нет. */
  letters?: Letter[];
}

export interface Letter {
  to: string;
  subject: string;
  text: string;
}

export interface Decided {
  sha: string;
  kind: Kind;
  /** Дерево .github/ правки, если она меняла .github/. */
  tree: string | null;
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
  get repo(): string {
    return this.env.REPO;
  }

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

  /** Ответы GET в пределах одного запуска сторожа: один и тот же путь не тратит лимит дважды. */
  private readonly cache = new Map<string, { body: unknown; link: string | null } | null>();

  /** GET по пути внутри репозитория (`/commits?...`). 404 → null. */
  async get<T>(path: string): Promise<{ body: T; link: string | null } | null> {
    if (this.cache.has(path)) return this.cache.get(path) as { body: T; link: string | null } | null;
    this.budget.take(RESERVE);
    const res = await this.fetchFn(`https://api.github.com/repos/${this.env.REPO}${path}`, { headers: this.headers() });
    if (res.status === 404) {
      this.cache.set(path, null);
      return null;
    }
    if (!res.ok) throw new GitHubError(res.status, path);
    const out = { body: (await res.json()) as T, link: res.headers.get('link') };
    this.cache.set(path, out);
    return out;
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
  head: { sha: string; ref?: string; repo?: { full_name: string } | null };
  base: { ref: string };
  state?: string;
  user?: { id: number; type?: string } | null;
}

/**
 * Запуск из чужого репозитория (форк). head_repository = null — форк удалён (замечание безопасности С2):
 * у своего репозитория null не бывает. Поле не указано (старые записи, подставной мир) — свой.
 */
export function isForkRun(run: GhRun, repo: string): boolean {
  return run.head_repository === null || (run.head_repository !== undefined && run.head_repository.full_name !== repo);
}

/** PR из чужого репозитория (форк); head.repo = null — форк удалён. */
function isForkPull(p: GhPull, repo: string): boolean {
  return p.head.repo === null || (p.head.repo !== undefined && p.head.repo.full_name !== repo);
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
  run_attempt?: number;
  pull_requests?: { number: number; base?: { ref: string; sha?: string } }[];
  /** Репозиторий ветки запуска; у запусков из форка — форк. */
  head_repository?: { full_name: string } | null;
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

/**
 * Запуск из файла `file` на событии pull_request_target, ссылка в path — main или не указана. Формат path
 * (с «@ref» или без) проверяется на первом живом запуске; что файл именно из main, доказывают head_sha запуска
 * (= правка main), привязка к PR с базой main@этой правкой и доверенное дерево .github/ источника.
 */
export function isMainTargetRun(run: GhRun, file: string): boolean {
  const p = splitRunPath(run.path);
  return p.file === file && (p.ref === '' || isMainRef(p.ref)) && run.event === 'pull_request_target';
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

/**
 * Разбор файла списка. Файла нет — защищена только .github/ (стык, уточнение техлида). Файл испорчен или
 * не читается — null: правки, которые от него зависят, не годны (замечание безопасности, п. 4).
 */
export function parseProtectedList(text: string | null): string[] | null {
  if (text === null) return ['.github/'];
  try {
    const data = JSON.parse(text) as { paths?: unknown };
    if (Array.isArray(data.paths) && data.paths.length > 0 && data.paths.every((p) => typeof p === 'string' && p !== '')) {
      return data.paths as string[];
    }
  } catch {
    // испорченный файл
  }
  return null;
}

async function readProtectedAt(gh: GitHub, ref: string): Promise<string[] | null> {
  const r = await gh.get<GhContent>(`/contents/${PROTECTED_LIST}?ref=${ref}`);
  if (r === null) return parseProtectedList(null);
  if (typeof r.body.content !== 'string') return null;
  try {
    return parseProtectedList(decodeBase64Utf8(r.body.content));
  } catch {
    return null;
  }
}

/** Хеши из ручного списка: только 40 строчных hex; прочее не считается. */
export function parseManualList(text: string | null): Set<string> {
  const out = new Set<string>();
  for (const tok of (text ?? '').split(/[\s,;"'[\]]+/)) if (SHA_RE.test(tok)) out.add(tok);
  return out;
}

// ---------- Письма и issue ----------

function mailTo(env: Env): string[] {
  const to = (env.MAIL_TO ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return env.MAIL && env.MAIL_FROM ? to : [];
}

/** false — письмо не ушло. */
async function sendTo(env: Env, { to, subject, text }: Letter): Promise<boolean> {
  try {
    if (!env.MAIL || !env.MAIL_FROM) throw new Error('почта не настроена');
    await env.MAIL.send({ from: env.MAIL_FROM, to, subject: `[Сторож] ${subject}`, text });
    return true;
  } catch (e) {
    console.error(`письмо не ушло на ${to}: ${String(e)}`);
    return false;
  }
}

async function sendMail(env: Env, subject: string, text: string): Promise<void> {
  const to = mailTo(env);
  if (to.length === 0) console.warn(`письмо не отправлено (почта не настроена): ${subject}`);
  for (const addr of to) await sendTo(env, { to: addr, subject, text });
}

/**
 * Письмо, которое не теряется: ложится в состояние, уходит в конце запуска (sendLetters). Правку Мастера никто, кроме
 * этого письма, снаружи Системы не покажет (карточка 0.34, условие П3).
 */
function keepLetter(env: Env, state: State, subject: string, text: string): void {
  const to = mailTo(env);
  if (to.length === 0) console.warn(`письмо не отправлено (почта не настроена): ${subject}`);
  if (to.length > 0) state.letters = [...(state.letters ?? []), ...to.map((addr) => ({ to: addr, subject, text }))];
}

/** Не больше LETTERS_PER_RUN за запуск: каждая отправка тратит лимит Cloudflare. Не ушедшие — в конец очереди. */
async function sendLetters(env: Env, state: State): Promise<void> {
  const all = state.letters ?? [];
  if (all.length === 0) return;
  const failed: Letter[] = [];
  for (const letter of all.slice(0, LETTERS_PER_RUN)) if (!(await sendTo(env, letter))) failed.push(letter);
  state.letters = [...all.slice(LETTERS_PER_RUN), ...failed];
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
 * Добавляет ли ветка относительно main строки со словом «secrets» (без учёта регистра) в файлы под .github/.
 * Возвращает причину или null. Нет текста правки (большой файл) — считаем, что добавляет.
 */
async function addsSecretsUnderGithub(gh: GitHub, headSha: string): Promise<string | null> {
  const r = await gh.get<{ files?: { filename: string; patch?: string; status: string }[] }>(
    `/compare/${MAIN}...${headSha}`,
  );
  if (r === null) return 'сравнение с main недоступно';
  for (const f of r.body.files ?? []) {
    if (!f.filename.startsWith('.github/')) continue;
    if (f.patch === undefined) return `${f.filename}: текст правки не получен`;
    const added = f.patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    if (added.some((l) => /secrets/i.test(l))) return `${f.filename}: добавлено обращение к secrets`;
  }
  return null;
}

interface PrEvent {
  event: string;
  created_at?: string;
  actor?: { id: number; type?: string } | null;
}

/** Лента событий PR: смены базы (base_ref_changed) и кто слил. */
async function prEvents(gh: GitHub, pr: number): Promise<{ changed: string[]; mergedBy: PrEvent['actor'] }> {
  const changed: string[] = [];
  let mergedBy: PrEvent['actor'] = null;
  for (let page = 1; page <= EVENTS_MAX_PAGES; page++) {
    const r = await gh.mustGet<PrEvent[]>(`/issues/${pr}/events?per_page=100&page=${page}`);
    for (const e of r.body) {
      if (e.event === 'base_ref_changed') changed.push(`у PR #${pr} менялась база (${e.created_at ?? '?'})`);
      if (e.event === 'merged') mergedBy = e.actor ?? null;
    }
    if (!hasNext(r.link)) return { changed, mergedBy };
  }
  changed.push(`лента событий PR #${pr} длиннее ${EVENTS_MAX_PAGES * 100}: смену базы не проверить`);
  return { changed, mergedBy };
}

/** Смены базы PR: у такого PR нельзя доказать, откуда файлы робота. */
async function baseChanges(gh: GitHub, pr: number): Promise<string[]> {
  return (await prEvents(gh, pr)).changed;
}

/** Номера из MASTER_APP_USERS. Хоть один не разобран — ни одного: опечатка не должна никому открыть дверь. */
export function parseMasterApps(raw: string | undefined): number[] {
  const parts = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.every((s) => /^[1-9]\d{0,14}$/.test(s))) return parts.map(Number);
  console.error('MASTER_APP_USERS не разобран: слияния приложения Системы не признаются');
  return [];
}

/**
 * Правка Мастера (карточка 0.34, #648): PR из ветки master/… этого репозитория открыло и слило приложение Системы.
 * Слияние — нажатие Мастера «внедряем»; ревью и строки ROBOT-MERGED у такой правки не бывает. Самого нажатия сторож не
 * видит, поэтому о каждой такой правке уходит письмо.
 */
function isMasterChange(env: Env, pull: GhPull, mergedBy: PrEvent['actor']): boolean {
  const apps = parseMasterApps(env.MASTER_APP_USERS);
  const byApp = (who: PrEvent['actor'] | undefined): boolean => who?.type === 'Bot' && apps.includes(who.id);
  return byApp(pull.user) && byApp(mergedBy) && (pull.head.ref ?? '').startsWith(MASTER_BRANCH) && !isForkPull(pull, env.REPO);
}

const TITLE_PR_RE = /^(?:review|merge) PR #(\d+) @ ([0-9a-f]{40})$/;

/** PR из ветки репозитория в любом состоянии (/pulls?state=all&head=владелец:ветка). */
async function pullsOfBranch(gh: GitHub, branch: string): Promise<GhPull[]> {
  const owner = gh.repo.split('/')[0] ?? '';
  return (await gh.mustGet<GhPull[]>(`/pulls?state=all&head=${enc(`${owner}:${branch}`)}&per_page=100`)).body ?? [];
}

/**
 * PR запуска: все PR с его головой (GET /commits/<голова>/pulls — любые, и закрытые, и слитые) и все из
 * run.pull_requests. Годится, только если они есть, у всех база main и ни у одного нет base_ref_changed.
 */
async function prsProblem(gh: GitHub, run: GhRun, mustInclude?: number): Promise<string | null> {
  const byHead = [...((await gh.mustGet<GhPull[]>(`/commits/${run.head_sha}/pulls?per_page=100`)).body ?? [])];
  // /commits/<sha>/pulls не видит закрытый несмёрженный PR (независимый проверяющий): добавляем PR из ветки
  // запуска в любом состоянии.
  if (run.head_branch) byHead.push(...(await pullsOfBranch(gh, run.head_branch)));
  const numbers = new Set<number>([...byHead.map((p) => p.number), ...(run.pull_requests ?? []).map((p) => p.number)]);
  if (numbers.size === 0) return 'нет PR с этой головой: базу не проверить';
  const notMain = byHead.filter((p) => p.base.ref !== MAIN).map((p) => `PR #${p.number} в ${p.base.ref}`);
  for (const p of run.pull_requests ?? []) if (p.base?.ref !== MAIN) notMain.push(`PR #${p.number} в ${p.base?.ref ?? '?'}`);
  if (notMain.length > 0) return `база не ${MAIN}: ${notMain.join(', ')}`;
  if (mustInclude !== undefined && !numbers.has(mustInclude)) return `PR #${mustInclude} из имени запуска не с этой головой`;
  for (const n of numbers) {
    const changed = await baseChanges(gh, n);
    if (changed.length > 0) return changed.join('; ');
  }
  return null;
}

/**
 * Запуск pull_request_target без @ref в path (так GitHub отдаёт на деле, PR #14): файл взят из базы PR.
 * Свой, только если PR в порядке (prsProblem), а имя запуска (если это review/merge) — с номером из них и этой головой.
 */
async function targetRunProblem(gh: GitHub, run: GhRun): Promise<string | null> {
  const t = TITLE_PR_RE.exec(run.display_title ?? '');
  if (t && t[2] !== run.head_sha) return `имя запуска «${run.display_title ?? ''}» не с этой головой`;
  return prsProblem(gh, run, t ? Number(t[1]) : undefined);
}

/**
 * pull_request_target из форка с базой не main (карточка 0.10, #118). Годится (null), если PR с этой головой
 * найдены, ни у одного база не менялась, а дерево .github/ на верхушке каждой их базы (и ветки из path, если
 * указана) — доверенное дерево main. Иначе — причина.
 */
async function forkTargetProblem(
  gh: GitHub,
  run: GhRun,
  ref: string,
  state: State,
  trees: Map<string, string | null>,
): Promise<string | null> {
  const bases = new Map<number, string>();
  for (const p of (await gh.mustGet<GhPull[]>(`/commits/${run.head_sha}/pulls?per_page=100`)).body ?? []) bases.set(p.number, p.base.ref);
  for (const p of run.pull_requests ?? []) bases.set(p.number, p.base?.ref ?? '');
  if (bases.size === 0) return 'форк: нет PR с этой головой, базу не проверить';
  const t = TITLE_PR_RE.exec(run.display_title ?? '');
  if (t && !bases.has(Number(t[1]))) return `форк: PR #${t[1]} из имени запуска не с этой головой`;
  const refs = new Set(bases.values());
  if (ref !== '') refs.add(ref.replace(/^refs\/heads\//, ''));
  for (const b of refs) {
    if (b === '') return 'форк: база PR неизвестна';
    const tree = await githubTreeAt(gh, b, trees);
    if (tree === null || !state.trustedTrees.includes(tree)) return `форк: правила робота в базе ${b} — не дерево ${MAIN}`;
  }
  for (const n of bases.keys()) {
    const changed = await baseChanges(gh, n);
    if (changed.length > 0) return `форк: ${changed.join('; ')}`;
  }
  return null;
}

/**
 * Просматривает новые запуски с прошлого раза, от старых к новым. Запуск из файла основной ветки — свой.
 * Из другой ссылки — свой, только если дерево .github/ его источника — доверенное дерево main.
 * pull_request_target с базой не main — тревога (правки PR #11, п. 2); из форка — мягкий, если правила базы
 * доверенные (forkTargetProblem, #118).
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
  // Находка записывается в состояние (тревога, окно чужих запусков) до сдвига курсора (W3):
  // сбой GitHub посреди цикла не теряет её, а следующий проход начнёт с этого же запуска.
  const hardFound = (run: GhRun, file: string, ref: string, why: string): void => {
    foreign.push({ run, file, ref, why, soft: false });
    state.foreignRuns.push({ id: run.id, created: run.created_at, file, ref });
    alarm.push({ sha: run.head_sha, reason: `запуск ${run.id} (${run.event}) из ${file}@${ref}: ${why}`, time: isoNoMs(now), issue: null });
  };
  for (const run of fresh) {
    const { file, ref } = splitRunPath(run.path);
    if (file.startsWith('.github/workflows/') && !isMainRef(ref)) {
      // Просмотр запусков не съедает весь лимит: хотя бы одна правка main должна разобраться.
      if (gh.budget.left() < 2 + PER_COMMIT + RESERVE) break;
      if (run.event === 'pull_request_target') {
        // Файл берётся из базы PR. ref указан и не main — чужой. ref пуст (так на деле) — решаем по базе PR (а).
        const why = ref === '' ? await targetRunProblem(gh, run) : `pull_request_target из ${ref}, а не из ${MAIN}`;
        if (why !== null) {
          // Карточка 0.10 (#118, независимый проверяющий, п. 1): PR из форка может выбрать базой любую нашу ветку.
          // Если правила робота на верхушке каждой его базы — доверенное дерево main, ключ там не тратится:
          // мягкий (KV foreign-runs). Иначе (или база менялась, или PR не найти) — настоящий П3, тревога.
          const fork = isForkRun(run, gh.repo);
          const forkWhy = fork ? await forkTargetProblem(gh, run, ref, state, trees) : 'не форк';
          if (forkWhy === null) {
            foreign.push({ run, file, ref, why: `${why}; форк ${run.head_repository?.full_name ?? '(удалён)'}, правила базы — из ${MAIN}`, soft: true });
            softOut.push({ run: run.id, pr: run.pull_requests?.[0]?.number ?? null, file, time: run.created_at });
          } else {
            hardFound(run, file, ref, fork ? `${why}; ${forkWhy}` : why);
          }
        }
      } else if (run.event === 'pull_request' && isForkRun(run, gh.repo)) {
        // Карточка 0.10 (#118, публичный репозиторий): pull_request из форка. GitHub не передаёт таким запускам
        // секреты (кроме GITHUB_TOKEN, и тот только на чтение), ключ ревьюеров они прочитать не могут — это не П3.
        // Не тревога: в KV foreign-runs (ежедневный список). Иначе любой чужой PR с правкой .github/ поднимал бы
        // «сменить ключ» и замораживал /approved.
        foreign.push({ run, file, ref, why: `форк ${run.head_repository?.full_name ?? '(удалён)'}: pull_request без секретов`, soft: true });
        softOut.push({ run: run.id, pr: run.pull_requests?.[0]?.number ?? null, file, time: run.created_at });
      } else {
        const tree = await githubTreeAt(gh, run.head_sha, trees);
        if (tree === null || !state.trustedTrees.includes(tree)) {
          const why = tree === null ? 'нет .github/ у источника' : 'дерево .github/ не из main';
          // Мягкий — только pull_request, у которого все PR с этой головой (и закрытые, и слитые: run.pull_requests
          // живой и после слияния пуст) с базой main и без base_ref_changed (W1, б), и добавленные строки
          // под .github/ не упоминают secrets (замечание безопасности, п. 2). Остальное — жёсткая тревога.
          let soft = run.event === 'pull_request';
          let softWhy = why;
          if (soft) {
            const problem = await prsProblem(gh, run);
            if (problem !== null) {
              soft = false;
              softWhy = `${why}; ${problem}`;
            }
          }
          if (soft) {
            const secrets = await addsSecretsUnderGithub(gh, run.head_sha);
            if (secrets !== null) {
              soft = false;
              softWhy = `${why}; ${secrets}`;
            }
          }
          if (soft) {
            foreign.push({ run, file, ref, why, soft: true });
            // Ответ уже в кеше запуска: лимит не тратится.
            const byHead = (await gh.get<GhPull[]>(`/commits/${run.head_sha}/pulls?per_page=100`))?.body ?? [];
            const pr = run.pull_requests?.[0]?.number ?? byHead[0]?.number ?? null;
            softOut.push({ run: run.id, pr, file, time: run.created_at });
          } else {
            hardFound(run, file, ref, softWhy);
          }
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
      'Годные версии не отмечаются, пока тревога в KV сторожа не снята руками.',
      'Что делать: выполнить готовый текст «сменить ключ ревьюеров», затем попросить Артёма снять тревогу.',
    ].join('\n');
    const issue = await createIssue(gh, `Сменить ключ ревьюеров: запуск из чужого файла workflow (${hard.length})`, text);
    for (const a of alarm) if (a.issue === null && hard.some((f) => a.reason.startsWith(`запуск ${f.run.id} `))) a.issue = issue;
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
    const parentDate = seen.get(c.parents[0]?.sha ?? '')?.commit.committer?.date;
    chain.push({ sha: c.sha, parents: c.parents.map((p) => p.sha), ...(parentDate ? { parentDate } : {}) });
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
  /** Список защищённых путей после этой правки, если она его меняла (null — испорчен); undefined — не меняла. */
  newProtectedList: string[] | null | undefined;
  pr: number | null;
  /** Правка Мастера, слитая приложением Системы: с какой CI внедрена. null — с зелёной; undefined — не его правка. */
  master?: string | null;
}

/**
 * run.pull_requests у запуска сторож НЕ использует: это живой список ОТКРЫТЫХ PR с той же головой или веткой
 * (документация GitHub; проверено 12.12: у CI слитого PR #11 там сейчас PR #15 с той же веткой). После слияния
 * своего PR там нет, поэтому linkedToMain робота (до слияния) сторож заменяет тем, что видно и после: база PR = main,
 * в ленте PR нет base_ref_changed, нет двойника с той же головой, запуск ревью и слияния создан не раньше
 * коммита родителя, строка ROBOT-MERGED с base = родитель.
 */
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

/** Задачи запуска, последняя попытка (как робот в PR #11: jobs?filter=latest). */
async function latestJobs(ctx: Ctx, runId: number): Promise<GhJob[]> {
  return (await ctx.gh.mustGet<{ jobs: GhJob[] }>(`/actions/runs/${runId}/jobs?filter=latest&per_page=30`)).body.jobs ?? [];
}

const newestFirst = (a: GhRun, b: GhRun): number => b.id - a.id;

/**
 * CI (замечание W2): ищем через запуск, не по имени check-run. Последний по id запуск ci.yml на pull_request
 * с head_sha = голова PR, законченный до слияния; в нём успешны задачи с именами из CI_CHECKS.
 * short — то же одной строкой для письма о правке Мастера; null — всё зелёное.
 */
async function ciProblems(ctx: Ctx, names: string[], headRuns: GhRun[], pull: GhPull, mergedAt: number): Promise<{ problems: string[]; short: string | null }> {
  const run = headRuns
    .filter(
      (r) =>
        splitRunPath(r.path).file === CI_WORKFLOW &&
        r.event === 'pull_request' &&
        r.head_sha === pull.head.sha &&
        r.head_branch === pull.head.ref,
    )
    .sort(newestFirst)[0];
  if (!run) return { problems: [`нет запуска ${CI_WORKFLOW} на голове PR #${pull.number} (${short(pull.head.sha)})`], short: 'внедрено без проверки' };
  if (run.status !== 'completed' || !(ms(run.updated_at) <= mergedAt)) {
    return { problems: [`запуск CI ${run.id} не закончился до слияния`], short: 'внедрено до конца проверки' };
  }
  const jobs = await latestJobs(ctx, run.id);
  const out: string[] = [];
  for (const n of names) {
    const job = jobs.find((j) => j.name === n);
    if (!job || job.status !== 'completed' || job.conclusion !== 'success') {
      out.push(`проверка «${n}» в запуске CI ${run.id}: ${job ? (job.conclusion ?? job.status) : 'задачи нет'}`);
    }
  }
  return { problems: out, short: out.length > 0 ? 'внедрено при красной проверке' : null };
}

/** Запуски review.yml / merge.yml этого PR по правилам робота (PR #15), без run.pull_requests. */
function ownTargetRuns(headRuns: GhRun[], file: string, title: string, pull: GhPull, mainAt: number): GhRun[] {
  return headRuns
    .filter(
      (r) =>
        r.display_title === title &&
        isMainTargetRun(r, file) &&
        r.head_sha === pull.head.sha &&
        r.head_branch === pull.head.ref &&
        // Файлы робота берутся из main на момент запуска: запуск не раньше коммита проверенной main.
        ms(r.created_at) >= mainAt,
    )
    .sort(newestFirst);
}

/**
 * Дерево .github/ источника запусков review.yml и merge.yml: файлы из main на момент запуска = родитель правки
 * (запуск создан не раньше его коммита, следующая правка main — это слияние). Доверенное — ок; дерево ручной
 * правки, ждущей manual-approved, — отложить; иначе — причина.
 */
async function parentTreeProblem(ctx: Ctx, parent: string, what: string): Promise<string | null> {
  const tree = await githubTreeAt(ctx.gh, parent, ctx.trees);
  if (tree !== null && ctx.state.trustedTrees.includes(tree)) return null;
  if (tree !== null && ctx.state.pendingManual.some((d) => d.tree === tree)) {
    throw new Defer(`${what}: дерево .github/ ручной правки ждёт ${KEY_MANUAL}`);
  }
  return `${what}: дерево .github/ у ${short(parent)} не доверенное`;
}

/**
 * Вердикт ревьюера (решение техлида, п. 5; правила PR #15): последний по id законченный до слияния запуск
 * review.yml на pull_request_target с display_title «review PR #N @ <голова>», head_sha = голова PR, созданный
 * не раньше коммита родителя; в нём успешная задача с именем вердикта (filter=latest).
 * Единственное место, где опознаётся вердикт: если источник поменяется, менять только здесь.
 */
async function reviewVerdicts(ctx: Ctx, names: string[], headRuns: GhRun[], pull: GhPull, parent: string, mainAt: number, mergedAt: number): Promise<string[]> {
  const title = `review PR #${pull.number} @ ${pull.head.sha}`;
  const run = ownTargetRuns(headRuns, REVIEW_WORKFLOW, title, pull, mainAt).find(
    (r) => r.status === 'completed' && r.conclusion !== 'cancelled' && ms(r.updated_at) <= mergedAt,
  );
  if (!run) return names.map((n) => `вердикт «${n}» не найден: нет законченного запуска «${title}» не раньше ${short(parent)}`);
  const jobs = await latestJobs(ctx, run.id);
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
 * Слил ли PR робот (решение техлида, п. 5; правила PR #15): успешный запуск merge.yml на pull_request_target
 * с display_title «merge PR #N @ <голова>», head_sha = голова PR, созданный не раньше коммита родителя, слияние
 * внутри запуска, и в журнале ровно одна строка ROBOT-MERGED, где pr, head, base (= родитель) и main
 * (= merge_commit_sha) совпадают.
 */
async function robotMergeProblem(ctx: Ctx, headRuns: GhRun[], pull: GhPull, sha: string, parent: string, mainAt: number, mergedAt: number): Promise<string | null> {
  const title = `merge PR #${pull.number} @ ${pull.head.sha}`;
  const candidates = ownTargetRuns(headRuns, MERGE_WORKFLOW, title, pull, mainAt).filter((r) => runStart(r) - SLACK_MS <= mergedAt);
  if (candidates.length === 0) return `нет запуска «${title}» не раньше ${short(parent)} (родитель правки)`;
  let why = `запуск «${title}» не подтвердил слияние`;
  for (const run of candidates) {
    if (run.status !== 'completed') {
      if (ctx.now - runStart(run) < STUCK_MS) throw new Defer(`запуск merge.yml ${run.id} ещё идёт`);
      continue;
    }
    if (run.conclusion !== 'success' || !insideRun(run, mergedAt)) continue;
    const jobs = await latestJobs(ctx, run.id);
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
  const list = state.protectedList;
  const protectedTouched = list === null ? [...names] : names.filter((p) => isProtected(p, list));
  if (truncated) protectedTouched.push('(больше 300 файлов, список неполный)');
  const robotRules = truncated || names.some((p) => ROBOT_RULES.some((m) => p.startsWith(m)));
  const githubTouched = truncated || names.some((p) => p.startsWith('.github/'));
  const newProtectedList = truncated || names.includes(PROTECTED_LIST) ? await readProtectedAt(gh, item.sha) : undefined;
  const parent = item.parents[0] ?? '';
  const base = { sha: item.sha, protectedTouched, newProtectedList, newTrustedTree: null as string | null };

  if (list === null) {
    // Испорченный список защищённых путей = отказ (замечание безопасности, п. 4): не угадываем, что защищено.
    reasons.push(`список защищённых путей ${PROTECTED_LIST} в main не разобран`);
    return { ...base, kind: 'bad', reasons, pr: null };
  }

  if (item.parents.length !== 1) reasons.push('правка не squash (у неё не один родитель)');

  const pulls = (await gh.get<GhPull[]>(`/commits/${item.sha}/pulls`))?.body ?? [];
  const pull = pulls.find((p) => p.merge_commit_sha === item.sha && p.merged_at !== null) ?? null;
  if (!pull || pull.merged_at === null) {
    reasons.push('правка не связана с PR: прямой push в main');
    return { ...base, kind: 'bad', reasons, pr: null };
  }
  if (pull.base.ref !== MAIN) reasons.push(`PR #${pull.number} слит не в ${MAIN}`);
  const mergedAt = ms(pull.merged_at);

  // Дерево .github/ на самой правке: если она годная, запуски из main дальше пойдут с него — ему доверяем.
  const newTrustedTree = githubTouched ? await githubTreeAt(gh, item.sha, ctx.trees) : null;
  // Запасной путь (карточка 2.7): правка, которую владелец назвал в manual-approved, годная без разбора.
  if (robotRules && ctx.manual.has(item.sha)) return { ...base, newTrustedTree, kind: 'good', reasons: [], pr: pull.number };
  const events = await prEvents(gh, pull.number);
  const master = isMasterChange(env, pull, events.mergedBy);
  const manualOnly = truncated ? ['(больше 300 файлов, список неполный)'] : names.filter((p) => MANUAL_ONLY_FILES.includes(p));
  if (manualOnly.length > 0 && !master) {
    return {
      ...base,
      newTrustedTree,
      kind: 'manual',
      reasons: [`PR #${pull.number} меняет ${manualOnly.join(', ')}: робот такое не сливает, годной станет только через ${KEY_MANUAL}`],
      pr: pull.number,
    };
  }
  if (robotRules && !master) {
    const appCode = names.filter((p) => APP_CODE.some((d) => p.startsWith(d)));
    if (appCode.length > 0) reasons.push(`PR #${pull.number} меняет ${ROBOT_RULES.join(', ')} вместе с кодом приложения: ${appCode.join(', ')}`);
  }

  // Окно чужого workflow по всему репозиторию: от последнего пуша в голову PR до слияния (уточнение 3).
  // Запуски на голове PR появляются только после пуша этой головы: самый ранний из них — граница окна.
  // Нет ни одного запуска — окно без начала (строже).
  const allHeadRuns =
    (await gh.mustGet<{ workflow_runs: GhRun[] }>(`/actions/runs?head_sha=${pull.head.sha}&per_page=100`)).body
      .workflow_runs ?? [];
  const windowStart = Math.min(...allHeadRuns.map((r) => ms(r.created_at)));
  // Карточка 0.10 (#118, замечание безопасности С1): голова PR владельца публична, посторонний может положить её
  // в форк. Запуски из форка не считаются ни проверками, ни двойниками: проверки берутся только из запусков
  // этого репозитория, поэтому форк их не подменит, а помешать слиянию не сможет.
  const headRuns = allHeadRuns.filter((r) => !isForkRun(r, gh.repo));
  const scanned = ms(state.runsCursor.created);
  if (!(scanned >= mergedAt)) throw new Defer('запуски на момент слияния ещё не просмотрены');
  for (const f of state.foreignRuns) {
    const t = ms(f.created);
    if ((Number.isFinite(windowStart) ? t >= windowStart - SLACK_MS : true) && t <= mergedAt + SLACK_MS) {
      reasons.push(`между пушем и слиянием был запуск ${f.id} из чужого файла ${f.file}@${f.ref}`);
    }
  }

  // Двойники (правило merge.mjs): другой PR с той же головой — в любом состоянии и с любой базой. Робот такое
  // не сливает; запуски на этой голове нельзя однозначно отнести к PR. Открытый двойник по ветке задним числом
  // не проверить (состояние PR на момент слияния API не хранит) — это остаётся на роботе.
  const twinList = [
    ...((await gh.get<GhPull[]>(`/commits/${pull.head.sha}/pulls?per_page=100`))?.body ?? []),
    ...(pull.head.ref ? await pullsOfBranch(gh, pull.head.ref) : []),
  ];
  const twins = [
    ...new Map(
      twinList.filter((p) => p.number !== pull.number && p.head.sha === pull.head.sha && !isForkPull(p, gh.repo)).map((p) => [p.number, p]),
    ).values(),
  ];
  // Запуски PR-событий на этой голове из другой ветки = двойник (независимый проверяющий): его закрытый PR
  // не виден в /commits/<голова>/pulls, а поддельное ревью из его базы могло лечь на ту же голову.
  for (const r of headRuns) {
    if ((r.event === 'pull_request' || r.event === 'pull_request_target') && r.head_branch !== pull.head.ref) {
      reasons.push(`двойник: запуск ${r.id} (${r.event}) на голове ${short(pull.head.sha)} из ветки ${r.head_branch ?? '?'}, а не ${pull.head.ref ?? '?'}`);
    }
  }
  if (twins.length > 0) reasons.push(`двойник: ${twins.map((p) => `PR #${p.number}`).join(', ')} с той же головой ${short(pull.head.sha)}`);

  reasons.push(...events.changed);
  const ci = await ciProblems(ctx, ciChecks, headRuns, pull, mergedAt);
  if (master) {
    // Мастер вправе внедрить при красной, незаконченной и не начатой CI («всё равно»). Прощается только она.
    const good = reasons.length === 0;
    return { ...base, newTrustedTree: good ? newTrustedTree : null, kind: good ? 'good' : 'bad', reasons, pr: pull.number, master: ci.short };
  }
  reasons.push(...ci.problems);

  const mainAtIso =
    item.parentDate ?? (await gh.mustGet<GhCommit>(`/commits/${parent}`)).body.commit.committer?.date ?? undefined;
  const mainAt = ms(mainAtIso);
  if (!Number.isFinite(mainAt)) reasons.push(`дата коммита родителя ${short(parent)} неизвестна`);
  const treeProblem = await parentTreeProblem(ctx, parent, 'файлы робота');
  if (treeProblem) reasons.push(treeProblem);
  // Правила робота, сторож, выкатка — четыре проверки, даже если список защищённых путей их не называет.
  const required = [CHECK_REVIEW, ...(protectedTouched.length > 0 || robotRules ? [CHECK_SECURITY, CHECK_INDEPENDENT] : [])];
  reasons.push(...(await reviewVerdicts(ctx, required, headRuns, pull, parent, mainAt, mergedAt)));

  const robot = await robotMergeProblem(ctx, headRuns, pull, item.sha, parent, mainAt, mergedAt);
  if (robot && robotRules) {
    // Слил не робот (руками): как до карточки 2.7 — без тревоги, ждёт manual-approved (запасной путь).
    return {
      ...base,
      newTrustedTree,
      kind: 'manual',
      // Замечание безопасности С4: в отчёт идут и остальные причины, найденные при разборе.
      reasons: [`PR #${pull.number} задевает ${ROBOT_RULES.join(', ')} и слит не роботом (${robot}): годной станет только через ${KEY_MANUAL}`, ...reasons],
      pr: pull.number,
    };
  }
  if (robot) reasons.push(robot);

  const good = reasons.length === 0;
  return { ...base, newTrustedTree: good ? newTrustedTree : null, kind: good ? 'good' : 'bad', reasons, pr: pull.number };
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

function trust(state: State, tree: string | null): void {
  if (tree && !state.trustedTrees.includes(tree)) state.trustedTrees.push(tree);
}

/**
 * Учитывает разобранную правку. Годная — новая lastOk, её дереву .github/ доверяем. Ручная — ждёт manual-approved,
 * её дереву доверяем только после него (замечание безопасности, п. 1). После негодной (W4) всё идёт в afterBad:
 * годной дальше станет только правка из manual-approved.
 */
function record(state: State, d: Decided): void {
  if (state.afterBad !== null || d.kind === 'bad') {
    state.afterBad = [...(state.afterBad ?? []), d];
  } else if (d.kind === 'good') {
    trust(state, d.tree);
    state.lastOk = d.sha;
  } else {
    state.pendingManual.push(d);
    state.lastOk = d.sha;
  }
}

/**
 * Ручные решения Артёма (KV manual-approved). Ручная правка из списка — её дереву .github/ доверяем.
 * После негодной: берём ПОЗДНЕЙШУЮ правку из afterBad, названную в списке; она — новая lastOk, её дереву
 * .github/ доверяем, ждущие ручные правки до неё покрыты этим решением; правки после неё учитываются заново.
 */
async function resolveManual(ctx: Ctx): Promise<void> {
  const { state, manual } = ctx;
  const still: Decided[] = [];
  for (const d of state.pendingManual) {
    if (manual.has(d.sha)) trust(state, d.tree);
    else still.push(d);
  }
  state.pendingManual = still;
  const list = state.afterBad;
  if (list === null) return;
  let idx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (manual.has(list[i]?.sha ?? '')) {
      idx = i;
      break;
    }
  }
  const pick = list[idx];
  if (!pick) return;
  // Дерево .github/ на выбранной правке: с него пойдут запуски из main дальше. Не получили — решим в следующий раз.
  let tree: string | null;
  try {
    tree = await githubTreeAt(ctx.gh, pick.sha, ctx.trees);
  } catch (e) {
    console.error(`дерево .github/ у ${short(pick.sha)} не получено: ${String(e)}`);
    return;
  }
  state.afterBad = null;
  state.pendingManual = [];
  state.lastOk = pick.sha;
  trust(state, tree);
  for (const d of list.slice(idx + 1)) record(state, d);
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
  }
  record(state, { sha: v.sha, kind: v.kind, tree: v.newTrustedTree });
  if (v.master !== undefined && v.kind === 'good') {
    const how = v.master === null ? '' : `, ${v.master}`;
    keepLetter(
      env,
      state,
      `вышла правка Мастера ${short(v.sha)}${how}`,
      `Приложение Системы слило правку${how}.\nЕсли это были не вы: отключите приложение в GitHub и верните прежнюю версию.\n\n${verdictText(v, env.REPO)}`,
    );
  } else if (v.protectedTouched.length > 0 || v.kind === 'manual') {
    await sendMail(env, `правка защищённых файлов в main ${short(v.sha)}`, verdictText(v, env.REPO));
  }
  if (v.newProtectedList !== undefined) state.protectedList = v.newProtectedList;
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
  // Дальше годной станет только правка, которую Артём назовёт в manual-approved (как после негодной).
  state.afterBad = [];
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
    afterBad: null,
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
    state.afterBad ??= null;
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
    // Ручные решения до разбора (доверие дереву ручной правки нужно её последователям) и после (новые правки).
    await resolveManual(ctx);
    await processMain(ctx, alarm, now);
  } catch (e) {
    if (!(e instanceof BudgetExhausted)) errors.push(`main: ${String(e)}`);
  }
  await resolveManual(ctx);
  await sendLetters(env, state);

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

  if (
    alarm.length === 0 &&
    state.pendingManual.length === 0 &&
    state.afterBad === null &&
    state.lastOk !== null &&
    state.lastOk !== approved
  ) {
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
