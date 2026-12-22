// Модульные тесты сервера журнала (карточка 2.2): только чтение, право проверяет ядро, фильтры из строки запроса.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JournalEntry, JournalQuery, JournalViewer } from '@system/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from './app.js';
import { parseJournalQuery, type JournalReader } from './journal.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ID = '11111111-1111-4111-8111-111111111111';
const ENTRY: JournalEntry = {
  id: ID,
  when: '2026-12-13T10:00:00.000Z',
  action: 'auth.sign-in',
  who: 'master@example.com',
  whoId: null,
  via: null,
  object: null,
  change: { session: { before: 'none', after: 'open' } },
  place: null,
};
// Место в переписке (3.16, Т13.05, Т13.06): открытое — с id, закрытое — без единого id.
const CHAT = '33333333-3333-4333-8333-333333333333';
const MSG = '44444444-4444-4444-8444-444444444444';
const OPEN: JournalEntry = { ...ENTRY, id: '55555555-5555-4555-8555-555555555555', action: 'memory.read', place: { open: true, chatId: CHAT, messageId: MSG } };
const CLOSED: JournalEntry = { ...ENTRY, id: '66666666-6666-4666-8666-666666666666', action: 'memory.read', place: { open: false } };
const ALL = [ENTRY, OPEN, CLOSED];

/** Подставной журнал: право — как в ядре, только у Мастера (id «master»); запоминает фильтры. */
const seen: JournalQuery[] = [];
const reader: JournalReader = {
  async list(viewer: JournalViewer, query: JournalQuery = {}) {
    if (viewer.id !== 'master') throw Object.assign(new Error('нет права'), { code: 'JOURNAL_FORBIDDEN' });
    seen.push(query);
    return { entries: ALL, total: ALL.length, page: 1, pageSize: 50 };
  },
  async get(viewer: JournalViewer, id: string) {
    if (viewer.id !== 'master') throw Object.assign(new Error('нет права'), { code: 'JOURNAL_FORBIDDEN' });
    return ALL.find((e) => e.id === id) ?? null;
  },
};

let server: Server;
let base: string;
beforeAll(async () => {
  server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, journal: reader }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const EMPLOYEE = 'system-stub-user=employee:p1';
const NOBODY = 'system-stub-user=nobody';
const get = (path: string, cookie?: string): Promise<Response> => fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });

describe('сервер журнала', () => {
  it('Мастер получает ленту и одну запись', async () => {
    const list = await get('/api/journal');
    expect(list.status).toBe(200);
    expect(((await list.json()) as { entries: JournalEntry[] }).entries[0]?.id).toBe(ID);
    const one = await get(`/api/journal/${ID}`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as JournalEntry).action).toBe('auth.sign-in');
    expect((await get('/api/journal/22222222-2222-4222-8222-222222222222')).status).toBe(404);
    expect((await get('/api/journal/%E0%A4%A')).status).toBe(404);
    expect((await get(`/api/journal/${ID}/x`)).status).toBe(404);
  });

  it('место записи доходит как есть: null, открытое с id, закрытое без id (3.16, Т13.05, Т13.06)', async () => {
    const list = (await (await get('/api/journal')).json()) as { entries: JournalEntry[] };
    expect(list.entries.map((e) => e.place)).toEqual([null, { open: true, chatId: CHAT, messageId: MSG }, { open: false }]);
    expect(((await (await get(`/api/journal/${OPEN.id}`)).json()) as JournalEntry).place).toEqual({ open: true, chatId: CHAT, messageId: MSG });
    const closed = await (await get(`/api/journal/${CLOSED.id}`)).text();
    expect((JSON.parse(closed) as JournalEntry).place).toEqual({ open: false });
    expect(closed).not.toContain(CHAT);
    expect(closed).not.toContain(MSG);
  });

  it('человек без права — 403, без входа — 401 (Т13.03, Т11.03)', async () => {
    expect((await get('/api/journal', EMPLOYEE)).status).toBe(403);
    expect((await get(`/api/journal/${ID}`, EMPLOYEE)).status).toBe(403);
    expect((await get('/api/journal', NOBODY)).status).toBe(401);
    expect((await get(`/api/journal/${ID}`, NOBODY)).status).toBe(401);
  });

  it('PUT, PATCH, DELETE и POST отклоняются: у Мастера 405, без входа 401 (Т13.07, Т13.10)', async () => {
    for (const method of ['PUT', 'PATCH', 'DELETE', 'POST']) {
      for (const path of ['/api/journal', `/api/journal/${ID}`]) {
        const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'DELETE' ? null : '{}' });
        expect(res.status, `${method} ${path}`).toBe(405);
        expect(res.headers.get('allow')).toBe('GET, HEAD');
        const anon = await fetch(`${base}${path}`, { method, headers: { cookie: NOBODY, origin: base } });
        expect(anon.status, `${method} ${path} без входа`).toBe(401);
      }
    }
  });

  it('фильтры из строки запроса доходят до ядра', async () => {
    seen.length = 0;
    await get('/api/journal?search=abc&who=a%40b.c&action=auth.sign-in&from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z&page=2&pageSize=10');
    expect(seen[0]).toEqual({
      search: 'abc',
      who: 'a@b.c',
      action: 'auth.sign-in',
      from: new Date('2026-12-01T00:00:00Z'),
      to: new Date('2026-12-02T00:00:00Z'),
      page: 2,
      pageSize: 10,
    });
  });

  it('без журнала — 503', async () => {
    const bare = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI }));
    await new Promise<void>((r) => bare.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(bare.address() as AddressInfo).port}/api/journal`);
      expect(res.status).toBe(503);
    } finally {
      await new Promise<void>((r) => bare.close(() => r()));
    }
  });
});

describe('parseJournalQuery', () => {
  it('пустые и кривые значения — без фильтра', () => {
    expect(parseJournalQuery(new URLSearchParams('search=%20&from=nope&page=-1&pageSize=1e9&who='))).toEqual({});
  });
});
