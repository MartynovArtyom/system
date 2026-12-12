// Модульные тесты scripts/stage-map.mjs: pnpm test:scripts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverTests, main } from './stage-map.mjs';

const SPEC = `
import { test } from '../../support/test';
test('Т01.18: версия видна', async () => {});
test.fail("Т01.01: установщик открыт", async () => {});
test.skip('Т03.07: без приглашения нельзя', async () => {});
test('без строки ТЗ', async () => {});
`;

/** Временный репозиторий: карта, тесты, пометки. */
function repo({ rows, marks = {}, spec = SPEC }) {
  const root = mkdtempSync(join(tmpdir(), 'stage-map-'));
  mkdirSync(join(root, 'docs'));
  mkdirSync(join(root, 'tests', 'acceptance', 'stage0'), { recursive: true });
  writeFileSync(join(root, 'tests', 'acceptance', 'stage0', 'a.spec.ts'), spec);
  writeFileSync(join(root, 'tests', 'expected-fail.json'), JSON.stringify(marks));
  const map = { rows_total: Object.keys(rows).length, stages_max: 16, rows };
  writeFileSync(join(root, 'docs', 'stage-map.json'), JSON.stringify(map));
  return root;
}

function run(argv, root) {
  const out = [];
  const code = main(argv, root, (s) => out.push(s), (s) => out.push(s));
  return { code, text: out.join('\n') };
}

const ROWS = () => ({
  'Т01.18': { stage: 0, cards_done: ['0.1'] },
  'Т01.01': { stage: 1 },
  'Т03.07': { stage: 1 },
  'Н.03': { stage: 0, check: 'запись' },
});

test('находит test, test.fail и test.skip и строки ТЗ в заголовках', () => {
  const root = repo({ rows: ROWS() });
  const t = discoverTests(root);
  assert.deepEqual(
    t.map((x) => [x.title, x.rows]),
    [
      ['Т01.18: версия видна', ['Т01.18']],
      ['Т01.01: установщик открыт', ['Т01.01']],
      ['Т03.07: без приглашения нельзя', ['Т03.07']],
      ['без строки ТЗ', []],
    ],
  );
});

test('после --write карта сходится, этап 0 принят', () => {
  const root = repo({ rows: ROWS(), marks: { '1.3': ['Т01.01: установщик открыт'] } });
  assert.equal(run(['--write'], root).code, 0);
  const map = JSON.parse(readFileSync(join(root, 'docs', 'stage-map.json'), 'utf8'));
  assert.deepEqual(map.rows['Т01.18'].cards, ['0.1']);
  assert.deepEqual(map.rows['Т01.01'].cards, ['1.3']);
  const r = run(['--check', '--stage', '0'], root);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /сходится/);
  assert.match(r.text, /тест без строки ТЗ в заголовке/);
});

test('поля tests или cards разошлись с репозиторием', () => {
  const root = repo({ rows: ROWS() });
  run(['--write'], root);
  const p = join(root, 'docs', 'stage-map.json');
  const map = JSON.parse(readFileSync(p, 'utf8'));
  map.rows['Т01.18'].tests = [];
  map.rows['Т03.07'].cards = ['9.9'];
  writeFileSync(p, JSON.stringify(map));
  const r = run(['--check'], root);
  assert.equal(r.code, 1);
  assert.match(r.text, /Т01\.18: поле tests не совпадает/);
  assert.match(r.text, /Т03\.07: поле cards не совпадает/);
});

test('тест ссылается на строку, которой нет в карте', () => {
  const rows = ROWS();
  delete rows['Т03.07'];
  const root = repo({ rows });
  run(['--write'], root);
  const r = run(['--check'], root);
  assert.equal(r.code, 1);
  assert.match(r.text, /строку Т03\.07, которой нет в карте/);
});

test('пометка висит на несуществующем тесте', () => {
  const root = repo({ rows: ROWS(), marks: { '1.3': ['Т01.01: такого теста нет'] } });
  run(['--write'], root);
  const r = run(['--check'], root);
  assert.equal(r.code, 1);
  assert.match(r.text, /пометка карточки 1\.3 на несуществующий тест/);
});

test('у строки этапа нет ни теста, ни записи check', () => {
  const rows = ROWS();
  delete rows['Н.03'].check;
  const root = repo({ rows });
  run(['--write'], root);
  const r = run(['--check', '--stage', '0'], root);
  assert.equal(r.code, 1);
  assert.match(r.text, /Н\.03 \(этап 0\): нет ни теста, ни записи проверки/);
});

test('осталась пометка «ждём падения» карточки этапа', () => {
  const root = repo({ rows: ROWS(), marks: { '0.2': ['Т01.18: версия видна'] } });
  run(['--write'], root);
  const r = run(['--check', '--stage', '0'], root);
  assert.equal(r.code, 1);
  assert.match(r.text, /осталась пометка «ждём падения» карточки 0\.2/);
  // пометки другого этапа не мешают
  const root1 = repo({ rows: ROWS(), marks: { '1.3': ['Т01.01: установщик открыт'] } });
  run(['--write'], root1);
  assert.equal(run(['--check', '--stage', '0'], root1).code, 0);
});

test('число строк не совпадает с rows_total', () => {
  const root = repo({ rows: ROWS() });
  run(['--write'], root);
  const p = join(root, 'docs', 'stage-map.json');
  const map = JSON.parse(readFileSync(p, 'utf8'));
  map.rows_total = 99;
  writeFileSync(p, JSON.stringify(map));
  assert.match(run(['--check'], root).text, /ожидалось rows_total=99/);
});

test('нет или битый файл карты — понятная ошибка и код 2', () => {
  const root = repo({ rows: ROWS() });
  writeFileSync(join(root, 'docs', 'stage-map.json'), '{битый');
  const r = run(['--check'], root);
  assert.equal(r.code, 2);
  assert.match(r.text, /не читается .*stage-map\.json/);
});

test('без --check и --write — код 2', () => {
  assert.equal(run([], repo({ rows: ROWS() })).code, 2);
});
