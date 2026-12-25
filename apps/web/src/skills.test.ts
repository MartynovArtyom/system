// «Полка» и карточка скилла (карточка 6.56; Т10.04, Т10.15, Т10.32, Т10.33, Т10.47, Т09.72, Т11.37, Т16.49, Т16.50, Т19.03).
// Адреса скиллов подменены по договору 6.1 (#292 7960010007, 7963018365); остальное — настоящий сервер с заглушкой входа.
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
import { ApiError, type Skill } from './api';
import { entry } from './i18n';
import { changedSkill, draftOf, SKILL_ERRORS, skillFail, skillPatch } from './skill-model';
import { thingAddress } from './thing-model';

const ME = { id: 'p-master', email: 'master@example.com' };
const ANNA = { id: 'p-anna', email: 'anna@example.com' };
const skill = (id: string, more: Partial<Skill> = {}): Skill => ({
  id,
  kind: 'skill',
  title: 'Отчёт',
  authorId: ME.id,
  author: ME,
  mine: true,
  canEdit: true,
  visibility: 'hidden',
  categoryIds: ['k-1'],
  createdAt: '2026-12-22T08:00:00.000Z',
  updatedAt: '2026-12-23T08:00:00.000Z',
  text: 'Пиши кратко.\n\n# Без воды',
  revision: 3,
  ...more,
});
const CATEGORY = { parentId: null, visibility: null, own: true, canAssign: false, canCreateSub: false, canEdit: false };
const CATEGORIES = [
  { ...CATEGORY, id: 'k-1', name: 'Отчёты', canAssignOwn: true },
  { ...CATEGORY, id: 'k-2', name: 'Продажи', canAssignOwn: true, visibility: 'public' },
  { ...CATEGORY, id: 'k-3', name: 'Чужая', canAssignOwn: false },
];

describe('что отправить и чем отказали', () => {
  it('уходит только поправленное: чужая правка другого поля цела', () => {
    const from = draftOf(skill('a', { whenToUse: null }));
    expect(from.whenToUse).toBe('');
    const now = skill('a', { title: 'Новое имя', revision: 4, whenToUse: null });
    expect(skillPatch(from, { ...from, text: 'мой' }, now)).toEqual({ revision: 4, text: 'мой' });
    expect(skillPatch(from, { ...from, title: ' Новое имя ' }, now)).toBeNull();
    expect(skillPatch(from, { ...from, whenToUse: ' отчёт ' }, now)).toEqual({ revision: 4, whenToUse: 'отчёт' });
    expect(skillPatch(draftOf(skill('a')), { title: 'Б', text: 'x', whenToUse: null }, skill('a'))).toEqual({ revision: 3, title: 'Б', text: 'x' });
  });

  it('у каждого отказа текст на EN и UK; нынешний скилл берётся из отказа', () => {
    for (const e of SKILL_ERRORS) for (const lang of ['en', 'uk'] as const) expect(entry(`skillError_${e}`)[lang].trim()).not.toBe('');
    const taken = new ApiError(409, 'name-taken', undefined, undefined, undefined, undefined, undefined, { suggestion: 'Отчёт 2' });
    expect(skillFail(taken)).toEqual({ code: 'name-taken', suggestion: 'Отчёт 2' });
    expect(skillFail(new ApiError(503, 'unavailable'))).toEqual({ code: 'failed', suggestion: null });
    expect(changedSkill(taken)).toBeNull();
    expect(changedSkill(new ApiError(409, 'changed', undefined, undefined, undefined, undefined, undefined, { skill: skill('a') }))?.id).toBe('a');
    expect(thingAddress({ id: 'a b', kind: 'skill' })).toBe('/cabinet/shelf/skills/a%20b');
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-skills-'));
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

type Answer = { status: number; body: unknown };

class FakeSkills {
  skills: Skill[] = [];
  createSkills = true;
  categories: unknown[] = CATEGORIES;
  /** Свой ответ на список; иначе — skills. */
  list: ((cursor: string | null) => Answer) | null = null;
  /** Отказы на запись по порядку. */
  refusals: Answer[] = [];
  lists: string[] = [];
  writes: { method: string; path: string; body: Record<string, unknown> }[] = [];

  async run(path: string, work: (page: Page) => Promise<void>): Promise<void> {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(skills|categories|things|me|notifications)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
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
    const { pathname: path, search, searchParams } = new URL(req.url());
    const json = (status: number, body: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/me') {
      const me = (await (await route.fetch()).json()) as object;
      return json(200, { ...me, rights: { createCategories: true, assignCategories: true, grantAccess: true, createSkills: this.createSkills, upload: [] } });
    }
    if (path.startsWith('/api/me/')) return route.continue();
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path === '/api/categories') return json(200, { items: this.categories });
    if (path === '/api/skills' && req.method() === 'GET') {
      this.lists.push(search);
      const own = this.list?.(searchParams.get('cursor'));
      if (own) return json(own.status, own.body);
      const items = this.skills.filter((s) => (searchParams.get('mine') !== 'true' || s.mine) && s.title.includes(searchParams.get('q') ?? ''));
      return json(200, { items, next: null });
    }
    const id = path.split('/')[3] ?? '';
    if (req.method() !== 'GET') {
      const body = req.postDataJSON() as Record<string, unknown>;
      this.writes.push({ method: req.method(), path, body });
      const refusal = this.refusals.shift();
      if (refusal) return json(refusal.status, refusal.body);
      const old = this.skills.find((s) => s.id === id) ?? skill('s-new', { revision: 0 });
      const saved = { ...old, ...body, revision: old.revision + 1 } as Skill;
      this.skills = [...this.skills.filter((s) => s.id !== saved.id), saved];
      return json(id === '' ? 201 : 200, saved);
    }
    if (id === 'closed') return json(403, { error: 'forbidden', thing: { id, kind: 'skill', title: 'Зарплаты' }, request: null });
    const found = this.skills.find((s) => s.id === id);
    if (path.endsWith('/access')) return json(403, { error: 'forbidden' });
    if (path.startsWith('/api/things/')) return found ? json(200, { id, kind: 'skill', title: found.title, authorId: found.authorId, createdAt: found.createdAt }) : json(404, { error: 'not-found' });
    return found ? json(200, found) : json(404, { error: 'not-found' });
  }
}
const withSkills = (...skills: Skill[]): FakeSkills => Object.assign(new FakeSkills(), { skills });

describe('полка', () => {
  it('сначала свои; у чужого — хозяин; поиск; «Назад» возвращает тот же список', async () => {
    const fake = withSkills(skill('s-1'), skill('s-2', { author: ANNA, authorId: ANNA.id, mine: false, canEdit: false, visibility: 'public' }), skill('s-3', { title: 'Письмо' }));
    await fake.run('/cabinet', async (page) => {
      await page.getByTestId('cabinet-shelf').click();
      const rows = page.getByTestId('shelf-skill');
      await expect.poll(() => rows.count()).toBe(2);
      expect(new Set(fake.lists)).toEqual(new Set(['?mine=true']));
      await page.getByTestId('shelf-skills-all').click();
      await expect.poll(() => rows.count()).toBe(3);
      expect(await page.locator('[data-id="s-2"]').innerText()).toContain('anna@example.com · public');
      expect(await page.locator('[data-id="s-1"]').innerText()).not.toContain('@');
      await page.getByTestId('shelf-skills-search').fill(' Отч ');
      await page.getByTestId('shelf-skills-search').press('Enter');
      await expect.poll(() => rows.count()).toBe(2);
      await page.locator('[data-id="s-2"] a').click();
      await page.getByTestId('skill-page').waitFor();
      await page.getByTestId('back').click();
      await expect.poll(() => rows.count()).toBe(2);
      expect(await page.getByTestId('shelf-skills-search').inputValue()).toBe('Отч');
      expect(await page.getByTestId('shelf-skills-all').getAttribute('aria-pressed')).toBe('true');
      await page.getByTestId('shelf-skills-search').fill('нет такого');
      await page.getByTestId('shelf-skills-search-submit').click();
      await expect.poll(() => page.getByTestId('shelf-skills-empty').innerText()).toBe('No skill with this name.');
    });
  });

  it('«Показать ещё» и отказ с повтором: прочитанное остаётся', async () => {
    const fake = new FakeSkills();
    let down = true;
    fake.list = (cursor) => {
      if (cursor === null) return { status: 200, body: { items: [skill('s-1')], next: 'n1' } };
      return down ? { status: 503, body: { error: 'unavailable' } } : { status: 200, body: { items: [skill('s-1'), skill('s-2')], next: null } };
    };
    await fake.run('/cabinet/shelf', async (page) => {
      await page.getByTestId('shelf-skills-more').click();
      await page.getByTestId('shelf-skills-error').waitFor();
      expect(await page.getByTestId('shelf-skill').count()).toBe(1);
      down = false;
      await page.getByTestId('shelf-skills-error').getByRole('button').click();
      await expect.poll(() => page.getByTestId('shelf-skill').count()).toBe(2);
      expect(fake.lists.at(-1)).toBe('?mine=true&cursor=n1');
      expect(await page.getByTestId('shelf-skills-more').count()).toBe(0);
    });
  });

  it('пустой поиск не молчит: подсказка под полем, лишнего запроса нет', async () => {
    const fake = new FakeSkills();
    await fake.run('/cabinet/shelf', async (page) => {
      await page.getByTestId('shelf-skills-empty').waitFor();
      const asked = fake.lists.length;
      const hint = page.getByTestId('shelf-skills-search-hint');
      await page.getByTestId('shelf-skills-search-submit').click();
      expect(await hint.innerText()).toBe('Type a word to look for.');
      await page.getByTestId('shelf-skills-search').fill('звіт');
      expect(await hint.count()).toBe(0);
      expect(fake.lists.length).toBe(asked);
    });
  });

  it('без права создавать кнопки нет, прямой адрес называет причину', async () => {
    const fake = Object.assign(new FakeSkills(), { createSkills: false });
    await fake.run('/cabinet/shelf', async (page) => {
      await expect.poll(() => page.getByTestId('shelf-skills-empty').innerText()).toBe('You have no skills of your own yet.');
      expect(await page.getByTestId('shelf-skill-create').count()).toBe(0);
      await page.goto(`${base}/cabinet/shelf/new-skill`);
      await page.getByTestId('skill-create-forbidden').waitFor();
      expect(await page.getByTestId('skill-form').count()).toBe(0);
    });
  });
});

describe('создать скилл', () => {
  it('чего не хватает — сказано до отправки; видимость даёт категория; «Назад» ведёт на полку', async () => {
    const fake = new FakeSkills();
    await fake.run('/cabinet/shelf', async (page) => {
      const error = (): Promise<string | null> => page.getByTestId('skill-form-error').getAttribute('data-error');
      const save = page.getByTestId('skill-form-save');
      await page.getByTestId('shelf-skill-create').click();
      await save.click();
      await expect.poll(error).toBe('bad-title');
      await page.getByTestId('skill-form-title').fill(' Отчёт ');
      await save.click();
      await expect.poll(error).toBe('bad-text');
      await page.getByTestId('skill-form-text').fill('  Пиши кратко.\n');
      await save.click();
      await expect.poll(error).toBe('bad-category');
      // Ставить можно и без права присваивать (Т16.49), но только доступные роли.
      expect(await page.getByTestId('skill-form-category').evaluateAll((all) => all.map((x) => x.getAttribute('data-id')))).toEqual(['k-1', 'k-2']);
      await page.locator('[data-testid=skill-form-category][data-id=k-1]').check();
      await save.click();
      await expect.poll(error).toBe('bad-visibility');
      await page.locator('[data-testid=skill-form-category][data-id=k-2]').check();
      expect(await page.getByTestId('skill-form-visibility').locator('option:checked').innerText()).toBe('as the category: public');
      await page.getByTestId('skill-form-when').fill(' Недельный отчёт ');
      expect(fake.writes).toEqual([]);
      await save.click();
      await page.getByTestId('skill-page').waitFor();
      expect(fake.writes).toEqual([{ method: 'POST', path: '/api/skills', body: { title: 'Отчёт', text: '  Пиши кратко.\n', categoryIds: ['k-1', 'k-2'], whenToUse: 'Недельный отчёт' } }]);
      await page.getByTestId('back').click();
      await expect.poll(() => page.getByTestId('shelf-skill').count()).toBe(1);
    });
  });

  it('имя занято: кнопка ставит свободное, текст на месте; без доступных категорий скилл создаётся', async () => {
    const fake = Object.assign(new FakeSkills(), { categories: [CATEGORIES[2]], refusals: [{ status: 409, body: { error: 'name-taken', suggestion: 'Отчёт 2' } }] });
    await fake.run('/cabinet/shelf/new-skill', async (page) => {
      await page.getByTestId('skill-form-no-categories').waitFor();
      await page.getByTestId('skill-form-title').fill('Отчёт');
      await page.getByTestId('skill-form-text').fill('Текст');
      await page.getByTestId('skill-form-visibility').selectOption('hidden');
      await page.getByTestId('skill-form-save').click();
      expect(await page.getByTestId('skill-form-suggest').innerText()).toBe('Name it “Отчёт 2”');
      expect(await page.getByTestId('skill-form-text').inputValue()).toBe('Текст');
      await page.getByTestId('skill-form-suggest').click();
      expect(await page.getByTestId('skill-form-error').count()).toBe(0);
      await page.getByTestId('skill-form-save').click();
      await page.getByTestId('skill-page').waitFor();
      expect(fake.writes.at(-1)?.body).toEqual({ title: 'Отчёт 2', text: 'Текст', categoryIds: [], visibility: 'hidden' });
    });
  });
});

describe('карточка скилла', () => {
  it('текст как написан, свойства, правка одного поля', async () => {
    const fake = withSkills(skill('s-1', { text: '# Правила\n<b>кратко</b>' }));
    await fake.run('/cabinet/shelf/skills/s-1', async (page) => {
      expect(await page.getByTestId('skill-text').innerText()).toBe('# Правила\n<b>кратко</b>');
      await expect.poll(() => page.getByTestId('skill-categories').innerText()).toBe('Отчёты');
      expect(await page.getByTestId('skill-visibility').getAttribute('data-visibility')).toBe('hidden');
      expect(await page.getByTestId('skill-when').count()).toBe(0);
      await page.getByTestId('skill-edit').click();
      expect(await page.getByTestId('skill-form-when').count()).toBe(0);
      await page.getByTestId('skill-form-title').fill('Отчёт за неделю');
      await page.getByTestId('skill-form-save').click();
      await expect.poll(() => page.getByTestId('skill-title').innerText()).toBe('Отчёт за неделю');
      expect(fake.writes).toEqual([{ method: 'PATCH', path: '/api/skills/s-1', body: { revision: 3, title: 'Отчёт за неделю' } }]);
      // Ничего не поправил — нечего и отправлять.
      await page.getByTestId('skill-edit').click();
      await page.getByTestId('skill-form-save').click();
      await page.getByTestId('skill-edit').waitFor();
      expect(fake.writes).toHaveLength(1);
    });
  });

  it('читающий видит «когда применять» без правки; автор заполняет', async () => {
    const theirs = { author: ANNA, authorId: ANNA.id, mine: false, canEdit: false };
    const fake = withSkills(skill('s-1', { ...theirs, whenToUse: 'Недельный отчёт' }), skill('s-2', { whenToUse: null }));
    await fake.run('/cabinet/shelf/skills/s-1', async (page) => {
      expect(await page.getByTestId('skill-when').innerText()).toBe('Недельный отчёт');
      expect(await page.getByTestId('skill-meta').innerText()).toContain('author: anna@example.com');
      expect(await page.getByTestId('skill-edit').count()).toBe(0);
      await page.goto(`${base}/cabinet/shelf/skills/s-2`);
      expect(await page.getByTestId('skill-when').innerText()).toBe('Not filled in: the agent is shown the beginning of the text.');
      await page.getByTestId('skill-edit').click();
      await page.getByTestId('skill-form-when').fill('Письмо клиенту');
      await page.getByTestId('skill-form-save').click();
      await expect.poll(() => page.getByTestId('skill-when').innerText()).toBe('Письмо клиенту');
      expect(fake.writes[0]?.body).toEqual({ revision: 3, whenToUse: 'Письмо клиенту' });
    });
  });

  it('скилл успели изменить: виден нынешний; «сохранить мою» идёт поверх него', async () => {
    const now = skill('s-1', { title: 'Чужое имя', text: 'Чужой текст', revision: 4 });
    const fake = Object.assign(withSkills(skill('s-1')), { refusals: [{ status: 409, body: { error: 'changed', skill: now } }] });
    await fake.run('/cabinet/shelf/skills/s-1', async (page) => {
      await page.getByTestId('skill-edit').click();
      await page.getByTestId('skill-form-text').fill('Мой текст');
      await page.getByTestId('skill-form-save').click();
      expect(await page.getByTestId('skill-changed-text').innerText()).toBe('Чужой текст');
      expect(await page.getByTestId('skill-form-text').inputValue()).toBe('Мой текст');
      expect(await page.getByTestId('skill-form-save').count()).toBe(0);
      await page.getByTestId('skill-changed-keep').click();
      await expect.poll(() => page.getByTestId('skill-text').innerText()).toBe('Мой текст');
      // Чужое имя осталось: его человек не трогал.
      expect(fake.writes[1]?.body).toEqual({ revision: 4, text: 'Мой текст' });
    });
  });

  it('скилл успели изменить: «взять эту» кладёт её в форму, отмена показывает её же', async () => {
    const now = skill('s-1', { text: 'Чужой текст', revision: 4 });
    const fake = Object.assign(withSkills(skill('s-1')), { refusals: [{ status: 409, body: { error: 'changed', skill: now } }] });
    await fake.run('/cabinet/shelf/skills/s-1', async (page) => {
      await page.getByTestId('skill-edit').click();
      await page.getByTestId('skill-form-text').fill('Мой текст');
      await page.getByTestId('skill-form-save').click();
      await page.getByTestId('skill-changed-take').click();
      expect(await page.getByTestId('skill-form-text').inputValue()).toBe('Чужой текст');
      await page.getByTestId('skill-form-cancel').click();
      expect(await page.getByTestId('skill-text').innerText()).toBe('Чужой текст');
      expect(await page.getByTestId('skill-page').getAttribute('data-revision')).toBe('4');
      expect(fake.writes).toHaveLength(1);
    });
  });

  it('закрытый — «нет доступа» с просьбой, несуществующий — без имени; со страницы вещи — в карточку', async () => {
    const fake = withSkills(skill('s-1'));
    await fake.run('/cabinet/shelf/skills/closed', async (page) => {
      await page.getByTestId('access-ask').waitFor();
      await page.goto(`${base}/cabinet/shelf/skills/none`);
      await page.getByTestId('screen-skill').getByText('Skill', { exact: true }).first().waitFor();
      expect(await page.getByTestId('access-ask').count()).toBe(0);
      await page.goto(`${base}/home/things/s-1`);
      await page.getByRole('link', { name: 'Open the skill' }).click();
      await page.getByTestId('skill-page').waitFor();
    });
  });
});
