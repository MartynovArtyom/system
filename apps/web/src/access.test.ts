// Э81, Э82, Э83 (карточка 5.3; Т11.16–Т11.18, Т11.25, Т11.26, Т16.28, Т16.31, Т16.40–Т16.42).
// Адреса ролей и категорий подменены по договору #249 (7944385062, 7944775341, 7945359239): так видны все отказы.
// Сам сервер проверяют тесты карточки 5.1. Остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContextOptions, type Page, type Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { ACCESS_ERRORS, accessFail, chain, cleanName, errorKey, inheritedFrom, parentOptions, rolesOpening, treeRows, visibilityFrom } from './access-model';
import { ApiError, type Category, type CategoryPerson, type Role } from './api';
import { entry } from './i18n';

const cat = (id: string, parentId: string | null = null, more: Partial<Category> = {}): Category => ({
  id,
  name: id.toUpperCase(),
  parentId,
  visibility: null,
  own: true,
  canAssign: true,
  canCreateSub: true,
  canEdit: true,
  ...more,
});
const role = (id: string, more: Partial<Role> = {}): Role => ({
  id,
  builtin: null,
  name: id,
  people: 0,
  rights: { createCategories: false, assignCategories: false, grantAccess: false, securityNotices: false },
  upload: [],
  categoryIds: [],
  uploadCategoryIds: [],
  ...more,
});

describe('дерево категорий и доступ ролей', () => {
  const tree = [cat('a'), cat('b'), cat('a1', 'a'), cat('a2', 'a1'), cat('lost', 'unseen')];

  it('строки дерева: ребёнок сразу под родителем; без видимого родителя — в корне', () => {
    expect(treeRows(tree).map((r) => `${r.depth}${r.category.id}`)).toEqual(['0a', '1a1', '2a2', '0b', '0lost']);
    expect(chain(tree, 'a2').map((c) => c.id)).toEqual(['a2', 'a1', 'a']);
  });

  it('подкатегория открыта через ближайшую открытую сверху; сама категория — не «через»', () => {
    const hr = role('hr', { categoryIds: ['a'] });
    expect(inheritedFrom(tree, hr, 'a')).toBeNull();
    expect(inheritedFrom(tree, hr, 'a2')?.id).toBe('a');
    expect(inheritedFrom(tree, { ...hr, categoryIds: ['a', 'a1'] }, 'a2')?.id).toBe('a1');
    expect(inheritedFrom(tree, hr, 'b')).toBeNull();
  });

  it('кому открыта вещь: одной категории достаточно; Мастер отдельно не назван', () => {
    const roles = [role('m', { builtin: 'master', categoryIds: ['a'] }), role('hr', { categoryIds: ['a'] }), role('it', { categoryIds: ['b'] }), role('x')];
    expect(rolesOpening(tree, roles, ['a2']).map((r) => r.id)).toEqual(['hr']);
    expect(rolesOpening(tree, roles, ['a2', 'b']).map((r) => r.id)).toEqual(['hr', 'it']);
    expect(rolesOpening(tree, roles, [])).toEqual([]);
  });

  it('видимость от категорий: своя или ближайшая сверху; из нескольких — самая закрытая (Т16.40)', () => {
    const v = [cat('p', null, { visibility: 'public' }), cat('p1', 'p'), cat('h', null, { visibility: 'hidden' }), cat('me', 'h', { visibility: 'personal' }), cat('n')];
    expect(visibilityFrom(v, ['p1'])).toBe('public');
    expect(visibilityFrom(v, ['p1', 'h'])).toBe('hidden');
    expect(visibilityFrom(v, ['p1', 'me'])).toBe('personal');
    expect(visibilityFrom(v, ['n'])).toBeNull();
  });

  it('перенести нельзя в себя и в то, что под собой', () => {
    expect(parentOptions(tree, 'a1').map((r) => r.category.id)).toEqual(['a', 'b', 'lost']);
  });

  it('имя: 1–200 знаков, пробелы по краям не считаются', () => {
    expect(cleanName('  HR ')).toBe('HR');
    expect(cleanName('   ')).toBeNull();
    expect(cleanName('x'.repeat(200))).toHaveLength(200);
    expect(cleanName('x'.repeat(201))).toBeNull();
  });

  it('у каждой причины отказа свой текст на EN и UK; незнакомая и сеть — failed', () => {
    for (const e of ACCESS_ERRORS) for (const lang of ['en', 'uk'] as const) expect(entry(errorKey(e))[lang].trim()).not.toBe('');
    expect(accessFail(new ApiError(409, 'role-in-use', undefined, undefined, undefined, undefined, 3))).toEqual({ code: 'role-in-use', count: 3 });
    expect(accessFail(new ApiError(500, 'oops')).code).toBe('failed');
    expect(accessFail(new Error('network')).code).toBe('failed');
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-access-'));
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

interface Fail {
  status: number;
  body: Record<string, unknown>;
}

/** Роли, категории и люди по договору #249. */
class FakeAccess {
  roles: Role[] = [
    role('r-master', { builtin: 'master', name: 'master', people: 1, rights: { createCategories: true, assignCategories: true, grantAccess: true, securityNotices: true }, upload: ['file', 'record'] }),
    role('r-user', { builtin: 'user', name: 'user', people: 1 }),
    role('r-hr', { name: 'HR' }),
  ];
  categories: Category[] = [];
  people = [
    { id: 'p-master', email: 'master@example.com', isMaster: true, role: { id: 'r-master', builtin: 'master', name: 'master' } },
    { id: 'p-anna', email: 'anna@example.com', isMaster: false, role: { id: 'r-user', builtin: 'user', name: 'user' } },
  ];
  grants: Record<string, CategoryPerson[]> = {};
  things: Record<string, number> = {};
  /** Отказ на следующий запрос не-GET. */
  fail: Fail | null = null;
  /** Отказ на чтение списка ролей. */
  failRead: Fail | null = null;
  requests: { method: string; path: string; body: unknown }[] = [];
  me: Record<string, unknown> = {};
  seq = 0;

  async open(path: string, options: BrowserContextOptions = {}, user = 'master:p-master'): Promise<Page> {
    const context = await browser.newContext(options);
    await context.addCookies([{ name: 'system-stub-user', value: user, url: base }]);
    await context.route(/\/api\/(system\/roles|categories|people)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
    await context.route(/\/api\/me$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...((await res.json()) as object), ...this.me } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(base + path);
    return page;
  }

  private json(route: Route, status: number, body?: unknown): Promise<void> {
    if (status === 204) return route.fulfill({ status });
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  }

  private handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const body = (req.postData() ? req.postDataJSON() : null) as Record<string, unknown> | null;
    this.requests.push({ method, path: path + url.search, body });
    if (method !== 'GET' && this.fail) {
      const f = this.fail;
      this.fail = null;
      return this.json(route, f.status, f.body);
    }
    if (path === '/api/people') return this.json(route, 200, { people: this.people, invitations: [] });
    const personRole = /^\/api\/people\/([^/]+)\/role$/.exec(path);
    if (personRole) {
      const r = this.roles.find((x) => x.id === body?.['roleId']);
      this.people = this.people.map((p) => (p.id === personRole[1] && r ? { ...p, role: { id: r.id, builtin: r.builtin ?? '', name: r.name } } : p));
      return this.json(route, 204);
    }
    const [, id = '', tail] = /^\/api\/(?:system\/roles|categories)(?:\/([^/]+))?(?:\/(.+))?$/.exec(path) ?? [];
    if (path.startsWith('/api/system/roles')) {
      if (method === 'GET') return this.failRead ? this.json(route, this.failRead.status, this.failRead.body) : this.json(route, 200, { items: this.roles });
      if (method === 'POST') {
        const r = role(`r-new${++this.seq}`, { name: String(body?.['name']) });
        this.roles = [...this.roles, r];
        return this.json(route, 201, r);
      }
      if (method === 'DELETE') {
        this.roles = this.roles.filter((r) => r.id !== id);
        return this.json(route, 204);
      }
      this.roles = this.roles.map((r) =>
        r.id !== id ? r : tail === 'access' ? { ...r, ...body } : { ...r, ...(body?.['name'] ? { name: String(body['name']) } : {}), rights: { ...r.rights, ...(body?.['rights'] as object) } },
      );
      return this.json(route, 200, this.roles.find((r) => r.id === id));
    }
    if (tail !== undefined) {
      const list = this.grants[id] ?? [];
      if (method === 'GET') return this.json(route, 200, { items: list });
      const personId = tail.slice('people/'.length);
      const rest = list.filter((p) => p.id !== personId);
      const email = this.people.find((p) => p.id === personId)?.email ?? '';
      this.grants[id] = method === 'PUT' ? [...rest, { id: personId, email, assign: body?.['assign'] === true, createSub: body?.['createSub'] === true }] : rest;
      return this.json(route, 204);
    }
    if (method === 'GET') return this.json(route, 200, { items: this.categories });
    if (method === 'POST') {
      const c = cat(`c-new${++this.seq}`, body?.['parentId'] as string | null, { name: String(body?.['name']), visibility: body?.['visibility'] as Category['visibility'] });
      this.categories = [...this.categories, c];
      return this.json(route, 201, c);
    }
    if (method === 'DELETE') {
      if (this.categories.some((c) => c.parentId === id)) return this.json(route, 409, { error: 'has-children' });
      const count = this.things[id] ?? 0;
      if (count > 0 && url.searchParams.get('things') !== String(count)) return this.json(route, 409, { error: 'has-things', count });
      this.categories = this.categories.filter((c) => c.id !== id);
      return this.json(route, 204);
    }
    this.categories = this.categories.map((c) => (c.id === id ? { ...c, ...body } : c));
    return this.json(route, 200, this.categories.find((c) => c.id === id));
  }

  last(method: string): { path: string; body: unknown } | undefined {
    return this.requests.filter((r) => r.method === method).at(-1);
  }
}

const count = (page: Page, testId: string): Promise<number> => page.getByTestId(testId).count();
const row = (page: Page, name: string) => page.getByTestId('category').filter({ has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) });

describe('Э82 Роли', () => {
  it('из «Системы»: две роли коробки; у Мастера права заперты; «пользователь» без имени и удаления, права меняются (Т11.26)', async () => {
    const fake = new FakeAccess();
    fake.roles = fake.roles.slice(0, 2);
    const page = await fake.open('/system');
    try {
      await page.getByTestId('system-room-roles').click();
      await page.getByTestId('roles-list').waitFor();
      expect(await count(page, 'role-row')).toBe(2);
      await page.locator('[data-testid="role-row"][data-builtin="master"] a').click();
      await page.getByTestId('role-page').waitFor();
      for (const r of ['createCategories', 'assignCategories', 'grantAccess', 'securityNotices']) {
        expect(await page.getByTestId(`role-right-${r}`).isChecked()).toBe(true);
        expect(await page.getByTestId(`role-right-${r}`).isDisabled()).toBe(true);
      }
      await page.locator('[data-testid="role-row"][data-builtin="user"] a').click();
      await expect.poll(() => page.getByTestId('role-page').getAttribute('data-id')).toBe('r-user');
      expect((await count(page, 'role-name')) + (await count(page, 'role-delete'))).toBe(0);
      await page.getByTestId('role-right-securityNotices').check();
      await page.getByTestId('role-saved').waitFor();
      expect(fake.last('PATCH')).toEqual({ method: 'PATCH', path: '/api/system/roles/r-user', body: { rights: { securityNotices: true } } });
      // Подпись опции не говорит о файлах и проверке (Т17.08).
      expect(await page.getByTestId('role-page').innerText()).not.toMatch(/virus|scan|check|вірус|перевір/i);
    } finally {
      await page.context().close();
    }
  });

  it('создать, переименовать, удалить; занятая роль — число людей и ссылка на «Люди»; отказ возвращает флажок', async () => {
    const fake = new FakeAccess();
    const page = await fake.open('/system/roles');
    try {
      await page.getByTestId('role-create').click();
      expect(await page.getByTestId('role-create-error').getAttribute('data-error')).toBe('bad-name');
      expect(fake.last('POST')).toBeUndefined();
      await page.getByTestId('role-new-name').fill('Sales');
      await page.getByTestId('role-create').click();
      await page.getByTestId('role-page').waitFor();
      expect(new URL(page.url()).pathname).toBe('/system/roles/r-new1');
      await page.getByTestId('role-name').fill('Sales team');
      await page.getByTestId('role-rename').click();
      await page.getByTestId('role-saved').waitFor();
      expect(await page.getByTestId('roles-list').innerText()).toContain('Sales team');

      fake.fail = { status: 503, body: { error: 'unavailable' } };
      await page.getByTestId('role-right-grantAccess').click();
      await expect.poll(() => page.getByTestId('role-error').getAttribute('data-error')).toBe('unavailable');
      expect(await page.getByTestId('role-right-grantAccess').isChecked()).toBe(false);

      fake.fail = { status: 409, body: { error: 'role-in-use', count: 2 } };
      await page.getByTestId('role-delete').click();
      await page.getByTestId('role-delete-confirm').click();
      await expect.poll(() => page.getByTestId('role-error').getAttribute('data-error')).toBe('role-in-use');
      expect(await page.getByTestId('role-error').innerText()).toContain('2');
      expect(await page.getByTestId('role-error').locator('a').getAttribute('href')).toBe('/system/people');
      await page.getByTestId('role-delete').click();
      await page.getByTestId('role-delete-confirm').click();
      await expect.poll(() => new URL(page.url()).pathname).toBe('/system/roles');
      expect(await count(page, 'role-row')).toBe(3);
    } finally {
      await page.context().close();
    }
  });

  it('сбой чтения — текст и повтор; роли по адресу нет — «этого больше нет»', async () => {
    const fake = new FakeAccess();
    fake.failRead = { status: 503, body: { error: 'unavailable' } };
    const page = await fake.open('/system/roles/nope');
    try {
      await expect.poll(() => page.getByTestId('role-error').getAttribute('data-error')).toBe('unavailable');
      fake.failRead = null;
      await page.getByTestId('role-error').locator('xpath=..').getByRole('button').click();
      await expect.poll(() => page.getByTestId('role-error').getAttribute('data-error')).toBe('not-found');
    } finally {
      await page.context().close();
    }
  });
});

describe('Э83 Доступ к базе', () => {
  const withTree = (): FakeAccess => {
    const fake = new FakeAccess();
    fake.categories = [cat('hr'), cat('pay', 'hr'), cat('it', null, { visibility: 'hidden' })];
    return fake;
  };

  it('галочка у категории открывает и подкатегории: они отмечены, заперты, «через» (Т16.31); из Э82 столбец подсвечен', async () => {
    const fake = withTree();
    const page = await fake.open('/system/roles/r-hr');
    try {
      await page.getByTestId('role-open-access').click();
      await page.getByTestId('access-matrix').waitFor();
      expect(await page.locator('[data-testid="access-role"][data-role="r-hr"]').getAttribute('class')).toContain('marked');
      const cell = (c: string) => page.locator(`[data-testid="access-cell"][data-role="r-hr"][data-category="${c}"]`);
      expect(await page.locator('[data-testid="access-role"][data-role="r-master"]').count()).toBe(0);
      await cell('hr').check();
      await expect.poll(() => cell('pay').getAttribute('data-inherited')).toBe('true');
      expect(await cell('pay').isChecked()).toBe(true);
      expect(await cell('pay').isDisabled()).toBe(true);
      expect(fake.last('PUT')).toEqual({ method: 'PUT', path: '/api/system/roles/r-hr/access', body: { categoryIds: ['hr'] } });
      await expect.poll(() => cell('hr').isEnabled()).toBe(true);
      await cell('hr').uncheck();
      await expect.poll(() => cell('pay').getAttribute('data-inherited')).toBe('false');
      expect(await cell('pay').isChecked()).toBe(false);

      fake.fail = { status: 403, body: { error: 'forbidden' } };
      await expect.poll(() => cell('it').isEnabled()).toBe(true);
      await cell('it').click();
      await expect.poll(() => page.getByTestId('access-error').getAttribute('data-error')).toBe('forbidden');
      expect(await cell('it').isChecked()).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  it('загрузка: что грузит, какие категории получает, каким ролям видно (Т11.17, Т11.18)', async () => {
    const fake = withTree();
    fake.roles = [...fake.roles, role('r-it', { name: 'IT', categoryIds: ['hr'] })];
    const page = await fake.open('/system/access');
    try {
      const block = page.locator('[data-testid="access-upload"][data-role="r-hr"]');
      await block.waitFor();
      expect(await block.getByTestId('access-upload-seen').count()).toBe(0);
      await block.getByTestId('access-upload-record').check();
      await expect.poll(() => block.getByTestId('access-upload-seen').getAttribute('data-roles')).toBe('');
      const pay = block.locator('[data-testid="access-upload-category"][data-category="pay"]');
      await expect.poll(() => pay.isEnabled()).toBe(true);
      await pay.check();
      await expect.poll(() => block.getByTestId('access-upload-seen').getAttribute('data-roles')).toBe('r-it');
      expect(await block.getByTestId('access-upload-seen').innerText()).toContain('IT');
      expect(fake.last('PUT')?.body).toEqual({ uploadCategoryIds: ['pay'] });
    } finally {
      await page.context().close();
    }
  });

  it('роль с правом «задавать доступ»: в «Системе» одна комната, свой столбец заперт, прочее раздела закрыто', async () => {
    const fake = withTree();
    fake.me = { rights: { createCategories: false, assignCategories: false, grantAccess: true, securityNotices: false, upload: [] }, roleId: 'r-hr' };
    const page = await fake.open('/system', {}, 'employee:p-anna');
    try {
      await page.getByTestId('system-section').waitFor();
      expect(await page.locator('[data-testid^="system-room-"], [data-testid="system-data-link"]').count()).toBe(1);
      expect(await count(page, 'system-version')).toBe(0);
      await page.getByTestId('system-room-baseAccess').click();
      await page.getByTestId('access-matrix').waitFor();
      expect(await page.locator('[data-testid="access-cell"][data-role="r-hr"]:enabled').count()).toBe(0);
      expect(await page.locator('[data-testid="access-cell"][data-role="r-user"]:enabled').count()).toBe(3);
      await page.goto(`${base}/system/roles`);
      await expect.poll(() => new URL(page.url()).pathname).toBe('/home');
    } finally {
      await page.context().close();
    }
  });

  it('без права оба адреса ведут на главный экран', async () => {
    const page = await new FakeAccess().open('/system/access', {}, 'employee:p-anna');
    try {
      await expect.poll(() => new URL(page.url()).pathname).toBe('/home');
      await page.goto(`${base}/system/access/categories`);
      await expect.poll(() => new URL(page.url()).pathname).toBe('/home');
    } finally {
      await page.context().close();
    }
  });
});

describe('Э83 Категории', () => {
  it('создать, создать внутри, переименовать, сменить видимость, перенести: уходит только изменённое', async () => {
    const fake = new FakeAccess();
    const page = await fake.open('/system/access');
    try {
      await page.getByTestId('access-empty').waitFor();
      await page.getByTestId('access-tab-categories').click();
      await page.getByTestId('category-create').click();
      expect(await page.getByTestId('category-error').getAttribute('data-error')).toBe('bad-name');
      await page.getByTestId('category-new-name').fill('HR');
      await page.getByTestId('category-create').click();
      await row(page, 'HR').getByTestId('category-add-sub').click();
      await page.getByTestId('category-new-name').fill('Pay');
      await page.getByTestId('category-new-visibility').selectOption('hidden');
      await page.getByTestId('category-create').click();
      await row(page, 'Pay').waitFor();
      expect(fake.last('POST')?.body).toEqual({ name: 'Pay', parentId: 'c-new1', visibility: 'hidden' });
      expect(await row(page, 'Pay').getAttribute('data-parent')).toBe('c-new1');

      await row(page, 'Pay').getByTestId('category-edit').click();
      // Ничего не меняли: на сервер запроса нет, экран говорит, что всё сохранено.
      await page.getByTestId('category-save').click();
      await row(page, 'Pay').getByRole('status').waitFor();
      expect(fake.last('PATCH')).toBeUndefined();
      await page.getByTestId('category-parent').selectOption('');
      await page.getByTestId('category-save').click();
      await expect.poll(() => row(page, 'Pay').getAttribute('data-parent')).toBe('');
      expect(fake.last('PATCH')?.body).toEqual({ parentId: null });
      await page.getByTestId('category-name').fill('Payroll');
      await page.getByTestId('category-visibility').selectOption('');
      await page.getByTestId('category-save').click();
      await row(page, 'Payroll').waitFor();
      expect(fake.last('PATCH')?.body).toEqual({ name: 'Payroll', visibility: null });
    } finally {
      await page.context().close();
    }
  });

  it('«личное» — только у своей; чужая личная показана и заперта (Т16.42)', async () => {
    const fake = new FakeAccess();
    fake.categories = [cat('mine'), cat('other', null, { own: false }), cat('secret', null, { own: false, visibility: 'personal' })];
    const page = await fake.open('/system/access/categories');
    try {
      const personal = page.getByTestId('category-visibility').locator('option[value="personal"]');
      await row(page, 'MINE').getByTestId('category-edit').click();
      expect(await personal.count()).toBe(1);
      await row(page, 'OTHER').getByTestId('category-edit').click();
      expect(await personal.count()).toBe(0);
      await row(page, 'SECRET').getByTestId('category-edit').click();
      expect(await page.getByTestId('category-visibility').inputValue()).toBe('personal');
      expect(await page.getByTestId('category-visibility').isDisabled()).toBe(true);
    } finally {
      await page.context().close();
    }
  });

  it('удаление: второй шаг называет число вещей; число изменилось — спрашивает снова; с подкатегориями — отказ', async () => {
    const fake = new FakeAccess();
    fake.categories = [cat('hr'), cat('pay', 'hr')];
    fake.things = { pay: 2 };
    const page = await fake.open('/system/access/categories');
    try {
      await row(page, 'HR').getByTestId('category-delete').click();
      await page.getByTestId('category-delete-confirm').click();
      await expect.poll(() => page.getByTestId('category-error').getAttribute('data-error')).toBe('has-children');
      await row(page, 'PAY').getByTestId('category-delete').click();
      const confirm = page.getByTestId('category-delete-confirm');
      expect(await confirm.getAttribute('data-things')).toBeNull();
      await confirm.click();
      await expect.poll(() => confirm.getAttribute('data-things')).toBe('2');
      fake.things = { pay: 3 };
      await confirm.click();
      await expect.poll(() => confirm.getAttribute('data-things')).toBe('3');
      expect(await count(page, 'category')).toBe(2);
      await confirm.click();
      await expect.poll(() => count(page, 'category')).toBe(1);
      expect(fake.last('DELETE')?.path).toBe('/api/categories/pay?things=3');
    } finally {
      await page.context().close();
    }
  });

  it('право человеку: добавить, сохранить, снять оба — подсказка без запроса, забрать (Т16.28)', async () => {
    const fake = new FakeAccess();
    fake.categories = [cat('hr')];
    const page = await fake.open('/system/access/categories');
    try {
      await page.getByTestId('category-edit').click();
      await page.getByTestId('category-person-add').selectOption('p-anna');
      const person = page.getByTestId('category-person');
      await person.getByTestId('category-person-create').check();
      await person.getByTestId('category-person-save').click();
      await expect.poll(() => fake.last('PUT')).toEqual({ method: 'PUT', path: '/api/categories/hr/people/p-anna', body: { assign: false, createSub: true } });
      await expect.poll(() => person.getByTestId('category-person-create').isEnabled()).toBe(true);
      await person.getByTestId('category-person-create').uncheck();
      await person.getByTestId('category-person-save').click();
      expect(await person.getByTestId('category-error').getAttribute('data-error')).toBe('bad-rights');
      await person.getByTestId('category-person-remove').click();
      await expect.poll(() => person.count()).toBe(0);
      expect(fake.last('DELETE')?.path).toBe('/api/categories/hr/people/p-anna');
      expect(await page.getByTestId('category-person-add').count()).toBe(1);
    } finally {
      await page.context().close();
    }
  });
});

describe('Э81 роль человека', () => {
  it('меняется на месте; при отказе возвращается прежняя; у Мастера — подпись без выбора', async () => {
    const fake = new FakeAccess();
    const page = await fake.open('/system/people');
    try {
      const anna = page.getByTestId('people-person').filter({ hasText: 'anna@example.com' });
      const select = anna.getByTestId('people-role');
      await expect.poll(() => select.evaluate((e) => e.tagName)).toBe('SELECT');
      expect(await select.locator('option').count()).toBe(2);
      expect(await page.getByTestId('people-person').filter({ hasText: 'master@' }).locator('select').count()).toBe(0);
      await select.selectOption('r-hr');
      await anna.getByTestId('people-role-saved').waitFor();
      expect(fake.last('PUT')).toEqual({ method: 'PUT', path: '/api/people/p-anna/role', body: { roleId: 'r-hr' } });
      fake.fail = { status: 400, body: { error: 'bad-role' } };
      await select.selectOption('r-user');
      await anna.getByTestId('people-role-error').waitFor();
      expect(await select.getAttribute('data-role')).toBe('r-hr');
    } finally {
      await page.context().close();
    }
  });
});

describe('телефон 390×844', () => {
  it('роли, матрица одним столбцом, категории: без боковой прокрутки страницы', async () => {
    const fake = new FakeAccess();
    const long = 'Довга_назва_категорії_без_пробілів_'.repeat(3);
    fake.categories = [cat('a', null, { name: long }), cat('b', 'a'), cat('c', 'b'), cat('d', 'c'), cat('e', 'd', { name: long, visibility: 'hidden' })];
    fake.roles = [...fake.roles, role('r-long', { name: long, categoryIds: ['a'], upload: ['file'] }), ...['q', 'w', 'e'].map((x) => role(`r-${x}`))];
    const page = await fake.open('/system/roles', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const fits = async (): Promise<void> => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), page.url()).toBeLessThanOrEqual(1);
    };
    try {
      await page.getByTestId('roles-list').waitFor();
      await fits();
      await page.locator('[data-testid="role-row"][data-id="r-long"] a').tap();
      await page.getByTestId('role-page').waitFor();
      expect(await page.getByTestId('roles-list').isVisible()).toBe(false);
      await fits();
      await page.getByTestId('role-open-access').tap();
      await page.getByTestId('access-matrix').waitFor();
      expect(await page.getByTestId('access-role-select').inputValue()).toBe('r-long');
      expect(await page.locator('[data-testid="access-role"]:visible').count()).toBe(1);
      expect(await page.locator('[data-testid="access-cell"]:visible').count()).toBe(5);
      expect(await page.locator('[data-testid="access-upload"]:visible').count()).toBe(1);
      await fits();
      await page.getByTestId('access-role-select').selectOption('r-hr');
      expect(await page.locator('[data-testid="access-cell"]:visible').first().getAttribute('data-role')).toBe('r-hr');
      await page.getByTestId('access-tab-categories').tap();
      await page.getByTestId('categories-tree').waitFor();
      await page.locator('[data-testid="category"][data-id="e"]').getByTestId('category-edit').tap();
      await page.getByTestId('category-person-add').waitFor();
      await fits();
    } finally {
      await page.context().close();
    }
  });
});
