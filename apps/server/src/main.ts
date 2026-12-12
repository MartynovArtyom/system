import { startServer } from './app.js';

let started: ReturnType<typeof startServer>;
try {
  started = startServer();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const { server, version } = started;
server.on('listening', () => {
  console.log(`Система, версия ${version}: слушаю ${JSON.stringify(server.address())}`);
});

function shutdown(signal: string): void {
  console.log(`${signal}: останавливаюсь`);
  server.close(() => process.exit(0));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
