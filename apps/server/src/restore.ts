// Подъём Системы из копии (карточка 2.5; Т01.16, Т01.08, Т01.09, Н.11): restore --from <имя копии | путь> [--force].
// Запуск в образе при остановленном сервере: docker compose run --rm system restore --from <имя>.
// Имя ищется в папке места server (том backups); путь — файл внутри контейнера. Копию из S3 человек скачивает сам
// (решение тимлида #130 7701152559). После подъёма миграции догоняют базу до версии образа; журнал не трогается.
import { isAbsolute, join } from 'node:path';
import { access } from 'node:fs/promises';
import { databaseConfigFromEnv, openDatabase, restoreDatabase, RestoreRefusedError } from '@system/db';
import { BACKUP_NAME, DEFAULT_BACKUP_DIR } from './backup-store.js';

/** Коды выхода: 0 — поднято; 1 — ошибка; 2 — база не пустая без --force; 3 — работает сервер; 64 — неверный вызов. */
export const EXIT = { ok: 0, failed: 1, notEmpty: 2, serverRunning: 3, usage: 64 } as const;

const USAGE = 'использование: restore --from <имя копии | путь к файлу> [--force]';

export interface RestoreArgs {
  readonly from: string;
  readonly force: boolean;
}

export function parseArgs(argv: readonly string[]): RestoreArgs | string {
  let from: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--force') force = true;
    else if (a === '--from') from = argv[++i];
    else if (a.startsWith('--from=')) from = a.slice('--from='.length);
    else return `неизвестный аргумент ${JSON.stringify(a)}; ${USAGE}`;
  }
  if (from === undefined || from.trim() === '') return USAGE;
  return { from: from.trim(), force };
}

/** Имя копии — в папке server; путь (есть «/») — как есть, относительный — от текущей папки. */
export function resolveSource(from: string, dir: string): string | null {
  if (from.includes('/')) return isAbsolute(from) ? from : join(process.cwd(), from);
  return BACKUP_NAME.test(from) ? join(dir, from) : null;
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === 'string') {
    console.error(args);
    return EXIT.usage;
  }
  const file = resolveSource(args.from, env['SYSTEM_BACKUP_DIR']?.trim() || DEFAULT_BACKUP_DIR);
  if (file === null) {
    console.error(`не имя копии и не путь: ${JSON.stringify(args.from)}; ${USAGE}`);
    return EXIT.usage;
  }
  try {
    await access(file);
  } catch {
    console.error(`копия не найдена: ${file}`);
    return EXIT.failed;
  }
  const config = databaseConfigFromEnv(env);
  try {
    await restoreDatabase(config, file, { force: args.force });
  } catch (err) {
    if (err instanceof RestoreRefusedError) {
      console.error(`отказ: ${err.message}`);
      return err.reason === 'not-empty' ? EXIT.notEmpty : EXIT.serverRunning;
    }
    console.error(`подъём не удался: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.failed;
  }
  // Копия прежней версии догоняется до версии образа теми же миграциями, что при старте (Н.11).
  const db = openDatabase(config);
  try {
    const applied = await db.migrate();
    console.log(`поднято из ${file}; миграции: ${applied.length > 0 ? applied.join(', ') : 'новых нет'}`);
  } catch (err) {
    console.error(`копия поднята, но миграции не прошли: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.failed;
  } finally {
    await db.close().catch(() => undefined);
  }
  return EXIT.ok;
}

// Запуск как команда (dist/restore.js), а не импорт из тестов.
if (process.argv[1] !== undefined && /restore\.js$/.test(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
