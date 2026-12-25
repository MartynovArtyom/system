// Ответ «не принят»: «Изменить и попробовать ещё раз», «Принять», «переделан N раз» (карточка 6.48; Т07.20, Т07.44 — Т07.46,
// Т07.50). Адреса чата подменены по договору #323 7989436725; остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Locator, Page, Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import type { FilePart, MessageStatus, Refusal } from './api';
import { entry } from './i18n';
import { refusalLines, withoutRefused } from './not-accepted';
import { launchWarmBrowser } from './test-browser';

const AT = '2026-12-23T08:00:00.000Z';
const CHAT = 'c0000000-0000-4000-8000-000000000001';
const FILES: FilePart[] = [
  { type: 'file', fileId: 'f-1', name: 'план.txt', mime: 'text/plain', sizeBytes: 100, state: 'ready' },
  { type: 'file', fileId: 'f-2', name: 'смета.txt', mime: 'text/plain', sizeBytes: 200, state: 'ready' },
];
const LIMIT = { scope: 'connection', amount: 5_000_000, period: 'month', spent: 5_200_000, resetsAt: '2027-01-01T00:00:00.000Z', reached: true };

describe('непринятый ответ без экрана', () => {
  it('причины по порядку; скрытая и незнакомая — одна строка в конце', () => {
    const skill: Refusal = { rule: 'skill', skill: { id: 's', name: 'Отчёт' } };
    expect(refusalLines([{ rule: 'hidden' }, { rule: 'not-read' }, skill, { rule: 'новое' }])).toEqual([{ rule: 'not-read' }, { rule: 'skill', name: 'Отчёт' }, { rule: 'hidden' }]);
    // Скилл без названия — тоже скрытый: пустого имени человек не видит.
    expect(refusalLines([{ rule: 'skill' }])).toEqual([{ rule: 'hidden' }]);
  });

  it('лента без прежней пары: уходит и запрос, но не тот, на который есть принятый ответ', () => {
    const at = (id: string, role: string) => ({ id, role });
    const ids = (list: ReturnType<typeof at>[], answer: string): string => withoutRefused(list, answer).map((m) => m.id).join('');
    const talk = [at('a', 'person'), at('b', 'agent'), at('c', 'person'), at('x', 'system'), at('d', 'agent')];
    expect(ids(talk, 'd')).toBe('abx');
    expect(ids([...talk, at('e', 'agent')], 'e')).toBe('abcxd');
    // Запрос ещё не догружен, ответа нет вовсе.
    expect(ids([at('b', 'agent')], 'b')).toBe('');
    expect(ids(talk, 'нет')).toBe('abcxd');
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-not-accepted-'));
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

interface Answer {
  status: number;
  body: unknown;
}

interface FakeMsg {
  id: string;
  seq: number;
  role: 'person' | 'agent';
  status: MessageStatus;
  text: string;
  errorReason: string | null;
  notAccepted: Refusal[];
  canRetry: boolean;
  files: FilePart[];
  edited?: boolean;
  redone?: number;
  checking?: boolean;
  canAccept?: boolean;
  acceptedByPerson?: boolean;
}
interface Sent {
  text: string;
  files?: string[];
  replaces?: string;
}
class FakeChat {
  msgs: FakeMsg[] = [];
  canSend = true;
  connections: unknown[] = [];
  /** Отказы на отправку по порядку; нет — ответ начинается. */
  refuse: (() => Answer)[] = [];
  /** Чем закончится новая попытка. */
  end: Partial<FakeMsg> = {};
  private last = 0;
  sent: Sent[] = [];
  accepted: string[] = [];
  unread = 0;
  deleted: string[] = [];
  /** Пока не отпустить, новый ответ идёт. */
  go: () => void = () => undefined;
  private readonly held = new Promise<void>((r) => (this.go = r));

  constructor(notAccepted: Refusal[] = [{ rule: 'not-read' }], files: FilePart[] = []) {
    this.add({ role: 'person', text: 'Сделай отчёт', files });
    this.add({ text: 'Отчёт по первой половине.', notAccepted, canRetry: true });
  }
  add(m: Partial<FakeMsg>): FakeMsg {
    const seq = ++this.last;
    const one: FakeMsg = { id: `m-${seq}`, seq, role: 'agent', status: 'done', text: '', errorReason: null, notAccepted: [], canRetry: false, files: [], ...m };
    this.msgs.push(one);
    return one;
  }

  /** Прежняя пара уходит из ленты, как на сервере. */
  replace(answerId: string): void {
    const at = this.msgs.findIndex((m) => m.id === answerId);
    this.msgs.splice(at - 1, 2);
  }

  async run(work: (page: Page) => Promise<void>, viewport?: { width: number; height: number }): Promise<void> {
    const context = await browser.newContext(viewport ? { viewport } : {});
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
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: this.unread, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: this.connections });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    const file = /\/api\/files\/([^/]+)$/.exec(path)?.[1];
    if (file) {
      if (req.method() === 'DELETE') this.deleted.push(file);
      return json(200, {});
    }
    if (/^\/api\/chats\/[^/]+\/files/.test(path)) return json(201, { file: { id: 'f-new', name: 'дополнение.txt', mime: 'text/plain', sizeBytes: 5, state: 'ready' } });
    const taken = /\/messages\/([^/]+)\/accept$/.exec(path)?.[1];
    if (taken) {
      this.accepted.push(taken);
      return json(200, {});
    }
    if (path.endsWith('/updates')) {
      const m = this.msgs.find((x) => path.includes(`/${x.id}/`));
      if (!m) return json(404, { error: 'not-found' });
      await this.held;
      Object.assign(m, { status: 'done', text: 'Отчёт целиком.' }, this.end);
      return json(200, { position: 7, text: m.text, status: m.status, errorReason: m.errorReason, provider: 'openai', model: 'm', reset: true, notAccepted: m.notAccepted, canRetry: m.canRetry });
    }
    if (path.endsWith('/messages')) {
      if (req.method() === 'POST') {
        const given = req.postDataJSON() as Sent;
        this.sent.push(given);
        const no = this.refuse.shift()?.();
        if (no) return json(no.status, no.body);
        for (const m of this.msgs) m.canRetry = false;
        if (given.replaces) this.replace(given.replaces);
        const person = this.add({ role: 'person', text: given.text, files: FILES.filter((f) => given.files?.includes(f.fileId)), edited: given.replaces !== undefined });
        const agent = this.add({ status: 'streaming' });
        return json(202, { person: { id: person.id, seq: person.seq }, agent: { id: agent.id, seq: agent.seq, status: 'streaming', provider: 'openai', model: 'm' } });
      }
      const after = url.searchParams.get('after');
      const around = url.searchParams.get('around');
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const before = url.searchParams.get('before');
      const list = this.msgs.filter((m) => (before === null || m.seq < Number(before)) && (after === null || m.seq > Number(after)) && (around === null || m.id === around)).slice(0, limit);
      const messages = list.map(({ text, files, ...m }) => ({ ...m, parts: [{ type: 'text', text }, ...files], position: 0, provider: 'openai', model: 'm', createdAt: AT })).reverse();
      return json(200, { messages, nextBefore: null, nextAfter: null });
    }
    if (path.endsWith('/tasks')) return json(404, { error: 'not-found' });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    return json(200, {
      chat: { id: CHAT, agentId: 'a', title: 'Чат', personal: true, createdAt: AT, lastMessageAt: AT, runningMessageId: null, connectionId: null, model: null, system: null, canSend: this.canSend, tools: true },
    });
  }
}
const msg = (page: Page, n: number): Locator => page.locator(`[data-testid="chat-message"][data-id="m-${n}"]`);
const rules = (m: Locator): Promise<(string | null)[]> => m.getByTestId('chat-message-refusal-rule').evaluateAll((all) => all.map((x) => x.getAttribute('data-rule')));

describe('непринятый ответ в чате', () => {
  it('пометка, причины и текст ответа на месте; у принятого ничего этого нет', async () => {
    const fake = new FakeChat([{ rule: 'not-read' }, { rule: 'skill', skill: { id: 's', name: 'Квартальный отчёт' } }]);
    fake.add({ text: 'Готово.' });
    await fake.run(async (page) => {
      const m = msg(page, 2);
      expect(await m.getByTestId('chat-message-not-accepted').innerText()).toBe(entry('chatNotAccepted').en);
      expect(await rules(m)).toEqual(['not-read', 'skill']);
      expect(await m.getByTestId('chat-message-refusal').innerText()).toContain('Квартальный отчёт');
      expect(await m.getByTestId('chat-message-text').innerText()).toBe('Отчёт по первой половине.');
      expect(await page.getByTestId('chat-message-not-accepted').count()).toBe(1);
    });
  });

  it('чужой чат: пометка и «не прошёл проверку», кнопок нет, даже если сервер ошибся', async () => {
    const fake = new FakeChat([{ rule: 'hidden' }]);
    fake.canSend = false;
    Object.assign(fake.msgs[1] as FakeMsg, { canAccept: true });
    await fake.run(async (page) => {
      expect(await rules(msg(page, 2))).toEqual(['hidden']);
      expect(await page.getByTestId('chat-message-retry').count()).toBe(0);
      expect(await page.getByTestId('chat-message-accept').count()).toBe(0);
    });
  });

  it('нажатие ничего не отправляет: запрос и файлы в поле, набранное раньше ждёт; отмена возвращает всё, как было', async () => {
    const fake = new FakeChat(undefined, FILES);
    await fake.run(async (page) => {
      const input = page.getByTestId('chat-input');
      await input.fill('Черновик');
      expect(await page.getByTestId('chat-message-retry').innerText()).toBe(entry('chatRetry').en);
      await page.getByTestId('chat-message-retry').click();
      await page.getByTestId('chat-edit-bar').waitFor();
      expect(await input.inputValue()).toBe('Сделай отчёт');
      expect(await input.evaluate((el: HTMLTextAreaElement) => [document.activeElement === el, el.selectionStart])).toEqual([true, 12]);
      expect(await page.getByTestId('chat-attachment').evaluateAll((all) => all.map((x) => x.getAttribute('data-id')))).toEqual(['f-1', 'f-2']);
      expect(await page.getByTestId('chat-message-retry').count()).toBe(0);
      expect(await msg(page, 2).getByTestId('chat-message-text').innerText()).toBe('Отчёт по первой половине.');
      // Файл прежнего сообщения убирается из поля, но не из базы: в чате он ещё стоит.
      await page.getByTestId('chat-attachment-remove').first().click();
      await expect.poll(() => page.getByTestId('chat-attachment').count()).toBe(1);
      await input.fill('Другое');
      await page.getByTestId('chat-edit-cancel').click();
      await page.getByTestId('chat-message-retry').waitFor();
      expect(await input.inputValue()).toBe('Черновик');
      expect(await page.getByTestId('chat-edit-bar').count()).toBe(0);
      expect(await page.getByTestId('chat-attachment').count()).toBe(0);
      expect(await page.getByTestId('chat-message').count()).toBe(2);
      expect([fake.sent, fake.deleted]).toEqual([[], []]);
    });
  });

  it('отправил: новая пара вместо прежней, «изменено» у слов человека, черновик на месте; после перезагрузки то же', async () => {
    const fake = new FakeChat(undefined, FILES);
    await fake.run(async (page) => {
      const input = page.getByTestId('chat-input');
      await input.fill('Черновик');
      await page.getByTestId('chat-message-retry').click();
      await input.fill('Сделай отчёт с таблицей');
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-stop').waitFor();
      expect(fake.sent).toEqual([{ text: 'Сделай отчёт с таблицей', files: ['f-1', 'f-2'], replaces: 'm-2' }]);
      expect(await page.getByTestId('chat-message').count()).toBe(2);
      expect(await page.getByTestId('chat-message-not-accepted').count()).toBe(0);
      expect(await input.inputValue()).toBe('Черновик');
      expect(await page.getByTestId('chat-edit-bar').count()).toBe(0);
      expect(await page.getByTestId('chat-attachment').count()).toBe(0);
      fake.go();
      for (const again of [false, true]) {
        if (again) await page.reload();
        await expect.poll(() => page.locator('[data-testid="chat-message"][data-role="agent"]').getAttribute('data-status').catch(() => null)).toBe('done');
        expect(await page.getByTestId('chat-message-text').allInnerTexts()).toEqual(['Сделай отчёт с таблицей', 'Отчёт целиком.']);
        expect(await page.getByTestId('chat-message-edited').innerText()).toBe(entry('chatEdited').en);
      }
      expect(fake.deleted).toEqual([]);
    });
  });

  it('без правки тоже отправляется, но пометки «изменено» нет; снова не принят — меняется уже новый запрос', async () => {
    const fake = new FakeChat();
    fake.end = { notAccepted: [{ rule: 'hidden' }], canRetry: true };
    fake.go();
    await fake.run(async (page) => {
      await page.getByTestId('chat-message-retry').click();
      await page.getByTestId('chat-send').click();
      const m = msg(page, 4);
      await m.waitFor();
      await m.getByTestId('chat-message-retry').waitFor();
      expect(fake.sent[0]).toEqual({ text: 'Сделай отчёт', replaces: 'm-2' });
      expect(await page.getByTestId('chat-message-edited').count()).toBe(0);
    });
  });

  it('новый ответ сорвался: причина у него, запрос берётся в поле той же кнопкой', async () => {
    const fake = new FakeChat();
    fake.end = { status: 'error', errorReason: 'provider-unavailable', text: '', canRetry: true };
    fake.go();
    await fake.run(async (page) => {
      await page.getByTestId('chat-message-retry').click();
      await page.getByTestId('chat-input').fill('Короче');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => page.getByTestId('chat-message-error').getAttribute('data-error').catch(() => null)).toBe('provider-unavailable');
      await page.getByTestId('chat-message-retry').click();
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Короче');
    });
  });

  it('лимит трат: в ленте всё как было, правка в поле, над полем причина, строка лимита и «Поднять лимит»', async () => {
    for (const viewport of [undefined, { width: 390, height: 844 }]) {
      const fake = new FakeChat();
      fake.connections = [{ id: 'k', role: 'main', provider: 'openai', name: 'Мой', shared: null, limit: LIMIT, defaultModel: 'm', keyLast4: '1234', baseUrl: null, createdAt: AT }];
      fake.refuse = [() => ({ status: 409, body: { error: 'limit-reached', limit: LIMIT } })];
      await fake.run(async (page) => {
        await page.getByTestId('chat-message-retry').click();
        await page.getByTestId('chat-input').fill('Правка');
        await page.getByTestId('chat-send').click();
        await expect.poll(() => page.getByTestId('chat-send-error').getAttribute('data-error').catch(() => null)).toBe('limit-reached');
        expect(await page.getByTestId('chat-send-error').innerText()).toBe(entry('chatError_limit-reached').en);
        await page.getByTestId('chat-message-limit').waitFor();
        await page.getByTestId('chat-message-raise-limit').waitFor();
        expect(await page.getByTestId('chat-message-switch').isVisible()).toBe(true);
        expect(await page.getByTestId('chat-input').inputValue()).toBe('Правка');
        await page.getByTestId('chat-edit-bar').waitFor();
        expect(await msg(page, 2).getByTestId('chat-message-not-accepted').count()).toBe(1);
        expect(await page.getByTestId('chat-message').count()).toBe(2);
        await page.getByTestId('chat-send').click();
        await page.getByTestId('chat-stop').waitFor();
        expect(await page.getByTestId('chat-message-limit').count()).toBe(0);
      }, viewport);
    }
  });

  it('прочие отказы — те же, что при отправке, правка остаётся в поле', async () => {
    const fake = new FakeChat();
    fake.refuse = [() => ({ status: 409, body: { error: 'busy' } }), () => ({ status: 429, body: { error: 'too-many' } }), () => ({ status: 409, body: { error: 'no-model' } })];
    await fake.run(async (page) => {
      await page.getByTestId('chat-message-retry').click();
      for (const code of ['busy', 'too-many']) {
        await page.getByTestId('chat-send').click();
        await expect.poll(() => page.getByTestId('chat-send-error').getAttribute('data-error').catch(() => null)).toBe(code);
      }
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-no-model').waitFor();
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Сделай отчёт');
      await page.getByTestId('chat-edit-bar').waitFor();
    });
  });

  it('запрос уже изменили в другой вкладке: лента показывает, как есть, набранное не потеряно', async () => {
    const fake = new FakeChat();
    fake.refuse = [
      () => {
        fake.replace('m-2');
        fake.add({ role: 'person', text: 'Из другой вкладки', edited: true });
        fake.add({ text: 'Отчёт из другой вкладки.' });
        return { status: 409, body: { error: 'not-retryable' } };
      },
    ];
    await fake.run(async (page) => {
      await page.getByTestId('chat-message-retry').click();
      await page.getByTestId('chat-input').fill('Моя правка');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => page.getByTestId('chat-send-error').getAttribute('data-error').catch(() => null)).toBe('not-retryable');
      expect(await page.getByTestId('chat-message-text').allInnerTexts()).toEqual(['Из другой вкладки', 'Отчёт из другой вкладки.']);
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Моя правка');
      await page.getByTestId('chat-edit-cancel').click();
      expect(await page.getByTestId('chat-send-error').count()).toBe(0);
      expect(await page.getByTestId('chat-message-retry').count()).toBe(0);
    });
  });

  it('запрос изменили в другой вкладке, эта просто открыта: вернулись на неё — стоит новая пара, прежней нет', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await page.getByTestId('chat-message-retry').waitFor();
      fake.replace('m-2');
      fake.add({ role: 'person', text: 'Из другой вкладки', edited: true });
      fake.add({ text: 'Отчёт из другой вкладки.' });
      fake.unread = 1;
      for (const state of ['hidden', 'visible'])
        await page.evaluate((value) => {
          Object.defineProperty(document, 'visibilityState', { value, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        }, state);
      await expect.poll(() => page.getByTestId('chat-message-text').allInnerTexts()).toEqual(['Из другой вкладки', 'Отчёт из другой вкладки.']);
    });
  });

  it('человек написал дальше: кнопки у прежнего ответа нет, пометка остаётся', async () => {
    const fake = new FakeChat();
    fake.go();
    await fake.run(async (page) => {
      await page.getByTestId('chat-input').fill('Дальше');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => msg(page, 4).getAttribute('data-status').catch(() => null)).toBe('done');
      expect(await page.getByTestId('chat-message-retry').count()).toBe(0);
      expect(await page.getByTestId('chat-message-not-accepted').count()).toBe(1);
    });
  });

  it('«Принять» — только с разрешения сервера; после нажатия «принят человеком», причина видна, кнопок нет', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await page.getByTestId('chat-message-retry').waitFor();
      expect(await page.getByTestId('chat-message-accept').count()).toBe(0);
      Object.assign(fake.msgs[1] as FakeMsg, { canAccept: true });
      await page.reload();
      await page.getByTestId('chat-message-accept').click();
      expect(await page.getByTestId('chat-message-accepted').innerText()).toBe(entry('chatAccepted').en);
      expect(await page.getByTestId('chat-message-not-accepted').count()).toBe(0);
      expect(await rules(msg(page, 2))).toEqual(['not-read']);
      expect(await page.getByTestId('chat-message-accept').count()).toBe(0);
      expect(await page.getByTestId('chat-message-retry').count()).toBe(0);
      expect(fake.accepted).toEqual(['m-2']);
    });
  });

  it('«проверяется» — пока ответ идёт; «переделан N раз» — у принятого после переделки, с первого раза пометки нет', async () => {
    const fake = new FakeChat();
    Object.assign(fake.msgs[1] as FakeMsg, { notAccepted: [], canRetry: false, text: 'Сразу.', redone: 0 });
    fake.add({ text: 'Со второй попытки.', redone: 1 });
    fake.add({ text: 'С третьей.', redone: 2 });
    fake.add({ status: 'streaming', text: 'Пишу', checking: true });
    await fake.run(async (page) => {
      expect(await page.getByTestId('chat-message-redone').evaluateAll((all) => all.map((x) => [x.getAttribute('data-count'), x.textContent]))).toEqual([
        ['1', 'redone once'],
        ['2', 'redone 2 times'],
      ]);
      await msg(page, 5).getByTestId('chat-message-checking').waitFor();
      expect(await msg(page, 5).getByTestId('chat-message-text').innerText()).toBe('Пишу');
      fake.end = { checking: false };
      fake.go();
      await expect.poll(() => page.getByTestId('chat-message-checking').count()).toBe(0);
    });
  });
});
