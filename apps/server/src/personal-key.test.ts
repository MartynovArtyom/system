// Адреса ключа личного и письмо после старта (карточка 2.4, договор #133). Хранилище здесь подменено;
// настоящий OpenBao — в packages/db/src/personal-key.integration.test.ts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KeysUnavailableError, PersonalAbsentError, PersonalClosedError, type JournalActor, type PersonalKeyState, type PersonalKeys } from '@system/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import { notifyIfPersonalClosed, SELFTEST_PERSON } from './personal-key.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const CODE = 'Q29kZSBvZiB0aGUgcGVyc29uYWwga2V5IGZvciB0ZXN0cw==';

class FakeKeys implements PersonalKeys {
  current: PersonalKeyState | 'unavailable' = 'absent';
  calls: string[] = [];
  actors: JournalActor[] = [];
  notice = false;
  noticeFails = false;
  async state(by?: JournalActor): Promise<PersonalKeyState> {
    if (by) this.actors.push(by);
    if (this.current === 'unavailable') throw new KeysUnavailableError('не отвечает');
    return this.current;
  }
  async create(by: JournalActor) {
    this.calls.push('create');
    this.actors.push(by);
    if (this.current === 'foreign') return { ok: false as const, error: 'foreign' as const };
    if (this.current !== 'absent') return { ok: false as const, error: 'exists' as const };
    this.current = 'open';
    return { ok: true as const, code: CODE };
  }
  async snapshot() {
    return { state: 'none' as const };
  }
  async open(code: string) {
    this.calls.push(`open:${code}`);
    if (this.current === 'absent') return { ok: false as const, error: 'not-created' as const };
    if (this.current === 'foreign') return { ok: false as const, error: 'foreign' as const };
    if (code !== CODE) return { ok: false as const, error: 'wrong-code' as const };
    this.current = 'open';
    return { ok: true as const };
  }
  private guard(): void {
    if (this.current === 'absent') throw new PersonalAbsentError();
    if (this.current !== 'open') throw new PersonalClosedError();
  }
  async encryptPersonal(personId: string, bytes: Uint8Array) {
    this.guard();
    this.calls.push(`encrypt:${personId}`);
    return new Uint8Array(Buffer.from(`ct:${Buffer.from(bytes).toString('base64')}`));
  }
  async decryptPersonal(personId: string, bytes: Uint8Array) {
    this.guard();
    this.calls.push(`decrypt:${personId}`);
    return new Uint8Array(Buffer.from(Buffer.from(bytes).toString('utf8').slice(3), 'base64'));
  }
  async decryptPersonalMany(personId: string, items: readonly Uint8Array[]) {
    return Promise.all(items.map((bytes) => this.decryptPersonal(personId, bytes)));
  }
  async deletePersonalKey() {
    this.guard();
  }
  async claimClosedNotice() {
    if (this.noticeFails) throw new Error('база: отметка письма недоступна');
    if (this.notice) return false;
    this.notice = true;
    return true;
  }
  async releaseClosedNotice() {
    this.notice = false;
  }
}

let keys: FakeKeys;
let server: Server;
let base: string;
let withoutKeys: Server;
let baseWithout: string;

beforeAll(async () => {
  keys = new FakeKeys();
  server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, personalKeys: keys }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  withoutKeys = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => withoutKeys.listen(0, '127.0.0.1', r));
  baseWithout = `http://127.0.0.1:${(withoutKeys.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => withoutKeys.close(() => r()));
});
beforeEach(() => {
  keys.current = 'absent';
  keys.calls = [];
  keys.actors = [];
});

const cookie = (who: string | null): Record<string, string> => ({ cookie: `system-stub-user=${who ?? 'nobody!'}` });
const get = (who: string | null, path = '/api/system/personal-key', at = base): Promise<Response> => fetch(at + path, { headers: cookie(who) });
const post = (who: string | null, path: string, body: unknown = {}, at = base): Promise<Response> =>
  fetch(at + path, { method: 'POST', body: JSON.stringify(body), headers: { ...cookie(who), origin: at, 'Content-Type': 'application/json' } });

const KEY = '/api/system/personal-key';
const OPEN = '/api/system/personal-key/open';
const SELFTEST = '/api/system/personal-key/selftest';

describe('адреса ключа личного: право', () => {
  it('без входа — 401, не Мастер — 403 на все адреса; хранилище не трогается', async () => {
    for (const r of [await get(null), await post(null, KEY), await post(null, OPEN, { code: CODE }), await post(null, SELFTEST)]) {
      expect(r.status).toBe(401);
    }
    for (const r of [await get('employee:e1'), await post('employee:e1', KEY), await post('employee:e1', OPEN, { code: CODE }), await post('employee:e1', SELFTEST)]) {
      expect(r.status).toBe(403);
    }
    expect(keys.calls).toEqual([]);
  });

  it('чужие методы — 405 с Allow', async () => {
    const del = await fetch(base + KEY, { method: 'DELETE', headers: { ...cookie('master'), origin: base } });
    expect(del.status).toBe(405);
    expect(del.headers.get('allow')).toBe('GET, HEAD, POST');
    const getOpen = await get('master', OPEN);
    expect(getOpen.status).toBe(405);
    expect(getOpen.headers.get('allow')).toBe('POST');
    expect((await get('master', SELFTEST)).status).toBe(405);
  });

  it('без хранилища (SYSTEM_KEYS_ADDR не задан) — 503 keys-unavailable', async () => {
    const r = await get('master', KEY, baseWithout);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: 'keys-unavailable' });
    expect((await post('master', SELFTEST, {}, baseWithout)).status).toBe(503);
  });
});

describe('адреса ключа личного: договор #133', () => {
  it('состояние — от имени Мастера; хранилище не отвечает — 503', async () => {
    const r = await get('master:m1');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ state: 'absent' });
    expect(keys.actors[0]?.id).toBe('m1');
    keys.current = 'unavailable';
    expect((await get('master')).status).toBe(503);
  });

  it('создание: 201 с кодом один раз и no-store; повторно — 409 exists; чужое хранилище — 409 foreign', async () => {
    const r = await post('master', KEY);
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ code: CODE });
    expect(await (await get('master')).json()).toEqual({ state: 'open' });
    const again = await post('master', KEY);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'exists' });
    keys.current = 'foreign';
    expect(await (await get('master')).json()).toEqual({ state: 'foreign' });
    const foreign = await post('master', KEY);
    expect(foreign.status).toBe(409);
    expect(await foreign.json()).toEqual({ error: 'foreign' });
  });

  it('создание и ввод кода — только JSON со своего адреса', async () => {
    expect((await fetch(base + KEY, { method: 'POST', body: '{}', headers: { ...cookie('master'), origin: base, 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await fetch(base + KEY, { method: 'POST', body: '{}', headers: { ...cookie('master'), 'Content-Type': 'application/json', Origin: 'https://evil.invalid' } })).status).toBe(403);
    expect(keys.calls).toEqual([]);
  });

  it('selftest: открыто — 200, закрыто — 423, не создан — 409', async () => {
    keys.current = 'open';
    const ok = await post('master', SELFTEST);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(keys.calls).toEqual([`encrypt:${SELFTEST_PERSON}`, `decrypt:${SELFTEST_PERSON}`]);
    keys.current = 'closed';
    const closed = await post('master', SELFTEST);
    expect(closed.status).toBe(423);
    expect(await closed.json()).toEqual({ error: 'personal-closed' });
    keys.current = 'foreign';
    expect((await post('master', SELFTEST)).status).toBe(423);
    keys.current = 'absent';
    const absent = await post('master', SELFTEST);
    expect(absent.status).toBe(409);
    expect(await absent.json()).toEqual({ error: 'not-created' });
  });
});

describe('ввод кода', () => {
  it('неверный — 400 wrong-code, верный — 200 open, не создан и чужое — 409; шестая попытка в минуту — 429', async () => {
    // Свой сервер со своими часами: предел на установку, а не на человека.
    const own = new FakeKeys();
    own.current = 'closed';
    const srv = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, personalKeys: own }));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      const wrong = await post('master', OPEN, { code: 'нет' }, at);
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toEqual({ error: 'wrong-code' });
      expect((await post('master', OPEN, {}, at)).status).toBe(400);
      own.current = 'absent';
      const absent = await post('master:m2', OPEN, { code: CODE }, at);
      expect(absent.status).toBe(409);
      expect(await absent.json()).toEqual({ error: 'not-created' });
      own.current = 'closed';
      const ok = await post('master', OPEN, { code: CODE }, at);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ state: 'open' });
      // Пятая попытка в этой минуте прошла, шестая — нет, даже с верным кодом и от другого Мастера.
      expect((await post('master', OPEN, { code: CODE }, at)).status).toBe(200);
      const limited = await post('master:other', OPEN, { code: CODE }, at);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('письмо после старта (#133 п. 9)', () => {
  const MAIL = { host: 'smtp.example.invalid', port: 587, from: 'system@example.invalid', user: 'u', key: 'k', ca: '' };
  const master = async () => ({ email: 'master@example.invalid', language: 'uk' as const });

  it('закрыто и почта есть — одно письмо Мастеру на его языке; второй старт за то же закрытие — без письма', async () => {
    const k = new FakeKeys();
    k.current = 'closed';
    const send = vi.fn(async () => undefined);
    expect(await notifyIfPersonalClosed({ keys: k, master, mail: async () => MAIL, send })).toBe('sent');
    expect(send).toHaveBeenCalledTimes(1);
    const [, message] = send.mock.calls[0] as unknown as [unknown, { to: string; subject: string; text: string }];
    expect(message.to).toBe('master@example.invalid');
    expect(message.subject).toContain('особисте закрите');
    expect(await notifyIfPersonalClosed({ keys: k, master, mail: async () => MAIL, send })).toBe('not-needed');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('открыто, не создано, нет почты или Мастера — письма нет', async () => {
    const send = vi.fn(async () => undefined);
    for (const state of ['open', 'absent', 'foreign'] as const) {
      const k = new FakeKeys();
      k.current = state;
      expect(await notifyIfPersonalClosed({ keys: k, master, mail: async () => MAIL, send })).toBe('not-needed');
    }
    const k = new FakeKeys();
    k.current = 'closed';
    expect(await notifyIfPersonalClosed({ keys: k, master, mail: async () => null, send })).toBe('not-needed');
    expect(await notifyIfPersonalClosed({ keys: k, master: async () => null, mail: async () => MAIL, send })).toBe('not-needed');
    expect(send).not.toHaveBeenCalled();
    // Отметка не поставлена: почту подключат — письмо уйдёт при следующем старте.
    expect(k.notice).toBe(false);
  });

  it('хранилище поднимается позже сервера — ждёт; не поднялось к сроку — без письма, в логе только факт', async () => {
    const k = new FakeKeys();
    k.current = 'unavailable';
    const send = vi.fn(async () => undefined);
    setTimeout(() => {
      k.current = 'closed';
    }, 30);
    expect(await notifyIfPersonalClosed({ keys: k, master, mail: async () => MAIL, send, retryMs: 10, waitMs: 5000 })).toBe('sent');
    const never = new FakeKeys();
    never.current = 'unavailable';
    const log = vi.fn();
    expect(await notifyIfPersonalClosed({ keys: never, master, mail: async () => MAIL, send, log, retryMs: 5, waitMs: 30 })).toBe('failed');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('письмо не ушло — в логе ошибка почты, ключа почты и кода там нет', async () => {
    const k = new FakeKeys();
    k.current = 'closed';
    const log = vi.fn();
    const send = vi.fn(async (): Promise<void> => {
      throw new Error('SMTP: соединение отклонено');
    });
    expect(await notifyIfPersonalClosed({ keys: k, master, mail: async () => MAIL, send, log })).toBe('failed');
    const text = log.mock.calls.flat().join(' ');
    expect(text).toContain('соединение отклонено');
    expect(text).not.toContain(CODE);
    // Отметка снята: при следующем старте письмо пробуют снова.
    send.mockImplementation(async () => undefined);
    expect(await notifyIfPersonalClosed({ keys: k, master, mail: async () => MAIL, send, log })).toBe('sent');
  });

  it('отказ базы на Мастере, почте или отметке письма — не исключение, а failed; в логе только факт', async () => {
    const down = async (): Promise<never> => {
      throw new Error('база: соединение оборвано, пароль x');
    };
    for (const variant of ['master', 'mail', 'claim'] as const) {
      const k = new FakeKeys();
      k.current = 'closed';
      k.noticeFails = variant === 'claim';
      const log = vi.fn();
      const send = vi.fn(async () => undefined);
      const result = await notifyIfPersonalClosed({
        keys: k,
        master: variant === 'master' ? down : master,
        mail: variant === 'mail' ? down : async () => MAIL,
        send,
        log,
      });
      expect(result, variant).toBe('failed');
      expect(send, variant).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join(' '), variant).not.toContain('пароль');
    }
  });
});
