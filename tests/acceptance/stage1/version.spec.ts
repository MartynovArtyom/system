import type { APIRequestContext } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, readState } from './support/install';
import { masterPage, signInAsInvitedUser } from './support/people';
import { CABINET, CABINET_SETTINGS, HOME, LOGIN, SYSTEM } from './support/paths';
import { signInAsMaster } from './support/session';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0: приёмочные тесты карточки 1.11 «Версия Системы в настройках и страница «/»» (#52).
// Строка ТЗ: Т01.18 (часть «версия видна в настройках Системы, по праву»).
// Версия в разделе «Система» (Э80) — элемент data-testid="system-version" с полным хешем работающей сборки;
// он должен совпадать с полем version открытого /health. Человек без права раздела «Система» версии
// в интерфейсе не видит. Адрес «/»: вошедшего — на /home, не вошедшего — на /login, свежую установку — на /install
// (куда вёл «/» до установки, записывает помощник установки, support/install.ts).
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 1.11.

const FULL_SHA = /[0-9a-f]{64}|[0-9a-f]{40}/;

async function healthVersion(request: APIRequestContext): Promise<string> {
  const response = await request.get(`${baseUrl()}/health`, { maxRedirects: 0 });
  expect(response.status(), 'статус ответа /health').toBe(200);
  const version = ((await response.json()) as { version?: unknown }).version;
  expect(typeof version === 'string' && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(version.toLowerCase()), `в /health нет полного хеша: ${String(version)}`).toBe(true);
  return (version as string).toLowerCase();
}

test('Т01.18: в разделе «Система» Мастер видит полный хеш работающей версии, равный /health', async ({ browser, page, request }) => {
  const sha = await healthVersion(request);
  const expected = (process.env.EXPECTED_SHA ?? '').trim().toLowerCase();
  if (expected) expect(sha, '/health отдаёт не ту версию, что собрана').toBe(expected);

  await signInAsMaster(page, browser);
  await page.goto(SYSTEM);
  const shown = page.getByTestId('system-version');
  await expect(shown, 'в разделе «Система» нет версии').toBeVisible();
  const text = (await shown.innerText()).toLowerCase();
  const found = text.match(FULL_SHA);
  expect(found, `в версии нет полного хеша: «${text.slice(0, 120)}»`).not.toBeNull();
  expect(found![0], 'в разделе «Система» другая версия, не та, что отдаёт /health').toBe(sha);
});

test('Т01.18: человек без права раздела «Система» версию в интерфейсе не видит', async ({ browser, page, request }) => {
  const sha = await healthVersion(request);
  await signInAsInvitedUser(page, browser);
  // «/» тоже: открытая страница версии этапа 0 убирается, вошедшего «/» ведёт на главный экран.
  for (const path of ['/', HOME, CABINET, CABINET_SETTINGS, SYSTEM]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('system-version'), `${path}: человек без права видит версию`).toHaveCount(0);
    expect((await page.content()).toLowerCase(), `${path}: на странице есть хеш версии`).not.toContain(sha);
  }
});

test('Т01.18: адрес «/» ведёт вошедшего на главный экран, не вошедшего на вход, свежую установку на установщик', async ({ browser }) => {
  // Не вошедший (установка уже прошла): «/» → /login, версии на экране нет.
  const anon = await browser.newContext({ baseURL: baseUrl() });
  try {
    const page = await anon.newPage();
    await page.goto('/');
    await expect.poll(() => new URL(page.url()).pathname, { message: 'не вошедшего «/» не привёл на вход' }).toBe(LOGIN);
  } finally {
    await anon.close();
  }

  // Вошедший: «/» → /home.
  const master = await masterPage(browser);
  try {
    await master.page.goto('/');
    await expect.poll(() => new URL(master.page.url()).pathname, { message: 'вошедшего «/» не привёл на главный экран' }).toBe(HOME);
  } finally {
    await master.context.close();
  }

  // Свежая установка: «/» вёл на установщик (записано до установки).
  expect(readState().fresh.rootPath, 'на свежей установке «/» не вёл на установщик').toBe('/install');
});
