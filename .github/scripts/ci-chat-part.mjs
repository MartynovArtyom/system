// ci.yml (карточка 0.25, #557): список тестов чата для одной части chat-N.
//   node ci-chat-part.mjs <номер части> <отчёт.json> — отчёт: playwright --list --reporter=json по этапу 3;
//   печатает список для --test-list, по тесту в строке.
// Почему не --shard: Playwright делит поровну по числу тестов, а долгие тесты стоят в файле рядом, и одна часть выходит
// вдвое дольше другой. Свои доли он в этом файле не соблюдает: из-за beforeAll режет его только на равные куски.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Доли частей chat-1, chat-2, … Посчитаны по длительности тестов из журналов шести прогонов 28.12.2026 так, чтобы самая
 * долгая часть была короче и сейчас, и когда войдут написанные к этому дню тесты артефактов и удаления. Новые тесты делятся
 * в тех же долях, ни один не теряется при любом их числе. Одна часть снова вдвое дольше другой — доли пора пересчитать.
 */
export const SHARES = [63, 28, 35, 45, 24, 36, 30];

/** Строки списка всех тестов отчёта, в порядке файла. Непонятный отчёт или название — исключение, а не короткий список. */
export function lines(report) {
  if (!Array.isArray(report?.suites)) throw new Error('это не JSON-отчёт Playwright: нет suites');
  if ((report.errors ?? []).length > 0) throw new Error(`в отчёте ошибки: ${report.errors.map((e) => e.message ?? '?').join('; ')}`);
  const out = [];
  const walk = (suite, groups) => {
    for (const spec of suite.specs ?? []) {
      const path = [spec.file, ...groups, spec.title];
      if (path.some((p) => typeof p !== 'string' || p === '' || /[›\r\n]/.test(p))) throw new Error(`название теста не годится для списка: ${path.join(' | ')}`);
      out.push(path.join(' › '));
    }
    for (const s of suite.suites ?? []) walk(s, [...groups, s.title]);
  };
  for (const file of report.suites) walk(file, []);
  if (out.length === 0) throw new Error('в отчёте нет ни одного теста');
  if (new Set(out).size !== out.length) throw new Error('в отчёте два теста с одним названием: часть взяла бы оба');
  return out;
}

/** Тесты части n (с единицы): подряд идущий кусок. Части вместе — весь список, без повторов. */
export function part(list, n, shares = SHARES) {
  if (!Number.isInteger(n) || n < 1 || n > shares.length) throw new Error(`части ${n} нет, всего их ${shares.length}`);
  const sum = (k) => shares.slice(0, k).reduce((a, b) => a + b, 0);
  const edge = (k) => Math.round((list.length * sum(k)) / sum(shares.length));
  const out = list.slice(edge(n - 1), edge(n));
  if (out.length === 0) throw new Error(`части ${n} не досталось ни одного теста`);
  return out;
}

function main() {
  const [n, file] = process.argv.slice(2);
  if (!n || !file) throw new Error('нужны номер части и отчёт');
  console.log(part(lines(JSON.parse(readFileSync(file, 'utf8'))), Number(n)).join('\n'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
