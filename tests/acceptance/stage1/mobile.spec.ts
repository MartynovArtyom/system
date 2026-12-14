import { devices, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled, loginAsMaster } from './support/install';
import { CABINET, CABINET_COMP, CABINET_SETTINGS, HOME, LOGIN, SYSTEM, SYSTEM_PEOPLE } from './support/paths';
import { signInAsMaster } from './support/session';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0: строки Т04.31 и Н.02 (часть PWA) карточки 1.7 «Телефон и планшет» (#33), экран Э99.
// Поручение тимлида — #28, комментарий 7657472834.
// Т04.31 (готово, когда): «Каждое действие браузерной версии, кроме работы с компьютером, выполняется с телефона».
// На этапе 1 это действия экранов входа, главного экрана, кабинета и «Системы»; тест проходит их на телефоне.
// Э99: коридор на телефоне — нижняя полоса из 4 пунктов (Домой, Закреплённое, Поиск, Уведомления), касания 44×44,
// без горизонтальной прокрутки; «Комп» — внутри кабинета.
// Н.02 (часть PWA): Система ставится на телефон и планшет как приложение без магазина — манифест и service worker.
// Программа для Windows — этап 14, здесь не проверяется.
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 1.7.

const path = (page: Page) => new URL(page.url()).pathname;
/** Контекст браузера как на устройстве (размер экрана, касания, мобильный режим) с адресом Системы. */
async function deviceContext(browser: Browser, name: 'Pixel 7' | 'iPad Mini'): Promise<BrowserContext> {
  const { defaultBrowserType: _ignored, ...options } = devices[name];
  void _ignored;
  return browser.newContext({ ...options, baseURL: baseUrl() });
}

const NAV = ['mobile-nav-home', 'mobile-nav-pinned', 'mobile-nav-search', 'mobile-nav-notifications'];

async function expectFits(page: Page, where: string): Promise<void> {
  await page.waitForLoadState('networkidle');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${where}: страница шире экрана, есть горизонтальная прокрутка`).toBeLessThanOrEqual(1);
}

async function expectBottomNav(page: Page, where: string): Promise<void> {
  const nav = page.getByTestId('mobile-nav');
  await expect(nav, `${where}: нет нижней полосы коридора`).toBeVisible();
  const viewport = page.viewportSize()!;
  const box = (await nav.boundingBox())!;
  expect(box.y + box.height, `${where}: полоса коридора не прижата к низу экрана`).toBeGreaterThanOrEqual(viewport.height - 2);
  for (const id of NAV) {
    const item = nav.getByTestId(id);
    await expect(item, `${where}: в нижней полосе нет пункта ${id}`).toBeVisible();
    const b = (await item.boundingBox())!;
    expect(Math.min(b.width, b.height), `${where}: пункт ${id} меньше 44×44`).toBeGreaterThanOrEqual(44);
  }
  await expect(nav.getByTestId('mobile-nav-comp'), `${where}: «Комп» в нижней полосе, а должен быть внутри кабинета`).toHaveCount(0);
}

test('Т04.31: на телефоне и планшете вход, главный экран, кабинет и «Система» работают так же, как в браузере', async ({ browser }) => {
  const context = await deviceContext(browser, 'Pixel 7');
  const page = await context.newPage();
  try {
    // Вход с телефона по почте и паролю.
    // Вход Мастера — через помощник: доля читателя против восстановления в соседнем процессе (оно гасит
    // все сессии Мастера и меняет пароль) и перебор действующего и ожидаемого пароля.
    await ensureInstalled(browser);
    await page.goto(LOGIN);
    await expectFits(page, 'вход');
    await loginAsMaster(page, browser);
    await page.goto(HOME);
    await expectFits(page, 'главный экран');
    await expectBottomNav(page, 'главный экран');

    // Плитки главного экрана в одну колонку: каждая не уже половины экрана.
    const width = page.viewportSize()!.width;
    for (const id of ['tile-cabinet', 'tile-knowledge', 'tile-system']) {
      const box = (await page.getByTestId(id).first().boundingBox())!;
      expect(box.width, `плитка ${id} не в одну колонку`).toBeGreaterThan(width / 2);
    }

    // Домой → Мой кабинет → Комп; настройки кабинета.
    await page.getByTestId('tile-cabinet').first().tap();
    await expect
      .poll(() => path(page), {
        message: 'плитка «Мой кабинет» не открыла кабинет',
      })
      .toBe(CABINET);
    await expectFits(page, 'кабинет');
    await expectBottomNav(page, 'кабинет');
    await page.getByTestId('cabinet-comp').tap();
    await expect.poll(() => path(page), { message: 'комп не открылся из кабинета' }).toBe(CABINET_COMP);
    await expectFits(page, 'комп');
    await page.goto(CABINET);
    await page.getByTestId('cabinet-settings').tap();
    await expect.poll(() => path(page), { message: 'настройки кабинета не открылись' }).toBe(CABINET_SETTINGS);
    await expectFits(page, 'настройки кабинета');

    // «Домой» в нижней полосе возвращает на главный экран.
    await page.getByTestId('mobile-nav').getByTestId('mobile-nav-home').tap();
    await expect.poll(() => path(page), { message: '«Домой» не вернул на главный экран' }).toBe(HOME);

    // «Система» и её комната «Люди».
    await page.getByTestId('tile-system').first().tap();
    await expect.poll(() => path(page), { message: 'плитка «Система» не открыла раздел' }).toBe(SYSTEM);
    await expectFits(page, '«Система»');
    await expectBottomNav(page, '«Система»');
    await page.getByTestId('system-room-people').tap();
    await expect.poll(() => path(page), { message: 'комната «Люди» не открылась' }).toBe(SYSTEM_PEOPLE);
    await expectFits(page, '«Люди»');
  } finally {
    await context.close();
  }

  // Планшет: те же экраны открываются и помещаются по ширине.
  const tablet = await deviceContext(browser, 'iPad Mini');
  try {
    const tab = await tablet.newPage();
    await signInAsMaster(tab, browser);
    for (const screen of [HOME, CABINET, CABINET_SETTINGS, SYSTEM, SYSTEM_PEOPLE]) {
      await tab.goto(screen);
      await expect.poll(() => path(tab), { message: `${screen} не открылся на планшете` }).toBe(screen);
      await expectFits(tab, `планшет ${screen}`);
    }
  } finally {
    await tablet.close();
  }
});

test('Н.02: на телефоне и планшете Система ставится как приложение (PWA): манифест и service worker', async ({ browser, page, request }) => {
  await ensureInstalled(browser);
  await page.goto(LOGIN);
  const href = await page
    .locator('link[rel="manifest"]')
    .getAttribute('href', { timeout: 5_000 })
    .catch(() => null);
  expect(href, 'на странице нет <link rel="manifest">').toBeTruthy();
  const manifestUrl = new URL(href!, page.url()).toString();
  const res = await request.get(manifestUrl);
  expect(res.status(), 'манифест не отдаётся').toBe(200);
  const manifest = (await res.json()) as {
    name?: string;
    short_name?: string;
    start_url?: string;
    display?: string;
    icons?: { src: string; sizes?: string; type?: string }[];
  };
  expect(manifest.name || manifest.short_name, 'в манифесте нет имени').toBeTruthy();
  expect(manifest.start_url, 'в манифесте нет start_url').toBeTruthy();
  expect(['standalone', 'fullscreen', 'minimal-ui'], `display в манифесте: ${manifest.display}`).toContain(manifest.display);
  for (const size of ['192x192', '512x512']) {
    const icon = (manifest.icons ?? []).find((i) => (i.sizes ?? '').split(/\s+/).includes(size));
    expect(icon, `в манифесте нет значка ${size}`).toBeTruthy();
    const got = await request.get(new URL(icon!.src, manifestUrl).toString());
    expect(got.status(), `значок ${size} не отдаётся`).toBe(200);
  }
  // Service worker: регистрируется и становится активным (адрес теста — 127.0.0.1, это безопасный контекст).
  const active = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return 'нет serviceWorker';
    const timeout = new Promise<string>((resolve) => setTimeout(() => resolve('не активен за 10 с'), 10_000));
    const ready = navigator.serviceWorker.ready.then((r) => (r.active ? 'ok' : 'нет активного'));
    return Promise.race([ready, timeout]);
  });
  expect(active, 'service worker не работает').toBe('ok');
});
