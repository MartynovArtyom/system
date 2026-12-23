import type { Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { SETTINGS_MODELS } from '../stage3/support/paths';
import { CABINET, CABINET_COMP, SYSTEM, SYSTEM_SERVICES } from './support/paths';
import { signInAsMaster } from './support/session';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0: строка Т01.05 карточки 1.9 (#43). Поручение тимлида — #28, комментарий 7657472834.
// Готово, когда (ТЗ): «Сразу после установки можно создать чат, проект и процесс без доустановки модулей».
// На этапе 1 чатов, проектов и процессов ещё нет (они в этапах 3 и 6), поэтому проверяется часть «без доустановки»:
// в свежей установке прогона в компе есть входы в чаты, проекты и создание процессов, в «Сторонних сервисах» —
// подключение LLM и внешних систем, и ни один из этих входов не ведёт на установку модуля. Строку целиком
// сверяет приёмщик этапа, когда механизмы появятся.
// Пометка «ждём падения» — в tests/expected-fail.json под карточками 1.9 и 3.27.

const path = (page: Page) => new URL(page.url()).pathname;
const INSTALL_MODULE = /(install|установ\S*|встанов\S*|доустанов\S*|enable)\s+(the\s+)?(module|plugin|модул\S*|плагин\S*|расширени\S*)/i;

async function expectNoModuleInstall(page: Page, where: string): Promise<void> {
  await page.waitForLoadState('networkidle');
  const text = await page.locator('body').innerText();
  expect(text.match(INSTALL_MODULE)?.[0], `${where}: просит установить модуль`).toBeUndefined();
  await expect(page.locator('[data-testid*="module-install"], [data-testid*="install-module"]'), `${where}: есть кнопка установки модуля`).toHaveCount(0);
}

test('Т01.05: в свежей установке есть входы в чаты, проекты, процессы, подключение LLM и внешних систем — без доустановки модулей', async ({
  browser,
  page,
}) => {
  await signInAsMaster(page, browser);
  for (const entry of ['comp-shared-chats', 'comp-projects', 'comp-create-process']) {
    await page.goto(CABINET);
    await page.getByTestId('cabinet-comp').click();
    await expect.poll(() => path(page), { message: 'комп не открылся' }).toBe(CABINET_COMP);
    await page.getByTestId(entry).click();
    await expect.poll(() => path(page), { message: `${entry} никуда не повёл` }).not.toBe(CABINET_COMP);
    await expectNoModuleInstall(page, entry);
  }
  for (const entry of ['services-llm', 'services-external']) {
    await page.goto(SYSTEM);
    await page.getByTestId('system-room-services').click();
    await expect.poll(() => path(page), { message: '«Сторонние сервисы» не открылись' }).toBe(SYSTEM_SERVICES);
    await page.getByTestId(entry).click();
    await expect.poll(() => path(page), { message: `${entry} никуда не повёл` }).not.toBe(SYSTEM_SERVICES);
    await expectNoModuleInstall(page, entry);
  }
});

// Часть про модели отдельно — карточка 3.27 (#259, решение тимлида 7945878196, п. 5). Тест выше ждёт ещё и внешних систем (1.9).
test('Т01.05: в «Сторонних сервисах» свежей установки есть подключение моделей, оно ведёт на «Модели» — без доустановки модулей', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(SYSTEM);
  await page.getByTestId('system-room-services').click();
  await expect.poll(() => path(page), { message: '«Сторонние сервисы» не открылись' }).toBe(SYSTEM_SERVICES);
  await page.getByTestId('services-llm').click();
  await expect.poll(() => path(page), { message: 'services-llm никуда не повёл' }).not.toBe(SYSTEM_SERVICES);
  expect(path(page), 'вход к моделям ведёт не на «Модели»').toBe(SETTINGS_MODELS);
  await expect(page.getByTestId('llm-connections'), 'на «Моделях» нет списка подключений').toBeVisible();
  await expectNoModuleInstall(page, 'services-llm');
});
