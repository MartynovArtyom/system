// Ежедневная задача робота (robot-daily.yml): за последние сутки — все правки .github/ в main и все
// слияния в main без зелёных проверок → issue «Сводка робота за день». План ред. 9, раздел 3.
import { apiFromEnv, baseChanges, collectAndClassify, requiredChecksState } from './github.mjs';

const HOURS = Number(process.env.ROBOT_DAILY_HOURS ?? 24);

async function main() {
  const api = apiFromEnv();
  const repoInfo = await api.get('');
  const mainBranch = repoInfo.default_branch;
  const until = new Date();
  const since = new Date(until.getTime() - HOURS * 3600_000);
  const commits = await api.all(`/commits?sha=${encodeURIComponent(mainBranch)}&since=${since.toISOString()}&until=${until.toISOString()}`);

  const githubEdits = [];
  const notGreen = [];
  const merged = [];
  const cache = new Map();
  for (const c of commits.reverse()) {
    const sha = c.sha;
    const short = `${sha.slice(0, 12)} «${(c.commit.message.split('\n')[0] ?? '').slice(0, 80)}»`;
    const detail = await api.get(`/commits/${sha}`);
    const gh = (detail.files ?? []).map((f) => f.filename).filter((f) => f.startsWith('.github/'));
    if ((detail.files ?? []).length >= 300) gh.push('(в правке 300+ файлов — список мог обрезаться, смотрите правку целиком)');
    if (gh.length > 0) githubEdits.push(`${short}: ${gh.join(', ')}`);

    const prs = (await api.get(`/commits/${sha}/pulls`)).filter((p) => p.merge_commit_sha === sha && p.merged_at);
    if (prs.length === 0) {
      notGreen.push(`${short}: не связана ни с одним слитым PR (прямая правка main)`);
      continue;
    }
    const pr = await api.get(`/pulls/${prs[0].number}`);
    const parent = detail.parents?.[0]?.sha;
    let line;
    try {
      // Нужные проверки считаются по списку защищённых путей из main до этой правки (родитель).
      const verdict = await collectAndClassify(api, pr, parent);
      const st = await requiredChecksState(api, { number: pr.number, headSha: pr.head.sha, mainSha: parent, mainBranch, repo: api.repo }, verdict.requiredChecks, cache);
      const changed = await baseChanges(api, pr.number);
      line = `${short}: PR #${pr.number}, слил ${pr.merged_by?.login ?? '?'}; ${st.lines.join('; ')}${changed.length ? `; ${changed.join('; ')}` : ''}`;
      if (st.state !== 'success' || changed.length > 0) notGreen.push(line);
    } catch (e) {
      line = `${short}: PR #${pr.number}, проверить не удалось: ${e.message}`;
      notGreen.push(line);
    }
    merged.push(line);
  }

  const day = until.toISOString().slice(0, 10);
  const list = (items) => (items.length ? items.map((l) => `- ${l}`).join('\n') : '- нет');
  const body = [
    `Сутки: ${since.toISOString()} — ${until.toISOString()} (UTC). Правок в ${mainBranch}: ${commits.length}.`,
    '',
    '## Правки .github/',
    list(githubEdits),
    '',
    '## Слияния без зелёных проверок',
    list(notGreen),
    '',
    '## Все слияния за сутки',
    list(merged),
    '',
    'Проверки сверяются так же, как в merge.yml: запуски ci.yml и review.yml, файл задачи ревью — как в main до правки.',
  ].join('\n');
  const issue = await api.post('/issues', { title: `Сводка робота за день ${day}`, body });
  console.log(`Сводка: ${issue.html_url}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
