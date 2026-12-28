import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentMemorySettings, PersonalChatsMemory } from '@system/db';
import { createHandler } from './app.js';
import { memoryAppearanceStore, parseBrand } from './appearance.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const as = (who: string, path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(base + path, { ...init, headers: { 'Content-Type': 'application/json', cookie: `system-stub-user=${who}`, origin: base, ...init.headers } });

describe('язык человека (Т04.23)', () => {
  it('пока не выбран — язык встречи; выбранный хранится на сервере за человеком', async () => {
    expect(((await (await as('employee:l1', '/api/me')).json()) as { language: string }).language).toBe('en');
    expect((await as('employee:l1', '/api/me/language', { method: 'PUT', body: JSON.stringify({ language: 'uk' }) })).status).toBe(200);
    expect(((await (await as('employee:l1', '/api/me')).json()) as { language: string }).language).toBe('uk');
    expect(((await (await as('employee:l2', '/api/me')).json()) as { language: string }).language).toBe('en');
    expect((await as('employee:l1', '/api/me/language', { method: 'PUT', body: JSON.stringify({ language: 'ru' }) })).status).toBe(400);
  });
});

describe('что агент помнит о личных чатах (Т05.44, карточка 5.37)', () => {
  it('своя настройка: по умолчанию строка; чужое значение, не тот метод и без входа — отказ', async () => {
    const saved = new Map<string, PersonalChatsMemory>();
    const agentMemory: AgentMemorySettings = { get: async (a) => saved.get(a.id) ?? 'line', set: async (a, v) => void saved.set(a.id, v) };
    const own = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, agentMemory }));
    await new Promise<void>((r) => own.listen(0, '127.0.0.1', r));
    try {
      const at = `http://127.0.0.1:${(own.address() as AddressInfo).port}`;
      const call = async (who: string, method: string, body?: unknown): Promise<unknown[]> => {
        const r = await fetch(`${at}/api/me/agent-memory`, { method, headers: { 'Content-Type': 'application/json', cookie: `system-stub-user=${who}`, origin: at }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return [r.status, r.status === 405 ? null : await r.json()];
      };
      expect(await call('employee:m1', 'GET')).toEqual([200, { personalChats: 'line' }]);
      expect(await call('employee:m1', 'PUT', { personalChats: 'fact' })).toEqual([200, { personalChats: 'fact' }]);
      expect(await call('employee:m1', 'GET')).toEqual([200, { personalChats: 'fact' }]);
      expect(await call('master:m2', 'GET')).toEqual([200, { personalChats: 'line' }]);
      for (const personalChats of ['x', null, true, undefined]) expect(await call('employee:m1', 'PUT', { personalChats })).toEqual([400, { error: 'bad-request', field: 'personalChats' }]);
      expect((await call('employee:m1', 'POST', {}))[0]).toBe(405);
      expect((await call('nobody', 'GET'))[0]).toBe(401);
    } finally {
      await new Promise<void>((r) => own.close(() => r()));
    }
    expect((await as('employee:m1', '/api/me/agent-memory')).status).toBe(503);
  });
});

describe('язык, выбранный на входе (Т04.32, карточка 1.14)', () => {
  const initial = (who: string, body: unknown, method = 'POST'): Promise<Response> =>
    as(who, '/api/me/language/initial', { method, body: JSON.stringify(body) });
  const lang = async (who: string): Promise<string> => ((await (await as(who, '/api/me')).json()) as { language: string }).language;

  it('своего языка нет — выбор со входа становится языком человека и остаётся при следующем входе', async () => {
    const r = await initial('employee:i1', { language: 'uk' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ language: 'uk' });
    expect(await lang('employee:i1')).toBe('uk');
  });

  it('свой язык сохранён — выбор со входа его не меняет, в ответе действующий язык', async () => {
    expect((await as('employee:i2', '/api/me/language', { method: 'PUT', body: JSON.stringify({ language: 'en' }) })).status).toBe(200);
    const r = await initial('employee:i2', { language: 'uk' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ language: 'en' });
    expect(await lang('employee:i2')).toBe('en');
  });

  it('без входа, чужой язык, не тот метод — отказ, язык не записан', async () => {
    // Значение подмены «кто вошёл» вне образца — никто не вошёл.
    expect((await initial('nobody', { language: 'uk' })).status).toBe(401);
    expect((await initial('employee:i3', { language: 'ru' })).status).toBe(400);
    expect((await initial('employee:i3', { language: 'uk' }, 'PUT')).status).toBe(405);
    expect(await lang('employee:i3')).toBe('en');
  });
});

describe('Э89: язык встречи и оформление (Т04.19, Т04.22)', () => {
  it('не-Мастер не читает и не меняет', async () => {
    expect((await as('employee:x', '/api/appearance')).status).toBe(403);
    expect((await as('employee:x', '/api/appearance', { method: 'PUT', body: '{"language":"en"}' })).status).toBe(403);
  });

  it('Мастер задаёт язык встречи, цвет и логотип; экран входа видит их без входа', async () => {
    const res = await as('master:m', '/api/appearance', {
      method: 'PUT',
      body: JSON.stringify({ language: 'uk', primary: '#1F6F5C', logo: { type: 'image/png', data: PNG } }),
    });
    expect(res.status).toBe(200);
    const brand = (await (await fetch(`${base}/api/brand`)).json()) as { language: string; primary: string; logo: string };
    expect(brand.language).toBe('uk');
    expect(brand.primary).toBe('#1f6f5c');
    const logo = await fetch(base + brand.logo);
    expect(logo.headers.get('content-type')).toBe('image/png');
    expect(logo.headers.get('content-security-policy')).toContain('sandbox');
    expect(Buffer.from(await logo.arrayBuffer()).toString('base64')).toBe(PNG);
    // Новый человек без своего выбора получает язык встречи.
    expect(((await (await as('employee:new', '/api/me')).json()) as { language: string }).language).toBe('uk');
  });

  it('плохой цвет и чужой файл — отказ', async () => {
    const put = (body: unknown): Promise<Response> => as('master:m', '/api/appearance', { method: 'PUT', body: JSON.stringify(body) });
    expect((await put({ primary: 'red' })).status).toBe(400);
    expect((await put({ logo: { type: 'image/gif', data: 'R0lGOD' } })).status).toBe(400);
    expect((await put({ logo: { type: 'image/png', data: Buffer.from('not png').toString('base64') } })).status).toBe(400);
  });
});

describe('проверка логотипа', () => {
  it('больше 512 КБ — отказ; SVG очищается', async () => {
    const current = await memoryAppearanceStore().get();
    const big = Buffer.alloc(512 * 1024 + 1);
    big.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(parseBrand({ logo: { type: 'image/png', data: big.toString('base64') } }, current, 'v')).toEqual({ ok: false, error: 'logo-too-large' });
    const svg = Buffer.from('<svg onload="x()"><script>x()</script><circle r="1"/></svg>').toString('base64');
    const r = parseBrand({ logo: { type: 'image/svg+xml', data: svg } }, current, 'v');
    expect(r.ok && r.logo?.bytes.toString()).toBe('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>');
  });
});

describe('журнал: кто сохранил оформление (2.2, Т13.01)', () => {
  it('в хранилище уходит тот, кто вошёл; без адреса — его id', async () => {
    const store = memoryAppearanceStore();
    const seen: { id: string; email: string }[] = [];
    const recording = { get: store.get, set: async (next: Parameters<typeof store.set>[0], by: { id: string; email: string }) => {
      seen.push(by);
      await store.set(next, by);
    } };
    const s = createServer(
      createHandler(SHA, async () => true, undefined, {
        appearanceStore: recording,
        whoAmI: async () => ({ id: 'm-1', role: 'master', email: 'm@example.test' }),
      }),
    );
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/api/appearance`;
    try {
      const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"language":"uk"}' });
      expect(res.status).toBe(200);
      expect(seen).toEqual([{ id: 'm-1', email: 'm@example.test' }]);
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});
