#!/usr/bin/env node
// Проверка лицензий всех установленных зависимостей (prod и dev) по белому списку.
// Белый список и запрещённые лицензии — из карточки 0.1 и CLAUDE.md.
// Исключения по конкретным пакетам — scripts/license-exceptions.json (каждое с причиной).
// Исключение действует только для зависимостей разработки: если пакет попал в рабочие
// (prod) зависимости, а значит может попасть в итоговый образ, — ошибка.
// Запрещённую лицензию исключение не снимает.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ALLOWED = new Set(['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'ISC', 'PostgreSQL', 'MPL-2.0']);
const FORBIDDEN = [/^AGPL/i, /^SSPL/i, /^BUSL/i, /^BSL-1\.[01]$/i, /^FSL/i, /^Elastic/i];

const isForbidden = (id) => FORBIDDEN.some((re) => re.test(id));

/** Разбор SPDX-выражения: OR — достаточно одной разрешённой, AND — нужны все. */
function verdict(expr) {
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

function main() {
  const exceptions = JSON.parse(readFileSync(new URL('./license-exceptions.json', import.meta.url), 'utf8'));
  const groups = listLicenses([]);
  const prodNames = new Set(
    Object.values(listLicenses(['--prod']))
      .flat()
      .map((p) => p.name),
  );
  const errors = [];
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
        if (ex && prodNames.has(pkg.name)) {
          errors.push(`исключение только для зависимостей разработки, а пакет в рабочих: ${id}`);
          continue;
        }
        if (ex) {
          console.log(`исключение: ${id} — ${ex.reason}`);
          continue;
        }
        errors.push(`нет в белом списке: ${id}`);
      }
    }
  }
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    console.error(`Проверка лицензий: ошибок ${errors.length} из ${count} пакетов.`);
    process.exit(1);
  }
  console.log(`Проверка лицензий: ${count} пакетов, все разрешены.`);
}

main();
