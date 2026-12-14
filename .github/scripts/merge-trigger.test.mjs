// merge-trigger.mjs на подставных ответах API (карточка 0.8).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeRunTitle, triggerMerge } from './merge-trigger.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'c'.repeat(40);

function fakeApi(runsByCall) {
  const calls = [];
  let n = 0;
  return {
    repo: 'o/r',
    calls,
    async get(path) {
      calls.push(['GET', path]);
      const runs = typeof runsByCall === 'function' ? runsByCall(n++) : runsByCall;
      return { workflow_runs: runs };
    },
    async post(path, body) {
      calls.push(['POST', path, body]);
      return null;
    },
  };
}

const ev = (over = {}) => ({ workflow_run: { id: 1, event: 'pull_request', conclusion: 'success', path: '.github/workflows/ci.yml', head_sha: HEAD, pull_requests: [{ number: 7 }], head_repository: { full_name: 'o/r' }, actor: { login: 'o', type: 'User' }, ...over } });
const mergeRun = (over = {}) => ({ id: 50, display_title: mergeRunTitle(7, HEAD), head_sha: HEAD, event: 'pull_request_target', path: '.github/workflows/merge.yml', status: 'completed', run_attempt: 1, ...over });
const reruns = (api) => api.calls.filter((c) => c[0] === 'POST').map((c) => c[1]);
const fast = { sleep: async () => {}, tries: 3 };

test('ci зелёный → перезапуск запуска merge.yml этого PR и этой головы', async () => {
  const api = fakeApi([mergeRun({ id: 40 }), mergeRun({ id: 50 })]);
  await triggerMerge(api, ev(), fast);
  assert.deepEqual(reruns(api), ['/actions/runs/50/rerun']);
});

test('ci красный или отменён → ничего', async () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped']) {
    const api = fakeApi([mergeRun()]);
    await triggerMerge(api, ev({ conclusion }), fast);
    assert.deepEqual(api.calls, []);
  }
});

test('не pull_request (push, workflow_dispatch) → ничего', async () => {
  const api = fakeApi([mergeRun()]);
  await triggerMerge(api, ev({ event: 'push' }), fast);
  assert.deepEqual(api.calls, []);
});

test('чужие запуски не перезапускаются: другое имя, голова, событие, файл', async () => {
  const api = fakeApi([
    mergeRun({ id: 61, display_title: mergeRunTitle(8, HEAD) }),
    mergeRun({ id: 62, head_sha: OTHER }),
    mergeRun({ id: 63, event: 'pull_request' }),
    mergeRun({ id: 64, path: '.github/workflows/merge.yml@side' }),
  ]);
  const lines = await triggerMerge(api, ev(), fast);
  assert.deepEqual(reruns(api), []);
  assert.match(lines.join('\n'), /нечего перезапускать/);
});

test('у запуска ci нет PR (форк) → ничего', async () => {
  const api = fakeApi([mergeRun()]);
  await triggerMerge(api, ev({ pull_requests: [] }), fast);
  assert.deepEqual(api.calls, []);
});

test('плохая голова → ничего', async () => {
  const api = fakeApi([mergeRun()]);
  await triggerMerge(api, ev({ head_sha: 'main' }), fast);
  assert.deepEqual(api.calls, []);
});

test('запуск merge.yml ещё идёт → ждёт и перезапускает, когда закончился', async () => {
  const api = fakeApi((n) => [mergeRun({ status: n < 2 ? 'in_progress' : 'completed' })]);
  await triggerMerge(api, ev(), fast);
  assert.deepEqual(reruns(api), ['/actions/runs/50/rerun']);
});

test('запуск merge.yml так и не закончился → не перезапускает', async () => {
  const api = fakeApi([mergeRun({ status: 'in_progress' })]);
  const lines = await triggerMerge(api, ev(), fast);
  assert.deepEqual(reruns(api), []);
  assert.match(lines.join('\n'), /ещё in_progress/);
});

test('запуск не из файла ci.yml (другой файл с именем ci) → ничего', async () => {
  for (const path of ['.github/workflows/fake.yml', '.github/workflows/ci.yml@side', undefined]) {
    const api = fakeApi([mergeRun()]);
    await triggerMerge(api, ev({ path }), fast);
    assert.deepEqual(api.calls, [], String(path));
  }
});

test('ci из форка или запущенный не владельцем → ничего', async () => {
  for (const over of [{ head_repository: { full_name: 'x/r' } }, { actor: { login: 'x', type: 'User' } }, { actor: { login: 'o', type: 'Bot' } }, { head_repository: null }]) {
    const api = fakeApi([mergeRun()]);
    await triggerMerge(api, ev(over), fast);
    assert.deepEqual(api.calls, [], JSON.stringify(over));
  }
});
