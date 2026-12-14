// review-reuse.mjs: когда вердикт переносится на новую голову без вызова ревьюера (карточка 0.9).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffPrint, findReusable } from './review-reuse.mjs';

const h = (c) => c.repeat(40);
const MAIN = h('a');
const OLD = h('b');
const NEW = h('c');
const file = (over = {}) => ({ filename: 'apps/x.ts', status: 'modified', sha: h('1'), patch: '@@ -1 +1 @@\n-a\n+b', ...over });

/** Подставной API: compare по ключу base...head, запуски review.yml, задачи по id. */
function fakeApi({ compares, runs, jobs, events = [], rules = {} }) {
  const calls = [];
  return {
    calls,
    async get(p) {
      calls.push(p);
      const m = p.match(/^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/);
      if (m) {
        const c = compares[`${m[1]}...${m[2]}`];
        if (!c) throw Object.assign(new Error('404'), { status: 404 });
        return c;
      }
      if (p.startsWith('/actions/workflows/review.yml/runs?')) return { workflow_runs: runs };
      const c = p.match(/^\/commits\?sha=([0-9a-f]{40})&path=([^&]+)&per_page=1$/);
      if (c) {
        const at = rules[decodeURIComponent(c[2])] ?? '2026-12-12T09:00:00Z';
        return at === 'none' ? [] : [{ commit: { committer: { date: at } } }];
      }
      throw new Error(`неожиданный запрос ${p}`);
    },
    async all(p, pick) {
      calls.push(p);
      if (/^\/issues\/\d+\/events/.test(p)) return events;
      const id = Number(p.match(/runs\/(\d+)\/jobs/)[1]);
      return pick({ jobs: jobs[id] ?? [] });
    },
  };
}
const run = (over = {}) => ({ id: 10, event: 'pull_request_target', path: '.github/workflows/review.yml', status: 'completed',
  head_sha: OLD, display_title: `review PR #5 @ ${OLD}`, head_repository: { full_name: 'o/r' }, created_at: '2026-12-12T10:00:00Z',
  pull_requests: [{ number: 5, base: { ref: 'main', sha: h('9') } }], ...over });
const okJobs = { 10: [{ name: 'review', status: 'completed', conclusion: 'success' }] };
const base = (files) => ({ [`${MAIN}...${NEW}`]: { files }, [`${MAIN}...${OLD}`]: { files }, [`${OLD}...${NEW}`]: { status: 'ahead', behind_by: 0 } });
const pr = { number: 5, head: NEW, headRef: 'claude/x', kind: 'review', mainSha: MAIN, baseRef: 'main', mainBranch: 'main', repo: 'o/r' };

test('новая голова = старая + слияние main, diff к main тот же → вердикт переносится', async () => {
  const api = fakeApi({ compares: base([file()]), runs: [run()], jobs: okJobs });
  const r = await findReusable(api, pr);
  assert.equal(r.from, OLD);
  assert.equal(r.run, 10);
});

test('diff к main другой (main менял тот же файл — другой хеш содержимого) → ревьюер', async () => {
  const compares = base([file()]);
  compares[`${MAIN}...${NEW}`] = { files: [file({ sha: h('2') })] };
  const r = await findReusable(fakeApi({ compares, runs: [run()], jobs: okJobs }), pr);
  assert.equal(r.from, null);
});

test('другой текст правки, лишний файл, переименование → ревьюер', async () => {
  for (const changed of [[file({ patch: '@@ -1 +1 @@\n-a\n+c' })], [file(), file({ filename: 'b.ts' })],
    [file({ status: 'renamed', previous_filename: 'old.ts' })]]) {
    const compares = base([file()]);
    compares[`${MAIN}...${NEW}`] = { files: changed };
    assert.equal((await findReusable(fakeApi({ compares, runs: [run()], jobs: okJobs }), pr)).from, null);
  }
});

test('старая голова не предок новой (force-push) → ревьюер', async () => {
  const compares = base([file()]);
  compares[`${OLD}...${NEW}`] = { status: 'diverged', behind_by: 1 };
  assert.equal((await findReusable(fakeApi({ compares, runs: [run()], jobs: okJobs }), pr)).from, null);
});

test('там не «принято»: вернул, отменён, задачи нет, другой вид → ревьюер', async () => {
  for (const j of [[{ name: 'review', status: 'completed', conclusion: 'failure' }], [{ name: 'review', status: 'completed', conclusion: 'cancelled' }],
    [], [{ name: 'security-review', status: 'completed', conclusion: 'success' }]]) {
    assert.equal((await findReusable(fakeApi({ compares: base([file()]), runs: [run()], jobs: { 10: j } }), pr)).from, null);
  }
});

test('чужие запуски не считаются: не тот файл, событие, имя, PR, незаконченный, та же голова', async () => {
  for (const r of [run({ path: '.github/workflows/evil.yml' }), run({ event: 'pull_request' }), run({ display_title: `review PR #6 @ ${OLD}` }),
    run({ status: 'in_progress' }), run({ head_sha: NEW, display_title: `review PR #5 @ ${NEW}` })]) {
    assert.equal((await findReusable(fakeApi({ compares: base([file()]), runs: [r], jobs: okJobs }), pr)).from, null);
  }
});

test('нельзя сравнить надёжно: нет файлов, ≥ 300 файлов, нет хеша → ревьюер', async () => {
  for (const files of [[], Array.from({ length: 300 }, (_, i) => file({ filename: `f${i}` })), [file({ sha: undefined })]]) {
    assert.equal(await diffPrint(fakeApi({ compares: { [`${MAIN}...${NEW}`]: { files } }, runs: [], jobs: {} }), MAIN, NEW), null);
  }
});

test('ошибка API по кандидату — пропуск, а не перенос; неполные данные — ревьюер', async () => {
  const compares = Object.fromEntries(Object.entries(base([file()])).filter(([k]) => k !== `${OLD}...${NEW}`));
  assert.equal((await findReusable(fakeApi({ compares, runs: [run()], jobs: okJobs }), pr)).from, null);
  assert.equal((await findReusable(fakeApi({ compares, runs: [run()], jobs: okJobs }), { ...pr, kind: 'evil' })).from, null);
  assert.equal((await findReusable(fakeApi({ compares, runs: [run()], jobs: okJobs }), { ...pr, head: 'x' })).from, null);
});

test('порядок файлов в ответе не важен', async () => {
  const a = fakeApi({ compares: { [`${MAIN}...${NEW}`]: { files: [file(), file({ filename: 'b.ts' })] } } });
  const b = fakeApi({ compares: { [`${MAIN}...${NEW}`]: { files: [file({ filename: 'b.ts' }), file()] } } });
  assert.equal(await diffPrint(a, MAIN, NEW), await diffPrint(b, MAIN, NEW));
});

test('происхождение: смена базы у PR, база не main, запуск из форка или не с этим PR в main → не переносится (#118)', async () => {
  const ok = () => fakeApi({ compares: base([file()]), runs: [run()], jobs: okJobs });
  assert.equal((await findReusable(ok(), pr)).from, OLD);
  const changed = fakeApi({ compares: base([file()]), runs: [run()], jobs: okJobs, events: [{ event: 'base_ref_changed', created_at: 'x' }] });
  const r = await findReusable(changed, pr);
  assert.equal(r.from, null);
  assert.ok(r.lines.some((l) => l.includes('менялась база')));
  assert.ok(!changed.calls.some((c) => c.startsWith('/actions/')), 'при смене базы запуски не смотрятся');
  assert.equal((await findReusable(ok(), { ...pr, baseRef: 'claude/fake' })).from, null);
  for (const over of [
    { head_repository: { full_name: 'stranger/r' } },
    { head_repository: null },
    { pull_requests: [] },
    { pull_requests: [{ number: 6, base: { ref: 'main' } }] },
    { pull_requests: [{ number: 5, base: { ref: 'claude/fake' } }] },
    { pull_requests: [{ number: 5, base: { ref: 'main' } }, { number: 7, base: { ref: 'claude/fake' } }] },
  ]) {
    assert.equal((await findReusable(fakeApi({ compares: base([file()]), runs: [run(over)], jobs: okJobs }), pr)).from, null, JSON.stringify(over));
  }
});

test('правила ревьюера в main менялись после старого запуска → не переносится (Н1, #118)', async () => {
  for (const path of ['.github/prompts', '.github/actions/claude-review', '.github/scripts/review-input.mjs']) {
    const api = fakeApi({ compares: base([file()]), runs: [run()], jobs: okJobs, rules: { [path]: '2026-12-12T11:00:00Z' } });
    const r = await findReusable(api, pr);
    assert.equal(r.from, null, path);
    assert.ok(r.lines.some((l) => l.includes('правил ревьюера')), path);
  }
  const none = fakeApi({ compares: base([file()]), runs: [run()], jobs: okJobs, rules: { '.github/prompts': 'none' } });
  assert.equal((await findReusable(none, pr)).from, OLD);
  const noDate = fakeApi({ compares: base([file()]), runs: [run({ created_at: undefined })], jobs: okJobs });
  assert.equal((await findReusable(noDate, pr)).from, null);
});
