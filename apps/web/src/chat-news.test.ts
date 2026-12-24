// Новое в чате без перечитывания (карточка 5.36; Т05.53). Адреса чата подменены по договору 5.35
// (#448 8031676034, 8032383574); остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page, type Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import type { ChatMessage, ChatNews } from './api';

const AT = '2026-12-24T08:00:00.000Z';
const CHAT = 'c0000000-0000-4000-8000-000000000001';

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-chat-news-'));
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
const WRITING: Partial<ChatMessage> = { status: 'streaming', parts: [], position: 0 };

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

class FakeChat {
  /** От старых к новым. */
  messages: ChatMessage[] = [message(1, { role: 'person' }), message(2)];
  canSend = false;
  /** Доступ к чату забрали. */
  gone = false;
  /** Отметки, с которыми спрашивали новое. */
  asked: string[] = [];
  /** Сколько раз читали ленту. */
  reads = 0;
  private waiting: ((a: Answer) => void) | null = null;
  private n = 0;
  private following: ((a: Answer) => void) | null = null;

  async run(work: (page: Page) => Promise<void>): Promise<void> {
    const context = await browser.newContext();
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

  /** Ответить на ждущий запрос нового; страница обязана ждать. */
  async answer(a: Answer): Promise<void> {
    await expect.poll(() => this.waiting !== null).toBe(true);
    this.waiting?.(a);
    this.waiting = null;
  }

  news(more: Partial<ChatNews> = {}): Promise<void> {
    this.n++;
    return this.answer({ status: 200, body: { mark: `k-${this.n}`, reload: false, messages: [], writing: [], ...more } });
  }

  /** Ответить на ждущий запрос хода своего ответа. */
  async update(more: { text: string; status: string }): Promise<void> {
    await expect.poll(() => this.following !== null).toBe(true);
    this.following?.({ status: 200, body: { position: 1, errorReason: null, provider: 'openai', model: 'm', reset: false, ...more } });
    this.following = null;
  }

  private async handle(route: Route): Promise<void> {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (status: number, b: unknown, headers: Record<string, string> = {}): Promise<void> => route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(b) });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path.endsWith('/news')) {
      this.asked.push(url.searchParams.get('after') ?? '');
      const a = await new Promise<Answer>((r) => (this.waiting = r));
      return json(a.status, a.body, a.headers).catch(() => undefined);
    }
    if (path.endsWith('/updates')) {
      const a = await new Promise<Answer>((r) => (this.following = r));
      return json(a.status, a.body).catch(() => undefined);
    }
    if (this.gone) return json(404, { error: 'not-found' });
    if (path.endsWith('/messages')) {
      this.reads++;
      const after = Number(url.searchParams.get('after') ?? 0);
      return json(200, { messages: this.messages.filter((m) => m.seq > after).reverse(), nextBefore: null, mark: 'k-0' });
    }
    return json(200, { chat: { id: CHAT, agentId: 'a', title: 'Чат', personal: false, createdAt: AT, lastMessageAt: AT, runningMessageId: null, connectionId: null, model: null, system: null, canSend: this.canSend } });
  }
}

const at = (page: Page, seq: number) => page.locator(`[data-testid="chat-message"][data-id="m-${seq}"]`);
const texts = (page: Page) => page.getByTestId('chat-message-text').allInnerTexts();
const writing = (page: Page) => page.locator('[data-testid="chat-message"] .chat-typing');

describe('чужой открытый чат', () => {
  it('сообщение, «Пишет…» и готовый ответ приходят сами, лента не перечитывается', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await fake.news({ messages: [message(3, { role: 'person', parts: [{ type: 'text', text: 'Новый вопрос' }] }), message(4, WRITING)], writing: ['m-4'] });
      await at(page, 4).getByRole('status').waitFor();
      expect(await at(page, 3).innerText()).toContain('Новый вопрос');
      // Переделка: ничего нового, «Пишет…» остаётся.
      await fake.news({ writing: ['m-4'] });
      await expect.poll(() => fake.asked.at(-1)).toBe('k-2');
      expect(await writing(page).count()).toBe(1);
      await fake.news({ messages: [message(4)] });
      await expect.poll(() => at(page, 4).getByTestId('chat-message-text').innerText()).toBe('Ответ 4');
      expect(await writing(page).count()).toBe(0);
      expect(await page.getByTestId('chat-message').count()).toBe(4);
      await expect.poll(() => fake.asked).toEqual(['k-0', 'k-1', 'k-2', 'k-3']);
      expect(fake.reads).toBe(1);
    });
  });

  it('закрытый ответ — место с причиной; ответ по скрытой вещи уходит вместе с «Пишет…»', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await fake.news({ messages: [message(4, WRITING), message(6, WRITING)], writing: ['m-4', 'm-6'] });
      await at(page, 6).waitFor();
      await fake.news({ messages: [message(4, CLOSED)] });
      await at(page, 4).getByTestId('chat-message-closed-answer').waitFor();
      expect(await at(page, 6).count()).toBe(0);
    });
  });

  it('reload: показанный текст становится прямоугольником, заменённое сообщение уходит', async () => {
    const fake = new FakeChat();
    fake.messages.push(message(3, { role: 'person' }), message(4));
    await fake.run(async (page) => {
      expect(await texts(page)).toEqual(['Ответ 1', 'Ответ 2', 'Ответ 3', 'Ответ 4']);
      fake.messages = [message(1, { role: 'person' }), message(2, CLOSED), message(5, { role: 'person' }), message(6)];
      await fake.news({ reload: true });
      await at(page, 2).getByTestId('chat-message-closed-answer').waitFor();
      expect(await texts(page)).toEqual(['Ответ 1', 'Ответ 5', 'Ответ 6']);
      await expect.poll(() => fake.asked.at(-1)).toBe('k-1');
    });
  });

  it('доступ забрали — «нет такого чата», переписки на экране нет, новое не спрашивается', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      fake.gone = true;
      await fake.answer({ status: 404, body: { error: 'not-found' } });
      await page.getByTestId('chat-not-found').waitFor();
      expect(await page.getByTestId('chat-message').count()).toBe(0);
      expect(fake.asked).toEqual(['k-0']);
    });
  });

  it('предел: ждёт, сколько сказал сервер, и спрашивает с той же отметки', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      const since = Date.now();
      await fake.answer({ status: 429, body: { error: 'too-many' }, headers: { 'Retry-After': '2' } });
      await expect.poll(() => fake.asked.length, { timeout: 4_000 }).toBe(2);
      expect(Date.now() - since).toBeGreaterThanOrEqual(1_900);
      expect(fake.asked).toEqual(['k-0', 'k-0']);
      await fake.news({ messages: [message(4)] });
      await at(page, 4).waitFor();
    });
  });

  it('скрытая вкладка не ждёт; вернулись — спрашивает со своей отметки', async () => {
    const fake = new FakeChat();
    const show = (page: Page, state: 'hidden' | 'visible') =>
      page.evaluate((s) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
        document.dispatchEvent(new Event('visibilitychange'));
      }, state);
    await fake.run(async (page) => {
      await fake.news();
      await expect.poll(() => fake.asked).toEqual(['k-0', 'k-1']);
      const aborted = page.waitForEvent('requestfailed', (r) => r.url().includes('/news'));
      await show(page, 'hidden');
      await aborted;
      await page.waitForTimeout(500);
      expect(fake.asked.length).toBe(2);
      await show(page, 'visible');
      await expect.poll(() => fake.asked).toEqual(['k-0', 'k-1', 'k-1']);
    });
  });
});

describe('свой чат', () => {
  it('забрали доступ, пока ничего не идёт: показанный ответ становится прямоугольником, поле ввода не теряется', async () => {
    const fake = new FakeChat();
    fake.canSend = true;
    await fake.run(async (page) => {
      await page.getByTestId('chat-input').fill('Черновик');
      fake.messages = [message(1, { role: 'person' }), message(2, CLOSED)];
      await fake.news({ reload: true });
      expect(await at(page, 2).getByTestId('chat-message-closed-answer').getAttribute('data-own')).toBe('true');
      expect(await texts(page)).toEqual(['Ответ 1']);
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Черновик');
    });
  });

  it('пока идёт свой ответ: пустая новость его не убирает, перечитывание не стирает уже пришедший текст', async () => {
    const fake = new FakeChat();
    fake.canSend = true;
    fake.messages = [message(1, { role: 'person' }), message(2), message(3, { role: 'person' }), message(4, WRITING)];
    await fake.run(async (page) => {
      const last = at(page, 4).getByTestId('chat-message-text');
      await fake.update({ text: 'Начало', status: 'streaming' });
      await expect.poll(() => last.innerText()).toBe('Начало');
      await fake.news();
      await expect.poll(() => fake.asked.at(-1)).toBe('k-1');
      expect(await last.innerText()).toBe('Начало');
      fake.messages = [message(1, { role: 'person' }), message(2, CLOSED), message(3, { role: 'person' }), message(4, WRITING)];
      await fake.news({ reload: true });
      await at(page, 2).getByTestId('chat-message-closed-answer').waitFor();
      expect(await last.innerText()).toBe('Начало');
      await fake.update({ text: ' и конец', status: 'done' });
      await expect.poll(() => last.innerText()).toBe('Начало и конец');
    });
  });
});
