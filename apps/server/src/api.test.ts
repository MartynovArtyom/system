import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
let server: Server;
let base: string;

beforeAll(async () => {
  const web = mkdtempSync(join(tmpdir(), 'web-'));
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'index.html'), '<!DOCTYPE html><html lang="en"><div id="root"></div></html>');
  writeFileSync(join(web, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(web, 'secret.txt'), 'no');
  server = createServer(createHandler(SHA, async () => true, undefined, { webDir: web, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const put = (body: unknown, cookie = 'system-stub-user=employee:p1', type = 'application/json'): Promise<Response> =>
  fetch(`${base}/api/tiles`, { method: 'PUT', headers: { 'Content-Type': type, cookie, origin: base }, body: JSON.stringify(body) });

describe('API интерфейса', () => {
  it('/api/me отдаёт роль и право на «Систему»; версию — только при праве на «Систему»', async () => {
    const res = await fetch(`${base}/api/me`, { headers: { cookie: 'system-stub-user=employee:x' } });
    // Версия — только тому, кому открыт раздел «Система» (Т01.18).
    expect(await res.json()).toEqual({ user: { id: 'x', role: 'employee' }, canOpenSystem: false, language: 'en' });
    const master = await fetch(`${base}/api/me`, { headers: { cookie: 'system-stub-user=master' } });
    expect(((await master.json()) as { version?: string }).version).toBe(SHA);
  });

  it('страница раздела приходит сразу на языке человека (Т04.23)', async () => {
    const cookie = 'system-stub-user=employee:lang-page';
    expect(await (await fetch(`${base}/home`, { headers: { cookie } })).text()).toContain('<html lang="en">');
    const saved = await fetch(`${base}/api/me/language`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', cookie, origin: base },
      body: JSON.stringify({ language: 'uk' }),
    });
    expect(saved.status).toBe(200);
    expect(await (await fetch(`${base}/home`, { headers: { cookie } })).text()).toContain('<html lang="uk">');
  });

  it('без входа — 401', async () => {
    const res = await fetch(`${base}/api/tiles`, { headers: { cookie: 'system-stub-user=bad' } });
    expect(res.status).toBe(401);
  });

  it('PUT /api/tiles сохраняет порядок на сервере', async () => {
    const saved = await put({ order: ['knowledge', 'cabinet', 'desk'] });
    expect(saved.status).toBe(200);
    const res = await fetch(`${base}/api/tiles`, { headers: { cookie: 'system-stub-user=employee:p1' } });
    const { tiles } = (await res.json()) as { tiles: { id: string }[] };
    expect(tiles.map((x) => x.id)).toEqual(['knowledge', 'cabinet', 'desk']);
  });

  it('PUT без JSON-типа — 415, без order — 400, кривой JSON — 400', async () => {
    expect((await put({ order: [] }, undefined, 'text/plain')).status).toBe(415);
    expect((await put({})).status).toBe(400);
    const bad = await fetch(`${base}/api/tiles`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{' });
    expect(bad.status).toBe(400);
  });

  it('тело больше 16 КБ — 413, порядок не меняется', async () => {
    const before = await (await fetch(`${base}/api/tiles`, { headers: { cookie: 'system-stub-user=employee:big' } })).json();
    const res = await put({ order: ['cabinet'], pad: 'x'.repeat(17 * 1024) }, 'system-stub-user=employee:big');
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'too-large' });
    const after = await (await fetch(`${base}/api/tiles`, { headers: { cookie: 'system-stub-user=employee:big' } })).json();
    expect(after).toEqual(before);
  });

  it('другие методы — 405', async () => {
    expect((await fetch(`${base}/api/me`, { method: 'DELETE' })).status).toBe(405);
  });
});

describe('статика интерфейса', () => {
  it('«/»: вошедшего — на /home, не вошедшего — на /login; адрес ровно такой, версии в ответе нет (карточка 1.11)', async () => {
    for (const [cookie, location] of [
      ['system-stub-user=employee:root', '/home'],
      ['system-stub-user=master', '/home'],
      ['system-stub-user=bad', '/login'],
    ] as const) {
      const res = await fetch(`${base}/`, { headers: { cookie }, redirect: 'manual' });
      expect(res.status, cookie).toBe(302);
      expect(res.headers.get('location'), cookie).toBe(location);
      expect(await res.text(), cookie).not.toContain(SHA);
    }
    const head = await fetch(`${base}/`, { method: 'HEAD', headers: { cookie: 'system-stub-user=master' }, redirect: 'manual' });
    expect(head.headers.get('location')).toBe('/home');
  });

  it('«/» в свежей установке (Мастера ещё нет) — на установщик, даже с чужой сессией', async () => {
    const s = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, installed: async () => false }));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/`;
      for (const cookie of ['system-stub-user=bad', 'system-stub-user=master']) {
        const res = await fetch(url, { headers: { cookie }, redirect: 'manual' });
        expect(res.status, cookie).toBe(302);
        expect(res.headers.get('location'), cookie).toBe('/install');
      }
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it.each(['/home', '/home/tiles', '/cabinet', '/cabinet/settings', '/system', '/stub/desk'])('%s отдаёт интерфейс', async (p) => {
    const res = await fetch(`${base}${p}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="root"');
  });

  it('без входа разделы ведут ровно на /login', async () => {
    const res = await fetch(`${base}/home`, { headers: { cookie: 'system-stub-user=bad' }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
  });

  it('файлы сборки отдаются, выход за папку assets — нет', async () => {
    expect((await fetch(`${base}/assets/app.js`)).status).toBe(200);
    expect((await fetch(`${base}/assets/..%2Fsecret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/homework`)).status).toBe(404);
  });
});

describe('сервер без входа', () => {
  it('по умолчанию никто не вошёл: API отвечает 401', async () => {
    const s = createServer(createHandler(SHA, async () => true));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/me`);
      expect(res.status).toBe(401);
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});
