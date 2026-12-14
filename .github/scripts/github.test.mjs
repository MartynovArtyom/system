// Опознание проверок по запуску workflow — на записанных (подставных) ответах GitHub API.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkedToMain, makeApi, requiredChecksState } from './github.mjs';

const HEAD = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const OLD_MAIN = 'c'.repeat(40);
const MAIN_AT = '2026-12-12T10:00:00Z';

function fakeApi(routes) {
  const fetchImpl = async (url) => {
    const path = url.replace('https://api.github.com/repos/o/r', '');
    for (const [re, body] of routes) {
      if (re.test(path)) return new Response(JSON.stringify(typeof body === 'function' ? body(path) : body), { status: 200 });
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  };
  return makeApi({ token: 't', repo: 'o/r', fetchImpl });
}

const link = (sha = MAIN, ref = 'main', number = 7) => [{ number, head: { sha: HEAD }, base: { ref, sha } }];
const ciRun = (over = {}) => ({ id: 10, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD, head_repository: { full_name: 'o/r' }, pull_requests: link(), status: 'completed', run_attempt: 1, ...over });
const reviewRun = (over = {}) => ({
  id: 20,
  path: '.github/workflows/review.yml',
  event: 'pull_request_target',
  head_sha: HEAD,
  head_repository: { full_name: 'o/r' },
  created_at: '2026-12-12T10:00:05Z',
  display_title: `review PR #7 @ ${HEAD}`,
  pull_requests: link(),
  status: 'completed',
  run_attempt: 1,
  ...over,
});

function routes({ ci = [ciRun()], review = [reviewRun()], jobs = {} } = {}) {
  return [
    [/^\/actions\/workflows\/ci\.yml\/runs/, { workflow_runs: ci }],
    [/^\/actions\/workflows\/review\.yml\/runs/, { workflow_runs: review }],
    [/^\/actions\/runs\/(\d+)\/jobs/, (p) => ({ jobs: jobs[p.match(/runs\/(\d+)/)[1]] ?? [] })],
    [new RegExp(`^/commits/${MAIN}$`), { sha: MAIN, commit: { committer: { date: MAIN_AT } } }],
  ];
}

const okJobs = { 10: [{ name: 'ci', conclusion: 'success' }], 20: [{ name: 'review', conclusion: 'success' }, { name: 'security-review', conclusion: 'success' }] };
const pr = { number: 7, headSha: HEAD, mainSha: MAIN, repo: 'o/r' };

test('зелёные ci и review из нужных файлов — success', async () => {
  const st = await requiredChecksState(fakeApi(routes({ jobs: okJobs })), pr, ['ci', 'review']);
  assert.equal(st.state, 'success', st.lines.join('; '));
});

test('красный тест в ci — failure', async () => {
  const st = await requiredChecksState(fakeApi(routes({ jobs: { ...okJobs, 10: [{ name: 'ci', conclusion: 'failure' }] } })), pr, ['ci', 'review']);
  assert.equal(st.state, 'failure');
});

test('ci ещё идёт — pending', async () => {
  const st = await requiredChecksState(fakeApi(routes({ ci: [ciRun({ status: 'in_progress' })], jobs: okJobs })), pr, ['ci', 'review']);
  assert.equal(st.state, 'pending');
});

test('одноимённая проверка из другого файла или события не считается', async () => {
  const fake = [ciRun({ path: '.github/workflows/other.yml' }), ciRun({ event: 'push' })];
  const st = await requiredChecksState(fakeApi(routes({ ci: fake, jobs: okJobs })), pr, ['ci']);
  assert.equal(st.state, 'pending');
});

test('запуск review для другой головы не считается', async () => {
  const st = await requiredChecksState(fakeApi(routes({ review: [reviewRun({ display_title: `review PR #7 @ ${'d'.repeat(40)}` })], jobs: okJobs })), pr, ['review']);
  assert.equal(st.state, 'pending');
});

test('подмена базы PR: запуск review с базой-веткой X не считается', async () => {
  const x = [reviewRun({ pull_requests: link(OLD_MAIN, 'x') })];
  const st = await requiredChecksState(fakeApi(routes({ review: x, jobs: okJobs })), pr, ['review']);
  assert.equal(st.state, 'failure');
});

test('запуск review на старой main (base.sha ≠ mainSha) не считается', async () => {
  const st = await requiredChecksState(fakeApi(routes({ review: [reviewRun({ pull_requests: link(OLD_MAIN) })], jobs: okJobs })), pr, ['review']);
  assert.equal(st.state, 'failure');
});

test('запуск review: head_sha = голова PR (как ставит GitHub на pull_request_target); main или другая правка — не его', async () => {
  const atHead = [reviewRun({ head_sha: HEAD })];
  assert.equal((await requiredChecksState(fakeApi(routes({ review: atHead, jobs: okJobs })), pr, ['review'])).state, 'success');
  for (const sha of [MAIN, OLD_MAIN]) {
    const st = await requiredChecksState(fakeApi(routes({ review: [reviewRun({ head_sha: sha })], jobs: okJobs })), pr, ['review']);
    assert.equal(st.state, 'pending', sha);
  }
});

test('запуск review раньше коммита проверенной main (старые файлы робота) — не считается', async () => {
  const early = [reviewRun({ created_at: '2026-12-12T09:59:59Z' })];
  const st = await requiredChecksState(fakeApi(routes({ review: early, jobs: okJobs })), pr, ['review']);
  assert.equal(st.state, 'failure');
  const sameSecond = [reviewRun({ created_at: MAIN_AT })];
  assert.equal((await requiredChecksState(fakeApi(routes({ review: sameSecond, jobs: okJobs })), pr, ['review'])).state, 'success');
});

test('дату коммита main не узнать — review не считается (нет даты — failure, ошибка API — исключение, слияния нет)', async () => {
  const noDate = routes({ jobs: okJobs }).map(([re, body]) => (String(re).includes('commits') ? [re, { sha: MAIN, commit: {} }] : [re, body]));
  assert.equal((await requiredChecksState(fakeApi(noDate), pr, ['review'])).state, 'failure');
  const missing = routes({ jobs: okJobs }).filter(([re]) => !String(re).includes('commits'));
  await assert.rejects(requiredChecksState(fakeApi(missing), pr, ['review']));
});

test('ci: если хоть одна запись run.pull_requests с другой базой — не считается', async () => {
  const mixed = [ciRun({ pull_requests: [...link(), ...link(OLD_MAIN, 'fake', 8)] })];
  const st = await requiredChecksState(fakeApi(routes({ ci: mixed, jobs: okJobs })), pr, ['ci']);
  assert.equal(st.state, 'failure');
});

test('пустой run.pull_requests — не считается (и ci, и review)', async () => {
  const st1 = await requiredChecksState(fakeApi(routes({ ci: [ciRun({ pull_requests: [] })], jobs: okJobs })), pr, ['ci']);
  assert.equal(st1.state, 'failure');
  const st2 = await requiredChecksState(fakeApi(routes({ review: [reviewRun({ pull_requests: [] })], jobs: okJobs })), pr, ['review']);
  assert.equal(st2.state, 'failure');
});

test('обход ci: зелёный ci другого PR с той же головой и базой-подделкой не считается', async () => {
  const other = [ciRun({ pull_requests: link(OLD_MAIN, 'fake', 8) })];
  const st = await requiredChecksState(fakeApi(routes({ ci: other, jobs: okJobs })), pr, ['ci']);
  assert.equal(st.state, 'failure');
});

test('linkedToMain: номер, ветка и правка — все три', () => {
  assert.equal(linkedToMain({ pull_requests: link() }, 7, 'main', MAIN), true);
  assert.equal(linkedToMain({ pull_requests: link(MAIN, 'main', 8) }, 7, 'main', MAIN), false);
  assert.equal(linkedToMain({ pull_requests: link(MAIN, 'dev') }, 7, 'main', MAIN), false);
  assert.equal(linkedToMain({}, 7, 'main', MAIN), false);
  assert.equal(linkedToMain({ pull_requests: [...link(), ...link(OLD_MAIN, 'x', 8)] }, 7, 'main', MAIN), false);
});

test('нужен security-review, а job нет — failure', async () => {
  const jobs = { ...okJobs, 20: [{ name: 'review', conclusion: 'success' }] };
  const st = await requiredChecksState(fakeApi(routes({ jobs })), pr, ['review', 'security-review']);
  assert.equal(st.state, 'failure');
});

test('ревьюер вернул — failure; берётся последний запуск', async () => {
  const runs = [reviewRun({ id: 21 }), reviewRun({ id: 20 })];
  const jobs = { ...okJobs, 21: [{ name: 'review', conclusion: 'failure' }] };
  const st = await requiredChecksState(fakeApi(routes({ review: runs, jobs })), pr, ['review']);
  assert.equal(st.state, 'failure');
});

test('запуск из форка (или удалённого форка) на голове PR не считается проверкой и не заслоняет свой (#118, С1)', async () => {
  for (const repo of [{ full_name: 'evil/r' }, null]) {
    const forkOnly = await requiredChecksState(fakeApi(routes({ ci: [ciRun({ id: 30, head_repository: repo })], jobs: { ...okJobs, 30: [{ name: 'ci', conclusion: 'success' }] } })), pr, ['ci']);
    assert.equal(forkOnly.state, 'pending', JSON.stringify(repo));
    const both = [ciRun({ id: 31, head_repository: repo }), ciRun()];
    const st = await requiredChecksState(fakeApi(routes({ ci: both, jobs: { ...okJobs, 31: [{ name: 'ci', conclusion: 'failure' }] } })), pr, ['ci']);
    assert.equal(st.state, 'success', JSON.stringify(repo));
  }
  await assert.rejects(requiredChecksState(fakeApi(routes({ jobs: okJobs })), { ...pr, repo: undefined }, ['ci']));
});
