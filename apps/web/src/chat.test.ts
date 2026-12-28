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
import type { Browser, BrowserContext, Page, Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { ERROR_REASONS } from '../../server/src/chats';
import { ApiError, type Agent, type AnswerCut, type Chat, type ChatLimit, type ChatMessage, type LlmConnection, type LlmLimit, type MessageStatus, type SkillStop, type SkillUsed } from './api';
import { canRaiseLimit, CHAT_ERRORS, chatReason, chatRequestError, createError } from './chat';
import { CHOICE_ERRORS, choiceError, choiceText, PROVIDER_REASONS } from './chat-model';
import { agentFail, agentFailText } from './agents';
import { entry } from './i18n';
import { launchWarmBrowser } from './test-browser';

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
  browser = await launchWarmBrowser(base);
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
  /** Записи памяти и созданные агенты (3.13, 3.14) — только в истории, не в «что нового». */
  memoryUsed?: { ref: string; title: string }[];
    skillsUsed?: SkillUsed[];
  agentsCreated?: { id: string; name: string }[];
  /** Лимит на момент отказа и обрыв у поставщика (3.24). */
  limit?: ChatLimit;
  cut?: AnswerCut;
}

const STOP: SkillStop = { key: 'k-1', title: 'Тон', state: 'closed', source: 'here' };
const pos = (text: string): number => text.length * 7 + 3;

class FakeChats {
  chats: Chat[] = [];
  msgs = new Map<string, FakeMsg[]>();
  seq = 0;
  /** Следующий ответ агента: куски, шаг, ошибка в конце. */
  next: {
    chunks: string[];
    stepMs: number;
    error?: string;
    memoryUsed?: { ref: string; title: string }[];
    skillsUsed?: SkillUsed[];
    agentsCreated?: { id: string; name: string }[];
    cut?: AnswerCut;
    limit?: ChatLimit;
  } = { chunks: ['Ответ ', 'агента.'], stepMs: 50 };
  /** Агенты (3.23): чья модель отвечает — modelSource по модели агента чата. */
  agents: FakeAgents | null = null;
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
  /** Причины остановки из-за скиллов (6.51); null — сервер о них не знает. */
  stops: SkillStop[] | null = null;
  /** Придержать следующий ответ на такой запрос: что в нём, решено сразу, приходит он после open. */
  held: { method: string; path: string; caught: boolean; gate: Promise<void> } | null = null;
  hold(method: string, path: string): { caught: () => boolean; open: () => void } {
    let open = (): void => undefined;
    const held = { method, path, caught: false, gate: new Promise<void>((r) => (open = r)) };
    this.held = held;
    return { caught: () => held.caught, open };
  }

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
      memoryUsed: m.memoryUsed ?? [],
      ...(m.skillsUsed ? { skillsUsed: m.skillsUsed } : {}),
      agentsCreated: m.agentsCreated ?? [],
      limit: m.limit ?? null,
      cut: m.status === 'done' ? (m.cut ?? null) : null,
      createdAt: '2026-12-21T08:00:00.000Z',
    };
  }

  /** Объект чата, как отдаёт сервер 3.14: modelSource — свой выбор, модель агента или умолчание. */
  chatJson(c: Chat): Chat {
    const agent = this.agents?.list.find((a) => a.id === c.agentId);
    const modelSource = c.model !== null && c.model !== undefined ? 'chat' : agent?.model ? 'agent' : 'default';
    return { ...c, modelSource };
  }

  async attach(context: BrowserContext): Promise<void> {
    await context.route(/\/api\/chats(\/.*)?(\?.*)?$/, (route) => this.handle(route));
  }

  private async json(route: Route, status: number, body: unknown): Promise<void> {
    const text = JSON.stringify(body);
    const { held } = this;
    if (held && !held.caught && held.method === route.request().method() && held.path === new URL(route.request().url()).pathname) {
      held.caught = true;
      await held.gate;
    }
    return route.fulfill({ status, contentType: 'application/json', body: text });
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.slice('/api/chats'.length);
    const method = req.method();
    const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
    this.requests.push({ method, path: path + url.search, body });
    if (path === '' && method === 'GET') return this.json(route, 200, { chats: this.chats.map((c) => this.chatJson(c)), nextCursor: null, titlesLocked: false });
    if (path === '' && method === 'POST') {
      if (this.failCreate) return this.json(route, this.failCreate.status, { error: this.failCreate.error, field: this.failCreate.field });
      const c = this.addChat(typeof body?.['title'] === 'string' ? body['title'] : null);
      if (typeof body?.['agentId'] === 'string') c.agentId = body['agentId'];
      if (typeof body?.['connectionId'] === 'string') {
        c.connectionId = body['connectionId'];
        c.model = String(body['model']);
      }
      return this.json(route, 201, { chat: this.chatJson(c) });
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
      return this.json(route, 200, { chat: this.chatJson(c) });
    }
    const m = /^\/([^/]+)(\/messages|\/stop)?(?:\/([^/]+)\/updates)?$/.exec(path);
    const chat = this.chats.find((c) => c.id === m?.[1]);
    if (!m || !chat) return this.json(route, 404, { error: 'not-found' });
    const list = this.msgs.get(chat.id) ?? [];
    if (!m[2]) return this.json(route, 200, { chat: { ...this.chatJson(chat), ...(this.stops ? { skillStops: this.stops } : {}), runningMessageId: list.find((x) => x.status === 'streaming')?.id ?? null } });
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
            cut: msg.status === 'done' ? (msg.cut ?? null) : null,
            limit: msg.limit ?? null,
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
      if (this.next.cut) agent.cut = this.next.cut;
      if (this.next.limit) agent.limit = this.next.limit;
      if (this.next.memoryUsed) agent.memoryUsed = this.next.memoryUsed;
      if (this.next.skillsUsed) agent.skillsUsed = this.next.skillsUsed;
      if (this.next.agentsCreated) agent.agentsCreated = this.next.agentsCreated;
      chat.lastMessageAt = new Date().toISOString();
      return this.json(route, 202, {
        person: { id: person.id, seq: person.seq },
        agent: { id: agent.id, seq: agent.seq, status: 'streaming', provider: 'openai-compatible', model: agent.model },
      });
    }
    if (this.failMessages) return this.json(route, this.failMessages.status, { error: this.failMessages.error });
    // Окно из журнала и страница новее (3.16, #229 7928511351 п. 4): от новых к старым, как остальные страницы.
    const limit = Number(url.searchParams.get('limit') ?? '50');
    const afterQ = url.searchParams.get('after');
    const around = url.searchParams.get('around');
    if (afterQ !== null) {
      const newer = list.filter((x) => x.seq > Number(afterQ));
      const page = newer.slice(0, limit);
      const top = page.at(-1);
      return this.json(route, 200, {
        messages: [...page].reverse().map((x) => this.view(x)),
        nextBefore: page[0] ? page[0].seq : null,
        nextAfter: newer.length > limit && top ? top.seq : null,
      });
    }
    if (around !== null) {
      const at = list.findIndex((x) => x.id === around);
      if (at < 0) return this.json(route, 404, { error: 'not-found' });
      const half = Math.floor((limit - 1) / 2);
      const newer = list.slice(at + 1, at + 1 + half);
      const older = list.slice(Math.max(0, at + 1 - (limit - newer.length)), at + 1);
      const window = [...older, ...newer];
      const top = window.at(-1);
      return this.json(route, 200, {
        messages: [...window].reverse().map((x) => this.view(x)),
        nextBefore: older.length > 0 && (older[0]?.seq ?? 0) > (list[0]?.seq ?? 0) ? (older[0]?.seq ?? null) : null,
        nextAfter: at + 1 + half < list.length && top ? top.seq : null,
        focus: around,
      });
    }
    const before = url.searchParams.get('before');
    const newest = [...list].reverse().filter((x) => before === null || x.seq < Number(before));
    const page = newest.slice(0, 50);
    const rest = newest.length > 50;
    return this.json(route, 200, { messages: page.map((x) => this.view(x)), nextBefore: rest ? (page.at(-1)?.seq ?? null) : null });
  }
}

/** Агенты (сервер 3.14, #227 7927789034): список без подсказки, подсказка — только у одного агента; заперто — 423/409. */
class FakeAgents {
  list: Agent[] = [
    { id: 'agent-1', name: 'Помощник', isDefault: true, connectionId: null, model: null, connectionMissing: false, hasPrompt: false },
  ];
  prompts = new Map<string, string>();
  /** Хранилище личного: заперто (423) или код не создан (409) — подсказку не прочесть и не сменить. */
  lock: 'closed' | 'absent' | null = null;
  fail: Partial<Record<'list' | 'create' | 'patch' | 'model' | 'chat', { status: number; error: string; field?: string }>> = {};
  requests: { method: string; path: string; body: unknown }[] = [];
  seq = 0;

  add(name: string, extra: Partial<Agent> = {}): Agent {
    const a: Agent = { id: `a0000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`, name, isDefault: false, connectionId: null, model: null, connectionMissing: false, hasPrompt: false, ...extra };
    this.list.push(a);
    return a;
  }

  async attach(context: BrowserContext): Promise<void> {
    await context.route(/\/api\/agents(\/.*)?$/, async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname.slice('/api/agents'.length);
      const method = req.method();
      const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
      this.requests.push({ method, path, body });
      const json = (status: number, b: unknown) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
      const locked = (): Promise<void> => (this.lock === 'closed' ? json(423, { error: 'personal-closed' }) : json(409, { error: 'not-created' }));
      if (path === '') {
        if (method === 'POST') {
          const f = this.fail.create;
          if (f) return json(f.status, { error: f.error, field: f.field });
          const a = this.add(String(body?.['name']), {
            hasPrompt: typeof body?.['prompt'] === 'string',
            connectionId: typeof body?.['connectionId'] === 'string' ? body['connectionId'] : null,
            model: typeof body?.['model'] === 'string' ? body['model'] : null,
          });
          if (typeof body?.['prompt'] === 'string') this.prompts.set(a.id, body['prompt']);
          return json(201, { agent: a });
        }
        if (this.fail.list) return json(this.fail.list.status, { error: this.fail.list.error });
        return json(200, { agents: this.list });
      }
      const m = /^\/([^/]+)(\/model)?$/.exec(path);
      const a = this.list.find((x) => x.id === m?.[1]);
      if (!m || !a) return json(404, { error: 'not-found' });
      if (m[2]) {
        if (this.fail.model) return json(this.fail.model.status, { error: this.fail.model.error, field: this.fail.model.field });
        if (method === 'PUT') {
          a.connectionId = String(body?.['connectionId']);
          a.model = String(body?.['model']);
        } else {
          a.connectionId = null;
          a.model = null;
        }
        a.connectionMissing = false;
        return json(200, { agent: a });
      }
      if (method === 'GET') {
        if (a.hasPrompt && this.lock) return locked();
        return json(200, { agent: { ...a, prompt: this.prompts.get(a.id) ?? null } });
      }
      if (this.fail.patch) return json(this.fail.patch.status, { error: this.fail.patch.error, field: this.fail.patch.field });
      if (body && 'prompt' in body && this.lock) return locked();
      if (typeof body?.['name'] === 'string') a.name = body['name'];
      if (body && 'prompt' in body) {
        const p = body['prompt'];
        if (typeof p === 'string' && p.trim() !== '') this.prompts.set(a.id, p);
        else this.prompts.delete(a.id);
        a.hasPrompt = this.prompts.has(a.id);
      }
      return json(200, { agent: a });
    });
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
  agents: FakeAgents = fake.agents ?? new FakeAgents(),
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'system-stub-user', value: `${role}:chat${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  fake.agents = agents;
  await fake.attach(context);
  await llm.attach(context);
  await agents.attach(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + path);
  await page.locator('main').waitFor();
  return { context, page, errors };
}

/**
 * Жать, пока кнопка есть. Пока страница грузится, кнопка стоит выключенной, а с последней страницей исчезает: нажатие, начатое
 * в этот миг, ждало бы её до конца срока теста (0.30). Поэтому оно короткое; кнопка, которая не нажимается, но осталась, — по-прежнему срок теста.
 */
const pressUntilGone = async (page: Page, testId: string): Promise<void> => {
  const button = page.getByTestId(testId);
  while ((await button.count()) > 0) {
    await button.click({ timeout: 300 }).catch(() => undefined);
    await page.waitForTimeout(50);
  }
};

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
      await pressUntilGone(page, 'chat-history-more');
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

  it('модель сменили, пока экран перечитывал чат после ответа: на экране новая, причина остановки свежая (6.127)', async () => {
    const fake = new FakeChats();
    fake.stops = [];
    const chat = fake.addChat('Чат');
    const at = `/api/chats/${chat.id}`;
    fake.next = { chunks: ['ответ'], stepMs: 20 };
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    const ask = async (text: string): Promise<void> => {
      await page.getByTestId('chat-input').fill(text);
      await page.getByTestId('chat-send').click();
    };
    const pick = async (): Promise<void> => {
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').selectOption('conn-b');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-b2');
      await page.getByTestId('chat-model-save').click();
    };
    const reads = (): number => fake.requests.filter((r) => r.method === 'GET' && r.path === `/${chat.id}`).length;
    const stops = page.locator('[data-testid=chat-skill-stop][data-where=input]');
    try {
      await expect.poll(() => source(page)).toBe('default');
      // Чат прочитан с прежней моделью, ответ в пути; человек меняет модель, и только потом он приходит.
      const reread = fake.hold('GET', at);
      await ask('первый');
      await expect.poll(reread.caught).toBe(true);
      await pick();
      await expect.poll(() => source(page)).toBe('own');
      const before = reads();
      fake.stops = [STOP];
      reread.open();
      await stops.waitFor();
      expect(reads()).toBe(before + 1);
      expect(await source(page)).toBe('own');
      // То же с возвратом к умолчанию.
      const again = fake.hold('GET', at);
      await ask('второй');
      await expect.poll(again.caught).toBe(true);
      await page.getByTestId('chat-model-reset').click();
      await expect.poll(() => source(page)).toBe('default');
      fake.stops = [];
      again.open();
      await expect.poll(() => stops.count()).toBe(0);
      expect(await source(page)).toBe('default');
      // Наоборот: чат перечитан, пока шла смена модели. Ответ на смену причин не несёт и свежую не стирает.
      const change = fake.hold('PUT', `${at}/model`);
      await pick();
      await expect.poll(change.caught).toBe(true);
      fake.stops = [STOP];
      await ask('третий');
      await stops.waitFor();
      change.open();
      await expect.poll(() => page.getByTestId('chat-model-connection').count()).toBe(0);
      expect(await source(page)).toBe('own');
      expect(await stops.count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 15_000);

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

  it('имя модели руками: в чате и в новом чате; негодное имя не уходит; вписанную модель открытие списка не подменяет (Т02.47)', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    chat.connectionId = 'conn-b';
    chat.model = 'typed/old-1';
    const llm = new FakeLlm();
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, llm);
    try {
      await page.getByTestId('chat-model-change').click();
      const field = page.getByTestId('chat-model-select-name');
      // Модели нет в списке поставщика: её вписали, поле открыто с ней.
      await expect.poll(() => field.inputValue()).toBe('typed/old-1');
      await page.getByTestId('chat-model-select-manual').click();
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-b2');
      await page.getByTestId('chat-model-select-manual').click();
      expect(await field.inputValue()).toBe('');
      await field.fill('две модели');
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => page.getByTestId('chat-model-error').getAttribute('data-error')).toBe('pick-model');
      expect(fake.requests.some((r) => r.method === 'PUT')).toBe(false);
      await field.fill(' typed/new-2 ');
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => current(page).innerText()).toContain('typed/new-2');
      expect(fake.requests.filter((r) => r.method === 'PUT').map((r) => r.body)).toEqual([{ connectionId: 'conn-b', model: 'typed/new-2', manual: true }]);

      // Новый чат, список не пришёл: поле имени открыто сразу.
      llm.modelsFail['conn-main'] = { status: 502, error: 'provider-unavailable' };
      await page.goto(`${base}/cabinet/comp`);
      await page.getByTestId('comp-new-chat').click();
      await page.getByTestId('chat-create-connection').selectOption('conn-main');
      await page.getByTestId('chat-create-model-name').fill('vendor/any');
      expect(await page.getByTestId('chat-create-model-error').getAttribute('data-error')).toBe('provider-unavailable');
      await page.getByTestId('chat-create-submit').click();
      await page.getByTestId('chat-page').waitFor();
      expect(fake.requests.filter((r) => r.method === 'POST' && r.path === '').at(-1)?.body).toEqual({ connectionId: 'conn-main', model: 'vendor/any', manual: true });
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
      expect(fake.requests.some((r) => r.path.endsWith('/model'))).toBe(false);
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
    const llm = new FakeLlm();
    llm.connections = llm.connections.map((c) => (c.id === 'conn-main' ? { ...c, limit: LIMIT } : c));
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, llm);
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
      expect(text).toContain(entry('chatLimitUsed').en);
      expect(await line.getAttribute('data-at')).toBe('then');
      expect(await last.getByTestId('chat-message-switch').count()).toBe(1);
      expect(fake.requests.some((r) => r.path.includes('/updates'))).toBe(false);
      await last.getByTestId('chat-message-raise-limit').click();
      await page.waitForURL('**/cabinet/settings/models');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('старое сообщение (З6): числа на момент отказа, нынешние не подставляются; лимит подняли — кнопки нет, исчерпан — есть', async () => {
    for (const reached of [true, false]) {
      const fake = new FakeChats();
      const chat = fake.addChat();
      for (const spent of [5_000_001, 5_120_000]) {
        fake.addMsg(chat.id, 'person', 'вопрос');
        const a = fake.addMsg(chat.id, 'agent', '', 'error');
        a.errorReason = 'limit-reached';
        a.limit = { scope: 'connection', amount: 5_000_000, period: 'month', spent, resetsAt: LIMIT.resetsAt };
      }
      const llm = new FakeLlm();
      const now = reached ? { ...LIMIT, spent: 5_990_000 } : { ...LIMIT, amount: 90_000_000, spent: 70_000, reached: false };
      llm.connections = llm.connections.map((c) => (c.id === 'conn-main' ? { ...c, limit: now } : c));
      const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, llm);
      try {
        const lines = page.getByTestId('chat-message-limit');
        await expect.poll(() => lines.count()).toBe(2);
        const text = (await lines.allInnerTexts()).join(' ');
        expect(text).toContain('$5.00');
        expect(text).toContain('$5.12');
        expect(text).not.toMatch(/\$90|\$0\.07|\$5\.99/);
        await agentMsgs(page).last().getByTestId('chat-message-switch').waitFor();
        // Кнопка — только у последнего ответа.
        await expect.poll(() => page.getByTestId('chat-message-raise-limit').count()).toBe(reached ? 1 : 0);
      } finally {
        await context.close();
      }
    }
  });

  it('сообщение без снимка лимита: только причина, без чисел; подключение чата удалено — и без кнопки', async () => {
    for (const missing of [true, false]) {
      const fake = new FakeChats();
      const chat = fake.addChat();
      if (missing) {
        chat.model = 'm-main';
        chat.connectionMissing = true;
      }
      fake.addMsg(chat.id, 'person', 'вопрос');
      fake.addMsg(chat.id, 'agent', '', 'error').errorReason = 'limit-reached';
      const llm = new FakeLlm();
      llm.connections = llm.connections.map((c) => ({ ...c, limit: LIMIT }));
      const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, llm);
      try {
        const last = agentMsgs(page).last();
        await last.getByTestId('chat-message-switch').waitFor();
        await expect.poll(() => last.getByTestId('chat-message-raise-limit').count()).toBe(missing ? 0 : 1);
        expect(await last.getByTestId('chat-message-limit').count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it('лимит кончился посреди ответа: снимок приходит с последним куском, строка есть без перечитывания', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.next = { chunks: ['Начало'], stepMs: 50, error: 'limit-reached', limit: LIMIT };
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-input').fill('привет');
      await page.getByTestId('chat-send').click();
      expect(await agentMsgs(page).last().getByTestId('chat-message-limit').innerText()).toContain('$5.12');
    } finally {
      await context.close();
    }
  });

  it('модель без памяти и инструментов (З7): пояснение в строке модели, после смены модели уходит; без поля его нет', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    chat.tools = false;
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      const note = page.getByTestId('chat-model-no-tools');
      await note.waitFor();
      expect(await note.innerText()).toBe(entry('chatNoTools').en);
      for (const tools of [true, null, undefined]) {
        if (tools === undefined) delete chat.tools;
        else chat.tools = tools;
        await page.reload();
        await page.getByTestId('chat-model-current').waitFor();
        expect(await note.count()).toBe(0);
      }
      chat.tools = false;
      await page.reload();
      await note.waitFor();
      chat.tools = true;
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').selectOption('conn-main');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-main');
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => note.count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('оборванный ответ (З5): строка сразу после потока и после перезагрузки, своя у предела длины и у фильтра; у целого её нет', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat();
    fake.addMsg(chat.id, 'person', 'вопрос');
    fake.addMsg(chat.id, 'agent', 'Целый ответ.');
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await agentMsgs(page).last().waitFor();
      expect(await page.getByTestId('chat-message-cut').count()).toBe(0);
      for (const [cut, key] of [['length', 'chatCutLength'], ['filter', 'chatCutFilter']] as const) {
        fake.next = { chunks: ['Начало ', 'и обрыв'], stepMs: 50, cut };
        await page.getByTestId('chat-input').fill('ещё');
        await page.getByTestId('chat-send').click();
        const line = page.locator(`[data-testid="chat-message-cut"][data-cut="${cut}"]`);
        await line.waitFor();
        expect(await line.innerText()).toBe(entry(key).en);
        await page.reload();
        await line.waitFor();
      }
      expect(await page.getByTestId('chat-message-cut').count()).toBe(2);
    } finally {
      await context.close();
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

  it('«Поднять лимит» — только пока лимит исчерпан и только у своего подключения', () => {
    const chat = new FakeChats().addChat();
    const own = { ...(new FakeLlm().connections[0] as LlmConnection), limit: LIMIT };
    const at = (scope: 'person' | 'connection', amount: number | null = 5_000_000): ChatLimit => ({ ...LIMIT, scope, amount });
    const can = (limit: ChatLimit | null, conns: LlmConnection[] | null, c: Partial<Chat> = {}): boolean =>
      canRaiseLimit({ provider: 'anthropic', limit }, { ...chat, ...c }, conns);
    expect(can(at('connection'), [own])).toBe(true);
    expect(can(null, [own])).toBe(true);
    expect(can(at('person'), [own])).toBe(false);
    expect(can(at('connection', null), [own])).toBe(false);
    // Подняли, сняли, список ещё не пришёл, подключение чужое или удалено.
    expect(can(at('connection'), [{ ...own, limit: { ...LIMIT, reached: false } }])).toBe(false);
    expect(can(at('connection'), [{ ...own, limit: null }])).toBe(false);
    expect(can(at('connection'), null)).toBe(false);
    expect(can(at('connection'), [SHARED])).toBe(false);
    expect(can(at('connection'), [own], { connectionMissing: true })).toBe(false);
    // Своё подключение чата важнее основного; отвечает модель агента — своё того же поставщика.
    expect(can(at('connection'), [own, { ...own, id: 'x', role: null, limit: null }], { connectionId: 'x' })).toBe(false);
    expect(can(at('connection'), [{ ...own, role: null }], { modelSource: 'agent' })).toBe(true);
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

// ——— Карточка 3.23 (#238; метки 7938002822, принято 7938010821): агенты, сообщение агента, чья модель, журнал → место ———

describe('3.23: отказы агента без браузера', () => {
  it('поле отказа: из ответа сервера; у причин модели — model / connectionId; у каждого — текст EN и UK', () => {
    expect(agentFail(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'name'))).toEqual({ code: 'bad-request', field: 'name' });
    expect(agentFail(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'prompt'))).toEqual({ code: 'bad-request', field: 'prompt' });
    expect(agentFail(new ApiError(400, 'unknown-connection'))).toEqual({ code: 'unknown-connection', field: 'connectionId' });
    expect(agentFail(new ApiError(400, 'unknown-model'))).toEqual({ code: 'unknown-model', field: 'model' });
    expect(agentFail(new ApiError(400, 'no-price'))).toEqual({ code: 'no-price', field: 'model' });
    expect(agentFail(new ApiError(429, 'too-many'))).toEqual({ code: 'too-many' });
    expect(agentFail(new ApiError(404, 'not-found'))).toEqual({ code: 'not-found' });
    expect(agentFail(new Error('network'))).toEqual({ code: 'failed' });
    for (const code of CHOICE_ERRORS)
      for (const field of [undefined, 'name', 'prompt']) {
        const t = entry(agentFailText(field ? { code, field } : { code }));
        expect(t.en.trim()).not.toBe('');
        expect(t.uk.trim()).not.toBe('');
      }
    expect(agentFailText({ code: 'bad-request', field: 'name' })).toBe('agentError_name');
    expect(agentFailText({ code: 'not-found' })).toBe('agentNotFound');
  });
});

describe('Э23 комп и страница агента (3.23, Т05.04)', () => {
  const agentRow = (page: Page, name: string) => page.getByTestId('comp-agent').filter({ hasText: name });

  it('список агентов: основной с меткой и моделью; «Новый агент» — имя, подсказка, модель → страница агента', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    agents.add('Юрист', { connectionId: 'conn-b', model: 'm-b1' });
    const { context, page, errors } = await open(fake, '/cabinet/comp', 'master', undefined, new FakeLlm(), agents);
    try {
      await expect.poll(() => page.getByTestId('comp-agent').count()).toBe(2);
      expect(await page.getByTestId('comp-agent').first().getAttribute('data-default')).toBe('true');
      expect(await agentRow(page, 'Юрист').innerText()).toContain('m-b1 · Second');
      expect(await page.getByTestId('comp-agents-loading').count()).toBe(0);
      await page.getByTestId('comp-new-agent').click();
      await page.getByTestId('agent-create').waitFor();
      await page.getByTestId('agent-create-name').fill('  Аналитик  ');
      await page.getByTestId('agent-create-prompt').fill('Отвечай таблицей.');
      expect(await page.getByTestId('agent-create-prompt-count').innerText()).toBe('17 / 20,000');
      await page.getByTestId('agent-create-connection').selectOption('conn-b');
      await expect.poll(() => page.getByTestId('agent-create-model').inputValue()).toBe('m-b2');
      await page.getByTestId('agent-create-submit').click();
      await page.getByTestId('agent-page').waitFor();
      const made = agents.list.at(-1) as Agent;
      expect(agents.requests.find((r) => r.method === 'POST')?.body).toEqual({ name: 'Аналитик', prompt: 'Отвечай таблицей.', connectionId: 'conn-b', model: 'm-b2' });
      expect(new URL(page.url()).pathname).toBe(`/cabinet/comp/agents/${made.id}`);
      expect(await page.getByTestId('agent-name').inputValue()).toBe('Аналитик');
      expect(await page.getByTestId('agent-prompt').inputValue()).toBe('Отвечай таблицей.');
      expect(await page.getByTestId('agent-model').getAttribute('data-source')).toBe('own');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('«Новый агент»: пустое имя и модель без списка — на месте, без запроса; отказ сервера — у поля; Esc закрывает', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const llm = new FakeLlm();
    llm.delayMs = 400;
    const { context, page } = await open(fake, '/cabinet/comp', 'master', undefined, llm, agents);
    try {
      await page.getByTestId('comp-new-agent').click();
      await page.getByTestId('agent-create-name').fill('   ');
      await page.getByTestId('agent-create-submit').click();
      const err = page.getByTestId('agent-create-error');
      await expect.poll(() => err.getAttribute('data-error')).toBe('bad-request');
      expect(await err.getAttribute('data-field')).toBe('name');
      expect(await err.innerText()).toBe(entry('agentError_name').en);
      await page.getByTestId('agent-create-name').fill('Агент');
      await page.getByTestId('agent-create-prompt').fill('x'.repeat(20_001));
      await page.getByTestId('agent-create-submit').click();
      await expect.poll(() => err.getAttribute('data-field')).toBe('prompt');
      await page.getByTestId('agent-create-prompt').fill('');
      await page.getByTestId('agent-create-connection').selectOption('conn-b');
      await page.getByTestId('agent-create-submit').click();
      await expect.poll(() => err.getAttribute('data-error')).toBe('pick-model');
      expect(agents.requests.some((r) => r.method === 'POST')).toBe(false);
      await expect.poll(() => page.getByTestId('agent-create-model').inputValue()).toBe('m-b2');
      agents.fail.create = { status: 400, error: 'unknown-model', field: 'model' };
      await page.getByTestId('agent-create-submit').click();
      await expect.poll(() => err.getAttribute('data-error')).toBe('unknown-model');
      expect(await err.getAttribute('data-field')).toBe('model');
      agents.fail.create = { status: 429, error: 'too-many' };
      await page.getByTestId('agent-create-submit').click();
      await expect.poll(() => err.getAttribute('data-error')).toBe('too-many');
      await page.keyboard.press('Escape');
      await expect.poll(() => page.getByTestId('agent-create').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('«Новый агент»: имя модели вписано руками — уходит с отметкой manual (Т02.47)', async () => {
    const agents = new FakeAgents();
    const { context, page } = await open(new FakeChats(), '/cabinet/comp', 'master', undefined, new FakeLlm(), agents);
    try {
      await page.getByTestId('comp-new-agent').click();
      await page.getByTestId('agent-create-name').fill('Агент');
      await page.getByTestId('agent-create-connection').selectOption('conn-b');
      await page.getByTestId('agent-create-model-manual').click();
      await page.getByTestId('agent-create-model-name').fill('vendor/any');
      await page.getByTestId('agent-create-submit').click();
      await expect.poll(() => agents.requests.find((r) => r.method === 'POST')?.body).toMatchObject({ connectionId: 'conn-b', model: 'vendor/any', manual: true });
    } finally {
      await context.close();
    }
  });

  it('список не получен — понятная строка и «Ещё раз»', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    agents.fail.list = { status: 503, error: 'unavailable' };
    const { context, page } = await open(fake, '/cabinet/comp', 'master', undefined, new FakeLlm(), agents);
    try {
      const err = page.getByTestId('comp-agents-error');
      await expect.poll(() => err.getAttribute('data-error')).toBe('failed');
      delete agents.fail.list;
      await page.getByTestId('comp-agents-retry').click();
      await expect.poll(() => page.getByTestId('comp-agent').count()).toBe(1);
      expect(await err.count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('страница агента: имя и подсказка правятся, после перезагрузки на месте; «Прибрать подсказку»; длиннее 20 000 — на месте', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const a = agents.add('Писатель');
    const { context, page, errors } = await open(fake, `/cabinet/comp/agents/${a.id}`, 'master', undefined, new FakeLlm(), agents);
    try {
      await page.getByTestId('agent-page').waitFor();
      expect(await page.getByTestId('agent-prompt').inputValue()).toBe('');
      expect(await page.getByTestId('agent-prompt-clear').count()).toBe(0);
      await page.getByTestId('agent-name').fill('Редактор');
      await page.getByTestId('agent-name-save').click();
      await expect.poll(() => page.getByTestId('agent-saved').getAttribute('data-what')).toBe('name');
      await expect.poll(() => page.locator('h1').innerText()).toBe('Редактор');
      await page.getByTestId('agent-prompt').fill('Пиши коротко.');
      await page.getByTestId('agent-prompt-save').click();
      await expect.poll(() => page.getByTestId('agent-saved').getAttribute('data-what')).toBe('prompt');
      expect(agents.requests.filter((r) => r.method === 'PATCH').map((r) => r.body)).toEqual([{ name: 'Редактор' }, { prompt: 'Пиши коротко.' }]);
      await page.reload();
      await page.getByTestId('agent-page').waitFor();
      expect(await page.getByTestId('agent-name').inputValue()).toBe('Редактор');
      expect(await page.getByTestId('agent-prompt').inputValue()).toBe('Пиши коротко.');
      await page.getByTestId('agent-prompt-clear').click();
      await expect.poll(() => page.getByTestId('agent-prompt').inputValue()).toBe('');
      expect(agents.prompts.has(a.id)).toBe(false);
      await expect.poll(() => page.getByTestId('agent-prompt-clear').count()).toBe(0);
      // 20 001 знак: отказ на месте, запроса нет; счётчик показывает перебор.
      const patches = agents.requests.filter((r) => r.method === 'PATCH').length;
      await page.getByTestId('agent-prompt').fill('я'.repeat(20_001));
      expect(await page.getByTestId('agent-prompt-count').getAttribute('data-over')).toBe('true');
      await page.getByTestId('agent-prompt-save').click();
      await expect.poll(() => page.getByTestId('agent-error').getAttribute('data-field')).toBe('prompt');
      expect(agents.requests.filter((r) => r.method === 'PATCH').length).toBe(patches);
      // Пустое имя — на месте.
      await page.getByTestId('agent-name').fill('');
      await page.getByTestId('agent-name-save').click();
      await expect.poll(() => page.getByTestId('agent-error').getAttribute('data-field')).toBe('name');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('модель агента ставится с проверкой как у чата и снимается; отказ — у поля', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const a = agents.add('Переводчик');
    const { context, page } = await open(fake, `/cabinet/comp/agents/${a.id}`, 'master', undefined, new FakeLlm(), agents);
    try {
      const bar = page.getByTestId('agent-model');
      await expect.poll(() => bar.getAttribute('data-source')).toBe('default');
      await expect.poll(() => page.getByTestId('agent-model-current').innerText()).toBe(`${entry('chatModelDefault').en}: m-main · Main`);
      expect(await page.getByTestId('agent-model-reset').count()).toBe(0);
      await page.getByTestId('agent-model-change').click();
      await page.getByTestId('agent-model-connection').selectOption('conn-b');
      await expect.poll(() => page.getByTestId('agent-model-select').inputValue()).toBe('m-b2');
      agents.fail.model = { status: 400, error: 'no-price', field: 'model' };
      await page.getByTestId('agent-model-save').click();
      await expect.poll(() => page.getByTestId('agent-model-error').getAttribute('data-error')).toBe('no-price');
      delete agents.fail.model;
      await page.getByTestId('agent-model-select').selectOption('m-b1');
      await page.getByTestId('agent-model-save').click();
      await expect.poll(() => bar.getAttribute('data-source')).toBe('own');
      expect(await page.getByTestId('agent-model-current').innerText()).toBe(`m-b1 · Second — ${entry('agentModelOwn').en}`);
      expect(agents.requests.findLast((r) => r.method === 'PUT')?.body).toEqual({ connectionId: 'conn-b', model: 'm-b1' });
      await page.getByTestId('agent-model-reset').click();
      await expect.poll(() => bar.getAttribute('data-source')).toBe('default');
      expect(agents.requests.some((r) => r.method === 'DELETE' && r.path === `/${a.id}/model`)).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('хранилище заперто: подсказки нет на экране, имя и модель меняются; код не создан — своя строка; Мастеру — ссылка', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const a = agents.add('Секретарь', { hasPrompt: true });
    agents.prompts.set(a.id, 'ТАЙНАЯ ПОДСКАЗКА');
    agents.lock = 'closed';
    const { context, page } = await open(fake, `/cabinet/comp/agents/${a.id}`, 'master', undefined, new FakeLlm(), agents);
    try {
      const locked = page.getByTestId('agent-prompt-locked');
      await expect.poll(() => locked.getAttribute('data-state')).toBe('closed');
      expect(await page.getByTestId('agent-prompt').count()).toBe(0);
      expect(await page.content()).not.toContain('ТАЙНАЯ ПОДСКАЗКА');
      expect(await page.getByTestId('agent-prompt-locked-link').getAttribute('href')).toBe('/system/data');
      await page.getByTestId('agent-name').fill('Секретарь 2');
      await page.getByTestId('agent-name-save').click();
      await expect.poll(() => page.getByTestId('agent-saved').getAttribute('data-what')).toBe('name');
      agents.lock = 'absent';
      await page.reload();
      await expect.poll(() => page.getByTestId('agent-prompt-locked').getAttribute('data-state')).toBe('absent');
    } finally {
      await context.close();
    }
    // Сотруднику без права «Система» ссылки нет.
    agents.lock = 'closed';
    const emp = await open(new FakeChats(), `/cabinet/comp/agents/${a.id}`, 'employee', undefined, new FakeLlm(), agents);
    try {
      await emp.page.getByTestId('agent-prompt-locked').waitFor();
      expect(await emp.page.getByTestId('agent-prompt-locked-link').count()).toBe(0);
    } finally {
      await emp.context.close();
    }
  });

  it('чужой или несуществующий агент — «не найдено»', async () => {
    const { context, page } = await open(new FakeChats(), '/cabinet/comp/agents/a0000000-0000-4000-8000-999999999999');
    try {
      await page.getByTestId('agent-not-found').waitFor();
      expect(await page.getByTestId('agent-page').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('чья модель в чате: умолчание → модель агента (с его именем) → своя чата → снова агента', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const a = agents.add('Аналитик');
    const { context, page, errors } = await open(fake, `/cabinet/comp/agents/${a.id}`, 'master', undefined, new FakeLlm(), agents);
    try {
      await page.getByTestId('agent-new-chat').click();
      await page.getByTestId('chat-page').waitFor();
      expect(fake.requests.find((r) => r.method === 'POST' && r.path === '')?.body).toEqual({ agentId: a.id });
      const bar = page.getByTestId('chat-model');
      await expect.poll(() => bar.getAttribute('data-model-source')).toBe('default');
      expect(await page.getByTestId('chat-model-source').innerText()).toBe(entry('chatModelSourceDefault').en);
      // Агенту поставили модель (на его странице) — в чате отвечает модель агента.
      a.connectionId = 'conn-b';
      a.model = 'm-b1';
      await page.reload();
      await expect.poll(() => bar.getAttribute('data-model-source')).toBe('agent');
      await expect.poll(() => page.getByTestId('chat-model-source').innerText()).toBe(`${entry('chatModelSourceAgent').en}: Аналитик`);
      expect(await page.getByTestId('chat-model-current').innerText()).toBe('m-b1 · Second');
      expect(await bar.getAttribute('data-source')).toBe('default');
      // Своя модель чата.
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').selectOption('conn-main');
      await expect.poll(() => page.getByTestId('chat-model-select').inputValue()).toBe('m-main');
      await page.getByTestId('chat-model-save').click();
      await expect.poll(() => bar.getAttribute('data-model-source')).toBe('chat');
      expect(await page.getByTestId('chat-model-source').innerText()).toBe(entry('chatModelSourceChat').en);
      await page.getByTestId('chat-model-reset').click();
      await expect.poll(() => bar.getAttribute('data-model-source')).toBe('agent');
      // Ссылка из подписи ведёт на страницу агента.
      await page.getByTestId('chat-model-source').getByRole('link').click();
      await page.getByTestId('agent-page').waitFor();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('Э24 сообщение агента: созданные агенты и использованные записи (3.23)', () => {
  it('в истории: ссылка на созданного агента ведёт на его страницу; записи — названием; пустые списки — ничего', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const made = agents.add('Юрист');
    const chat = fake.addChat('С агентами');
    fake.addMsg(chat.id, 'person', 'Сделай агента-юриста');
    const reply = fake.addMsg(chat.id, 'agent', 'Готово.');
    reply.agentsCreated = [{ id: made.id, name: 'Юрист' }];
    reply.memoryUsed = [
      { ref: 'memory://r1', title: 'Бюджет проекта Альфа' },
      { ref: 'memory://r2', title: 'Договор <b>Бета</b>' },
    ];
    fake.addMsg(chat.id, 'person', 'Спасибо');
    fake.addMsg(chat.id, 'agent', 'Пожалуйста.');
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, new FakeLlm(), agents);
    try {
      await expect.poll(() => agentMsgs(page).count()).toBe(2);
      const first = agentMsgs(page).first();
      expect(await first.getByTestId('chat-message-agents-created').innerText()).toBe(`${entry('chatAgentsCreated').en} Юрист`);
      const items = first.getByTestId('chat-message-memory-item');
      expect(await items.count()).toBe(2);
      expect(await items.nth(0).getAttribute('data-ref')).toBe('memory://r1');
      // Название записи — текст, не разметка.
      expect(await items.nth(1).innerText()).toBe('Договор <b>Бета</b>');
      expect(await items.nth(1).locator('b').count()).toBe(0);
      const last = agentMsgs(page).last();
      expect(await last.getByTestId('chat-message-agents-created').count()).toBe(0);
      expect(await last.getByTestId('chat-message-memory').count()).toBe(0);
      await first.getByTestId('chat-message-agent-created').click();
      await page.getByTestId('agent-page').waitFor();
      expect(new URL(page.url()).pathname).toBe(`/cabinet/comp/agents/${made.id}`);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('идущий ответ дописан — созданный агент и записи появляются без перезагрузки', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const made = agents.add('Переводчик');
    fake.next = { chunks: ['Создаю ', 'агента.'], stepMs: 60, agentsCreated: [{ id: made.id, name: 'Переводчик' }], memoryUsed: [{ ref: 'memory://x', title: 'Глоссарий' }] };
    const chat = fake.addChat();
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`, 'master', undefined, new FakeLlm(), agents);
    try {
      await page.getByTestId('chat-input').fill('Сделай переводчика');
      await page.getByTestId('chat-send').click();
      const reply = agentMsgs(page).last();
      await expect.poll(() => reply.getAttribute('data-status')).toBe('done');
      await expect.poll(() => reply.getByTestId('chat-message-agent-created').getAttribute('data-id')).toBe(made.id);
      expect(await reply.getByTestId('chat-message-memory-item').innerText()).toBe('Глоссарий');
      expect(fake.requests.some((r) => r.method === 'GET' && /after=/.test(r.path))).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('«Использован скилл» под ответом (6.52)', () => {
  it('имена текстом и без повторов; закрытый и удалённый — без имени; пусто или поля нет — строки нет', async () => {
    const fake = new FakeChats();
    const chat = fake.addChat('Со скиллами');
    const answers: (SkillUsed[] | undefined)[] = [
      [{ id: 's-1', title: 'Отчёт <b>по продажам</b>' }, { hidden: true }, { id: 's-2', title: 'Письмо' }, { id: 's-1', title: 'Отчёт <b>по продажам</b>' }, { deleted: true }],
      [{ hidden: true }],
      [{ hidden: true }, { hidden: true }, { deleted: true }, { deleted: true }],
      [{ id: 's-2', title: 'Письмо' }],
      [],
      undefined,
    ];
    for (const used of answers) {
      fake.addMsg(chat.id, 'person', 'Вопрос');
      const reply = fake.addMsg(chat.id, 'agent', 'Ответ.');
      if (used) reply.skillsUsed = used;
    }
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await expect.poll(() => agentMsgs(page).count()).toBe(answers.length);
      expect(await page.getByTestId('chat-message-skills').allInnerTexts()).toEqual([
        'Skills used: Отчёт <b>по продажам</b>, Письмо, a skill you cannot see, a deleted skill',
        'Used: a skill you cannot see',
        'Used: skills you cannot see: 2, deleted skills: 2',
        'Skill used: Письмо',
      ]);
      const first = agentMsgs(page).first().getByTestId('chat-message-skill');
      expect(await first.evaluateAll((all) => all.map((x) => [x.getAttribute('data-state'), x.getAttribute('data-id')]))).toEqual([
        ['open', 's-1'],
        ['open', 's-2'],
        ['hidden', null],
        ['deleted', null],
      ]);
      // По имени открывается карточка скилла; у закрытого и удалённого ссылки нет.
      expect(await page.getByTestId('chat-message-skills').first().getByRole('link').evaluateAll((all) => all.map((x) => x.getAttribute('href')))).toEqual(['/cabinet/shelf/skills/s-1', '/cabinet/shelf/skills/s-2']);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('идущий ответ дописан — строка появляется без перезагрузки', async () => {
    const fake = new FakeChats();
    fake.next = { chunks: ['По ', 'скиллу.'], stepMs: 60, skillsUsed: [{ id: 's-1', title: 'Отчёт' }] };
    const chat = fake.addChat();
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}`);
    try {
      await page.getByTestId('chat-input').fill('Сделай отчёт');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => agentMsgs(page).last().getByTestId('chat-message-skill').allInnerTexts()).toEqual(['Отчёт']);
    } finally {
      await context.close();
    }
  });
});

describe('Э24 окно из журнала: ?message= (3.23, Т13.05)', () => {
  /** Чат со 120 сообщениями: человек и агент по очереди. */
  const longChat = (fake: FakeChats): { chat: Chat; ids: string[] } => {
    const chat = fake.addChat('Длинный');
    const ids: string[] = [];
    for (let i = 1; i <= 120; i++) ids.push(fake.addMsg(chat.id, i % 2 ? 'person' : 'agent', `Сообщение ${i}`).id);
    return { chat, ids };
  };
  const shownIds = (page: Page) => page.getByTestId('chat-message').evaluateAll((els) => els.map((e) => e.getAttribute('data-id')));

  it('сообщение подсвечено и видно; «Позже» и «Раньше» догружают всю переписку без повторов', async () => {
    const fake = new FakeChats();
    const { chat, ids } = longChat(fake);
    const target = ids[59] as string;
    const { context, page, errors } = await open(fake, `/cabinet/comp/chats/${chat.id}?message=${target}`);
    try {
      const focused = page.locator('[data-testid="chat-message"][data-focus="true"]');
      await expect.poll(() => focused.getAttribute('data-id')).toBe(target);
      expect(await focused.count()).toBe(1);
      await expect.poll(() => focused.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const h = (el.closest('[data-testid="chat-history"]') as HTMLElement).getBoundingClientRect();
        return r.bottom > h.top && r.top < h.bottom;
      })).toBe(true);
      expect(fake.requests.some((r) => r.path.includes(`around=${target}`))).toBe(true);
      // Пока конец не показан — нет «последнего ответа»: кнопки смены модели у ответов нет.
      await pressUntilGone(page, 'chat-history-newer');
      await pressUntilGone(page, 'chat-history-more');
      await expect.poll(async () => (await shownIds(page)).length).toBe(120);
      expect(await shownIds(page)).toEqual(ids);
      await page.getByTestId('chat-history-start').waitFor();
      expect(await focused.getAttribute('data-id')).toBe(target);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('сообщения нет (404) — чат открыт с конца и строка «не найдено»; чата нет — прежнее «не найдено»', async () => {
    const fake = new FakeChats();
    const { chat, ids } = longChat(fake);
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}?message=m-404`);
    try {
      await page.getByTestId('chat-focus-missing').waitFor();
      await expect.poll(async () => (await shownIds(page)).at(-1)).toBe(ids.at(-1));
      expect(await page.locator('[data-focus="true"]').count()).toBe(0);
      expect(await page.getByTestId('chat-history-newer').count()).toBe(0);
      await page.goto(`${base}/cabinet/comp/chats/00000000-0000-4000-8000-999999999999?message=m-1`);
      await page.getByTestId('chat-not-found').waitFor();
      expect(await page.getByTestId('chat-focus-missing').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('отправка из окна сначала догружает конец; адрес без ?message=; новое сообщение — последним', async () => {
    const fake = new FakeChats();
    const { chat, ids } = longChat(fake);
    const { context, page } = await open(fake, `/cabinet/comp/chats/${chat.id}?message=${ids[10]}`);
    try {
      await page.locator('[data-focus="true"]').waitFor();
      expect(await page.getByTestId('chat-history-newer').count()).toBe(1);
      await page.getByTestId('chat-input').fill('Новое');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => personMsgs(page).last().getByTestId('chat-message-text').innerText()).toBe('Новое');
      expect(new URL(page.url()).search).toBe('');
      expect(await page.getByTestId('chat-history-newer').count()).toBe(0);
      const shown = await shownIds(page);
      expect(new Set(shown).size).toBe(shown.length);
      expect(shown.indexOf(ids.at(-1) as string)).toBe(shown.length - 3);
    } finally {
      await context.close();
    }
  });
});

describe('Э87 журнал → место в переписке (3.23, Т13.05, Т13.06)', () => {
  const entries = [
    { id: 'e1', when: '2026-12-22T08:00:00.000Z', action: 'memory.read', who: 'master@example.com', via: null, object: null, change: {}, place: { open: true, chatId: 'c0000000-0000-4000-8000-000000000001', messageId: 'm-7' } },
    { id: 'e2', when: '2026-12-22T08:01:00.000Z', action: 'chat.model-changed', who: 'anna@example.com', via: null, object: null, change: {}, place: { open: false } },
    { id: 'e3', when: '2026-12-22T08:02:00.000Z', action: 'thing.created', who: 'master@example.com', via: null, object: null, change: {}, place: null },
    { id: 'e4', when: '2026-12-22T08:03:00.000Z', action: 'chat.created', who: 'master@example.com', via: null, object: null, change: {}, place: { open: true, chatId: 'c0000000-0000-4000-8000-000000000002', messageId: null } },
  ];

  it('открытое место — ссылка к сообщению; закрытое — строка без ссылки и без адреса; без места — ничего', async () => {
    const fake = new FakeChats();
    const { context, page, errors } = await open(fake, '/home');
    try {
      await context.route(/\/api\/journal(\?.*)?$/, (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ entries, total: entries.length, page: 1, pageSize: 50 }) }),
      );
      await page.goto(`${base}/system/journal`);
      await expect.poll(() => page.getByTestId('journal-entry').count()).toBe(4);
      const row = (id: string) => page.locator(`[data-testid="journal-entry"][data-id="${id}"]`);
      const link = row('e1').getByTestId('journal-entry-place');
      expect(await link.getAttribute('href')).toBe('/cabinet/comp/chats/c0000000-0000-4000-8000-000000000001?message=m-7');
      expect(await link.getAttribute('data-message')).toBe('m-7');
      expect(await row('e2').getByTestId('journal-entry-place').count()).toBe(0);
      expect(await row('e2').getByTestId('journal-entry-place-closed').innerText()).toBe(entry('journalPlaceClosed').en);
      expect(await row('e2').innerHTML()).not.toMatch(/chats\/|data-chat/);
      expect(await row('e3').getByTestId('journal-entry-place').count()).toBe(0);
      expect(await row('e3').getByTestId('journal-entry-place-closed').count()).toBe(0);
      expect(await row('e4').getByTestId('journal-entry-place').getAttribute('href')).toBe('/cabinet/comp/chats/c0000000-0000-4000-8000-000000000002');
      await link.click();
      await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe('/cabinet/comp/chats/c0000000-0000-4000-8000-000000000001?message=m-7');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('3.23 на телефоне 390 px, UK', () => {
  it('страница агента, окно «Новый агент», окно из журнала — без боковой прокрутки', async () => {
    const fake = new FakeChats();
    const agents = new FakeAgents();
    const a = agents.add('Дуже довга назва агента без пробілів_'.repeat(3));
    const chat = fake.addChat();
    const ids = Array.from({ length: 30 }, (_, i) => fake.addMsg(chat.id, i % 2 ? 'agent' : 'person', `Повідомлення ${i}`).id);
    const { context, page } = await open(fake, `/cabinet/comp/agents/${a.id}`, 'master', { width: 390, height: 844 }, new FakeLlm(), agents);
    try {
      await page.evaluate(() => fetch('/api/me/language', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"language":"uk"}' }));
      await page.reload();
      await page.getByTestId('agent-page').waitFor();
      await expect.poll(() => page.getByTestId('agent-new-chat').innerText()).toBe(entry('agentNewChat').uk);
      expect(await noHScroll(page)).toBe(true);
      await page.goto(`${base}/cabinet/comp`);
      await page.getByTestId('comp-new-agent').click();
      await page.getByTestId('agent-create').waitFor();
      expect(await noHScroll(page)).toBe(true);
      await page.goto(`${base}/cabinet/comp/chats/${chat.id}?message=${ids[3]}`);
      await page.locator('[data-focus="true"]').waitFor();
      expect(await noHScroll(page)).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('телефон: поле сообщения над нижней полосой (З3, 3.27)', () => {
  it.each([
    [390, 844],
    [360, 640],
  ])('%i×%i: поле и «Отправить» видны без прокрутки — длинная переписка, пустой чат, открытый выбор модели, ошибка отправки', async (width, height) => {
    const fake = new FakeChats();
    const long = fake.addChat('Длинный');
    for (let i = 0; i < 20; i++) fake.addMsg(long.id, i % 2 ? 'agent' : 'person', `Сообщение ${i} `.repeat(12));
    const empty = fake.addChat('Пустой');
    const { context, page } = await open(fake, `/cabinet/comp/chats/${long.id}`, 'master', { width, height });
    const clear = async (what: string): Promise<void> => {
      const [input, send, nav] = await Promise.all(['chat-input', 'chat-send', 'mobile-nav'].map((id) => page.getByTestId(id).boundingBox()));
      if (!input || !send || !nav) throw new Error(`${what}: нет поля, кнопки или полосы`);
      expect(await page.evaluate(() => window.scrollY), what).toBe(0);
      expect(input.y, what).toBeGreaterThan(0);
      expect(input.y + input.height, what).toBeLessThanOrEqual(nav.y);
      expect(send.y + send.height, what).toBeLessThanOrEqual(nav.y);
      expect(await noHScroll(page), what).toBe(true);
    };
    try {
      await page.evaluate(() => fetch('/api/me/language', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"language":"uk"}' }));
      await page.reload();
      await agentMsgs(page).last().waitFor();
      await clear('длинная переписка');
      expect(await page.getByTestId('chat-history').evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight), 'история не у конца').toBeLessThan(5);
      fake.failSend = { status: 500, error: 'x' };
      await page.getByTestId('chat-input').fill('привет');
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-send-error').waitFor();
      await clear('ошибка отправки');
      await page.getByTestId('chat-model-change').click();
      await page.getByTestId('chat-model-connection').waitFor();
      await clear('открытый выбор модели');
      await page.goto(`${base}/cabinet/comp/chats/${empty.id}`);
      await page.getByTestId('chat-empty').waitFor();
      await clear('пустой чат');
    } finally {
      await context.close();
    }
  });
});
