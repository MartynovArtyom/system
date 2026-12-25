// Скилл у одного сообщения (карточка 6.79; Т07.34, Т07.35, Т07.39, Т07.50). Адреса чата подменены по договору 6.78 (#504 8069578502),
// остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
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
import type { ChatSkills, MessageSkill, WaitingMessage } from './api';
import { entry } from './i18n';
import { addNamed, namedAfter, namedFit, slashAt, withoutSlash } from './named-skills';
import { launchWarmBrowser } from './test-browser';

const CHAT = 'c0000000-0000-4000-8000-000000000001';
const AT = '2026-12-25T08:00:00.000Z';
const ME = { id: 'p-master', email: 'master@example.com' };
const OLGA = { id: 'p-olga', email: 'olga@example.com' };
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-named-skills-'));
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

interface FakeMsg {
  id: string;
  seq: number;
  role: 'person' | 'agent';
  status: 'streaming' | 'done';
  text: string;
  skills?: MessageSkill[];
  refused?: boolean;
}
const TITLES = { 's-1': 'Недельный отчёт', 's-2': 'Письмо клиенту', 's-3': 'Недельный план', 's-4': 'Пустой' } as const;
type Id = keyof typeof TITLES;
const mark = (id: Id): MessageSkill => ({ id, title: TITLES[id], state: 'on' });

class FakeChat {
  msgs: FakeMsg[] = [];
  waiting: WaitingMessage[] = [];
  /** Свой список чата: здесь s-3 снят. */
  own: ChatSkills = { items: [{ key: 'k-3', id: 's-3', title: TITLES['s-3'], source: 'here', state: 'off', words: 5 }], words: 0, chars: 100, charsMax: 1000 };
  chars: Record<Id, number> = { 's-1': 300, 's-2': 700, 's-3': 10, 's-4': 0 };
  refuse: { status: number; body: unknown } | null = null;
  /** Каким скилл вернётся с «Не отправлять». */
  back: ((s: MessageSkill) => MessageSkill) | null = null;
  stops: unknown[] | undefined = [];
  more = false;
  failSearch = false;
  posts: { text: string; skills?: string[]; replaces?: string }[] = [];
  asked: string[] = [];
  private wake: (() => void)[] = [];

  add(role: 'person' | 'agent', text: string, more: Partial<FakeMsg> = {}): FakeMsg {
    const seq = this.msgs.length + 1;
    const m: FakeMsg = { id: `m-${seq}`, seq, role, text, status: 'done', ...more };
    this.msgs.push(m);
    return m;
  }
  get now(): FakeMsg | undefined {
    return this.msgs.find((m) => m.status === 'streaming');
  }
  finish(): void {
    Object.assign(this.now ?? {}, { status: 'done', text: 'Готово.' });
    for (const w of this.wake.splice(0)) w();
  }

  async run(work: (page: Page) => Promise<void>, viewport = { width: 1280, height: 900 }): Promise<void> {
    const context = await browser.newContext({ viewport });
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|skills|llm-connections|notifications|me\/llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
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
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/tasks')) return json(404, { error: 'not-found' });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path === '/api/skills') {
      const q = url.searchParams.get('q') ?? '';
      this.asked.push(q);
      if (this.failSearch) return json(500, { error: 'failed' });
      const items = (Object.keys(TITLES) as Id[])
        .filter((id) => TITLES[id].toLowerCase().includes(q.toLowerCase()))
        .map((id) => ({ id, kind: 'skill', title: TITLES[id], authorId: ME.id, author: id === 's-2' ? OLGA : ME, mine: id !== 's-2', canEdit: true, visibility: 'hidden', categoryIds: [], createdAt: AT, updatedAt: AT, chars: this.chars[id] }));
      return json(200, { items, next: this.more ? 'дальше' : null });
    }
    if (path.endsWith('/skills')) return json(200, this.own);
    if (path.includes('/waiting/')) {
      const w = this.waiting.find((x) => path.endsWith(`/${x.id}`)) as WaitingMessage;
      this.waiting = this.waiting.filter((x) => x !== w);
      return json(200, { text: w.text, files: [], ...(w.skills ? { skills: w.skills.map((s) => this.back?.(s) ?? s) } : {}) });
    }
    if (path.endsWith('/updates')) {
      const m = this.msgs.find((x) => path.includes(`/${x.id}/`)) as FakeMsg;
      if (m.status === 'streaming') await new Promise<void>((r) => this.wake.push(r));
      return json(200, { position: 9, text: m.text, status: m.status, errorReason: null, provider: 'openai', model: 'm', reset: true, nextMessageId: null, waitingRevision: 0 });
    }
    if (path.endsWith('/messages') && req.method() === 'POST') {
      const body = req.postDataJSON() as { text: string; skills?: Id[]; replaces?: string };
      this.posts.push(body);
      const no = this.refuse;
      this.refuse = null;
      if (no) return json(no.status, no.body);
      const skills = body.skills ? { skills: body.skills.map(mark) } : {};
      if (this.now) {
        this.waiting.push({ id: `w-${this.posts.length}`, text: body.text, files: [], createdAt: AT, ...skills });
        return json(202, { waiting: { id: `w-${this.posts.length}`, createdAt: AT } });
      }
      if (body.replaces) this.msgs = this.msgs.slice(0, -2);
      const p = this.add('person', body.text, skills);
      const a = this.add('agent', '', { status: 'streaming' });
      return json(202, { person: { id: p.id, seq: p.seq }, agent: { id: a.id, seq: a.seq, status: 'streaming', provider: 'openai', model: 'm' } });
    }
    if (path.endsWith('/messages')) {
      const after = Number(url.searchParams.get('after') ?? 0);
      const messages = this.msgs
        .filter((m) => m.seq > after)
        .map(({ text, refused, ...m }) => ({
          ...m, errorReason: null, parts: [{ type: 'text', text }], position: 0, provider: 'openai', model: 'm', createdAt: AT,
          ...(refused ? { notAccepted: [{ rule: 'not-read' }], canRetry: true } : {}),
          ...(m.role === 'agent' && m.status === 'done' ? { skillsUsed: (this.msgs[m.seq - 2]?.skills ?? []).map((s) => ({ id: s.id, title: s.title, how: 'named', remove: null })) } : {}),
        }));
      return json(200, { messages: messages.reverse(), waiting: this.waiting, nextBefore: null, nextAfter: null });
    }
    return json(200, { chat: { id: CHAT, title: 'Чат', system: null, agentId: null, connectionId: null, model: null, modelSource: 'default', connectionMissing: false, canSend: true, tools: true, runningMessageId: this.now?.id ?? null, skillStops: this.stops } });
  }
}

const field = (page: Page) => page.getByTestId('chat-input');
const menu = (page: Page) => page.getByTestId('slash-menu');
const offered = (page: Page) => page.getByTestId('slash-item').evaluateAll((all) => all.map((x) => x.getAttribute('data-id')));
const marks = (page: Page) => page.getByTestId('chat-named').evaluateAll((all) => all.map((x) => `${x.getAttribute('data-id')} ${x.getAttribute('data-state')}`));
/** Набрать косую черту с буквами и выбрать первый найденный. */
const name = async (page: Page, q: string, id: Id): Promise<void> => {
  await field(page).press('End');
  await field(page).pressSequentially(q);
  await expect.poll(async () => (await offered(page))[0]).toBe(id);
  await expect.poll(async () => (await offered(page)).length).toBe(1);
  await field(page).press('Enter');
  await menu(page).waitFor({ state: 'detached' });
};

describe('косая черта и отметки', () => {
  it('список открывает черта в начале строки или после пробела; выбранное уходит из текста; один скилл — один раз', () => {
    for (const [text, q] of [['/', ''], ['/отч', 'отч'], ['Сделай /недельный о', 'недельный о'], ['Раз\n/п', 'п']] as const) expect(slashAt(text, text.length)?.q).toBe(q);
    for (const text of ['', 'и/или', 'https://example.com/a', '/home/user', '1/2', '/ и дальше', '/раз\nдва', '//']) expect(slashAt(text, text.length)).toBe(null);
    const text = 'Сделай /отч сегодня';
    const slash = slashAt(text, 11);
    expect(slash).toEqual({ at: 7, q: 'отч' });
    expect(withoutSlash(text, slash as { at: number; q: string }, 11)).toBe('Сделай сегодня');
    const [a, b] = [mark('s-1'), mark('s-2')];
    expect(addNamed([a], [{ ...a }, b])).toEqual([a, b]);
    expect(namedAfter([a], [a, b])).toEqual([b]);
  });

  it('место: названный и уже включённый считается один раз; у подписи журнала есть EN и UK', () => {
    const own: ChatSkills = { items: [{ key: 'k', id: 's-1', title: '', source: 'here', state: 'on', words: 1 }], words: 1, chars: 600, charsMax: 1000 };
    expect(namedFit([{ ...mark('s-1'), chars: 600 }], own)).toBe(true);
    expect(namedFit([{ ...mark('s-2'), chars: 400 }], own)).toBe(true);
    expect(namedFit([{ ...mark('s-2'), chars: 401 }], own)).toBe(false);
    for (const lang of ['en', 'uk'] as const) expect(entry('value.named')[lang]).not.toBe('');
  });
});

describe('поле ввода', () => {
  it('буквы сужают список, стрелки и Enter выбирают, крестик убирает; Esc закрывает, ничего не нашлось — обычный текст (Т07.39)', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await field(page).pressSequentially('Сделай /');
      await expect.poll(() => offered(page)).toEqual(['s-1', 's-2', 's-3']);
      const text = (id: string) => page.locator(`[data-testid=slash-item][data-id=${id}]`).innerText();
      expect(await text('s-2')).toContain(OLGA.email);
      expect(await text('s-3')).toContain(entry('namedSkillOnce').en);
      expect(await text('s-1')).toBe(TITLES['s-1']);
      await field(page).pressSequentially('нед');
      await expect.poll(() => offered(page)).toEqual(['s-1', 's-3']);
      await field(page).press('ArrowDown');
      expect(await page.locator('[role=option][aria-selected=true]').getAttribute('data-id')).toBe('s-3');
      expect(await field(page).getAttribute('aria-activedescendant')).toBe(await page.locator('[role=option][aria-selected=true]').getAttribute('id'));
      await field(page).press('Enter');
      expect(await field(page).inputValue()).toBe('Сделай ');
      expect(await marks(page)).toEqual(['s-3 on']);
      expect(fake.posts).toEqual([]);
      await page.getByTestId('chat-named-remove').click();
      expect(await marks(page)).toEqual([]);
      // Esc закрывает список у этой черты, Enter снова отправляет.
      await field(page).fill('/нед');
      await menu(page).waitFor();
      await field(page).press('Escape');
      await menu(page).waitFor({ state: 'detached' });
      expect(await field(page).inputValue()).toBe('/нед');
      // Новая черта — новый список.
      await field(page).fill('');
      await field(page).fill('/такого нет');
      await expect.poll(() => fake.asked.at(-1)).toBe('такого нет');
      const asked = fake.asked.length;
      await field(page).pressSequentially(' и дальше');
      await field(page).press('Enter');
      await expect.poll(() => fake.posts).toEqual([{ text: '/такого нет и дальше', wait: true }]);
      expect(fake.asked.length).toBe(asked);
    });
  });

  it('мышь выбирает в середине текста, курсор остаётся на месте; список ещё ищет — Enter не отправляет', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await field(page).fill('Напиши Ивану');
      await field(page).press('Home');
      for (let i = 0; i < 7; i++) await field(page).press('ArrowRight');
      await field(page).pressSequentially('/пис');
      await page.locator('[data-testid=slash-item][data-id=s-2]').click();
      await field(page).pressSequentially('письмо ');
      expect(await field(page).inputValue()).toBe('Напиши письмо Ивану');
      await field(page).fill('/отч');
      await field(page).press('Enter');
      await expect.poll(() => offered(page)).toEqual(['s-1']);
      expect(fake.posts).toEqual([]);
    });
  });

  it('не помещается — предупреждение, отправить можно; показано не всё; список не загрузился — сказано; старый сервер — списка нет', async () => {
    const fake = new FakeChat();
    fake.more = true;
    await fake.run(async (page) => {
      await name(page, '/отч', 's-1');
      expect(await page.getByTestId('chat-named-warning').count()).toBe(0);
      await field(page).pressSequentially('/пис');
      await page.getByTestId('slash-menu-more').waitFor();
      await field(page).press('Tab');
      await page.getByTestId('chat-named-warning').waitFor();
      expect(await marks(page)).toEqual(['s-1 on', 's-2 on']);
      fake.failSearch = true;
      await field(page).fill('/п');
      await page.getByTestId('slash-menu-error').waitFor();
    });
    const old = new FakeChat();
    old.stops = undefined;
    await old.run(async (page) => {
      await field(page).pressSequentially('/нед');
      await field(page).press('Enter');
      await expect.poll(() => old.posts.length).toBe(1);
      expect(old.asked).toEqual([]);
    });
  });
});

describe('сообщение со скиллом', () => {
  it('уходит с отметкой, следующее — без неё; отметка у сообщения и после перезагрузки; под ответом «Зняти» нет (Т07.34, Т07.35)', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await field(page).fill('Сделай ');
      await name(page, '/отч', 's-1');
      await field(page).press('Enter');
      await expect.poll(() => fake.posts).toEqual([{ text: 'Сделай ', skills: ['s-1'], wait: true }]);
      expect(await page.getByTestId('chat-message-named').innerText()).toContain(TITLES['s-1']);
      expect(await marks(page)).toEqual([]);
      fake.finish();
      const used = page.getByTestId('chat-message').nth(1);
      await used.getByText(TITLES['s-1']).waitFor();
      expect(await used.getByTestId('chat-skill-remove').count()).toBe(0);
      await field(page).fill('Ещё');
      await field(page).press('Enter');
      await expect.poll(() => fake.posts.at(-1)).toEqual({ text: 'Ещё', wait: true });
      (fake.msgs[0] as FakeMsg).skills = [mark('s-1'), { title: 'Прежний', state: 'closed' }];
      await page.reload();
      const list = page.getByTestId('chat-message-named');
      await list.waitFor();
      expect(await list.locator('a').count()).toBe(1);
      expect(await list.locator('li').nth(1).innerText()).toContain(entry('namedSkill_closed').en);
    });
  });

  it('скилл закрыли до отправки: ничего не отправлено, сказано какой, текст и отметки на месте; убрали — ушло; предел — с числом', async () => {
    const fake = new FakeChat();
    await fake.run(async (page) => {
      await field(page).fill('Сделай ');
      await name(page, '/отч', 's-1');
      await name(page, '/пис', 's-2');
      fake.refuse = { status: 409, body: { error: 'skill-unavailable', skills: ['s-2'] } };
      await field(page).press('Enter');
      const fail = page.getByTestId('chat-named-error');
      await fail.waitFor();
      expect(await fail.innerText()).toContain(TITLES['s-2']);
      expect(await fail.innerText()).not.toContain(TITLES['s-1']);
      expect(await marks(page)).toEqual(['s-1 on', 's-2 unavailable']);
      expect(await field(page).inputValue()).toBe('Сделай ');
      expect(await page.getByTestId('chat-message').count()).toBe(0);
      await page.getByTestId('chat-named-remove').nth(1).click();
      expect(await fail.count()).toBe(0);
      fake.refuse = { status: 409, body: { error: 'too-many-skills', limit: 5 } };
      await field(page).press('Enter');
      await fail.waitFor();
      expect(await fail.innerText()).toContain('5');
      await field(page).press('Enter');
      await expect.poll(() => fake.posts.at(-1)?.skills).toEqual(['s-1']);
      await page.getByTestId('chat-message-named').waitFor();
      expect(await fail.count()).toBe(0);
    });
  });

  it('ждёт с отметкой; «Не надсилати» возвращает её в поле к выбранным; закрытую сервер не узнает — сказано до отправки', async () => {
    const fake = new FakeChat();
    fake.add('person', 'Начни');
    fake.add('agent', '', { status: 'streaming' });
    await fake.run(async (page) => {
      await field(page).fill('Потом ');
      await name(page, '/отч', 's-1');
      await field(page).press('Enter');
      const waits = page.getByTestId('chat-waiting');
      expect(await waits.getByTestId('chat-message-named').innerText()).toContain(TITLES['s-1']);
      expect(await marks(page)).toEqual([]);
      await name(page, '/пис', 's-2');
      await page.getByTestId('chat-waiting-cancel').click();
      await expect.poll(() => marks(page)).toEqual(['s-1 on', 's-2 on']);
      expect(await field(page).inputValue()).toContain('Потом');
      await field(page).press('Enter');
      await waits.waitFor();
      fake.back = (s) => (s.id === 's-1' ? { title: s.title, state: 'closed' } : s);
      await page.getByTestId('chat-waiting-cancel').click();
      await expect.poll(() => marks(page)).toEqual(['null unavailable', 's-2 on']);
      const sent = fake.posts.length;
      await field(page).press('Enter');
      expect(await page.getByTestId('chat-named-error').innerText()).toContain(TITLES['s-1']);
      expect(fake.posts.length).toBe(sent);
    });
  });

  it('«Змінити й спробувати ще раз» возвращает отметку; сменились только скиллы — «змінено» нет (Т07.50)', async () => {
    const fake = new FakeChat();
    fake.add('person', 'Сделай', { skills: [mark('s-1')] });
    fake.add('agent', 'Не вышло', { refused: true });
    await fake.run(async (page) => {
      await name(page, '/пис', 's-2');
      await page.getByTestId('chat-message-retry').click();
      expect(await marks(page)).toEqual(['s-1 on']);
      await page.getByTestId('chat-edit-cancel').click();
      expect(await marks(page)).toEqual(['s-2 on']);
      await page.getByTestId('chat-message-retry').click();
      await page.getByTestId('chat-named-remove').click();
      await name(page, ' /план', 's-3');
      await field(page).press('Backspace');
      await field(page).press('Enter');
      await expect.poll(() => fake.posts).toEqual([{ text: 'Сделай', skills: ['s-3'], replaces: 'm-2' }]);
      await page.getByTestId('chat-message-named').getByText(TITLES['s-3']).waitFor();
      expect(await page.getByTestId('chat-message-edited').count()).toBe(0);
      expect(await marks(page)).toEqual(['s-2 on']);
    });
  });

  it('телефон: список над полем виден целиком, страница вбок не едет', async () => {
    const fake = new FakeChat();
    await fake.run(
      async (page) => {
        await field(page).pressSequentially('/');
        await menu(page).waitFor();
        const box = await page.locator('.slash-menu').boundingBox();
        const input = await field(page).boundingBox();
        expect(box && input && box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= input.y).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
      },
      { width: 390, height: 844 },
    );
  });
});
