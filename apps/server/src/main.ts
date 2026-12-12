import { createServer } from 'node:http';
import { createHandler, resolveVersion } from './app.js';

const version = resolveVersion();
const port = Number(process.env['PORT'] ?? 3000);

const server = createServer(createHandler(version));

server.listen(port, () => {
  console.log(`Система, версия ${version}: слушаю порт ${port}`);
});

function shutdown(signal: string): void {
  console.log(`${signal}: останавливаюсь`);
  server.close(() => process.exit(0));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
