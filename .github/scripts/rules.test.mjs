// Модульные тесты правил робота: node --test ".github/scripts/*.test.mjs"
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  cardFromTitle,
  checkCases,
  classify,
  expectedFailViolations,
  isCode,
  loadProtected,
  patternToRegExp,
  scriptsChanged,
  securityReasons,
} from './rules.mjs';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const protectedList = loadProtected(read('../robot-protected.json'));
const files = (...names) => names.map((filename) => ({ filename }));
const base = { files: [], protectedList, packageJsons: [], expectedFail: null, title: '0.5: сервер' };

test('сопоставитель совпадает со всеми парами robot-protected.cases.json', () => {
  assert.deepEqual(checkCases(protectedList, read('../robot-protected.cases.json')), []);
});

test('шаблоны: папка, звёздочка, ** в начале', () => {
  assert.ok(patternToRegExp('ops/watcher/').test('ops/watcher/a/b.ts'));
  assert.ok(!patternToRegExp('ops/watcher/').test('ops/watcher'));
  assert.ok(patternToRegExp('**/tsconfig*.json').test('tsconfig.json'));
  assert.ok(patternToRegExp('**/tsconfig*.json').test('a/b/tsconfig.build.json'));
  assert.ok(!patternToRegExp('src/*.ts').test('src/a/b.ts'));
  assert.throws(() => patternToRegExp('a/**/b'));
});

test('расхождение с парами видно', () => {
  const weak = loadProtected({ version: 1, paths: ['.github/'] });
  assert.ok(checkCases(weak, read('../robot-protected.cases.json')).length > 0);
});

test('код и приёмочные тесты в одном PR — отказ', () => {
  const v = classify({ ...base, files: files('apps/server/src/app.ts', 'tests/acceptance/stage0/x.spec.ts') });
  assert.equal(v.refusals.length, 1);
});

test('только приёмочные тесты и docs — не отказ', () => {
  const v = classify({ ...base, files: files('tests/acceptance/stage1/a.spec.ts', 'docs/x.md') });
  assert.deepEqual(v.refusals, []);
  assert.deepEqual(v.requiredChecks, ['ci', 'review']);
});

test('что считается кодом', () => {
  assert.equal(isCode('apps/server/src/app.ts'), true);
  assert.equal(isCode('tests/support/test.ts'), true);
  assert.equal(isCode('tests/expected-fail.json'), false);
  assert.equal(isCode('README.md'), false);
  assert.equal(isCode('docs/decisions/stage-0.md'), false);
});

test('ослабление ci.yml: защищён, робот не сливает никогда, нужны три ревьюера', () => {
  const v = classify({ ...base, files: files('.github/workflows/ci.yml') });
  assert.ok(v.protectedHits.length > 0);
  assert.deepEqual(v.neverMergeHits, ['.github/workflows/ci.yml']);
  assert.deepEqual(v.requiredChecks, ['ci', 'review', 'security-review', 'independent-review']);
});

test('переименование из защищённого пути тоже защищено', () => {
  const v = classify({ ...base, files: [{ filename: 'tests/helper.ts', previous_filename: 'tests/support/test.ts' }] });
  assert.ok(v.protectedHits.some((h) => h.startsWith('tests/support/test.ts')));
});

test('ops/server и ops/watcher — не сливать никогда; tsconfig — три проверки, сливать можно', () => {
  assert.equal(classify({ ...base, files: files('ops/server/deploy.sh') }).neverMergeHits.length, 1);
  assert.equal(classify({ ...base, files: files('ops/watcher/src/i.ts') }).neverMergeHits.length, 1);
  const ts = classify({ ...base, files: files('apps/server/tsconfig.json') });
  assert.equal(ts.neverMergeHits.length, 0);
  assert.ok(ts.needsIndependent && ts.needsSecurity);
});

test('команды в package.json — защищено; зависимости — нет', () => {
  const pkg = { scripts: { test: 'vitest run' }, devDependencies: { a: '1' } };
  const changedScripts = { scripts: { test: 'true' }, devDependencies: { a: '1' } };
  const changedDeps = { scripts: { test: 'vitest run' }, devDependencies: { a: '2' } };
  assert.equal(scriptsChanged(pkg, changedScripts), true);
  assert.equal(scriptsChanged(pkg, changedDeps), false);
  const v = classify({ ...base, files: files('package.json'), packageJsons: [{ path: 'package.json', base: pkg, head: changedScripts }] });
  assert.ok(v.needsIndependent);
});

test('номер карточки из заголовка', () => {
  assert.equal(cardFromTitle('0.3: робот'), '0.3');
  assert.equal(cardFromTitle('0.3 [разработчик] робот'), '0.3');
  assert.equal(cardFromTitle('10.12: x'), '10.12');
  assert.equal(cardFromTitle('Робот 0.3'), null);
  assert.equal(cardFromTitle('0.31x'), null);
});

test('expected-fail: снять свои пометки можно', () => {
  assert.deepEqual(expectedFailViolations({ '0.3': ['a', 'b'], '0.4': ['c'] }, { '0.3': ['a'], '0.4': ['c'] }, '0.3'), []);
  assert.deepEqual(expectedFailViolations({ '0.3': ['a'] }, {}, '0.3'), []);
});

test('expected-fail: снять чужую пометку — отказ', () => {
  const v = expectedFailViolations({ '0.3': ['a'], '0.4': ['c'] }, { '0.3': ['a'] }, '0.3');
  assert.equal(v.length, 1);
  assert.match(v[0], /чужие/);
});

test('expected-fail: добавить пометку вместе с кодом — отказ, и своей карточке тоже', () => {
  assert.equal(expectedFailViolations({}, { '0.3': ['a'] }, '0.3').length, 1);
  assert.equal(expectedFailViolations({ '0.4': ['c'] }, { '0.4': ['c', 'd'] }, '0.3').length, 1);
});

test('expected-fail: PR без кода может добавлять пометки любой карточки', () => {
  assert.deepEqual(expectedFailViolations({ '0.1': ['a'] }, { '0.1': ['a', 'b'], '0.5': ['c'] }, '0.2', { allowAdd: true }), []);
});

test('expected-fail: PR без кода не может снимать или менять чужие пометки', () => {
  assert.equal(expectedFailViolations({ '0.1': ['a'] }, {}, '0.2', { allowAdd: true }).length, 1);
  // замена названия = снятие старого + добавление нового: снятие чужого — отказ
  assert.equal(expectedFailViolations({ '0.1': ['a'] }, { '0.1': ['a2'] }, '0.2', { allowAdd: true }).length, 1);
});

test('expected-fail: замена своей пометки вместе с кодом — отказ (добавление)', () => {
  assert.equal(expectedFailViolations({ '0.3': ['a'] }, { '0.3': ['a2'] }, '0.3').length, 1);
});

test('expected-fail: без номера карточки снимать нельзя', () => {
  assert.equal(expectedFailViolations({ '0.3': ['a'] }, {}, null).length, 1);
});

test('expected-fail: плохой формат — отказ', () => {
  assert.equal(expectedFailViolations({}, { '0.3': 'a' }, '0.3').length, 1);
  assert.equal(expectedFailViolations({}, [], '0.3').length, 1);
});

test('classify: чужая пометка в expected-fail → отказ', () => {
  const v = classify({
    ...base,
    title: '0.3: робот',
    files: files('tests/expected-fail.json'),
    expectedFail: { base: { '0.4': ['x'] }, head: {} },
  });
  assert.equal(v.refusals.length, 1);
});

test('classify: PR тестировщика (только tests/acceptance/ и новые пометки) — не отказ', () => {
  const v = classify({
    ...base,
    title: '0.2 [тестировщик] тесты',
    files: files('tests/acceptance/stage1/a.spec.ts', 'tests/expected-fail.json'),
    expectedFail: { base: {}, head: { '0.8': ['Т02.01: вход'] } },
  });
  assert.deepEqual(v.refusals, []);
  assert.deepEqual(v.requiredChecks, ['ci', 'review']);
});

test('classify: код + новые пометки — отказ', () => {
  const v = classify({
    ...base,
    title: '0.3: робот',
    files: files('apps/server/src/app.ts', 'tests/expected-fail.json'),
    expectedFail: { base: {}, head: { '0.3': ['x'] } },
  });
  assert.equal(v.refusals.length, 1);
});

test('зона безопасности по именам', () => {
  assert.deepEqual(securityReasons('apps/server/src/auth/login.ts'), ['вход']);
  assert.deepEqual(securityReasons('packages/db/src/seam.ts'), ['шов']);
  assert.deepEqual(securityReasons('ops/server/x.sh'), ['ops/']);
  assert.deepEqual(securityReasons('apps/server/src/app.ts'), []);
  assert.ok(classify({ ...base, files: files('apps/server/src/uploads/x.ts') }).needsSecurity);
});
