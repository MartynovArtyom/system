// Решение merge.yml на подставных ответах GitHub API: сценарии «готово, когда» карточки 0.3.
// Настоящие тестовые PR — после слияния робота в main (до этого pull_request_target его не запускает).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { makeApi } from './github.mjs';
import { runMerge } from './merge.mjs';

const HEAD = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const raw = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

function world({ files = ['apps/server/src/app.ts'], title = '0.3: робот', behind = 0, baseLater = null, twins = [], closed = [], events = [], foreignRuns = [], ciJob = 'success', reviewJobs = { review: 'success' }, expected = null, user = { login: 'o', type: 'User' }, fakeReviewRuns = [], fakeJobs = {} } = {}) {
  const calls = [];
  const contents = {
    [`.github/robot-protected.json@${MAIN}`]: raw('../robot-protected.json'),
    [`.github/robot-protected.cases.json@${MAIN}`]: raw('../robot-protected.cases.json'),
  };
  if (expected) {
    contents[`tests/expected-fail.json@${MAIN}`] = JSON.stringify(expected.base);
    contents[`tests/expected-fail.json@${HEAD}`] = JSON.stringify(expected.head);
  }
  const pr = { number: 7, title, state: 'open', draft: false, user, head: { sha: HEAD, ref: 'b', repo: { full_name: 'o/r' } }, base: { ref: 'main', sha: MAIN } };
  const routes = (method, path, accept) => {
    if (method === 'GET' && path === '') return { default_branch: 'main' };
    if (method === 'GET' && path === '/pulls/7') {
      const n = calls.filter((c) => c.path === '/pulls/7').length;
      return baseLater && n > 1 ? { ...pr, base: { ...pr.base, ref: baseLater } } : pr;
    }
    if (method === 'GET' && path.startsWith('/pulls?state=open')) return path.includes('page=1') ? [pr, ...twins] : [];
    if (method === 'GET' && path.startsWith(`/commits/${HEAD}/pulls`)) return path.includes('page=1') ? [pr, ...twins, ...closed].filter((p) => p.head.sha === HEAD) : [];
    if (method === 'GET' && path.startsWith('/pulls?state=all&head=o%3A')) {
      const ref = decodeURIComponent(path.slice('/pulls?state=all&head=o%3A'.length).split('&')[0]);
      return path.includes('page=1') ? [pr, ...twins, ...closed].filter((p) => p.head.ref === ref) : [];
    }
    if (method === 'GET' && path.startsWith(`/actions/runs?head_sha=${HEAD}`))
      return { workflow_runs: [{ head_sha: HEAD, head_branch: 'b' }, ...foreignRuns] };
    if (method === 'GET' && path === `/commits/${MAIN}`) return { sha: MAIN, commit: { committer: { date: '2026-12-12T10:00:00Z' } } };
    if (method === 'GET' && path.startsWith('/issues/7/events')) return path.includes('page=1') ? events : [];
    if (method === 'GET' && path.startsWith('/compare/')) return { behind_by: behind, base_commit: { sha: MAIN } };
    if (method === 'GET' && path.startsWith('/pulls/7/files')) return path.includes('page=1') ? files.map((filename) => ({ filename })) : [];
    if (method === 'GET' && path.startsWith('/issues/7/comments')) return [];
    if (method === 'POST' && path === '/issues/7/comments') return {};
    if (method === 'GET' && path.startsWith('/contents/')) {
      const [p, q] = path.slice('/contents/'.length).split('?ref=');
      const key = `${decodeURIComponent(p)}@${q}`;
      if (!(key in contents)) return 404;
      return accept.includes('raw') ? contents[key] : { sha: 'x' };
    }
    if (method === 'GET' && path.startsWith('/actions/workflows/ci.yml/runs'))
      return { workflow_runs: [{ id: 10, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD, head_repository: { full_name: 'o/r' }, pull_requests: [{ number: 7, base: { ref: 'main', sha: MAIN } }], status: 'completed', run_attempt: 1 }] };
    if (method === 'GET' && path.startsWith('/actions/workflows/review.yml/runs'))
      return {
        workflow_runs: [
          {
            id: 20,
            path: '.github/workflows/review.yml',
            event: 'pull_request_target',
            head_sha: HEAD,
            head_repository: { full_name: 'o/r' },
            created_at: '2026-12-12T10:00:05Z',
            display_title: `review PR #7 @ ${HEAD}`,
            pull_requests: [{ number: 7, base: { ref: 'main', sha: MAIN } }],
            status: 'completed',
            run_attempt: 1,
          },
          ...fakeReviewRuns,
        ],
      };
    if (method === 'GET' && path.startsWith('/actions/runs/10/jobs')) return { jobs: [{ name: 'ci', conclusion: ciJob }] };
    if (method === 'GET' && path.startsWith('/actions/runs/20/jobs'))
      return { jobs: Object.entries(reviewJobs).map(([name, conclusion]) => ({ name, conclusion })) };
    const fj = path.match(/^\/actions\/runs\/(\d+)\/jobs/);
    if (method === 'GET' && fj && fakeJobs[fj[1]]) return { jobs: fakeJobs[fj[1]] };
    if (method === 'PUT' && path === '/pulls/7/merge') return { sha: 'f'.repeat(40) };
    throw new Error(`нет ответа для ${method} ${path}`);
  };
  const fetchImpl = async (url, init) => {
    const path = url.replace('https://api.github.com/repos/o/r', '');
    calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined });
    const out = routes(init.method, path, init.headers.accept);
    if (out === 404) return new Response('{"message":"Not Found"}', { status: 404 });
    return new Response(typeof out === 'string' ? out : JSON.stringify(out), { status: 200 });
  };
  return { api: makeApi({ token: 't', repo: 'o/r', fetchImpl }), calls };
}

const event = { pull_request: { number: 7, head: { sha: HEAD } } };
const opts = { sleep: async () => {}, pollSeconds: 0, waitMinutes: 0, githubSha: MAIN };
const merged = (calls) => calls.some((c) => c.method === 'PUT');

test('зелёный PR с «принято» сливается squash-ем на проверенную голову', async () => {
  const w = world();
  assert.equal(await runMerge(w.api, event, opts), 'merged');
  const put = w.calls.find((c) => c.method === 'PUT');
  assert.equal(put.body.merge_method, 'squash');
  assert.equal(put.body.sha, HEAD);
});

test('PR с красным тестом не сливается', async () => {
  const w = world({ ciJob: 'failure' });
  assert.equal(await runMerge(w.api, event, opts), 'refused:checks');
  assert.equal(merged(w.calls), false);
});

test('ревьюер вернул — не сливается', async () => {
  const w = world({ reviewJobs: { review: 'failure' } });
  assert.equal(await runMerge(w.api, event, opts), 'refused:checks');
});

const four = { review: 'success', 'security-review': 'success', 'independent-review': 'success' };

test('правила робота, сторож, выкатка: четыре зелёные проверки — робот сливает (#158)', async () => {
  for (const f of ['.github/workflows/ci.yml', 'ops/watcher/src/worker.ts', 'ops/server/deploy.sh']) {
    const w = world({ files: [f, 'docs/decisions/stage-2.md'], reviewJobs: four });
    assert.equal(await runMerge(w.api, event, opts), 'merged', f);
  }
});

test('ops/server/smoke.sh — не сливается даже при четырёх зелёных (В2, #158)', async () => {
  const w = world({ files: ['ops/server/smoke.sh'], reviewJobs: four });
  assert.equal(await runMerge(w.api, event, opts), 'refused:never');
  assert.equal(merged(w.calls), false);
});

test('правила робота при трёх проверках (нет independent-review или она вернула) — не сливается (#158)', async () => {
  for (const reviewJobs of [{ review: 'success', 'security-review': 'success' }, { ...four, 'independent-review': 'failure' }]) {
    const w = world({ files: ['.github/workflows/ci.yml'], reviewJobs });
    assert.equal(await runMerge(w.api, event, opts), 'refused:checks', JSON.stringify(reviewJobs));
    assert.equal(merged(w.calls), false);
  }
});

test('одноимённая independent-review из файла PR, чужой ссылки или другого события — не считается (#158)', async () => {
  const fakes = [
    { id: 31, path: '.github/workflows/review.yml@refs/heads/b', event: 'pull_request_target' },
    { id: 32, path: '.github/workflows/evil.yml', event: 'pull_request_target' },
    { id: 33, path: '.github/workflows/review.yml', event: 'pull_request' },
  ].map((r) => ({ head_sha: HEAD, head_repository: { full_name: 'o/r' }, created_at: '2026-12-12T10:00:09Z',
    display_title: `review PR #7 @ ${HEAD}`, pull_requests: [{ number: 7, base: { ref: 'main', sha: MAIN } }], status: 'completed', run_attempt: 1, ...r }));
  const fakeJobs = Object.fromEntries(fakes.map((r) => [r.id, Object.entries(four).map(([name, conclusion]) => ({ name, conclusion }))]));
  for (const f of fakes) {
    const w = world({ files: ['.github/workflows/ci.yml'], reviewJobs: { review: 'success', 'security-review': 'success' }, fakeReviewRuns: [f], fakeJobs });
    assert.equal(await runMerge(w.api, event, opts), 'refused:checks', f.path);
    assert.equal(merged(w.calls), false);
  }
});

test('правила робота вместе с кодом apps/ или packages/ — отказ; с compose, Dockerfile, тестами — можно (#158)', async () => {
  for (const code of ['apps/server/src/app.ts', 'packages/db/src/seam.ts']) {
    const w = world({ files: ['ops/server/check-compose.sh', code], reviewJobs: four });
    assert.equal(await runMerge(w.api, event, opts), 'refused:rules', code);
  }
  const ok = world({ files: ['ops/server/check-compose.sh', 'docker-compose.yml', 'Dockerfile', 'ops/server/test/setup.test.sh'], reviewJobs: four });
  assert.equal(await runMerge(ok.api, event, opts), 'merged');
});

test('PR «код + приёмочный тест» отклонён', async () => {
  const w = world({ files: ['apps/server/src/app.ts', 'tests/acceptance/stage0/version-page.spec.ts'] });
  assert.equal(await runMerge(w.api, event, opts), 'refused:rules');
});

test('PR с чужой пометкой в expected-fail отклонён', async () => {
  const w = world({ files: ['apps/server/src/app.ts', 'tests/expected-fail.json'], expected: { base: { '0.4': ['t'] }, head: {} } });
  assert.equal(await runMerge(w.api, event, opts), 'refused:rules');
});

test('снятие своих пометок проходит', async () => {
  const w = world({ files: ['apps/server/src/app.ts', 'tests/expected-fail.json'], expected: { base: { '0.3': ['t'] }, head: {} } });
  assert.equal(await runMerge(w.api, event, opts), 'merged');
});

test('PR тестировщика с новыми пометками сливается обычным порядком', async () => {
  const w = world({ title: '0.2 [тестировщик] тесты', files: ['tests/acceptance/stage1/a.spec.ts', 'tests/expected-fail.json'], expected: { base: {}, head: { '0.8': ['t'] } } });
  assert.equal(await runMerge(w.api, event, opts), 'merged');
});

test('код + новая пометка своей карточки — отказ', async () => {
  const w = world({ files: ['apps/server/src/app.ts', 'tests/expected-fail.json'], expected: { base: {}, head: { '0.3': ['t'] } } });
  assert.equal(await runMerge(w.api, event, opts), 'refused:rules');
});

test('защищённый, но не .github: нужны три проверки', async () => {
  const two = world({ files: ['vitest.config.ts'], reviewJobs: { review: 'success' } });
  assert.equal(await runMerge(two.api, event, opts), 'refused:checks');
  const three = world({ files: ['vitest.config.ts'], reviewJobs: { review: 'success', 'security-review': 'success', 'independent-review': 'success' } });
  assert.equal(await runMerge(three.api, event, opts), 'merged');
});

test('ветка отстаёт от main — не сливается', async () => {
  const w = world({ behind: 2 });
  assert.equal(await runMerge(w.api, event, opts), 'refused:behind');
});

test('базу PR сменили, пока шли проверки — не сливается', async () => {
  const w = world({ baseLater: 'x' });
  assert.equal(await runMerge(w.api, event, opts), 'refused:base');
  assert.equal(merged(w.calls), false);
});

test('строка ROBOT-MERGED несёт base = проверенная main', async () => {
  const w = world();
  const logs = [];
  const orig = console.log;
  console.log = (m) => logs.push(String(m));
  try {
    assert.equal(await runMerge(w.api, event, opts), 'merged');
  } finally {
    console.log = orig;
  }
  assert.ok(logs.some((l) => l === `ROBOT-MERGED pr=7 head=${HEAD} base=${MAIN} main=${'f'.repeat(40)}`), logs.join('\n'));
});

test('другой открытый PR с той же головой или веткой — не сливается', async () => {
  const sameSha = world({ twins: [{ number: 8, state: 'open', head: { sha: HEAD, ref: 'other', repo: { full_name: 'o/r' } } }] });
  assert.equal(await runMerge(sameSha.api, event, opts), 'refused:twin');
  const sameRef = world({ twins: [{ number: 9, state: 'open', head: { sha: 'e'.repeat(40), ref: 'b', repo: { full_name: 'o/r' } } }] });
  assert.equal(await runMerge(sameRef.api, event, opts), 'refused:twin');
});

test('закрытый двойник с той же головой — не сливается при любой базе; та же ветка с другой головой, закрыт — не мешает', async () => {
  const fakeBase = { state: 'closed', base: { ref: 'fake', sha: 'c'.repeat(40) } };
  const closedSha = world({ closed: [{ number: 10, ...fakeBase, head: { sha: HEAD, ref: 'other', repo: { full_name: 'o/r' } } }] });
  assert.equal(await runMerge(closedSha.api, event, opts), 'refused:twin');
  const closedShaMain = world({ closed: [{ number: 12, state: 'closed', base: { ref: 'main', sha: MAIN }, head: { sha: HEAD, ref: 'other', repo: { full_name: 'o/r' } } }] });
  assert.equal(await runMerge(closedShaMain.api, event, opts), 'refused:twin');
  const closedRefOther = world({ closed: [{ number: 11, ...fakeBase, head: { sha: 'e'.repeat(40), ref: 'b', repo: { full_name: 'o/r' } } }] });
  assert.equal(await runMerge(closedRefOther.api, event, opts), 'merged');
});

test('у PR менялась база (base_ref_changed в ленте) — не сливается', async () => {
  const w = world({ events: [{ event: 'labeled' }, { event: 'base_ref_changed', created_at: '2026-12-12T09:15:16Z', actor: { login: 'x' } }] });
  assert.equal(await runMerge(w.api, event, opts), 'refused:base-changed');
  const clean = world({ events: [{ event: 'labeled' }] });
  assert.equal(await runMerge(clean.api, event, opts), 'merged');
});

test('вторая опора: запуск на этой голове из соседней ветки — двойник (закрытый PR или PR не найден)', async () => {
  const hidden = { number: 13, state: 'closed', base: { ref: 'main', sha: MAIN }, head: { sha: 'f'.repeat(40), ref: 'side', repo: { full_name: 'o/r' } } };
  // PR #13 сейчас на другой голове (его ветку перезаписали), но запуски на нашей голове из ветки side остались.
  const w1 = world({ closed: [hidden], foreignRuns: [{ head_sha: HEAD, head_branch: 'side' }] });
  assert.equal(await runMerge(w1.api, event, opts), 'refused:twin');
  const w2 = world({ foreignRuns: [{ head_sha: HEAD, head_branch: 'ghost' }] });
  assert.equal(await runMerge(w2.api, event, opts), 'refused:twin');
  const w3 = world({ foreignRuns: [{ head_sha: HEAD, head_branch: 'b' }] });
  assert.equal(await runMerge(w3.api, event, opts), 'merged');
});

test('запуск и PR из форка на этой голове (и удалённый форк) — не двойник: чужой не блокирует слияние (#118, С1)', async () => {
  for (const repo of [{ full_name: 'evil/r' }, null]) {
    const w = world({
      foreignRuns: [{ id: 99, head_sha: HEAD, head_branch: 'b', head_repository: repo }],
      twins: [{ number: 8, state: 'open', head: { sha: HEAD, ref: 'b', repo }, base: { ref: 'main' } }],
    });
    assert.equal(await runMerge(w.api, event, opts), 'merged', JSON.stringify(repo));
  }
  const own = world({ foreignRuns: [{ id: 98, head_sha: HEAD, head_branch: 'b', head_repository: { full_name: 'o/r' } }] });
  assert.equal(await runMerge(own.api, event, opts), 'merged');
});

test('запуск merge-trigger.yml (workflow_run, ветка main) на голове PR — не двойник; push из main — двойник', async () => {
  const trig = world({ foreignRuns: [{ id: 97, event: 'workflow_run', head_sha: HEAD, head_branch: 'main', head_repository: { full_name: 'o/r' } }] });
  assert.equal(await runMerge(trig.api, event, opts), 'merged');
  const push = world({ foreignRuns: [{ id: 96, event: 'push', head_sha: HEAD, head_branch: 'main', head_repository: { full_name: 'o/r' } }] });
  assert.equal(await runMerge(push.api, event, opts), 'refused:twin');
});


test('файлы робота не с текущей main (перезапуск старого запуска) → не сливаю', async () => {
  const w = world();
  assert.equal(await runMerge(w.api, event, { ...opts, githubSha: 'c'.repeat(40) }), 'refused:moved');
  const none = world();
  assert.equal(await runMerge(none.api, event, { ...opts, githubSha: undefined }), process.env.GITHUB_SHA === MAIN ? 'merged' : 'refused:moved');
});

test('PR не владельца репозитория (чужой человек, бот с тем же именем) не сливается и без комментария', async () => {
  for (const user of [{ login: 'stranger', type: 'User' }, { login: 'o', type: 'Bot' }, null]) {
    const { api, calls } = world({ user });
    assert.equal(await runMerge(api, event, opts), 'skipped');
    assert.ok(!calls.some((c) => c.method !== 'GET'), 'ничего не пишет');
  }
});
