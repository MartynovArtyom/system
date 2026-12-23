// Адреса уведомлений (карточка 4.1; Т14.02–Т14.04; договор #245 7944319771). Шов здесь подменён: проверяются
// разбор запроса, ответы и пределы; правила «прочитано» и события — в notifications.integration.test.ts шва.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JournalActor, Notifications, SignInLimitKind } from '@system/db';
import { createHandler } from './app.js';
import { createNotificationRoutes, signInLimitReporter } from './notifications.js';
import { RateLimiter } from './rate-limit.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const ALICE = 'employee:alice';
const ROW = {
  id: 'n-1',
  kind: 'answer' as const,
  code: 'answer.ready',
  params: {},
  chat: { id: 'c-1', title: null, titleHidden: true, system: false },
  messageId: 'm-1',
  createdAt: new Date('2026-12-22T10:00:00Z'),
  read: false,
};

let server: Server | undefined;
let base: string;
let calls: unknown[][];

const stop = async (): Promise<void> => {
  const s = server;
  server = undefined;
  if (s) await new Promise<void>((r) => s.close(() => r()));
};
async function start(notifications: Notifications | undefined, max = 1000): Promise<void> {
  const routes = createNotificationRoutes({ whoAmI: stubWhoAmI, notifications, limit: new RateLimiter({ max, windowMs: 60_000 }) });
  const s = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, notifications: routes }));
  server = s;
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const fake = (): Notifications =>
  ({
    ensure: async () => ({ agentId: 'a', chatId: 'c' }),
    list: async (actor: JournalActor, options: { cursor?: string }) => {
      calls.push(['list', actor.id, options]);
      return options.cursor === 'bad' ? { ok: false, error: 'bad-cursor' } : { ok: true, value: { notifications: [ROW], nextCursor: 'next' } };
    },
    counters: async () => ({ answers: 1, system: 2 }),
    readOne: async (actor: JournalActor, id: string) => {
      calls.push(['readOne', actor.id, id]);
      return id === 'n-1' ? { ok: true, value: undefined } : { ok: false, error: 'not-found' };
    },
    readAll: async (actor: JournalActor, kind?: string) => void calls.push(['readAll', actor.id, kind]),
  }) as unknown as Notifications;

const call = async (method: string, path: string, body?: unknown, who: string | null = ALICE): Promise<[number, unknown]> => {
  const r = await fetch(`${base}/api/notifications${path}`, {
    method,
    headers: { cookie: `system-stub-user=${who ?? 'nobody!'}`, origin: base, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return [r.status, await r.json()];
};

beforeEach(() => {
  calls = [];
});
afterEach(stop);

describe('адреса /api/notifications', () => {
  it('список: фильтры уходят в шов, ответ — по договору', async () => {
    await start(fake());
    expect(await call('GET', '')).toEqual([200, { notifications: [{ ...ROW, createdAt: '2026-12-22T10:00:00.000Z' }], nextCursor: 'next' }]);
    await call('GET', '?kind=system&unread=1&limit=100&cursor=abc');
    expect(calls).toEqual([
      ['list', 'alice', { unread: false }],
      ['list', 'alice', { kind: 'system', unread: true, limit: 100, cursor: 'abc' }],
    ]);
  });

  it('чат уведомлений не создался — список всё равно отдаётся; сбой самого списка — 5xx (3.24, #245)', async () => {
    const broken = { ...fake(), ensure: () => Promise.reject(Object.assign(new Error('личное'), { code: '40001' })) } as Notifications;
    await start(broken);
    expect(await call('GET', '')).toEqual([200, { notifications: [{ ...ROW, createdAt: '2026-12-22T10:00:00.000Z' }], nextCursor: 'next' }]);
    await stop();
    await start({ ...fake(), list: () => Promise.reject(new Error('нет базы')) } as Notifications);
    expect((await call('GET', ''))[0]).toBeGreaterThanOrEqual(500);
  });

  it.each([
    ['?kind=push', 'kind'],
    ['?unread=yes', 'unread'],
    ['?limit=0', 'limit'],
    ['?limit=101', 'limit'],
    ['?cursor=', 'cursor'],
    ['?cursor=bad', 'cursor'],
  ])('неверный запрос %s — 400 с полем %s', async (query, field) => {
    await start(fake());
    expect(await call('GET', query)).toEqual([400, { error: 'bad-request', field }]);
  });

  it('счётчики и «прочитано»: одно, все, все одного вида; чужое — 404', async () => {
    await start(fake());
    const counters = { answers: 1, system: 2 };
    expect(await call('GET', '/counters')).toEqual([200, counters]);
    expect(await call('POST', '/n-1/read', {})).toEqual([200, { counters }]);
    expect(await call('POST', '/n-2/read', {})).toEqual([404, { error: 'not-found' }]);
    expect(await call('POST', '/read-all', {})).toEqual([200, { counters }]);
    expect(await call('POST', '/read-all', { kind: 'answer' })).toEqual([200, { counters }]);
    expect(await call('POST', '/read-all', { kind: 5 })).toEqual([400, { error: 'bad-request', field: 'kind' }]);
    expect(calls.filter((c) => c[0] === 'readAll')).toEqual([
      ['readAll', 'alice', undefined],
      ['readAll', 'alice', 'answer'],
    ]);
  });

  it('без входа — 401; чужой метод — 405; неизвестный адрес — 404; сверх предела — 429; без шва — 503', async () => {
    await start(fake(), 3);
    expect((await call('GET', '', undefined, null))[0]).toBe(401);
    expect((await call('POST', '', {}))[0]).toBe(405);
    expect((await call('GET', '/other/path'))[0]).toBe(404);
    expect((await call('GET', '/counters'))[0]).toBe(200);
    expect(await call('GET', '/counters')).toEqual([429, { error: 'too-many' }]);
    await stop();
    await start(undefined);
    expect(await call('GET', '')).toEqual([503, { error: 'unavailable' }]);
  });
});

describe('предел попыток входа → событие Мастеру', () => {
  it('к базе — раз в час на вид; сбой записи — следующая попытка пробует снова', async () => {
    await start(fake());
    let clock = 0;
    let down = true;
    const seen: [SignInLimitKind, string | null][] = [];
    const report = signInLimitReporter(
      {
        signInLimit: async (kind, email) => {
          seen.push([kind, email]);
          if (down) throw new Error('база недоступна');
        },
      },
      () => clock,
    );
    report('password', 'a@example.com');
    await new Promise((r) => setTimeout(r, 0));
    down = false;
    report('password', 'b@example.com');
    report('password', 'c@example.com');
    report('address', null);
    clock = 60 * 60_000;
    report('password', 'd@example.com');
    expect(seen).toEqual([
      ['password', 'a@example.com'],
      ['password', 'b@example.com'],
      ['address', null],
      ['password', 'd@example.com'],
    ]);
  });
});
