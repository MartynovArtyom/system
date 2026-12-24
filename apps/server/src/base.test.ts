// Адреса базы знаний и задание, которое достаёт текст (карточка 5.6, договор #268 7947819782). Шов подменён: права, слова
// и личное проверяются в packages/db, разбор форматов — в text-extractor.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Base, BaseCard, BaseItem, BasePage, BaseQuery, BaseResult, Files, FileResult, FileText, JobDefinition, JobQueue, TextSource } from '@system/db';
import { JOURNAL_UNAVAILABLE, PERSONAL_CLOSED } from '@system/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import { BASE_PARALLEL, createBaseRoutes, parseBaseQuery } from './base.js';
import { sealBytes } from './file-cipher.js';
import { folderFileStore, type FileStore } from './file-store.js';
import { createTextWork, extractPending, TEXT_JOB } from './file-text.js';
import { OLE_START, type Extractor } from './text-extractor.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const at = new Date('2026-12-01T10:00:00.000Z');
const OPEN: Omit<BaseItem, 'match' | 'snippet'> = {
  access: true, id: 'a', kind: 'file', type: 'file', subtype: null, title: 'Договір.pdf', author: { id: 'u', email: 'u@example.invalid' }, createdAt: at,
  categoryIds: ['c'], visibility: 'public', file: { mime: 'application/pdf', sizeBytes: 7, source: 'base-upload' },
};

describe('разбор запроса', () => {
  const q = (s: string): BaseQuery => parseBaseQuery(new URLSearchParams(s));
  it('повторяемые поля, день целиком, пустое — как не названное', () => {
    expect(q('q=&type=file&type=chat&subtype=x&author=me&limit=5&from=2026-01-01&to=2026-01-31')).toEqual({
      types: ['file', 'chat'], subtypes: ['x'], author: 'me', limit: 5, from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-02-01T00:00:00Z'),
    });
    expect(q('to=2026-01-31T10:00:00%2B02:00').to).toEqual(new Date('2026-01-31T08:00:00Z'));
  });
  it.each(['from=вчера', 'from=2026-02-30', 'to=2026-13-01', 'limit=-1', 'limit=1e3', 'q=a&q=b', 'cursor=1&cursor=2', Array(21).fill('type=file').join('&')])('%s — отказ', (s) => {
    expect(() => q(s)).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe('адреса базы', () => {
  let answer: BaseResult<BasePage>;
  let card: BaseResult<BaseCard>;
  let asked: [string, BaseQuery][];
  let text: () => Promise<FileResult<FileText>>;
  let readers: unknown[];
  let hold: (() => Promise<void>) | null;
  let saved: (personId: string) => Promise<void>;
  let server: Server;
  let url: string;
  const start = async (base?: Base): Promise<void> => {
    server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, base: createBaseRoutes({ whoAmI: stubWhoAmI, base, files, answersSaved: (id) => saved(id) }) }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const files: Pick<Files, 'text'> = {
    text: async (actor, id) => {
      readers.push([actor.id, id]);
      return text();
    },
  };
  const stop = (): Promise<void> => {
    server.closeAllConnections();
    return new Promise((r) => server.close(() => r()));
  };
  beforeEach(async () => {
    answer = { ok: true, value: { items: [], next: null, personal: 'ok' } };
    card = { ok: false, error: 'not-found' };
    asked = [];
    hold = null;
    saved = async () => undefined;
    readers = [];
    text = async () => ({ ok: false, error: 'not-found' });
    await start({
      async search(id: string, query: BaseQuery) {
        asked.push([id, query]);
        await hold?.();
        return answer;
      },
      card: async () => card,
    } as unknown as Base);
  });
  afterEach(stop);
  const get = (path: string, who = 'employee:alice', method = 'GET'): Promise<Response> => fetch(url + path, { method, headers: { cookie: `system-stub-user=${who}`, origin: url } });

  it('выдача: открытое целиком, закрытое — только название и вид, даже если шов отдал больше', async () => {
    const closed = { access: false as const, id: 'b', kind: 'file' as const, type: 'file', subtype: null, title: 'Закрите', snippet: 'тайна', author: 'x' };
    answer = { ok: true, value: { items: [{ ...OPEN, match: 'text', snippet: '…слово…' }, closed], next: '2.a', personal: 'partial' } };
    const r = await get('/api/base?q=%D0%B4&type=file');
    expect([r.status, r.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect(await r.json()).toEqual({
      items: [{ ...OPEN, createdAt: at.toISOString(), match: 'text', snippet: '…слово…' }, { access: false, id: 'b', kind: 'file', type: 'file', subtype: null, title: 'Закрите' }],
      next: '2.a',
      personal: 'partial',
    });
    expect(asked).toEqual([['alice', { q: 'д', types: ['file'], subtypes: [] }]]);
  });

  it('сообщение чата (5.11): только поля договора, вместе с вещами; type=message и курсор доходят до шва', async () => {
    const m = { access: true as const, kind: 'message' as const, chatId: 'c', messageId: 'm', title: null, role: 'agent' as const, createdAt: at, match: 'text' as const, snippet: '…слово…' };
    answer = { ok: true, value: { items: [{ ...m, text: 'всё сообщение' } as typeof m], next: '2m.m', personal: 'partial' } };
    const r = await get('/api/base?q=x&type=message&cursor=2m.m');
    expect(await r.json()).toEqual({ items: [{ ...m, createdAt: at.toISOString() }], next: '2m.m', personal: 'partial' });
    expect(asked).toEqual([['alice', { q: 'x', types: ['message'], subtypes: [], cursor: '2m.m' }]]);
  });

  it('поиск по словам ждёт записи законченных ответов этого человека (5.11); список без слов не ждёт', async () => {
    const waited: string[] = [];
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => (release = r));
    saved = (id) => {
      waited.push(id);
      return gate;
    };
    expect((await get('/api/base')).status).toBe(200);
    expect([waited, asked.length]).toEqual([[], 1]);
    const found = get('/api/base?q=x');
    await vi.waitFor(() => expect(waited).toEqual(['alice']));
    expect(asked).toHaveLength(1);
    release();
    expect((await found).status).toBe(200);
    expect(asked).toHaveLength(2);
  });

  it('карточка и отказы: 403, 404, 503 busy, 400 с полем, 401, 405, без шва 503', async () => {
    const said = async (p: Promise<Response>): Promise<unknown[]> => [(await p).status, await (await p).json()];
    card = { ok: true, value: { ...OPEN, chatId: null, text: 'truncated' } };
    expect(await said(get('/api/base/a'))).toEqual([200, { ...OPEN, createdAt: at.toISOString(), chatId: null, text: 'truncated' }]);
    card = { ok: false, error: 'forbidden' };
    expect(await said(get('/api/base/a'))).toEqual([403, { error: 'forbidden' }]);
    card = { ok: false, error: 'not-found' };
    expect(await said(get('/api/base/a'))).toEqual([404, { error: 'not-found' }]);
    expect(await said(get('/api/base/a/b'))).toEqual([404, { error: 'not-found' }]);
    answer = { ok: false, error: 'busy' };
    expect(await said(get('/api/base'))).toEqual([503, { error: 'busy' }]);
    answer = { ok: false, error: 'bad-category' };
    expect(await said(get('/api/base'))).toEqual([400, { error: 'bad-category' }]);
    answer = { ok: false, error: 'bad-request', field: 'q' };
    expect(await said(get('/api/base'))).toEqual([400, { error: 'bad-request', field: 'q' }]);
    expect(await said(get('/api/base?limit=x'))).toEqual([400, { error: 'bad-request', field: 'limit' }]);
    expect((await get('/api/base', 'nobody!')).status).toBe(401);
    expect((await get('/api/base', 'employee:alice', 'POST')).headers.get('allow')).toBe('GET');
    await stop();
    await start();
    expect(await said(get('/api/base'))).toEqual([503, { error: 'unavailable' }]);
  });

  it('текст документа: состояние и текст, отказы как у содержимого файла, заперто — 423, предел одновременных', async () => {
    const said = async (p: Promise<Response>): Promise<unknown[]> => [(await p).status, await (await p).json()];
    text = async () => ({ ok: true, value: { state: 'truncated', text: 'Договір <b>', why: null } });
    const r = await get('/api/base/a/text');
    expect([r.status, r.headers.get('cache-control'), await r.json()]).toEqual([200, 'no-store', { state: 'truncated', text: 'Договір <b>', why: null }]);
    expect(readers).toEqual([['alice', 'a']]);
    text = async () => ({ ok: true, value: { state: 'pending', text: null, why: null } });
    expect(await said(get('/api/base/a/text'))).toEqual([200, { state: 'pending', text: null, why: null }]);
    text = async () => ({ ok: true, value: { state: 'none', text: null, why: 'old-format' } });
    expect(await said(get('/api/base/a/text'))).toEqual([200, { state: 'none', text: null, why: 'old-format' }]);
    text = async () => ({ ok: false, error: 'forbidden' });
    expect(await said(get('/api/base/a/text'))).toEqual([403, { error: 'forbidden' }]);
    text = async () => ({ ok: false, error: 'not-found' });
    expect(await said(get('/api/base/a/text'))).toEqual([404, { error: 'not-found' }]);
    text = async () => Promise.reject(Object.assign(new Error('x'), { code: PERSONAL_CLOSED }));
    expect(await said(get('/api/base/a/text'))).toEqual([423, { error: 'personal-closed' }]);
    text = async () => Promise.reject(Object.assign(new Error('x'), { code: JOURNAL_UNAVAILABLE }));
    expect(await said(get('/api/base/a/text'))).toEqual([503, { error: 'journal-unavailable' }]);
    expect((await get('/api/base/a/text', 'nobody!')).status).toBe(401);
    expect((await get('/api/base/a/text', 'employee:alice', 'POST')).status).toBe(405);
    let free = (): void => undefined;
    const gate = new Promise<void>((done) => (free = done));
    readers = [];
    text = async () => {
      await gate;
      return { ok: true, value: { state: 'none', text: null, why: 'unreadable' } };
    };
    const first = Array.from({ length: BASE_PARALLEL.person }, () => get('/api/base/a/text'));
    await vi.waitFor(() => expect(readers).toHaveLength(BASE_PARALLEL.person));
    expect((await get('/api/base/a/text')).status).toBe(429);
    free();
    expect((await Promise.all(first)).map((x) => x.status)).toEqual([200, 200]);
  });

  it('пределы: одновременных у человека — два, 60 в минуту на человека; сосед не задет', async () => {
    let free = (): void => undefined;
    const gate = new Promise<void>((r) => (free = r));
    hold = () => gate;
    const first = Array.from({ length: BASE_PARALLEL.person }, () => get('/api/base'));
    await vi.waitFor(() => expect(asked).toHaveLength(BASE_PARALLEL.person));
    const third = await get('/api/base');
    expect([third.status, await third.json()]).toEqual([429, { error: 'too-many' }]);
    free();
    expect((await Promise.all(first)).map((r) => r.status)).toEqual([200, 200]);
    for (let i = 0; i < 57; i += 1) expect((await get('/api/base')).status).toBe(200);
    const over = await get('/api/base');
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await get('/api/base', 'employee:bob')).status).toBe(200);
  });

  it('ошибка базы: в логе нет слов запроса', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    hold = () => Promise.reject(Object.assign(new Error('секретное слово'), { code: 'XX000' }));
    expect((await get('/api/base?q=x')).status).toBe(500);
    expect(log.mock.calls).toEqual([['база знаний: ошибка XX000']]);
    log.mockRestore();
  });
});

describe('текст файлов заданием очереди', () => {
  let dir: string;
  let store: FileStore;
  let todo: Map<string, TextSource & { locked?: boolean }>;
  let saved: [string, string | null, boolean][];
  let abouts: Map<string, object>;
  let waiting: Set<string>;
  let sealedWith: string[];
  let base: Base;
  const extract: Extractor = async (_mime, bytes, max) => {
    const out: Uint8Array[] = [];
    for await (const c of bytes) out.push(c);
    return { text: `${Buffer.concat(out).toString()}`.slice(0, max), truncated: false, table: false };
  };
  const signal = new AbortController().signal;
  async function put(text: string | Buffer, o: { mime?: string; key?: Buffer; work?: boolean; locked?: boolean; lost?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    const bytes = typeof text === 'string' ? Buffer.from(text) : text;
    const plain = async function* (): AsyncGenerator<Uint8Array> {
      yield bytes;
    };
    if (!o.lost) await store.put(id, o.key ? sealBytes(plain(), o.key, id) : plain());
    todo.set(id, { id, mime: o.mime ?? 'text/plain', sizeBytes: bytes.length, key: o.key ?? null, sealed: o.key !== undefined && !o.work, ...(o.locked ? { locked: true } : {}) });
    return id;
  }
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'text-'));
    store = folderFileStore(dir);
    todo = new Map();
    saved = [];
    abouts = new Map();
    waiting = new Set();
    sealedWith = [];
    base = {
      hasPendingText: async () => todo.size > 0,
      async nextPendingText(after: string | null, sealed: boolean) {
        const next = [...todo.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).find((x) => (after === null || x.id > after) && (sealed || x.key === null));
        return next ? { id: next.id, source: next.locked ? ('locked' as const) : next } : null;
      },
      async pendingText(id: string) {
        return waiting.has(id) ? ('waiting' as const) : (todo.get(id) ?? ('done' as const));
      },
      async saveText(id: string, text: string | null, truncated: boolean, key: Buffer | null, about: object) {
        abouts.set(id, about);
        if (key !== null) sealedWith.push(id);
        saved.push([id, text, truncated]);
        todo.delete(id);
        return 'ready' as const;
      },
    } as unknown as Base;
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('разбирает всё, и загруженное по ходу; личный расшифрован; картинка — без текста и без процесса', async () => {
    const a = await put('один');
    const b = await put('личный', { key: randomBytes(32) });
    const png = await put('png', { mime: 'image/png' });
    let late = '';
    const slow: Extractor = async (...args) => {
      if (late === '') late = await put('поздний');
      return extract(...args);
    };
    expect(await extractPending(base, store, slow, signal)).toBe(4);
    expect(new Map(saved.map(([id, t]) => [id, t]))).toEqual(new Map([[a, 'один'], [b, 'личный'], [png, null], [late, 'поздний']]));
  });

  it('файл, названный рабочим (5.15): байты открываются его ключом, а текст пишется открытым', async () => {
    const mine = await put('личный', { key: randomBytes(32) });
    const work = await put('рабочий', { key: randomBytes(32), work: true });
    await extractPending(base, store, extract, signal);
    expect([new Map(saved.map(([id, t]) => [id, t])), sealedWith]).toEqual([new Map([[mine, 'личный'], [work, 'рабочий']]), [mine]]);
  });

  it('заперто, байты пропали или испорчены — файл остаётся неразобранным, остальные идут', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const locked = await put('x', { key: randomBytes(32), locked: true });
    const lost = await put('x', { lost: true });
    const broken = await put('шифр', { key: randomBytes(32) });
    const row = todo.get(broken);
    if (row) todo.set(broken, { ...row, key: randomBytes(32) });
    const fine = await put('целый');
    // Запертый — первый по id или нет, порядок случайный: важно, что целый разобран в любом случае.
    await extractPending(base, store, extract, signal);
    expect(saved).toEqual([[fine, 'целый', false]]);
    expect([...todo.keys()].sort()).toEqual([locked, lost, broken].sort());
    log.mockRestore();
  });

  it('старый Word и Excel: неизвестный вид отдаётся процессу, только если начинается как они; причина и признак таблицы сохраняются', async () => {
    const asked: string[] = [];
    const why: Extractor = async (mime, bytes) => {
      asked.push(mime);
      for await (const c of bytes) if (c.length === 0) break;
      return mime === 'application/zip' ? { text: 'таблица', truncated: true, table: true } : 'old-format';
    };
    const old = await put(OLE_START, { mime: 'application/octet-stream' });
    const other = await put('MZ программа', { mime: 'application/octet-stream' });
    const png = await put('png', { mime: 'image/png' });
    const sheet = await put('xlsx', { mime: 'application/zip' });
    expect(await extractPending(base, store, why, signal)).toBe(4);
    expect(asked.sort()).toEqual(['application/octet-stream', 'application/zip']);
    expect(abouts).toEqual(new Map([[old, { why: 'old-format' }], [other, { why: 'not-document' }], [png, { why: 'not-document' }], [sheet, { table: true }]]));
  });

  it('вне очереди: разбирается без задания; на проверке — ждёт kick; байты пропали — просьба снята; ошибка базы не роняет', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const jobs: string[] = [];
    const work = createTextWork({ define: () => undefined, enqueue: async (name: string) => String(jobs.push(name)) } as unknown as JobQueue, base, store, extract);
    const a = await put('первый');
    const b = await put('второй');
    const lost = await put('x', { lost: true });
    waiting.add(b);
    work.want([a, b, lost, randomUUID()]);
    work.want([a]);
    await vi.waitFor(() => expect(saved).toEqual([[a, 'первый', false]]));
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(jobs).toEqual([]);
    waiting.delete(b);
    work.kick();
    await vi.waitFor(() => expect(saved).toHaveLength(2));
    expect(saved[1]).toEqual([b, 'второй', false]);
    expect(log).toHaveBeenCalledTimes(1);
    const c = await put('третий');
    base.pendingText = () => Promise.reject(new Error('база'));
    work.want([c]);
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
    expect(todo.has(c)).toBe(true);
    log.mockRestore();
  });

  it('вне очереди: срочный разбор один за раз, и просьба во время разбора не теряется', async () => {
    let [now, most] = [0, 0];
    const slow: Extractor = async (...args) => {
      now += 1;
      most = Math.max(most, now);
      await new Promise((r) => setTimeout(r, 20));
      now -= 1;
      return extract(...args);
    };
    const work = createTextWork({ define: () => undefined, enqueue: async () => 'x' } as unknown as JobQueue, base, store, slow);
    const ids = await Promise.all(['1', '2', '3'].map((t) => put(t)));
    work.want(ids.slice(0, 2));
    await vi.waitFor(() => expect(most).toBe(1));
    work.want(ids.slice(2));
    await vi.waitFor(() => expect(saved).toHaveLength(3));
    expect(most).toBe(1);
  });

  it('остановка сервера прерывает; сбой запуска — исключение, задание повторится', async () => {
    await put('x');
    const stopped = new AbortController();
    stopped.abort();
    await expect(extractPending(base, store, extract, stopped.signal)).rejects.toThrow();
    await expect(extractPending(base, store, () => Promise.reject(new Error('нет процесса')), signal)).rejects.toThrow('нет процесса');
    expect(saved).toEqual([]);
  });

  it('пачка загрузок — одно задание; после его начала — следующее; нечего разбирать — ни одного', async () => {
    const put1: string[] = [];
    let handler: JobDefinition['handler'] | null = null;
    const queue = {
      define: (d: JobDefinition) => (handler = d.handler),
      enqueue: async (name: string) => put1.push(name).toString(),
    } as unknown as JobQueue;
    const work = createTextWork(queue, base, store, extract);
    await work.catchUp();
    expect(put1).toEqual([]);
    await put('x');
    work.kick();
    work.kick();
    await work.catchUp();
    expect(put1).toEqual([TEXT_JOB]);
    await (handler as unknown as (run: { signal: AbortSignal }) => Promise<void>)({ signal });
    expect(saved).toHaveLength(1);
    work.kick();
    expect(put1).toEqual([TEXT_JOB, TEXT_JOB]);
  });
});
