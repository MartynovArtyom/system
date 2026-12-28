// ci.yml (карточка 2.24, #266): какие приёмочные тесты есть и какие выполнены в этой части проверки.
//   node ci-tests.mjs list <отчёт.json>      — полный список (playwright --list --reporter=json) → выходы all и sandbox
//                                              (sandbox — те из них, что с пометкой @sandbox; карточка 0.26, #580)
//   node ci-tests.mjs ran <отчёт.json> [...] — отчёты запусков этой части → выходы ran и skipped
//   node ci-tests.mjs sandbox <отчёт.json>   — то же для части sandbox: помеченных тестов может не быть ни одного
// Тест опознаётся по id Playwright: он считается из проекта, файла и полного названия, поэтому одинаков в общем
// списке и в любой части. Итог сверяет ci-gate.mjs. Выходы задач, а не артефакты: без стороннего действия.
import { appendFileSync, readFileSync } from 'node:fs';

/** Все тесты отчёта: [{ id, title, skipped, tags }]. Ошибка загрузки файла теста — исключение, а не короткий список. */
export function testsOf(report, { empty = false } = {}) {
  if (!Array.isArray(report?.suites)) throw new Error('это не JSON-отчёт Playwright: нет suites');
  if ((report.errors ?? []).length > 0) throw new Error(`в отчёте ошибки: ${report.errors.map((e) => e.message ?? '?').join('; ')}`);
  const out = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      if (typeof spec.id !== 'string' || !/^[\w-]+$/.test(spec.id)) throw new Error(`у теста нет id: ${spec.title}`);
      const skipped = (spec.tests ?? []).every((t) => t.status === 'skipped');
      out.push({ id: spec.id, title: `${spec.file} › ${spec.title}`, skipped, tags: spec.tags });
    }
    for (const s of suite.suites ?? []) walk(s);
  };
  for (const s of report.suites) walk(s);
  if (out.length === 0 && !empty) throw new Error('в отчёте нет ни одного теста');
  return out;
}

/** Тест с пометкой @sandbox; в отчёте Playwright пометки без «@». Нет поля tags — отчёт не тот, а не «тест без пометок». */
function needsSandbox({ title, tags }) {
  if (!Array.isArray(tags)) throw new Error(`в отчёте нет пометок теста: ${title}`);
  return tags.some((t) => t === 'sandbox' || t === '@sandbox');
}

/** Выходы шага по режиму и отчётам. */
export function outputs(mode, reports) {
  const tests = reports.flatMap((r) => testsOf(r, { empty: mode === 'sandbox' }));
  const ids = (list) => list.map((t) => t.id).join(' ');
  if (mode === 'list') return { all: ids(tests), sandbox: ids(tests.filter(needsSandbox)) };
  if (mode === 'ran' || mode === 'sandbox') return { ran: ids(tests.filter((t) => !t.skipped)), skipped: ids(tests.filter((t) => t.skipped)) };
  throw new Error(`неизвестный режим ${mode}`);
}

function main() {
  const [mode, ...files] = process.argv.slice(2);
  if (files.length === 0) throw new Error('не указан отчёт');
  const reports = files.map((f) => JSON.parse(readFileSync(f, 'utf8')));
  for (const [name, value] of Object.entries(outputs(mode, reports))) {
    console.log(`${name}: ${value === '' ? 0 : value.split(' ').length}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
  if (mode !== 'list') {
    for (const t of reports.flatMap((r) => testsOf(r, { empty: true })).filter((x) => x.skipped)) console.log(`пропущен здесь: ${t.id} ${t.title}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
