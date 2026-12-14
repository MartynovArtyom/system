// merge-trigger.yml (карточка 0.8, #114): ci закончился успешно → перезапуск запуска merge.yml этого PR.
// Сам ничего не проверяет и не сливает: решение принимает merge.mjs в перезапуске, по тем же правилам.
// Зачем так: раньше merge.yml стоял на машине и ждал ci (минуты Actions шли за ожидание). Теперь первая
// попытка merge.yml пропускает задачу (0 минут), а перезапуск идёт, когда ci уже закончился. Запуск
// merge.yml остаётся тем же (pull_request_target, файл из main, имя «merge PR #N @ голова», голова PR):
// сторож опознаёт его, как раньше, по последней попытке.
// Код PR не скачивается и не запускается: только API.
import { apiFromEnv, readEvent } from './github.mjs';

export const mergeRunTitle = (number, headSha) => `merge PR #${number} @ ${headSha}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Перезапуск merge.yml для каждого PR запуска ci. Возвращает строки журнала.
 * opts: { sleep, tries, pauseMs } — подменяются в тестах.
 */
export async function triggerMerge(api, event, opts = {}) {
  const wait = opts.sleep ?? sleep;
  const tries = opts.tries ?? 12;
  const pauseMs = opts.pauseMs ?? 10_000;
  const wr = event.workflow_run;
  const out = [];
  if (!wr || wr.event !== 'pull_request' || wr.conclusion !== 'success') {
    out.push(`не тот запуск: событие ${wr?.event}, итог ${wr?.conclusion}`);
    return out;
  }
  // Будит только запуск файла ci.yml (имя «ci» может носить любой файл); решение всё равно за merge.mjs.
  if (wr.path !== '.github/workflows/ci.yml') {
    out.push(`не тот файл: ${wr.path}`);
    return out;
  }
  // Карточка 0.10 (#118, публичный репозиторий): только ci по ветке этого репозитория, запущенный владельцем.
  // Задача и так пропускается для чужих (условие в merge-trigger.yml), а merge.yml сам проверяет автора PR.
  const owner = api.repo.split('/')[0];
  if (wr.head_repository?.full_name !== api.repo || wr.actor?.login !== owner || wr.actor?.type !== 'User') {
    out.push(`не наш ci: ветка из ${wr.head_repository?.full_name ?? '?'}, запустил ${wr.actor?.login ?? '?'}`);
    return out;
  }
  const head = wr.head_sha;
  if (!/^[0-9a-f]{40}$/.test(head ?? '')) {
    out.push(`плохая голова: ${head}`);
    return out;
  }
  const numbers = [...new Set((wr.pull_requests ?? []).map((p) => p.number).filter(Number.isInteger))];
  if (numbers.length === 0) {
    out.push(`у запуска ci ${wr.id} нет PR этого репозитория: сливать нечего`);
    return out;
  }
  for (const number of numbers) {
    const title = mergeRunTitle(number, head);
    let run = null;
    for (let i = 0; i < tries; i++) {
      const runs = (await api.get(`/actions/workflows/merge.yml/runs?event=pull_request_target&head_sha=${head}&per_page=20`)).workflow_runs ?? [];
      run = runs
        .filter((r) => r.display_title === title && r.head_sha === head && r.event === 'pull_request_target' && r.path === '.github/workflows/merge.yml')
        .sort((a, b) => b.id - a.id)[0] ?? null;
      if (run && run.status === 'completed') break;
      if (i < tries - 1) await wait(pauseMs);
    }
    if (!run) {
      out.push(`PR #${number}: запуска «${title}» нет — нечего перезапускать`);
      continue;
    }
    if (run.status !== 'completed') {
      out.push(`PR #${number}: запуск ${run.id} ещё ${run.status} — не перезапускаю`);
      continue;
    }
    await api.post(`/actions/runs/${run.id}/rerun`, {});
    out.push(`PR #${number}: перезапущен ${run.id} (была попытка ${run.run_attempt ?? '?'})`);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  triggerMerge(apiFromEnv(), readEvent())
    .then((lines) => lines.forEach((l) => console.log(l)))
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}
