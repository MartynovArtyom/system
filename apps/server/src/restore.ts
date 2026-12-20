// Подъём Системы из копии (карточка 2.5; Т01.16, Т01.08, Т01.09, Н.11): restore --from <имя копии | путь> [--force].
// Запуск в образе при остановленном сервере: docker compose run --rm system restore --from <имя>.
// Имя ищется в папке места server (том backups); путь — файл внутри контейнера. Копию из S3 человек скачивает сам
// (решение тимлида #130 7701152559). После подъёма миграции догоняют базу до версии образа; журнал не трогается.
// Снимок хранилища ключей рядом с копией (<имя>.keys.snap, карточка 2.13) поднимается тоже, но только в пустое
// хранилище: непустое — отказ до подъёма базы. После подъёма личное закрыто до ввода прежнего кода.
import { isAbsolute, join } from 'node:path';
import { access, readFile } from 'node:fs/promises';
import {
  databaseConfigFromEnv,
  keysInitialized,
  KeysNotEmptyError,
  openDatabase,
  restoreDatabase,
  restoreKeysSnapshot,
  RestoreRefusedError,
} from '@system/db';
import { BACKUP_NAME, DEFAULT_BACKUP_DIR } from './backup-store.js';

/**
 * Коды выхода: 0 — поднято; 1 — ошибка; 2 — база не пустая без --force; 3 — работает сервер; 4 — хранилище ключей
 * не пустое, а рядом с копией есть снимок (решение тимлида #154 7896709190: код 3 не трогаем); 64 — неверный вызов.
 */
export const EXIT = { ok: 0, failed: 1, notEmpty: 2, serverRunning: 3, keysNotEmpty: 4, usage: 64 } as const;

const KEYS_NOT_EMPTY =
  'хранилище ключей уже создано: снимок из копии поднимается только в пустое хранилище; база и хранилище не тронуты';

/** Снимок хранилища ключей к копии: <копия>.keys.snap рядом с ней; нет — null. */
async function readPair(file: string): Promise<{ file: string; bytes: Uint8Array } | null> {
  if (!file.endsWith('.dump')) return null;
  const snap = `${file.slice(0, -'.dump'.length)}.keys.snap`;
  try {
    return { file: snap, bytes: await readFile(snap) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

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
  let pair: { file: string; bytes: Uint8Array } | null;
  try {
    pair = await readPair(file);
  } catch (err) {
    console.error(`снимок ключей рядом с копией не прочитан: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.failed;
  }
  const keysAddress = env['SYSTEM_KEYS_ADDR']?.trim() ?? '';
  if (pair === null) {
    console.warn(
      'предупреждение: рядом с копией нет снимка хранилища ключей (.keys.snap): поднимается только база, как до карточки 2.13; ' +
        'личное откроется прежним кодом, только если уцелело само хранилище ключей',
    );
  } else {
    // Проверка хранилища — до подъёма базы (#154 п. 6): при отказе база не тронута.
    if (keysAddress === '') {
      console.error('рядом с копией есть снимок ключей, но адрес хранилища ключей (SYSTEM_KEYS_ADDR) не задан; база не тронута');
      return EXIT.failed;
    }
    try {
      if (await keysInitialized({ address: keysAddress })) {
        console.error(`отказ: ${KEYS_NOT_EMPTY}`);
        return EXIT.keysNotEmpty;
      }
    } catch (err) {
      console.error(`хранилище ключей не ответило (${err instanceof Error ? err.message : String(err)}); база не тронута`);
      return EXIT.failed;
    }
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
  if (pair !== null) {
    try {
      await restoreKeysSnapshot({ address: keysAddress }, pair.bytes);
      console.log(`хранилище ключей поднято из ${pair.file}: личное закрыто до ввода прежнего кода личного`);
    } catch (err) {
      if (err instanceof KeysNotEmptyError) {
        console.error(`база поднята, хранилище ключей — нет: ${KEYS_NOT_EMPTY.split(';')[0]} (создано во время подъёма базы)`);
        return EXIT.keysNotEmpty;
      }
      console.error(`база поднята, хранилище ключей — нет: ${err instanceof Error ? err.message : String(err)}`);
      return EXIT.failed;
    }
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
