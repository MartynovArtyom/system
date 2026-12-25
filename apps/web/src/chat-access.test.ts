// Видимость чата и «Поделиться» (карточка 5.23; Т05.27, Т05.29–Т05.36, Т05.38). Адреса подменены по договору 5.15
// (#290 и описание PR 5.15; «кому» по почте — #345 7987608366); остальное — настоящий сервер с заглушкой входа.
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
import { ApiError, type CategoryVisibility, type HideAnswers, type OpeningNotice, type ThingGrant } from './api';
import { CHAT_ACCESS_ERRORS, chatAccessError, noticeOf } from './chat-access';
import { entry } from './i18n';

const ID = '00000000-0000-4000-8000-000000000001';
const ME = { id: 'p-master', email: 'master@example.com' };
const ANNA = { id: 'p-anna', email: 'anna@example.com' };
const notice = (more: Partial<OpeningNotice> = {}): OpeningNotice => ({
  visibility: 'hidden',
  history: 'all',
  seenAfter: { author: ME, master: true, roles: [], people: 0, title: false, everyone: false },
  named: [],
  messages: 12,
  files: 0,
  personalFiles: 0,
  confirm: 'c-1',
  ...more,
});

describe('отказы', () => {
  it('у каждого свой текст на EN и UK; предупреждение — не отказ', () => {
    for (const e of CHAT_ACCESS_ERRORS) for (const lang of ['en', 'uk'] as const) expect(entry(`chatAccessError_${e}`)[lang].trim()).not.toBe('');
    expect(chatAccessError(new ApiError(409, 'answer-running'))).toBe('answer-running');
    expect(chatAccessError(new ApiError(423, 'locked'))).toBe('personal-closed');
    expect(chatAccessError(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'email'))).toBe('bad-email');
    expect(chatAccessError(new ApiError(400, 'self'))).toBe('bad-email');
    expect(chatAccessError(new ApiError(404, 'unknown-person'))).toBe('unknown-person');
    expect(chatAccessError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(chatAccessError(new Error('сеть'))).toBe('failed');
    expect(noticeOf(new ApiError(409, 'answer-running'))).toBeNull();
    expect(noticeOf(new ApiError(409, 'confirm-required', undefined, undefined, undefined, undefined, undefined, notice()))?.messages).toBe(12);
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-chat-access-'));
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

type Body = Record<string, unknown> | null;
type Refusal = { status: number; body: unknown };

/** Один чат: закрыт, пока не подтвердят. */
class FakeChat {
  closed = true;
  canSend = true;
  visibility: CategoryVisibility = 'hidden';
  openFrom: number | null = null;
  hide: HideAnswers | undefined;
  grants: ThingGrant[] = [];
  messages: unknown[] = [];
  /** Что сервер скажет вместо выполнения; null — выполнить. */
  refuse: (method: string, body: Body) => Refusal | null = () => null;
  writes: { method: string; path: string; body: Body }[] = [];

  async run(work: (page: Page) => Promise<void>): Promise<void> {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|things)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(`${base}/cabinet/comp/chats/${ID}`);
      await page.getByTestId('chat-page').waitFor();
      await work(page);
    } finally {
      await context.close();
    }
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const json = (status: number, body: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const chat = {
      id: ID, agentId: 'a-1', title: 'Смета', personal: this.closed, createdAt: '2026-12-22T08:00:00.000Z', lastMessageAt: null,
      runningMessageId: null, connectionId: null, model: null, connectionMissing: false, canSend: this.canSend, openFrom: this.openFrom, hide: this.hide,
    };
    if (path === '/api/chats') return json(200, { chats: [chat], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path.startsWith('/api/chats/')) return json(200, path.endsWith('/messages') ? { messages: this.messages, nextBefore: null, nextAfter: null } : { chat });
    const body = req.postData() ? (req.postDataJSON() as Body) : null;
    if (method !== 'GET') {
      this.writes.push({ method, path: path.slice(`/api/things/${ID}`.length), body });
      const no = this.refuse(method, body);
      if (no) return json(no.status, no.body);
    }
    if (path.endsWith('/access') && method === 'GET') return json(200, { items: this.grants });
    if (method === 'POST') {
      this.grants = [...this.grants, { person: ANNA, grantedAt: '2026-12-23T08:00:00.000Z', grantedBy: ME, byRequest: false }];
      this.closed = false;
      return json(201, { person: ANNA });
    }
    if (method === 'DELETE') {
      this.grants = [];
      return json(200, { offer: 'personal' });
    }
    if (method === 'PATCH' && body?.['hide'] && !body['visibility']) this.hide = body['hide'] as HideAnswers;
    else if (method === 'PATCH') {
      this.closed = body?.['visibility'] === 'personal';
      this.visibility = body?.['visibility'] as CategoryVisibility;
      this.openFrom = body?.['history'] === 'new' ? 13 : null;
    }
    return json(200, { id: ID, kind: 'chat', title: 'Смета', authorId: ME.id, createdAt: chat.createdAt, visibility: this.closed ? 'hidden' : this.visibility });
  }
}

const shown = (page: Page): Promise<string | null> => page.getByTestId('chat-visibility').getAttribute('data-visibility');

describe('видимость чата', () => {
  it('«публичное»: сначала выбор, потом числа и подтверждение; вернуть «личное» — без вопроса', async () => {
    const fake = new FakeChat();
    const seenAfter = { ...notice().seenAfter, title: true, everyone: true };
    fake.refuse = (_, body) => {
      if (body?.['visibility'] === 'personal' || body?.['confirm'] === 'c-new') return null;
      const h = body?.['history'];
      return { status: 409, body: { error: 'confirm-required', ...notice({ visibility: 'public', seenAfter, history: (h ?? null) as 'all' | null, messages: h === 'new' ? 0 : 12, confirm: h === undefined ? null : `c-${String(h)}` }) } };
    };
    await fake.run(async (page) => {
      // У вещи закрытого чата видимость может быть любой: закрытость говорит сам чат.
      expect(await shown(page)).toBe('personal');
      await page.getByTestId('chat-visibility').click();
      await page.locator('[data-testid=chat-visibility-option][data-visibility=public]').click();
      const seen = page.getByTestId('chat-open-seen');
      expect(await seen.innerText()).toBe('everyone in the company\nthe Master');
      const confirm = page.getByTestId('chat-open-confirm');
      expect(await confirm.isDisabled()).toBe(true);
      expect(await page.getByTestId('chat-open-counts').count()).toBe(0);
      expect(await page.getByTestId('chat-visibility-menu').count()).toBe(0);
      await page.locator('[data-value=all]').check();
      await expect.poll(() => page.getByTestId('chat-open-counts').getAttribute('data-messages')).toBe('12');
      await page.locator('[data-value=new]').check();
      await expect.poll(() => page.getByTestId('chat-open-counts').getAttribute('data-messages')).toBe('0');
      await confirm.click();
      await expect.poll(() => shown(page)).toBe('public');
      expect(await page.getByTestId('chat-open-warning').count()).toBe(0);
      expect(fake.writes.map((w) => w.body)).toEqual([
        { visibility: 'public' },
        { visibility: 'public', history: 'all' },
        { visibility: 'public', history: 'new' },
        { visibility: 'public', history: 'new', confirm: 'c-new' },
      ]);
      // Выбрано «только новое»: прежнее можно открыть позже, а «личное» возвращается сразу.
      await page.getByTestId('chat-visibility').click();
      await page.getByTestId('chat-open-earlier').waitFor();
      await page.locator('[data-testid=chat-visibility-option][data-visibility=personal]').click();
      await expect.poll(() => shown(page)).toBe('personal');
      expect(fake.writes.at(-1)?.body).toEqual({ visibility: 'personal' });
    });
  });

  it('«скрытое»: роли, люди, файлы, личные файлы; отмена ничего не меняет', async () => {
    const fake = new FakeChat();
    const roles = [{ id: 'r-1', name: 'Продажи', builtin: null, people: 3 }];
    fake.refuse = () => ({ status: 409, body: { error: 'confirm-required', ...notice({ seenAfter: { ...notice().seenAfter, roles, people: 1 }, named: [ANNA], files: 2, personalFiles: 1 }) } });
    await fake.run(async (page) => {
      await page.getByTestId('chat-visibility').click();
      await page.locator('[data-testid=chat-visibility-option][data-visibility=hidden]').click();
      expect(await page.getByTestId('chat-open-seen').innerText()).toBe('the Master\nrole “Продажи”, people: 3\nanna@example.com');
      const counts = await page.getByTestId('chat-open-counts').innerText();
      for (const part of ['opened: 12', 'Files to be opened: 2', 'stay closed: 1']) expect(counts).toContain(part);
      expect(await page.getByTestId('chat-open-history').count()).toBe(0);
      await page.getByTestId('chat-open-cancel').click();
      expect(await page.getByTestId('chat-open-warning').count()).toBe(0);
      expect(await shown(page)).toBe('personal');
      expect(fake.writes).toHaveLength(1);
    });
  });

  it('круг сменился, пока читали: предупреждение новое, подтвердить надо заново', async () => {
    const fake = new FakeChat();
    fake.refuse = (_, body) =>
      body?.['confirm'] === 'c-2' ? null : { status: 409, body: { error: 'confirm-required', ...(body?.['confirm'] === undefined ? notice() : notice({ named: [ANNA], confirm: 'c-2' })) } };
    await fake.run(async (page) => {
      await page.getByTestId('chat-visibility').click();
      await page.locator('[data-testid=chat-visibility-option][data-visibility=hidden]').click();
      await page.getByTestId('chat-open-confirm').click();
      await page.getByTestId('chat-open-changed').waitFor();
      expect(await page.getByTestId('chat-open-named').innerText()).toBe('anna@example.com');
      expect(await shown(page)).toBe('personal');
      await page.getByTestId('chat-open-confirm').click();
      await expect.poll(() => shown(page)).toBe('hidden');
    });
  });

  it('какие ответы закрыть: «обычно» стоит само, числа у каждого способа; выбрали «строго» — новое предупреждение и подтверждение по нему', async () => {
    const fake = new FakeChat();
    const answers = { total: 40, hidden: { read: 7, any: 14 }, unknown: 4 };
    fake.refuse = (_, body) => {
      const hide = (body?.['hide'] ?? 'read') as HideAnswers;
      return body?.['confirm'] === `c-${hide}` ? null : { status: 409, body: { error: 'confirm-required', ...notice({ hide, answers, mentioned: { chats: 2, files: 1 }, confirm: `c-${hide}` }) } };
    };
    await fake.run(async (page) => {
      await page.getByTestId('chat-visibility').click();
      await page.locator('[data-testid=chat-visibility-option][data-visibility=hidden]').click();
      const option = (h: HideAnswers) => page.locator(`[data-testid=chat-hide-option][data-value=${h}]`);
      await option('read').waitFor();
      expect(await option('read').isChecked()).toBe(true);
      // Под способом — закрытое из-за него, закрытое при любом — отдельно.
      const text = await page.getByTestId('chat-hide').innerText();
      for (const part of ['because of this: 3 of 40', 'because of this: 10 of 40', 'either way: 4 of 40', 'after the first closed answer']) expect(text).toContain(part);
      expect(await page.getByTestId('chat-hide-names').innerText()).toContain('Personal chats: 2, personal files: 1.');
      await option('any').check();
      await expect.poll(() => page.getByTestId('chat-hide').getAttribute('data-hide')).toBe('any');
      // При «строго» строк о личном в открытых ответах нет.
      expect(await page.getByTestId('chat-hide-names').count()).toBe(0);
      await page.getByTestId('chat-open-confirm').click();
      await expect.poll(() => shown(page)).toBe('hidden');
      expect(fake.writes.map((w) => w.body)).toEqual([{ visibility: 'hidden' }, { visibility: 'hidden', hide: 'any' }, { visibility: 'hidden', hide: 'any', confirm: 'c-any' }]);
    });
  });

  it('закрывать из-за выбора нечего — выбора нет; закрыто при любом способе — только число; открывают только новое — ни того, ни другого', async () => {
    for (const [answers, history, blocks] of [
      [{ total: 5, hidden: { read: 0, any: 0 }, unknown: 0 }, 'all', 0],
      [{ total: 5, hidden: { read: 5, any: 5 }, unknown: 5 }, 'all', 1],
      [{ total: 0, hidden: { read: 0, any: 0 }, unknown: 0 }, 'new', 0],
    ] as const) {
      const fake = new FakeChat();
      fake.refuse = () => ({ status: 409, body: { error: 'confirm-required', ...notice({ hide: 'read', answers, history }) } });
      await fake.run(async (page) => {
        await page.getByTestId('chat-visibility').click();
        await page.locator('[data-testid=chat-visibility-option][data-visibility=hidden]').click();
        await page.getByTestId('chat-open-confirm').waitFor();
        expect(await page.getByTestId('chat-hide-choice').count()).toBe(0);
        expect(await page.getByTestId('chat-hide-unknown').count()).toBe(blocks);
        expect(await page.getByTestId('chat-hide-names').count()).toBe(0);
      });
    }
  });

  it('сменить способ у открытого чата: на «обычно» — с предупреждением, на «строго» — сразу', async () => {
    const fake = Object.assign(new FakeChat(), { closed: false, hide: 'any' as HideAnswers });
    fake.refuse = (_, body) =>
      body?.['hide'] === 'read' && body['confirm'] !== 'c-1'
        ? { status: 409, body: { error: 'confirm-required', ...notice({ hide: 'read', answers: { total: 9, hidden: { read: 2, any: 6 }, unknown: 0 } }) } }
        : null;
    await fake.run(async (page) => {
      const item = page.getByTestId('chat-hide-change');
      await page.getByTestId('chat-visibility').click();
      await item.click();
      expect(await page.getByTestId('chat-open-dialog').getByRole('heading').innerText()).toBe('Some of the closed answers will open');
      expect(await page.getByTestId('chat-hide-choice').count()).toBe(0);
      expect(await page.getByTestId('chat-hide').innerText()).toContain('because of this: 2 of 9');
      await page.getByTestId('chat-open-confirm').click();
      await expect.poll(() => page.getByTestId('chat-open-warning').count()).toBe(0);
      await page.getByTestId('chat-visibility').click();
      await expect.poll(() => item.getAttribute('data-hide')).toBe('read');
      await item.click();
      await expect.poll(() => fake.hide).toBe('any');
      expect(fake.writes.map((w) => w.body)).toEqual([{ hide: 'read' }, { hide: 'read', confirm: 'c-1' }, { hide: 'any' }]);
    });
  });

  it('открыть прежнее у публичного: то же предупреждение, без выбора', async () => {
    const fake = Object.assign(new FakeChat(), { closed: false, visibility: 'public', openFrom: 13 });
    fake.refuse = (_, body) => (body?.['confirm'] === 'c-1' ? null : { status: 409, body: { error: 'confirm-required', ...notice({ visibility: 'public' }) } });
    await fake.run(async (page) => {
      await expect.poll(() => shown(page)).toBe('public');
      await page.getByTestId('chat-visibility').click();
      await page.getByTestId('chat-open-earlier').click();
      expect(await page.getByTestId('chat-open-dialog').getByRole('heading').innerText()).toBe('The earlier messages will be opened');
      expect(await page.getByTestId('chat-open-history').count()).toBe(0);
      await page.getByTestId('chat-open-confirm').click();
      await expect.poll(() => page.getByTestId('chat-open-warning').count()).toBe(0);
      expect(fake.writes.at(-1)?.body).toEqual({ visibility: 'public', history: 'all', confirm: 'c-1' });
    });
  });

  it('открыли чат: под прежним ответом сразу видно, что он закрыт части читателей', async () => {
    const fake = new FakeChat();
    const answer = (more: object): unknown => ({ id: 'm-1', seq: 1, role: 'agent', status: 'done', parts: [{ type: 'text', text: 'Готово.' }], createdAt: '2026-12-22T08:00:00.000Z', position: 0, ...more });
    fake.messages = [answer({})];
    await fake.run(async (page) => {
      await page.getByText('Готово.').waitFor();
      expect(await page.getByTestId('chat-message-for-others').count()).toBe(0);
      fake.messages = [answer({ forOthers: 'closed' })];
      await page.getByTestId('chat-visibility').click();
      await page.locator('[data-testid=chat-visibility-option][data-visibility=hidden]').click();
      await page.getByTestId('chat-message-for-others').waitFor();
    });
  });

  it('агент отвечает — причина словами, чат закрыт; читающему видимость без кнопок', async () => {
    const fake = new FakeChat();
    fake.refuse = () => ({ status: 409, body: { error: 'answer-running' } });
    await fake.run(async (page) => {
      await page.getByTestId('chat-visibility').click();
      await page.locator('[data-testid=chat-visibility-option][data-visibility=hidden]').click();
      expect(await page.getByTestId('chat-visibility-error').getAttribute('data-error')).toBe('answer-running');
      expect(await shown(page)).toBe('personal');
    });
    await Object.assign(new FakeChat(), { closed: false, canSend: false }).run(async (page) => {
      const label = page.getByTestId('chat-visibility');
      expect(await label.innerText()).toBe('Visibility: hidden');
      expect(await label.evaluate((e) => e.tagName)).toBe('SPAN');
      expect(await page.getByTestId('chat-share').count()).toBe(0);
    });
  });
});

describe('личный файл в открытом чате', () => {
  it('читающий видит отметку на месте файла, без имени (Т05.32)', async () => {
    const fake = Object.assign(new FakeChat(), { closed: false, canSend: false });
    fake.messages = [
      { id: 'm-1', seq: 1, role: 'person', status: 'done', errorReason: null, position: 0, provider: null, model: null, createdAt: '2026-12-22T08:00:00.000Z', parts: [{ type: 'personal-file' }, { type: 'personal-file' }] },
    ];
    await fake.run(async (page) => {
      const note = page.getByTestId('chat-message-personal-file');
      expect(await note.innerText()).toBe('A personal file: it is closed from you × 2');
      expect(await page.getByTestId('chat-message-text').count()).toBe(0);
    });
  });
});

describe('«Поделиться»', () => {
  it('личный чат: предупреждение, подтверждение, человек в списке; забрали у последнего — предложение вернуть «личное»', async () => {
    const fake = new FakeChat();
    fake.refuse = (method, body) => (method === 'POST' && body?.['confirm'] === undefined ? { status: 409, body: { error: 'confirm-required', ...notice({ named: [ANNA] }) } } : null);
    await fake.run(async (page) => {
      await page.getByTestId('chat-share').click();
      await page.getByTestId('chat-share-empty').waitFor();
      await page.getByTestId('chat-share-email').fill(' anna@example.com ');
      await page.getByTestId('chat-share-email').press('Enter');
      expect(await page.getByTestId('chat-open-seen').getAttribute('data-master')).toBe('true');
      // Отмена возвращает к той же почте: ничего не выдано.
      await page.getByTestId('chat-open-cancel').click();
      expect(await page.getByTestId('chat-share-email').inputValue()).toBe('anna@example.com');
      await page.getByTestId('chat-share-submit').click();
      await page.getByTestId('chat-open-confirm').click();
      await expect.poll(() => page.getByTestId('chat-share-person').count()).toBe(1);
      expect(await shown(page)).toBe('hidden');
      expect(fake.writes.at(-1)).toEqual({ method: 'POST', path: '/access', body: { email: 'anna@example.com', confirm: 'c-1' } });
      await page.getByTestId('chat-share-revoke').click();
      await page.getByTestId('chat-offer-personal').waitFor();
      expect(fake.writes.at(-1)).toEqual({ method: 'DELETE', path: '/access/p-anna', body: null });
      expect(await shown(page)).toBe('hidden');
      await page.getByTestId('chat-offer-personal-yes').click();
      await expect.poll(() => shown(page)).toBe('personal');
      expect(await page.getByTestId('chat-offer-personal').count()).toBe(0);
    });
  });

  it('новый человек у открытого чата: для него закрывается больше — предупреждение с числами, без выбора', async () => {
    const fake = Object.assign(new FakeChat(), { closed: false, hide: 'read' as HideAnswers });
    fake.refuse = (_, body) =>
      body?.['confirm'] === 'c-1' ? null : { status: 409, body: { error: 'confirm-required', ...notice({ named: [ANNA], hide: 'read', answers: { total: 9, hidden: { read: 5, any: 6 }, unknown: 0 } }) } };
    await fake.run(async (page) => {
      await page.getByTestId('chat-share').click();
      await page.getByTestId('chat-share-email').fill(ANNA.email);
      await page.getByTestId('chat-share-submit').click();
      await page.getByRole('heading', { level: 2, name: 'The colleague will be able to read the chat' }).waitFor();
      expect(await page.getByTestId('chat-hide').innerText()).toContain('because of this: 5 of 9');
      expect(await page.getByTestId('chat-hide-choice').count()).toBe(0);
      await page.getByTestId('chat-open-confirm').click();
      await page.getByTestId('chat-share-person').waitFor();
      expect(fake.writes.at(-1)?.body).toEqual({ email: ANNA.email, confirm: 'c-1' });
    });
  });

  it('много неверных адресов подряд: попытка отклонена с причиной, никому не выдано (Т05.42)', async () => {
    const fake = Object.assign(new FakeChat(), { closed: false });
    fake.refuse = () => ({ status: 429, body: { error: 'too-many' } });
    await fake.run(async (page) => {
      await page.getByTestId('chat-share').click();
      await page.getByTestId('chat-share-email').fill('no@example.com');
      await page.getByTestId('chat-share-submit').click();
      const error = page.getByTestId('chat-share-error');
      await expect.poll(() => error.getAttribute('data-error')).toBe('too-many');
      expect((await error.innerText()).trim()).toBe(entry('chatAccessError_too-many').en);
      expect(await page.getByTestId('chat-share-person').count()).toBe(0);
    });
  });

  it('открытым чатом делятся без вопроса; почты нет в Системе и пустая — причина; Esc закрывает окно', async () => {
    const fake = Object.assign(new FakeChat(), { closed: false });
    fake.refuse = (_, body) => (body?.['email'] === 'no@example.com' ? { status: 404, body: { error: 'unknown-person' } } : null);
    await fake.run(async (page) => {
      const error = (): Promise<string | null> => page.getByTestId('chat-share-error').getAttribute('data-error');
      await page.getByTestId('chat-share').click();
      await page.getByTestId('chat-share-submit').click();
      expect(await error()).toBe('bad-email');
      expect(fake.writes).toEqual([]);
      await page.getByTestId('chat-share-email').fill('no@example.com');
      await page.getByTestId('chat-share-submit').click();
      await expect.poll(error).toBe('unknown-person');
      await page.getByTestId('chat-share-email').fill('anna@example.com');
      await page.getByTestId('chat-share-submit').click();
      await page.getByTestId('chat-share-person').waitFor();
      expect(await page.getByTestId('chat-open-warning').count()).toBe(0);
      expect(await page.getByTestId('chat-share-email').inputValue()).toBe('');
      await page.keyboard.press('Escape');
      expect(await page.getByTestId('chat-share-dialog').count()).toBe(0);
    });
  });
});
