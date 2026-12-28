// Архив чатов (карточка 6.132, #588; Т05.03, Т05.60). Адреса чата подменены по серверу 6.118 (PR #589), остальное —
// настоящий сервер с заглушкой входа и собранный интерфейс.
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
import type { Chat, WaitingMessage } from './api';
import { isMine } from './chat-archive';
import { launchWarmBrowser } from './test-browser';

const CHAT = 'c0000000-0000-4000-8000-000000000001';
const OTHER = 'c0000000-0000-4000-8000-000000000002';
const AT = '2026-12-28T08:00:00.000Z';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-archive-'));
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

type Who = 'author' | 'reader';
interface FakeMsg {
  id: string;
  seq: number;
  role: 'person' | 'agent';
  status: 'streaming' | 'done';
  text: string;
  more?: Record<string, unknown>;
}

const PROPOSAL = {
  id: 'p-1',
  kind: 'put',
  state: 'open',
  thing: { id: 't-1', kind: 'file', title: 'plan.txt' },
  categories: [],
  categoriesNow: [],
  visibility: 'hidden',
  seenNow: { master: false, roles: [], people: 0, title: false },
  seenAfter: { master: true, roles: [], people: 0, title: false },
  expiresAt: '2027-01-28T08:00:00.000Z',
  resultId: null,
};

/** Один чат на сервере: автор и читающий видят его каждый по-своему. */
class FakeChat {
  archived = false;
  /** Открыт другим: canSend у читающего false всегда. */
  open = false;
  msgs: FakeMsg[] = [
    { id: 'm-1', seq: 1, role: 'person', status: 'done', text: 'Вопрос' },
    { id: 'm-2', seq: 2, role: 'agent', status: 'done', text: 'Ответ.', more: { notAccepted: [{ rule: 'not-read' }], canAccept: true, proposals: [PROPOSAL] } },
  ];
  waiting: WaitingMessage[] = [];
  /** Чат уведомлений: в архив не уходит. */
  system = false;
  /** Чужой личный чат: сервер отвечает, что его нет. */
  hidden = false;
  /** Чат и переписка больше не читаются. */
  broken = false;
  /** Отказ на само архивирование. */
  refuse: number | null = null;
  puts: unknown[] = [];
  posts: string[] = [];
  lists: string[] = [];
  private version = 0;
  private wake: (() => void)[] = [];

  /** Убрать в архив или вернуть, как это сделала бы другая вкладка. */
  turn(archived: boolean): void {
    this.archived = archived;
    if (archived) this.waiting = this.waiting.map((w) => ({ problem: 'archived', ...w }));
    this.touch();
  }
  touch(): void {
    this.version++;
    for (const w of this.wake.splice(0)) w();
  }

  async run(work: (page: Page) => Promise<void>, { who = 'author', path = `/cabinet/comp/chats/${CHAT}`, width = 1280 }: { who?: Who; path?: string; width?: number } = {}): Promise<void> {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|notifications|things|categories|me\/llm-connections|llm-connections|base)(\/.*)?(\?.*)?$/, (route) => this.handle(route, who));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(`${base}${path}`);
      await work(page);
    } finally {
      await context.close();
    }
  }

  private view(who: Who): Record<string, unknown> {
    const mine = who === 'author';
    return { id: CHAT, title: 'Отпуск', system: this.system ? 'notifications' : null, agentId: null, personal: !this.open, connectionId: null, model: null, modelSource: 'default', connectionMissing: false, tools: true, plan: null, createdAt: AT, lastMessageAt: AT, unread: 0, runningMessageId: null, canSend: mine && !this.archived, archived: this.archived, openFrom: null, hide: mine && this.open ? 'read' : null, skillStops: [] };
  }

  private async handle(route: Route, who: Who): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (this.hidden && path !== '/api/chats') return json(404, { error: 'not-found' });
    if (path.startsWith('/api/things')) return json(200, { id: CHAT, visibility: this.open ? 'hidden' : 'personal' });
    if (path.startsWith('/api/categories')) return json(200, { items: [] });
    if (path === '/api/base') {
      const found = { access: true, id: CHAT, kind: 'chat', type: 'chat', subtype: null, title: 'Отпуск', author: { id: 'p-master', email: 'm@example.com' }, createdAt: AT, categoryIds: [], visibility: 'personal', file: null, match: 'title', snippet: null };
      const message = { access: true, kind: 'message', chatId: CHAT, messageId: 'm-1', title: 'Отпуск', role: 'person', createdAt: AT, match: 'text', snippet: 'Вопрос' };
      const mark = this.archived ? { archived: true } : {};
      return json(200, { items: [{ ...found, ...mark }, { ...message, ...mark }, { ...found, id: OTHER, title: 'Живой' }], next: null, personal: 'ok' });
    }
    if (path === '/api/chats') {
      this.lists.push(url.search);
      const old = url.searchParams.get('archived') === '1';
      if (url.searchParams.has('cursor')) return json(200, { chats: [{ ...this.view(who), id: OTHER, title: 'Давний' }], nextCursor: null, titlesLocked: false });
      return json(200, { chats: old === this.archived ? [this.view(who)] : [], nextCursor: old && this.archived ? 'next' : null, titlesLocked: false });
    }
    if (path.endsWith('/archive')) {
      if (this.refuse !== null) return json(this.refuse, { error: 'forbidden' });
      const body = req.postDataJSON() as { archived: boolean };
      this.puts.push(body);
      this.turn(body.archived);
      return json(200, body);
    }
    if (path.endsWith('/tasks')) return json(404, { error: 'not-found' });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path.endsWith('/skills')) return json(200, { items: [], total: 0 });
    if (path.endsWith('/news')) {
      const seen = Number(url.searchParams.get('after')?.split('.')[1]);
      if (seen === this.version) await new Promise<void>((r) => this.wake.push(r));
      return json(200, { mark: `v.${this.version}`, reload: true, messages: [], writing: [] }).catch(() => undefined);
    }
    if (path.endsWith('/stop')) {
      this.msgs = this.msgs.map((m) => ({ ...m, status: 'done' }));
      this.touch();
      return json(200, { stopped: true });
    }
    if (path.endsWith('/updates')) {
      const m = this.msgs.find((x) => path.includes(`/${x.id}/`));
      if (m?.status === 'streaming' && Number(url.searchParams.get('after')) > 0) await new Promise<void>((r) => this.wake.push(r));
      return json(200, { position: 9, text: m?.text ?? '', status: m?.status ?? 'done', errorReason: null, provider: 'openai', model: 'm', reset: true, nextMessageId: null, waitingRevision: 0 }).catch(() => undefined);
    }
    if (path.endsWith('/messages') && req.method() === 'POST') {
      if (this.archived) return json(409, { error: 'archived' });
      const { text } = req.postDataJSON() as { text: string };
      this.posts.push(text);
      const n = this.msgs.length;
      this.waiting = [];
      this.msgs.push({ id: `m-${n + 1}`, seq: n + 1, role: 'person', status: 'done', text }, { id: `m-${n + 2}`, seq: n + 2, role: 'agent', status: 'done', text: 'Готово.' });
      return json(202, { person: { id: `m-${n + 1}`, seq: n + 1 }, agent: { id: `m-${n + 2}`, seq: n + 2, status: 'streaming', provider: 'openai', model: 'm' } });
    }
    if (this.broken) return json(500, { error: 'internal' });
    if (path.endsWith('/messages')) {
      const after = url.searchParams.get('after');
      const canSend = who === 'author' && !this.archived;
      const messages = this.msgs
        .filter((m) => after === null || m.seq > Number(after))
        .map(({ text, more, ...m }) => ({ ...m, errorReason: null, parts: [{ type: 'text', text }], position: 0, provider: 'openai', model: 'm', createdAt: AT, ...more, ...(more?.['canAccept'] ? { canAccept: canSend, canRetry: canSend } : {}) }));
      return json(200, { messages: messages.reverse(), waiting: who === 'author' ? this.waiting : [], nextBefore: null, mark: `v.${this.version}`, canSend });
    }
    return json(200, { chat: this.view(who) });
  }
}

const archiveIt = async (page: Page): Promise<void> => {
  await page.getByTestId('chat-menu').click();
  await page.getByTestId('chat-archive').click();
};
const gone = async (page: Page, ids: readonly string[]): Promise<void> => {
  for (const id of ids) expect([id, await page.getByTestId(id).count()]).toEqual([id, 0]);
};
const NO_ERRORS = ['chat-send-error', 'chat-waiting-error', 'chat-archive-error', 'chat-load-error'];

describe('кто автор', () => {
  // Таблица сервера — #588 8137541954; её вторая строка (чужой личный чат: 404) проверена на странице ниже.
  it('писать можно — автор; в архиве автора выдают личный чат и способ закрывать ответы, читающего не выдаёт ничто', () => {
    const c = (more: Partial<Chat>): Chat => ({ personal: false, hide: null, ...more }) as unknown as Chat;
    const archived = { canSend: false, archived: true };
    expect(isMine(c({ ...archived, personal: true }))).toBe(true);
    for (const hide of ['read', 'any'] as const) expect(isMine(c({ ...archived, hide }))).toBe(true);
    expect(isMine(c(archived))).toBe(false);
    // Снова сделан личным: выбор способа, даже если остался, ничего не меняет.
    expect(isMine(c({ ...archived, personal: true, hide: 'read' }))).toBe(true);
    // Не в архиве решает право писать; сервер до 5.5 его не присылал.
    expect(isMine(c({ canSend: true }))).toBe(true);
    expect(isMine(c({}))).toBe(true);
    expect(isMine(c({ canSend: false }))).toBe(false);
  });
});

describe('архив чатов', () => {
  it('«Архивировать» без вопроса: переписка цела, поля и действий нет, чат ушёл из списка; «Отменить» всё возвращает, набранное цело', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await page.getByTestId('comp-chat').waitFor();
      await page.getByTestId('chat-input').fill('набрано');
      for (const id of ['chat-message-accept', 'proposal-yes']) expect([id, await page.getByTestId(id).count()]).toEqual([id, 1]);
      // Меню закрывают Esc и нажатие мимо.
      await page.getByTestId('chat-menu').click();
      await page.keyboard.press('Escape');
      await expect.poll(() => page.getByTestId('chat-menu-list').count()).toBe(0);
      await archiveIt(page);
      await page.getByTestId('chat-archive-undo').waitFor();
      expect(fake.puts).toEqual([{ archived: true }]);
      expect(await page.getByTestId('chat-archived').innerText()).toBe('Chat is in the archive');
      expect(await page.getByTestId('chat-page').getAttribute('data-archived')).toBe('true');
      expect(await page.getByTestId('chat-message').count()).toBe(2);
      await expect.poll(() => page.getByTestId('chat-message-accept').count()).toBe(0);
      await gone(page, ['chat-input', 'chat-send', 'chat-attach', 'chat-model', 'chat-read-only', 'chat-unarchive', 'proposal-yes', 'chat-stop', ...NO_ERRORS]);
      expect(await page.getByTestId('proposal').count()).toBe(1);
      expect(await page.getByTestId('chat-share').count()).toBe(1);
      expect(await page.locator('.chat-message.person .chat-who').innerText()).toBe('You');
      await expect.poll(() => page.getByTestId('comp-chat').count()).toBe(0);
      await page.getByTestId('chat-archive-undo').click();
      await expect.poll(() => page.getByTestId('comp-chat').count()).toBe(1);
      expect(await page.getByTestId('chat-input').inputValue()).toBe('набрано');
      await expect.poll(() => page.getByTestId('chat-message-accept').count()).toBe(1);
      expect(fake.puts).toEqual([{ archived: true }, { archived: false }]);
    });
  });

  it('список архива: своя ссылка, «Ещё», чат открывается с памятью об архиве; «Вернуть» возвращает и обычный список', async () => {
    const fake = new FakeChat();
    fake.archived = true;
    fake.open = true;
    await fake.run(
      async (page) => {
        await page.getByTestId('comp-chats-empty').waitFor();
        await page.getByTestId('comp-archive-open').click();
        await page.getByTestId('comp-archived-chat').waitFor();
        expect(new URL(page.url()).pathname).toBe('/cabinet/comp/archive');
        await gone(page, ['comp-new-chat', 'comp-notifications', 'comp-chat-list', 'comp-archive-open']);
        await page.getByTestId('comp-archive-more').click();
        await expect.poll(() => page.getByTestId('comp-archived-chat').allInnerTexts()).toEqual(['Отпуск', 'Давний']);
        expect(fake.lists.at(-1)).toBe('?archived=1&cursor=next');
        await page.getByTestId('comp-archived-chat').first().click();
        await page.getByTestId('chat-unarchive').waitFor();
        expect(await page.getByTestId('comp-archive-list').count()).toBe(1);
        // У открытого другим чата автор остаётся автором.
        expect(await page.locator('.chat-message.person .chat-who').innerText()).toBe('You');
        await page.getByTestId('chat-unarchive').click();
        await page.getByTestId('chat-input').waitFor();
        await expect.poll(() => page.getByTestId('comp-chat').count()).toBe(1);
        expect(new URL(page.url()).search).toBe('');
      },
      { path: '/cabinet/comp' },
    );
  });

  it('телефон: «назад» из архивного чата ведёт в архив; архив пуст — сказано', async () => {
    const fake = new FakeChat();
    fake.archived = true;
    await fake.run(
      async (page) => {
        await page.getByTestId('comp-archived-chat').click();
        await page.getByTestId('chat-archived').waitFor();
        await page.getByTestId('chat-back-to-list').click();
        await page.getByTestId('comp-archived-chat').waitFor();
        fake.archived = false;
        await page.reload();
        expect(await page.getByTestId('comp-archive-empty').innerText()).toBe('No chats in the archive.');
        await page.getByTestId('comp-archive-back').click();
        await page.getByTestId('comp-chat').waitFor();
      },
      { path: '/cabinet/comp/archive', width: 390 },
    );
  });

  it('отправку не приняли, чат уже в архиве, а перечитать его не вышло: архив всё равно виден, набранное цело', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await page.getByTestId('chat-input').fill('Не уйдёт');
      fake.archived = true;
      fake.broken = true;
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-unarchive').waitFor();
      await gone(page, ['chat-input', 'chat-send', ...NO_ERRORS]);
      expect(fake.posts).toEqual([]);
      fake.broken = false;
      await page.getByTestId('chat-unarchive').click();
      await expect.poll(() => page.getByTestId('chat-input').inputValue()).toBe('Не уйдёт');
    });
  });

  it('читающий: открытая страница сама становится архивной и обратно; ни меню, ни кнопки возврата у него нет', async () => {
    const fake = new FakeChat();
    fake.open = true;
    await fake.run(
      async (page) => {
        await page.getByTestId('chat-read-only').waitFor();
        fake.turn(true);
        await page.getByTestId('chat-archived').waitFor();
        await gone(page, ['chat-menu', 'chat-unarchive', 'chat-archive-undo', 'chat-read-only', 'chat-share', 'chat-stop']);
        expect(await page.locator('.chat-message.person .chat-who').innerText()).toBe('Chat author');
        fake.turn(false);
        await page.getByTestId('chat-read-only').waitFor();
        await gone(page, ['chat-archived']);
      },
      { who: 'reader' },
    );
  });

  it('ответ идёт и сообщение ждёт: «Стоп» работает, у ждущего причина; после возврата само не ушло, ушло со следующим', async () => {
    const fake = new FakeChat();
    fake.msgs.push({ id: 'm-3', seq: 3, role: 'person', status: 'done', text: 'Ещё' }, { id: 'm-4', seq: 4, role: 'agent', status: 'streaming', text: 'Пишу' });
    fake.waiting = [{ id: 'w-1', text: 'Подождёт', files: [], createdAt: AT }];
    await fake.run(async (page) => {
      await page.getByTestId('chat-stop').waitFor();
      await archiveIt(page);
      await page.getByTestId('chat-archived').waitFor();
      const note = page.getByTestId('chat-waiting-note');
      await expect.poll(() => note.innerText()).toBe('Not sent. The chat is in the archive. After you return it, this will be sent together with your next message.');
      expect(await page.getByTestId('chat-waiting').getAttribute('data-problem')).toBe('archived');
      await page.getByTestId('chat-stop').click();
      await expect.poll(() => page.getByTestId('chat-stop').count()).toBe(0);
      await page.getByTestId('chat-archive-undo').click();
      await expect.poll(() => note.innerText()).toBe('Not sent. The chat was in the archive. It will be sent together with your next message.');
      expect(fake.posts).toEqual([]);
      await page.getByTestId('chat-input').fill('Следующее');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => page.getByTestId('chat-waiting').count()).toBe(0);
      expect(fake.posts).toEqual(['Следующее']);
    });
  });

  it('придержанное непринятым ответом в архиве не отправить', async () => {
    const fake = new FakeChat();
    fake.archived = true;
    fake.waiting = [{ id: 'w-1', text: 'Держим', files: [], createdAt: AT, held: true, problem: 'archived' }];
    await fake.run(async (page) => {
      await page.getByTestId('chat-waiting').waitFor();
      expect(await page.getByTestId('chat-waiting').getAttribute('data-state')).toBe('problem');
      await gone(page, ['chat-waiting-send']);
      expect(await page.getByTestId('chat-waiting-cancel').count()).toBe(1);
    });
  });

  it('чат убрали в архив, а страница ещё не знает: отправка показывает архив, без ошибки, текст цел', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await page.getByTestId('chat-input').fill('Поздно');
      fake.archived = true;
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-unarchive').waitFor();
      await gone(page, NO_ERRORS);
      await page.getByTestId('chat-unarchive').click();
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Поздно');
    });
  });

  it('чат уведомлений и чужой личный чат: меню нет', async () => {
    const notifications = new FakeChat();
    notifications.system = true;
    await notifications.run(async (page) => {
      await page.getByTestId('chat-input').waitFor();
      await gone(page, ['chat-menu', 'chat-archived']);
    });
    const closed = new FakeChat();
    closed.hidden = true;
    await closed.run(async (page) => {
      await page.getByTestId('chat-not-found').waitFor();
      await gone(page, ['chat-menu', 'chat-archived']);
    });
  });

  it('архивировать не вышло: сбой — строка рядом с меню, отказ в праве — без неё', async () => {
    const fake = new FakeChat();
    fake.refuse = 500;
    await fake.run(async (page) => {
      await archiveIt(page);
      expect(await page.getByTestId('chat-archive-error').innerText()).toBe('Could not do it. Try again.');
      fake.refuse = 403;
      await archiveIt(page);
      await expect.poll(() => page.getByTestId('chat-archive-error').count()).toBe(0);
      expect(await page.getByTestId('chat-input').count()).toBe(1);
    });
  });

  it('поиск: пометка у чата и сообщения из архива, у остальных её нет', async () => {
    const fake = new FakeChat();
    fake.archived = true;
    await fake.run(
      async (page) => {
        await page.getByTestId('base-item').first().waitFor();
        expect(await page.getByTestId('base-item').evaluateAll((all) => all.map((x) => x.querySelector('[data-testid=base-item-archived]')?.textContent ?? null))).toEqual(['in the archive', 'in the archive', null]);
      },
      { path: '/home/knowledge' },
    );
  });
});
