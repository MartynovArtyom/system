// ci-scope.mjs: когда ci идёт коротким путём (карточка 0.8).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needles, scope, SHORT_DIRS, touchesSandbox } from './ci-scope.mjs';

const never = () => false;

test('только .md из явного списка папок, никем не упомянуты → коротко', () => {
  assert.deepEqual(SHORT_DIRS, ['docs/decisions/', 'docs/reports/']);
  assert.equal(scope(['docs/decisions/stage-0.md', 'docs/reports/stage-1.md'], never).full, false);
});

test('любой не .md → полностью', () => {
  for (const f of ['docs/stage-map.json', 'apps/web/src/a.ts', 'docs/decisions/x.mdx', 'package.json']) {
    assert.equal(scope(['docs/decisions/a.md', f], never).full, true, f);
  }
});

test('.md вне списка (корень, docs/, apps/, packages/, ops/, tests/, .github/) → полностью', () => {
  for (const f of [
    'README.md', 'CLAUDE.md', 'docs/style.md', 'docs/README.md', 'apps/web/README.md', 'packages/db/NOTES.md',
    'ops/server/README.md', 'tests/acceptance/notes.md', '.github/prompts/review.md', 'docs/decisions-old/a.md',
  ]) {
    assert.equal(scope([f], never).full, true, f);
  }
});

test('ищется и полный путь, и голое имя: тесты собирают путь через join', () => {
  assert.deepEqual(needles('docs/decisions/stage-0.md'), ['docs/decisions/stage-0.md', 'stage-0.md']);
  assert.deepEqual(needles('README.md'), ['README.md']);
  const names = new Set(['stage-0.md']); // в коде есть только join(REPO, 'docs', 'decisions', 'stage-0.md')
  const mentioned = (f) => needles(f).some((n) => names.has(n));
  assert.equal(scope(['docs/decisions/stage-0.md'], mentioned).full, true);
  assert.equal(scope(['docs/decisions/stage-9.md'], mentioned).full, false);
});

test('пустой список → полностью', () => {
  assert.equal(scope([], never).full, true);
});

test('песочница проверяется, когда PR трогает её, сервер, compose или робота; неясно — тоже', () => {
  for (const f of ['sandbox/runner.py', 'ops/server/deploy.sh', '.github/workflows/ci.yml', 'docker-compose.yml', 'docker-compose.sandbox.yml', 'Dockerfile', 'apps/server/src/sandbox.ts']) {
    assert.equal(touchesSandbox(['README.md', f]), true, f);
  }
  assert.equal(touchesSandbox([]), true);
  assert.equal(touchesSandbox(['apps/server/src/app.ts', 'docs/sandbox/a.md', 'ops/watcher/a.ts']), false);
});
