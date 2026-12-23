import { request as playwrightRequest, type APIRequestContext, type Page, type Request } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled, withLock } from '../stage1/support/install';
import { configureMail, externalEmail, invite, masterPage, newMailSettings, signInAsInvitedUser } from '../stage1/support/people';
import { CABINET, HOME, LOGIN, SYSTEM_APPEARANCE, SYSTEM_PEOPLE, SYSTEM_SERVICES } from '../stage1/support/paths';
import { listConnections } from '../stage3/support/llm';
import { SETTINGS_MODELS } from '../stage3/support/paths';
import { SYSTEM_JOURNAL } from './support/paths';
import { browserFetch, expectSessionCarried } from '../stage1/support/browser-api';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 1 (#74): Т11.03 «права проверяются внутри Системы, а не только в интерфейсе» — карточка 2.2.
// Способ (принят тимлидом, #74 7680251131 / 7680255927): адреса не задаются заранее. Тест записывает запросы,
// которые экраны «Люди», «Сторонние сервисы», «Оформление» и «Журнал» делают у Мастера (fetch/xhr к /api/…:
// чтение и изменения — «Пригласить», сохранение почтового сервиса), и повторяет их:
//  - приглашённым человеком без права на эти разделы — каждый запрос получает отказ (401/403);
//  - без входа — отказ на всё, кроме входа, установки и восстановления (и того, что сам экран входа берёт без входа).
// Запросы, которые человек без права сам делает на своих экранах (главный экран, кабинет: «кто я», плитки),
// закрытыми не считаются и из проверки человеком без права исключаются; у каждого экрана Мастера должен
// остаться хотя бы один собственный запрос чтения.
// Пометка «ждём падения» — в tests/expected-fail.json под карточкой 2.2.

type Recorded = { screen: string; method: string; path: string; body: string | null; contentType: string | undefined };

/** Пути, открытые без входа по строке: вход, установка, восстановление. */
const OPEN_PREFIXES = ['/api/auth/', '/api/install', '/api/recover'];

function isApi(req: Request): boolean {
  return ['fetch', 'xhr'].includes(req.resourceType()) && new URL(req.url()).pathname.startsWith('/api/');
}

/** Записывает успешные запросы экрана к /api/ (сам экран — action). */
async function record(page: Page, screen: string, out: Recorded[], action: () => Promise<void>): Promise<void> {
  const onDone = async (req: Request) => {
    if (!isApi(req)) return;
    const res = await req.response();
    if (!res || res.status() >= 400) return;
    const u = new URL(req.url());
    out.push({ screen, method: req.method(), path: u.pathname + u.search, body: req.postData(), contentType: req.headers()['content-type'] });
  };
  page.on('requestfinished', onDone);
  try {
    await action();
    await page.waitForLoadState('networkidle').catch(() => undefined);
  } finally {
    page.off('requestfinished', onDone);
  }
}

async function replay(ctx: APIRequestContext, r: Recorded) {
  return ctx.fetch(r.path, {
    method: r.method,
    headers: { ...(r.contentType ? { 'content-type': r.contentType } : {}), origin: baseUrl() },
    ...(r.body !== null && r.method !== 'GET' ? { data: r.body } : {}),
    maxRedirects: 0,
  });
}

function key(r: Recorded): string {
  return `${r.method} ${r.path}`;
}

test('Т11.03: прямые запросы в обход интерфейса к людям, приглашениям, настройкам установки и журналу без права отклоняются; без входа отклоняется всё, кроме входа, установки и восстановления', async ({ browser, page }) => {
  test.setTimeout(180_000);
  await ensureInstalled(browser);
  const recorded: Recorded[] = [];

  // Что экран входа сам берёт без входа — открытая часть входа.
  const anonContext = await browser.newContext({ baseURL: baseUrl() });
  const loginNeeds = new Set<string>();
  try {
    const anon = await anonContext.newPage();
    anon.on('request', (req) => {
      if (isApi(req)) loginNeeds.add(`${req.method()} ${new URL(req.url()).pathname}`);
    });
    await anon.goto(LOGIN);
    await anon.waitForLoadState('networkidle').catch(() => undefined);
  } finally {
    await anonContext.close();
  }

  // Что человек без права сам берёт на своих экранах — это ему открыто.
  await signInAsInvitedUser(page, browser);
  const ownNeeds = new Set<string>();
  const onOwn = (req: Request) => {
    if (isApi(req)) ownNeeds.add(`${req.method()} ${new URL(req.url()).pathname}`);
  };
  page.on('request', onOwn);
  // «Модели» — его личная вкладка: с 3.27 подключения читает и экран «Сторонние сервисы» (#197, 7947287451).
  for (const path of [HOME, CABINET, SETTINGS_MODELS]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle').catch(() => undefined);
  }
  page.off('request', onOwn);
  const own = (r: Recorded) => ownNeeds.has(`${r.method} ${new URL(r.path, baseUrl()).pathname}`);

  // Мастер: чтение экранов и два изменения.
  const master = await masterPage(browser);
  const masterConnections = new Set<string>();
  try {
    const m = master.page;
    for (const c of await listConnections(m)) masterConnections.add(c.id);
    for (const [screen, path] of [
      ['люди', SYSTEM_PEOPLE],
      ['сторонние сервисы', SYSTEM_SERVICES],
      ['оформление', SYSTEM_APPEARANCE],
      ['журнал', SYSTEM_JOURNAL],
    ] as const) {
      await record(m, screen, recorded, async () => {
        await m.goto(path);
      });
    }
    // Сначала почта, потом приглашение: почта Системы могла остаться направленной на приёмник процесса,
    // которого уже нет (Playwright перезапускает процесс после чужого падения), и приглашение получило бы 502. Порядок записей в recorded не проверяется (#28, 7697601273, «б»).
    await withLock('mail', async () => {
      await record(m, 'почтовый сервис', recorded, async () => {
        await configureMail(m, newMailSettings());
      });
      await record(m, 'приглашение', recorded, async () => {
        await invite(m, externalEmail('rights'));
      });
    });
  } finally {
    await master.context.close();
  }

  for (const screen of ['люди', 'сторонние сервисы', 'оформление', 'журнал']) {
    expect(
      recorded.some((r) => r.screen === screen && r.method === 'GET' && !own(r)),
      `экран «${screen}» у Мастера не берёт свои данные запросом к /api/ — нечего проверять в обход интерфейса`,
    ).toBe(true);
  }
  for (const screen of ['приглашение', 'почтовый сервис']) {
    expect(
      recorded.some((r) => r.screen === screen && r.method !== 'GET'),
      `«${screen}» у Мастера не изменило ничего запросом к /api/`,
    ).toBe(true);
  }
  // Один раз на каждый запрос (последний вариант тела).
  const unique = [...new Map(recorded.filter((r) => !OPEN_PREFIXES.some((p) => r.path.startsWith(p))).map((r) => [key(r), r])).values()];

  // Человек без права: отказ на каждый запрос, кроме открытых ему самому.
  // Запросы идут из его страницы (fetch в браузере): клиент запросов Playwright по http не шлёт cookie
  // сессии с признаком Secure, и отказ был бы просто «не вошёл», а не «нет права».
  await expectSessionCarried(page, 'человек без права', async () => {
    await page.goto(HOME);
  });
  const refusedInvited: string[] = [];
  await withLock('mail', async () => {
    for (const r of unique) {
      if (own(r)) continue;
      const res = await browserFetch(page, r.path, { method: r.method, contentType: r.contentType, body: r.body });
      if (![401, 403].includes(res.status)) refusedInvited.push(`${key(r)} → ${res.status} (${r.screen})`);
    }
  });
  expect(refusedInvited, 'человек без права получил не отказ (401/403) на прямой запрос').toEqual([]);

  // Адрес подключений открыт каждому, но отдаёт только своё и выданное (у выданного есть поле shared).
  const leaked = (await listConnections(page)).filter((c) => masterConnections.has(c.id) && !(c as { shared?: unknown }).shared);
  expect(leaked.map((c) => c.id), 'человек без права видит подключения Мастера, которых ему не выдавали').toEqual([]);

  // Без входа: отказ на всё, кроме открытого для входа.
  const anonApi = await playwrightRequest.newContext({ baseURL: baseUrl() });
  const refusedAnon: string[] = [];
  try {
    await withLock('mail', async () => {
      for (const r of unique) {
        if (loginNeeds.has(`${r.method} ${new URL(r.path, baseUrl()).pathname}`)) continue;
        const res = await replay(anonApi, r);
        if (![401, 403].includes(res.status())) refusedAnon.push(`${key(r)} → ${res.status()} (${r.screen})`);
      }
    });
  } finally {
    await anonApi.dispose();
  }
  expect(refusedAnon, 'без входа прямой запрос получил не отказ (401/403)').toEqual([]);
});
