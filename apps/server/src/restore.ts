// Подъём Системы из копии (карточка 2.5; Т01.16, Т01.08, Т01.09, Н.11): restore --from <имя копии | путь> [--force].
// Запуск в образе при остановленном сервере: docker compose run --rm system restore --from <имя>.
// Имя ищется в папке места server (том backups); путь — файл внутри контейнера. Копию из S3 человек скачивает сам
// (решение тимлида #130 7701152559). После подъёма миграции догоняют базу до версии образа; журнал не трогается.
// Снимок хранилища ключей рядом с копией (<имя>.keys.snap, карточка 2.13) поднимается тоже, но только в пустое
// хранилище. Порядок (#154, 7897169446): проверки базы → хранилище ключей → база. Ключи не поднялись — база
// не тронута. После подъёма личное закрыто до ввода прежнего кода.
import { createReadStream } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { access, readFile } from 'node:fs/promises';
import {
  checkRestoreTarget,
  databaseConfigFromEnv,
  keysInitialized,
  KeysNotEmptyError,
  KeysRestoreFailedError,
  openDatabase,
  restoreDatabase,
  restoreKeysSnapshot,
  RestoreRefusedError,
  type DatabaseConfig,
} from '@system/db';
import { BACKUP_NAME, DEFAULT_BACKUP_DIR, FILES_FOLDER } from './backup-store.js';
import { blobPath, DEFAULT_FILES_DIR, folderFileStore, writeBlob } from './file-store.js';

/**
 * Коды выхода: 0 — поднято; 1 — ошибка; 2 — база не пустая без --force; 3 — работает сервер; 4 — хранилище ключей
 * не пустое, а рядом с копией есть снимок (решение тимлида #154 7896709190: код 3 не трогаем); 5 — хранилище ключей
 * создано, но снимок в него не загрузился (#154 7897169446); 64 — неверный вызов.
 */
export const EXIT = { ok: 0, failed: 1, notEmpty: 2, serverRunning: 3, keysNotEmpty: 4, keysFailed: 5, usage: 64 } as const;

/** Что делать человеку при кодах 4 и 5: после сбоя подъёма ключей повторный запуск упирается в код 4. */
export const KEYS_STEP =
  'что делать: остановите сервис хранилища ключей (keys), удалите его том (keys-data), запустите сервис снова и повторите restore';
const KEYS_NOT_EMPTY = `хранилище ключей уже создано: снимок из копии поднимается только в пустое хранилище; база не тронута; ${KEYS_STEP}`;

/** Шаги подъёма: настоящие по умолчанию, подменяются в тестах. */
export interface RestoreSteps {
  readonly checkDatabase: (config: DatabaseConfig, options: { force?: boolean }) => Promise<void>;
  readonly keysInitialized: (address: string) => Promise<boolean>;
  readonly restoreKeys: (address: string, bytes: Uint8Array) => Promise<void>;
  readonly restoreDatabase: (config: DatabaseConfig, file: string, options: { force?: boolean }) => Promise<void>;
  readonly migrate: (config: DatabaseConfig) => Promise<string[]>;
  /** id файлов людей из поднятой базы (карточка 5.2). */
  readonly fileIds: (config: DatabaseConfig) => Promise<string[]>;
}

const REAL_STEPS: RestoreSteps = {
  checkDatabase: checkRestoreTarget,
  keysInitialized: (address) => keysInitialized({ address }),
  restoreKeys: (address, bytes) => restoreKeysSnapshot({ address }, bytes),
  restoreDatabase,
  migrate: async (config) => {
    const db = openDatabase(config);
    try {
      return await db.migrate();
    } finally {
      await db.close().catch(() => undefined);
    }
  },
  fileIds: async (config) => {
    const db = openDatabase(config);
    try {
      return await db.fileIds();
    } finally {
      await db.close().catch(() => undefined);
    }
  },
};

/**
 * Донести файлы людей (карточка 5.2): каких нет в папке файлов, берутся из папки files рядом с копией — разложенной по
 * двум знакам, как у Системы, или плоской, как объекты S3. Возвращает, сколько взято, и id, которых нет нигде.
 */
export async function restoreFiles(ids: readonly string[], from: string, dir: string): Promise<{ copied: number; lost: string[] }> {
  const store = folderFileStore(dir);
  let copied = 0;
  const lost: string[] = [];
  for (const id of ids) {
    if ((await store.size(id)) !== null) continue;
    let found: string | null = null;
    for (const path of [blobPath(from, id), join(from, id)]) {
      if (await access(path).then(() => true, () => false)) {
        found = path;
        break;
      }
    }
    if (found === null) {
      lost.push(id);
      continue;
    }
    await writeBlob(dir, id, createReadStream(found));
    copied += 1;
  }
  return { copied, lost };
}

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

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, steps: RestoreSteps = REAL_STEPS): Promise<number> {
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
    // Проверка хранилища — до всего (#154 п. 6): при отказе база не тронута.
    if (keysAddress === '') {
      console.error('рядом с копией есть снимок ключей, но адрес хранилища ключей (SYSTEM_KEYS_ADDR) не задан; база не тронута');
      return EXIT.failed;
    }
    try {
      if (await steps.keysInitialized(keysAddress)) {
        console.error(`отказ: ${KEYS_NOT_EMPTY}`);
        return EXIT.keysNotEmpty;
      }
    } catch (err) {
      console.error(`хранилище ключей не ответило (${err instanceof Error ? err.message : String(err)}); база не тронута`);
      return EXIT.failed;
    }
  }
  const config = databaseConfigFromEnv(env);
  const refused = (err: unknown): number | null => {
    if (!(err instanceof RestoreRefusedError)) return null;
    console.error(`отказ: ${err.message}`);
    return err.reason === 'not-empty' ? EXIT.notEmpty : EXIT.serverRunning;
  };
  // Проверки базы — до подъёма ключей: отказ по базе не должен оставить поднятое хранилище.
  try {
    await steps.checkDatabase(config, { force: args.force });
  } catch (err) {
    const code = refused(err);
    if (code !== null) return code;
    console.error(`база не проверена: ${err instanceof Error ? err.message : String(err)}; ничего не тронуто`);
    return EXIT.failed;
  }
  if (pair !== null) {
    try {
      await steps.restoreKeys(keysAddress, pair.bytes);
      console.log(`хранилище ключей поднято из ${pair.file}: личное закрыто до ввода прежнего кода личного`);
    } catch (err) {
      if (err instanceof KeysNotEmptyError) {
        console.error(`отказ: ${KEYS_NOT_EMPTY}`);
        return EXIT.keysNotEmpty;
      }
      const why = err instanceof KeysRestoreFailedError || err instanceof Error ? err.message : String(err);
      console.error(`ключи не подняты: ${why}; база не тронута; ${KEYS_STEP}`);
      return EXIT.keysFailed;
    }
  }
  try {
    await steps.restoreDatabase(config, file, { force: args.force });
  } catch (err) {
    const code = refused(err);
    if (code !== null) return code;
    console.error(`подъём не удался: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.failed;
  }
  // Копия прежней версии догоняется до версии образа теми же миграциями, что при старте (Н.11).
  try {
    const applied = await steps.migrate(config);
    console.log(`поднято из ${file}; миграции: ${applied.length > 0 ? applied.join(', ') : 'новых нет'}`);
  } catch (err) {
    console.error(`копия поднята, но миграции не прошли: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.failed;
  }
  // Файлы людей. Каких нет — перечисляются, но база уже поднята и работает: их скачивание ответит «файла нет».
  try {
    const ids = await steps.fileIds(config);
    const { copied, lost } = await restoreFiles(ids, join(dirname(file), FILES_FOLDER), env['SYSTEM_FILES_DIR']?.trim() || DEFAULT_FILES_DIR);
    console.log(`файлы людей: в базе ${ids.length}, взято из копии ${copied}, нет ${lost.length}`);
    if (lost.length > 0) console.warn(`предупреждение: нет байтов файлов (${lost.length}): ${lost.join(', ')}`);
  } catch (err) {
    console.error(`база поднята, но файлы людей не проверены: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT.failed;
  }
  return EXIT.ok;
}

// Запуск как команда (dist/restore.js), а не импорт из тестов.
if (process.argv[1] !== undefined && /restore\.js$/.test(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
