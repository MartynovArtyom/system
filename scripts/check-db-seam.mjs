#!/usr/bin/env node
// Проверка шва к базе (карточка 1.1, п. 3 и 4). Запуск: node scripts/check-db-seam.mjs [<корень репозитория>]
// 1. Вне packages/db нет клиента базы: ни импорта, ни require, ни import() пакетов-клиентов PostgreSQL и ORM.
// 2. Вне packages/db нет строк SQL (в строковых литералах и шаблонах кода) и файлов .sql.
// 3. Миграции packages/db/migrations и packages/db/journal-migrations только добавляющие (expand): только .sql, без «-- Down Migration»,
//    без DROP, RENAME, TRUNCATE, DELETE, UPDATE, смены типа и NOT NULL у столбца. Известные исключения — KNOWN_EXCEPTIONS.
// Код читается разбором TypeScript (строки и импорты, не комментарии). Проверяются файлы под git.
// В CI проверку запускает тест packages/db/src/seam.test.ts (идёт в «Модульные тесты»).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const SEAM_DIR = 'packages/db/';
export const MIGRATIONS_DIR = 'packages/db/migrations/';
/** Миграции базы журнала (карточка 2.2): то же правило «только добавляющие». */
export const JOURNAL_MIGRATIONS_DIR = 'packages/db/journal-migrations/';
const MIGRATION_DIRS = [MIGRATIONS_DIR, JOURNAL_MIGRATIONS_DIR];
const migrationDir = (path) => MIGRATION_DIRS.find((d) => path.startsWith(d));
const CODE_EXT = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

/** Этот скрипт и его тест сами содержат примеры нарушений. */
const SELF = new Set(['scripts/check-db-seam.mjs', 'scripts/check-db-seam.d.mts', 'packages/db/src/seam.test.ts']);

/** Пакеты-клиенты базы и ORM: их можно импортировать только в packages/db. */
const CLIENT_PACKAGES = [
  /^pg$/, /^pg-/, /^pg\//, /^postgres$/, /^node-pg-migrate(?:\/|$)/, /^@neondatabase\//, /^@vercel\/postgres/,
  /^kysely(?:\/|$)/, /^knex(?:\/|$)/, /^drizzle-orm(?:\/|$)/, /^typeorm(?:\/|$)/, /^sequelize(?:\/|$)/,
  /^@prisma\//, /^prisma$/, /^@mikro-orm\//, /^slonik(?:\/|$)/, /^mysql2?(?:\/|$)/, /^sqlite3?$/, /^better-sqlite3$/,
  /^node:sqlite$/, /^@electric-sql\/pglite/,
];

export const isClientPackage = (spec) => CLIENT_PACKAGES.some((re) => re.test(spec));

/** Признаки оператора SQL в строке. Русский текст и обычные фразы их не дают. */
const SQL_PATTERNS = [
  // SELECT … FROM заглавными — SQL; строчными — только с признаками запроса (*, запятая, WHERE, JOIN, $1, «;»),
  // чтобы фраза вроде «select a file from your computer» не считалась SQL.
  /\bSELECT\b[\s\S]+?\bFROM\s+[\w".]+/,
  /\bselect\s+(?:\*|[\w".]+\s*,)[\s\S]*?\bfrom\s+[\w".]+/i,
  /\bselect\b[\s\S]+?\bfrom\s+[\w".]+[\s\S]*?(?:\bwhere\b|\bjoin\b|\border\s+by\b|\bgroup\s+by\b|\blimit\s+\d|\$\d|;)/i,
  /\binsert\s+into\b/i,
  /\bupdate\s+[\w".]+\s+set\b/i,
  /\bdelete\s+from\b/i,
  /\b(?:create|alter|drop)\s+(?:unique\s+)?(?:table|index|schema|extension|view|sequence|type|function|trigger|role|database)\b/i,
  /\btruncate\s+(?:table\s+)?[\w".]+/i,
  /\bgrant\s+[\w\s,]+\s+on\b/i,
  /^\s*select\s+(?:\d|\*|[\w.]+\s*\()/i,
];

export const looksLikeSql = (text) => SQL_PATTERNS.some((re) => re.test(text));

/** Код самого шва и этой проверки не проверяется, поэтому и не читается. */
const isExempt = (path) => path.startsWith(SEAM_DIR) || SELF.has(path);

const PARSE_OPTIONS = { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone };

/** Нарушения шва в одном файле кода. path — путь от корня, source — текст. */
export function codeViolations(path, source) {
  if (isExempt(path)) return [];
  // Весь репозиторий разбирается на каждом прогоне, поэтому без лишнего: JSDoc не разбираем (комментарии не
  // проверяются), ссылки на родителя не проставляем вторым проходом — родитель передаётся при обходе (карточка 0.18).
  const sf = ts.createSourceFile(path, source, PARSE_OPTIONS, false);
  const out = [];
  const at = (node) => `${path}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
  const checkSpec = (node, spec) => {
    if (isClientPackage(spec)) out.push(`${at(node)}: клиент базы «${spec}» вне ${SEAM_DIR} (к базе — только через @system/db)`);
  };
  const visit = (node, parent) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpec(node, node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      checkSpec(node, node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        checkSpec(node, node.arguments[0].text);
      }
    }
    let text = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateExpression(node)) text = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' p ');
    const isModuleSpec = parent && (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent));
    if (text !== null && !isModuleSpec && looksLikeSql(text)) {
      out.push(`${at(node)}: строка SQL вне ${SEAM_DIR}: ${JSON.stringify(text.slice(0, 80))}`);
    }
    // У шаблона части уже проверены вместе; внутрь подстановок заходим.
    ts.forEachChild(node, (child) => visit(child, node));
  };
  visit(sf, undefined);
  return out;
}

/** Убрать комментарии SQL (-- до конца строки и блочные). */
export function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

const CONTRACT = [
  [/\bdrop\b/i, 'DROP'],
  [/\brename\b/i, 'RENAME'],
  [/\btruncate\b/i, 'TRUNCATE'],
  [/\bdelete\s+from\b/i, 'DELETE'],
  // UPDATE [ONLY] <таблица> [[AS] <псевдоним>] SET (карточка 3.22: псевдоним прежде проходил мимо).
  // «ON UPDATE SET NULL / SET DEFAULT» у внешнего ключа сюда не попадает: после SET в нём нет второго SET.
  [/\bupdate\s+(?:only\s+)?[\w".]+(?:\s+(?:as\s+)?(?!set\b)[\w"]+)?\s+set\b/i, 'UPDATE'],
  [/\balter\s+column\b[\s\S]*?\b(?:type|set\s+data\s+type)\b/i, 'смена типа столбца'],
  [/\bset\s+not\s+null\b/i, 'SET NOT NULL'],
];

/**
 * События триггера («BEFORE UPDATE OR DELETE ON», «BEFORE TRUNCATE ON») — не правка данных: их не считаем.
 * Так журнал объявляет запрет правки (карточка 2.2).
 */
const TRIGGER_EVENTS = /\b(?:before|after|instead\s+of)\s+(?:insert|update|delete|truncate)(?:\s+or\s+(?:insert|update|delete|truncate))*\s+on\b/gi;

/**
 * Известные исключения из правила «только добавляющие»: уже слитые миграции, которые прошли до правки шаблона и
 * меняться не могут (миграция в main неизменна). Исключение снимает только названное правило и только с файла ровно
 * этого содержимого (sha256): правка файла хоть на байт — и проверка снова падает. Новые записи — только решением
 * тимлида в карточке.
 */
export const KNOWN_EXCEPTIONS = [
  {
    path: 'packages/db/migrations/1797230000000_llm_connection_roles.sql',
    rule: 'UPDATE',
    sha256: 'c987477785c6241ce1bcbc854f37bcf678a459edd033d8b5bde8fd58f84dc191',
    reason:
      'Карточка 3.6 (#194, PR #205): заполнение новой колонки role у подключений, заведённых до 3.6 (UPDATE с ' +
      'псевдонимом). Слита до карточки 3.22 (#225), когда шаблон UPDATE с псевдонимом не ловил.',
  },
];

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const excused = (path, source, rule) =>
  KNOWN_EXCEPTIONS.some((e) => e.path === path && e.rule === rule && e.sha256 === sha256(source));

/** Нарушения правила «только добавляющие миграции» в одном файле папки миграций. */
export function migrationViolations(path, source) {
  const dir = migrationDir(path);
  if (dir === undefined) return [];
  const name = path.slice(dir.length);
  if (name.includes('/')) return [`${path}: в папке миграций не должно быть подпапок`];
  if (!name.endsWith('.sql')) return [`${path}: миграция — только файл .sql`];
  if (!/^\d+_[a-z0-9_-]+\.sql$/.test(name)) return [`${path}: имя миграции — <число>_<имя>.sql строчными латинскими`];
  const out = [];
  if (/^\s*--[\s-]*down\s+migration/im.test(source)) out.push(`${path}: на этапе нет обратных миграций (-- Down Migration)`);
  if (!/^\s*--[\s-]*up\s+migration/im.test(source)) out.push(`${path}: нет отметки «-- Up Migration»`);
  const body = stripSqlComments(source).replace(TRIGGER_EVENTS, ' ');
  for (const [re, what] of CONTRACT) {
    if (re.test(body) && !excused(path, source, what)) out.push(`${path}: только добавляющие миграции, а здесь ${what}`);
  }
  return out;
}

/** Все нарушения по списку файлов {path, read()}. read() вернул null — файла нет или он не читается: пропускается. */
export function checkFiles(files) {
  const out = [];
  for (const f of files) {
    const migration = migrationDir(f.path) !== undefined;
    const sql = !migration && f.path.endsWith('.sql') && !f.path.startsWith(SEAM_DIR);
    const code = CODE_EXT.test(f.path) && !isExempt(f.path) && !f.path.endsWith('.d.ts') && !f.path.endsWith('.d.mts');
    if (!migration && !sql && !code) continue;
    const source = f.read();
    if (source === null) continue;
    if (migration) out.push(...migrationViolations(f.path, source));
    else if (sql) out.push(`${f.path}: файл SQL вне ${SEAM_DIR}`);
    else out.push(...codeViolations(f.path, source));
  }
  return out;
}

/** Файлы под git (в индексе и новые, кроме игнорируемых). */
export function repoFiles(root) {
  const raw = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  return raw
    .split('\0')
    .filter(Boolean)
    .map((path) => ({ path, read: () => readFileSync(join(root, path), 'utf8') }));
}

export function checkRepo(root) {
  return checkFiles(
    repoFiles(root).map(({ path, read }) => ({
      path,
      read: () => {
        try {
          return read();
        } catch {
          return null; // удалён в рабочей копии
        }
      },
    })),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = process.argv[2] ?? process.cwd();
  const problems = checkRepo(root);
  if (problems.length > 0) {
    console.error(`Шов к базе нарушен (${problems.length}):\n${problems.map((p) => `  ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.log('Шов к базе: нарушений нет');
}
