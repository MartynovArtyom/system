// Кнопка «Скиллы» в чате и в окне нового чата (карточка 6.65, #370 8054679479; Т07.56, Т10.06, Т07.42, Т07.35). Адреса подменены
// по договору 6.61 (#360 7994484260); остальное — настоящий сервер с заглушкой входа.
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
import type { ChatSkill, Skill } from './api';
import { fits } from './chat-skills';
import { entry } from './i18n';

const CHAT = '00000000-0000-4000-8000-000000000001';
const ME = { id: 'p-master', email: 'master@example.com' };
const OLGA = { id: 'p-olga', email: 'olga@example.com' };
const AT = '2026-12-25T08:00:00.000Z';
const MAX = 1000;

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-chat-skills-'));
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

const skill = (id: string, title: string, more: Partial<Skill> = {}): Skill => ({
  id, kind: 'skill', title, authorId: ME.id, author: ME, mine: true, canEdit: true, visibility: 'hidden', categoryIds: [],
  createdAt: AT, updatedAt: AT, text: 'Коротко', revision: 1, words: 12, chars: 100, willFit: true, checks: [], ...more,
});
const own = (id: string, title: string, more: Partial<ChatSkill> = {}): ChatSkill => ({ key: `k-${id}`, id, title, source: 'here', state: 'on', words: 12, ...more });

class FakeChat {
  skills = [skill('s-1', 'Weekly report'), skill('s-2', 'Client letter', { author: OLGA, authorId: OLGA.id, mine: false }), skill('s-3', 'Tone of voice')];
  list: ChatSkill[] = [];
  always: ChatSkill[] = [];
  /** undefined — сервер старше 6.61. */
  stops: unknown[] | undefined = [];
  canSend = true;
  refuse: { status: number; body: unknown } | null = null;
  failList = false;
  writes: string[] = [];

  async run(path: string, work: (page: Page) => Promise<void>, viewport = { width: 1280, height: 900 }): Promise<void> {
    const context = await browser.newContext({ viewport });
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|things|skills|categories)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(base + path);
      await work(page);
    } finally {
      await context.close();
    }
  }

  private own(): Record<string, unknown> {
    const on = this.list.filter((s) => s.state === 'on');
    return { items: this.list, chars: on.length * 100, words: on.reduce((n, s) => n + s.words, 0), charsMax: MAX };
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const json = (status: number, body: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/categories') return json(200, { items: [] });
    if (method !== 'GET' && !path.endsWith('/read')) this.writes.push(`${method} ${path.replace(CHAT, 'CHAT')}`);
    if (path.startsWith(`/api/chats/${CHAT}/skills`)) {
      if (method === 'GET') return this.failList ? json(500, { error: 'failed' }) : json(200, this.own());
      const no = this.refuse;
      this.refuse = null;
      if (no) return json(no.status, no.body);
      const [, , , , , ref, off] = path.split('/');
      if (off === undefined) {
        const s = this.skills.find((x) => x.id === ref) as Skill;
        this.list = [...this.list, own(s.id, s.title)];
      } else this.list = this.list.map((s) => (s.key === ref || s.id === ref ? { ...s, state: method === 'PUT' ? 'off' : 'on' } : s));
      return json(200, this.own());
    }
    if (path === '/api/skills/always') return json(200, { items: this.always, chars: this.always.length * 100, words: this.always.reduce((n, s) => n + s.words, 0), charsMax: MAX });
    if (path === '/api/skills') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      return json(200, { items: this.skills.filter((s) => s.title.toLowerCase().includes(q)), next: null });
    }
    if (path.startsWith('/api/skills/')) {
      const s = this.skills.find((x) => x.id === path.split('/')[3]);
      return s ? json(200, s) : json(404, { error: 'not-found' });
    }
    const chat = { id: CHAT, agentId: 'a-1', title: 'Смета', personal: true, createdAt: AT, lastMessageAt: null, runningMessageId: null, connectionId: null, model: null, connectionMissing: false, canSend: this.canSend, skillStops: this.stops };
    if (path === '/api/chats') return method === 'POST' ? json(201, { chat }) : json(200, { chats: [chat], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/read')) return json(200, { counters: { answers: 0, system: 0 } });
    if (path.endsWith('/messages')) return json(200, { messages: [], nextBefore: null, nextAfter: null });
    if (path.startsWith('/api/chats/')) return json(200, { chat });
    return json(404, { error: 'not-found' });
  }
}

const chatPage = `/cabinet/comp/chats/${CHAT}`;
const row = (page: Page, id: string) => page.locator(`[data-testid="chat-skills-item"][data-id="${id}"]`);
const found = (page: Page, id: string) => page.locator(`[data-testid="skill-found"][data-id="${id}"]`);

describe('кнопка «Скиллы» в чате', () => {
  it('поместится ли ещё один: считаются знаки действующих', () => {
    expect(fits({ chars: 900, charsMax: 1000 }, { chars: 100 })).toBe(true);
    expect(fits({ chars: 901, charsMax: 1000 }, { chars: 100 })).toBe(false);
  });

  it('один список: откуда скилл, сумма слов, снять здесь и повернуть (Т07.56)', async () => {
    const f = new FakeChat();
    f.list = [own('s-1', 'Weekly report'), own('s-2', 'Client letter', { source: 'always', owner: OLGA.email }), own('s-3', 'Tone of voice', { source: 'agent', state: 'off' })];
    await f.run(chatPage, async (page) => {
      const button = page.getByTestId('chat-skills');
      await page.locator('[data-testid="chat-skills"][data-count="2"]').waitFor();
      expect(await button.getAttribute('aria-label')).toBe('Skills: 2');
      await button.click();
      expect(await row(page, 's-1').innerText()).toContain('on in this chat');
      expect(await row(page, 's-2').innerText()).toContain(`${OLGA.email} · always for you`);
      expect(await row(page, 's-3').innerText()).toContain('off for you in this chat');
      expect(await page.getByTestId('chat-skills-words').getAttribute('data-words')).toBe('24');
      expect(await page.getByTestId('chat-skills-dialog').innerText()).toContain(entry('chatSkillsAbout').en);
      await row(page, 's-2').getByTestId('chat-skill-remove').click();
      await page.locator('[data-testid="chat-skills-words"][data-words="12"]').waitFor();
      await row(page, 's-2').getByTestId('chat-skill-return').click();
      await page.locator('[data-testid="chat-skills-words"][data-words="24"]').waitFor();
      expect(f.writes).toEqual(['PUT /api/chats/CHAT/skills/k-s-2/off', 'DELETE /api/chats/CHAT/skills/k-s-2/off']);
      await page.keyboard.press('Escape');
      await page.getByTestId('chat-skills-dialog').waitFor({ state: 'detached' });
      expect(await button.evaluate((el) => el === document.activeElement)).toBe(true);
    });
  });

  it('добавить: поиск, цена до включения, включённый больше не предлагается (Т10.06)', async () => {
    const f = new FakeChat();
    await f.run(chatPage, async (page) => {
      await page.getByTestId('chat-skills').click();
      await page.getByTestId('chat-skills-empty').waitFor();
      expect(await page.getByTestId('chat-skills').getAttribute('aria-label')).toBe('Skills');
      await found(page, 's-1').waitFor();
      await page.getByTestId('skill-finder-search').fill('letter');
      await found(page, 's-1').waitFor({ state: 'detached' });
      await found(page, 's-2').getByRole('button').click();
      expect(await page.getByTestId('skill-always-words').getAttribute('data-words')).toBe('12');
      expect(f.writes).toEqual([]);
      await page.getByTestId('skill-found-add').click();
      await row(page, 's-2').waitFor();
      await found(page, 's-2').waitFor({ state: 'detached' });
      await page.locator('[data-testid="chat-skills"][data-count="1"]').waitFor();
      expect(f.writes).toEqual(['PUT /api/chats/CHAT/skills/s-2']);
    });
  });

  it('не поместится — предупреждение до включения; больше предела — отказ с числом; список не прочитался — повтор', async () => {
    const f = new FakeChat();
    f.skills = [skill('s-1', 'Weekly report', { chars: MAX + 1 })];
    f.refuse = { status: 409, body: { error: 'too-many', limit: 10 } };
    f.failList = true;
    await f.run(chatPage, async (page) => {
      await page.getByTestId('chat-skills').click();
      await page.getByTestId('chat-skills-error').waitFor();
      f.failList = false;
      await page.getByRole('button', { name: entry('retry').en }).click();
      await found(page, 's-1').getByRole('button').click();
      expect(await page.getByTestId('skill-found-warning').innerText()).toBe(entry('chatSkillsNoRoom').en);
      await page.getByTestId('skill-found-add').click();
      expect(await page.getByTestId('skill-found-error').innerText()).toBe('You can turn on no more than 10 skills in one chat.');
      expect(await page.getByTestId('chat-skills-item').count()).toBe(0);
    });
  });

  it('в чужом чате без права писать и со старым сервером кнопки нет (Т07.35)', async () => {
    const reader = new FakeChat();
    reader.canSend = false;
    const old = new FakeChat();
    old.stops = undefined;
    for (const f of [reader, old])
      await f.run(chatPage, async (page) => {
        await page.getByTestId('chat-page').waitFor();
        await page.getByText('Смета').first().waitFor();
        expect(await page.getByTestId('chat-skills').count()).toBe(0);
      });
  });

  it('телефон: окно на всю ширину, страница вбок не едет, конец длинного списка не под нижней панелью', async () => {
    const f = new FakeChat();
    f.skills = Array.from({ length: 20 }, (_, i) => skill(`x-${i}`, `Extra ${i}`));
    f.list = [own('s-1', 'Очень-длинное-название-скилла-без-единого-пробела-чтобы-проверить-перенос-строки')];
    await f.run(chatPage, async (page) => {
      await page.getByTestId('chat-skills').click();
      await row(page, 's-1').waitFor();
      const box = await page.getByTestId('chat-skills-dialog').boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(340);
      const last = found(page, 'x-19').getByRole('button');
      await last.scrollIntoViewIfNeeded();
      // Нажатие на сам элемент проходит, только если его ничто не накрыло.
      await last.click();
      await page.getByTestId('skill-found-add').click();
      await row(page, 'x-19').waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    }, { width: 390, height: 844 });
  });
});

describe('скиллы в окне нового чата', () => {
  const pick = async (page: Page, id: string): Promise<void> => {
    await found(page, id).getByRole('button').click();
    await page.getByTestId('skill-found-add').click();
    await row(page, id).waitFor();
  };

  it('выбранное включается после создания; «всегда» видно и второй раз не предлагается', async () => {
    const f = new FakeChat();
    f.always = [own('s-3', 'Tone of voice', { source: 'always' })];
    await f.run('/cabinet/comp', async (page) => {
      await page.getByTestId('comp-new-chat').click();
      await page.getByTestId('chat-create-skills').click();
      await row(page, 's-3').waitFor();
      await found(page, 's-1').waitFor();
      expect(await found(page, 's-3').count()).toBe(0);
      await page.getByTestId('skill-finder-search').press('Enter');
      expect(f.writes).toEqual([]);
      await pick(page, 's-1');
      await pick(page, 's-2');
      expect(await page.getByTestId('chat-skills-words').getAttribute('data-words')).toBe('36');
      await row(page, 's-1').getByTestId('chat-create-skill-remove').click();
      await found(page, 's-1').waitFor();
      await page.getByTestId('chat-create-submit').click();
      await page.getByTestId('chat-page').waitFor();
      expect(f.writes).toEqual(['POST /api/chats', 'PUT /api/chats/CHAT/skills/s-2']);
      expect(await page.getByTestId('chat-skills-missed').count()).toBe(0);
    });
  });

  it('не включилось — чат создан, и в нём сказано, какой скилл не включён', async () => {
    const f = new FakeChat();
    f.refuse = { status: 404, body: { error: 'not-found' } };
    await f.run('/cabinet/comp', async (page) => {
      await page.getByTestId('comp-new-chat').click();
      await page.getByTestId('chat-create-skills').click();
      await pick(page, 's-1');
      await pick(page, 's-3');
      await page.getByTestId('chat-create-submit').click();
      const text = await page.getByTestId('chat-skills-missed').innerText();
      expect(text).toContain('Weekly report');
      expect(text).not.toContain('Tone of voice');
      await page.getByTestId('chat-skills-missed').getByRole('button').click();
      await page.getByTestId('chat-skills-missed').waitFor({ state: 'detached' });
    });
  });
});
