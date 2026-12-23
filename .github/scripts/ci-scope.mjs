// ci.yml (карточка 0.8, #114): нужна ли полная проверка (сборка, тесты, приёмка) или PR меняет только тексты.
// Короткий путь — только по явному списку (SHORT_DIRS): каждый изменённый файл (и старое имя при переименовании)
// это .md в одной из этих папок, и ни его путь, ни голое имя файла не встречаются в коде, тестах, скриптах и
// настройках (CODE_PATHS). Голое имя ищется потому, что тесты собирают путь по частям (join(REPO, 'docs', …)).
// .md в apps/, packages/, ops/, tests/, .github/ и в корне — всегда полная: попадают в образ, читаются тестами
// и роботом. Всё прочее и любая неясность — полная. Вывод шага: full=true|false и
// sandbox=true|false: касается ли PR песочницы. Git grep — по дереву головы.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

/** Решение по списку файлов; mentioned(path) → true, если путь или имя файла упомянуты в файлах кода. */
export function scope(files, mentioned) {
  if (files.length === 0) return { full: true, why: 'список файлов пуст' };
  for (const f of files) {
    if (!f.endsWith('.md')) return { full: true, why: `${f}: не .md` };
    if (!SHORT_DIRS.some((d) => f.startsWith(d))) return { full: true, why: `${f}: не в ${SHORT_DIRS.join(', ')}` };
    if (mentioned(f)) return { full: true, why: `${f}: путь или имя файла упомянуты в коде или тестах` };
  }
  return { full: false, why: `только тексты .md (${files.length})` };
}

// Папки, где .md может идти коротким путём. Расширять — отдельным PR (это .github/, смотрит независимый).
export const SHORT_DIRS = ['docs/decisions/', 'docs/reports/'];

/** От чего зависит песочница (карточка 6.66, #384): сама, её сторона в Системе, compose, сервер и правила робота. */
export const SANDBOX_PATHS = ['sandbox/', 'ops/server/', '.github/', 'docker-compose', 'Dockerfile', 'apps/server/src/sandbox'];
export const touchesSandbox = (files) => files.length === 0 || files.some((f) => SANDBOX_PATHS.some((p) => f.startsWith(p)));

/** Что искать для файла: полный путь и голое имя. */
export function needles(f) {
  const name = f.slice(f.lastIndexOf('/') + 1);
  return name === f ? [f] : [f, name];
}

// Где искать: код, скрипты, настройки сборки и тестов, и весь tests/ (там и данные для тестов). Не ищем в
// записанных ответах сторожа (ops/watcher/test/recorded) и в тестах робота (.github/scripts/*.test.mjs): там
// пути — строки-примеры, файлы docs/ они не читают. Лишнее совпадение безопасно: просто полная проверка.
export const CODE_PATHS = [
  '*.ts', '*.tsx', '*.js', '*.mjs', '*.cjs', '*.sh', '*.yml', '*.yaml', '*.json', 'Dockerfile', 'tests/**',
  ':!ops/watcher/test/recorded/**', ':!.github/scripts/*.test.mjs',
];

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function main() {
  const [base, head] = process.argv.slice(2);
  let decision;
  let sandbox = true; // не разобрались — проверяем
  try {
    if (!/^[0-9a-f]{40}$/.test(base ?? '') || !/^[0-9a-f]{40}$/.test(head ?? '')) throw new Error('нужны полные хеши базы и головы');
    // --no-renames: и старое, и новое имя; -z: имена с любыми символами.
    const files = git(['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`]).split('\0').filter(Boolean);
    const mentioned = (f) => {
      try {
        const args = ['grep', '-l', '-F'];
        for (const n of needles(f)) args.push('-e', n);
        return git([...args, head, '--', ...CODE_PATHS]).trim() !== '';
      } catch (e) {
        if (e.status === 1) return false; // не найдено
        throw e;
      }
    };
    sandbox = touchesSandbox(files);
    decision = scope(files, mentioned);
  } catch (e) {
    decision = { full: true, why: `ошибка разбора, проверяю полностью: ${e.message}` };
  }
  console.log(`Полная проверка: ${decision.full} — ${decision.why}`);
  console.log(`Проверка песочницы: ${sandbox}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `full=${decision.full}\nsandbox=${sandbox}\n`);
  if (process.env.GITHUB_STEP_SUMMARY && !decision.full) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `PR меняет только тексты .md: сборка, тесты и приёмка не нужны (${decision.why}). Поиск ключей идёт.\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
