// Обход всех видимых элементов управления на экранах карточки 1.5 (Э10, Э11, Э20, Э80, Э95 и то, куда они ведут):
// каждый клик должен что-то сделать — сменить адрес или содержимое страницы. «Готово, когда» карточки 1.5.
// Собирает интерфейс Vite во временную папку, поднимает настоящий сервер с заглушкой входа, ходит Chromium-ом.
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from '@playwright/test';
import { build } from 'vite';
import type { LlmConnections, PersonalKeys } from '@system/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { explained, trace, type Trace } from './crawl-trace';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const START = ['/home', '/home/tiles', '/cabinet', '/cabinet/desk', '/cabinet/comp', '/cabinet/shelf', '/cabinet/shelf/new-skill', '/cabinet/shelf/skills/c1000000-0000-4000-8000-000000000001', '/cabinet/shelf/skills/c1000000-0000-4000-8000-000000000002', '/cabinet/shelf/skills/c1000000-0000-4000-8000-000000000003', '/cabinet/settings', '/cabinet/settings/models', '/system', '/system/appearance', '/system/roles', '/system/access', '/system/access/categories', '/system/types', '/home/things/a1000000-0000-4000-8000-000000000001', '/home/things/a1000000-0000-4000-8000-000000000002', '/home/things/a1000000-0000-4000-8000-000000000003', '/home/knowledge', '/home/knowledge/read', '/home/knowledge/read/a1000000-0000-4000-8000-000000000001'];
const CLICKABLE = 'a[href], button, [role="menuitem"]';

/** Журнал с одной записью (карточка 2.2): у экрана Э87 есть что открыть. Право проверяют тесты сервера и ядра. */
const fakeJournal = {
  async list() {
    return {
      entries: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          when: '2026-12-13T10:00:00.000Z',
          action: 'auth.sign-in',
          who: 'master@example.com',
          whoId: null,
          via: null,
          object: null,
          change: { session: { before: 'none', after: 'open' } },
        },
      ],
      total: 1,
      page: 1,
      pageSize: 50,
    };
  },
  async get() {
    return null;
  },
};

/**
 * Вкладка «Модели» (карточка 3.3): хранилище открыто, подключений нет — видны пустое состояние и форма добавления.
 * Добавить подключение обход не может (поля пустые), к поставщикам он не ходит.
 */
const fakeKeys = { async state() { return 'open' as const; } } as unknown as PersonalKeys;
const fakeLlm = {
  async list() {
    return [];
  },
  async create() {
    return { ok: false as const, error: 'bad-name' as const };
  },
} as unknown as LlmConnections;

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-crawl-'));
  await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    logLevel: 'error',
    build: { outDir, emptyOutDir: true },
  });
  server = createServer(createHandler(SHA, async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI, journal: fakeJournal, personalKeys: fakeKeys, llmConnections: fakeLlm }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // В CI модульные тесты идут до установки браузера Playwright; тогда берётся Chrome, который уже стоит на машине.
  browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

interface Control {
  key: string;
  label: string;
}

async function controls(page: Page): Promise<Control[]> {
  return page.$$eval(CLICKABLE, (els) =>
    // Номер элемента — среди ВСЕХ совпадений CLICKABLE, как у page.locator(CLICKABLE).nth() в clickByKey:
    // отфильтрованные отметки не должны сдвигать номера остальных.
    els
      .map((el, i) => ({ el, i }))
      .filter(({ el }) => {
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        // Уже выбранный вариант переключателя (aria-pressed=true) и ссылка «вы здесь» (aria-current=page) — отметки, а не действия.
        return (
          r.width > 0 &&
          r.height > 0 &&
          style.visibility !== 'hidden' &&
          el.getAttribute('aria-pressed') !== 'true' &&
          el.getAttribute('aria-current') !== 'page'
        );
      })
      .map(({ el, i }) => {
        const id = el.getAttribute('data-testid');
        // Одинаковая метка у нескольких (строки списка, разделы читалки): «метка@номер», чтобы нажать каждую, а не первую.
        const n = id === null ? 0 : [...document.querySelectorAll(`[data-testid="${id}"]`)].indexOf(el);
        return {
          key: id === null ? `#${i}:${(el.textContent ?? '').trim()}` : n > 0 ? `${id}@${n}` : id,
          label: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(),
        };
      }),
  );
}

/** Вид элемента без конкретной плитки: «tile-menu-desk» и «tile-menu-comp» — один вид. Так обход не перебирает все сочетания плиток. */
const kind = (key: string): string =>
  key.startsWith('#')
    ? key.slice(key.indexOf(':'))
    : key.replace(/@\d+$/, '').replace(/-(cabinet|knowledge|system|desk|comp|shelf|project|agent|process)$/, '-*');

async function snapshot(page: Page): Promise<string> {
  return `${page.url()}\n${await page.locator('#root').innerHTML()}`;
}

/** Сколько ждать отклика на клик, мс. Отклик, который идёт через запрос к серверу, не мгновенный. */
const SETTLE_MS = 3_000;

/**
 * Снимок после клика (карточка 2.17). Кнопка, которая сначала ждёт ответа сервера («Выйти»: запрос выхода, затем
 * переход на вход), меняет страницу не сразу: прежний снимок через 20 мс под нагрузкой видел её «мёртвой».
 * Ждём, пока страница изменится, но не дольше SETTLE_MS: элемент, который ничего не делает, остаётся мёртвым.
 */
async function settled(page: Page, before: string): Promise<string> {
  const until = Date.now() + SETTLE_MS;
  for (;;) {
    let now: string | null = null;
    try {
      now = await snapshot(page);
    } catch {
      // Страница сменилась прямо во время снимка (переход по адресу): ждём новую и снимаем ещё раз.
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    }
    if ((now !== null && now !== before) || Date.now() >= until) return now ?? (await snapshot(page));
    await page.waitForTimeout(50);
  }
}

/** Два набора плиток: свежий (по умолчанию) и со всеми закреплёнными — чтобы были видны ✕, коридор, «Усе вже додано». */
type Seed = 'fresh' | 'full';
const ALL_PINNED = ['cabinet', 'knowledge', 'system', 'desk', 'comp', 'shelf', 'project', 'agent', 'process'];
let userSeq = 0;

/** Каждый проход начинается с нового человека: состояние сервера не тянется от прошлого клика. */
async function open(page: Page, role: string, seed: Seed, url: string, path: string[]): Promise<void> {
  const value = `${role}:u${++userSeq}`;
  await page.context().addCookies([{ name: 'system-stub-user', value, url: base }]);
  if (seed === 'full') {
    const res = await page.request.put(`${base}/api/tiles`, {
      headers: { 'Content-Type': 'application/json', cookie: `system-stub-user=${value}`, origin: base },
      data: { order: ALL_PINNED },
    });
    expect(res.ok()).toBe(true);
  }
  const traced = tracedOf(page);
  await explained(page, traced, url, 'открытие страницы', async () => {
    await page.goto(base + url);
    await page.waitForSelector('main');
  });
  await quiet(page);
  for (const [i, key] of path.entries()) await explained(page, traced, url, `нажатие ${path.slice(0, i + 1).join(' > ')}`, () => clickByKey(page, key));
}

async function clickByKey(page: Page, key: string): Promise<void> {
  if (key.startsWith('#')) {
    const idx = Number(key.slice(1, key.indexOf(':')));
    await page.locator(CLICKABLE).nth(idx).click();
  } else {
    const [id = '', n = '0'] = key.split('@');
    await page.getByTestId(id).nth(Number(n)).click();
  }
  await page.waitForTimeout(20);
  await quiet(page);
}

/** Следы страниц обхода: запросы в пути и ошибки (0.16). */
const traces = new WeakMap<Page, Trace>();
function tracedOf(page: Page): Trace {
  const known = traces.get(page) ?? trace(page);
  traces.set(page, known);
  return known;
}

/** Экран догружен: запросов в пути нет. Иначе пришедший ответ сойдёт за отклик на клик или сдвинет номера элементов. */
async function quiet(page: Page): Promise<void> {
  const until = Date.now() + SETTLE_MS;
  for (let calm = 0; calm < 3 && Date.now() < until; ) {
    calm = tracedOf(page).inFlight.size === 0 ? calm + 1 : 0;
    // Ждать в самой странице: под нагрузкой ей нужно время, чтобы разобрать ответ и послать следующий запрос.
    await page.evaluate(() => new Promise<void>((r) => window.setTimeout(() => window.setTimeout(r, 10), 10))).catch(() => undefined);
  }
}

/** Отдельный браузерный контекст с подменёнными адресами: у каждого работника обхода свой, cookie не пересекаются. */
async function crawlPage(errors: string[]): Promise<Page> {
  const context = await browser.newContext();
  // Агенты (3.23): сервер чата здесь не поднят — список и страница основного агента подменены, правки отвечают тем же агентом.
  await context.route(/\/api\/agents(\/.*)?$/, (route) => {
    const agent = { id: 'a0000000-0000-4000-8000-000000000001', name: 'Assistant', isDefault: true, connectionId: null, model: null, connectionMissing: false, hasPrompt: false };
    const path = new URL(route.request().url()).pathname;
    const body = path === '/api/agents' && route.request().method() === 'GET' ? { agents: [agent] } : { agent: { ...agent, prompt: null } };
    return route.fulfill({ status: path === '/api/agents' && route.request().method() === 'POST' ? 201 : 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  // Уведомления (4.2): один непрочитанный ответ и одно системное; «Отметить всё» обнуляет счётчики до следующего открытия.
  await context.route(/\/api\/notifications(\/.*)?(\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    const answer = {
      id: 'b0000000-0000-4000-8000-000000000001',
      kind: 'answer',
      code: 'answer.ready',
      params: {},
      chat: { id: 'c0000000-0000-4000-8000-000000000001', title: 'Report', titleHidden: false, system: null },
      messageId: 'd0000000-0000-4000-8000-000000000001',
      createdAt: '2026-12-22T08:00:00.000Z',
      read: false,
    };
    const body = path.endsWith('/counters')
      ? { answers: 1, system: 1 }
      : path === '/api/notifications'
        ? { notifications: [answer], nextCursor: null }
        : { counters: { answers: 0, system: 0 } };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  // Роли и категории (5.3): роли коробки и одна своя, категория с подкатегорией; правки сервер принимает, списки те же.
  await context.route(/\/api\/(system\/roles|categories)(\/.*)?(\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (method === 'DELETE') return route.fulfill({ status: 204 });
    const rights = { createCategories: false, assignCategories: false, grantAccess: false, securityNotices: false };
    const role = { id: 'e0000000-0000-4000-8000-000000000003', builtin: null, name: 'Sales', people: 0, rights, upload: ['file'], categoryIds: [], uploadCategoryIds: [] };
    const roles = [
      { ...role, id: 'e0000000-0000-4000-8000-000000000001', builtin: 'master', people: 1 },
      { ...role, id: 'e0000000-0000-4000-8000-000000000002', builtin: 'user' },
      role,
    ];
    const category = { id: 'f0000000-0000-4000-8000-000000000001', name: 'Reports', parentId: null as string | null, visibility: null, own: true, canAssign: true, canCreateSub: true, canEdit: true };
    const categories = [category, { ...category, id: 'f0000000-0000-4000-8000-000000000002', name: 'Weekly', parentId: category.id }];
    const list = path.endsWith('/people') ? [] : path.startsWith('/api/categories') ? categories : roles;
    const body = method === 'GET' ? { items: list } : path.startsWith('/api/categories') ? category : role;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  // Вещи и файлы (5.7): …01 — свой файл с выданным доступом, …02 — закрытая вещь, видная названием, …03 — скрытая.
  await context.route(/\/api\/(things|files)\/[^/]+(\/.*)?(\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const json = (status: number, body: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (method === 'DELETE') return route.fulfill({ status: 204 });
    if (path.endsWith('/content')) return route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'Content-Disposition': 'attachment' }, body: 'x' });
    const person = { id: 'b1000000-0000-4000-8000-000000000001', email: 'anna@example.com' };
    if (path.endsWith('/access')) return json(200, { items: [{ person, grantedAt: '2026-12-22T08:00:00.000Z', grantedBy: null, byRequest: true }] });
    const id = path.split('/')[3] ?? '';
    const thing = { id, kind: 'file', title: 'Plan.pdf' };
    if (path.endsWith('/access-requests')) return json(201, { request: { id: person.id, thing, requester: person, state: 'open', createdAt: '2026-12-22T08:00:00.000Z', decidedAt: null, decidedBy: null } });
    if (id.endsWith('2')) return json(403, { error: 'forbidden', thing, request: null });
    if (id.endsWith('3')) return json(404, { error: 'not-found' });
    const common = { id, authorId: person.id, createdAt: '2026-12-22T08:00:00.000Z' };
    return json(200, path.startsWith('/api/files/') ? { ...common, name: 'Plan.pdf', sizeBytes: 2048, mime: 'application/pdf', state: 'ready', chatId: null } : { ...common, ...thing });
  });
  // База знаний и читалка (5.12): открытый документ …01, закрытая вещь …02 и ещё одна страница.
  await context.route(/\/api\/(base|types|system\/types\/document\/subtypes)(\/.*)?(\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    // Подтипы (5.13): пустые названия сервер не принимает, прежние — принимает.
    if (path.startsWith('/api/system/types/')) {
      const { names } = route.request().postDataJSON() as { names: { en: string; uk: string } };
      const ok = names.en !== '' && names.uk !== '';
      return route.fulfill({ status: ok ? 200 : 400, contentType: 'application/json', body: JSON.stringify(ok ? { code: 'regulation', names, builtin: true } : { error: 'bad-name', field: 'en' }) });
    }
    const item = {
      access: true, id: 'a1000000-0000-4000-8000-000000000001', kind: 'file', type: 'document', subtype: 'regulation', title: 'Plan.pdf', author: { id: 'b1000000-0000-4000-8000-000000000001', email: 'anna@example.com' },
      createdAt: '2026-12-22T08:00:00.000Z', categoryIds: ['f0000000-0000-4000-8000-000000000001'], visibility: 'hidden', file: { mime: 'application/pdf', sizeBytes: 2048, source: 'base-upload' }, match: null, snippet: null,
    };
    const closed = { access: false, id: 'a1000000-0000-4000-8000-000000000002', kind: 'file', type: 'document', subtype: null, title: 'Salaries.pdf' };
    const body = path === '/api/types'
      ? { items: [{ code: 'document', subtypes: [{ code: 'regulation', names: { en: 'Regulation', uk: 'Регламент' }, builtin: true }] }] }
      : path.endsWith('/text') ? { state: 'ready', text: 'Text' }
      : path === '/api/base' ? { items: [item, closed], next: new URL(route.request().url()).searchParams.has('cursor') ? null : 'n', personal: 'ok' }
      : { ...item, chatId: null };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  // Скиллы на полке (6.56): …01 — свой, …02 — закрытый, виден названием, …03 — удалён или скрыт; и ещё одна страница.
  let unmarked = false;
  await context.route(/\/api\/skills(\/.*)?(\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const json = (status: number, body: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const id = url.pathname.split('/')[3] ?? '';
    const own = {
      id: 'c1000000-0000-4000-8000-000000000001', kind: 'skill', title: 'Weekly report', author: { id: 'p-master', email: 'master@example.com' }, mine: true, canEdit: true,
      visibility: 'hidden', categoryIds: ['f0000000-0000-4000-8000-000000000001'], updatedAt: '2026-12-22T08:00:00.000Z',
    };
    const full = { ...own, text: 'Be brief.', revision: 1, whenToUse: null, always: false, words: 2, willFit: true };
    // «Всегда» для себя (6.57): одна своя отметка в настройках.
    // Убранной нет только в следующем ответе: дальше обход начинает с начала, и отметка снова на месте.
    if (id === 'always') {
      const gone = unmarked;
      unmarked = method === 'DELETE';
      if (unmarked) return route.fulfill({ status: 204 });
      return json(200, { items: gone ? [] : [{ key: own.id, id: own.id, title: own.title, state: 'on', words: 2 }], words: gone ? 0 : 2 });
    }
    if (url.pathname.endsWith('/always')) return route.fulfill({ status: 204 });
    if (id === '') {
      if (method === 'POST') return json(201, full);
      return json(200, { items: [own], next: url.searchParams.has('cursor') ? null : 'n' });
    }
    if (id.endsWith('2')) return json(403, { error: 'forbidden', thing: { id, kind: 'skill', title: 'Contracts' }, request: null });
    if (id.endsWith('3')) return json(404, { error: 'not-found' });
    return json(200, method === 'PATCH' ? { ...full, revision: 2 } : full);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  tracedOf(page);
  page.on('pageerror', (e) => errors.push(e.message));
  // Файл открывается в новой вкладке; копить их незачем.
  page.on('popup', (p) => void p.close().catch(() => undefined));
  return page;
}

/** Сколько страниц обходят очередь сразу: одной на все экраны не хватает времени проверки. */
const WORKERS = 2;

async function crawl(role: string, seed: Seed): Promise<{ dead: string[]; clicked: number }> {
  const errors: string[] = [];
  const dead: string[] = [];
  let clicked = 0;
  // Состояние = адрес + набор видимых элементов. Глубже идём, только если клик открыл новые элементы (меню, строка «Повернути»).
  const seen = new Set<string>();
  const queued = new Set<string>(START);
  const queue: { url: string; path: string[] }[] = START.map((url) => ({ url, path: [] }));

  const visit = async (page: Page, item: { url: string; path: string[] }): Promise<void> => {
    await open(page, role, seed, item.url, item.path);
    const list = await controls(page);
    const keys = new Set(list.map((c) => kind(c.key)));
    const stateKey = `${item.url}|${[...keys].sort().join(',')}`;
    if (seen.has(stateKey)) return;
    seen.add(stateKey);
    if (process.env['CRAWL_LOG']) console.error(`[crawl] ${role}/${seed} ${item.url} ${item.path.join('>')} · ${list.length} элементов · очередь ${queue.length}`);
    for (const c of list) {
      await open(page, role, seed, item.url, item.path);
      const before = await snapshot(page);
      clicked++;
      try {
        await clickByKey(page, c.key);
      } catch (err) {
        dead.push(`${role}/${seed} ${item.url} [${item.path.join(' > ')}]: «${c.label}» не нажимается: ${String(err).split('\n')[0]}`);
        continue;
      }
      const after = await settled(page, before);
      const newUrl = new URL(page.url()).pathname;
      if (after === before) {
        dead.push(`${role}/${seed} ${item.url} [${item.path.join(' > ')}]: «${c.label}» (${c.key})`);
      } else if (newUrl !== item.url) {
        if (!queued.has(newUrl)) {
          queued.add(newUrl);
          queue.push({ url: newUrl, path: [] });
        }
      } else if (item.path.length < 2) {
        const revealed = (await controls(page)).some((x) => !keys.has(kind(x.key)));
        const pathKey = `${item.url}|${[...item.path, c.key.replace(/@\d+$/, '')].join('>')}`;
        // Центр уведомлений (4.2) на всех экранах один и тот же: кнопка нажата на каждом, изнутри он обойдён один раз.
        const samePanel = c.key === 'nav-notifications' && item.url !== START[0];
        if (revealed && !samePanel && !queued.has(pathKey)) {
          queued.add(pathKey);
          queue.push({ url: item.url, path: [...item.path, c.key] });
        }
      }
    }
  };
  let busy = 0;
  const work = async (): Promise<void> => {
    const page = await crawlPage(errors);
    // Очередь пуста, но второй работник ещё жмёт: он может добавить новые экраны.
    while (queue.length > 0 || busy > 0) {
      const item = queue.shift();
      if (item === undefined) {
        await page.waitForTimeout(50);
        continue;
      }
      busy++;
      try {
        await visit(page, item);
      } finally {
        busy--;
      }
    }
    await page.context().close();
  };
  await Promise.all(Array.from({ length: WORKERS }, work));
  expect(errors, 'ошибки в консоли страницы').toEqual([]);
  return { dead, clicked };
}

describe('обход элементов управления (карточка 1.5)', () => {
  it.each([
    ['master', 'fresh'],
    ['master', 'full'],
    ['employee', 'fresh'],
  ] as const)('%s, плитки %s: мёртвых элементов нет', async (role, seed) => {
    const { dead, clicked } = await crawl(role, seed);
    expect(clicked).toBeGreaterThan(20);
    expect(dead).toEqual([]);
  }, 600_000);
});

describe('телефон (Э99, Т04.31, карточка 1.7)', () => {
  it('без горизонтальной прокрутки, нижняя полоса из четырёх пунктов 44×44, «Закреплённое» открывает список', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:phone', url: base }]);
      const page = await context.newPage();
      const traced = trace(page);
      for (const url of START) {
        await explained(page, traced, url, 'открытие страницы', async () => {
          await page.goto(base + url);
          await page.waitForSelector('main');
        });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, url).toBeLessThanOrEqual(1);
        expect(await page.getByTestId('corridor').isVisible(), url).toBe(false);
        for (const id of ['mobile-nav-home', 'mobile-nav-pinned', 'mobile-nav-search', 'mobile-nav-notifications']) {
          const box = await page.getByTestId(id).boundingBox();
          expect(box && Math.min(box.width, box.height), `${url} ${id}`).toBeGreaterThanOrEqual(44);
        }
      }
      await page.goto(`${base}/home`);
      await page.getByTestId('mobile-nav-pinned').tap();
      await page.getByTestId('mobile-pinned-sheet').waitFor();
      await page.getByTestId('mobile-pinned-close').tap();
      expect(await page.getByTestId('mobile-pinned-sheet').count()).toBe(0);
      await page.getByTestId('mobile-nav-search').tap();
      await page.getByTestId('screen-knowledge').waitFor();

      // «Настройки» достижимы с телефона, как с компьютера: из листа «Закреплённое» и из кабинета (зона «Настройки»).
      await page.goto(`${base}/home`);
      await page.getByTestId('mobile-nav-pinned').tap();
      await page.getByTestId('mobile-settings').tap();
      await page.getByTestId('cabinet-settings-page').waitFor();
      expect(await page.getByTestId('mobile-pinned-sheet').count()).toBe(0);
      await page.goto(`${base}/home`);
      await page.getByTestId('tile-cabinet').tap();
      await page.getByTestId('cabinet-settings').tap();
      await page.getByTestId('cabinet-settings-page').waitFor();
    } finally {
      await context.close();
    }
  }, 120_000);

  it('планшет 768×1024: без горизонтальной прокрутки, коридор слева, полосы снизу нет, кнопки не мельче 44 по высоте', async () => {
    const context = await browser.newContext({ viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true });
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:tablet', url: base }]);
      const page = await context.newPage();
      const traced = trace(page);
      for (const url of START) {
        await explained(page, traced, url, 'открытие страницы', async () => {
          await page.goto(base + url);
          await page.waitForSelector('main');
        });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, url).toBeLessThanOrEqual(1);
        expect(await page.getByTestId('corridor').isVisible(), url).toBe(true);
        expect(await page.getByTestId('mobile-nav').isVisible(), url).toBe(false);
        const small = await page.evaluate(() =>
          [...document.querySelectorAll('main button')]
            .filter((el) => (el as HTMLElement).offsetParent !== null)
            .filter((el) => el.getBoundingClientRect().height < 44)
            .map((el) => el.getAttribute('data-testid') ?? el.textContent),
        );
        expect(small, url).toEqual([]);
      }
    } finally {
      await context.close();
    }
  }, 120_000);
});

describe('версия в разделе «Система» (Т01.18, карточка 1.11)', () => {
  it('Мастер видит полный хеш в «Системе»; у сотрудника его нет ни на одной странице', async () => {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master', url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/system`);
      expect(await page.getByTestId('system-version').innerText()).toContain(SHA);
    } finally {
      await context.close();
    }
    const other = await browser.newContext();
    try {
      await other.addCookies([{ name: 'system-stub-user', value: 'employee:t0118', url: base }]);
      const page = await other.newPage();
      for (const path of ['/home', '/cabinet', '/cabinet/settings', '/system']) {
        await page.goto(base + path);
        await page.getByTestId('home').or(page.locator('main')).first().waitFor();
        expect(await page.getByTestId('system-version').count(), path).toBe(0);
        expect(await page.content(), path).not.toContain(SHA);
      }
    } finally {
      await other.close();
    }
  }, 60_000);
});

describe('права и сбои в интерфейсе (карточка 1.5)', () => {
  it('Т04.11: у сотрудника нет плитки «Система», а адрес /system уводит на главный экран', async () => {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'employee:t0411', url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/home`);
      await page.getByTestId('home').waitFor();
      expect(await page.getByTestId('tile-system').count()).toBe(0);
      await page.goto(`${base}/system`);
      await page.getByTestId('home').waitFor();
      expect(new URL(page.url()).pathname).toBe('/home');
      expect(await page.getByTestId('system-section').count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it('сервер не принял порядок плиток: видно сообщение, плитка на месте, строки «Вернуть» нет', async () => {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'employee:savefail', url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/home/tiles`);
      await page.getByTestId('tiles-add-desk').click();
      await page.goto(`${base}/home`);
      await page.getByTestId('tile-pinned-desk').waitFor();
      await page.route('**/api/tiles', (route) =>
        route.request().method() === 'PUT' ? route.fulfill({ status: 500, body: '{"error":"internal"}' }) : route.continue(),
      );
      await page.getByTestId('unpin-desk').click();
      await page.getByTestId('save-error').waitFor();
      expect(await page.getByTestId('tile-pinned-desk').count()).toBe(1);
      expect(await page.getByTestId('unpinned-row').count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);
});

describe('язык на всех экранах (Т04.21)', () => {
  it('в английском нет кириллицы, в украинском она есть и текст другой; ключей словаря в сыром виде нет', async () => {
    const context = await browser.newContext();
    await context.addCookies([{ name: 'system-stub-user', value: 'master:lang-check', url: base }]);
    const page = await context.newPage();
    const texts: Record<string, string> = {};
    for (const lang of ['en', 'uk'] as const) {
      await page.goto(`${base}/home`);
      await page.getByTestId(`lang-${lang}`).click();
      await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe(lang);
      for (const url of START) {
        await page.goto(base + url);
        await page.waitForSelector('main');
        expect(await page.evaluate(() => document.documentElement.lang), url).toBe(lang);
        const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
        if (lang === 'en') expect(text, url).not.toMatch(/[А-Яа-яЁёІіЇїЄєҐґ]/);
        else {
          expect(text, url).toMatch(/[А-Яа-яЁёІіЇїЄєҐґ]/);
          expect(text, url).not.toBe(texts[url]);
        }
        expect(text, url).not.toMatch(/(^|\s)[a-z][a-z0-9_]*(\.[a-z0-9_]+)+(\s|$)/i);
        texts[url] = text;
      }
    }
    await context.close();
  }, 120_000);
});
