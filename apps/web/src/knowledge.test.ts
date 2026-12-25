// База знаний, загрузка и читалка (карточка 5.12; Т04.03–Т04.05, Т11.23, Т16.03, Т16.09, Т16.35, Т16.37, Т17.24).
// Адреса подменены по договорам 5.6 (#268), 5.10 (#272) и 5.11 (#274); остальное — настоящий сервер с заглушкой входа.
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
import { ApiError, type BaseFound, type BaseItem, type BaseMessage, type BasePage, type BaseText, type FileState } from './api';
import {
  BASE_ERRORS,
  baseFail,
  baseQuery,
  baseUploadFail,
  filterFromUrl,
  filterToUrl,
  isReadable,
  itemAddress,
  joined,
  NO_FILTER,
  readerView,
  sectionOf,
  UPLOAD_ERRORS,
} from './base-model';
import { entry } from './i18n';

const AT = '2026-12-22T08:00:00.000Z';
const ME = { id: 'p-master', email: 'master@example.com' };
const ANNA = { id: 'p-anna', email: 'anna@example.com' };
const thing = (id: string, title: string, more: Partial<BaseFound> = {}): BaseFound => ({
  access: true,
  id,
  kind: 'file',
  type: 'document',
  subtype: null,
  title,
  author: ANNA,
  createdAt: AT,
  categoryIds: [],
  visibility: 'hidden',
  file: { mime: 'application/pdf', sizeBytes: 2048, source: 'base-upload' },
  match: null,
  snippet: null,
  ...more,
});
const message: BaseMessage = { access: true, kind: 'message', chatId: 'c-1', messageId: 'm-9', title: 'План', role: 'agent', createdAt: AT, match: 'text', snippet: 'смета на ремонт' };

describe('база знаний: отбор, адреса, отказы', () => {
  it('отбор переживает адрес; подтип есть только у документа', () => {
    const f = { ...NO_FILTER, q: 'смета & план', type: 'document', subtype: 'book', author: 'me', from: '2026-12-01' };
    expect(filterFromUrl(filterToUrl(f).slice('/home/knowledge'.length))).toEqual(f);
    expect(filterToUrl(NO_FILTER)).toBe('/home/knowledge');
    expect(filterFromUrl('?type=image&subtype=book').subtype).toBe('');
  });

  it('без слов чатов и агентов в запросе нет, со словами тип не ограничен', () => {
    expect(baseQuery(NO_FILTER, null).getAll('type')).toEqual(['document', 'image', 'file', 'record']);
    expect(baseQuery({ ...NO_FILTER, q: 'x' }, null).getAll('type')).toEqual([]);
    expect(baseQuery({ ...NO_FILTER, type: 'chat' }, 'c').toString()).toBe('type=chat&cursor=c');
  });

  it('день — по часам человека: «по» входит целиком', () => {
    const q = baseQuery({ ...NO_FILTER, from: '2026-12-31', to: '2026-12-31' }, null);
    expect(q.get('from')).toBe(new Date(2026, 11, 31).toISOString());
    expect(q.get('to')).toBe(new Date(2027, 0, 1).toISOString());
  });

  it('куда ведёт строка: сообщение — в чат на нём, закрытое — на страницу вещи', () => {
    expect(itemAddress(message)).toBe('/cabinet/comp/chats/c-1?message=m-9');
    expect(itemAddress(thing('a', 'A'))).toBe('/home/things/a');
    expect(itemAddress({ access: false, id: 'b', kind: 'chat', type: 'chat', subtype: null, title: 'B' })).toBe('/home/things/b');
    expect(joined([thing('a', 'A')], [thing('a', 'A'), thing('b', 'B')])).toHaveLength(2);
  });

  it('чем читать: PDF — рамка на широком и текст на узком', () => {
    const pdf = { mime: 'application/pdf', name: 'a.pdf' };
    expect([readerView(pdf, true), readerView(pdf, false)]).toEqual(['pdf', 'text']);
    expect(readerView({ mime: 'image/png', name: 'a.png' }, false)).toBe('image');
    expect(readerView({ mime: 'text/plain', name: 'a.md' }, true)).toBe('markdown');
    expect(readerView({ mime: 'image/svg+xml', name: 'a.svg' }, true)).toBe('text');
    expect(isReadable(thing('a', 'a', { type: 'file', file: { mime: 'application/zip', sizeBytes: 1, source: 'agent' } }))).toBe(false);
    expect([sectionOf('book'), sectionOf('report'), sectionOf(null)]).toEqual(['book', 'other', 'other']);
  });

  it('отказы: у каждого текст на EN и UK; пойманный файл и сбой — одно и то же (Т17.24)', () => {
    for (const key of [...BASE_ERRORS.map((e) => `baseError_${e}` as const), ...UPLOAD_ERRORS.map((e) => `baseUploadError_${e}` as const)]) {
      expect(entry(key).en.trim()).not.toBe('');
      expect(entry(key).uk.trim()).not.toBe('');
    }
    expect(baseFail(new ApiError(503, 'busy'))).toBe('busy');
    expect(baseFail(new Error('network'))).toBe('failed');
    expect(baseUploadFail(new ApiError(403, 'upload-forbidden'))).toBe('upload-forbidden');
    expect(baseUploadFail(new ApiError(507, 'no-space'))).toBe('no-space');
    for (const err of [new ApiError(400, 'bad-visibility'), new ApiError(503, 'unavailable'), new Error('network')]) expect(baseUploadFail(err)).toBe('failed');
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-knowledge-'));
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

const CATEGORIES = [
  { id: 'k-1', name: 'Отчёты', parentId: null, visibility: null, own: true, canAssign: true, canCreateSub: true, canEdit: true },
  { id: 'k-2', name: 'Недельные', parentId: 'k-1', visibility: null, own: true, canAssign: false, canCreateSub: true, canEdit: true },
];
const SUBTYPES = [
  { code: 'regulation', names: { en: 'House rule', uk: 'Правило дому' }, builtin: true },
  { code: 'book', names: { en: 'Book', uk: 'Книга' }, builtin: true },
];

class FakeBase {
  pages: ((params: URLSearchParams) => Partial<BasePage> | { status: number; error: string })[] = [];
  queries: URLSearchParams[] = [];
  uploads: { params: URLSearchParams; body: string }[] = [];
  uploadAnswer: { status: number; body: unknown } | null = null;
  states: FileState[] = ['ready'];
  text: BaseText[] = [{ state: 'ready', text: 'Текст' }];
  file = { id: 'f-1', name: 'Регламент.pdf', sizeBytes: 2048, mime: 'application/pdf', authorId: ANNA.id, chatId: null };
  card: Record<string, unknown> = { ...thing('f-1', 'Регламент.pdf', { subtype: 'regulation', categoryIds: ['k-1'] }), chatId: null };
  upload: string[] = ['file'];

  always(items: BaseItem[], more: Partial<BasePage> = {}): this {
    this.pages = [() => ({ items, ...more })];
    return this;
  }

  async run(path: string, work: (page: Page) => Promise<void>, options: BrowserContextOptions = {}): Promise<void> {
    const context = await browser.newContext(options);
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(base|types|categories|files|things|me|notifications)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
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
    const { pathname: path, searchParams } = new URL(req.url());
    const json = (status: number, body: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/api/me') {
      const res = await route.fetch();
      const me = (await res.json()) as object;
      return json(200, { ...me, rights: { createCategories: true, assignCategories: true, grantAccess: true, upload: this.upload } });
    }
    if (path.startsWith('/api/me/')) return route.continue();
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path === '/api/types') return json(200, { items: [{ code: 'document', subtypes: SUBTYPES }, { code: 'image', subtypes: [] }] });
    if (path === '/api/categories') return json(200, { items: CATEGORIES });
    if (path === '/api/base') {
      this.queries.push(searchParams);
      const next = this.pages.length > 1 ? this.pages.shift() : this.pages[0];
      const page = next?.(searchParams) ?? {};
      if ('status' in page) return json(page.status, { error: page.error });
      return json(200, { items: [], next: null, personal: 'ok', ...page });
    }
    if (path.endsWith('/text')) return json(200, this.text.length > 1 ? this.text.shift() : this.text[0]);
    if (path.startsWith('/api/base/')) return json(200, this.card);
    if (path === '/api/files' && req.method() === 'POST') {
      this.uploads.push({ params: searchParams, body: req.postDataBuffer()?.toString() ?? '' });
      if (this.uploadAnswer) return json(this.uploadAnswer.status, this.uploadAnswer.body);
      return json(201, { ...this.file, name: searchParams.get('name'), state: this.nextState(), createdAt: AT });
    }
    if (path.endsWith('/content')) return route.fulfill({ status: 200, contentType: 'text/plain', body: 'содержимое' });
    if (req.method() === 'DELETE') return route.fulfill({ status: 204 });
    if (path.startsWith('/api/files/')) return json(200, { ...this.file, state: this.nextState(), createdAt: AT });
    if (path.endsWith('/access')) return json(403, { error: 'forbidden' });
    const id = path.split('/')[3] ?? '';
    if (id === 'closed') return json(403, { error: 'forbidden', thing: { id, kind: 'file', title: 'Зарплаты' }, request: null });
    return json(200, { id, kind: 'file', title: this.file.name, authorId: this.file.authorId, createdAt: AT });
  }

  private nextState = (): FileState => (this.states.length > 1 ? this.states.shift() : this.states[0]) ?? 'ready';
}

describe('список и поиск', () => {
  it('плитка ведёт в базу; строка, отрывок, автор, закрытое и сообщение чата', async () => {
    const fake = new FakeBase().always([
      thing('f-1', 'Регламент.pdf', { subtype: 'regulation' }),
      thing('f-2', 'Моё', { author: ME, match: 'text', snippet: 'вот <b>смета</b>' }),
      { access: false, id: 'closed', kind: 'file', type: 'document', subtype: null, title: 'Зарплаты' },
      message,
    ]);
    await fake.run('/home', async (page) => {
      await page.getByTestId('tile-knowledge').click();
      const items = page.getByTestId('base-item');
      await items.first().waitFor();
      expect(await items.count()).toBe(4);
      expect(await items.nth(0).innerText()).toContain('House rule');
      expect(await items.nth(1).getByTestId('base-item-snippet').innerText()).toBe('вот <b>смета</b>');
      expect(await items.nth(2).getAttribute('data-access')).toBe('false');
      expect(await items.nth(2).getByTestId('base-item-author').count()).toBe(0);
      expect(await items.nth(3).getAttribute('data-message-id')).toBe('m-9');
      await items.nth(2).getByTestId('base-item-link').click();
      await page.getByTestId('access-ask').waitFor();
    });
  });

  it('слова и отборы уходят в запрос и лежат в адресе; автор — по нажатию; «Сбросить» снимает всё', async () => {
    const fake = new FakeBase().always([thing('f-1', 'A')]);
    await fake.run('/home/knowledge', async (page) => {
      const last = (): string | undefined => fake.queries.at(-1)?.toString();
      await page.getByTestId('base-search').fill('  смета ');
      await page.getByTestId('base-search').press('Enter');
      await expect.poll(() => fake.queries.at(-1)?.get('q')).toBe('смета');
      await page.getByTestId('base-filter-type').selectOption('document');
      await page.getByTestId('base-filter-subtype').selectOption('book');
      await page.getByTestId('base-filter-category').selectOption('k-2');
      await page.getByTestId('base-item-author').click();
      await expect.poll(last).toBe(new URLSearchParams({ q: 'смета', type: 'document', subtype: 'book', category: 'k-2', author: ANNA.id }).toString());
      // Почта приходит со списком, а запрос виден раньше ответа: ждём ответ.
      await expect.poll(() => page.getByTestId('base-filter-author').locator('option:checked').innerText()).toBe(ANNA.email);
      await page.reload();
      await expect.poll(() => page.getByTestId('base-filter-subtype').inputValue()).toBe('book');
      await page.getByTestId('base-filter-type').selectOption('image');
      await expect.poll(() => fake.queries.at(-1)?.get('subtype')).toBe(null);
      await page.getByTestId('base-reset').click();
      await expect.poll(() => new URL(page.url()).search).toBe('');
      expect(await page.getByTestId('base-search').inputValue()).toBe('');
    });
  });

  it('«Назад» возвращает догруженный список на то же место без нового запроса; заново открытая база спрашивает снова', async () => {
    const fake = new FakeBase();
    const many = (from: number): BaseItem[] => Array.from({ length: 40 }, (_, i) => thing(`x-${from + i}`, `Документ ${from + i}`));
    fake.pages = [(p) => (p.get('cursor') === null ? { items: many(0), next: 'n1' } : { items: many(40), next: null })];
    await fake.run('/home', async (page) => {
      await page.getByTestId('nav-search').click();
      expect(await page.getByTestId('base-search').evaluate((el) => el === document.activeElement)).toBe(true);
      await page.getByTestId('base-more').click();
      await expect.poll(() => page.getByTestId('base-item').count()).toBe(80);
      const link = page.getByTestId('base-item-link').nth(70);
      await link.scrollIntoViewIfNeeded();
      const before = await page.evaluate(() => window.scrollY);
      expect(before).toBeGreaterThan(500);
      const asked = fake.queries.length;
      await link.click();
      await page.getByTestId('thing-page').waitFor();
      await page.getByTestId('back').click();
      await expect.poll(() => page.getByTestId('base-item').count()).toBe(80);
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(before);
      expect(fake.queries.length).toBe(asked);
      await page.getByTestId('back').click();
      await page.getByTestId('nav-search').click();
      await expect.poll(() => fake.queries.length).toBeGreaterThan(asked);
    });
  });

  it('пустая страница с продолжением, просмотрено не всё, отказ с повтором: список остаётся', async () => {
    const fake = new FakeBase();
    let busy = true;
    fake.pages = [
      (p) => {
        if (p.get('cursor') === null) return { items: [], next: 'n1', personal: 'partial' };
        if (p.get('cursor') === 'n1') return { items: [thing('f-1', 'A')], next: 'n2' };
        return busy ? { status: 503, error: 'busy' } : { items: [thing('f-2', 'B')] };
      },
    ];
    await fake.run('/home/knowledge?q=смета', async (page) => {
      await page.getByTestId('base-more').waitFor();
      expect(await page.getByTestId('base-empty').count()).toBe(0);
      expect(await page.getByTestId('base-personal').getAttribute('data-state')).toBe('partial');
      await page.getByTestId('base-more').click();
      await page.getByTestId('base-item').waitFor();
      await page.getByTestId('base-more').click();
      await expect.poll(() => page.getByTestId('base-error').getAttribute('data-error')).toBe('busy');
      expect(await page.getByTestId('base-item').count()).toBe(1);
      busy = false;
      await page.getByTestId('base-retry').click();
      await expect.poll(() => page.getByTestId('base-item').count()).toBe(2);
      expect(await page.getByTestId('base-personal').getAttribute('data-state')).toBe('partial');
    });
  });

  it('пусто: база без вещей и отбор без находок — разные слова', async () => {
    const fake = new FakeBase().always([], { personal: 'locked' });
    await fake.run('/home/knowledge', async (page) => {
      await expect.poll(() => page.getByTestId('base-empty').getAttribute('data-reason')).toBe('empty');
      expect(await page.getByTestId('base-personal').getAttribute('data-state')).toBe('locked');
      await page.getByTestId('base-filter-author').selectOption('me');
      await expect.poll(() => page.getByTestId('base-empty').getAttribute('data-reason')).toBe('nothing');
    });
  });
});

describe('загрузка в базу', () => {
  const pick = (page: Page): Promise<void> => page.getByTestId('base-upload-input').setInputFiles({ name: 'план.txt', mimeType: 'text/plain', buffer: Buffer.from('байт в байт') });

  it('файл, категория и видимость уходят как выбраны; обработан — «в базе», список перечитан', async () => {
    const fake = new FakeBase().always([]);
    fake.states = ['processing', 'ready'];
    await fake.run('/home/knowledge', async (page) => {
      await page.getByTestId('base-upload').click();
      await page.getByTestId('base-upload-submit').click();
      expect(await page.getByTestId('base-upload-error').getAttribute('data-error')).toBe('no-file');
      await pick(page);
      expect(await page.getByTestId('base-upload-category').count()).toBe(1);
      await page.getByTestId('base-upload-category').check();
      await page.getByTestId('base-upload-visibility').selectOption('public');
      await page.getByTestId('base-upload-submit').click();
      const done = page.getByTestId('base-upload-done');
      await done.waitFor();
      await expect.poll(() => done.getAttribute('data-state'), { timeout: 4_000 }).toBe('ready');
      expect(fake.uploads[0]?.body).toBe('байт в байт');
      expect(fake.uploads[0]?.params.toString()).toBe(new URLSearchParams({ name: 'план.txt', visibility: 'public', categoryId: 'k-1' }).toString());
      expect(fake.queries.length).toBeGreaterThan(2);
      await page.getByTestId('base-upload-open').click();
      await page.getByTestId('thing-page').waitFor();
    });
  });

  it('пойманный после загрузки и отказ сервера — одна фраза; ничего не выбрано — решает роль', async () => {
    const fake = new FakeBase().always([]);
    fake.states = ['processing', 'failed'];
    await fake.run('/home/knowledge', async (page) => {
      await page.getByTestId('base-upload').click();
      await pick(page);
      await page.getByTestId('base-upload-submit').click();
      const error = page.getByTestId('base-upload-error');
      await error.waitFor();
      const caught = await error.innerText();
      expect(fake.uploads[0]?.params.toString()).toBe(new URLSearchParams({ name: 'план.txt' }).toString());
      fake.uploadAnswer = { status: 503, body: { error: 'unavailable' } };
      await pick(page);
      await page.getByTestId('base-upload-submit').click();
      await expect.poll(() => fake.uploads.length).toBe(2);
      await error.waitFor();
      expect(await error.innerText()).toBe(caught);
    });
  });

  it('роль без права: кнопки нет', async () => {
    const fake = new FakeBase().always([]);
    fake.upload = ['record'];
    await fake.run('/home/knowledge', async (page) => {
      await page.getByTestId('base-empty').waitFor();
      expect(await page.getByTestId('base-upload').count()).toBe(0);
    });
  });
});

describe('читалка и страница вещи', () => {
  it('разделы по коду подтипа с названием сервера; документ, источник, дата; свойства вещи', async () => {
    const fake = new FakeBase();
    fake.pages = [(p) => ({ items: p.get('subtype') === 'regulation' ? [thing('f-1', 'Регламент.pdf', { subtype: 'regulation' })] : p.get('subtype') === null ? [thing('f-3', 'Книга', { subtype: 'book' }), thing('f-4', 'Прочее')] : [] })];
    await fake.run('/home/knowledge/read', async (page) => {
      const section = (code: string) => page.locator(`[data-testid="reader-section"][data-code="${code}"]`);
      await expect.poll(() => section('regulation').innerText()).toBe('House rule');
      expect(await section('book').innerText()).toBe('Books');
      await section('other').click();
      await expect.poll(() => page.getByTestId('reader-item').allInnerTexts()).toEqual(['Прочее']);
      await section('regulation').click();
      await expect.poll(() => page.getByTestId('reader-item').allInnerTexts()).toEqual(['Регламент.pdf']);
      await page.getByTestId('reader-item').click();
      await expect.poll(() => page.getByTestId('reader-doc').getAttribute('data-view')).toBe('pdf');
      expect(await page.getByTestId('reader-frame').getAttribute('src')).toBe('/api/files/f-1/content?view=1');
      expect(await page.getByTestId('reader-meta').innerText()).toMatch(/uploaded to the base.*anna@example\.com/s);
      await page.goto(`${base}/home/things/f-1`);
      await expect.poll(() => page.getByTestId('thing-categories').innerText()).toBe('Отчёты');
      await expect.poll(() => page.getByTestId('thing-type').innerText()).toBe('Document: House rule');
      expect(await page.getByTestId('thing-origin').innerText()).toBe('uploaded to the base');
      await page.getByTestId('thing-read').click();
      await page.getByTestId('reader-doc').waitFor();
    });
  });

  it('телефон: PDF текстом, сначала готовится; без боковой прокрутки', async () => {
    const fake = new FakeBase().always([]);
    fake.text = [{ state: 'pending', text: null }];
    const later: BaseText = { state: 'truncated', text: `<img src=x onerror=alert(1)> ${'я'.repeat(500)}` };
    await fake.run(
      '/home/knowledge/read/f-1',
      async (page) => {
        await page.getByTestId('reader-pending').waitFor();
        fake.text = [later];
        await page.getByTestId('reader-truncated').waitFor();
        expect(await page.getByTestId('reader-doc').getAttribute('data-view')).toBe('text');
        expect(await page.getByTestId('reader-text').innerText()).toContain('<img src=x');
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      },
      { viewport: { width: 390, height: 844 } },
    );
  });

  it('скан — прочитать не вышло; разметка — нашим разбором', async () => {
    const fake = new FakeBase().always([]);
    fake.text = [{ state: 'none', text: null }];
    fake.file = { ...fake.file, name: 'Скан.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    await fake.run('/home/knowledge/read/f-1', async (page) => {
      await expect.poll(() => page.getByTestId('reader-doc').getAttribute('data-view')).toBe('none');
      fake.text = [{ state: 'ready', text: '# Глава' }];
      fake.file = { ...fake.file, name: 'a.md', mime: 'text/plain' };
      await page.reload();
      await expect.poll(() => page.getByTestId('reader-doc').getAttribute('data-view')).toBe('markdown');
      expect(await page.getByTestId('reader-text').getByRole('heading').innerText()).toBe('Глава');
    });
  });
});
