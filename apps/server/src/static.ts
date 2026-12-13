import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';

/** Адреса интерфейса (договор в карточке 1.5): «/» остаётся страницей версии этапа 0. */
const SPA_PREFIXES = ['/home', '/cabinet', '/system', '/stub/'];

export function isSpaPath(path: string): boolean {
  return SPA_PREFIXES.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p || path.startsWith(p + '/')));
}

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'no-referrer',
};

/**
 * Язык страницы в самом HTML (<html lang>): экран сразу на нужном языке, ещё до запросов интерфейса (Т04.21–Т04.23).
 * Язык — только из словаря языков интерфейса; иное значение не подставляется.
 */
export function withPageLanguage(html: Buffer, lang: string | undefined): Buffer {
  if (lang !== 'en' && lang !== 'uk') return html;
  return Buffer.from(html.toString('utf8').replace(/<html lang="[^"]*">/, `<html lang="${lang}">`), 'utf8');
}

export function serveSpaIndex(webDir: string, res: ServerResponse, head: boolean, lang?: string): void {
  const file = join(webDir, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(head ? undefined : withPageLanguage(readFileSync(file), lang));
}

/** Отдаёт файл из webDir/assets. Путь за пределы папки и неизвестные типы — не отдаются (false). */
export function serveStatic(webDir: string, path: string, res: ServerResponse, head: boolean): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  const root = normalize(join(webDir, 'assets')) + sep;
  const file = normalize(join(webDir, decoded));
  if (!file.startsWith(root)) return false;
  const type = TYPES[extname(file)];
  if (type === undefined || !existsSync(file) || !statSync(file).isFile()) return false;
  res.writeHead(200, {
    'Content-Type': type,
    // Имена файлов сборки содержат хеш содержимого — их можно кешировать надолго.
    'Cache-Control': 'public, max-age=31536000, immutable',
    ...SECURITY_HEADERS,
  });
  res.end(head ? undefined : readFileSync(file));
  return true;
}
