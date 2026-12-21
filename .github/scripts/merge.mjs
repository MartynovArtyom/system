// Задача слияния робота (merge.yml, событие pull_request_target, файл из main).
// Сливает PR squash-ем через API ключом GITHUB_TOKEN, только если:
//  - PR в main из этого же репозитория, не черновик, ветка не отстаёт от main;
//  - правила не нарушены (код + приёмочные тесты; пометки в tests/expected-fail.json: с кодом — только снять свои, без кода — ещё и добавить);
//  - зелёные обязательные проверки приложения GitHub Actions: ci, review, а если PR трогает защищённые
//    файлы или зону безопасности — ещё security-review и independent-review (см. rules.mjs).
// Код PR здесь не запускается и не скачивается: только API.
import { appendFileSync } from 'node:fs';
import { apiFromEnv, baseChanges, collectAndClassify, commentOnce, readEvent, requiredChecksState } from './github.mjs';

const POLL_SECONDS = Number(process.env.ROBOT_POLL_SECONDS ?? 30);
const WAIT_MINUTES = Number(process.env.ROBOT_WAIT_MINUTES ?? 40);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

/**
 * Двойники: другие PR с той же головой или той же головной веткой (обход ci вторым PR).
 * Источники: открытые PR, GET /commits/{head}/pulls (любое состояние) и /pulls?state=all&head=owner:ref.
 * Отказ: любой другой PR с той же головой — в любом состоянии и с любой базой (базу двойника могли
 * сменить на main перед закрытием); по той же ветке с другой головой — только открытый;
 * любой запуск workflow на этой голове из другой ветки (вторая опора, через /actions/runs?head_sha=).
 * PR и запуски из форка (другой репозиторий или удалённый форк, repo = null) — не двойники (карточка 0.10, #118,
 * С1): голова PR владельца публична, иначе любой посторонний мог бы остановить слияние. Подменить проверку форк
 * не может: requiredChecksState берёт только запуски из этого репозитория. Такие находки идут в журнал.
 */
export async function twinPrs(api, pr) {
  const repoFull = pr.head.repo?.full_name ?? '';
  const owner = pr.head.repo?.owner?.login ?? repoFull.split('/')[0];
  const byHead = (ref) => api.all(`/pulls?state=all&head=${encodeURIComponent(`${owner}:${ref}`)}`);
  const lists = await Promise.all([api.all('/pulls?state=open'), api.all(`/commits/${pr.head.sha}/pulls`), byHead(pr.head.ref)]);
  const isFork = (repo) => repo === null || (repo !== undefined && repo.full_name !== repoFull);
  const seen = new Map();
  for (const p of lists.flat()) {
    if (!p || p.number === pr.number || seen.has(p.number)) continue;
    if (isFork(p.head?.repo)) {
      if (p.head?.sha === pr.head.sha) console.log(`не двойник: PR #${p.number} из форка ${p.head?.repo?.full_name ?? '(удалён)'} на этой голове`);
      continue;
    }
    seen.set(p.number, p);
  }
  const twins = [...seen.values()]
    .filter((p) => p.head?.sha === pr.head.sha || (p.state === 'open' && p.head?.ref === pr.head.ref && p.head?.repo?.full_name === repoFull))
    .map((p) => `PR #${p.number} (${p.state}, ветка ${p.head?.ref}, голова ${p.head?.sha}, база ${p.base?.ref})`);

  // Вторая опора: запуски на этой голове из других веток. Каждая такая ветка — двойник,
  // даже закрытый и даже если /commits/{голова}/pulls его не показал.
  const runs = (await api.get(`/actions/runs?head_sha=${pr.head.sha}&per_page=100`)).workflow_runs ?? [];
  // Запуски на workflow_run (merge-trigger.yml) — не от ветки: GitHub ставит им ветку по умолчанию. Не двойники.
  const onHeadAll = runs.filter((r) => r.head_sha === pr.head.sha && r.event !== 'workflow_run');
  for (const r of onHeadAll.filter((x) => isFork(x.head_repository))) {
    console.log(`не двойник: запуск ${r.id ?? '?'} на этой голове из форка ${r.head_repository?.full_name ?? '(удалён)'} (ветка ${r.head_branch})`);
  }
  const onHead = onHeadAll.filter((r) => !isFork(r.head_repository));
  const branches = [
    ...new Set(onHead.filter((r) => r.head_branch && r.head_branch !== pr.head.ref && (r.head_repository?.full_name ?? repoFull) === repoFull).map((r) => r.head_branch)),
  ];
  for (const branch of branches) {
    const prs = (await byHead(branch)).filter((p) => p.number !== pr.number);
    if (prs.length === 0) twins.push(`ветка ${branch}: на этой голове есть запуски, PR не найден`);
    for (const p of prs) twins.push(`PR #${p.number} (${p.state}, ветка ${branch}: запуски на этой голове, база ${p.base?.ref})`);
  }
  return twins;
}

/**
 * Решение по одному PR. Возвращает 'merged', 'refused:<причина>' или 'skipped'.
 * opts: { sleep, pollSeconds, waitMinutes, githubSha } — подменяются в тестах (githubSha вместо GITHUB_SHA).
 */
export async function runMerge(api, event, opts = {}) {
  const wait = opts.sleep ?? sleep;
  const pollSeconds = opts.pollSeconds ?? POLL_SECONDS;
  const waitMinutes = opts.waitMinutes ?? WAIT_MINUTES;
  const number = event.pull_request.number;
  const eventHead = event.pull_request.head.sha;
  const repoInfo = await api.get('');
  const mainBranch = repoInfo.default_branch;

  let pr = await api.get(`/pulls/${number}`);
  const marker = (kind) => `<!-- robot-merge:${kind}:${pr.head.sha} -->`;
  const refuse = async (kind, title, lines) => {
    const body = `**Робот: не сливаю.** ${title}\n\n${lines.map((l) => `- ${l}`).join('\n')}`;
    summary(body);
    await commentOnce(api, number, marker(kind), body);
    return `refused:${kind}`;
  };
  const skip = (text) => {
    summary(text);
    return 'skipped';
  };

  if (pr.head.sha !== eventHead) {
    return skip(`Голова PR уже ${pr.head.sha}, а запуск — для ${eventHead}. Решает более новый запуск.`);
  }
  if (pr.state !== 'open') return skip('PR закрыт.');
  if (pr.draft) return skip('PR — черновик, не сливаю.');
  if (pr.base.ref !== mainBranch) return refuse('base', `PR не в ${mainBranch}.`, [`база PR: ${pr.base.ref}`]);
  if (pr.head.repo?.full_name !== api.repo) return refuse('fork', 'PR из чужого репозитория.', [pr.head.repo?.full_name ?? 'неизвестно']);
  // Карточка 0.10 (#118, публичный репозиторий): сливаются только PR владельца репозитория. Задача и так не
  // запускается для чужих (условие в merge.yml); здесь — вторая проверка, без комментария в чужой PR.
  const owner = api.repo.split('/')[0];
  if (pr.user?.login !== owner || pr.user?.type !== 'User') return skip(`PR открыл не владелец репозитория (${pr.user?.login ?? 'неизвестно'}): робот такие не сливает.`);

  // Свежая main: робот сливает только ветку, в которой уже есть последняя правка main.
  const cmp = await api.get(`/compare/${encodeURIComponent(mainBranch)}...${pr.head.sha}`);
  const mainSha = cmp.base_commit.sha;
  // Файлы робота в этом запуске взяты из main на момент события (GITHUB_SHA у pull_request_target). Перезапуск
  // (merge-trigger.yml или кнопка) может прийти когда угодно: сливаем, только если это та же main, что сейчас.
  const robotSha = opts.githubSha ?? process.env.GITHUB_SHA;
  if (robotSha !== mainSha) {
    return refuse('moved', `Файлы робота в этом запуске — с правки ${robotSha ?? 'неизвестно'}, а ${mainBranch} сейчас ${mainSha}: решает запуск на свежей main.`, [
      'обновите ветку: новый push запустит проверки на свежей main',
    ]);
  }
  if (cmp.behind_by > 0) {
    return refuse('behind', `Ветка отстаёт от ${mainBranch} на ${cmp.behind_by} правок: обновите её, проверки пройдут заново.`, [
      'робот сливает только то, что проверено поверх свежей main',
    ]);
  }

  const verdict = await collectAndClassify(api, pr, mainSha);
  summary(`main: ${mainSha}. Файлов в PR: ${verdict.files.length}. Карточка по заголовку: ${verdict.card ?? 'не найдена'}.`);
  if (verdict.protectedHits.length > 0) {
    summary(`Защищённые файлы (нужны security-review и independent-review):\n${verdict.protectedHits.map((l) => `- ${l}`).join('\n')}`);
  }
  if (verdict.securityHits.length > 0) {
    summary(`Зона безопасности (нужен security-review):\n${verdict.securityHits.map((l) => `- ${l}`).join('\n')}`);
  }
  if (verdict.refusals.length > 0) {
    return refuse('rules', 'PR нарушает правила, его смотрит независимый проверяющий (вне робота).', verdict.refusals);
  }
  if (verdict.neverMergeHits.length > 0) {
    return refuse(
      'never',
      'PR меняет ops/server/smoke.sh: сервер запускает его из каталога версии от пользователя с доступом к docker, поэтому такой PR робот пока не сливает (замечание безопасности В2 по #158). Сливает человек, сторож ждёт manual-approved.',
      verdict.neverMergeHits,
    );
  }
  if (verdict.robotRulesHits.length > 0) {
    // Карточка 2.7 (#158): правила робота, сторож и выкатка сливаются роботом, как любой защищённый PR, —
    // при четырёх зелёных проверках (требует classify: protectedHits → security-review и independent-review).
    summary(`PR меняет правила робота, сторож или выкатку (нужны четыре проверки):\n${verdict.robotRulesHits.map((l) => `- ${l}`).join('\n')}`);
  }

  const changed = await baseChanges(api, number);
  if (changed.length > 0) {
    return refuse('base-changed', 'У PR менялась база: нельзя доказать, что проверки шли на файлах робота из main. Откройте новый PR сразу в main.', changed);
  }

  const twins = await twinPrs(api, pr);
  if (twins.length > 0) {
    return refuse('twin', 'Есть другой PR с той же веткой или той же головой (с той же головой — в любом состоянии, с той же веткой — открытый): проверки нельзя однозначно отнести к этому PR.', twins);
  }

  summary(`Обязательные проверки: ${verdict.requiredChecks.join(', ')}.`);
  const deadline = Date.now() + waitMinutes * 60_000;
  const cache = new Map();
  let last;
  for (;;) {
    pr = await api.get(`/pulls/${number}`);
    if (pr.base.ref !== mainBranch) {
      return refuse('base', `Пока шли проверки, базу PR сменили на ${pr.base.ref}.`, ['робот сливает только PR в main']);
    }
    if (pr.head.sha !== eventHead || pr.state !== 'open') {
      return skip('Пока ждал, PR изменился или закрылся. Решает более новый запуск.');
    }
    last = await requiredChecksState(api, { number, headSha: pr.head.sha, mainSha, mainBranch, repo: api.repo }, verdict.requiredChecks, cache);
    if (last.state !== 'pending') break;
    if (Date.now() > deadline) {
      return refuse('timeout', `За ${waitMinutes} минут проверки не закончились. Перезапустите эту задачу, когда они пройдут.`, last.lines);
    }
    await wait(pollSeconds * 1000);
  }
  if (last.state !== 'success') return refuse('checks', 'Не все обязательные проверки зелёные.', last.lines);

  summary(`Все проверки зелёные:\n${last.lines.map((l) => `- ${l}`).join('\n')}`);
  const changedLate = await baseChanges(api, number);
  if (changedLate.length > 0) {
    return refuse('base-changed', 'Пока шли проверки, у PR меняли базу.', changedLate);
  }
  const twinsLate = await twinPrs(api, pr);
  if (twinsLate.length > 0) {
    return refuse('twin', 'Пока шли проверки, появился другой PR с той же веткой или той же головой (с той же головой — в любом состоянии, с той же веткой — открытый).', twinsLate);
  }
  const again = await api.get(`/compare/${encodeURIComponent(mainBranch)}...${pr.head.sha}`);
  if (again.behind_by > 0 || again.base_commit.sha !== mainSha) {
    return refuse('moved', `Пока шли проверки, ${mainBranch} ушла вперёд: обновите ветку, проверки пройдут заново.`, [
      `проверено поверх ${mainSha}, сейчас ${again.base_commit.sha}`,
    ]);
  }
  const res = await api.put(`/pulls/${number}/merge`, {
    merge_method: 'squash',
    sha: pr.head.sha,
    commit_title: `${pr.title} (#${number})`,
  });
  // Итог запуска для сторожа: полный хеш коммита main и номер PR (стык, ред. 2, п. 3).
  // Итог задачи (summary) через REST API не читается, поэтому строка ROBOT-MERGED есть и в журнале запуска.
  console.log(`ROBOT-MERGED pr=${number} head=${pr.head.sha} base=${mainSha} main=${res.sha}`);
  summary(`Слито: PR #${number}, голова ${pr.head.sha}, проверено поверх ${mainSha} → коммит main ${res.sha}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `merged_sha=${res.sha}\npr=${number}\nbase=${mainSha}\n`);
  return 'merged';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMerge(apiFromEnv(), readEvent())
    .then((outcome) => {
      if (outcome.startsWith('refused')) process.exitCode = 1;
    })
    .catch((e) => {
      console.error(e);
      summary(`Ошибка робота: ${e.message}`);
      process.exitCode = 1;
    });
}
