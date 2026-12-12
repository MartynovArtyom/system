#!/usr/bin/env node
// Поиск ключей в коде (свой сканер: бесплатный поиск секретов GitHub для личного приватного
// репозитория недоступен — план ред. 9, раздел 2). Без сторонних пакетов.
// Смотрит: (1) все файлы рабочей копии под git; (2) добавленные строки всех правок диапазона
// <база>..<голова> — ключ, добавленный и тут же удалённый, остаётся в истории.
// Запуск: node .github/scripts/check-secrets.mjs [<база> <голова>]
// Строку можно пропустить пометкой «robot-secrets: ignore» в ней же (ревьюер видит такую пометку).
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

export const RULES = [
  { name: 'закрытый ключ', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/ },
  { name: 'ключ AWS', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'ключ GitHub', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/ },
  { name: 'ключ Anthropic', re: /\bsk-ant-[A-Za-z0-9]+-[A-Za-z0-9_-]{20,}/ },
  { name: 'ключ OpenAI', re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{40,}/ },
  { name: 'ключ Google', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'ключ Slack', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { name: 'ключ Stripe', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{24,}/ },
  { name: 'адрес с паролем', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:[^\s@/'"]{6,}@[^\s'"]+/i },
  {
    name: 'пароль или ключ в присваивании',
    re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i,
  },
];

const PLACEHOLDER = /(example|placeholder|dummy|changeme|your[_-]|xxxx|\*\*\*|<[^>]+>|\$\{|process\.env|secrets\.)/i;
const IGNORE_MARK = 'robot-secrets: ignore';

/** Найденное в одной строке: [{rule}] */
export function scanLine(line) {
  if (line.includes(IGNORE_MARK)) return [];
  const hits = [];
  for (const rule of RULES) {
    const m = rule.re.exec(line);
    if (!m) continue;
    if (rule.name === 'пароль или ключ в присваивании' && PLACEHOLDER.test(m[0])) continue;
    if (rule.name === 'адрес с паролем' && PLACEHOLDER.test(m[0])) continue;
    hits.push(rule.name);
  }
  return hits;
}

/** Ключ в отчёте не печатается целиком: только начало. */
const mask = (line) => line.trim().slice(0, 12) + '…';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function scanTree() {
  const found = [];
  const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
  for (const file of files) {
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
    const buf = readFileSync(file);
    if (buf.includes(0)) continue; // двоичный файл
    buf
      .toString('utf8')
      .split('\n')
      .forEach((line, i) => {
        for (const rule of scanLine(line)) found.push(`${file}:${i + 1}: ${rule} (${mask(line)})`);
      });
  }
  return found;
}

function scanHistory(base, head) {
  const found = [];
  const log = git(['log', '-p', '--no-color', '--no-ext-diff', '--format=commit %H', `${base}..${head}`]);
  let commit = '';
  let file = '';
  for (const line of log.split('\n')) {
    if (line.startsWith('commit ')) commit = line.slice(7, 19);
    else if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '');
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      for (const rule of scanLine(line.slice(1))) found.push(`правка ${commit} ${file}: ${rule} (${mask(line.slice(1))})`);
    }
  }
  return found;
}

function main() {
  const [base, head] = process.argv.slice(2);
  const found = scanTree();
  if (base && head) found.push(...scanHistory(base, head));
  if (found.length > 0) {
    console.error(`Найдены возможные ключи (${found.length}):\n${found.join('\n')}`);
    console.error('Уберите ключ из кода и из истории ветки и смените его. Ложное срабатывание — пометка «robot-secrets: ignore» в строке.');
    process.exit(1);
  }
  console.log(`Поиск ключей: чисто${base ? `, история ${base.slice(0, 12)}..${head.slice(0, 12)} тоже` : ''}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
