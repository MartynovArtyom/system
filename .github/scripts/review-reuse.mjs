// Повторное использование вердикта ревьюера (карточка 0.9, #116; владелец: лишний лимит Claude не тратить).
// Если новая голова PR отличается от уже проверенной только слиянием main — то есть старая голова её предок и
// diff PR к main тот же самый, — ревьюер не вызывается: задача этого вида ставит тот же итог, что был.
// «Тот же diff» строго: те же файлы, статусы, старые имена, тексты правок и хеши содержимого файлов после правки
// (если main менял тот же файл, хеш другой — ревью заново). Любая ошибка или неясность — ревьюер вызывается.
// Вердикт для merge.mjs и сторожа по-прежнему — итог задачи с постоянным именем в запуске «review PR #N @ голова».
// Происхождение старого запуска (независимый проверяющий, #118): переносится только вердикт запуска, чей
// review.yml взят из main — PR в main, база ни разу не менялась (base_ref_changed, то же правило, что в merge.mjs),
// запуск связан с этим PR с базой main и сделан из ветки этого репозитория. Иначе запуск с тем же путём и
// именем можно получить, временно сменив базу PR на ветку с подложенным review.yml.
// Правила ревьюера (REVIEW_RULES) в main менялись после старого запуска — тоже ревью заново.
// Код PR не скачивается и не запускается: только API.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { apiFromEnv, baseChanges, commentOnce, readEvent, reviewRunTitle } from './github.mjs';

const REVIEW_PATH = '.github/workflows/review.yml';
const KINDS = new Set(['review', 'security-review', 'independent-review']);
const HEX40 = /^[0-9a-f]{40}$/;
// Правила ревьюера в main: подсказки, шаги вызова, сборка задания. Сменились после старого запуска — ревью заново
// (замечание безопасности Н1, #118).
export const REVIEW_RULES = ['.github/prompts', '.github/actions/claude-review', '.github/scripts/review-input.mjs'];

/** Время последней правки правил ревьюера в main (ms). null — не узнать. */
export async function rulesChangedAt(api, mainSha) {
  let latest = 0;
  for (const path of REVIEW_RULES) {
    const list = await api.get(`/commits?sha=${mainSha}&path=${encodeURIComponent(path)}&per_page=1`);
    if (!Array.isArray(list)) return null;
    if (list.length === 0) continue;
    const t = Date.parse(list[0].commit?.committer?.date ?? '');
    if (!Number.isFinite(t)) return null;
    latest = Math.max(latest, t);
  }
  return latest;
}

/** Отпечаток diff PR: compare base...head (от общей базы). null — нельзя сравнить надёжно. */
export async function diffPrint(api, base, head) {
  const c = await api.get(`/compare/${base}...${head}`);
  const files = c.files ?? [];
  // compare отдаёт не больше 300 файлов; без хеша содержимого сравнивать нельзя.
  if (files.length === 0 || files.length >= 300 || files.some((f) => !HEX40.test(f.sha ?? ''))) return null;
  const rows = files
    .map((f) => [f.filename, f.previous_filename ?? '', f.status, f.sha, f.patch ?? null])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/**
 * Ищет уже проверенную голову этого PR с тем же diff к main. Возвращает { from, run, lines } или { from: null, lines }.
 * pr: { number, head, headRef, kind, mainSha, baseRef, mainBranch, repo }.
 */
export async function findReusable(api, pr, opts = {}) {
  const max = opts.maxCandidates ?? 10;
  const lines = [];
  const { number, head, headRef, kind, mainSha, baseRef, mainBranch, repo } = pr;
  if (!KINDS.has(kind) || !HEX40.test(head ?? '') || !HEX40.test(mainSha ?? '') || !Number.isInteger(number) || !headRef
    || !mainBranch || !repo) {
    lines.push('неполные данные — ревьюер вызывается');
    return { from: null, lines };
  }
  if (baseRef !== mainBranch) {
    lines.push(`база PR ${baseRef ?? '?'}, а не ${mainBranch} — ревьюер вызывается`);
    return { from: null, lines };
  }
  const changed = await baseChanges(api, number);
  if (changed.length > 0) {
    lines.push(`у PR менялась база (${changed.join('; ')}) — старым запускам не верю, ревьюер вызывается`);
    return { from: null, lines };
  }
  const now = await diffPrint(api, mainSha, head);
  if (!now) {
    lines.push('diff не сравнить (пусто, ≥ 300 файлов или нет хеша файла) — ревьюер вызывается');
    return { from: null, lines };
  }
  const rulesAt = await rulesChangedAt(api, mainSha);
  if (rulesAt === null) {
    lines.push('время правки правил ревьюера в main не узнать — ревьюер вызывается');
    return { from: null, lines };
  }
  const runs = (await api.get(`/actions/workflows/review.yml/runs?event=pull_request_target&branch=${encodeURIComponent(headRef)}&per_page=50`)).workflow_runs ?? [];
  const seen = new Set();
  const candidates = runs
    .filter((r) => r.event === 'pull_request_target' && r.path === REVIEW_PATH && r.status === 'completed'
      && HEX40.test(r.head_sha ?? '') && r.head_sha !== head && r.display_title === reviewRunTitle(number, r.head_sha)
      && r.head_repository?.full_name === repo
      && (r.pull_requests ?? []).some((p) => p.number === number)
      && (r.pull_requests ?? []).every((p) => p.base?.ref === mainBranch))
    .sort((a, b) => b.id - a.id)
    .filter((r) => (seen.has(r.head_sha) ? false : (seen.add(r.head_sha), true)))
    .slice(0, max);
  for (const r of candidates) {
    if (!(Date.parse(r.created_at ?? '') > rulesAt)) {
      lines.push(`${r.head_sha.slice(0, 7)}: запуск ${r.id} старше последней правки правил ревьюера в main — не переношу`);
      continue;
    }
    try {
      const jobs = await api.all(`/actions/runs/${r.id}/jobs?filter=latest`, (x) => x.jobs ?? []);
      const job = jobs.find((j) => j.name === kind);
      if (!job || job.status !== 'completed' || job.conclusion !== 'success') {
        lines.push(`${r.head_sha.slice(0, 7)}: «${kind}» там не принято`);
        continue;
      }
      const anc = await api.get(`/compare/${r.head_sha}...${head}`);
      if (anc.status !== 'ahead' || anc.behind_by !== 0) {
        lines.push(`${r.head_sha.slice(0, 7)}: не предок новой головы (${anc.status})`);
        continue;
      }
      const then = await diffPrint(api, mainSha, r.head_sha);
      if (then !== now) {
        lines.push(`${r.head_sha.slice(0, 7)}: diff к main другой`);
        continue;
      }
      lines.push(`${r.head_sha.slice(0, 7)}: «${kind}» принято в запуске ${r.id}, diff к main тот же — вердикт переносится`);
      return { from: r.head_sha, run: r.id, lines };
    } catch (e) {
      lines.push(`${r.head_sha.slice(0, 7)}: не проверить (${e.status ?? e.message}) — пропускаю`);
    }
  }
  lines.push('проверенной головы с тем же diff нет — ревьюер вызывается');
  return { from: null, lines };
}

async function main() {
  const ev = readEvent();
  const pull = ev.pull_request;
  const kind = process.env.REVIEW_KIND;
  let res = { from: null, lines: [] };
  try {
    const api = apiFromEnv();
    const mainSha = (await api.get(`/git/ref/heads/${ev.repository.default_branch}`)).object.sha;
    res = await findReusable(api, {
      number: pull.number, head: pull.head.sha, headRef: pull.head.ref, kind, mainSha,
      baseRef: pull.base.ref, mainBranch: ev.repository.default_branch, repo: ev.repository.full_name,
    });
    if (res.from) {
      await commentOnce(api, pull.number, `<!-- review-reuse ${kind} ${pull.head.sha} -->`,
        `**${kind}: принято** — перенесено с ${res.from} (запуск ${res.run}): новая голова отличается только слиянием main, diff к main тот же. Ревьюер не вызывался.`);
    }
  } catch (e) {
    res = { from: null, lines: [...res.lines, `ошибка (${e.status ?? e.message}) — ревьюер вызывается`] };
  }
  res.lines.forEach((l) => console.log(l));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `reused=${res.from ? 'true' : 'false'}\n`);
  if (res.from && process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**${kind}: принято** — вердикт перенесён с ${res.from} (запуск ${res.run}), diff к main тот же.\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
