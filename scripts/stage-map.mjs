#!/usr/bin/env node
// Карта ТЗ → этап → карточка → тест (карточка 0.6) и её проверка.
//
//   node scripts/stage-map.mjs --check            сверить docs/stage-map.json с тестами и пометками
//   node scripts/stage-map.mjs --check --stage 0  то же + приёмка этапа: у каждой строки этапа есть тест
//                                                 или запись проверки, пометок «ждём падения» его карточек нет
//   node scripts/stage-map.mjs --write            пересобрать поля tests и cards из tests/acceptance
//                                                 и tests/expected-fail.json (этапы и check не трогает)
//
// Без зависимостей. Тесты находятся по заголовкам test('…') в tests/acceptance/**/*.spec.ts;
// строка ТЗ в заголовке — по номеру вида Т01.18, Н.03, РЗ.04.

import { readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MAP_FILE = join(ROOT, 'docs', 'stage-map.json');
const TESTS_DIR = join(ROOT, 'tests', 'acceptance');
const EXPECTED_FAIL_FILE = join(ROOT, 'tests', 'expected-fail.json');
const ROW_ID = /(?:Т\d{2}\.\d{2}|Н\.\d{2}|РЗ\.\d{2})/g;
const TEST_TITLE = /\btest\(\s*(['"`])((?:\\.|(?!\1).)+)\1/g;

function specFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...specFiles(p));
    else if (name.endsWith('.spec.ts')) out.push(p);
  }
  return out.sort();
}

/** Все приёмочные тесты: { file, title, rows[] }. */
function discoverTests() {
  const tests = [];
  for (const file of specFiles(TESTS_DIR)) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(TEST_TITLE)) {
      const title = m[2];
      tests.push({ file: relative(ROOT, file).split('\\').join('/'), title, rows: [...new Set(title.match(ROW_ID) ?? [])] });
    }
  }
  return tests;
}

/** Пометки «ждём падения»: Map<заголовок теста, карточка>. */
function expectedFail() {
  const data = JSON.parse(readFileSync(EXPECTED_FAIL_FILE, 'utf8'));
  const byTitle = new Map();
  for (const [card, titles] of Object.entries(data)) for (const t of titles) byTitle.set(t, card);
  return byTitle;
}

/** Поля tests и cards для каждой строки, как их видно из репозитория. */
function derived(tests, marks, map) {
  const out = {};
  const slot = (id) => (out[id] ??= { tests: [], cards: new Set() });
  for (const t of tests) {
    for (const id of t.rows) {
      slot(id).tests.push(`${t.file} › ${t.title}`);
      const card = marks.get(t.title);
      if (card) slot(id).cards.add(card);
    }
  }
  // Карточки, чьи пометки уже сняты (сделанные), записаны в карте руками: cards_done.
  for (const [id, row] of Object.entries(map.rows)) for (const c of row.cards_done ?? []) slot(id).cards.add(c);
  for (const v of Object.values(out)) v.cards = [...v.cards].sort();
  return out;
}

function main(argv) {
  const write = argv.includes('--write');
  const check = argv.includes('--check');
  const si = argv.indexOf('--stage');
  const stage = si >= 0 ? Number(argv[si + 1]) : null;
  if (!write && !check) {
    console.error('нужен --check или --write');
    return 2;
  }
  const map = JSON.parse(readFileSync(MAP_FILE, 'utf8'));
  const tests = discoverTests();
  const marks = expectedFail();
  const d = derived(tests, marks, map);

  if (write) {
    for (const [id, row] of Object.entries(map.rows)) {
      row.tests = d[id]?.tests ?? [];
      row.cards = d[id]?.cards ?? [];
    }
    writeFileSync(MAP_FILE, JSON.stringify(map, null, 2) + '\n');
    console.log(`записано: ${Object.keys(map.rows).length} строк`);
    return 0;
  }

  const errors = [];
  const warnings = [];
  const ids = Object.keys(map.rows);
  if (ids.length !== map.rows_total) errors.push(`в карте ${ids.length} строк, ожидалось rows_total=${map.rows_total}`);
  for (const [id, row] of Object.entries(map.rows)) {
    if (!Number.isInteger(row.stage) || row.stage < 0 || row.stage > map.stages_max)
      errors.push(`${id}: этап ${row.stage} вне 0–${map.stages_max}`);
    if (JSON.stringify(row.tests ?? []) !== JSON.stringify(d[id]?.tests ?? []))
      errors.push(`${id}: поле tests не совпадает с тестами (запустите --write)`);
    if (JSON.stringify(row.cards ?? []) !== JSON.stringify(d[id]?.cards ?? []))
      errors.push(`${id}: поле cards не совпадает с пометками (запустите --write)`);
  }
  for (const t of tests) {
    if (t.rows.length === 0) warnings.push(`тест без строки ТЗ в заголовке: ${t.file} › ${t.title}`);
    for (const id of t.rows) if (!map.rows[id]) errors.push(`тест ссылается на строку ${id}, которой нет в карте: ${t.title}`);
  }
  for (const [title, card] of marks) {
    if (!tests.some((t) => t.title === title || title.endsWith(` › ${t.title}`)))
      errors.push(`пометка карточки ${card} на несуществующий тест: ${title}`);
  }

  if (stage !== null) {
    const rows = ids.filter((id) => map.rows[id].stage === stage);
    console.log(`этап ${stage}: строк ${rows.length}`);
    for (const id of rows) {
      const r = map.rows[id];
      const how = r.tests.length ? `тестов: ${r.tests.length}` : r.check ? `запись: ${r.check}` : null;
      if (!how) errors.push(`${id} (этап ${stage}): нет ни теста, ни записи проверки`);
      console.log(`  ${id}  ${how ?? '—'}`);
    }
    const left = [...marks].filter(([, card]) => card.split('.')[0] === String(stage));
    for (const [title, card] of left) errors.push(`осталась пометка «ждём падения» карточки ${card}: ${title}`);
    if (!left.length) console.log(`  пометок «ждём падения» карточек ${stage}.x нет`);
  }

  for (const w of warnings) console.log(`внимание: ${w}`);
  for (const e of errors) console.error(`ошибка: ${e}`);
  console.log(errors.length ? `НЕ СХОДИТСЯ: ${errors.length}` : 'сходится');
  return errors.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
