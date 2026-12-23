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

const { server, version, jobs, spendDebts } = started;
console.log(`Система, версия ${version}: слушаю ${JSON.stringify(server.address())}`);

function shutdown(signal: string): void {
  console.log(`${signal}: останавливаюсь`);
  // Незаписанный расход — сразу: открытая лента чата может не дать соединениям закрыться (карточка 3.34).
  void spendDebts.finish();
  // Идущие задания прерываются на ближайшем шаге и потом продолжаются с точки (карточка 2.3); затем база.
  server.close(() => {
    void jobs
      .stop()
      .catch((err: unknown) => console.error(err instanceof Error ? err.message : err))
      .then(() => spendDebts.finish())
      .then(() => db?.close())
      .finally(() => process.exit(0));
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
