import { databaseConfigFromEnv, openDatabase, type Database } from '@system/db';
import { resolveVersion, startServer } from './app.js';

let db: Database | undefined;
let started: Awaited<ReturnType<typeof startServer>>;
try {
  // Версия — первой: без полного хеша сервер не стартует, даже не трогая базу.
  resolveVersion(process.env);
  db = openDatabase(databaseConfigFromEnv(process.env));
  started = await startServer(process.env, db);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  await db?.close().catch(() => undefined);
  process.exit(1);
}

const { server, version } = started;
console.log(`Система, версия ${version}: слушаю ${JSON.stringify(server.address())}`);

function shutdown(signal: string): void {
  console.log(`${signal}: останавливаюсь`);
  server.close(() => {
    void (db?.close() ?? Promise.resolve()).finally(() => process.exit(0));
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
