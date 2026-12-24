// Ответ, закрытый от части читателей (карточка 5.32; Т05.14–Т05.17, Т05.28, Т05.46–Т05.48, Т05.51). Адреса чата подменены
// по ответам сервера 5.15 (#442); остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContextOptions, type Page, type Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import type { ChatMessage, ForOthers } from './api';

const AT = '2026-12-24T08:00:00.000Z';
const CHAT = 'c0000000-0000-4000-8000-000000000001';

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-answer-access-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler('0123456789abcdef0123456789abcdef01234567', async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

const message = (seq: number, more: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m-${seq}`,
  seq,
  role: 'agent',
  status: 'done',
  errorReason: null,
  parts: [{ type: 'text', text: `Ответ ${seq}` }],
  position: 5,
  provider: 'openai',
  model: 'gpt-stub',
  createdAt: AT,
  ...more,
});
const CLOSED: Partial<ChatMessage> = { parts: [{ type: 'closed-answer' }] };

class FakeChat {
  /** От старых к новым. */
  messages: ChatMessage[] = [];
  canSend = true;
  /** Сколько сообщений в странице; больше — следующая по курсору. */
  pageSize = 50;
  refuse: { status: number; error: string } | null = null;
  /** Страницы новее перестают отдаваться после раскрытия. */
  breakReread = false;
  acts: string[] = [];
  /** Запросы страниц новее: сколько раз перечитывали ленту. */
  rereads = 0;
  updates: { status: number; body: unknown } | null = null;

  async run(work: (page: Page) => Promise<void>, options: BrowserContextOptions = {}): Promise<void> {
    const context = await browser.newContext(options);
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|llm-connections|things|notifications|me\/llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(`${base}/cabinet/comp/chats/${CHAT}`);
      await page.getByTestId('chat-message').first().waitFor();
      await work(page);
    } finally {
      await context.close();
    }
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/open')) return this.open(req.method(), path.split('/').at(-2) ?? '', url, req.postDataJSON(), json);
    if (path.endsWith('/updates')) return json(this.updates?.status ?? 404, this.updates?.body ?? { error: 'not-found' });
    if (path.endsWith('/messages')) {
      const after = url.searchParams.get('after');
      if (after === null) return json(200, { messages: [...this.messages].reverse(), nextBefore: null });
      this.rereads++;
      if (this.breakReread && this.acts.length > 0) return json(500, { error: 'error' });
      const newer = this.messages.filter((m) => m.seq > Number(after));
      const page = newer.slice(0, Number(url.searchParams.get('limit') ?? this.pageSize));
      return json(200, { messages: [...page].reverse(), nextBefore: null, nextAfter: page.length < newer.length ? page.at(-1)?.seq : null });
    }
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    return json(200, { chat: { id: CHAT, agentId: 'a', title: 'Чат', personal: false, createdAt: AT, lastMessageAt: AT, runningMessageId: null, connectionId: null, model: null, system: null, canSend: this.canSend } });
  }

  private open(method: string, id: string, url: URL, body: { scope?: string } | null, json: (s: number, b: unknown) => Promise<void>): Promise<void> {
    const scope = method === 'POST' ? body?.scope : url.searchParams.get('scope');
    this.acts.push(`${method} ${id} ${scope}`);
    if (this.refuse) return json(this.refuse.status, { error: this.refuse.error });
    const [from, to]: ForOthers[] = method === 'POST' ? ['closed', 'opened'] : ['opened', 'closed'];
    const seq = this.messages.find((m) => m.id === id)?.seq ?? 0;
    this.messages = this.messages.map((m) => (m.forOthers === from && (m.id === id || (scope === 'following' && m.seq > seq)) ? { ...m, forOthers: to as ForOthers } : m));
    return json(200, { answers: 1 });
  }
}

const at = (page: Page, seq: number) => page.locator(`[data-testid="chat-message"][data-id="m-${seq}"]`);
const state = (page: Page, seq: number) => at(page, seq).getByTestId('chat-message-for-others').getAttribute('data-state');
const pick = (page: Page, seq: number, scope: string) => at(page, seq).locator(`[data-testid="chat-answer-scope"][data-scope="${scope}"]`).click();

describe('читатель', () => {
  it('на месте закрытого ответа — рисунок и причина: ни текста, ни модели, ни файлов, ни кнопок', async () => {
    const fake = new FakeChat();
    fake.canSend = false;
    fake.messages = [message(1, { role: 'person' }), message(2, { ...CLOSED, status: 'stopped', filesUnread: [{ fileId: 'f-1', reason: 'too-long' }], filesNotSent: ['f-2'], memoryUsed: [{ ref: 'r', title: 'Тайное' }] }), message(3)];
    await fake.run(async (page) => {
      const place = page.getByTestId('chat-message-closed-answer');
      expect(await place.getAttribute('data-own')).toBe('false');
      expect(await at(page, 2).innerText()).toBe('Agent\n\nThis answer is closed: it relies on something that is not open to you.');
      expect(await at(page, 2).getByTestId('chat-message-text').count()).toBe(0);
      expect(await at(page, 3).getByTestId('chat-message-text').innerText()).toBe('Ответ 3');
      expect(await page.getByTestId('chat-message-for-others').count()).toBe(0);
    });
  });

  it('пока ответ идёт, он закрыт до сверки: «Пишет…» без причины, потом текст', async () => {
    const fake = new FakeChat();
    fake.canSend = false;
    fake.messages = [message(1, { role: 'person' }), message(2, { ...CLOSED, status: 'streaming' })];
    await fake.run(async (page) => {
      await at(page, 2).getByRole('status').waitFor();
      expect(await page.getByTestId('chat-message-closed-answer').count()).toBe(0);
      fake.messages = [message(1, { role: 'person' }), message(2)];
      await at(page, 2).getByTestId('chat-message-text').waitFor();
    });
  });
});

describe('спросивший', () => {
  it('открывает только этот ответ и закрывает обратно: следующий не тронут, фокус остаётся на кнопке', async () => {
    const fake = new FakeChat();
    fake.messages = [message(1, { role: 'person' }), message(2, { forOthers: 'closed' }), message(4, { forOthers: 'closed' })];
    await fake.run(async (page) => {
      const open = at(page, 2).getByTestId('chat-answer-open');
      expect(await open.getAttribute('aria-expanded')).toBe('false');
      await open.click();
      expect(await at(page, 2).innerText()).toContain('What it relies on stays closed.');
      await at(page, 2).getByTestId('chat-answer-scope-cancel').click();
      expect(await page.getByTestId('chat-answer-scope').count()).toBe(0);
      expect(fake.acts).toEqual([]);
      await open.click();
      await pick(page, 2, 'one');
      await expect.poll(() => state(page, 2)).toBe('opened');
      expect(await state(page, 4)).toBe('closed');
      expect(await page.getByTestId('chat-answer-scope').count()).toBe(0);
      const close = at(page, 2).getByTestId('chat-answer-close');
      await expect.poll(() => close.evaluate((el) => el === document.activeElement)).toBe(true);
      await close.click();
      await pick(page, 2, 'one');
      await expect.poll(() => state(page, 2)).toBe('closed');
      expect(fake.acts).toEqual(['POST m-2 one', 'DELETE m-2 one']);
    });
  });

  it('«и следующие» — пометки меняются у всего показанного, хотя страниц несколько', async () => {
    const fake = new FakeChat();
    fake.pageSize = 2;
    fake.messages = [message(1, { role: 'person' }), message(2, { forOthers: 'closed' }), message(3), message(4, { forOthers: 'closed' }), message(5, { role: 'person' }), message(6, { forOthers: 'closed' })];
    await fake.run(async (page) => {
      await at(page, 2).getByTestId('chat-answer-open').click();
      await pick(page, 2, 'following');
      for (const seq of [2, 4, 6]) await expect.poll(() => state(page, seq)).toBe('opened');
      await at(page, 4).getByTestId('chat-answer-close').click();
      await pick(page, 4, 'following');
      for (const seq of [4, 6]) await expect.poll(() => state(page, seq)).toBe('closed');
      expect(await state(page, 2)).toBe('opened');
      expect(fake.acts).toEqual(['POST m-2 following', 'DELETE m-4 following']);
    });
  });

  it('отказ — словами по причине, ответ остаётся закрытым', async () => {
    const texts = { 'closed-to-you': 'you cannot open it', 'hidden-source': 'relies on a hidden item', failed: 'It did not work' };
    for (const [code, text] of Object.entries(texts)) {
      const fake = new FakeChat();
      fake.messages = [message(1, { role: 'person' }), message(2, { forOthers: 'closed' })];
      fake.refuse = code === 'failed' ? { status: 404, error: 'not-found' } : { status: 409, error: code };
      await fake.run(async (page) => {
        await page.getByTestId('chat-answer-open').click();
        await pick(page, 2, 'one');
        const error = page.getByTestId('chat-answer-open-error');
        expect(await error.getAttribute('data-error')).toBe(code);
        expect(await error.innerText()).toContain(text);
        expect(await state(page, 2)).toBe('closed');
      });
    }
  });

  it('раскрыт, но лента не перечиталась: сбоя не показывать, пометка верная', async () => {
    const fake = new FakeChat();
    fake.breakReread = true;
    fake.messages = [message(1, { role: 'person' }), message(2, { forOthers: 'closed' })];
    await fake.run(async (page) => {
      await page.getByTestId('chat-answer-open').click();
      await pick(page, 2, 'one');
      await expect.poll(() => state(page, 2)).toBe('opened');
      expect(await page.getByTestId('chat-answer-open-error').count()).toBe(0);
    });
  });

  it('ответ по скрытой вещи — пометка без кнопки; доступ забрали — место ответа со своей причиной', async () => {
    const fake = new FakeChat();
    fake.messages = [message(1, { role: 'person' }), message(2, { forOthers: 'hidden' }), message(4, { ...CLOSED, forOthers: 'closed' })];
    await fake.run(async (page) => {
      expect(await state(page, 2)).toBe('hidden');
      expect(await at(page, 2).getByRole('button').count()).toBe(0);
      const place = page.getByTestId('chat-message-closed-answer');
      expect(await place.getAttribute('data-own')).toBe('true');
      expect(await place.innerText()).toBe('This answer is closed: you no longer have access to what it relies on.');
      expect(await at(page, 4).getByRole('button').count()).toBe(0);
    });
  });

  it('пометка появляется с концом ответа: «что нового» её не присылает, сообщение перечитывается один раз', async () => {
    const fake = new FakeChat();
    fake.messages = [message(1, { role: 'person' }), message(2, { status: 'streaming', parts: [], position: 0 })];
    fake.updates = { status: 200, body: { position: 5, text: 'Готово.', status: 'done', errorReason: null, provider: 'openai', model: 'm', reset: true } };
    const run = fake.run(async (page) => {
      await expect.poll(() => page.getByTestId('chat-message-for-others').count()).toBe(1);
      expect(await state(page, 2)).toBe('closed');
      expect(fake.rereads).toBe(1);
    });
    // Первая страница уходит с идущим ответом, перечитанное — уже законченное.
    const [person, agent] = fake.messages as [ChatMessage, ChatMessage];
    let first = true;
    Object.defineProperty(fake, 'messages', {
      get: () => {
        const list = [person, first ? agent : message(2, { forOthers: 'closed' })];
        first = false;
        return list;
      },
    });
    await run;
  });

  it('телефон, украинский: ничего не шире экрана, кнопки под палец', async () => {
    const fake = new FakeChat();
    fake.messages = [message(1, { role: 'person' }), message(2, { forOthers: 'closed' }), message(4, { forOthers: 'hidden' }), message(6, CLOSED)];
    await fake.run(
      async (page) => {
        await page.route(/\/api\/me$/, async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, json: { ...((await res.json()) as object), language: 'uk' } });
        });
        await page.reload();
        await page.getByTestId('chat-answer-open').click();
        expect(await at(page, 2).innerText()).toContain('Те, на що вона спирається, лишиться закритим.');
        const buttons = at(page, 2).getByRole('button');
        for (const b of await buttons.all()) expect((await b.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
        expect(await page.getByTestId('chat-history').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      },
      { viewport: { width: 390, height: 844 } },
    );
  });
});
