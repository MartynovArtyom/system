// Итоговая задача «ci» (карточка 2.24, #266). Робот слияния и сторож смотрят на одну задачу с именем ci; она зелёная,
// только если зелёные все части ci.yml и ни один приёмочный тест не потерян между частями.
// Вход: NEEDS = toJSON(needs) — итоги и выходы частей. Любая неясность — красный.

/** Части полной проверки; ci.yml сверяет с этим списком тест ci-gate.test.mjs. */
export const PARTS = ['checks', 'crawl-1', 'crawl-2', 'chat-1', 'chat-2', 'chat-3', 'chat-4', 'chat-5', 'chat-6', 'chat-7', 'acceptance', 'installs', 'sandbox'];
/** Части, между которыми поделён полный список приёмочных тестов: каждый тест — ровно в одной. */
export const SPLIT = ['chat-1', 'chat-2', 'chat-3', 'chat-4', 'chat-5', 'chat-6', 'chat-7', 'acceptance'];

/**
 * Тесты, которым у робота идти негде (карточка 0.27, #585); любой другой тест, не выполненный нигде, — красный.
 * «Т01.18: адрес Системы открыт по https» (stage0/version-page.spec.ts): сайта с https у робота нет.
 */
export const NOWHERE = ['7faf6f6ced879af5248e-7f8d15785de949ca7fe0'];

const ids = (value) => String(value ?? '').split(' ').filter(Boolean);

/** Решение: { ok, lines }. */
export function gate(needs, { nowhere = NOWHERE } = {}) {
  const lines = [];
  let ok = true;
  const bad = (s) => {
    ok = false;
    lines.push(`✗ ${s}`);
  };
  const names = Object.keys(needs ?? {}).sort();
  const expected = ['scope', ...PARTS].sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) bad(`состав частей: ждём ${expected.join(', ')}; есть ${names.join(', ')}`);

  const scope = needs?.scope;
  const full = scope?.outputs?.full;
  if (scope?.result !== 'success') bad(`scope: ${scope?.result ?? 'нет'}`);
  if (full !== 'true' && full !== 'false') bad(`scope не сказал, полная ли проверка: ${full ?? 'пусто'}`);

  const want = full === 'false' ? 'skipped' : 'success';
  for (const p of PARTS) {
    const result = needs?.[p]?.result ?? 'нет';
    if (result === want) lines.push(`✓ ${p}: ${result}`);
    else bad(`${p}: ${result}, ждём ${want}`);
  }
  if (!ok || full === 'false') return { ok, lines };

  // Замер песочницы идёт не в каждом PR: зелёная часть обязана сказать, что он шёл, если scope его потребовал.
  const box = scope.outputs.sandbox;
  if (box === 'true' && needs.sandbox.outputs?.measured !== 'true') bad('sandbox: замер нужен, но не шёл');
  if (box !== 'true' && box !== 'false') bad(`scope не сказал, нужен ли замер песочницы: ${box ?? 'пусто'}`);
  if (box === 'false') lines.push('  sandbox: замер не нужен, PR её не касается');

  // Все части зелёные: сверяем приёмочные тесты с полным списком.
  const all = ids(needs.checks.outputs?.all);
  if (all.length === 0) bad('нет полного списка приёмочных тестов');
  if (new Set(all).size !== all.length) bad('в полном списке приёмочных тестов повторы');
  const seen = new Map();
  let ran = 0;
  let skipped = 0;
  for (const p of SPLIT) {
    const r = ids(needs[p].outputs?.ran);
    const s = ids(needs[p].outputs?.skipped);
    if (r.length === 0) bad(`${p}: ни одного выполненного теста`);
    lines.push(`  ${p}: выполнено ${r.length}, пропущено ${s.length}`);
    ran += r.length;
    skipped += s.length;
    for (const id of [...r, ...s]) seen.set(id, [...(seen.get(id) ?? []), p]);
  }
  const known = new Set(all);
  for (const id of all) if (!seen.has(id)) bad(`тест ${id} есть в списке, но не попал ни в одну часть`);
  for (const [id, where] of seen) {
    if (!known.has(id)) bad(`тест ${id} (${where.join(', ')}) не из полного списка`);
    if (where.length > 1) bad(`тест ${id} попал в несколько частей: ${where.join(', ')}`);
  }
  if (ran !== all.length - skipped) bad(`выполнено ${ran}, ждём ${all.length} − ${skipped} пропущенных = ${all.length - skipped}`);

  // installs включает свои тесты переменными окружения: пропуск здесь значит, что тест не включился.
  const own = ids(needs.installs.outputs?.ran);
  const off = ids(needs.installs.outputs?.skipped);
  if (own.length === 0) bad('installs: ни одного выполненного теста');
  if (off.length > 0) bad(`installs: тесты не включились: ${off.join(', ')}`);
  for (const id of own) if (!known.has(id)) bad(`installs: тест ${id} не из полного списка`);
  lines.push(`  installs: выполнено ${own.length}`);

  // sandbox (карточка 0.26, #580) выполняет ровно тесты с пометкой @sandbox; в остальных частях они пропущены.
  const marked = new Set(ids(needs.checks.outputs?.sandbox));
  const boxed = ids(needs.sandbox.outputs?.ran);
  for (const id of ids(needs.sandbox.outputs?.skipped)) bad(`sandbox: тест ${id} не включился`);
  for (const id of marked) {
    if (!boxed.includes(id)) bad(`тест ${id} с пометкой @sandbox не выполнен в sandbox`);
    for (const p of SPLIT) if (ids(needs[p].outputs?.ran).includes(id)) bad(`тест ${id} с пометкой @sandbox выполнен в ${p}, где песочницы нет: в нём забыт пропуск`);
  }
  for (const id of boxed) if (!marked.has(id)) bad(`sandbox: тест ${id} без пометки @sandbox`);
  // В частях чата пропускают только такие тесты: иной пропуск значит, что тест не идёт нигде.
  for (const p of SPLIT.filter((x) => x.startsWith('chat-'))) {
    for (const id of ids(needs[p].outputs?.skipped)) if (!marked.has(id)) bad(`${p}: тест ${id} пропущен, а пометки @sandbox у него нет`);
  }
  lines.push(`  sandbox: выполнено ${boxed.length}`);

  const done = new Set([...SPLIT.flatMap((p) => ids(needs[p].outputs?.ran)), ...own, ...boxed]);
  const never = all.filter((id) => !done.has(id));
  lines.push(`Приёмочных тестов ${all.length}: выполнено ${all.length - never.length}, не выполнялись нигде ${never.length}${never.length ? ` (${never.join(', ')})` : ''}`);
  for (const id of never) if (!nowhere.includes(id)) bad(`тест ${id} не выполнен ни в одной части`);
  return { ok, lines };
}

function main() {
  const { ok, lines } = gate(JSON.parse(process.env.NEEDS ?? 'null'));
  console.log(lines.join('\n'));
  console.log(ok ? 'Все части проверки прошли.' : 'Проверка не прошла.');
  if (!ok) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
