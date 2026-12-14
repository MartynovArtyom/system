import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { memoryAppearanceStore } from './appearance.js';
import { renderManifest } from './pwa.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
let server: Server;
let base: string;

beforeAll(async () => {
  const web = mkdtempSync(join(tmpdir(), 'web-'));
  writeFileSync(join(web, 'index.html'), '<!DOCTYPE html><div id="root"></div>');
  writeFileSync(join(web, 'sw.js'), "const VERSION = '__SYSTEM_VERSION__';");
  server = createServer(createHandler(SHA, async () => true, undefined, { webDir: web }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

describe('установка как приложение (Н.02, карточка 1.7)', () => {
  it('манифест открыт без входа: имя, start_url «/», standalone, значки 192 и 512', async () => {
    const res = await fetch(`${base}/manifest.webmanifest`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/manifest+json');
    const m = (await res.json()) as Record<string, unknown> & { icons: { sizes: string }[] };
    expect(m).toMatchObject({ name: 'System', start_url: '/', display: 'standalone', theme_color: '#7a4e2d' });
    expect(m.icons.map((i) => i.sizes)).toEqual(['192x192', '512x512']);
  });

  it('оформление установки попадает в манифест: язык, цвет, логотип первым', () => {
    const m = renderManifest({ language: 'uk', primary: '#1f6f5c', logo: { src: '/brand/logo?v=1', type: 'image/png' } });
    expect(m).toMatchObject({ name: 'Система', lang: 'uk', theme_color: '#1f6f5c' });
    expect((m['icons'] as { src: string }[])[0]?.src).toBe('/brand/logo?v=1');
  });

  it('сервер берёт для манифеста оформление, заданное Мастером в Э89', async () => {
    const appearanceStore = memoryAppearanceStore();
    await appearanceStore.set({ language: 'uk', primary: '#1f6f5c', logo: { type: 'image/svg+xml', bytes: Buffer.from('<svg/>'), version: 'v7' } });
    const s = createServer(createHandler(SHA, async () => true, undefined, { appearanceStore }));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    try {
      const m = (await (await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/manifest.webmanifest`)).json()) as Record<string, unknown> & {
        icons: { src: string; type: string }[];
      };
      expect(m).toMatchObject({ name: 'Система', lang: 'uk', theme_color: '#1f6f5c' });
      expect(m.icons[0]).toMatchObject({ src: '/brand/logo?v=v7', type: 'image/svg+xml' });
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it('service worker отдаётся с версией работающей сборки и без кэша', async () => {
    const res = await fetch(`${base}/sw.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('javascript');
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(await res.text()).toBe(`const VERSION = '${SHA}';`);
  });

  it('без собранного интерфейса service worker не отдаётся', async () => {
    const s = createServer(createHandler(SHA, async () => true, undefined, { webDir: mkdtempSync(join(tmpdir(), 'empty-')) }));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    try {
      expect((await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/sw.js`)).status).toBe(404);
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});

describe('service worker сборки (apps/web/public/sw.js)', () => {
  it('кэширует только /assets/, ответы /api/ и страницы не трогает', async () => {
    const { readFile } = await import('node:fs/promises');
    const text = await readFile(new URL('../../web/public/sw.js', import.meta.url), 'utf8');
    expect(text).toContain("url.pathname.startsWith('/assets/')");
    expect(text).toContain('__SYSTEM_VERSION__');
    expect(text).not.toContain('cache.addAll');
  });
});
