#!/usr/bin/env node
// Проверка лицензий всех установленных зависимостей (prod и dev) по белому списку.
// Белый список и запрещённые лицензии — из карточки 0.1 и CLAUDE.md.
// Исключения по конкретным пакетам — scripts/license-exceptions.json (каждое с причиной и областью scope).
// scope "dev" — только для зависимостей разработки: если пакет попал в рабочие (prod) зависимости,
// а значит может попасть в итоговый образ, — ошибка. scope "prod" — поимённое решение тимлида (комментарий в #29),
// что пакет с этой лицензией можно и в рабочих зависимостях (карточка 1.1: транзитивные зависимости node-pg-migrate).
// Белый список лицензий от исключений не расширяется. Запрещённую лицензию исключение не снимает.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ALLOWED = new Set(['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'ISC', 'PostgreSQL', 'MPL-2.0']);
const FORBIDDEN = [/^AGPL/i, /^SSPL/i, /^BUSL/i, /^BSL-1\.[01]$/i, /^FSL/i, /^Elastic/i];

const isForbidden = (id) => FORBIDDEN.some((re) => re.test(id));

/** Разбор SPDX-выражения: OR — достаточно одной разрешённой, AND — нужны все. */
export function verdict(expr) {
  const clean = expr.replace(/[()]/g, ' ').trim();
  const orParts = clean.split(/\s+OR\s+/i).map((p) => p.split(/\s+AND\s+/i).map((s) => s.trim()).filter(Boolean));
  const ids = orParts.flat();
  if (ids.some(isForbidden) && !orParts.some((and) => and.every((id) => ALLOWED.has(id)))) return 'forbidden';
  return orParts.some((and) => and.every((id) => ALLOWED.has(id))) ? 'allowed' : 'unknown';
}

function listLicenses(extraArgs) {
  const raw = execFileSync('pnpm', ['licenses', 'list', '--json', ...extraArgs], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
  // pnpm печатает текст вместо JSON, когда пакетов нет.
  return raw.startsWith('{') ? JSON.parse(raw) : {};
}

/**
 * Ошибки по списку пакетов. groups — вывод `pnpm licenses list --json` ({лицензия: [{name, versions}]}),
 * prodNames — имена рабочих зависимостей, exceptions — содержимое license-exceptions.json.
 */
export function checkPackages(groups, prodNames, exceptions) {
  const errors = [];
  const notes = [];
  let count = 0;
  for (const [license, pkgs] of Object.entries(groups)) {
    for (const pkg of pkgs) {
      for (const version of pkg.versions) {
        count++;
        const v = verdict(license);
        if (v === 'allowed') continue;
        const id = `${pkg.name}@${version} (${license})`;
        if (v === 'forbidden') {
          errors.push(`ЗАПРЕЩЕНО: ${id}`);
          continue;
        }
        const ex = exceptions.find((e) => e.package === pkg.name && e.license === license);
        if (ex && ex.scope !== 'dev' && ex.scope !== 'prod') {
          errors.push(`исключение без области scope ("dev" или "prod"): ${id}`);
          continue;
        }
        if (ex && ex.scope === 'dev' && prodNames.has(pkg.name)) {
          errors.push(`исключение только для зависимостей разработки, а пакет в рабочих: ${id}`);
          continue;
        }
        if (ex) {
          notes.push(`исключение (${ex.scope}): ${id} — ${ex.reason}`);
          continue;
        }
        errors.push(`нет в белом списке: ${id}`);
      }
    }
  }
  return { errors, notes, count };
}

function main() {
  const exceptions = JSON.parse(readFileSync(new URL('./license-exceptions.json', import.meta.url), 'utf8'));
  const groups = listLicenses([]);
  const prodNames = new Set(
    Object.values(listLicenses(['--prod']))
      .flat()
      .map((p) => p.name),
  );
  const { errors, notes, count } = checkPackages(groups, prodNames, exceptions);
  for (const n of notes) console.log(n);
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    console.error(`Проверка лицензий: ошибок ${errors.length} из ${count} пакетов.`);
    process.exit(1);
  }
  console.log(`Проверка лицензий: ${count} пакетов, все разрешены.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
