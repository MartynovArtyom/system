// Установка Системы как приложения (карточка 1.7, Н.02): манифест веб-приложения и service worker.
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';

/** Оформление установки для манифеста: язык встречи, основной цвет, логотип компании (карточка 1.6). */
export interface PwaBrand {
  language: 'en' | 'uk';
  primary: string | null;
  logo: { src: string; type: string } | null;
}

export const DEFAULT_BRAND: PwaBrand = { language: 'en', primary: null, logo: null };

const NAME = { en: 'System', uk: 'Система' } as const;
/** Значения по умолчанию — те же, что токены --brand-primary и --bg в apps/web/src/styles.css. */
const DEFAULT_PRIMARY = '#7a4e2d';
const BACKGROUND = '#f6f1e9';

export function renderManifest(brand: PwaBrand): Record<string, unknown> {
  const neutral = [192, 512].map((n) => ({ src: `/assets/icons/icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png', purpose: 'any' }));
  // Логотип компании, если задан, — первым; нейтральные значки сборки остаются для нужных размеров.
  const icons = brand.logo ? [{ src: brand.logo.src, sizes: 'any', type: brand.logo.type, purpose: 'any' }, ...neutral] : neutral;
  return {
    name: NAME[brand.language],
    short_name: NAME[brand.language],
    lang: brand.language,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: BACKGROUND,
    theme_color: brand.primary ?? DEFAULT_PRIMARY,
    icons,
  };
}

export function sendManifest(res: ServerResponse, brand: PwaBrand, head: boolean): void {
  res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
  res.end(head ? undefined : JSON.stringify(renderManifest(brand)));
}

/**
 * Service worker из сборки с подставленной версией: новая версия Системы — другой файл, браузер ставит его
 * при следующем открытии. Файл не кэшируется ни браузером, ни посредниками.
 */
export async function sendServiceWorker(webDir: string, version: string, res: ServerResponse, head: boolean): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(join(webDir, 'sw.js'), 'utf8');
  } catch {
    return false;
  }
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    'Service-Worker-Allowed': '/',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(head ? undefined : text.replaceAll('__SYSTEM_VERSION__', version));
  return true;
}
