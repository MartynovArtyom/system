// Опознание проверок по запуску workflow — на записанных (подставных) ответах GitHub API.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApi, requiredChecksState, workflowSourceSha } from './github.mjs';

const HEAD = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const OLD_MAIN = 'c'.repeat(40);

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

const ciRun = (over = {}) => ({ id: 10, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: HEAD, status: 'completed', run_attempt: 1, ...over });
const reviewRun = (over = {}) => ({
  id: 20,
  path: '.github/workflows/review.yml',
  event: 'pull_request_target',
  head_sha: HEAD,
  display_title: `review PR #7 @ ${HEAD}`,
  pull_requests: [{ number: 7, head: { sha: HEAD }, base: { sha: MAIN } }],
  status: 'completed',
  run_attempt: 1,
  ...over,
});

function routes({ ci = [ciRun()], review = [reviewRun()], jobs = {}, blobs = { [MAIN]: 'blob1', [OLD_MAIN]: 'blob1' } } = {}) {
  return [
    [/^\/actions\/workflows\/ci\.yml\/runs/, { workflow_runs: ci }],
    [/^\/actions\/workflows\/review\.yml\/runs/, { workflow_runs: review }],
    [/^\/actions\/runs\/(\d+)\/jobs/, (p) => ({ jobs: jobs[p.match(/runs\/(\d+)/)[1]] ?? [] })],
    [/^\/contents\/\.github\/workflows\/review\.yml\?ref=/, (p) => ({ sha: blobs[p.split('ref=')[1]] })],
  ];
}

const okJobs = { 10: [{ name: 'ci', conclusion: 'success' }], 20: [{ name: 'review', conclusion: 'success' }, { name: 'security-review', conclusion: 'success' }] };
const pr = { number: 7, headSha: HEAD, mainSha: MAIN };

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

test('файл review.yml в запуске отличается от main — failure', async () => {
  const st = await requiredChecksState(fakeApi(routes({ jobs: okJobs, blobs: { [MAIN]: 'blob1', [OLD_MAIN]: 'blob0' } })), { ...pr }, ['review']);
  // запуск взял файл с MAIN (база в pull_requests) — совпадает
  assert.equal(st.state, 'success');
  const old = [reviewRun({ pull_requests: [{ number: 7, base: { sha: OLD_MAIN } }] })];
  const st2 = await requiredChecksState(fakeApi(routes({ review: old, jobs: okJobs, blobs: { [MAIN]: 'blob1', [OLD_MAIN]: 'blob0' } })), pr, ['review']);
  assert.equal(st2.state, 'failure');
});

test('если head_sha запуска review — база, файл берётся с неё', async () => {
  const atBase = [reviewRun({ head_sha: OLD_MAIN, pull_requests: [] })];
  const st = await requiredChecksState(fakeApi(routes({ review: atBase, jobs: okJobs, blobs: { [MAIN]: 'blob1', [OLD_MAIN]: 'blob1' } })), pr, ['review']);
  assert.equal(st.state, 'success');
  assert.equal(workflowSourceSha(atBase[0], 7, HEAD), OLD_MAIN);
});

test('нельзя доказать исходную правку файла — failure', async () => {
  const st = await requiredChecksState(fakeApi(routes({ review: [reviewRun({ pull_requests: [] })], jobs: okJobs })), pr, ['review']);
  assert.equal(st.state, 'failure');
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
