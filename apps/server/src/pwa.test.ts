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
    await appearanceStore.set({ language: 'uk', primary: '#1f6f5c', logo: { type: 'image/svg+xml', bytes: Buffer.from('<svg/>'), version: 'v7' } }, { id: 'master', email: 'master@example.com' });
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

describe('service worker сборки (apps/web/public/sw.js): поведение', () => {
  type Handler = (event: Record<string, unknown>) => void;

  /** Запускает sw.js в песочнице с поддельными caches и fetch; возвращает обработчики и журнал сети и кэша. */
  async function loadWorker(version: string) {
    const { readFile } = await import('node:fs/promises');
    const { runInNewContext } = await import('node:vm');
    const text = (await readFile(new URL('../../web/public/sw.js', import.meta.url), 'utf8')).replaceAll('__SYSTEM_VERSION__', version);
    const handlers: Record<string, Handler> = {};
    const stores = new Map<string, Map<string, string>>([['system-assets-old', new Map()], [`system-assets-${version}`, new Map()]]);
    const network: string[] = [];
    const caches = {
      keys: async () => [...stores.keys()],
      delete: async (k: string) => stores.delete(k),
      open: async (k: string) => {
        if (!stores.has(k)) stores.set(k, new Map());
        const store = stores.get(k) as Map<string, string>;
        return {
          match: async (req: { url: string }) => (store.has(req.url) ? { ok: true, body: store.get(req.url), fromCache: true } : undefined),
          put: async (req: { url: string }, res: { body: string }) => void store.set(req.url, res.body),
        };
      },
    };
    const fetchStub = async (req: { url: string }) => {
      network.push(req.url);
      const res = { ok: true, body: `net:${req.url}`, clone: () => ({ body: `net:${req.url}` }) };
      return res;
    };
    const self = {
      location: { origin: 'https://sys.example' },
      caches,
      clients: { claim: async () => undefined },
      skipWaiting: async () => undefined,
      addEventListener: (type: string, fn: Handler) => (handlers[type] = fn),
    };
    runInNewContext(text, { globalThis: self, fetch: fetchStub, URL, Promise });
    return { handlers, stores, network };
  }

  async function dispatchFetch(handlers: Record<string, Handler>, url: string, method = 'GET') {
    let responded: Promise<unknown> | undefined;
    handlers['fetch']?.({ request: { url, method }, respondWith: (p: Promise<unknown>) => (responded = p) });
    return responded === undefined ? undefined : await responded;
  }

  it('/api/ и страницы с данными человека идут в сеть мимо service worker', async () => {
    const { handlers, network } = await loadWorker(SHA);
    for (const url of ['/api/me', '/api/tiles', '/home', '/cabinet/settings', '/', '/login', '/brand/logo?v=1']) {
      expect(await dispatchFetch(handlers, `https://sys.example${url}`), url).toBeUndefined();
    }
    expect(await dispatchFetch(handlers, 'https://sys.example/assets/app.js', 'POST')).toBeUndefined();
    expect(await dispatchFetch(handlers, 'https://other.example/assets/app.js')).toBeUndefined();
    expect(network).toEqual([]);
  });

  it('/assets/ берётся из сети один раз, дальше из кэша этой версии', async () => {
    const { handlers, stores, network } = await loadWorker(SHA);
    const first = (await dispatchFetch(handlers, 'https://sys.example/assets/app.js')) as { body: string };
    const second = (await dispatchFetch(handlers, 'https://sys.example/assets/app.js')) as { body: string; fromCache?: boolean };
    expect(first.body).toBe('net:https://sys.example/assets/app.js');
    expect(second.fromCache).toBe(true);
    expect(network).toEqual(['https://sys.example/assets/app.js']);
    expect([...(stores.get(`system-assets-${SHA}`)?.keys() ?? [])]).toEqual(['https://sys.example/assets/app.js']);
  });

  it('при включении новой версии кэш прежних версий удаляется', async () => {
    const { handlers, stores } = await loadWorker(SHA);
    let done: Promise<unknown> | undefined;
    handlers['activate']?.({ waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
    expect([...stores.keys()]).toEqual([`system-assets-${SHA}`]);
  });
});
