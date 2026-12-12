import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler, renderVersionPage, resolveVersion, UNKNOWN_VERSION } from './app.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('resolveVersion', () => {
  it('берёт полный хеш из SYSTEM_VERSION', () => {
    expect(resolveVersion({ SYSTEM_VERSION: SHA })).toBe(SHA);
  });

  it('без переменной отдаёт unknown', () => {
    expect(resolveVersion({})).toBe(UNKNOWN_VERSION);
    expect(resolveVersion({ SYSTEM_VERSION: '  ' })).toBe(UNKNOWN_VERSION);
  });
});

describe('renderVersionPage', () => {
  it('экранирует версию', () => {
    expect(renderVersionPage('<x>')).toContain('&lt;x&gt;');
    expect(renderVersionPage('<x>')).not.toContain('<x>');
  });
});

describe('HTTP', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createServer(createHandler(SHA));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('страница показывает «Система, версия N» с полным хешем', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain(`Система, версия <span data-testid="system-version">${SHA}</span>`);
  });

  it('/health отвечает 200', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', version: SHA });
  });

  it('неизвестный путь — 404, чужой метод — 405', async () => {
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/`, { method: 'POST' })).status).toBe(405);
  });
});
