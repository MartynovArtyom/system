import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler, renderVersionPage, resolveVersion, startServer } from './app.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('resolveVersion', () => {
  it('берёт полный хеш из SYSTEM_VERSION', () => {
    expect(resolveVersion({ SYSTEM_VERSION: SHA })).toBe(SHA);
  });

  it('принимает SHA-256 (64 знака)', () => {
    const sha256 = SHA + '0123456789abcdef01234567';
    expect(resolveVersion({ SYSTEM_VERSION: sha256 })).toBe(sha256);
  });

  it.each([
    ['без переменной', undefined],
    ['пустая', '  '],
    ['unknown', 'unknown'],
    ['короткий хеш', SHA.slice(0, 7)],
    ['41 знак', SHA + 'a'],
    ['заглавные буквы', SHA.toUpperCase()],
    ['не hex', 'g'.repeat(40)],
  ])('отказ: %s', (_name, value) => {
    const env = value === undefined ? {} : { SYSTEM_VERSION: value };
    expect(() => resolveVersion(env)).toThrow(/SYSTEM_VERSION/);
  });
});

describe('старт сервера', () => {
  it('без полного хеша в SYSTEM_VERSION не стартует и порт не открывает', () => {
    expect(() => startServer({ PORT: '0', HOST: '127.0.0.1' })).toThrow(/SYSTEM_VERSION/);
    expect(() => startServer({ SYSTEM_VERSION: 'unknown', PORT: '0', HOST: '127.0.0.1' })).toThrow(/SYSTEM_VERSION/);
  });

  it('с полным хешем стартует и отдаёт эту версию', async () => {
    const { server, version } = startServer({ SYSTEM_VERSION: SHA, PORT: '0', HOST: '127.0.0.1' });
    try {
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      expect(version).toBe(SHA);
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`);
      expect(await res.json()).toEqual({ status: 'ok', version: SHA });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
