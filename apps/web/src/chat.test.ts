// Э23 комп и Э24 чат с агентом (карточка 3.5; Т01.06, Т05.01, Т05.03, Т05.05, Т05.24).
// Сервер чата (карточка 3.4) здесь подменён по договору #186 (7904831906, 7904836603) через page.route: ответ агента
// выдаётся кусками по времени, «что нового» ждёт новый кусок, «стоп» замораживает ответ. Позиция у подделки нарочно
// не равна длине текста: экран обязан только возвращать её серверу (поправка 7904836603).
// Остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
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
import { ApiError, type Chat, type ChatMessage, type MessageStatus } from './api';
import { CHAT_ERRORS, chatReason, chatRequestError } from './chat';
import { entry } from './i18n';

describe('чат: причины', () => {
  it('причина ответа из закрытого списка, прочее (limit-reached до 3.9) — failed', () => {
    for (const r of CHAT_ERRORS) expect(chatReason(r)).toBe(r);
    expect(chatReason('limit-reached')).toBe('failed');
    expect(chatReason(null)).toBe('failed');
  });

  it('отказы на запросы по договору #186', () => {
    expect(chatRequestError(new ApiError(409, 'no-connection'))).toBe('no-connection');
    expect(chatRequestError(new ApiError(409, 'no-model'))).toBe('no-model');
    expect(chatRequestError(new ApiError(409, 'busy'))).toBe('busy');
    expect(chatRequestError(new ApiError(409, 'not-created'))).toBe('not-created');
    expect(chatRequestError(new ApiError(423, 'personal-closed'))).toBe('personal-closed');
    expect(chatRequestError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(chatRequestError(new ApiError(400, 'bad-request'))).toBe('bad-request');
    expect(chatRequestError(new ApiError(503, 'journal-unavailable'))).toBe('failed');
    expect(chatRequestError(new Error('network'))).toBe('failed');
  });

  it('у каждой причины текст на EN и UK', () => {
    for (const r of [...CHAT_ERRORS, 'busy', 'bad-request'] as const) {
      const t = entry(`chatError_${r}`);
      expect(t.en.trim()).not.toBe('');
      expect(t.uk.trim()).not.toBe('');
    }
  });
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-chat-'));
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

/** Ответ агента в подделке: куски выдаются по одному раз в stepMs; «стоп» замораживает. */
interface Answer {
  chunks: string[];
  startedAt: number;
  stepMs: number;
  stoppedAt: number | null;
  error: string | null;
}

interface FakeMsg {
  id: string;
  seq: number;
  role: 'person' | 'agent';
  text: string;
  status: MessageStatus;
  errorReason: string | null;
  answer: Answer | null;
}

const pos = (text: string): number => text.length * 7 + 3;

class FakeChats {
  chats: Chat[] = [];
  msgs = new Map<string, FakeMsg[]>();
  seq = 0;
  /** Следующий ответ агента: куски, шаг, ошибка в конце. */
  next: { chunks: string[]; stepMs: number; error?: string } = { chunks: ['Ответ ', 'агента.'], stepMs: 50 };
  failSend: { status: number; error: string } | null = null;
  failMessages: { status: number; error: string } | null = null;
  requests: { method: string; path: string; body: unknown }[] = [];

  addChat(title: string | null = null): Chat {
    const c: Chat = {
      id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`,
      agentId: 'agent-1',
      title,
      personal: true,
      createdAt: new Date(2026, 11, 21, 8, this.seq).toISOString(),
      lastMessageAt: null,
      runningMessageId: null,
    };
    this.chats.unshift(c);
    this.msgs.set(c.id, []);
    return c;
  }

  addMsg(chatId: string, role: 'person' | 'agent', text: string, status: MessageStatus = 'done', answer: Answer | null = null): FakeMsg {
    const m: FakeMsg = { id: `m-${++this.seq}`, seq: this.seq, role, text, status, errorReason: null, answer };
    this.msgs.get(chatId)?.push(m);
    return m;
  }

  /** Текст и состояние ответа на сейчас. */
  private tick(m: FakeMsg): void {
    const a = m.answer;
    if (!a || m.status !== 'streaming') return;
    const until = a.stoppedAt ?? Date.now();
    const n = Math.min(a.chunks.length, Math.floor((until - a.startedAt) / a.stepMs) + 1);
    m.text = a.chunks.slice(0, n).join('');
    if (a.stoppedAt !== null) m.status = 'stopped';
    else if (n >= a.chunks.length) {
      m.status = a.error ? 'error' : 'done';
      m.errorReason = a.error;
    }
  }

  private view(m: FakeMsg): ChatMessage {
    this.tick(m);
    return {
      id: m.id,
      seq: m.seq,
      role: m.role,
      status: m.status,
      errorReason: m.errorReason,
      parts: [{ type: 'text', text: m.text }],
      position: pos(m.text),
      provider: m.role === 'agent' ? 'openai-compatible' : null,
      model: m.role === 'agent' ? 'stub-fast' : null,
      createdAt: '2026-12-21T08:00:00.000Z',
    };
  }

  async attach(context: BrowserContext): Promise<void> {
    await context.route(/\/api\/chats(\/.*)?(\?.*)?$/, (route) => this.handle(route));
  }

  private json(route: Route, status: number, body: unknown): Promise<void> {
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.slice('/api/chats'.length);
    const method = req.method();
    const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
    this.requests.push({ method, path: path + url.search, body });
    if (path === '' && method === 'GET') return this.json(route, 200, { chats: this.chats, nextCursor: null, titlesLocked: false });
    if (path === '' && method === 'POST') return this.json(route, 201, { chat: this.addChat(typeof body?.['title'] === 'string' ? body['title'] : null) });
    const m = /^\/([^/]+)(\/messages|\/stop)?(?:\/([^/]+)\/updates)?$/.exec(path);
    const chat = this.chats.find((c) => c.id === m?.[1]);
    if (!m || !chat) return this.json(route, 404, { error: 'not-found' });
    const list = this.msgs.get(chat.id) ?? [];
    if (!m[2]) return this.json(route, 200, { chat: { ...chat, runningMessageId: list.find((x) => x.status === 'streaming')?.id ?? null } });
    if (m[2] === '/stop') {
      const run = list.find((x) => x.status === 'streaming');
      if (run?.answer) {
        this.tick(run);
        run.answer.stoppedAt = Date.now();
        this.tick(run);
      }
      return this.json(route, 200, { stopped: Boolean(run), messageId: run?.id ?? null });
    }
    if (m[3]) {
      const msg = list.find((x) => x.id === m[3]);
      if (!msg) return this.json(route, 404, { error: 'not-found' });
      const after = Number(url.searchParams.get('after') ?? '0');
      for (let waited = 0; ; waited += 25) {
        this.tick(msg);
        const p = pos(msg.text);
        if (p > after || msg.status !== 'streaming' || waited >= 1_000) {
          // after — непрозрачная позиция подделки: из неё восстанавливаем длину показанного.
          const shown = after >= 3 ? (after - 3) / 7 : 0;
          const reset = !Number.isInteger(shown) || shown > msg.text.length;
          return this.json(route, 200, {
            position: p,
            text: reset ? msg.text : msg.text.slice(shown),
            status: msg.status,
            errorReason: msg.errorReason,
            provider: 'openai-compatible',
            model: 'stub-fast',
            reset,
          });
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (method === 'POST') {
      if (this.failSend) return this.json(route, this.failSend.status, { error: this.failSend.error });
      const person = this.addMsg(chat.id, 'person', String(body?.['text']));
      const agent = this.addMsg(chat.id, 'agent', '', 'streaming', {
        chunks: this.next.chunks,
        startedAt: Date.now(),
        stepMs: this.next.stepMs,
        stoppedAt: null,
        error: this.next.error ?? null,
      });
      chat.lastMessageAt = new Date().toISOString();
      return this.json(route, 202, {
        person: { id: person.id, seq: person.seq },
        agent: { id: agent.id, seq: agent.seq, status: 'streaming', provider: 'openai-compatible', model: 'stub-fast' },
      });
    }
    if (this.failMessages) return this.json(route, this.failMessages.status, { error: this.failMessages.error });
    const before = url.searchParams.get('before');
    const newest = [...list].reverse().filter((x) => before === null || x.seq < Number(before));
    const page = newest.slice(0, 50);
    const rest = newest.length > 50;
    return this.json(route, 200, { messages: page.map((x) => this.view(x)), nextBefore: rest ? (page.at(-1)?.seq ?? null) : null });
  }
}

async function open(
  fake: FakeChats,
  path: string,
  role: 'master' | 'employee' = 'master',
  viewport = { width: 1280, height: 900 },
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'system-stub-user', value: `${role}:chat${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  await fake.attach(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + path);
  await page.locator('main').waitFor();
  return { context, page, errors };
}

const agentMsgs = (page: Page) => page.getByTestId('chat-message').and(page.locator('[data-role="agent"]'));
const personMsgs = (page: Page) => page.getByTestId('chat-message').and(page.locator('[data-role="person"]'));
const noHScroll = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

describe('Э23 комп: список чатов и «Новый чат»', () => {
  it('пустой список, окно «Новый чат», после «Создать» открывается чат; он в списке и отмечен', async () => {
    const fake = new FakeChats();
    const { context, page, errors } = await open(fake, '/cabinet/comp');
    try {
      await page.getByTestId('comp-chats-empty').waitFor();
      for (const id of ['comp-shared-chats', 'comp-projects', 'comp-create-process']) expect(await page.getByTestId(id).count()).toBe(1);
      await page.getByTestId('comp-new-chat').click();
      await page.getByTestId('chat-create').waitFor();
      await page.getByTestId('chat-create-cancel').click();
      expect(await page.getByTestId('chat-create').count()).toBe(0);
      await page.getByTestId('comp-new-chat').click();
      await page.getByTestId('chat-create-name').fill('План на неделю');
      await page.getByTestId('chat-create-submit').click();
      const chat = page.getByTestId('chat-page');
      await chat.waitFor();
      const id = fake.chats[0]?.id as string;
      expect(await chat.getAttribute('data-chat-id')).toBe(id);
      expect(new URL(page.url()).pathname).toBe(`/cabinet/comp/chats/${id}`);
      expect(fake.requests.find((r) => r.method === 'POST' && r.path === '')?.body).toEqual({ title: 'План на неделю' });
      expect(await page.locator('h1').textContent()).toBe('План на неделю');
      const row = page.getByTestId('comp-chat').and(page.locator(`[data-id="${id}"]`));
      await row.waitFor();
      expect(await row.getAttribute('aria-current')).toBe('page');
      await page.getByTestId('chat-empty').waitFor();
      expect(await page.getByTestId('chat-back-to-list').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('Э24 чат: отправка, ход ответа, «Стоп»', () => {
  it('Enter отправляет, Shift+Enter — новая строка; ответ идёт кусками, вместо «Отправить» — «Стоп»; потом модель под ответом', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat('Чат');
    fake.next = { chunks: ['Вот ', 'список:\n\n', '- раз\n', '- два'], stepMs: 250 };
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      const input = page.getByTestId('chat-input');
      await input.click();
      await page.keyboard.type('строка 1');
      await page.keyboard.press('Shift+Enter');
      await page.keyboard.type('строка 2');
      expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);
      expect(await input.inputValue()).toBe('строка 1\nстрока 2');
      await page.keyboard.press('Enter');

      const person = personMsgs(page).last();
      await person.waitFor();
      expect(await person.getByTestId('chat-message-text').innerText()).toBe('строка 1\nстрока 2');
      expect(await person.getAttribute('data-status')).toBe('done');
      expect(await input.inputValue()).toBe('');

      const reply = agentMsgs(page).last();
      await expect.poll(() => reply.getAttribute('data-status')).toBe('streaming');
      await page.getByTestId('chat-stop').waitFor();
      expect(await page.getByTestId('chat-send').count()).toBe(0);
      expect(await reply.getByTestId('chat-message-model').count()).toBe(0);

      await expect.poll(() => reply.getAttribute('data-status'), { timeout: 5_000 }).toBe('done');
      expect(await reply.locator('ul li').allInnerTexts()).toEqual(['раз', 'два']);
      expect(await reply.getByTestId('chat-message-model').innerText()).toContain('stub-fast');
      await page.getByTestId('chat-send').waitFor();
      expect(await page.getByTestId('chat-stop').count()).toBe(0);
      // Позиция — только та, что дал сервер: каждый следующий запрос несёт position прошлого ответа.
      const afters = fake.requests.filter((r) => r.path.includes('/updates')).map((r) => Number(new URLSearchParams(r.path.split('?')[1]).get('after')));
      expect(afters[0]).toBe(0);
      for (const a of afters.slice(1)) expect((a - 3) % 7).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('«Стоп» останавливает: сказанное остаётся, текст больше не растёт, «Отправить» вернулась', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.next = { chunks: Array.from({ length: 200 }, (_, i) => `слово ${i + 1} `), stepMs: 100 };
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-input').fill('долгий ответ');
      await page.getByTestId('chat-send').click();
      const reply = agentMsgs(page).last();
      await expect.poll(() => reply.getByTestId('chat-message-text').innerText(), { timeout: 5_000 }).toContain('слово 3');
      await page.getByTestId('chat-stop').click();
      await expect.poll(() => reply.getAttribute('data-status'), { timeout: 5_000 }).toBe('stopped');
      const kept = await reply.getByTestId('chat-message-text').innerText();
      expect(kept).toMatch(/^слово 1 слово 2 слово 3/);
      await page.waitForTimeout(600);
      expect(await reply.getByTestId('chat-message-text').innerText()).toBe(kept);
      expect(await page.getByTestId('chat-stop').count()).toBe(0);
      await page.getByTestId('chat-send').waitFor();
      expect(fake.requests.some((r) => r.method === 'POST' && r.path.endsWith('/stop'))).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('после перезагрузки идущий ответ продолжает показываться с позиции из истории (Т05.05)', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.next = { chunks: Array.from({ length: 16 }, (_, i) => `кусок${i + 1} `), stepMs: 120 };
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-input').fill('вопрос');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => agentMsgs(page).last().getByTestId('chat-message-text').innerText(), { timeout: 5_000 }).toContain('кусок3');
      await page.reload();
      const reply = agentMsgs(page).last();
      await reply.waitFor();
      await expect.poll(() => reply.getAttribute('data-status'), { timeout: 8_000 }).toBe('done');
      expect((await reply.getByTestId('chat-message-text').innerText()).trim()).toBe(Array.from({ length: 16 }, (_, i) => `кусок${i + 1}`).join(' '));
      expect(await personMsgs(page).getByTestId('chat-message-text').innerText()).toBe('вопрос');
      // После перезагрузки первый «что нового» начинается с позиции из истории, а не с нуля.
      const afterReload = fake.requests.filter((r) => r.path.includes('/updates')).map((r) => Number(new URLSearchParams(r.path.split('?')[1]).get('after')));
      expect(afterReload.filter((a) => a > 3).length).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  });

  it('ошибка поставщика — причина простыми словами; прерванный ответ; неизвестная причина — failed', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    const a1 = fake.addMsg(chat.id, 'agent', 'начало', 'error');
    a1.errorReason = 'interrupted';
    const a2 = fake.addMsg(chat.id, 'agent', '', 'error');
    a2.errorReason = 'limit-reached';
    fake.next = { chunks: [''], stepMs: 10, error: 'bad-key' };
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      const errs = page.getByTestId('chat-message-error');
      await expect.poll(() => errs.evaluateAll((els) => els.map((e) => e.getAttribute('data-error')))).toEqual(['interrupted', 'failed']);
      expect(await errs.first().innerText()).toBe(entry('chatError_interrupted').en);
      await page.getByTestId('chat-input').fill('ещё');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => agentMsgs(page).last().getByTestId('chat-message-error').getAttribute('data-error'), { timeout: 5_000 }).toBe('bad-key');
      expect(await agentMsgs(page).last().getAttribute('data-status')).toBe('error');
    } finally {
      await context.close();
    }
  });
});

describe('Э24 чат: история', () => {
  it('история листается страницами до начала: «Раньше», затем «Это начало чата» (Т05.03)', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    for (let i = 1; i <= 60; i++) {
      fake.addMsg(chat.id, 'person', `вопрос ${i}`);
      fake.addMsg(chat.id, 'agent', `ответ ${i}`);
    }
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-history-more').waitFor();
      expect(await page.getByTestId('chat-message').count()).toBe(50);
      expect(await page.getByTestId('chat-history-start').count()).toBe(0);
      for (let i = 0; i < 5 && (await page.getByTestId('chat-history-start').count()) === 0; i++) {
        await page.getByTestId('chat-history-more').click();
        await page.waitForTimeout(200);
      }
      await page.getByTestId('chat-history-start').waitFor();
      expect(await page.getByTestId('chat-history-more').count()).toBe(0);
      const texts = await personMsgs(page).getByTestId('chat-message-text').allInnerTexts();
      expect(texts).toEqual(Array.from({ length: 60 }, (_, i) => `вопрос ${i + 1}`));
    } finally {
      await context.close();
    }
  });

  it('кто был внизу ленты, остаётся внизу после смены размера окна (поворот телефона)', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    for (let i = 1; i <= 20; i++) {
      fake.addMsg(chat.id, 'person', `вопрос ${i}`);
      fake.addMsg(chat.id, 'agent', `ответ ${i}`);
    }
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    const gap = () =>
      page.getByTestId('chat-history').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    try {
      await page.getByTestId('chat-message').first().waitFor();
      await expect.poll(gap, { timeout: 5_000 }).toBeLessThan(2);
      await page.setViewportSize({ width: 390, height: 600 });
      await expect.poll(gap, { timeout: 5_000 }).toBeLessThan(2);
    } finally {
      await context.close();
    }
  });

  it('прокрутка к верху ленты сама подгружает раннее', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    for (let i = 1; i <= 40; i++) {
      fake.addMsg(chat.id, 'person', `вопрос ${i}`);
      fake.addMsg(chat.id, 'agent', `ответ ${i}`);
    }
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-history-more').waitFor();
      await page.getByTestId('chat-history').evaluate((el) => {
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      });
      await page.getByTestId('chat-history-start').waitFor();
      expect(await page.getByTestId('chat-message').count()).toBe(80);
    } finally {
      await context.close();
    }
  });
});

describe('Э24 чат: состояния', () => {
  it('чужой или несуществующий чат — «не найдено», сообщений нет', async () => {
    const fake = new FakeChats();
    const { context, page } = await open(fake, '/cabinet/comp/chats/00000000-0000-4000-8000-00000000dead');
    try {
      await page.getByTestId('chat-not-found').waitFor();
      expect(await page.getByTestId('chat-message').count()).toBe(0);
      expect(await page.getByTestId('chat-page').count()).toBe(0);
      await page.getByTestId('chat-not-found-back').click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/cabinet/comp');
    } finally {
      await context.close();
    }
  });

  it('нет подключения или модели — плашка со ссылкой во вкладку «Модели»; текст сообщения не теряется', async () => {
    for (const error of ['no-connection', 'no-model']) {
      const fake = new FakeChats();
      const chat = fake.addChat();
      fake.failSend = { status: 409, error };
      const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'employee');
      try {
        await page.getByTestId('chat-input').fill('привет');
        await page.getByTestId('chat-send').click();
        await page.getByTestId('chat-no-model').waitFor();
        expect(await page.getByTestId('chat-message').count()).toBe(0);
        expect(await page.getByTestId('chat-input').inputValue()).toBe('привет');
        await page.getByTestId('chat-no-model-setup').click();
        await expect.poll(() => new URL(page.url()).pathname).toBe('/cabinet/settings/models');
      } finally {
        await context.close();
      }
    }
  });

  it('хранилище заперто — причина, сообщений нет; код не создан — Мастеру ссылка на «Система → Данные», сотруднику нет', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.addMsg(chat.id, 'person', 'секрет');
    fake.failMessages = { status: 423, error: 'personal-closed' };
    let { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-closed').waitFor();
      expect(await page.getByTestId('chat-message').count()).toBe(0);
      expect(await page.content()).not.toContain('секрет');
    } finally {
      await context.close();
    }
    for (const role of ['master', 'employee'] as const) {
      fake.failMessages = { status: 409, error: 'not-created' };
      ({ context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, role));
      try {
        await page.getByTestId('chat-not-created').waitFor();
        expect(await page.getByTestId('chat-not-created-link').count()).toBe(role === 'master' ? 1 : 0);
      } finally {
        await context.close();
      }
    }
    // Заперли, пока чат открыт: отправка 423 — та же причина над полем ввода.
    fake.failMessages = null;
    fake.failSend = { status: 423, error: 'personal-closed' };
    ({ context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`));
    try {
      await page.getByTestId('chat-input').fill('ещё');
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-closed').waitFor();
    } finally {
      await context.close();
    }
  });

  it('пустое сообщение не уходит: причина сразу', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-input').fill('   ');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => page.getByTestId('chat-send-error').getAttribute('data-error')).toBe('bad-request');
      expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);
    } finally {
      await context.close();
    }
  });
});

describe('Э24 чат: ответ модели — недоверенные данные', () => {
  it('HTML, скрипт и javascript:-ссылка из ответа не исполняются; картинка не грузится', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.next = {
      chunks: [
        '<img src="/x.png" onerror="window.__xss_img=1">\n\n',
        '<script>window.__xss_script=1</script>\n\n',
        '[нажми](javascript:window.__xss_link=1)\n\n',
        '![трекер](http://127.0.0.1:9/pixel.png)\n\n',
        '<a href="javascript:window.__xss_a=1">a</a> <iframe src="about:blank"></iframe>',
      ],
      stepMs: 30,
    };
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    const loads: string[] = [];
    page.on('request', (r) => {
      if (/x\.png|pixel\.png/.test(r.url())) loads.push(r.url());
    });
    try {
      await page.getByTestId('chat-input').fill('покажи');
      await page.getByTestId('chat-send').click();
      const reply = agentMsgs(page).last();
      await expect.poll(() => reply.getAttribute('data-status'), { timeout: 5_000 }).toBe('done');
      await reply.getByText('нажми').click();
      await page.waitForTimeout(300);
      const flags = await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return [w['__xss_img'], w['__xss_script'], w['__xss_link'], w['__xss_a']];
      });
      expect(flags).toEqual([undefined, undefined, undefined, undefined]);
      const history = page.getByTestId('chat-history');
      expect(await history.locator('img, script, iframe').count()).toBe(0);
      expect(await history.locator('a[href^="javascript"]').count()).toBe(0);
      expect(await reply.getByTestId('chat-message-text').innerText()).toContain('<script>window.__xss_script=1</script>');
      expect(loads).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('телефон 390 px', () => {
  it('комп — только список; чат — на весь экран с «← Чаты»; длинный код, таблица и слова без боковой прокрутки', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat('Очень длинное название чата без пробелов_'.repeat(3));
    fake.addMsg(chat.id, 'person', 'x'.repeat(300));
    fake.addMsg(chat.id, 'agent', `\`\`\`\n${'const veryLongIdentifier = 1; '.repeat(20)}\n\`\`\`\n\n| a | b | c | d | e | f |\n|---|---|---|---|---|---|\n| ${'длинная_ячейка '.repeat(6)} | 2 | 3 | 4 | 5 | 6 |\n\n${'y'.repeat(300)}`);
    const viewport = { width: 390, height: 844 };
    let { context, page } = await open(fake, '/cabinet/comp', 'master', viewport);
    try {
      await page.getByTestId('comp-chat-list').waitFor();
      expect(await page.locator('.comp-pick').count()).toBe(0);
      expect(await noHScroll(page)).toBe(true);
      await page.getByTestId('comp-chat').first().click();
      await page.getByTestId('chat-page').waitFor();
      expect(await page.getByTestId('comp-chat-list').count()).toBe(0);
      await page.getByTestId('chat-back-to-list').waitFor();
      expect(await noHScroll(page)).toBe(true);
      await page.getByTestId('chat-back-to-list').click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/cabinet/comp');
    } finally {
      await context.close();
    }
    ({ context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', viewport));
    try {
      await page.getByTestId('chat-page').waitFor();
      expect(await noHScroll(page)).toBe(true);
    } finally {
      await context.close();
    }
  });
});
