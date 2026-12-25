// Сообщение ждёт на сервере, пока агент отвечает (карточка 6.63; Т05.45). Адреса чата подменены по договору #367 7994879236 с правкой
// 7995371141, остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page, Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import type { FilePart, WaitingMessage } from './api';
import { entry, type Key } from './i18n';
import { launchWarmBrowser } from './test-browser';
import { returned, typedAfter, WAITING_PROBLEMS, waitingProblem } from './waiting';

const CHAT = 'c0000000-0000-4000-8000-000000000001';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-waiting-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler('0123456789abcdef0123456789abcdef01234567', async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await launchWarmBrowser(base);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

const AT = '2026-12-23T08:00:00.000Z';
const FILE: FilePart = { type: 'file', fileId: 'f-1', name: 'plan.txt', mime: 'text/plain', sizeBytes: 12 };
interface FakeMsg {
  id: string;
  seq: number;
  role: 'person' | 'agent';
  status: 'streaming' | 'done' | 'stopped' | 'error';
  text: string;
  refused?: boolean;
}

/** Сервер чата с очередью: закончил ответ — ждущие уходят вместе, если нет причины и ответ принят. */
class FakeQueue {
  msgs: FakeMsg[] = [];
  waiting: WaitingMessage[] = [];
  revision = 0;
  /** Почему ждущие не уйдут. */
  problem: string | null = null;
  /** Сколько длится уход после «Готово», мс. */
  gap = 0;
  limit: { count: number; chars: number } | null = null;
  /** Сколько принимается сообщение, мс. */
  slow = 0;
  posts: Record<string, unknown>[] = [];
  deleted: string[] = [];
  private n = 0;
  private leaving: Promise<void> | null = null;
  private wake: (() => void)[] = [];

  private add(role: 'person' | 'agent', text: string): FakeMsg {
    const seq = this.msgs.length + 1;
    const m: FakeMsg = { id: `m-${seq}`, seq, role, text, status: role === 'agent' ? 'streaming' : 'done' };
    this.msgs.push(m);
    return m;
  }
  get now(): FakeMsg | undefined {
    return this.msgs.find((m) => m.status === 'streaming');
  }
  private notify(): void {
    for (const w of this.wake.splice(0)) w();
  }
  /** Ждущее сняли или поставили в другой вкладке. */
  put(text: string, more: Partial<WaitingMessage> = {}): void {
    this.waiting.push({ id: `w-${++this.n}`, text, files: [], createdAt: AT, ...more });
    this.revision++;
    this.notify();
  }
  private depart(): { person: FakeMsg; agent: FakeMsg } {
    const last = this.waiting.map((w) => this.add('person', w.text)).at(-1) as FakeMsg;
    this.waiting = [];
    this.revision++;
    return { person: last, agent: this.add('agent', '') };
  }
  finish(status: 'done' | 'stopped' | 'error' = 'done', refused = false): void {
    const m = this.now;
    if (!m) throw new Error('ничего не идёт');
    Object.assign(m, { status, text: `Ответ ${m.seq}.`, refused });
    if (this.waiting.length > 0) {
      this.leaving = new Promise<void>((r) => setTimeout(r, this.gap)).then(() => {
        this.leaving = null;
        if (refused) this.waiting = this.waiting.map((w) => ({ ...w, held: true }));
        else if (this.problem) this.waiting = this.waiting.map((w) => ({ ...w, problem: this.problem as string }));
        else if (this.waiting.length > 0) this.depart();
      });
    }
    this.notify();
  }

  async run(work: (page: Page) => Promise<void>, viewport = { width: 1280, height: 900 }): Promise<void> {
    const context = await browser.newContext({ viewport });
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|llm-connections|notifications|files|me\/llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(`${base}/cabinet/comp/chats/${CHAT}`);
      await page.getByTestId('chat-page').waitFor();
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
    const sent = (p: FakeMsg, a: FakeMsg) => ({ person: { id: p.id, seq: p.seq }, agent: { id: a.id, seq: a.seq, status: 'streaming', provider: 'openai', model: 'm' } });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/tasks')) return json(404, { error: 'not-found' });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path.endsWith('/stop')) {
      this.finish('stopped');
      return json(200, { stopped: true });
    }
    if (path.endsWith('/waiting/send')) {
      if (this.waiting.length === 0) return json(404, { error: 'not-found' });
      const { person, agent } = this.depart();
      return json(202, sent(person, agent));
    }
    if (path.includes('/waiting/')) {
      const w = this.waiting.find((x) => path.endsWith(`/${x.id}`));
      if (!w) return json(404, { error: 'not-found' });
      this.deleted.push(w.id);
      this.waiting = this.waiting.filter((x) => x !== w);
      this.revision++;
      this.notify();
      return json(200, { text: w.text, files: w.files, ...(w.about === undefined ? {} : { about: w.about }) });
    }
    if (path.endsWith('/updates')) {
      const m = this.msgs.find((x) => path.includes(`/${x.id}/`));
      if (!m) return json(404, { error: 'not-found' });
      if (m.status === 'streaming' && Number(url.searchParams.get('waiting')) === this.revision) await new Promise<void>((r) => this.wake.push(r));
      if (url.searchParams.get('next') === '1') await this.leaving;
      return json(200, { position: 9, text: m.text, status: m.status, errorReason: null, provider: 'openai', model: 'm', reset: true, nextMessageId: null, waitingRevision: this.revision, ...(m.refused ? { notAccepted: [{ rule: 'not-read' }], canRetry: this.leaving === null } : {}) });
    }
    if (path.endsWith('/messages') && req.method() === 'POST') {
      const body = req.postDataJSON() as { text: string; files?: string[]; wait?: boolean; replaces?: string };
      this.posts.push(body);
      if (this.slow > 0) await new Promise<void>((r) => setTimeout(r, this.slow));
      if (this.now || this.leaving) {
        if (!body.wait) return json(409, { error: 'not-retryable' });
        if (this.limit) return json(409, { error: 'too-many-waiting', limit: this.limit });
        this.put(body.text, body.files ? { files: [FILE] } : {});
        return json(202, { waiting: { id: `w-${this.n}`, createdAt: AT } });
      }
      if (body.replaces) this.msgs = this.msgs.slice(0, -2);
      else for (const w of this.waiting.splice(0)) this.add('person', w.text);
      const person = this.add('person', body.text);
      return json(202, sent(person, this.add('agent', '')));
    }
    if (path.endsWith('/messages')) {
      const after = url.searchParams.get('after');
      const last = this.msgs.findLast((m) => m.role === 'agent');
      const messages = this.msgs.filter((m) => after === null || m.seq > Number(after)).map(({ text, refused, ...m }) => ({ ...m, errorReason: null, parts: [{ type: 'text', text }], position: 0, provider: 'openai', model: 'm', createdAt: AT, ...(refused ? { notAccepted: [{ rule: 'not-read' }], canRetry: m.id === last?.id } : {}) }));
      return json(200, { messages: messages.reverse(), waiting: this.waiting, nextBefore: null, nextAfter: null });
    }
    return json(200, { chat: { id: CHAT, title: 'Чат', system: null, agentId: null, connectionId: null, model: null, modelSource: 'default', connectionMissing: false, canSend: true, tools: true, runningMessageId: this.now?.id ?? null } });
  }
}

const talk = (page: Page) => page.getByTestId('chat-message').evaluateAll((all) => all.map((x) => `${x.getAttribute('data-role')} ${x.getAttribute('data-status')}`));
const words = (page: Page) => page.locator('[data-testid=chat-message][data-role=person] [data-testid=chat-message-text]').allInnerTexts();
const say = async (page: Page, text: string): Promise<void> => {
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-send').click();
};
const queue = (page: Page) => page.getByTestId('chat-waiting');

describe('слова ждущего сообщения', () => {
  it('у каждой причины текст на EN и UK; незнакомая — «что-то не так»; возвращённое встаёт перед набранным', () => {
    for (const p of WAITING_PROBLEMS) for (const lang of ['en', 'uk'] as const) expect(entry(`chatWaitingWhy_${p}` as Key)[lang].trim()).not.toBe('');
    expect(waitingProblem('limit-reached')).toBe('limit-reached');
    expect(waitingProblem('новое')).toBe('unavailable');
    expect(returned('Раз', 'два')).toBe('Раз\nдва');
    expect(returned('Раз', '')).toBe('Раз');
    expect(returned('', 'два')).toBe('два');
    expect(typedAfter('Раз', 'Раз')).toBe('');
    expect(typedAfter('Раз', 'Раз два')).toBe('два');
    expect(typedAfter('Раз', 'два')).toBe('два');
  });
});

describe('сообщение, написанное, пока агент отвечает', () => {
  it('два подряд ждут с подписью, поле свободно; агент закончил — ушли вместе по порядку, ответ один (Т05.45)', async () => {
    const fake = new FakeQueue();
    fake.gap = 150;
    await fake.run(async (page) => {
      await say(page, 'Первое');
      await page.getByTestId('chat-stop').waitFor();
      await say(page, 'Второе');
      await say(page, 'Третье');
      await expect.poll(() => queue(page).count()).toBe(2);
      expect(await queue(page).first().getAttribute('data-state')).toBe('waiting');
      expect(await page.getByTestId('chat-waiting-note').first().innerText()).toBe('Waiting: it will be sent as soon as the agent finishes.');
      expect(await page.getByTestId('chat-waiting-send').count()).toBe(0);
      expect(await page.getByTestId('chat-input').inputValue()).toBe('');
      // Хранит сервер: перезагрузка ничего не теряет.
      await page.reload();
      await expect.poll(() => queue(page).count()).toBe(2);
      fake.finish();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'person done', 'person done', 'agent streaming']);
      expect(await words(page)).toEqual(['Первое', 'Второе', 'Третье']);
      expect(await queue(page).count()).toBe(0);
      expect(fake.posts.map((p) => p['wait'])).toEqual([true, true, true]);
    });
  });

  it('«Не отправлять»: текст и файл снова в поле, перед набранным; остальное уходит; «Стоп» отправляет сразу', async () => {
    const fake = new FakeQueue();
    await fake.run(async (page) => {
      await say(page, 'Первое');
      await page.getByTestId('chat-stop').waitFor();
      fake.put('С файлом', { files: [FILE] });
      await expect.poll(() => queue(page).count()).toBe(1);
      await say(page, 'Останется');
      await expect.poll(() => queue(page).count()).toBe(2);
      await page.getByTestId('chat-input').fill('набрано');
      await queue(page).first().getByTestId('chat-waiting-cancel').click();
      await expect.poll(() => queue(page).count()).toBe(1);
      expect(await page.getByTestId('chat-input').inputValue()).toBe('С файлом\nнабрано');
      expect(await page.getByTestId('chat-attachment').count()).toBe(1);
      expect(fake.deleted).toEqual(['w-1']);
      await page.getByTestId('chat-stop').click();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent stopped', 'person done', 'agent streaming']);
      expect(await words(page)).toEqual(['Первое', 'Останется']);
    });
  });

  it('«Не отправлять» возвращает и вещь, о которой писали: она уходит со следующей отправкой один раз; поле очистили — не уходит', async () => {
    const fake = new FakeQueue();
    await fake.run(async (page) => {
      await say(page, 'Первое');
      await page.getByTestId('chat-stop').waitFor();
      fake.put('О файле', { about: 'f-1' });
      await expect.poll(() => queue(page).count()).toBe(1);
      const cancel = async (): Promise<void> => {
        await queue(page).first().getByTestId('chat-waiting-cancel').click();
        await expect.poll(() => queue(page).count()).toBe(0);
      };
      await cancel();
      await page.getByTestId('chat-send').click();
      await expect.poll(() => fake.posts.at(-1)).toEqual({ text: 'О файле', about: 'f-1', wait: true });
      await expect.poll(() => queue(page).count()).toBe(1);
      await say(page, 'Другое');
      await expect.poll(() => fake.posts.at(-1)).toEqual({ text: 'Другое', wait: true });
      await expect.poll(() => queue(page).count()).toBe(2);
      fake.waiting = [];
      fake.put('Ещё о файле', { about: 'f-2' });
      await expect.poll(() => queue(page).count()).toBe(1);
      await cancel();
      await page.getByTestId('chat-input').fill('');
      await say(page, 'Не о файле');
      await expect.poll(() => fake.posts.at(-1)).toEqual({ text: 'Не о файле', wait: true });
    });
  });

  it('уже ушло из другой вкладки: «Не отправлять» показывает ленту, как есть, без ошибки', async () => {
    const fake = new FakeQueue();
    await fake.run(async (page) => {
      fake.put('Из другой вкладки', { problem: 'no-model' });
      await page.reload();
      await queue(page).waitFor();
      fake.waiting = [];
      await page.getByTestId('chat-waiting-cancel').click();
      await expect.poll(() => queue(page).count()).toBe(0);
      expect(await page.getByTestId('chat-send-error').count()).toBe(0);
      expect(await page.getByTestId('chat-input').inputValue()).toBe('');
    });
  });

  it('уйти не смогло: причина, само не уходит, уходит перед следующим сообщением (Т05.45)', async () => {
    const fake = new FakeQueue();
    fake.problem = 'limit-reached';
    await fake.run(async (page) => {
      await say(page, 'Первое');
      await page.getByTestId('chat-stop').waitFor();
      await say(page, 'Второе');
      await queue(page).waitFor();
      fake.finish();
      await expect.poll(() => queue(page).getAttribute('data-state')).toBe('problem');
      expect(await page.getByTestId('chat-waiting-note').innerText()).toBe('Not sent. The spending limit is used up. It will be sent together with your next message.');
      expect(await page.getByTestId('chat-waiting-send').count()).toBe(0);
      await say(page, 'Третье');
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'person done', 'person done', 'agent streaming']);
      expect(await words(page)).toEqual(['Первое', 'Второе', 'Третье']);
      expect(await queue(page).count()).toBe(0);
    }, { width: 390, height: 844 });
  });

  it('написанное, пока прежнее отправляется, остаётся в поле', async () => {
    const fake = new FakeQueue();
    await fake.run(async (page) => {
      await say(page, 'Первое');
      await page.getByTestId('chat-stop').waitFor();
      fake.slow = 300;
      await say(page, 'Второе');
      await page.getByTestId('chat-input').fill('Третье');
      await queue(page).waitFor();
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Третье');
    });
  });

  it('предел ждущих: числа названы, текст остаётся в поле', async () => {
    const fake = new FakeQueue();
    fake.limit = { count: 10, chars: 100_000 };
    await fake.run(async (page) => {
      await say(page, 'Первое');
      await page.getByTestId('chat-stop').waitFor();
      await say(page, 'Лишнее');
      expect(await page.getByTestId('chat-waiting-error').innerText()).toContain('at most 10');
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Лишнее');
      expect(await queue(page).count()).toBe(0);
    });
  });
});

describe('ответ не принят, а сообщения ждут', () => {
  const refused = async (page: Page, fake: FakeQueue, ...more: string[]): Promise<void> => {
    await say(page, 'Первое');
    await page.getByTestId('chat-stop').waitFor();
    for (const t of more) await say(page, t);
    await expect.poll(() => queue(page).count()).toBe(more.length);
    fake.finish('done', true);
    await expect.poll(() => queue(page).first().getAttribute('data-state')).toBe('held');
  };

  it('придержаны; «Надіслати всі» — одна под последним, уходят вместе', async () => {
    const fake = new FakeQueue();
    fake.gap = 150;
    await fake.run(async (page) => {
      await refused(page, fake, 'Второе', 'Третье');
      await page.getByTestId('chat-message-retry').waitFor();
      expect(await page.getByTestId('chat-waiting-note').first().innerText()).toContain('was not accepted');
      expect(await page.getByTestId('chat-waiting-cancel').count()).toBe(2);
      expect(await page.getByTestId('chat-waiting-send').innerText()).toBe('Send all: 2');
      await page.getByTestId('chat-waiting-send').click();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'person done', 'person done', 'agent streaming']);
      expect(await queue(page).count()).toBe(0);
      expect(await page.getByTestId('chat-message-retry').count()).toBe(0);
    });
  });

  it('сначала «Изменить»: пока правят, кнопки ждущего заперты; новый ответ принят — ушло само', async () => {
    const fake = new FakeQueue();
    await fake.run(async (page) => {
      await refused(page, fake, 'Второе');
      await page.getByTestId('chat-message-retry').click();
      expect(await page.getByTestId('chat-waiting-send').isDisabled()).toBe(true);
      expect(await page.getByTestId('chat-waiting-cancel').isDisabled()).toBe(true);
      fake.waiting = fake.waiting.map((w) => ({ ...w, held: false }));
      await say(page, 'Первое, иначе');
      await expect.poll(() => queue(page).getAttribute('data-state')).toBe('waiting');
      expect(fake.posts.at(-1)).toMatchObject({ replaces: 'm-2' });
      expect(fake.posts.at(-1)?.['wait']).toBeUndefined();
      fake.finish();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'person done', 'agent streaming']);
      expect(await words(page)).toEqual(['Первое, иначе', 'Второе']);
    });
  });
});
