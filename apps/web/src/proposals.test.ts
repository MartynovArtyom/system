// Предложения агента, просьба сменить тип, подтипы (карточка 5.13; Т16.06, Т16.33, Т16.36, Т16.48).
// Адреса подменены по договору 5.10 (#272); остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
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
import type { Audience, Proposal, Subtype } from './api';
import { entry } from './i18n';
import { objectLabel } from './journal';
import { audienceText, choices, PROPOSAL_ERRORS } from './proposal';

const AT = '2026-12-22T08:00:00.000Z';
const CHAT = 'c0000000-0000-4000-8000-000000000001';
const NOBODY: Audience = { master: false, roles: [], people: 0, title: false };
const SALES: Audience = { master: true, roles: [{ id: 'r-1', name: 'Продажи', builtin: null }, { id: 'r-2', name: 'user', builtin: 'user' }], people: 2, title: true };
const proposal = (more: Partial<Proposal> = {}): Proposal => ({
  id: 'p-1',
  kind: 'put',
  state: 'open',
  thing: { id: 'f-1', kind: 'file', title: 'Договор.pdf', type: 'document', subtype: null },
  categories: [{ id: 'k-1', path: 'Отчёты' }],
  categoriesNow: [],
  visibility: 'hidden',
  seenNow: NOBODY,
  seenAfter: SALES,
  expiresAt: '2026-12-23T08:00:00.000Z',
  resultId: null,
  ...more,
});

describe('предложения: слова и выбор', () => {
  it('кто видит: Мастер, роли, люди, название; никого — только автор', () => {
    expect(audienceText(NOBODY, 'en')).toBe('only the author');
    expect(audienceText(SALES, 'en')).toBe('Master, Продажи, User, people given access: 2, everyone else sees the name');
  });

  it('на выбор — предложенное, нынешнее и что можно присвоить, без повторов', () => {
    const p = proposal({ categoriesNow: [{ id: 'k-0', path: 'Архив' }] });
    expect(choices(p, [{ id: 'k-1', path: 'Отчёты' }, { id: 'k-2', path: 'Отчёты / Недельные' }]).map((c) => c.id)).toEqual(['k-0', 'k-1', 'k-2']);
  });

  it('у каждого отказа текст на EN и UK; в журнале вместо кода подтипа — название', () => {
    for (const e of PROPOSAL_ERRORS) for (const l of ['en', 'uk'] as const) expect(entry(`proposalError_${e}`)[l].trim()).not.toBe('');
    const tr = (k: string): string => k;
    expect(objectLabel(tr, { type: 'subtype', id: 'x' }, new Map([['x', 'Акт']]))).toContain(': Акт');
    expect(objectLabel(tr, { type: 'subtype', id: 'x' })).toContain(': x');
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-proposals-'));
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

class FakeAgentBase {
  /** Сколько раз спросили типы и подтипы. */
  typesAsked = 0;
  /** Ответ о подтипах ждёт, пока тест его не отпустит. */
  typesHeld: Promise<void> = Promise.resolve();
  typesFail = false;
  proposals: Proposal[] = [];
  answers: ((body: unknown) => { status: number; body: unknown })[] = [];
  sent: unknown[] = [];
  requests: { method: string; path: string; body: unknown }[] = [];
  tools = true;
  personal = false;
  streaming = false;
  subtypes: Subtype[] = [{ code: 'report', names: { en: 'Report', uk: 'Звіт' }, builtin: true }];
  subtypeAnswer: { status: number; body: unknown } | null = null;

  async run(path: string, work: (page: Page) => Promise<void>): Promise<void> {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|journal|llm-connections|base|types|categories|files|things|notifications|system\/types|me\/llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(base + path);
      await work(page);
    } finally {
      await context.close();
    }
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const body: unknown = req.postData() ? req.postDataJSON() : null;
    if (method !== 'GET') this.requests.push({ method, path, body });
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) {
      return json(200, { store: 'open', connections: [{ id: 'l-1', provider: 'openai', name: 'Main', baseUrl: null, keyLast4: '1111', defaultModel: 'm', defaultModelTools: this.tools, role: 'main', createdAt: AT }] });
    }
    if (path === '/api/journal') {
      const e = { when: AT, who: 'master@example.com', via: null, change: {} };
      return json(200, { total: 2, entries: [{ ...e, id: 'j-1', action: 'session.created', object: { type: 'session', id: null } }, { ...e, id: 'j-2', action: 'subtype.changed', object: { type: 'subtype', id: this.subtypes[0]?.code } }] });
    }
    if (path === '/api/types') this.typesAsked += 1;
    if (path === '/api/types') await this.typesHeld;
    if (path === '/api/types' && this.typesFail) return json(500, { error: 'error' });
    if (path === '/api/types') return json(200, { items: [{ code: 'document', subtypes: this.subtypes }] });
    if (path.startsWith('/api/system/types/')) {
      if (this.subtypeAnswer) return json(this.subtypeAnswer.status, this.subtypeAnswer.body);
      const names = (body as { names: Subtype['names'] }).names;
      if (method === 'POST') {
        const added = { code: 'own-1', names, builtin: false };
        this.subtypes = [...this.subtypes, added];
        return json(201, added);
      }
      const code = path.split('/').at(-1);
      this.subtypes = this.subtypes.map((s) => (s.code === code ? { ...s, names } : s));
      return json(200, this.subtypes.find((s) => s.code === code));
    }
    if (path === '/api/categories') {
      const c = { id: 'k-1', name: 'Отчёты', parentId: null, visibility: null, own: true, canAssign: true, canCreateSub: true, canEdit: true };
      return json(200, { items: [c, { ...c, id: 'k-2', name: 'Недельные', parentId: 'k-1' }, { ...c, id: 'k-3', name: 'Чужая', canAssign: false }] });
    }
    if (path.includes('/proposals/')) {
      const a = this.answers.shift()?.(body) ?? { status: 500, body: { error: 'error' } };
      const fresh = (a.body as { proposal?: Proposal }).proposal;
      if (fresh) this.proposals = [fresh];
      return json(a.status, a.body);
    }
    if (path === '/api/chats' && method === 'POST') return json(201, { chat: this.chat() });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/messages') && method === 'POST') {
      this.sent.push(body);
      return json(202, { person: { id: 'm-1', seq: 1 }, agent: { id: 'm-2', seq: 2, status: 'streaming', provider: 'openai', model: 'm' } });
    }
    if (path.endsWith('/updates')) return json(200, { position: 5, text: 'Готово.', status: 'done', errorReason: null, provider: 'openai', model: 'm', reset: true });
    if (path.endsWith('/messages')) {
      const m = { status: 'done', errorReason: null, position: 5, provider: 'openai', model: 'm', createdAt: AT };
      const agent = { ...m, id: 'm-2', seq: 2, role: 'agent', parts: [{ type: 'text', text: 'Готово.' }], ...(this.streaming ? { status: 'streaming' } : { proposals: this.proposals }) };
      this.streaming = false;
      return json(200, { messages: [agent, { ...m, id: 'm-1', seq: 1, role: 'person', parts: [{ type: 'text', text: 'Положи в базу' }] }], nextBefore: null });
    }
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path.startsWith('/api/chats/')) return json(200, { chat: this.chat() });
    if (path.endsWith('/access')) return json(200, { items: [] });
    if (path.startsWith('/api/files/')) return json(200, { id: 'f-1', name: 'Договор.pdf', sizeBytes: 10, mime: 'application/pdf', state: 'ready', authorId: 'p-master', chatId: CHAT, createdAt: AT });
    if (path.startsWith('/api/base/')) {
      return json(200, { access: true, id: 'f-1', kind: 'file', type: 'document', subtype: 'report', title: 'Договор.pdf', author: { id: 'p-master', email: 'master@example.com' }, createdAt: AT, categoryIds: [], visibility: 'hidden', file: { mime: 'application/pdf', sizeBytes: 10, source: 'chat-upload' }, chatId: CHAT });
    }
    return json(200, { id: 'f-1', kind: 'file', title: 'Договор.pdf', authorId: 'p-master', createdAt: AT });
  }

  private chat = (): unknown => ({ id: CHAT, agentId: 'a', title: 'Чат', personal: this.personal, createdAt: AT, lastMessageAt: AT, runningMessageId: null, connectionId: null, model: null, system: null, canSend: true });
}

const chatUrl = `/cabinet/comp/chats/${CHAT}`;

describe('карточка предложения', () => {
  it('появляется с концом ответа; «Да» без правок шлёт только «да»; итог — ссылка на копию', async () => {
    const fake = new FakeAgentBase();
    fake.streaming = true;
    fake.proposals = [proposal()];
    fake.answers = [() => ({ status: 200, body: { proposal: proposal({ state: 'accepted', resultId: 'f-9' }) } })];
    await fake.run(chatUrl, async (page) => {
      const card = page.getByTestId('proposal');
      await card.waitFor();
      expect(await card.innerText()).toContain('Договор.pdf');
      expect(await page.getByTestId('proposal-seen-now').innerText()).toContain('only the author');
      expect(await page.getByTestId('proposal-seen-after').innerText()).toContain('Продажи');
      await page.getByTestId('proposal-yes').click();
      await expect.poll(() => card.getAttribute('data-state')).toBe('accepted');
      expect(fake.requests.at(-1)).toEqual({ method: 'POST', path: `/api/chats/${CHAT}/proposals/p-1`, body: { answer: 'yes' } });
      expect(await page.getByTestId('proposal-result').getByRole('link').getAttribute('href')).toBe('/home/things/f-9');
      expect(await page.getByTestId('proposal-yes').count()).toBe(0);
    });
  });

  it('правленый выбор уходит целиком; круг стал другим — ничего не сделано, нужно второе «Да»', async () => {
    const fake = new FakeAgentBase();
    fake.proposals = [proposal({ kind: 'change', categoriesNow: [{ id: 'k-1', path: 'Отчёты' }], seenNow: SALES })];
    const wider = proposal({ kind: 'change', categories: [{ id: 'k-2', path: 'Отчёты / Недельные' }], visibility: 'public', seenAfter: { ...SALES, people: 5 } });
    fake.answers = [() => ({ status: 409, body: { error: 'changed', proposal: wider } }), () => ({ status: 200, body: { proposal: { ...wider, state: 'accepted', resultId: 'f-1' } } })];
    await fake.run(chatUrl, async (page) => {
      const category = (id: string) => page.locator(`[data-testid="proposal-category"][data-id="${id}"]`);
      await category('k-2').waitFor();
      expect(await category('k-3').count()).toBe(0);
      await category('k-1').uncheck();
      await category('k-2').check();
      await page.getByTestId('proposal-visibility').selectOption('public');
      expect(await page.getByTestId('proposal').innerText()).toMatch(/will be removed[\s\S]*will be added/);
      expect(await page.getByTestId('proposal-seen-after').getAttribute('data-known')).toBe('false');
      await page.getByTestId('proposal-yes').click();
      await page.getByTestId('proposal-changed').waitFor();
      expect(fake.requests.at(-1)?.body).toEqual({ answer: 'yes', categoryIds: ['k-2'], visibility: 'public' });
      expect(await page.getByTestId('proposal-seen-after').innerText()).toContain('people given access: 5');
      await page.getByTestId('proposal-yes').click();
      await page.getByTestId('proposal-result').waitFor();
      expect(fake.requests.at(-1)?.body).toEqual({ answer: 'yes' });
    });
  });

  it('«Нет», отказ с текстом, просроченное, пропавшая вещь', async () => {
    const fake = new FakeAgentBase();
    fake.proposals = [proposal(), proposal({ id: 'p-2', thing: null })];
    fake.answers = [() => ({ status: 403, body: { error: 'widens-access' } }), () => ({ status: 410, body: { error: 'expired', proposal: proposal({ state: 'expired' }) } })];
    await fake.run(chatUrl, async (page) => {
      await page.getByTestId('proposal-gone').waitFor();
      expect(await page.getByTestId('proposal-yes').count()).toBe(1);
      await page.getByTestId('proposal-yes').click();
      await expect.poll(() => page.getByTestId('proposal-error').getAttribute('data-error')).toBe('widens-access');
      await page.getByTestId('proposal-no').click();
      await expect.poll(() => page.getByTestId('proposal').first().getAttribute('data-state')).toBe('expired');
      expect(fake.requests.at(-1)?.body).toEqual({ answer: 'no' });
    });
  });
});

describe('попросить сменить тип', () => {
  it('просьба уходит в новый чат с пометкой о вещи', async () => {
    const fake = new FakeAgentBase();
    await fake.run('/home/things/f-1', async (page) => {
      await page.getByTestId('thing-type-ask').click();
      await page.getByTestId('type-ask-type').selectOption('image');
      expect(await page.getByTestId('type-ask-text').inputValue()).toContain('Image');
      expect(await page.getByTestId('type-ask-subtype').count()).toBe(0);
      await page.getByTestId('type-ask-text').fill('');
      await page.getByTestId('type-ask-send').click();
      expect(await page.getByTestId('type-ask-error').getAttribute('data-error')).toBe('empty');
      await page.getByTestId('type-ask-text').fill('Это картинка');
      await page.getByTestId('type-ask-send').click();
      await page.waitForURL(`**${chatUrl}`);
      expect(fake.sent).toEqual([{ text: 'Это картинка', about: 'f-1' }]);
    });
  });

  it('модель без инструментов или личный файл — кнопки нет', async () => {
    for (const off of ['tools', 'personal'] as const) {
      const fake = new FakeAgentBase();
      fake[off] = off === 'personal';
      await fake.run('/home/things/f-1', async (page) => {
        await page.getByTestId('thing-type').waitFor();
        await page.waitForTimeout(300);
        expect(await page.getByTestId('thing-type-ask').count()).toBe(0);
      });
    }
  });
});

describe('подтипы документов', () => {
  it('добавить, переименовать, занятое название', async () => {
    const fake = new FakeAgentBase();
    await fake.run('/system', async (page) => {
      await page.getByTestId('room-types').click();
      await page.getByTestId('subtype-add-en').fill(' Act ');
      await page.getByTestId('subtype-add-uk').fill('Акт');
      await page.getByTestId('subtype-add').click();
      await page.getByTestId('subtype-saved').waitFor();
      expect(fake.requests.at(-1)?.body).toEqual({ names: { en: 'Act', uk: 'Акт' } });
      expect(await page.getByTestId('subtype').count()).toBe(2);
      expect(await page.getByTestId('subtype-add-en').inputValue()).toBe('');
      const own = page.locator('[data-testid="subtype"][data-code="own-1"]');
      await own.getByTestId('subtype-rename').click();
      await own.getByTestId('subtype-name-en').fill('Certificate');
      await own.getByTestId('subtype-save').click();
      await expect.poll(() => own.innerText()).toContain('Certificate');
      fake.subtypeAnswer = { status: 409, body: { error: 'name-taken' } };
      await page.getByTestId('subtype-add').click();
      await expect.poll(() => page.getByTestId('subtype-error').getAttribute('data-error')).toBe('name-taken');
      expect(await page.getByTestId('subtype-saved').count()).toBe(0);
    });
  });

  it('журнал: названия подтипов спрашиваются, только когда открыта запись о подтипе', async () => {
    const fake = new FakeAgentBase();
    await fake.run('/system/journal', async (page) => {
      const open = (id: string) => page.locator(`[data-testid="journal-entry"][data-id="${id}"]`).getByRole('button').click();
      const detail = page.getByTestId('journal-detail');
      await open('j-1');
      await detail.waitFor();
      await page.waitForLoadState('networkidle');
      expect(fake.typesAsked).toBe(0);
      await open('j-2');
      await expect.poll(() => detail.innerText()).toContain(fake.subtypes[0]?.names.en);
      expect(fake.typesAsked).toBeGreaterThan(0);
    });
  });

  it('журнал: пока названия идут, кода подтипа на экране нет; не прочитались — остаётся код', async () => {
    for (const fail of [false, true]) {
      const fake = new FakeAgentBase();
      fake.typesFail = fail;
      let release = (): void => undefined;
      fake.typesHeld = new Promise((r) => (release = r));
      await fake.run('/system/journal', async (page) => {
        const detail = page.getByTestId('journal-detail');
        await page.locator('[data-testid="journal-entry"][data-id="j-2"]').getByRole('button').click();
        await expect.poll(() => fake.typesAsked).toBeGreaterThan(0);
        expect(await detail.innerText()).toContain('…');
        expect(await detail.innerText()).not.toContain('report');
        release();
        await expect.poll(() => detail.innerText()).toContain(fail ? 'report' : 'Report');
      });
    }
  });
});
