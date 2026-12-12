// review.yml: вердикт ревьюера → комментарий в PR и итог job (успех = «принято», провал = «вернуть»).
// Комментарий пишет этот скрипт ключом задачи; у самого Claude инструментов нет.
// Вход: VERDICT_JSON (structured_output claude-code-action), REVIEW_KIND, PR_NUMBER, HEAD_SHA.
import { appendFileSync } from 'node:fs';
import { apiFromEnv } from './github.mjs';

const TITLES = { review: 'Ревьюер', 'security-review': 'Ревьюер безопасности', 'independent-review': 'Независимый проверяющий' };

export function parseVerdict(raw) {
  let v;
  try {
    v = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, text: 'ревьюер вернул не JSON' };
  }
  if (v.verdict !== 'принято' && v.verdict !== 'вернуть') return { ok: false, text: 'ревьюер не дал вердикт «принято» или «вернуть»' };
  const text = typeof v.comment === 'string' && v.comment.trim() ? v.comment.trim() : '(без комментария)';
  return { ok: v.verdict === 'принято', verdict: v.verdict, text };
}

async function main() {
  const kind = process.env.REVIEW_KIND;
  const number = Number(process.env.PR_NUMBER);
  const head = process.env.HEAD_SHA;
  const v = parseVerdict(process.env.VERDICT_JSON);
  const title = TITLES[kind] ?? kind;
  const head1 = v.verdict ? `**${title}: ${v.verdict}.**` : `**${title}: вердикта нет — не «принято».**`;
  // Текст ревьюера — это вывод модели, прочитавшей PR; обрезаем, чтобы не раздувать обсуждение.
  const body = `${head1} Голова ${head}.\n\n${v.text.slice(0, 20000)}\n\n<!-- robot-review:${kind}:${head} -->`;
  const api = apiFromEnv();
  await api.post(`/issues/${number}/comments`, { body });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${head1}\n`);
  if (!v.ok) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
