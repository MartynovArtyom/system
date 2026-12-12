// Задача слияния робота (merge.yml, событие pull_request_target, файл из main).
// Сливает PR squash-ем через API ключом GITHUB_TOKEN, только если:
//  - PR в main из этого же репозитория, не черновик, ветка не отстаёт от main;
//  - правила не нарушены (код + приёмочные тесты; пометки в tests/expected-fail.json: с кодом — только снять свои, без кода — ещё и добавить);
//  - зелёные обязательные проверки приложения GitHub Actions: ci, review, а если PR трогает защищённые
//    файлы или зону безопасности — ещё security-review и independent-review (см. rules.mjs).
// Код PR здесь не запускается и не скачивается: только API.
import { appendFileSync } from 'node:fs';
import { apiFromEnv, collectAndClassify, commentOnce, readEvent, requiredChecksState } from './github.mjs';

const POLL_SECONDS = Number(process.env.ROBOT_POLL_SECONDS ?? 30);
const WAIT_MINUTES = Number(process.env.ROBOT_WAIT_MINUTES ?? 40);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

/** Другие открытые PR с той же головной веткой или той же головой (обход ci вторым PR). */
export async function otherOpenPrs(api, pr) {
  const open = await api.all('/pulls?state=open');
  return open
    .filter((p) => p.number !== pr.number)
    .filter((p) => p.head?.sha === pr.head.sha || (p.head?.ref === pr.head.ref && p.head?.repo?.full_name === pr.head.repo?.full_name))
    .map((p) => `PR #${p.number} (ветка ${p.head?.ref}, голова ${p.head?.sha})`);
}

/**
 * Решение по одному PR. Возвращает 'merged', 'refused:<причина>' или 'skipped'.
 * opts: { sleep, pollSeconds, waitMinutes } — подменяются в тестах.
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

  // Свежая main: робот сливает только ветку, в которой уже есть последняя правка main.
  const cmp = await api.get(`/compare/${encodeURIComponent(mainBranch)}...${pr.head.sha}`);
  const mainSha = cmp.base_commit.sha;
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
      'PR задевает .github/, ops/watcher/ или ops/server/: такой PR робот не сливает никогда. Сливает тимлид после «принято» независимого проверяющего.',
      verdict.neverMergeHits,
    );
  }

  const twins = await otherOpenPrs(api, pr);
  if (twins.length > 0) {
    return refuse('twin', 'Есть другой открытый PR с той же веткой или той же головой: проверки нельзя однозначно отнести к этому PR.', twins);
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
    last = await requiredChecksState(api, { number, headSha: pr.head.sha, mainSha, mainBranch }, verdict.requiredChecks, cache);
    if (last.state !== 'pending') break;
    if (Date.now() > deadline) {
      return refuse('timeout', `За ${waitMinutes} минут проверки не закончились. Перезапустите эту задачу, когда они пройдут.`, last.lines);
    }
    await wait(pollSeconds * 1000);
  }
  if (last.state !== 'success') return refuse('checks', 'Не все обязательные проверки зелёные.', last.lines);

  summary(`Все проверки зелёные:\n${last.lines.map((l) => `- ${l}`).join('\n')}`);
  const twinsLate = await otherOpenPrs(api, pr);
  if (twinsLate.length > 0) {
    return refuse('twin', 'Пока шли проверки, появился другой открытый PR с той же веткой или той же головой.', twinsLate);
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
