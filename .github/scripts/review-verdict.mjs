// review.yml: вердикт ревьюера → комментарий в PR и итог job (успех = «принято», провал = «вернуть»).
// Комментарий пишет этот скрипт ключом задачи; у самого Claude инструментов нет.
// Вход: VERDICT_FILE (structured_output из review-run.mjs), EXECUTION_FILE, REVIEW_KIND, PR_NUMBER, HEAD_SHA.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { apiFromEnv } from './github.mjs';

const TITLES = { review: 'Ревьюер', 'security-review': 'Ревьюер безопасности', 'independent-review': 'Независимый проверяющий' };

export function parseVerdict(raw) {
  let v;
  try {
    v = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, text: 'ревьюер вернул не JSON' };
  }
  if (v === null || typeof v !== 'object' || (v.verdict !== 'принято' && v.verdict !== 'вернуть')) return { ok: false, text: 'ревьюер не дал вердикт «принято» или «вернуть»' };
  const text = typeof v.comment === 'string' && v.comment.trim() ? v.comment.trim() : '(без комментария)';
  return { ok: v.verdict === 'принято', verdict: v.verdict, text };
}

/**
 * Допустимые инструменты Claude: только служебный инструмент ответа по схеме.
 * Лишние инструменты закрываются в ARGS review-run.mjs (--tools "", запрет списком), а не расширением этого списка.
 */
export const ALLOWED_TOOLS = new Set(['StructuredOutput']);

/** Инструменты и MCP-серверы из init-сообщения журнала Claude (execution_file из review-run.mjs). */
export function toolsFromExecution(text) {
  let messages;
  try {
    messages = JSON.parse(text);
  } catch {
    messages = text
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      });
  }
  const init = (Array.isArray(messages) ? messages : []).find((m) => m?.type === 'system' && m?.subtype === 'init');
  if (!init) return null;
  return { tools: init.tools ?? [], mcp: (init.mcp_servers ?? []).map((s) => s.name ?? String(s)) };
}

async function main() {
  const kind = process.env.REVIEW_KIND;
  const number = Number(process.env.PR_NUMBER);
  const head = process.env.HEAD_SHA;
  const vf = process.env.VERDICT_FILE;
  let v = parseVerdict(vf && existsSync(vf) ? readFileSync(vf, 'utf8') : undefined);
  // Список инструментов, полученных Claude: в журнал и в итог; лишний инструмент — не «принято».
  const execFile = process.env.EXECUTION_FILE;
  const seen = execFile && existsSync(execFile) ? toolsFromExecution(readFileSync(execFile, 'utf8')) : null;
  if (!seen) {
    v = { ok: false, text: `не найден список инструментов Claude (init в ${execFile || 'execution_file'}), вердикт не засчитан` };
  } else {
    const extra = seen.tools.filter((t) => !ALLOWED_TOOLS.has(t));
    const line = `Инструменты Claude: [${seen.tools.join(', ')}]; MCP-серверы: [${seen.mcp.join(', ')}]`;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
    if (extra.length > 0 || seen.mcp.length > 0) {
      v = { ok: false, text: `у Claude были инструменты сверх ответа по схеме (${[...extra, ...seen.mcp].join(', ')}), вердикт не засчитан` };
    }
  }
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
