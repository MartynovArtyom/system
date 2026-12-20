// Карточка 2.14 (#161): заголовки защиты на всех ответах и проверка Origin на всех изменяющих адресах API.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import type { Routes } from './routes.js';
import * as routesModule from './routes.js';
import * as peopleModule from './people.js';
import * as thingsModule from './things.js';
import * as journalModule from './journal.js';
import * as jobsModule from './jobs.js';
import * as personalKeyModule from './personal-key.js';
import * as backupsModule from './backups.js';
import { HSTS_VALUE, MUTATING_METHODS } from './security.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const SRC = fileURLToPath(new URL('.', import.meta.url));
const SAMPLE_ID = '00000000-0000-4000-8000-0000000000aa';

/** Значения-адреса, которые отдают модули маршрутов: строки, массивы и множества адресов /api. */
function exportedPaths(): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const mod of [routesModule, peopleModule, thingsModule, journalModule, jobsModule, personalKeyModule, backupsModule]) {
    for (const [name, value] of Object.entries(mod)) {
      const list = typeof value === 'string' ? [value] : Array.isArray(value) || value instanceof Set ? [...(value as Iterable<unknown>)] : [];
      const paths = list.filter((v): v is string => typeof v === 'string' && v.startsWith('/api'));
      if (paths.length > 0) byName.set(name, paths);
    }
  }
  return byName;
}

/**
 * Все адреса API, которые знает сервер: выгруженные константы модулей маршрутов и адреса, записанные прямо в коде
 * сервера ('/api/…' и `${КОНСТАНТА}/…`). Список собирается из кода, не вручную: новый адрес попадает в проверку сам.
 */
function serverApiPaths(): string[] {
  const exported = exportedPaths();
  const constants = new Map<string, string>();
  for (const [name, paths] of exported) if (paths.length === 1 && typeof paths[0] === 'string') constants.set(name, paths[0]);
  constants.set('AUTH_BASE_PATH', '/api/auth');
  const found = new Set<string>([...exported.values()].flat());
  for (const file of readdirSync(SRC)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const text = readFileSync(join(SRC, file), 'utf8');
    for (const m of text.matchAll(/'(\/api(?:\/[^'\s]*)?)'/g)) if (m[1]) found.add(m[1]);
    for (const m of text.matchAll(/`\$\{([A-Z_]+)\}((?:\/[A-Za-z0-9._-]+)+)`/g)) {
      const head = m[1] ? constants.get(m[1]) : undefined;
      if (head && m[2]) found.add(head + m[2]);
    }
  }
  // Адреса с номером записи (things.ts: THING_RE, ACCESS_RE) — с образцом номера.
  found.add(`${thingsModule.THINGS_API}/${SAMPLE_ID}`);
  found.add(`${thingsModule.THINGS_API}/${SAMPLE_ID}/access/${SAMPLE_ID}`);
  // Адрес, которого нет ни в одном модуле: шлюз проверяет весь /api, а не перечень.
  found.add('/api/no-such-address');
  return [...found].filter((p) => !p.includes('?')).sort();
}

describe('список адресов API для проверки собран из кода сервера', () => {
  it('в нём адреса всех модулей маршрутов, включая вход, установку и восстановление', () => {
    const paths = serverApiPaths();
    for (const p of [
      '/api/auth/sign-in/email',
      '/api/auth/sign-out',
      '/api/install',
      '/api/install/code',
      '/api/recover/check',
      '/api/recover/password',
      '/api/system/login-settings',
      '/api/system/login-settings/recovery-code',
      '/api/people/invite',
      '/api/mail',
      '/api/things',
      '/api/categories',
      '/api/journal',
      '/api/system/jobs/selftest',
      '/api/system/personal-key',
      '/api/system/backups/run',
      '/api/tiles',
      '/api/me/language',
      '/api/me/language/initial',
      '/api/appearance',
    ]) {
      expect(paths, p).toContain(p);
    }
  });
});

describe('шлюз Origin стоит до обработчиков', () => {
  let server: Server;
  let base: string;
  let reached: string[] = [];
  let whoAsked = 0;
  // Подмена маршрутов: записывает, что запрос дошёл, и отвечает 204.
  const routes: Routes = (req, res, path, method) => {
    reached.push(`${method} ${path}`);
    req.resume();
    res.writeHead(204);
    res.end();
    return true;
  };
  const whoAmI = async (req: IncomingMessage) => {
    whoAsked += 1;
    return stubWhoAmI(req);
  };

  beforeAll(async () => {
    server = createServer(createHandler(SHA, async () => true, routes, { whoAmI }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  const send = (method: string, path: string, headers: Record<string, string>) =>
    fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: '{}' }) });

  it('чужой Origin — 403 на каждый изменяющий метод каждого адреса API, обработчик не вызывается', async () => {
    reached = [];
    whoAsked = 0;
    const paths = serverApiPaths();
    for (const path of paths) {
      for (const method of MUTATING_METHODS) {
        for (const origin of ['https://evil.example', 'null', base.replace('127.0.0.1', 'localhost'), base.replace('http:', 'https:')]) {
          const res = await send(method, path, { cookie: 'system-stub-user=master', origin });
          expect(res.status, `${method} ${path} Origin ${origin}`).toBe(403);
          expect(await res.json()).toEqual({ error: 'origin' });
          expect(res.headers.get('cache-control')).toBe('no-store');
        }
      }
    }
    expect(reached).toEqual([]);
    expect(whoAsked).toBe(0);
  });

  it('с cookie без Origin и без Referer — 403; чужой или кривой Referer без Origin — 403', async () => {
    reached = [];
    for (const path of serverApiPaths()) {
      for (const method of MUTATING_METHODS) {
        expect((await send(method, path, { cookie: 'system-stub-user=master' })).status, `${method} ${path} без Origin`).toBe(403);
        expect((await send(method, path, { cookie: 'a=1', referer: 'https://evil.example/page' })).status, `${method} ${path} Referer`).toBe(403);
        expect((await send(method, path, { referer: 'not a url' })).status, `${method} ${path} кривой Referer`).toBe(403);
      }
    }
    expect(reached).toEqual([]);
  });

  it('свой Origin, свой Referer и запрос без cookie, Origin и Referer доходят до обработчика', async () => {
    reached = [];
    const paths = serverApiPaths();
    for (const path of paths) {
      for (const method of MUTATING_METHODS) {
        expect((await send(method, path, { cookie: 'system-stub-user=master', origin: base })).status, `${method} ${path}`).toBe(204);
        expect((await send(method, path, { cookie: 'system-stub-user=master', referer: `${base}/system` })).status).toBe(204);
        expect((await send(method, path, {})).status).toBe(204);
      }
    }
    expect(reached).toHaveLength(paths.length * MUTATING_METHODS.length * 3);
  });

  it('за туннелем свой адрес — https: Origin https проходит, Origin http того же хоста — 403', async () => {
    reached = [];
    const https = base.replace('http:', 'https:');
    expect((await send('POST', '/api/tiles', { cookie: 'a=1', 'x-forwarded-proto': 'https', origin: https })).status).toBe(204);
    expect((await send('POST', '/api/tiles', { cookie: 'a=1', 'x-forwarded-proto': 'https', origin: base })).status).toBe(403);
    expect(reached).toEqual(['POST /api/tiles']);
  });

  it('чтение не проверяется: GET и HEAD без Origin с cookie доходят до обработчика, /health отвечает как раньше', async () => {
    reached = [];
    expect((await send('GET', '/api/journal', { cookie: 'system-stub-user=master' })).status).toBe(204);
    expect((await fetch(`${base}/api/tiles`, { method: 'HEAD', headers: { cookie: 'a=1' } })).status).toBe(204);
    expect(reached).toEqual(['GET /api/journal', 'HEAD /api/tiles']);
  });
});

describe('заголовки защиты на всех ответах', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const web = mkdtempSync(join(tmpdir(), 'web-sec-'));
    writeFileSync(join(web, 'index.html'), '<!DOCTYPE html><html lang="en"><div id="root"></div></html>');
    server = createServer(createHandler(SHA, async () => true, undefined, { webDir: web, whoAmI: stubWhoAmI }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  const cases: [string, string, RequestInit, number][] = [
    ['страница', '/home', { headers: { cookie: 'system-stub-user=master' } }, 200],
    ['ответ API', '/api/brand', {}, 200],
    ['404', '/no-such-page', {}, 404],
    ['ошибка API (401)', '/api/me', { headers: { cookie: 'system-stub-user=nobody!' } }, 401],
    ['перенаправление', '/', { headers: { cookie: 'system-stub-user=nobody!' } }, 302],
    ['перенаправление на вход', '/home', { headers: { cookie: 'system-stub-user=nobody!' } }, 302],
    ['405', '/health', { method: 'POST' }, 405],
    ['отказ по Origin', '/api/tiles', { method: 'PUT', headers: { origin: 'https://evil.example' } }, 403],
    ['/health', '/health', {}, 200],
  ];

  it('по http: nosniff есть, HSTS нет', async () => {
    for (const [name, path, init, status] of cases) {
      const res = await fetch(base + path, { ...init, redirect: 'manual' });
      expect(res.status, name).toBe(status);
      expect(res.headers.get('x-content-type-options'), name).toBe('nosniff');
      expect(res.headers.get('strict-transport-security'), name).toBeNull();
    }
  });

  it('по https (X-Forwarded-Proto от туннеля): nosniff и HSTS на год без preload', async () => {
    for (const [name, path, init, status] of cases) {
      const headers = { ...(init.headers as Record<string, string> | undefined), 'x-forwarded-proto': 'https' };
      const res = await fetch(base + path, { ...init, headers, redirect: 'manual' });
      expect(res.status, name).toBe(status);
      expect(res.headers.get('x-content-type-options'), name).toBe('nosniff');
      expect(res.headers.get('strict-transport-security'), name).toBe(HSTS_VALUE);
    }
    expect(HSTS_VALUE).toBe('max-age=31536000');
  });

  it('/health по-прежнему отвечает на GET без Origin: версия и готовность', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', version: SHA });
  });
});
