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
import { ERROR_REASONS } from '../../server/src/chats';
import { ApiError, type Chat, type ChatLimit, type ChatMessage, type LlmConnection, type LlmLimit, type MessageStatus } from './api';
import { canRaiseLimit, CHAT_ERRORS, chatReason, chatRequestError, createError } from './chat';
import { CHOICE_ERRORS, choiceError, choiceText, PROVIDER_REASONS } from './chat-model';
import { entry } from './i18n';

describe('чат: причины', () => {
  it('причина ответа из закрытого списка (limit-reached и no-price — 3.20), прочее — failed', () => {
    for (const r of CHAT_ERRORS) expect(chatReason(r)).toBe(r);
    expect(chatReason('limit-reached')).toBe('limit-reached');
    expect(chatReason('something-new')).toBe('failed');
    expect(chatReason(null)).toBe('failed');
  });

  it('отказы на запросы по договору #186', () => {
    expect(chatRequestError(new ApiError(409, 'no-connection'))).toBe('no-connection');
    expect(chatRequestError(new ApiError(409, 'no-model'))).toBe('no-model');
    expect(chatRequestError(new ApiError(409, 'busy'))).toBe('busy');
    expect(chatRequestError(new ApiError(409, 'not-created'))).toBe('not-created');
    expect(chatRequestError(new ApiError(409, 'no-price'))).toBe('no-price');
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

describe('выбор модели: причины (3.19)', () => {
  it('у каждой причины ответа сервера (ERROR_REASONS) есть код экрана и текст EN/UK — включая no-funds и model-unavailable', () => {
    expect(ERROR_REASONS).toContain('no-funds');
    expect(ERROR_REASONS).toContain('model-unavailable');
    for (const r of ERROR_REASONS) {
      expect(chatReason(r)).toBe(r);
      const t = entry(`chatError_${chatReason(r)}`);
      expect(t.en.trim()).not.toBe('');
      expect(t.uk.trim()).not.toBe('');
    }
  });

  it('отказы выбора по договору 3.7: 400 unknown-*, 502 причина поставщика, 429, 423, 409, 503, 404; прочее — failed', () => {
    expect(choiceError(new ApiError(400, 'unknown-connection'))).toBe('unknown-connection');
    expect(choiceError(new ApiError(400, 'unknown-model'))).toBe('unknown-model');
    expect(choiceError(new ApiError(400, 'no-price', undefined, undefined, undefined, 'model'))).toBe('no-price');
    expect(choiceError(new ApiError(400, 'bad-request'))).toBe('bad-request');
    for (const r of PROVIDER_REASONS) expect(choiceError(new ApiError(502, r))).toBe(r);
    expect(choiceError(new ApiError(502, 'something-new'))).toBe('failed');
    expect(choiceError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(choiceError(new ApiError(423, 'personal-closed'))).toBe('personal-closed');
    expect(choiceError(new ApiError(409, 'not-created'))).toBe('not-created');
    expect(choiceError(new ApiError(503, 'keys-unavailable'))).toBe('keys-unavailable');
    expect(choiceError(new ApiError(404, 'not-found'))).toBe('not-found');
    expect(choiceError(new ApiError(503, 'journal-unavailable'))).toBe('failed');
    expect(choiceError(new Error('network'))).toBe('failed');
    expect(createError(new ApiError(400, 'unknown-model'))).toBe('unknown-model');
    expect(createError(new ApiError(429, 'too-many'))).toBe('too-many');
  });

  it('у каждого отказа выбора текст на EN и UK', () => {
    for (const r of CHOICE_ERRORS) {
      const t = entry(choiceText(r));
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
  /** Модель записывается в ответ при создании (Т02.25) и после смены не меняется. */
  model: string | null;
}

const pos = (text: string): number => text.length * 7 + 3;

class FakeChats {
  chats: Chat[] = [];
  msgs = new Map<string, FakeMsg[]>();
  seq = 0;
  /** Следующий ответ агента: куски, шаг, ошибка в конце. */
  next: { chunks: string[]; stepMs: number; error?: string } = { chunks: ['Ответ ', 'агента.'], stepMs: 50 };
  failSend: { status: number; error: string } | null = null;
  /** Лимит достигнут (3.9): отправка отвечает 202, у ответа limit-reached и лимит на сейчас. */
  limitSend: ChatLimit | null = null;
  /** Поставщик ответов в истории. */
  agentProvider = 'openai-compatible';
  failMessages: { status: number; error: string } | null = null;
  /** Отказ на создание чата и на смену модели (3.7). */
  failCreate: { status: number; error: string; field?: string } | null = null;
  failModel: { status: number; error: string; field?: string } | null = null;
  /** Модель по умолчанию — чем отвечает чат без своего выбора. */
  defaultModel = 'm-main';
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
      connectionId: null,
      model: null,
      connectionMissing: false,
    };
    this.chats.unshift(c);
    this.msgs.set(c.id, []);
    return c;
  }

  addMsg(chatId: string, role: 'person' | 'agent', text: string, status: MessageStatus = 'done', answer: Answer | null = null): FakeMsg {
    const chat = this.chats.find((c) => c.id === chatId);
    const model = role === 'agent' ? (chat?.model ?? this.defaultModel) : null;
    const m: FakeMsg = { id: `m-${++this.seq}`, seq: this.seq, role, text, status, errorReason: null, answer, model };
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
      provider: m.role === 'agent' ? this.agentProvider : null,
      model: m.model,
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
    if (path === '' && method === 'POST') {
      if (this.failCreate) return this.json(route, this.failCreate.status, { error: this.failCreate.error, field: this.failCreate.field });
      const c = this.addChat(typeof body?.['title'] === 'string' ? body['title'] : null);
      if (typeof body?.['connectionId'] === 'string') {
        c.connectionId = body['connectionId'];
        c.model = String(body['model']);
      }
      return this.json(route, 201, { chat: c });
    }
    const mm = /^\/([^/]+)\/model$/.exec(path);
    if (mm) {
      const c = this.chats.find((x) => x.id === mm[1]);
      if (!c) return this.json(route, 404, { error: 'not-found' });
      if (this.failModel) return this.json(route, this.failModel.status, { error: this.failModel.error, field: this.failModel.field });
      if (method === 'PUT') {
        c.connectionId = String(body?.['connectionId']);
        c.model = String(body?.['model']);
      } else {
        c.connectionId = null;
        c.model = null;
      }
      c.connectionMissing = false;
      return this.json(route, 200, { chat: c });
    }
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
            model: msg.model,
            reset,
          });
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (method === 'POST') {
      if (this.failSend) return this.json(route, this.failSend.status, { error: this.failSend.error });
      const person = this.addMsg(chat.id, 'person', String(body?.['text']));
      if (this.limitSend) {
        const a = this.addMsg(chat.id, 'agent', '', 'error');
        a.errorReason = 'limit-reached';
        return this.json(route, 202, {
          person: { id: person.id, seq: person.seq },
          agent: { id: a.id, seq: a.seq, status: 'error', errorReason: 'limit-reached', provider: this.agentProvider, model: a.model },
          limit: this.limitSend,
        });
      }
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
        agent: { id: agent.id, seq: agent.seq, status: 'streaming', provider: 'openai-compatible', model: agent.model },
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

/** Свои подключения (вкладка «Модели», 3.6): основная, вторая; список моделей — по запросу, с задержкой или отказом. */
class FakeLlm {
  connections: LlmConnection[] = [
    { id: 'conn-main', provider: 'anthropic', name: 'Main', baseUrl: null, keyLast4: 'aaaa', defaultModel: 'm-main', role: 'main', createdAt: '2026-12-21T08:00:00.000Z' },
    { id: 'conn-b', provider: 'openai', name: 'Second', baseUrl: null, keyLast4: 'bbbb', defaultModel: 'm-b2', role: 'secondary', createdAt: '2026-12-21T08:01:00.000Z' },
  ];
  models: Record<string, { id: string; name: string }[]> = {
    'conn-main': [{ id: 'm-main', name: 'Main model' }],
    'conn-b': [
      { id: 'm-b1', name: 'B one' },
      { id: 'm-b2', name: 'B two' },
    ],
  };
  modelsFail: Record<string, { status: number; error: string }> = {};
  delayMs = 0;
  modelCalls: string[] = [];
  failList = false;

  async attach(context: BrowserContext): Promise<void> {
    await context.route(/\/api\/me\/llm-connections(\/.*)?$/, async (route) => {
      const path = new URL(route.request().url()).pathname.slice('/api/me/llm-connections'.length);
      const json = (status: number, body: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (path === '') return this.failList ? json(503, { error: 'keys-unavailable' }) : json(200, { store: 'open', connections: this.connections });
      const m = /^\/([^/]+)\/models$/.exec(path);
      if (!m?.[1]) return json(404, { error: 'not-found' });
      this.modelCalls.push(m[1]);
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      const fail = this.modelsFail[m[1]];
      if (fail) return json(fail.status, { error: fail.error });
      return json(200, { models: this.models[m[1]] ?? [] });
    });
  }
}

async function open(
  fake: FakeChats,
  path: string,
  role: 'master' | 'employee' = 'master',
  viewport = { width: 1280, height: 900 },
  llm: FakeLlm = new FakeLlm(),
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'system-stub-user', value: `${role}:chat${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  await fake.attach(context);
  await llm.attach(context);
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
      expect(await reply.getByTestId('chat-message-model').innerText()).toContain('m-main');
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
    a2.errorReason = 'something-new';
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

describe('выбор и смена модели (3.19)', () => {
  const current = (page: Page) => page.getByTestId('chat-model-current');
  const source = (page: Page) => page.getByTestId('chat-model').getAttribute('data-source');

  it('окно «Новый чат»: видно умолчание; выбор подключения грузит его модели только тогда; чат создаётся со своей моделью', async () => {
    const fake = new FakeChats();
    const llm = new FakeLlm();
    llm.delayMs = 300;
    const { context, page, errors } = await open(fake, '/cabinet/comp', 'master', undefined, llm);
    try {
      await page.getByTestId('comp-new-chat').click();
      const def = page.getByTestId('chat-create-default');
      await expect.poll(() => def.getAttribute('data-state')).toBe('ok');
      expect(await def.innerText()).toBe(`${entry('chatModelDefault').en}: m-main · Main`);
      expect(await page.getByTestId('chat-create-connection').inputValue()).toBe('');
      expect(await page.getByTestId('chat-create-model').count()).toBe(0);
      expect(llm.modelCalls).toEqual([]);
      await page.getByTestId('chat-create-connection').selectOption('conn-b');
      await page.getByTestId('chat-create-model-loading').waitFor();
      // Отправка, пока список не пришёл, — своя причина, запроса нет.
      await page.getByTestId('chat-create-submit').click();
      await expect.poll(() => page.getByTestId('chat-create-error').getAttribute('data-error')).toBe('pick-model');
      expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);
      await expect.poll(() => page.getByTestId('chat-create-model').inputValue()).toBe('m-b2');
      expect(await page.getByTestId('chat-create-model-loading').count()).toBe(0);
      await page.getByTestId('chat-create-model').selectOption('m-b1');
      await page.getByTestId('chat-create-submit').click();
      await page.getByTestId('chat-page').waitFor();
      expect(fake.requests.find((r) => r.method === 'POST' && r.path === '')?.body).toEqual({ connectionId: 'conn-b', model: 'm-b1' });
      await expect.poll(() => source(page)).toBe('own');
      await expect.poll(() => current(page).innerText()).toBe(`m-b1 · Second — ${entry('chatModelOwn').en}`);
      expect(llm.modelCalls).toEqual(['conn-b']);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('окно «Новый чат»: отказ списка моделей и отказ сервера — понятными словами, с полем', async () => {
    const fake = new FakeChats();
    const llm = new FakeLlm();
    llm.modelsFail['conn-b'] = { status: 502, error: 'no-funds' };
    const { context, page } = await open(fake, '/cabinet/comp', 'employee', undefined, llm);
    try {
      await page.getByTestId('comp-new-chat').click();
      await page.getByTestId('chat-create-connection').selectOption('conn-b');
      const listErr = page.getByTestId('chat-create-model-error');
      await expect.poll(() => listErr.getAttribute('data-error')).toBe('no-funds');
      expect(await listErr.innerText()).toBe(entry('chatError_no-funds').en);
      await page.getByTestId('chat-create-connection').selectOption('conn-main');
      await expect.poll(() => page.getByTestId('chat-create-model').inputValue()).toBe('m-main');
      fake.failCreate = { status: 400, error: 'unknown-model', field: 'model' };
      await page.getByTestId('chat-create-submit').click();
      const err = page.getByTestId('chat-create-error');
      await expect.poll(() => err.getAttribute('data-error')).toBe('unknown-model');
      expect(await err.getAttribute('data-field')).toBe('model');
      expect(await err.innerText()).toBe(entry('chatModelError_unknown-model').en);
      // «По умолчанию» — без полей выбора; нет подключений — строка говорит, что модели нет.
      fake.failCreate = null;
      await page.getByTestId('chat-create-connection').selectOption('');
      await page.getByTestId('chat-create-submit').click();
      await page.getByTestId('chat-page').waitFor();
      expect(fake.requests.filter((r) => r.method === 'POST' && r.path === '').at(-1)?.body).toEqual({});
      await expect.poll(() => source(page)).toBe('default');
      await expect.poll(() => current(page).innerText()).toBe(`${entry('chatModelDefault').en}: m-main · Main`);
    } finally {
      await context.close();
    }
    const empty = new FakeLlm();
    empty.connections = [];
    const second = await open(new FakeChats(), '/cabinet/comp', 'employee', undefined, empty);
    try {
      await second.page.getByTestId('comp-new-chat').click();
      await expect.poll(() => second.page.getByTestId('chat-create-default').getAttribute('data-state')).toBe('no-connection');
    } finally {
      await second.context.close();
    }
  });

  it('смена посреди идущего ответа: строка «со следующего ответа», старый ответ остаётся от прежней модели; возврат к умолчанию', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat('Чат');
    fake.next = { chunks: Array.from({ length: 12 }, (_, i) => `кусок${i + 1} `), stepMs: 150 };
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await expect.poll(() => source(page)).toBe('default');
      expect(await page.getByTestId('chat-model-reset').count()).toBe(0);
      await page.getByTestId('chat-input').fill('первый');
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-stop').waitFor();
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').selectOption('conn-b');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-b2');
      await page.getByTestId('chat-model-save').click();
      await page.getByTestId('chat-model-next').waitFor();
      expect(await page.getByTestId('chat-model-next').innerText()).toBe(entry('chatModelNext').en);
      expect(fake.requests.find((r) => r.method === 'PUT')).toMatchObject({ path: `/${chat.id}/model`, body: { connectionId: 'conn-b', model: 'm-b2' } });
      await expect.poll(() => source(page)).toBe('own');
      expect(await page.getByTestId('chat-model-connection').count()).toBe(0);
      const first = agentMsgs(page).last();
      await expect.poll(() => first.getAttribute('data-status'), { timeout: 5_000 }).toBe('done');
      await expect.poll(() => page.getByTestId('chat-model-next').count()).toBe(0);
      expect(await first.getByTestId('chat-message-model').innerText()).toContain('m-main');
      fake.next = { chunks: ['второй'], stepMs: 20 };
      await page.getByTestId('chat-input').fill('второй');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => agentMsgs(page).count()).toBe(2);
      await expect.poll(() => agentMsgs(page).last().getAttribute('data-status'), { timeout: 5_000 }).toBe('done');
      expect(await agentMsgs(page).last().getByTestId('chat-message-model').innerText()).toContain('m-b2');
      expect(await agentMsgs(page).first().getByTestId('chat-message-model').innerText()).toContain('m-main');
      // Без идущего ответа строки «со следующего ответа» нет.
      await page.getByTestId('chat-model-reset').click();
      await expect.poll(() => source(page)).toBe('default');
      expect(fake.requests.some((r) => r.method === 'DELETE' && r.path === `/${chat.id}/model`)).toBe(true);
      expect(await page.getByTestId('chat-model-next').count()).toBe(0);
      expect(await page.getByTestId('chat-model-reset').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('свой выбор чата: выбор открывается с ним, список моделей того же подключения грузится сразу, смена модели внутри подключения', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    chat.connectionId = 'conn-b';
    chat.model = 'm-b1';
    const llm = new FakeLlm();
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, llm);
    try {
      await expect.poll(() => source(page)).toBe('own');
      expect(llm.modelCalls).toEqual([]);
      await page.getByTestId('chat-model-change').click();
      await expect.poll(() => page.getByTestId('chat-model-connection').inputValue()).toBe('conn-b');
      const select = page.getByTestId('chat-model-select');
      await expect.poll(() => select.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))).toEqual(['m-b1', 'm-b2']);
      expect(await select.inputValue()).toBe('m-b1');
      await select.selectOption('m-b2');
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => current(page).innerText()).toBe(`m-b2 · Second — ${entry('chatModelOwn').en}`);
      expect(fake.requests.filter((r) => r.method === 'PUT').map((r) => r.body)).toEqual([{ connectionId: 'conn-b', model: 'm-b2' }]);
      // Открыли выбор ещё раз — к поставщику не идём повторно; ушли на другое подключение и вернулись —
      // модель стоит сразу, «Применить» сохраняет её.
      await page.getByTestId('chat-model-change').click();
      await expect.poll(() => select.inputValue()).toBe('m-b2');
      await page.getByTestId('chat-model-connection').selectOption('conn-main');
      await expect.poll(() => select.inputValue()).toBe('m-main');
      await page.getByTestId('chat-model-connection').selectOption('conn-b');
      expect(await select.inputValue()).toBe('m-b2');
      expect(llm.modelCalls).toEqual(['conn-b', 'conn-main']);
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => fake.requests.filter((r) => r.method === 'PUT').length).toBe(2);
      expect(await page.getByTestId('chat-model-error').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('отказ на смену — причина рядом, выбор остаётся; «Отмена» закрывает выбор', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.failModel = { status: 400, error: 'unknown-connection', field: 'connectionId' };
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').selectOption('conn-main');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-main');
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => page.getByTestId('chat-model-error').getAttribute('data-error')).toBe('unknown-connection');
      expect(await source(page)).toBe('default');
      await page.getByTestId('chat-model-cancel').click();
      expect(await page.getByTestId('chat-model-connection').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('подключение удалено: строка «выберите модель», выбор открыт; отправка — отказ no-connection тем же словом', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    chat.model = 'm-gone';
    chat.connectionMissing = true;
    fake.failSend = { status: 409, error: 'no-connection' };
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await expect.poll(() => source(page)).toBe('missing');
      expect(await page.getByTestId('chat-model-missing').innerText()).toBe(entry('chatModelMissing').en);
      await page.getByTestId('chat-model-connection').waitFor();
      expect(await page.getByTestId('chat-model-change').count()).toBe(0);
      await page.getByTestId('chat-input').fill('привет');
      await page.getByTestId('chat-send').click();
      const err = page.getByTestId('chat-send-error');
      await expect.poll(() => err.getAttribute('data-error')).toBe('no-connection');
      expect(await err.innerText()).toBe(entry('chatModelMissing').en);
      expect(await page.getByTestId('chat-no-model').count()).toBe(0);
      expect(await page.getByTestId('chat-input').inputValue()).toBe('привет');
      // Выбрать модель — и отправка снова доступна.
      fake.failSend = null;
      await page.getByTestId('chat-model-connection').selectOption('conn-b');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-b2');
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => source(page)).toBe('own');
      expect(await page.getByTestId('chat-model-missing').count()).toBe(0);
      expect(await page.getByTestId('chat-send-error').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('ответ с причиной поставщика: «Выбрать другую модель» только у последнего, открывает выбор и ничего не меняет; при обрыве — нет', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    const old = fake.addMsg(chat.id, 'agent', '', 'error');
    old.errorReason = 'bad-key';
    fake.addMsg(chat.id, 'person', 'ещё');
    const last = fake.addMsg(chat.id, 'agent', '', 'error');
    last.errorReason = 'no-funds';
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await expect.poll(() => agentMsgs(page).count()).toBe(2);
      expect(await agentMsgs(page).first().getByTestId('chat-message-switch').count()).toBe(0);
      const sw = agentMsgs(page).last().getByTestId('chat-message-switch');
      expect(await sw.innerText()).toBe(entry('chatModelSwitch').en);
      await sw.click();
      await page.getByTestId('chat-model-connection').waitFor();
      expect(await source(page)).toBe('default');
      expect(fake.requests.some((r) => r.method === 'PUT' || r.method === 'DELETE')).toBe(false);
    } finally {
      await context.close();
    }
    const fake2 = new FakeChats();
    const chat2 = fake2.addChat();
    const cut = fake2.addMsg(chat2.id, 'agent', 'нача', 'error');
    cut.errorReason = 'interrupted';
    const second = await open(fake2, `/cabinet/comp/chats/${chat2.id}`);
    try {
      await second.page.getByTestId('chat-message-error').waitFor();
      expect(await second.page.getByTestId('chat-message-switch').count()).toBe(0);
    } finally {
      await second.context.close();
    }
  });

  it('телефон 390 px, UK: строка модели и открытый выбор без боковой прокрутки', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat('Чат');
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', { width: 390, height: 844 });
    try {
      await page.evaluate(() => fetch('/api/me/language', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"language":"uk"}' }));
      await page.reload();
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').selectOption('conn-b');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-b2');
      expect(await noHScroll(page)).toBe(true);
    } finally {
      await context.close();
    }
  });
});

const LIMIT: LlmLimit = {
  amount: 5_000_000,
  period: 'month',
  currency: 'USD',
  spent: 5_120_000,
  periodStart: '2026-12-01T00:00:00.000Z',
  resetsAt: '2027-01-01T00:00:00.000Z',
  reached: true,
};

describe('Э24 чат: лимит трат и модель без цены (3.20)', () => {
  it('лимит достигнут при отправке: причина, сумма и период из ответа, «Поднять лимит» ведёт на «Модели»; за ответом не следим', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.limitSend = LIMIT;
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-input').fill('привет');
      await page.getByTestId('chat-send').click();
      const last = agentMsgs(page).last();
      await expect.poll(() => last.getByTestId('chat-message-error').getAttribute('data-error')).toBe('limit-reached');
      expect(await last.getByTestId('chat-message-error').innerText()).toBe(entry('chatError_limit-reached').en);
      const line = last.getByTestId('chat-message-limit');
      const text = await line.innerText();
      expect(text).toContain('$5.00');
      expect(text).toContain('$5.12');
      expect(text).toContain(entry('llmLimitPerMonth').en);
      expect(text).not.toContain(entry('chatLimitSpentNow').en);
      expect(await line.getAttribute('data-history')).toBeNull();
      expect(await last.getByTestId('chat-message-switch').count()).toBe(1);
      expect(fake.requests.some((r) => r.path.includes('/updates'))).toBe(false);
      await last.getByTestId('chat-message-raise-limit').click();
      await page.waitForURL('**/cabinet/settings/models');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('из истории: числа — текущие («сейчас потрачено»), подключение — основное при том же поставщике и модели', async () => {
    const fake = new FakeChats();
    fake.agentProvider = 'anthropic';
    const chat = fake.addChat();
    fake.addMsg(chat.id, 'person', 'вопрос');
    const a = fake.addMsg(chat.id, 'agent', '', 'error');
    a.errorReason = 'limit-reached';
    const llm = new FakeLlm();
    llm.connections = llm.connections.map((c) => (c.id === 'conn-main' ? { ...c, limit: LIMIT } : c));
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, llm);
    try {
      const line = agentMsgs(page).last().getByTestId('chat-message-limit');
      await expect.poll(() => line.getAttribute('data-history')).toBe('true');
      expect(await line.innerText()).toContain(entry('chatLimitSpentNow').en);
      expect(await line.innerText()).toContain('$5.12');
    } finally {
      await context.close();
    }
  });

  it('из истории: подключение чата удалено — только причина, основное не подставляется; поставщик другой — тоже', async () => {
    for (const setup of ['missing', 'other-provider'] as const) {
      const fake = new FakeChats();
      fake.agentProvider = setup === 'missing' ? 'anthropic' : 'openai';
      const chat = fake.addChat();
      if (setup === 'missing') {
        chat.model = 'm-main';
        chat.connectionMissing = true;
      }
      fake.addMsg(chat.id, 'person', 'вопрос');
      const a = fake.addMsg(chat.id, 'agent', '', 'error');
      a.errorReason = 'limit-reached';
      const llm = new FakeLlm();
      llm.connections = llm.connections.map((c) => ({ ...c, limit: LIMIT }));
      const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, llm);
      try {
        const last = agentMsgs(page).last();
        await expect.poll(() => last.getByTestId('chat-message-error').getAttribute('data-error')).toBe('limit-reached');
        await last.getByTestId('chat-message-raise-limit').waitFor();
        expect(await last.getByTestId('chat-message-limit').count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it('модель без цены на подключении с лимитом: no-price при отправке, создании чата и смене модели — с полем model', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.failSend = { status: 409, error: 'no-price' };
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-input').fill('привет');
      await page.getByTestId('chat-send').click();
      const sendErr = page.getByTestId('chat-send-error');
      await expect.poll(() => sendErr.getAttribute('data-error')).toBe('no-price');
      expect(await sendErr.innerText()).toBe(entry('chatError_no-price').en);

      fake.failModel = { status: 400, error: 'no-price', field: 'model' };
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').selectOption('conn-main');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-main');
      await page.getByTestId('chat-model-save').click();
      const modelErr = page.getByTestId('chat-model-error');
      await expect.poll(() => modelErr.getAttribute('data-error')).toBe('no-price');
      expect(await modelErr.getAttribute('data-field')).toBe('model');
      expect(await modelErr.innerText()).toBe(entry('chatModelError_no-price').en);

      fake.failCreate = { status: 400, error: 'no-price', field: 'model' };
      await page.goto(base + '/cabinet/comp');
      await page.getByTestId('comp-new-chat').click();
      await page.getByTestId('chat-create-connection').selectOption('conn-main');
      await expect.poll(() => page.getByTestId('chat-create-model').inputValue()).toBe('m-main');
      await page.getByTestId('chat-create-submit').click();
      const createErr = page.getByTestId('chat-create-error');
      await expect.poll(() => createErr.getAttribute('data-error')).toBe('no-price');
      expect(await createErr.getAttribute('data-field')).toBe('model');
    } finally {
      await context.close();
    }
  });
});

describe('Э24 чат: чей лимит на выданном подключении (3.21)', () => {
  const SHARED: LlmConnection = {
    id: 'conn-shared',
    provider: 'anthropic',
    name: 'Office key',
    baseUrl: null,
    keyLast4: null,
    defaultModel: 'm-main',
    role: 'main',
    limit: { ...LIMIT, amount: 2_000_000, spent: 2_300_000 },
    shared: { from: { id: 'owner-1', email: 'owner@example.com' } },
    createdAt: '2026-12-21T08:00:00.000Z',
  };

  it('«Поднять лимит» — только у своего: лимит общий с суммой; у получателя — ни при каком scope', () => {
    expect(canRaiseLimit({ ...LIMIT, scope: 'connection' }, false)).toBe(true);
    expect(canRaiseLimit(LIMIT, false)).toBe(true);
    expect(canRaiseLimit({ ...LIMIT, scope: 'person' }, false)).toBe(false);
    expect(canRaiseLimit({ ...LIMIT, amount: null, spent: null, scope: 'connection' }, false)).toBe(false);
    expect(canRaiseLimit({ ...LIMIT, scope: 'connection' }, true)).toBe(false);
    expect(canRaiseLimit(null, false)).toBe(true);
    expect(canRaiseLimit(null, true)).toBe(false);
  });

  it('получатель дошёл до своего лимита: «Ваш лимит на этом подключении» с суммами, data-scope person, кнопки нет', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.limitSend = { ...LIMIT, scope: 'person' };
    const llm = new FakeLlm();
    llm.connections = [SHARED];
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'employee', undefined, llm);
    try {
      await page.getByTestId('chat-input').fill('привет');
      await page.getByTestId('chat-send').click();
      const last = agentMsgs(page).last();
      const line = last.getByTestId('chat-message-limit');
      await expect.poll(() => line.getAttribute('data-scope')).toBe('person');
      const text = await line.innerText();
      expect(text).toContain(entry('chatLimitPerson').en);
      expect(text).toContain('$5.00');
      expect(text).toContain('$5.12');
      expect(await last.getByTestId('chat-message-raise-limit').count()).toBe(0);
      expect(await last.getByTestId('chat-message-switch').count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('у получателя исчерпан общий лимит владельца: без сумм, data-scope connection, кнопки нет; UK', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.limitSend = { ...LIMIT, amount: null, spent: null, scope: 'connection' };
    const llm = new FakeLlm();
    llm.connections = [{ ...SHARED, limit: null }];
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'employee', undefined, llm);
    try {
      await page.evaluate(() => fetch('/api/me/language', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"language":"uk"}' }));
      await page.reload();
      await page.getByTestId('chat-input').fill('привет');
      await page.getByTestId('chat-send').click();
      const last = agentMsgs(page).last();
      const line = last.getByTestId('chat-message-limit');
      await expect.poll(() => line.getAttribute('data-scope')).toBe('connection');
      const text = await line.innerText();
      expect(text).toContain(entry('chatLimitCommon').uk);
      expect(text).not.toContain('$');
      expect(await last.getByTestId('chat-message-raise-limit').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('из истории на выданном: свой лимит исчерпан — строка person; не исчерпан — только причина; кнопки нет', async () => {
    for (const reached of [true, false]) {
      const fake = new FakeChats();
      fake.agentProvider = 'anthropic';
      const chat = fake.addChat();
      fake.addMsg(chat.id, 'person', 'вопрос');
      const a = fake.addMsg(chat.id, 'agent', '', 'error');
      a.errorReason = 'limit-reached';
      const llm = new FakeLlm();
      llm.connections = [{ ...SHARED, limit: { ...LIMIT, reached } }];
      const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'employee', undefined, llm);
      try {
        const last = agentMsgs(page).last();
        await expect.poll(() => last.getByTestId('chat-message-error').getAttribute('data-error')).toBe('limit-reached');
        await last.getByTestId('chat-message-switch').waitFor();
        if (reached) await expect.poll(() => last.getByTestId('chat-message-limit').getAttribute('data-scope')).toBe('person');
        else expect(await last.getByTestId('chat-message-limit').count()).toBe(0);
        expect(await last.getByTestId('chat-message-raise-limit').count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it('право на выданное забрали, своих подключений нет: в истории только причина и «Выбрать другую модель», без «Поднять лимит»', async () => {
    const fake = new FakeChats();
    fake.agentProvider = 'anthropic';
    const chat = fake.addChat();
    fake.addMsg(chat.id, 'person', 'вопрос');
    const a = fake.addMsg(chat.id, 'agent', '', 'error');
    a.errorReason = 'limit-reached';
    const llm = new FakeLlm();
    llm.connections = [];
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'employee', undefined, llm);
    try {
      const last = agentMsgs(page).last();
      await last.getByTestId('chat-message-switch').waitFor();
      expect(await last.getByTestId('chat-message-raise-limit').count()).toBe(0);
      expect(await last.getByTestId('chat-message-limit').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('выбор модели: выданное — в том же списке с подписью «имя · от почта»', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    const llm = new FakeLlm();
    llm.connections = [...llm.connections, { ...SHARED, role: null }];
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'employee', undefined, llm);
    try {
      await page.getByTestId('chat-model-change').click();
      const option = page.getByTestId('chat-model-connection').locator('option[value="conn-shared"]');
      await expect.poll(() => option.textContent()).toBe(`Office key · ${entry('chatSharedFrom').en} owner@example.com`);
    } finally {
      await context.close();
    }
  });
});
