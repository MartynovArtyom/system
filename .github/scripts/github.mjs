// Обращения робота к GitHub REST API (fetch из Node, без сторонних пакетов).
// Ключ — GITHUB_TOKEN задачи, права задаёт файл задачи в .github/workflows/.
import { readFileSync } from 'node:fs';
import { checkCases, classify, loadProtected, EXPECTED_FAIL_FILE } from './rules.mjs';

export function makeApi({ token, repo, baseUrl = 'https://api.github.com', fetchImpl = fetch }) {
  if (!token) throw new Error('нет GITHUB_TOKEN');
  if (!/^[^/]+\/[^/]+$/.test(repo ?? '')) throw new Error(`плохое имя репозитория: ${repo}`);
  async function call(method, path, body, accept = 'application/vnd.github+json') {
    const url = path.startsWith('http') ? path : `${baseUrl}/repos/${repo}${path}`;
    const res = await fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'system-robot',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    if (accept !== 'application/vnd.github+json') return text;
    return text ? JSON.parse(text) : null;
  }
  return {
    repo,
    get: (p, accept) => call('GET', p, undefined, accept),
    post: (p, b) => call('POST', p, b),
    put: (p, b) => call('PUT', p, b),
    patch: (p, b) => call('PATCH', p, b),
    /** Постранично: per_page=100&page=N (не через Link, чтобы не обрываться молча). */
    async all(path, pick = (x) => x) {
      const out = [];
      for (let page = 1; page <= 100; page++) {
        const sep = path.includes('?') ? '&' : '?';
        const chunk = pick(await call('GET', `${path}${sep}per_page=100&page=${page}`));
        out.push(...chunk);
        if (chunk.length < 100) return out;
      }
      throw new Error(`${path}: больше 100 страниц`);
    },
  };
}

/** Содержимое файла на правке ref; null, если файла нет. */
export async function getFile(api, path, ref) {
  try {
    const raw = await api.get(`/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`, 'application/vnd.github.raw+json');
    return raw;
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

async function getJson(api, path, ref) {
  const raw = await getFile(api, path, ref);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { __unparsable: true };
  }
}

/**
 * Собрать факты о PR и вынести итог правил. Список защищённых путей и пары проверки читаются
 * только с правки mainSha (main), никогда из головы PR (стык «робот — сторож», ред. 2, п. 1).
 * Перед использованием сопоставитель сверяется с парами: расхождение — ошибка, не слияние.
 */
export async function collectAndClassify(api, pr, mainSha) {
  const protectedRaw = await getFile(api, '.github/robot-protected.json', mainSha);
  const casesRaw = await getFile(api, '.github/robot-protected.cases.json', mainSha);
  if (protectedRaw === null || casesRaw === null) throw new Error(`в main (${mainSha}) нет списка защищённых путей или пар проверки`);
  const protectedList = loadProtected(JSON.parse(protectedRaw));
  const mismatch = checkCases(protectedList, JSON.parse(casesRaw));
  if (mismatch.length > 0) throw new Error(`сопоставитель расходится с robot-protected.cases.json: ${mismatch.join('; ')}`);

  const files = await api.all(`/pulls/${pr.number}/files`);
  if (files.length >= 3000) throw new Error('в PR 3000 файлов и больше: GitHub отдаёт не все, робот такой PR не разбирает');
  const headRef = pr.head.sha;
  const names = new Set(files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean)));

  const packageJsons = [];
  for (const p of names) {
    if (p === 'package.json' || p.endsWith('/package.json')) {
      packageJsons.push({ path: p, base: await getJson(api, p, mainSha), head: await getJson(api, p, headRef) });
    }
  }
  let expectedFail = null;
  if (names.has(EXPECTED_FAIL_FILE)) {
    expectedFail = { base: await getJson(api, EXPECTED_FAIL_FILE, mainSha), head: await getJson(api, EXPECTED_FAIL_FILE, headRef) };
  }
  return classify({ files, protectedList, packageJsons, expectedFail, title: pr.title });
}

/**
 * Откуда берётся каждая обязательная проверка: файл задачи, событие, имя job.
 * review.yml и merge.yml задают имя запуска (run-name) «<вид> PR #<номер> @ <полный хеш головы>»:
 * это «итог запуска», который виден через API (display_title) и пишется файлом из main.
 */
export const CHECK_SOURCES = {
  ci: { file: 'ci.yml', event: 'pull_request', job: 'ci', titled: false },
  review: { file: 'review.yml', event: 'pull_request_target', job: 'review', titled: true },
  'security-review': { file: 'review.yml', event: 'pull_request_target', job: 'security-review', titled: true },
  'independent-review': { file: 'review.yml', event: 'pull_request_target', job: 'independent-review', titled: true },
};

export const reviewRunTitle = (number, headSha) => `review PR #${number} @ ${headSha}`;

/**
 * Запуск относится к этому PR и к этой main: в run.pull_requests есть запись с номером PR, и у ВСЕХ
 * записей база mainBranch и base.sha = mainSha. Пусто или иначе — запуск не считается
 * (подмена базы PR, второй PR с той же головой и другой базой).
 */
export function linkedToMain(run, number, mainBranch, mainSha) {
  const prs = run.pull_requests ?? [];
  return prs.some((p) => p.number === number) && prs.every((p) => p.base?.ref === mainBranch && p.base?.sha === mainSha);
}

/**
 * Смены базы PR из ленты событий (base_ref_changed). run.pull_requests у запусков — живой, а не снимок:
 * после смены базы он показывает новую базу и у старых запусков (проверено на живом PR 12.12).
 * Поэтому PR, у которого база хоть раз менялась, робот не сливает: нельзя доказать, из какой ветки
 * взяты файлы робота в его запусках.
 */
export async function baseChanges(api, number) {
  const events = await api.all(`/issues/${number}/events`);
  return events.filter((e) => e.event === 'base_ref_changed').map((e) => `смена базы ${e.created_at ?? ''} (${e.actor?.login ?? '?'})`);
}

/**
 * Состояние обязательных проверок PR. Проверка опознаётся не по имени check-run, а по самому запуску
 * workflow: путь .github/workflows/<file>; событие; запуск связан с этим PR, с базой main и с base.sha = mainSha
 * (linkedToMain); head_sha запуска = голова PR (так GitHub ставит и для pull_request, и для
 * pull_request_target — проверено на живом PR 12.12); для review.yml ещё имя запуска с номером PR и
 * головой PR, и запуск создан не раньше коммита mainSha (дата коммиттера): база PR ни разу не менялась
 * (baseChanges, проверяет merge.mjs), значит файлы робота взяты из main на момент запуска, а не раньше
 * mainSha — ветка не отстаёт, позже mainSha в main ничего нет.
 * Запуски из других репозиториев (форк, head_repository ≠ repo или null) не считаются.
 * Затем — успешная job с нужным именем в последней попытке запуска.
 * Возвращает {state: 'success' | 'pending' | 'failure', lines: [...]}.
 */
export async function requiredChecksState(api, { number, headSha, mainSha, mainBranch = 'main', repo }, required, cache = new Map()) {
  if (!repo) throw new Error('requiredChecksState: не указан репозиторий');
  const memo = async (key, fn) => {
    if (!cache.has(key)) cache.set(key, await fn());
    return cache.get(key);
  };
  const lines = [];
  let state = 'success';
  const bump = (s) => {
    if (s === 'failure' || (s === 'pending' && state === 'success')) state = s;
  };
  for (const name of required) {
    const src = CHECK_SOURCES[name];
    if (!src) throw new Error(`неизвестная обязательная проверка ${name}`);
    const path = `.github/workflows/${src.file}`;
    const query = `event=${src.event}&head_sha=${headSha}`;
    const runs = (await api.get(`/actions/workflows/${src.file}/runs?${query}&per_page=100`)).workflow_runs ?? [];
    const title = reviewRunTitle(number, headSha);
    const mine = runs
      .filter((r) => r.path === path && r.event === src.event)
      // Карточка 0.10 (#118, С1): только запуски из этого репозитория. Запуск из форка на той же голове
      // (голова PR владельца публична) не может ни подменить проверку, ни заслонить свой запуск.
      .filter((r) => r.head_repository?.full_name === repo)
      .filter((r) => r.head_sha === headSha && (!src.titled || r.display_title === title))
      .sort((a, b) => b.id - a.id);
    if (mine.length === 0) {
      lines.push(`${name}: запуска нет (ждём)`);
      bump('pending');
      continue;
    }
    const run = mine[0];
    if (src.titled) {
      const mainAt = await memo(`commit:${mainSha}`, async () => (await api.get(`/commits/${mainSha}`)).commit?.committer?.date);
      if (!mainAt || !(Date.parse(run.created_at) >= Date.parse(mainAt))) {
        lines.push(`${name}: запуск ${run.id} создан ${run.created_at}, раньше проверенной main ${mainSha} (${mainAt ?? 'дата неизвестна'}): файлы робота могли быть старые — перезапустите проверку`);
        bump('failure');
        continue;
      }
    }
    if (!linkedToMain(run, number, mainBranch, mainSha)) {
      lines.push(`${name}: запуск ${run.id} не связан с этим PR на базе ${mainBranch}@${mainSha} — не считается, перезапустите проверку`);
      bump('failure');
      continue;
    }
    if (run.status !== 'completed') {
      lines.push(`${name}: идёт (запуск ${run.id})`);
      bump('pending');
      continue;
    }
    const jobs = await memo(`jobs:${run.id}:${run.run_attempt}`, () => api.all(`/actions/runs/${run.id}/jobs?filter=latest`, (r) => r.jobs));
    const job = jobs.find((j) => j.name === src.job);
    if (!job) {
      lines.push(`${name}: в запуске ${run.id} нет job «${src.job}»`);
      bump('failure');
      continue;
    }
    lines.push(`${name}: ${job.conclusion} (запуск ${run.id})`);
    if (job.conclusion !== 'success') bump('failure');
  }
  return { state, lines };
}

export function readEvent() {
  return JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
}

export function apiFromEnv() {
  return makeApi({ token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY });
}

/**
 * Комментарий в PR, не чаще одного на голову и вид (метка в тексте). Считаются только комментарии самого робота
 * (github-actions[bot]): чужой комментарий с той же меткой не заглушит робота (карточка 0.10, публичный репозиторий).
 */
export async function commentOnce(api, number, marker, body) {
  const comments = await api.all(`/issues/${number}/comments`);
  if (comments.some((c) => c.user?.login === 'github-actions[bot]' && c.user?.type === 'Bot' && c.body?.includes(marker))) return false;
  await api.post(`/issues/${number}/comments`, { body: `${body}\n\n${marker}` });
  return true;
}
