// Уведомления и непрочитанное (карточка 4.2, #247; Т14.01–Т14.04, Т04.25). Сервер 4.1 подменён по договору #245
// (7944319771, решение 7944334934): уведомления, счётчики, отметка прочитанного и чаты держатся в одной подделке,
// поэтому «открытое гаснет везде» проверяется по-настоящему. Остальное — сервер с заглушкой входа и собранный экран.
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import type { ChatMessage, SystemEvent } from './api';
import type { Lang } from './i18n';
import { answerKey, capped, eventLink, eventText, fill } from './notification-text';

describe('уведомления: тексты', () => {
  const both = (e: SystemEvent): string[] => (['en', 'uk'] as Lang[]).map((l) => eventText(e, l));
  const conn = { connectionId: 'c', name: 'Work', provider: 'anthropic' };
  const olga = { id: 'p', email: 'olga@example.com' };
  const events: [string, SystemEvent, string[]][] = [
    ['доступ выдан', { code: 'llm-access.granted', params: { ...conn, from: olga } }, ['Work', 'olga@example.com', 'Anthropic']],
    ['доступ снят', { code: 'llm-access.revoked', params: { ...conn, from: olga, cause: 'revoked' } }, ['Work', 'olga@example.com']],
    ['подключение удалено', { code: 'llm-access.revoked', params: { ...conn, from: olga, cause: 'connection-deleted' } }, ['Work', 'olga@example.com']],
    ...['bad-key', 'no-funds', 'provider-unavailable'].map((reason): [string, SystemEvent, string[]] => [
      reason,
      { code: 'llm-key.unavailable', params: { ...conn, person: olga, reason } },
      ['Work', 'olga@example.com'],
    ]),
    ...['person', 'connection'].map((scope): [string, SystemEvent, string[]] => [
      `лимит ${scope}`,
      { code: 'llm-limit.reached', params: { ...conn, person: olga, scope, amount: 1_500_000, period: 'day', resetsAt: '2026-12-23T00:00:00.000Z' } },
      ['Work', '$1.50', 'UTC'],
    ]),
    ...['password', 'code', 'address', 'recovery'].map((kind): [string, SystemEvent, string[]] => [
      `вход ${kind}`,
      { code: 'security.sign-in-limit', params: { kind, email: 'who@example.com' } },
      ['who@example.com'],
    ]),
    ...['revoked', 'recovered'].map((cause): [string, SystemEvent, string[]] => [cause, { code: 'security.recovery-code', params: { cause } }, []]),
    ['чат уведомлений', { code: 'chat.notifications-only', params: {} }, []],
  ];

  it.each(events)('%s: своя фраза на обоих языках, без кода и незаполненных мест', (_, event, words) => {
    const [en, uk] = both(event);
    expect(en).not.toBe(uk);
    for (const text of [en, uk]) {
      expect(text).not.toMatch(/[{}]|undefined|null|—/);
      expect(text).not.toContain(event.code);
      for (const w of words) expect(text).toContain(w);
    }
  });

  it('подбор входа назван «слишком много попыток», а не «неудачными» (решение 7944334934 п. 4)', () => {
    for (const kind of ['password', 'code', 'address', 'recovery']) {
      const [en, uk] = both({ code: 'security.sign-in-limit', params: { kind, email: null } });
      expect(en).toMatch(/Too many/);
      expect(uk).toMatch(/Забагато спроб/);
      expect(`${en} ${uk}`).not.toMatch(/failed|unsuccessful|невдал|null/i);
    }
  });

  it('незнакомый код, вид или причина — общий текст с кодом', () => {
    for (const e of [
      { code: 'something.new', params: { a: 1 } },
      { code: 'llm-key.unavailable', params: { reason: 'new-reason' } },
      { code: 'security.sign-in-limit', params: { kind: 'new-kind', email: null } },
      { code: 'security.recovery-code', params: {} },
    ])
      for (const text of both(e)) expect(text).toContain(e.code);
  });

  it('скобки в названии подключения не подставляются второй раз', () => {
    expect(eventText({ code: 'llm-access.granted', params: { name: '{person}', provider: 'openai', from: olga } }, 'en')).toContain('“{person}”');
    expect(fill('en', 'notificationsSystemNew', { n: '3' })).toBe('System: 3 new');
  });

  it('переход к делу: модели и журнал, у прочих нет', () => {
    expect(eventLink('llm-access.granted', true)?.to).toBe('/cabinet/settings/models');
    expect(eventLink('security.recovery-code', true)?.to).toBe('/system/journal');
    // Уведомления безопасности получает и роль с опцией (5.8), а журнал открыт только Мастеру: ей ссылки нет.
    expect(eventLink('security.recovery-code', false)).toBeNull();
    expect(eventLink('llm-access.granted', false)?.to).toBe('/cabinet/settings/models');
    expect(eventLink('chat.notifications-only', true)).toBeNull();
    expect(eventLink('something.new', true)).toBeNull();
  });

  it('файл закрыт проверкой (5.8): обычный — с именем, личный — без имени даже если оно пришло; незнакомая угроза — общей фразой', () => {
    const params = { personId: 'p1', email: 'anna@example.com', at: '2026-12-22T10:00:00.000Z', threat: 'macro', mime: 'application/pdf', sizeBytes: 1_572_864, personal: false, name: 'звіт.pdf', chatId: 'c1' };
    for (const text of both({ code: 'security.file-blocked', params })) {
      expect(text).toContain('звіт.pdf');
      expect(text).toContain('anna@example.com');
      expect(text).toMatch(/1[.,]5 (MB|МБ)/);
      expect(text).toMatch(/macros|макросами/);
      expect(text).not.toMatch(/[{}]|undefined|—/);
    }
    for (const text of both({ code: 'security.file-blocked', params: { ...params, personal: true } })) {
      expect(text).not.toContain('звіт.pdf');
      expect(text).toMatch(/personal|особисте/);
    }
    for (const text of both({ code: 'security.file-blocked', params: { ...params, name: undefined, threat: 'worm' } })) {
      expect(text).toMatch(/a dangerous file|небезпечний файл/);
      expect(text).not.toMatch(/worm|[{}]/);
    }
  });

  it('проверка загрузок не работает (5.8): своя фраза у check и signatures, незнакомая причина — общая', () => {
    const at = (reason: string): string[] => both({ code: 'security.check-unavailable', params: { reason, since: '2026-12-22T10:00:00.000Z' } });
    expect(new Set([at('check')[0], at('signatures')[0], at('other')[0]]).size).toBe(3);
    for (const text of [...at('check'), ...at('signatures'), ...at('other')]) expect(text).not.toMatch(/[{}]|—|other/);
  });

  it('число до 99, дальше «99+»; строка ответа по коду', () => {
    expect([capped(1), capped(99), capped(100)]).toEqual(['1', '99', '99+']);
    expect(answerKey('answer.ready')).not.toBe(answerKey('answer.failed'));
    expect(answerKey('answer.new')).toBe('notificationAnswerOther');
  });
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-notifications-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler(SHA, async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

interface FakeChat {
  id: string;
  title: string | null;
  system: 'notifications' | null;
  /** Прочитано до этого сообщения включительно. */
  readSeq: number;
  messages: ChatMessage[];
}
interface FakeNote {
  id: string;
  kind: 'answer' | 'system';
  code: string;
  params: Record<string, unknown>;
  chat: FakeChat;
  seq: number;
  messageId: string;
  createdAt: string;
  read: boolean;
}
type Fail = 'counters' | 'list' | 'read-all' | 'read' | 'chats';

/** Сервер 4.1 в памяти: один человек, его чаты, чат уведомлений и сами уведомления. */
class FakeSystem {
  seq = 0;
  chats: FakeChat[] = [];
  notes: FakeNote[] = [];
  system = this.make(null, 'notifications');
  fail = new Set<Fail>();
  pageSize = 50;
  titlesLocked = false;
  requests: { method: string; path: string; search: URLSearchParams; body: Record<string, unknown> | null }[] = [];
  /** Ответ, который пишется: ждёт finish() или обрыва запроса. */
  pending: { chat: FakeChat; message: ChatMessage; done: Promise<void>; finish: () => void } | null = null;

  private make(title: string | null, system: 'notifications' | null): FakeChat {
    const id = `${system ? 'e' : 'c'}0000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`;
    return { id, title, system, readSeq: 0, messages: [] };
  }
  chat(title: string | null): FakeChat {
    const c = this.make(title, null);
    this.chats.unshift(c);
    return c;
  }
  message(chat: FakeChat, role: ChatMessage['role'], text: string, extra: Partial<ChatMessage> = {}): ChatMessage {
    const seq = ++this.seq;
    const m: ChatMessage = {
      id: `d0000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      seq,
      role,
      status: 'done',
      errorReason: null,
      parts: text ? [{ type: 'text', text }] : [],
      position: text.length,
      provider: null,
      model: null,
      event: null,
      createdAt: new Date(Date.UTC(2026, 11, 22, 8, 0, seq)).toISOString(),
      ...extra,
    };
    chat.messages.push(m);
    return m;
  }
  private note(kind: FakeNote['kind'], code: string, params: Record<string, unknown>, chat: FakeChat, m: ChatMessage): FakeNote {
    const n: FakeNote = { id: `b0000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`, kind, code, params, chat, seq: m.seq, messageId: m.id, createdAt: m.createdAt, read: false };
    this.notes.unshift(n);
    return n;
  }
  /** Агент ответил, пока человек не смотрел. */
  answer(chat: FakeChat, code = 'answer.ready'): FakeNote {
    return this.note('answer', code, {}, chat, this.message(chat, 'agent', `Answer in ${chat.title ?? 'chat'}`, code === 'answer.failed' ? { status: 'error', errorReason: 'other' } : {}));
  }
  event(code: string, params: Record<string, unknown>): FakeNote {
    return this.note('system', code, params, this.system, this.message(this.system, 'system', '', { event: { code, params } }));
  }
  /** Ответ ещё пишется. */
  start(chat: FakeChat): void {
    let finish = (): void => undefined;
    const message = this.message(chat, 'agent', 'Half', { status: 'streaming' });
    const done = new Promise<void>((r) => {
      finish = () => {
        message.status = 'done';
        message.parts = [{ type: 'text', text: 'Half and the rest' }];
        message.position = 17;
        r();
      };
    });
    this.pending = { chat, message, done, finish: () => finish() };
  }

  counters(): { answers: number; system: number } {
    const n = (kind: FakeNote['kind']): number => Math.min(100, this.notes.filter((x) => x.kind === kind && !x.read).length);
    return { answers: n('answer'), system: n('system') };
  }
  unread(c: FakeChat): number {
    return Math.min(100, c.messages.filter((m) => m.role !== 'person' && m.status !== 'streaming' && m.seq > c.readSeq).length);
  }
  private chatJson(c: FakeChat): Record<string, unknown> {
    return {
      id: c.id,
      agentId: 'agent-1',
      title: this.titlesLocked ? null : c.title,
      personal: true,
      createdAt: '2026-12-22T08:00:00.000Z',
      lastMessageAt: null,
      runningMessageId: c.messages.find((m) => m.status === 'streaming')?.id ?? null,
      connectionId: null,
      model: null,
      connectionMissing: false,
      modelSource: 'default',
      unread: this.unread(c),
      system: c.system,
    };
  }

  async attach(context: BrowserContext): Promise<void> {
    await context.route(/\/api\/(chats|notifications|agents|me\/llm-connections)(\/[^?]*)?(\?.*)?$/, (route) => this.handle(route).catch(() => undefined));
  }
  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.slice('/api'.length);
    const method = req.method();
    const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
    this.requests.push({ method, path, search: url.searchParams, body });
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    const broken = (): Promise<void> => json(503, { error: 'unavailable' });

    if (path === '/me/llm-connections') return json(200, { store: 'open', connections: [] });
    if (path === '/agents') return json(200, { agents: [], notifications: { agent: this.agentJson(), chatId: this.system.id } });
    if (path.startsWith('/agents/')) return json(200, { agent: { ...this.agentJson(), prompt: null } });

    if (path === '/notifications/counters') return this.fail.has('counters') ? broken() : json(200, this.counters());
    if (path === '/notifications/read-all') {
      if (this.fail.has('read-all')) return broken();
      for (const n of this.notes) this.readTo(n.chat, n.seq);
      return json(200, { counters: this.counters() });
    }
    if (path === '/notifications') {
      if (this.fail.has('list')) return broken();
      const all = this.notes.filter((n) => n.kind === url.searchParams.get('kind') && (url.searchParams.get('unread') !== '1' || !n.read));
      const from = Number(url.searchParams.get('cursor') ?? '0');
      const page = all.slice(from, from + this.pageSize);
      return json(200, {
        notifications: page.map((n) => ({
          id: n.id,
          kind: n.kind,
          code: n.code,
          params: n.params,
          chat: { id: n.chat.id, title: this.titlesLocked ? null : n.chat.title, titleHidden: this.titlesLocked, system: n.chat.system !== null },
          messageId: n.messageId,
          createdAt: n.createdAt,
          read: n.read,
        })),
        nextCursor: from + this.pageSize < all.length ? String(from + this.pageSize) : null,
      });
    }

    if (path === '/chats') {
      if (this.fail.has('chats')) return broken();
      const from = Number(url.searchParams.get('cursor') ?? '0');
      return json(200, {
        chats: this.chats.slice(from, from + this.pageSize).map((c) => this.chatJson(c)),
        nextCursor: from + this.pageSize < this.chats.length ? String(from + this.pageSize) : null,
        titlesLocked: this.titlesLocked,
        ...(from === 0 ? { notifications: { chat: this.chatJson(this.system) } } : {}),
      });
    }
    const [, , chatId, what, messageId] = path.split('/');
    const chat = [...this.chats, this.system].find((c) => c.id === chatId);
    if (!chat) return json(404, { error: 'not-found' });
    if (!what) return json(200, { chat: this.chatJson(chat) });
    if (what === 'read') {
      if (this.fail.has('read')) return broken();
      this.readTo(chat, chat.messages.find((m) => m.id === body?.['messageId'])?.seq ?? 0);
      return json(200, { unread: this.unread(chat), counters: this.counters() });
    }
    if (messageId) {
      await Promise.race([this.pending?.done, new Promise((r) => setTimeout(r, 2_000))]);
      const m = chat.messages.find((x) => x.id === messageId);
      if (!m) return json(404, { error: 'not-found' });
      return json(200, { position: m.position, text: m.parts.map((p) => p.text).join(''), status: m.status, errorReason: null, provider: null, model: null, reset: true });
    }
    if (method === 'POST') {
      const person = this.message(chat, 'person', String(body?.['text']));
      const agent = this.message(chat, 'agent', '', { event: { code: 'chat.notifications-only', params: {} } });
      return json(202, { person: { id: person.id, seq: person.seq }, agent: { id: agent.id, seq: agent.seq, status: 'done', errorReason: null, provider: null, model: null, event: agent.event } });
    }
    const after = url.searchParams.get('after');
    const around = url.searchParams.get('around');
    const list = after === null ? chat.messages : chat.messages.filter((m) => m.seq > Number(after)).slice(0, Number(url.searchParams.get('limit') ?? '50'));
    if (around !== null && !list.some((m) => m.id === around)) return json(404, { error: 'not-found' });
    return json(200, { messages: [...list].reverse(), nextBefore: null, nextAfter: null, ...(around ? { focus: around } : {}) });
  }
  private readTo(chat: FakeChat, seq: number): void {
    chat.readSeq = Math.max(chat.readSeq, seq);
    for (const n of this.notes) if (n.chat === chat && n.seq <= chat.readSeq) n.read = true;
  }
  private agentJson(): Record<string, unknown> {
    return { id: 'agent-n', name: 'notifications', isDefault: false, connectionId: null, model: null, connectionMissing: false, hasPrompt: false, system: 'notifications' };
  }
  reads(): (string | undefined)[] {
    return this.requests.filter((r) => r.path.endsWith('/read')).map((r) => r.body?.['messageId'] as string | undefined);
  }
}

const PHONE = { width: 390, height: 844 };

async function visit(
  sys: FakeSystem,
  path: string,
  run: (page: Page, context: BrowserContext) => Promise<void>,
  viewport = { width: 1280, height: 900 },
): Promise<void> {
  const context = await browser.newContext({ viewport });
  try {
    await context.addCookies([{ name: 'system-stub-user', value: `master:n${Math.random().toString(36).slice(2, 8)}`, url: base }]);
    await sys.attach(context);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + path);
    await page.locator('main').waitFor();
    await run(page, context);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}

/** Скрыть или вернуть вкладку: Chromium без окна сам видимость не меняет. */
const setVisible = (page: Page, visible: boolean): Promise<void> =>
  page.evaluate((v) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (v ? 'visible' : 'hidden') });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);

const count = (page: Page, n: number, id = 'nav-notifications'): Promise<void> => page.locator(`[data-testid="${id}"][data-count="${n}"]`).waitFor();
const noHScroll = (page: Page): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

describe('центр уведомлений (Э22; Т14.02, Т14.03)', () => {
  it('кнопка с числом, список ответов; клик открывает чат на сообщении, и отметки гаснут везде', async () => {
    const sys = new FakeSystem();
    const quiet = sys.chat('Quiet');
    const sales = sys.chat('Sales');
    const note = sys.answer(sales);
    sys.event('llm-access.granted', { name: 'Work', provider: 'openai', from: { id: 'p', email: 'olga@example.com' } });
    await visit(sys, '/home', async (page) => {
      await count(page, 2);
      expect(await page.getByTestId('nav-notifications').getByTestId('notifications-count').innerText()).toBe('2');
      // На плитке кабинета — только ответы (#247 7944389002 п. 4).
      expect(await page.getByTestId('tile-unread').getAttribute('data-count')).toBe('1');
      expect(await page.getByTestId('nav-notifications').getAttribute('aria-expanded')).toBe('false');

      await page.getByTestId('nav-notifications').click();
      const row = page.getByTestId('notification');
      await row.waitFor();
      expect(await row.count()).toBe(1);
      expect(await page.getByTestId('nav-notifications').getAttribute('aria-expanded')).toBe('true');
      for (const [k, v] of [['data-id', note.id], ['data-code', 'answer.ready'], ['data-read', 'false'], ['data-chat', sales.id], ['data-message', note.messageId]] as const)
        expect(await row.getAttribute(k), k).toBe(v);
      expect(await row.getByTestId('notification-chat').innerText()).toBe('Sales');
      expect(await page.getByTestId('notifications-system').getAttribute('data-count')).toBe('1');

      await row.click();
      await page.locator(`[data-testid="chat-message"][data-id="${note.messageId}"][data-focus="true"]`).waitFor();
      expect(await page.getByTestId('notifications-panel').count()).toBe(0);
      await count(page, 1);
      expect(sys.reads()).toEqual([note.messageId]);
      await page.locator(`[data-testid="comp-chat"][data-id="${sales.id}"][data-unread="0"]`).waitFor();
      expect(await page.locator(`[data-testid="comp-chat"][data-id="${quiet.id}"]`).getAttribute('data-unread')).toBe('0');
      expect(await page.getByTestId('comp-chat-unread').count()).toBe(0);

      await page.goto(`${base}/cabinet/desk`);
      await page.getByTestId('desk-empty').waitFor();
      await page.goto(`${base}/home`);
      await count(page, 1);
      expect(await page.getByTestId('tile-unread').count()).toBe(0);
    });
  });

  it('другое сообщение того же чата из центра — переписка открывается вокруг него; отправка сообщения её не перезапускает', async () => {
    const sys = new FakeSystem();
    const chat = sys.chat('Sales');
    const first = sys.answer(chat);
    const second = sys.answer(chat);
    await visit(sys, `/cabinet/comp/chats/${chat.id}?message=${first.messageId}`, async (page) => {
      const focused = (id: string): Promise<void> => page.locator(`[data-testid="chat-message"][data-id="${id}"][data-focus="true"]`).waitFor();
      await focused(first.messageId);
      await page.getByTestId('nav-notifications').click();
      await page.locator(`[data-testid="notification"][data-id="${second.id}"]`).click();
      await focused(second.messageId);
      expect(await page.locator('[data-focus="true"]').count()).toBe(1);
      const opened = sys.requests.filter((r) => r.path === `/chats/${chat.id}`).length;
      await page.getByTestId('chat-input').fill('Hello');
      await page.getByTestId('chat-send').click();
      await page.locator('[data-testid="chat-message"][data-role="person"]').waitFor();
      expect(new URL(page.url()).search).toBe('');
      expect(sys.requests.filter((r) => r.path === `/chats/${chat.id}`).length).toBe(opened);
    });
  });

  it('фильтр, «Показать ещё», «Отметить всё», пусто; закрыть кнопкой, Esc и переходом', async () => {
    const sys = new FakeSystem();
    sys.pageSize = 2;
    const chat = sys.chat('Sales');
    for (let i = 0; i < 5; i++) sys.answer(chat, i === 4 ? 'answer.failed' : 'answer.ready');
    const last = sys.notes[4] as FakeNote;
    last.read = true;
    sys.event('security.recovery-code', { cause: 'revoked' });
    await visit(sys, '/cabinet', async (page) => {
      await count(page, 5);
      await page.getByTestId('nav-notifications').click();
      const rows = page.getByTestId('notification');
      const shown = (n: number): Promise<void> => expect.poll(() => rows.count()).toBe(n);
      await shown(2);
      expect(await rows.first().getAttribute('data-code')).toBe('answer.failed');
      await page.getByTestId('notifications-more').click();
      await shown(4);
      await page.getByTestId('notifications-more').click();
      await shown(5);
      expect(await page.getByTestId('notifications-more').count()).toBe(0);

      expect(await page.getByTestId('notifications-filter-all').getAttribute('aria-pressed')).toBe('true');
      await page.getByTestId('notifications-filter-unread').click();
      await shown(2);
      await page.getByTestId('notifications-more').click();
      await shown(4);

      sys.fail.add('read-all');
      await page.getByTestId('notifications-read-all').click();
      await page.getByTestId('notifications-action-error').waitFor();
      await count(page, 5);
      sys.fail.clear();
      await page.getByTestId('notifications-read-all').click();
      await page.locator('[data-testid="notifications-empty"][data-filter="unread"]').waitFor();
      await count(page, 0);
      expect(await page.getByTestId('notifications-count').count()).toBe(0);
      expect(await page.getByTestId('notifications-read-all').count()).toBe(0);
      expect(await page.getByTestId('notifications-action-error').count()).toBe(0);
      expect(await page.getByTestId('notifications-system').getAttribute('data-count')).toBe('0');
      await page.getByTestId('notifications-filter-all').click();
      await shown(2);

      const panel = page.getByTestId('notifications-panel');
      await page.getByTestId('notifications-close').click();
      expect(await panel.count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('nav-notifications');
      await page.getByTestId('nav-notifications').click();
      await panel.waitFor();
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
      await page.getByTestId('nav-notifications').click();
      await page.getByTestId('cabinet-comp').click();
      await page.getByTestId('screen-comp').waitFor();
      expect(await panel.count()).toBe(0);
    });
  });

  it('список не прочитался — ошибка и «Ещё раз»; счётчики не прочитались — прежнее число; «99+»', async () => {
    const sys = new FakeSystem();
    const chat = sys.chat('Sales');
    for (let i = 0; i < 120; i++) sys.answer(chat);
    sys.fail.add('list');
    await visit(sys, '/home', async (page) => {
      await count(page, 100);
      expect(await page.getByTestId('nav-notifications').getByTestId('notifications-count').innerText()).toBe('99+');
      await page.getByTestId('nav-notifications').click();
      await page.getByTestId('notifications-error').waitFor();
      expect(await page.getByTestId('notifications-empty').count()).toBe(0);
      sys.fail.clear();
      sys.fail.add('counters');
      await page.getByTestId('notifications-retry').click();
      await page.getByTestId('notification').first().waitFor();
      expect(await page.getByTestId('notifications-error').count()).toBe(0);
      await page.getByTestId('tile-cabinet').click();
      await page.getByTestId('cabinet').waitFor();
      await count(page, 100);
      expect(await page.getByTestId('comp-chat-unread').count()).toBe(0);
      await page.getByTestId('cabinet-comp').click();
      await expect.poll(() => page.getByTestId('comp-chat-unread').allInnerTexts()).toEqual(['99+']);
    });
  });

  it('личное заперто — вместо названия «Название закрыто»; ничего не было — пусто', async () => {
    const sys = new FakeSystem();
    await visit(sys, '/home', async (page) => {
      await page.getByTestId('nav-notifications').click();
      await page.locator('[data-testid="notifications-empty"][data-filter="all"]').waitFor();
      expect(await page.getByTestId('notifications-read-all').count()).toBe(0);
      expect(await page.getByTestId('tile-unread').count()).toBe(0);
      sys.titlesLocked = true;
      sys.answer(sys.chat('Secret'));
      await page.reload();
      await page.getByTestId('nav-notifications').click();
      expect(await page.getByTestId('notification-chat').innerText()).toMatch(/The name is locked|Назву закрито/);
      expect(await page.locator('body').innerText()).not.toContain('Secret');
    });
  });

  it('число само обновляется раз в 15 с, пока вкладка видна; скрытая не спрашивает', async () => {
    const sys = new FakeSystem();
    const chat = sys.chat('Sales');
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:poll', url: base }]);
      await sys.attach(context);
      const page = await context.newPage();
      await page.clock.install();
      await page.goto(`${base}/cabinet/desk`);
      await page.getByTestId('desk-empty').waitFor();
      await count(page, 0);
      sys.answer(chat);
      await page.clock.runFor(15_500);
      await count(page, 1);
      // Стол перечитал себя сам, вместе со счётчиком.
      await page.getByTestId('desk-card').waitFor();
      await setVisible(page, false);
      const asked = (): number => sys.requests.filter((r) => r.path === '/notifications/counters').length;
      const before = asked();
      sys.answer(chat);
      await page.clock.runFor(60_000);
      expect(asked()).toBe(before);
      await setVisible(page, true);
      await count(page, 2);
    } finally {
      await context.close();
    }
  });
});

describe('стол (Э21; Т04.25, Т14.03)', () => {
  it('только непрочитанные ответы; клик открывает чат на сообщении, после этого стол пуст', async () => {
    const sys = new FakeSystem();
    const note = sys.answer(sys.chat('Sales'));
    sys.answer(sys.chat('Old')).read = true;
    sys.event('security.recovery-code', { cause: 'revoked' });
    await visit(sys, '/cabinet', async (page) => {
      await expect.poll(() => page.getByTestId('cabinet-desk').innerText()).toMatch(/: 1$/);
      await page.getByTestId('cabinet-desk').click();
      await page.getByTestId('screen-desk').waitFor();
      const card = page.getByTestId('desk-card');
      await card.waitFor();
      expect(await card.count()).toBe(1);
      expect(await card.getAttribute('data-id')).toBe(note.id);
      await card.click();
      await page.locator(`[data-testid="chat-message"][data-id="${note.messageId}"][data-focus="true"]`).waitFor();
      await count(page, 1);
      await page.goBack();
      await page.getByTestId('desk-empty').waitFor();
      await page.goto(`${base}/cabinet`);
      expect(await page.getByTestId('cabinet-desk').innerText()).toMatch(/Nothing new|Нового немає/);
    });
  });

  it('ошибка с повтором и «Показать ещё»', async () => {
    const sys = new FakeSystem();
    sys.pageSize = 1;
    const chat = sys.chat('Sales');
    sys.answer(chat);
    sys.answer(chat);
    sys.fail.add('list');
    await visit(sys, '/cabinet/desk', async (page) => {
      await page.getByTestId('desk-error').waitFor();
      sys.fail.clear();
      await page.getByTestId('desk-retry').click();
      await page.getByTestId('desk-more').click();
      await expect.poll(() => page.getByTestId('desk-card').count()).toBe(2);
      expect(await page.getByTestId('desk-more').count()).toBe(0);
    });
  });
});

describe('непрочитанное в «Комп» и чате (Т14.01)', () => {
  it('отметка только у чата с новым; открыл — отметка и уведомление гаснут; показанные страницы списка не сворачиваются', async () => {
    const sys = new FakeSystem();
    sys.pageSize = 2;
    const chats = ['A', 'B', 'C', 'D'].map((t) => sys.chat(t));
    const a = chats[0] as FakeChat;
    sys.answer(a);
    await visit(sys, '/cabinet/comp', async (page) => {
      await page.getByTestId('comp-chats-more').click();
      const row = page.locator(`[data-testid="comp-chat"][data-id="${a.id}"]`);
      await row.waitFor();
      expect(await row.getAttribute('data-unread')).toBe('1');
      expect(await row.getByTestId('comp-chat-unread').innerText()).toBe('1');
      expect(await page.getByTestId('comp-chat-unread').count()).toBe(1);
      // Счётчики изменились — список перечитан, но остался развёрнутым.
      sys.answer(chats[1] as FakeChat);
      await setVisible(page, false);
      await setVisible(page, true);
      await expect.poll(() => page.getByTestId('comp-chat-unread').count()).toBe(2);
      expect(await page.getByTestId('comp-chat').count()).toBe(4);
      await row.click();
      await page.getByTestId('chat-page').waitFor();
      await count(page, 1);
    });
  });

  it('скрытая вкладка: чат не считается прочитанным, «что нового» идёт с away=1; вернулся — прочитано', async () => {
    const sys = new FakeSystem();
    const chat = sys.chat('Sales');
    sys.start(chat);
    const pending = sys.pending;
    await visit(sys, `/cabinet/comp/chats/${chat.id}`, async (page) => {
      const updates = (): (string | null)[] => sys.requests.filter((r) => r.path.endsWith('/updates')).map((r) => r.search.get('away'));
      await expect.poll(() => updates().at(0)).toBe(null);
      expect(updates().length).toBeGreaterThan(0);
      await setVisible(page, false);
      await expect.poll(() => updates().at(-1)).toBe('1');
      pending?.finish();
      await page.locator('[data-testid="chat-message"][data-status="done"]').waitFor();
      expect(await page.getByTestId('chat-message-text').innerText()).toBe('Half and the rest');
      expect(sys.reads()).toEqual([]);
      // Отметка не записалась — чат работает; следующий повод её повторяет.
      sys.fail.add('read');
      await setVisible(page, true);
      await expect.poll(() => sys.reads().length).toBe(1);
      sys.fail.clear();
      await setVisible(page, false);
      await setVisible(page, true);
      await expect.poll(() => sys.reads().length).toBe(2);
      expect(sys.reads().at(-1)).toBe(pending?.message.id);
      expect(await page.getByTestId('chat-send-error').count()).toBe(0);
    });
  });
});

describe('чат уведомлений (Э70; Т14.04)', () => {
  it('строка над списком чатов; события словами на языке человека, переход к делу; модели нет; ответ без модели', async () => {
    const sys = new FakeSystem();
    sys.chat('Sales');
    await visit(sys, '/cabinet/comp', async (page) => {
      const row = page.getByTestId('comp-notifications');
      await row.waitFor();
      expect(await row.getAttribute('data-id')).toBe(sys.system.id);
      expect(await row.getAttribute('data-unread')).toBe('0');
      expect(await page.getByTestId('comp-chat').count()).toBe(1);
      await row.click();
      await page.locator('[data-testid="chat-page"][data-system="notifications"]').waitFor();
      await page.getByTestId('chat-notifications-empty').waitFor();
      expect(await page.locator('h1').innerText()).toMatch(/^(Notifications|Сповіщення)$/);
      expect(await page.getByTestId('chat-model').count()).toBe(0);

      // События приходят в открытый чат сами и сразу прочитаны: человек на них смотрит.
      sys.event('llm-access.granted', { connectionId: 'c', name: 'Work', provider: 'openai', from: { id: 'p', email: 'olga@example.com' } });
      sys.event('security.sign-in-limit', { kind: 'password', email: null });
      sys.event('brand.new', {});
      await setVisible(page, false);
      await setVisible(page, true);
      const events = page.getByTestId('chat-event');
      await expect.poll(() => events.count()).toBe(3);
      expect(await events.evaluateAll((els) => els.map((e) => e.getAttribute('data-code')))).toEqual(['llm-access.granted', 'security.sign-in-limit', 'brand.new']);
      expect(await page.locator('[data-testid="chat-message"][data-role="system"]').count()).toBe(3);
      expect(await events.first().innerText()).toContain('olga@example.com');
      expect(await page.getByTestId('chat-event-link').evaluateAll((els) => els.map((e) => e.getAttribute('href')))).toEqual(['/cabinet/settings/models', '/system/journal']);
      await count(page, 0);

      await page.getByTestId('chat-input').fill('Why?');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => events.count()).toBe(4);
      expect(await events.last().getAttribute('data-code')).toBe('chat.notifications-only');
      expect(await page.getByTestId('chat-message').count()).toBe(5);
      expect(sys.requests.some((r) => r.path.endsWith('/updates'))).toBe(false);
      await page.getByTestId('chat-event-link').first().click();
      await page.waitForURL('**/cabinet/settings/models');
    });
  });

  it('системные события в центре — одной строкой со ссылкой на чат, в списке и на столе их нет', async () => {
    const sys = new FakeSystem();
    sys.event('llm-access.revoked', { name: 'Work', provider: 'openai', from: { id: 'p', email: 'olga@example.com' }, cause: 'revoked' });
    await visit(sys, '/cabinet/desk', async (page) => {
      await page.getByTestId('desk-empty').waitFor();
      await count(page, 1);
      await page.getByTestId('nav-notifications').click();
      await page.getByTestId('notifications-empty').waitFor();
      const row = page.locator(`[data-testid="notifications-system"][data-count="1"][href$="${sys.system.id}"]`);
      await row.click();
      await page.getByTestId('chat-event').waitFor();
      await count(page, 0);
    });
  });

  it('страница агента уведомлений: пояснение и ссылка на чат, править нечего', async () => {
    const sys = new FakeSystem();
    await visit(sys, '/cabinet/comp/agents/agent-n', async (page) => {
      await page.getByTestId('agent-system').waitFor();
      expect(await page.locator('main input, main textarea, main select').count()).toBe(0);
      await page.locator(`[data-testid="agent-system-chat"][href$="${sys.system.id}"]`).click();
      await page.getByTestId('chat-notifications-empty').waitFor();
    });
  });
});

describe('телефон и планшет (Э99)', () => {
  it.each([PHONE, { width: 768, height: 1024 }])('$width px: центр, стол, чат уведомлений и «Комп» без боковой прокрутки', async (viewport) => {
    const sys = new FakeSystem();
    const long = 'Дуже-довга-назва-чату-без-пробілів-'.repeat(5);
    sys.answer(sys.chat(long));
    sys.event('llm-key.unavailable', { name: long, provider: 'openai', person: { id: 'p', email: `${'long'.repeat(15)}@example.com` }, reason: 'bad-key' });
    const phone = viewport.width < 640;
    const button = phone ? 'mobile-nav-notifications' : 'nav-notifications';
    await visit(
      sys,
      '/home',
      async (page) => {
        await count(page, 2, button);
        await page.getByTestId(button).click();
        await page.getByTestId('notification').waitFor();
        expect(await noHScroll(page)).toBeLessThanOrEqual(1);
        const panel = await page.getByTestId('notifications-panel').evaluate((e) => [e.scrollWidth - e.clientWidth, e.getBoundingClientRect().width]);
        expect(panel[0]).toBeLessThanOrEqual(1);
        if (phone) expect(panel[1]).toBe(viewport.width);
        // Кнопка остаётся доступной и закрывает центр.
        await page.getByTestId(button).click();
        expect(await page.getByTestId('notifications-panel').count()).toBe(0);
        for (const [path, id] of [
          ['/cabinet/desk', 'desk-card'],
          ['/cabinet/comp', 'comp-chat-unread'],
          [`/cabinet/comp/chats/${sys.system.id}`, 'chat-event'],
        ] as const) {
          await page.goto(base + path);
          await page.getByTestId(id).waitFor();
          expect(await noHScroll(page), path).toBeLessThanOrEqual(1);
        }
      },
      viewport,
    );
  });
});
