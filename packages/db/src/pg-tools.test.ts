// Помощник интеграционных тестов копий (карточка 2.5, решение тимлида #130 7707705218): pg_dump и pg_restore
// той же основной версии, что сервер базы. Если местные другой версии (в ci на раннере 16, а база 17) или задан
// PG_TOOLS_DOCKER=1, в PG_DUMP и PG_RESTORE подставляется обёртка: тот же инструмент из образа PostgreSQL с тем же
// digest, что в docker-compose.yml (docker run --rm --network host, папка теста томом, пользователь раннера).
// Docker недоступен — ошибка: тесты копий падают, а не пропускаются. Код продукта это не меняет.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';

const COMPOSE = fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url));

/** Образ базы из docker-compose.yml: postgres:<версия>-alpine@sha256:… и его основная версия. */
export function composeDbImage(text: string = readFileSync(COMPOSE, 'utf8')): { image: string; major: number } {
  const m = /image:\s*(postgres:(\d+)[^\s@]*@sha256:[0-9a-f]{64})/.exec(text);
  if (!m?.[1] || !m[2]) throw new Error('docker-compose.yml: не найден образ postgres:<версия>@sha256:…');
  return { image: m[1], major: Number(m[2]) };
}

/** Основная версия инструмента по выводу «pg_dump (PostgreSQL) 16.15 …»; нет инструмента — null. */
export function toolMajor(command: string): number | null {
  try {
    const out = execFileSync(command, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /\(PostgreSQL\)\s+(\d+)/.exec(out);
    return m?.[1] ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** Обёртка: запускает инструмент из образа; папка work видна внутри по тому же пути; пароль — из окружения. */
export function wrapperScript(tool: 'pg_dump' | 'pg_restore', image: string, work: string): string {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  return [
    '#!/bin/sh',
    `exec docker run --rm -i --network host --user ${uid}:${gid} -v '${work}:${work}' \\`,
    '  -e PGPASSWORD -e PGAPPNAME -e PGCONNECT_TIMEOUT \\',
    `  '${image}' ${tool} "$@"`,
    '',
  ].join('\n');
}

/**
 * Поставить PG_DUMP и PG_RESTORE под основную версию сервера базы (url). Возвращает, чем пользуется тест:
 * 'local' — местные той же версии, 'docker' — обёртка. Папка work — где тест кладёт файлы копий.
 */
export async function ensurePgTools(url: string, work: string): Promise<'local' | 'docker'> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  let serverMajor: number;
  try {
    const r = await client.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
    serverMajor = Math.floor(Number(r.rows[0]?.v ?? 0) / 10000);
  } finally {
    await client.end();
  }
  const forced = process.env['PG_TOOLS_DOCKER'] === '1';
  if (!forced && toolMajor('pg_dump') === serverMajor && toolMajor('pg_restore') === serverMajor) return 'local';
  const { image, major } = composeDbImage();
  if (major !== serverMajor) {
    throw new Error(`база версии ${serverMajor}, а образ в docker-compose.yml — ${major}: обёртка не поможет`);
  }
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
  } catch {
    try {
      execFileSync('docker', ['pull', '--quiet', image], { stdio: 'ignore', timeout: 300_000 });
    } catch (err) {
      throw new Error(
        `pg_dump версии ${serverMajor} нет, а docker недоступен (${err instanceof Error ? err.message : String(err)}): тесты копий не могут идти`,
        { cause: err },
      );
    }
  }
  const bin = mkdtempSync(join(tmpdir(), 'pg-tools-'));
  for (const tool of ['pg_dump', 'pg_restore'] as const) {
    const path = join(bin, tool);
    writeFileSync(path, wrapperScript(tool, image, work));
    chmodSync(path, 0o755);
  }
  process.env['PG_DUMP'] = join(bin, 'pg_dump');
  process.env['PG_RESTORE'] = join(bin, 'pg_restore');
  if (toolMajor(process.env['PG_DUMP']) !== serverMajor) throw new Error('обёртка pg_dump не отвечает нужной версией');
  return 'docker';
}

describe('помощник версий pg_dump для тестов копий', () => {
  it('образ базы берётся из docker-compose.yml с digest', () => {
    const { image, major } = composeDbImage();
    expect(image).toMatch(/^postgres:\d+[^@]*@sha256:[0-9a-f]{64}$/);
    expect(major).toBeGreaterThanOrEqual(16);
    expect(() => composeDbImage('services: {}')).toThrow(/не найден образ/);
  });

  it('обёртка запускает тот же инструмент из образа с папкой теста и паролем из окружения', () => {
    const s = wrapperScript('pg_restore', 'postgres:17-alpine@sha256:' + 'a'.repeat(64), '/tmp/w');
    expect(s).toContain("--network host");
    expect(s).toContain("-v '/tmp/w:/tmp/w'");
    expect(s).toContain('-e PGPASSWORD');
    expect(s).toMatch(/' pg_restore "\$@"\n$/);
  });

  it('нет инструмента — версии нет', () => {
    expect(toolMajor('/нет/такого/pg_dump')).toBeNull();
  });
});
