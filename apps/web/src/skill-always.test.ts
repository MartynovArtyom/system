// Скилл «всегда» для себя и снятие под ответом (карточка 6.57; Т07.34–Т07.38, Т07.42, Т07.53, Т07.56). Адреса подменены по договору 6.61
// (#360 7994484260); остальное — настоящий сервер с заглушкой входа.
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
import { ApiError, type AlwaysSkill, type Skill, type SkillStop, type SkillUsed } from './api';
import { entry } from './i18n';
import { ALWAYS_ERRORS, alwaysFail, usedAfter } from './skill-always';

const CHAT = '00000000-0000-4000-8000-000000000001';
const ME = { id: 'p-master', email: 'master@example.com' };
const AT = '2026-12-23T08:00:00.000Z';
const refused = (status: number, body: Record<string, unknown>): ApiError => new ApiError(status, String(body['error']), undefined, undefined, undefined, undefined, undefined, body);

describe('отказы и записи под ответом', () => {
  it('у каждого отказа текст на EN и UK; «слишком много» без предела — частота', () => {
    for (const e of ALWAYS_ERRORS) for (const lang of ['en', 'uk'] as const) expect(entry(`alwaysError_${e}`)[lang].trim()).not.toBe('');
    expect(alwaysFail(refused(409, { error: 'too-many', limit: 10 }))).toEqual({ code: 'too-many', limit: 10 });
    expect(alwaysFail(refused(429, { error: 'too-many' })).code).toBe('failed');
    expect(alwaysFail(refused(404, { error: 'not-found' })).code).toBe('not-found');
    expect(alwaysFail(new Error('сеть')).code).toBe('failed');
  });

  it('снял, вернул: меняются записи только этого скилла', () => {
    const used: SkillUsed[] = [{ id: 'a', title: 'А', remove: 'chat' }, { id: 'b', title: 'Б', remove: null }, { hidden: true }];
    const off = usedAfter(used, 'skipped', 'a');
    expect(off[0]).toEqual({ id: 'a', title: 'А', remove: null, removed: true });
    expect(off.slice(1)).toEqual(used.slice(1));
    expect(usedAfter(off, 'returned', 'a')[0]).toMatchObject({ remove: 'chat', removed: false });
    expect(usedAfter(used, 'skipped', 'b')).toEqual(used);
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-always-'));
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

const skill = (id: string, more: Partial<Skill> = {}): Skill => ({
  id, kind: 'skill', title: 'Weekly report', authorId: ME.id, author: ME, mine: true, canEdit: true, visibility: 'hidden', categoryIds: [],
  createdAt: AT, updatedAt: AT, text: 'Коротко', revision: 1, words: 120, willFit: true, checks: [], ...more,
});

class FakeAlways {
  skills: Skill[] = [];
  /** null — сервер старше 6.61. */
  marks: AlwaysSkill[] | null = [];
  stops: SkillStop[] | undefined = [];
  messages: Record<string, unknown>[] = [];
  canSend = true;
  refuse: { status: number; body: unknown } | null = null;
  writes: string[] = [];

  mark = (id: string, more: Partial<AlwaysSkill> = {}): AlwaysSkill => ({ key: `k-${id}`, id, title: 'Weekly report', state: 'on', words: 120, ...more });

  say(more: Record<string, unknown>): void {
    const seq = this.messages.length + 1;
    this.messages.push({ id: `m-${seq}`, seq, role: 'agent', status: 'done', errorReason: null, parts: [{ type: 'text', text: `Ответ ${seq}` }], position: 0, model: null, provider: null, createdAt: AT, ...more });
  }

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

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const method = req.method();
    const json = (status: number, body: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/categories') return json(200, { items: [] });
    if (method !== 'GET' && path.includes('/skills')) {
      this.writes.push(`${method} ${path.replace(CHAT, 'CHAT')}`);
      const no = this.refuse;
      this.refuse = null;
      if (no) return json(no.status, no.body);
      if (path.endsWith('/off')) {
        const ref = path.split('/').at(-2) as string;
        const own = this.marks?.find((m) => m.key === ref || m.id === ref);
        if (method === 'PUT') this.stops = this.stops?.filter((s) => s.key !== ref);
        return json(200, { items: own ? [own] : [], chars: 0, words: 0, charsMax: 100_000 });
      }
      const id = path.split('/').at(method === 'PUT' ? -2 : -1) as string;
      if (method === 'PUT') {
        const s = this.skills.find((x) => x.id === id);
        this.marks = [...(this.marks ?? []), this.mark(id)];
        return json(200, s?.willFit === false ? { warning: 'no-room' } : {});
      }
      if (path.startsWith('/api/skills/always/')) {
        this.marks = (this.marks ?? []).filter((m) => m.key !== id && m.id !== id);
        this.stops = this.stops?.filter((s) => s.key !== id);
      }
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/skills/always') return this.marks === null ? json(404, { error: 'not-found' }) : json(200, { items: this.marks, words: this.marks.reduce((n, m) => n + m.words, 0) });
    const on = (s: Skill): Skill => ({ ...s, ...(this.marks?.some((m) => m.id === s.id) ? { always: true } : {}) });
    if (path === '/api/skills') return json(200, { items: this.skills.map(on), next: null });
    if (path.startsWith('/api/skills/')) {
      const s = this.skills.find((x) => x.id === path.split('/')[3]);
      return s ? json(200, on(s)) : json(404, { error: 'not-found' });
    }
    const chat = { id: CHAT, agentId: 'a-1', title: 'Смета', personal: true, createdAt: AT, lastMessageAt: null, runningMessageId: null, connectionId: null, model: null, connectionMissing: false, canSend: this.canSend, skillStops: this.stops };
    if (path === '/api/chats') return json(200, { chats: [chat], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/read')) return json(200, { counters: { answers: 0, system: 0 } });
    // Кнопка «Скиллы» (6.65) читает список своих скиллов чата сама.
    if (path.endsWith('/skills')) return json(200, { items: [], chars: 0, words: 0, charsMax: 100_000 });
    if (path.endsWith('/messages')) return json(200, { messages: [...this.messages].reverse(), nextBefore: null, nextAfter: null });
    if (path.startsWith('/api/chats/')) return json(200, { chat });
    return json(404, { error: 'not-found' });
  }
}

const CARD = '/cabinet/shelf/skills/s-1';
const ROOM = `/cabinet/comp/chats/${CHAT}`;

describe('карточка скилла', () => {
  it('кнопка только раскрывает цену и признаки; отметку ставит «Поставить»; убрать — после предупреждения о всех чатах (Т07.53, Т07.35)', async () => {
    const fake = new FakeAlways();
    fake.skills = [skill('s-1', { checks: [{ title: 'Есть таблица', everyAnswer: false }, { title: 'Не больше 200 слов', everyAnswer: true }] })];
    await fake.run(CARD, async (page) => {
      await page.getByTestId('skill-always-ask').click();
      expect(await page.getByTestId('skill-always-words').innerText()).toBe('Words it adds to each of your requests: 120.');
      expect(await page.locator('[data-testid=skill-always-check][data-when=every]').innerText()).toContain('Не больше 200 слов');
      expect(await page.locator('[data-testid=skill-always-check][data-when=closing]').innerText()).toContain('Есть таблица');
      expect(await page.getByTestId('skill-always-warning').count()).toBe(0);
      await page.getByTestId('skill-always-cancel').click();
      expect(await page.getByTestId('skill-always-words').count()).toBe(0);
      expect(fake.writes).toEqual([]);
      await page.getByTestId('skill-always-ask').click();
      await page.getByTestId('skill-always-confirm').click();
      await page.locator('[data-testid=skill-always][data-on=true]').waitFor();
      expect(fake.writes).toEqual(['PUT /api/skills/s-1/always']);
      await page.reload();
      await page.getByTestId('skill-always-remove').click();
      expect(await page.getByTestId('skill-always').innerText()).toContain('removed in all chats');
      await page.getByTestId('skill-always-remove-cancel').click();
      expect(fake.writes.length).toBe(1);
      await page.getByTestId('skill-always-remove').click();
      await page.getByTestId('skill-always-remove-confirm').click();
      await page.locator('[data-testid=skill-always][data-on=false]').waitFor();
      expect(fake.writes.at(-1)).toBe('DELETE /api/skills/always/s-1');
    });
  });

  it('не помещается: сказано до отметки и после; признаков нет — строк о них нет; предел отметок назван числом (Т07.42)', async () => {
    const fake = new FakeAlways();
    fake.skills = [skill('s-1', { willFit: false })];
    await fake.run(CARD, async (page) => {
      await page.getByTestId('skill-always-ask').click();
      expect(await page.getByTestId('skill-always-warning').innerText()).toContain('the work will stop');
      expect(await page.getByTestId('skill-always-check').count()).toBe(0);
      fake.refuse = { status: 409, body: { error: 'too-many', limit: 10 } };
      await page.getByTestId('skill-always-confirm').click();
      await expect.poll(() => page.getByTestId('skill-always-error').innerText()).toContain('no more than 10');
      await page.getByTestId('skill-always-confirm').click();
      await page.locator('[data-testid=skill-always][data-on=true]').waitFor();
      expect(await page.getByTestId('skill-always-warning').innerText()).toContain('The work is stopped');
    });
  });

  it('сервер старше 6.61: ни блока в карточке, ни раздела в настройках; на полке метка только у отмеченного', async () => {
    const fake = new FakeAlways();
    fake.marks = null;
    const old = skill('s-1');
    delete old.words;
    fake.skills = [old];
    await fake.run(CARD, async (page) => {
      await page.getByTestId('skill-text').waitFor();
      expect(await page.getByTestId('skill-always').count()).toBe(0);
      await page.goto(`${base}/cabinet/settings`);
      await page.getByTestId('settings-logout').waitFor();
      expect(await page.getByTestId('always-skills').count()).toBe(0);
      fake.skills = [skill('s-1'), skill('s-2')];
      fake.marks = [fake.mark('s-2')];
      await page.goto(`${base}/cabinet/shelf`);
      await page.getByTestId('shelf-skill-always').waitFor();
      expect(await page.locator('[data-testid=shelf-skill]:has([data-testid=shelf-skill-always])').getAttribute('data-id')).toBe('s-2');
      expect(await page.getByTestId('shelf-skill-always').count()).toBe(1);
    });
  });
});

describe('свои настройки', () => {
  it('отметки, слова всего и состояние; закрытый назван, но без ссылки; убирается по одной', async () => {
    const fake = new FakeAlways();
    fake.marks = [fake.mark('s-1'), { key: 'k-2', title: 'Client letter', state: 'closed', words: 0 }];
    await fake.run('/cabinet/settings', async (page) => {
      const rows = page.getByTestId('always-skill');
      await expect.poll(() => rows.count()).toBe(2);
      expect(await page.getByTestId('always-skills-words').getAttribute('data-words')).toBe('120');
      expect(await rows.first().getByRole('link').getAttribute('href')).toBe(CARD);
      expect(await rows.nth(1).getByRole('link').count()).toBe(0);
      expect(await rows.nth(1).innerText()).toContain('Closed to you');
      await rows.nth(1).getByTestId('always-skill-remove').click();
      await page.getByTestId('skill-always-remove-confirm').click();
      await expect.poll(() => rows.count()).toBe(1);
      expect(fake.writes).toEqual(['DELETE /api/skills/always/k-2']);
      await rows.first().getByTestId('always-skill-remove').click();
      await page.getByTestId('skill-always-remove-confirm').click();
      await page.getByTestId('always-skills-empty').waitFor();
    });
  });
});

describe('чат', () => {
  it('«Зняти» одно на все случаи: сразу, в этом чате; «Повернути» под тем же ответом; отметка «всегда» цела; у прочих кнопки нет (Т07.35, Т07.56)', async () => {
    const fake = new FakeAlways();
    fake.marks = [fake.mark('s-2', { title: 'Client letter' })];
    fake.say({ skillsUsed: [{ id: 's-2', title: 'Client letter', remove: 'chat' }] });
    fake.say({ skillsUsed: [{ id: 's-1', title: 'Weekly report', remove: 'chat' }, { id: 's-2', title: 'Client letter', remove: 'chat' }, { id: 's-3', title: 'Process rule', remove: null }, { hidden: true }] });
    await fake.run(ROOM, async (page) => {
      const act = page.getByTestId('chat-skill-remove');
      const back = page.getByTestId('chat-skill-return');
      await expect.poll(() => act.count()).toBe(3);
      expect(await page.locator('[data-testid=chat-message-skill][data-id=s-1] a').getAttribute('href')).toBe(CARD);
      await page.getByRole('button', { name: 'Turn off the skill “Weekly report”' }).click();
      await expect.poll(() => back.count()).toBe(1);
      await back.click();
      await expect.poll(() => act.count()).toBe(3);
      await page.getByRole('button', { name: 'Turn off the skill “Client letter”' }).last().click();
      // Один скилл под двумя ответами: снят под обоими.
      await expect.poll(() => back.count()).toBe(2);
      expect(fake.writes).toEqual(['PUT /api/chats/CHAT/skills/s-1/off', 'DELETE /api/chats/CHAT/skills/s-1/off', 'PUT /api/chats/CHAT/skills/s-2/off']);
      expect(fake.marks?.length).toBe(1);
      fake.refuse = { status: 404, body: { error: 'not-found' } };
      await back.first().click();
      await expect.poll(() => page.getByTestId('skill-always-error').innerText()).toContain('no longer available');
      expect(await back.count()).toBe(2);
    });
  });

  it('работа стоит: причина с именем над полем и у ответа; скилл сняли — над полем пусто, у ответа причина осталась без кнопки, а под ответом он снят (Т07.36, Т07.38)', async () => {
    const fake = new FakeAlways();
    const stop: SkillStop = { key: 'k-s-1', title: 'Weekly report', state: 'no-room', source: 'here' };
    fake.stops = [stop];
    fake.marks = [fake.mark('s-1')];
    fake.say({ skillsUsed: [{ id: 's-1', title: 'Weekly report', remove: 'chat' }] });
    fake.say({ skillStop: [stop] });
    await fake.run(ROOM, async (page) => {
      const over = page.locator('[data-testid=chat-skill-stop][data-where=input]');
      const under = page.locator('[data-testid=chat-skill-stop][data-where=message]');
      await over.waitFor();
      expect(await over.innerText()).toContain('Does not fit into a request: skill “Weekly report”');
      expect(await under.innerText()).toContain('Weekly report');
      await over.getByTestId('chat-skill-remove').click();
      await expect.poll(() => over.count()).toBe(0);
      expect(await under.count()).toBe(1);
      expect(await page.getByTestId('chat-skill-remove').count()).toBe(0);
      expect(await page.getByTestId('chat-skill-return').count()).toBe(1);
      expect(fake.writes).toEqual(['PUT /api/chats/CHAT/skills/k-s-1/off']);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    }, { width: 390, height: 844 });
  });

  it('чужой чат: работа стоит — без имени и кнопок', async () => {
    const fake = new FakeAlways();
    fake.canSend = false;
    fake.stops = undefined;
    fake.say({ skillStop: [{ state: 'unavailable' }], skillsUsed: [{ id: 's-3', title: 'Process rule' }] });
    await fake.run(ROOM, async (page) => {
      const stop = page.getByTestId('chat-skill-stop');
      await stop.waitFor();
      expect(await stop.innerText()).toBe('The work is stopped.');
      expect(await page.getByTestId('chat-skill-remove').count()).toBe(0);
    });
  });
});
