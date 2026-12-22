import type { Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { CABINET, CABINET_COMP, CABINET_SETTINGS, CABINET_SHELF, HOME, HOME_TILES, STUB_PREFIX, SYSTEM } from './support/paths';
import { baseUrl } from './support/install';
import { signInAsInvitedUser } from './support/people';
import { signInAsMaster } from './support/session';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0, пункт 2: приёмочные тесты карточки 1.5 «Каркас интерфейса: главный экран, кабинет, раздел «Система»».
// Строки ТЗ (рев. 524): Т04.01, Т04.02, Т04.06–Т04.11, Т04.15–Т04.17, Т04.24, Т04.26–Т04.29.
// Экраны: Э10, Э11, Э20, Э80, Э95. Адреса — договор тимлида в #32; data-testid — комментарий тестировщика в #32.
// Вход настоящий: свежая установка и Мастер через установщик, вход по почте и паролю (support/session.ts).
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 1.5.

const path = (page: Page) => new URL(page.url()).pathname;

async function expectHome(page: Page): Promise<void> {
  await expect(page.getByTestId('home'), 'не открылся главный экран').toBeVisible();
  expect(path(page), 'главный экран не на своём адресе').toBe(HOME);
}

/** Страница раздела открыта: это не главный экран, видно «Домой» в коридоре. */
async function expectSection(page: Page, where: string): Promise<void> {
  await expect(page.getByTestId('nav-home'), `${where}: нет «Домой»`).toBeVisible();
  await expect(page.getByTestId('home'), `${where}: открылся главный экран вместо раздела`).toHaveCount(0);
}

async function expectStub(page: Page, where: string): Promise<void> {
  await expect.poll(() => path(page), { message: `${where}: не открылась страница-заглушка раздела` }).toMatch(new RegExp(`^${STUB_PREFIX}[^/]+$`));
  const title = page.getByTestId('stub-title');
  await expect(title, `${where}: у заглушки нет названия раздела`).toBeVisible();
  expect((await title.innerText()).trim(), `${where}: название раздела пустое`).not.toBe('');
  await expectSection(page, where);
}

test('Т04.01: после входа открывается главный экран, а не чат', async ({ browser, page }) => {
  await signInAsMaster(page, browser, { fresh: true });
  await expectHome(page);
  await expect(page.getByRole('textbox'), 'на главном экране поле ввода чата').toHaveCount(0);
});

test('Т04.02: из главного экрана открывается кабинет, в нём настройки', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(HOME);
  await page.getByTestId('tile-cabinet').click();
  await expect(page.getByTestId('cabinet'), 'плитка «Мой кабинет» не открыла кабинет').toBeVisible();
  expect(path(page)).toBe(CABINET);
  await expect(page.getByTestId('cabinet-settings'), 'в кабинете нет настроек').toBeVisible();
});

test('Т04.06: клик по каждой плитке главного экрана открывает её раздел', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(HOME);
  await expectHome(page);
  // tile-unread — отметка непрочитанного на плитке «Мой кабинет» (4.2, #247), а не плитка.
  const tiles = page.locator('[data-testid^="tile-"]:not([data-testid^="tile-menu"]):not([data-testid^="tile-remove"]):not([data-testid="tile-unread"])');
  const ids = [...new Set(await tiles.evaluateAll((els) => els.map((e) => e.getAttribute('data-testid') ?? '')))];
  expect(ids, 'на главном экране нет плиток').not.toHaveLength(0);
  expect(ids).toEqual(expect.arrayContaining(['tile-cabinet', 'tile-knowledge', 'tile-system']));

  const expected: Record<string, string> = { 'tile-cabinet': CABINET, 'tile-system': SYSTEM };
  for (const id of ids) {
    await page.goto(HOME);
    await page.getByTestId(id).first().click();
    await expect.poll(() => path(page), { message: `плитка ${id} никуда не повела` }).not.toBe(HOME);
    if (expected[id]) expect(path(page), `плитка ${id} открыла не свой раздел`).toBe(expected[id]);
    else if (path(page).startsWith(STUB_PREFIX)) await expectStub(page, `плитка ${id}`);
    await expectSection(page, `плитка ${id}`);
  }
});

test('Т04.07: на главном экране нет лент и потоков подробной информации', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(HOME);
  await expectHome(page);
  await expect(page.locator('[role="feed"], [role="log"], article, table'), 'на главном экране лента, поток или таблица').toHaveCount(0);
});

test('Т04.08: в свежей установке у нового пользователя видны плитки «Мой кабинет» и «База знаний»', async ({ browser, page }) => {
  // Новый пользователь свежей установки на этапе 1 — Мастер, только что созданный установщиком.
  await signInAsMaster(page, browser);
  await page.goto(HOME);
  await expectHome(page);
  await expect(page.getByTestId('tile-cabinet'), 'нет плитки «Мой кабинет»').toBeVisible();
  await expect(page.getByTestId('tile-knowledge'), 'нет плитки «База знаний»').toBeVisible();
});

test('Т04.09: добавленная в настройках плитка появляется на главном экране', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  // Э95 «Главный экран» → Э11 → «Добавить плитку»: раздел кабинета «Комп» → «Готово» → Э10.
  await page.goto(CABINET_SETTINGS);
  await page.getByTestId('settings-home-screen').click();
  expect(path(page), '«Главный экран» в настройках не открыл настройку плиток').toBe(HOME_TILES);
  await page.getByTestId('tiles-add-comp').click();
  await page.getByTestId('tiles-done').click();
  await expectHome(page);
  const tile = page.getByTestId('tiles-group-pinned').getByTestId('tile-pinned-comp').first();
  await expect(tile, 'добавленной плитки «Комп» нет в группе закреплённого на главном экране').toBeVisible();
  await tile.click();
  await expect.poll(() => path(page), { message: 'плитка «Комп» не открыла комп' }).toBe(CABINET_COMP);
});

test('Т04.10: клик по плитке, ведущей в проект или к агенту, открывает этот проект или чат агента', async ({ browser, page }) => {
  // Проектов и агентов на этапе 1 нет: такая плитка ведёт на страницу-заглушку раздела с его названием (карточка 1.5).
  await signInAsMaster(page, browser);
  for (const kind of ['project', 'agent']) {
    await page.goto(HOME_TILES);
    await page.getByTestId(`tiles-add-${kind}`).click();
    await page.getByTestId('tiles-done').click();
    await expectHome(page);
    await page.getByTestId('tiles-group-pinned').getByTestId(`tile-pinned-${kind}`).first().click();
    await expectStub(page, `плитка ${kind}`);
  }
});

test('Т04.11: плитку «Система» нельзя убрать у Мастера', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(HOME);
  await expect(page.getByTestId('tile-system'), 'у Мастера нет плитки «Система»').toBeVisible();
  // Э11: у плитки «Система» в меню нет пункта «Убрать».
  await page.goto(HOME_TILES);
  await page.getByTestId('tile-menu-system').click();
  await expect(page.getByTestId('tile-menu-move-left').or(page.getByTestId('tile-menu-move-right')).first(), 'меню плитки «Система» не открылось').toBeVisible();
  await expect(page.getByTestId('tile-menu-remove'), 'у Мастера плитку «Система» можно убрать').toHaveCount(0);
  await page.getByTestId('tiles-done').click();
  await expectHome(page);
  await expect(page.getByTestId('tile-system')).toBeVisible();
});

test('Т04.11: у роли без права на раздел «Система» плитки «Система» нет', async ({ browser }) => {
  // Второй человек появится с приглашениями: пометка «ждём падения» под карточкой 1.4 (решение тимлида в #32).
  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const page = await context.newPage();
    await signInAsInvitedUser(page, browser);
    await page.goto(HOME);
    await expectHome(page);
    await expect(page.getByTestId('tile-system'), 'у роли без права на раздел есть плитка «Система»').toHaveCount(0);
  } finally {
    await context.close();
  }
});

const SECTIONS: [string, string][] = [
  ['кабинет', CABINET],
  ['комп', CABINET_COMP],
  ['полка', CABINET_SHELF],
  ['настройки кабинета', CABINET_SETTINGS],
  ['настройка плиток', HOME_TILES],
  ['раздел «Система»', SYSTEM],
];

test('Т04.15: в разделах нет общей верхней панели и подвала', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  for (const [name, url] of SECTIONS) {
    await page.goto(url);
    await expectSection(page, name);
    await expect(page.locator('header, footer, [role="banner"], [role="contentinfo"]'), `${name}: есть шапка или подвал`).toHaveCount(0);
  }
});

test('Т04.16: в каждом разделе виден постоянный способ вернуться на главный экран', async ({ browser, page }) => {
  // Способ из UX-документа: «Домой» в коридоре слева на каждом экране после входа.
  await signInAsMaster(page, browser);
  for (const [name, url] of SECTIONS) {
    await page.goto(url);
    await expectSection(page, name);
    await page.getByTestId('nav-home').click();
    await expectHome(page);
  }
});

test('Т04.17: вход в настройки виден как часть кабинета, а не иконка в углу', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(CABINET);
  const zone = page.getByTestId('cabinet-settings');
  await expect(zone, 'в кабинете не видно зоны настроек').toBeVisible();
  expect((await zone.innerText()).trim(), 'зона настроек без подписи — значок, а не часть кабинета').not.toBe('');
  const box = (await zone.boundingBox())!;
  const desk = (await page.getByTestId('cabinet-desk').boundingBox())!;
  // Зона настроек — одна из четырёх зон комнаты (Э20), соразмерная другим, а не значок.
  expect(box.width * box.height, 'зона настроек много меньше зоны стола — похоже на значок').toBeGreaterThanOrEqual((desk.width * desk.height) / 4);
});

test('Т04.24: общие чаты, проекты и создание процессов открываются из кабинета через «комп»', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  for (const entry of ['comp-shared-chats', 'comp-projects', 'comp-create-process']) {
    await page.goto(CABINET);
    await page.getByTestId('cabinet-comp').click();
    await expect.poll(() => path(page), { message: 'зона «комп» не открыла комп' }).toBe(CABINET_COMP);
    await page.getByTestId(entry).click();
    await expectStub(page, entry);
  }
});

test('Т04.26: сохранённый скилл открывается из кабинета — полка с местом для сохранённых скиллов', async ({ browser, page }) => {
  // На этапе 1 сохранённых скиллов нет: пустой список с местом для них (карточка 1.5).
  await signInAsMaster(page, browser);
  await page.goto(CABINET);
  await page.getByTestId('cabinet-shelf').click();
  await expect.poll(() => path(page), { message: 'зона «полка» не открыла полку' }).toBe(CABINET_SHELF);
  await expect(page.getByTestId('shelf-skills'), 'на полке нет списка сохранённых скиллов').toBeVisible();
});

test('Т04.27: настройки кабинета открываются из самого кабинета', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(CABINET);
  await page.getByTestId('cabinet-settings').click();
  await expect.poll(() => path(page), { message: 'зона настроек не открыла настройки кабинета' }).toBe(CABINET_SETTINGS);
  await expect(page.getByTestId('cabinet-settings-page'), 'не открылась страница настроек кабинета').toBeVisible();
});

test('Т04.28: в кабинете нет входа в базу', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(CABINET);
  await expect(page.getByTestId('cabinet'), 'кабинет не открылся').toBeVisible();
  const cabinet = page.getByTestId('cabinet');
  await expect(cabinet.getByTestId('tile-knowledge'), 'в кабинете плитка «База знаний»').toHaveCount(0);
  await expect(cabinet.getByText(/knowledge base|база знань|база знаний/i), 'в кабинете вход в базу').toHaveCount(0);
});

test('Т04.29: настройки Системы открываются из раздела «Система»', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await page.goto(HOME);
  await page.getByTestId('tile-system').click();
  await expect.poll(() => path(page), { message: 'плитка «Система» не открыла раздел' }).toBe(SYSTEM);
  await expect(page.getByTestId('system-section'), 'раздел «Система» не открылся').toBeVisible();
  // И не из кабинета: в кабинете нет перехода в раздел «Система».
  await page.goto(CABINET);
  await expect(page.getByTestId('cabinet')).toBeVisible();
  await expect(page.getByTestId('cabinet').locator(`a[href^="${SYSTEM}"]`), 'в кабинете переход в раздел «Система»').toHaveCount(0);
});
