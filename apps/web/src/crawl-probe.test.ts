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
import { chromium, type Browser, type Page, type Request } from '@playwright/test';
import { build } from 'vite';
import type { LlmConnections, PersonalKeys } from '@system/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const START = ['/home', '/home/tiles', '/cabinet', '/cabinet/desk', '/cabinet/comp', '/cabinet/shelf', '/cabinet/settings', '/cabinet/settings/models', '/system', '/system/appearance'];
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

/** События сервера и браузера с временем: только пути на 127.0.0.1 и номера соединений. */
const srv: string[] = [];
const trail = new WeakMap<Page, string[]>();
const note = (to: string[], line: string): void => void to.push(`${Date.now()} ${line}`);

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
  let sockets = 0;
  const ids = new WeakMap<object, number>();
  server.on('connection', (k) => {
    const id = ++sockets;
    ids.set(k, id);
    note(srv, `соединение ${id} открыто`);
    k.on('close', (bad: boolean) => note(srv, `соединение ${id} закрыто, ошибка=${bad}, отдано=${k.bytesWritten}`));
    k.on('error', (e) => note(srv, `соединение ${id}: ${e.message}`));
  });
  server.on('clientError', (e) => note(srv, `clientError ${e.message}`));
  server.on('request', (q, r) => {
    const id = ids.get(q.socket);
    note(srv, `${id} запрос ${q.method} ${q.url} вид=${String(q.headers['sec-fetch-dest'] ?? '')}`);
    r.on('close', () => note(srv, `${id} ответ ${q.url} ${r.statusCode}, дописан=${r.writableFinished}`));
  });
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
      .map(({ el, i }) => ({
        key: el.getAttribute('data-testid') ?? `#${i}:${(el.textContent ?? '').trim()}`,
        label: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(),
      })),
  );
}

/** Вид элемента без конкретной плитки: «tile-menu-desk» и «tile-menu-comp» — один вид. Так обход не перебирает все сочетания плиток. */
const kind = (key: string): string =>
  key.startsWith('#')
    ? key.slice(key.indexOf(':'))
    : key.replace(/-(cabinet|knowledge|system|desk|comp|shelf|project|agent|process)$/, '-*');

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
  const log = trail.get(page) ?? [];
  const from = Date.now();
  const mark = log.length;
  await page.goto(base + url);
  try {
    await page.waitForSelector('main');
  } catch (err) {
    const root = await page.locator('#root').innerHTML().catch(String);
    const sw = await page
      .evaluate(async () => {
        const reg = await navigator.serviceWorker?.getRegistration();
        const keys = await caches.keys();
        const src = document.querySelector('script[src]')?.getAttribute('src') ?? '';
        const again = await fetch(src).then(async (x) => `${x.status} ${(await x.text()).length}`, String);
        return JSON.stringify({ controller: navigator.serviceWorker?.controller?.state ?? null, active: reg?.active?.state, waiting: reg?.waiting?.state, installing: reg?.installing?.state, keys, src, again, ready: document.readyState });
      })
      .catch(String);
    const lines = [
      `ПРОБА: ${process.version}, Chrome ${browser.version()}, проход ${userSeq}, ${role}/${seed} ${url} [${path.join(' > ')}] -> ${new URL(page.url()).pathname}, прошло ${Date.now() - from} мс, начало ${from}`,
      `root: ${root.slice(0, 300)}`,
      `sw: ${sw}`,
      'браузер до перехода:',
      ...log.slice(Math.max(0, mark - 25), mark),
      'браузер после перехода:',
      ...log.slice(mark),
      'сервер:',
      ...srv.filter((l) => Number(l.split(' ')[0]) >= from - 6_000).slice(-120),
    ];
    throw new Error(lines.join('\n'), { cause: err });
  }
  for (const key of path) {
    await clickByKey(page, key);
    await quiet(page);
  }
}

async function clickByKey(page: Page, key: string): Promise<void> {
  if (key.startsWith('#')) {
    const idx = Number(key.slice(1, key.indexOf(':')));
    await page.locator(CLICKABLE).nth(idx).click();
  } else {
    await page.getByTestId(key).first().click();
  }
  await page.waitForTimeout(20);
}

const inFlight = new WeakMap<Page, Set<Request>>();

/** Клик на пути к проверяемому элементу сработал: запросов в пути нет. Иначе снимок «до» видит экран без строки «Повернути», и её кнопка кажется мёртвой. */
async function quiet(page: Page): Promise<void> {
  const until = Date.now() + SETTLE_MS;
  for (let calm = 0; calm < 3 && Date.now() < until; ) {
    calm = (inFlight.get(page)?.size ?? 0) === 0 ? calm + 1 : 0;
    // Ждать в самой странице: под нагрузкой ей нужно время, чтобы разобрать ответ и послать следующий запрос.
    await page.evaluate(() => new Promise<void>((r) => window.setTimeout(() => window.setTimeout(r, 10), 10))).catch(() => undefined);
  }
}

async function crawl(role: string, seed: Seed, serviceWorkers: 'allow' | 'block'): Promise<{ dead: string[]; clicked: number }> {
  const context = await browser.newContext({ serviceWorkers });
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
  const page = await context.newPage();
  const log: string[] = [];
  trail.set(page, log);
  context.on('serviceworker', () => note(log, 'service worker запущен'));
  const short = (u: string): string => (u.startsWith(base) ? u.slice(base.length) : 'чужой адрес');
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', (e) => note(log, `запрос ${e.requestId} ${e.type} ${short(e.request.url)} от ${e.initiator.type}`));
  cdp.on('Network.requestServedFromCache', (e) => note(log, `из памяти ${e.requestId}`));
  cdp.on('Network.responseReceived', (e) => note(log, `ответ ${e.requestId} ${e.response.status} sw=${e.response.fromServiceWorker} диск=${e.response.fromDiskCache} соединение=${e.response.connectionId}`));
  cdp.on('Network.loadingFinished', (e) => note(log, `готов ${e.requestId} ${e.encodedDataLength}`));
  cdp.on('Network.loadingFailed', (e) => note(log, `СБОЙ ${e.requestId} ${e.type} ${e.errorText} снят=${e.canceled} причина=${e.blockedReason ?? ''}`));
  page.on('framenavigated', (f) => note(log, `переход ${short(f.url())}`));
  page.on('console', (m) => note(log, `консоль ${m.type()} ${m.text().slice(0, 200)}`));
  page.setDefaultTimeout(5_000);
  const going = new Set<Request>();
  inFlight.set(page, going);
  page.on('request', (r) => going.add(r));
  page.on('requestfinished', (r) => going.delete(r));
  page.on('requestfailed', (r) => going.delete(r));
  // О запросах, оборванных переходом на другой адрес, Playwright не сообщает: без очистки один такой «в пути» навсегда, и каждый quiet() ждёт до предела.
  let leaving = false;
  page.on('request', (r) => (leaving ||= r.isNavigationRequest() && r.frame() === page.mainFrame()));
  page.on('framenavigated', (f) => {
    if (f !== page.mainFrame() || !leaving) return;
    leaving = false;
    going.clear();
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const dead: string[] = [];
  let clicked = 0;
  // Состояние = адрес + набор видимых элементов. Глубже идём, только если клик открыл новые элементы (меню, строка «Повернути»).
  const seen = new Set<string>();
  const queued = new Set<string>(START);
  const queue: { url: string; path: string[] }[] = START.map((url) => ({ url, path: [] }));

  for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
    await open(page, role, seed, item.url, item.path);
    const list = await controls(page);
    const keys = new Set(list.map((c) => kind(c.key)));
    const stateKey = `${item.url}|${[...keys].sort().join(',')}`;
    if (seen.has(stateKey)) continue;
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
        const pathKey = `${item.url}|${[...item.path, c.key].join('>')}`;
        // Центр уведомлений (4.2) на всех экранах один и тот же: кнопка нажата на каждом, изнутри он обойдён один раз.
        const samePanel = c.key === 'nav-notifications' && item.url !== START[0];
        if (revealed && !samePanel && !queued.has(pathKey)) {
          queued.add(pathKey);
          queue.push({ url: item.url, path: [...item.path, c.key] });
        }
      }
    }
  }
  await context.close();
  expect(errors, 'ошибки в консоли страницы').toEqual([]);
  return { dead, clicked };
}

/** ПРОБА к карточке #347, не для слияния: тот же обход с записью, рядом — с service worker и без него. */
describe('проба #347', () => {
  it.concurrent.each(['allow', 'block'] as const)('обход master/full, service worker: %s', async (mode) => {
    const { dead, clicked } = await crawl('master', 'full', mode);
    expect(clicked).toBeGreaterThan(20);
    expect(dead).toEqual([]);
  }, 600_000);
});
