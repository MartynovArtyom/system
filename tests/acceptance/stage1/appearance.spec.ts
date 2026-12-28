/// <reference lib="dom" />
// Код внутри page.evaluate исполняется в браузере: для его типов подключена библиотека DOM.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, expectSignedIn, loginAsMaster, submitLogin } from './support/install';
import { acceptInvitation, externalEmail, invitedPerson, inviteLink, masterPage, signInAsInvitedUser, type Person } from './support/people';
import {
  CABINET,
  CABINET_COMP,
  CABINET_SETTINGS,
  CABINET_SHELF,
  HOME,
  HOME_TILES,
  LOGIN,
  SYSTEM,
  SYSTEM_APPEARANCE,
  SYSTEM_PEOPLE,
  SYSTEM_SERVICES,
} from './support/paths';
import { signInAsMaster } from './support/session';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0, пункт 3: приёмочные тесты карточки 1.6 «Язык и оформление» (#40).
// Строки ТЗ (рев. 524): Т04.19, Т04.20, Т04.21, Т04.22, Т04.23. Экран: Э89 (без части «правила пользования»).
// Т04.18 (описание стиля в docs/style.md) браузером не проверяется: это файл, его смотрят ревьюер и сверщик этапа.
// Язык страницы тест читает из атрибута lang у <html> («en» / «uk»); переключатель — на главном экране.
// Тесты, где нужен второй человек (не-Мастер, новый человек), опираются на приглашения карточки 1.4.
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 1.6.

const SCREENS = [HOME, HOME_TILES, CABINET, CABINET_COMP, CABINET_SHELF, CABINET_SETTINGS, SYSTEM, SYSTEM_PEOPLE, SYSTEM_SERVICES, SYSTEM_APPEARANCE];
const CYRILLIC = /[А-Яа-яЁёІіЇїЄєҐґ]/;
// Ключ словаря в сыром виде: текст элемента целиком вида «cabinet.settings.title».
const RAW_KEY = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i;

const lang = (page: Page) => page.evaluate(() => document.documentElement.lang.toLowerCase().split('-')[0] ?? '');

/** Строки текста страницы, которые выглядят как ключи словаря. */
async function rawKeys(page: Page): Promise<string[]> {
  return page.evaluate((src) => {
    const re = new RegExp(src, 'i');
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.textContent ?? '').trim();
      if (t && !t.includes('@') && re.test(t)) found.push(t);
    }
    return found;
  }, RAW_KEY.source);
}

/** Язык страницы: атрибут lang, текст на этом языке (без кириллицы в en, с кириллицей в uk), без сырых ключей словаря. */
async function expectLanguage(page: Page, to: 'en' | 'uk', where: string): Promise<string> {
  expect(await lang(page), `${where}: язык страницы не ${to}`).toBe(to);
  const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ').trim();
  expect(text, `${where}: пустая страница`).not.toBe('');
  if (to === 'en') expect(text, `${where}: в английском интерфейсе есть кириллица: ${text.slice(0, 200)}`).not.toMatch(CYRILLIC);
  else expect(text, `${where}: в украинском интерфейсе нет украинского текста`).toMatch(CYRILLIC);
  expect(await rawKeys(page), `${where}: на экране ключи словаря вместо текста`).toEqual([]);
  return text;
}

async function switchLanguage(page: Page, to: 'en' | 'uk'): Promise<void> {
  await page.goto(HOME);
  // Экран меняет язык сразу, а выбор пишет на сервер следом (Т04.23). Переход на другой адрес до ответа
  // обрывает запись, и сервер остаётся на прежнем языке, поэтому ждём ответ на запись выбора.
  const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/me/language', { timeout: 10_000 });
  await page.getByTestId(`lang-${to}`).click();
  await expect.poll(() => lang(page), { message: `переключатель на главном экране не сменил язык на ${to}` }).toBe(to);
  expect((await saved).ok(), `выбор языка ${to} не записан на сервере`).toBe(true);
}

async function setInstallLanguage(page: Page, to: 'en' | 'uk'): Promise<void> {
  await page.goto(SYSTEM);
  await page.getByTestId('system-room-appearance').click();
  await expect(page.getByTestId('appearance-page'), 'комната «Оформление» не открылась').toBeVisible();
  await page.getByTestId('appearance-language').selectOption(to);
  await page.getByTestId('appearance-language-save').click();
  await expect(page.getByTestId('appearance-saved'), 'язык встречи не сохранился').toBeVisible();
}

test('Т04.21: весь интерфейс переключается между английским и украинским', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  const texts: Record<string, Record<string, string>> = { en: {}, uk: {} };
  for (const to of ['uk', 'en'] as const) {
    await switchLanguage(page, to);
    for (const screen of SCREENS) {
      await page.goto(screen);
      texts[to]![screen] = await expectLanguage(page, to, screen);
    }
  }
  for (const screen of SCREENS) expect(texts.uk![screen], `${screen}: украинский текст совпадает с английским`).not.toBe(texts.en![screen]);
  // Экраны до входа (вход, приглашение) идут на языке встречи — их текст на обоих языках проверяет Т04.22.
});

test('Т04.23: человек сменил язык на главном экране, вышел и вошёл с другого браузера — язык сохранён', async ({ browser, page }) => {
  await signInAsMaster(page, browser);
  await switchLanguage(page, 'uk');
  // «Выйти» — внизу настроек кабинета (Э95).
  await page.goto(CABINET_SETTINGS);
  await page.getByTestId('settings-logout').click();
  await expect(page.getByTestId('login-form'), '«Выйти» не вернул на вход').toBeVisible();

  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const other = await context.newPage();
    await loginAsMaster(other, browser);
    await other.goto(HOME);
    expect(await lang(other), 'после выхода и входа с другого браузера язык не сохранился').toBe('uk');
    await switchLanguage(other, 'en');
  } finally {
    await context.close();
  }
});

test('Т04.22: после выбора языка встречи экран входа и первый вход нового человека идут на этом языке', async ({ browser }) => {
  const master = await masterPage(browser);
  try {
    for (const to of ['uk', 'en'] as const) {
      await setInstallLanguage(master.page, to);

      const context = await browser.newContext({ baseURL: baseUrl() });
      try {
        const page = await context.newPage();
        await page.goto(LOGIN);
        await expectLanguage(page, to, `экран входа (язык встречи ${to})`);
      } finally {
        await context.close();
      }

      const link = await inviteLink(master.page, externalEmail(`lang-${to}`));
      const accepted = await acceptInvitation(browser, link, async (invitePage) => {
        await expectLanguage(invitePage, to, `страница приглашения (язык встречи ${to})`);
      });
      try {
        await accepted.page.goto(HOME);
        await expectLanguage(accepted.page, to, `первый вход нового человека (язык встречи ${to})`);
      } finally {
        await accepted.context.close();
      }
    }
  } finally {
    await master.context.close();
  }
});

// Карточка 1.14 (#101), Т04.32 (ТЗ rev 536): язык, выбранный на экране входа, становится языком человека, если
// своего языка у него ещё нет; если есть — действует сохранённый, а выбор на входе меняет только экран входа.
// Переключатель на входе (Э01) — кнопки «EN» / «UK» с aria-pressed. Язык встречи меняют только тесты этого файла,
// а файл идёт в одном процессе по порядку, поэтому установка языка встречи здесь соседям не мешает.
// Пометка «ждём падения» под «1.14» — только у первого случая: второй (сохранённый язык не меняется выбором на входе)
// уже выполняется до кода 1.14 и стережёт, чтобы 1.14 его не сломала.

/** Э01: выбрать язык переключателем на экране входа и убедиться, что экран входа на нём. */
async function chooseOnLogin(page: Page, to: 'en' | 'uk'): Promise<void> {
  await page.goto(LOGIN);
  await expect(page.getByTestId('login-form'), 'нет экрана входа').toBeVisible();
  await page.getByRole('button', { name: to.toUpperCase(), exact: true }).click();
  await expect.poll(() => lang(page), { message: `переключатель на входе не сменил язык экрана входа на ${to}` }).toBe(to);
}

// Человек для обоих случаев Т04.32 — тот же приглашённый, что у остальных тестов процесса (invitedPerson):
// новое приглашение не тратится — приглашения Мастера ограничены (30 в час), и полный прогон уже на пределе.
// Свой язык этому человеку никто, кроме второго случая, не задаёт; случаи идут по порядку, первый — раньше.
// Входит он в каждом случае сам, через Э01 (signInFresh): вход здесь — часть проверки (карточка 2.17, #167).
async function langPerson(browser: Parameters<typeof masterPage>[0]): Promise<Person> {
  return invitedPerson(browser);
}

/** Вход человека по почте и паролю в новом браузере; onLogin — что сделать на экране входа до «Войти». */
async function signInFresh(
  browser: Parameters<typeof masterPage>[0],
  person: Person,
  onLogin?: (page: Page) => Promise<void>,
): Promise<{ close: () => Promise<void>; page: Page }> {
  const context = await browser.newContext({ baseURL: baseUrl() });
  const page = await context.newPage();
  await page.goto(LOGIN);
  if (onLogin) await onLogin(page);
  await submitLogin(page, person.email, person.password);
  await expectSignedIn(page);
  return { close: () => context.close(), page };
}

test('Т04.32: новый человек без своего языка выбрал UK на входе при приветствии EN — после входа и при следующем входе UK', async ({ browser }) => {
  test.setTimeout(90_000);
  const master = await masterPage(browser);
  try {
    await setInstallLanguage(master.page, 'en');
  } finally {
    await master.context.close();
  }
  const person = await langPerson(browser);

  const first = await signInFresh(browser, person, async (page) => {
    expect(await lang(page), 'приветствие (язык встречи) не EN — случай не проверить').toBe('en');
    await chooseOnLogin(page, 'uk');
  });
  try {
    await first.page.goto(HOME);
    // Страница приходит с сервера на языке встречи, а выбор со входа применяет сам экран, когда нарисуется: ждём этого (карточка 6.133).
    await expect(first.page.getByTestId('lang-uk'), 'главный экран после входа не нарисован').toBeVisible();
    await expect.poll(() => lang(first.page), { message: 'главный экран после входа с выбором UK: язык страницы не стал uk' }).toBe('uk');
    await expectLanguage(first.page, 'uk', 'главный экран после входа с выбором UK');
  } finally {
    await first.close();
  }

  // Следующий вход в новом браузере, на входе ничего не выбираем.
  const next = await signInFresh(browser, person);
  try {
    await next.page.goto(HOME);
    await expectLanguage(next.page, 'uk', 'главный экран при следующем входе без выбора');
  } finally {
    await next.close();
  }
});

test('Т04.32: у человека сохранён EN, на входе выбрал UK — экран входа UK, внутри EN', async ({ browser }) => {
  test.setTimeout(90_000);
  const person = await langPerson(browser);
  // Сохранить EN за человеком выбором на главном экране (Т04.23): сначала UK, потом EN — выбор точно записан.
  const own = await signInFresh(browser, person);
  try {
    await switchLanguage(own.page, 'uk');
    await switchLanguage(own.page, 'en');
  } finally {
    await own.close();
  }

  const again = await signInFresh(browser, person, async (page) => {
    await chooseOnLogin(page, 'uk');
    await expectLanguage(page, 'uk', 'экран входа после выбора UK');
  });
  try {
    await again.page.goto(HOME);
    // Язык проверяем на нарисованном экране: до этого выбор со входа ещё не мог ничего изменить.
    await expect(again.page.getByTestId('lang-uk'), 'главный экран после входа не нарисован').toBeVisible();
    await expectLanguage(again.page, 'en', 'главный экран у человека с сохранённым EN после выбора UK на входе');
  } finally {
    await again.close();
  }
});

test('Т04.22: язык встречи и оформление задаёт Мастер — человек без права Э89 не открывает', async ({ browser, page }) => {
  await signInAsInvitedUser(page, browser);
  await page.goto(SYSTEM_APPEARANCE);
  await expect(page.getByTestId('appearance-page'), 'человек без права открыл «Оформление, язык»').toHaveCount(0);
  await expect(page.getByTestId('appearance-language'), 'человеку без права доступен выбор языка встречи').toHaveCount(0);
});

// PNG 1×1, непрозрачный пиксель.
const LOGO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const BRAND = { hex: '#1f6f5c', rgb: 'rgb(31, 111, 92)' };

async function expectBrand(page: Page, where: string): Promise<void> {
  const logo = page.getByTestId('brand-logo');
  await expect(logo, `${where}: нет логотипа компании`).toBeVisible();
  // brand-logo — <img> (договор в #40): проверяется, что картинка загрузилась.
  expect(await logo.evaluate((el) => el.tagName.toLowerCase()), `${where}: brand-logo не картинка <img>`).toBe('img');
  await expect
    .poll(() => logo.evaluate((el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0), { message: `${where}: логотип не загрузился` })
    .toBe(true);
  const color = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--brand-primary').trim().toLowerCase());
  expect([BRAND.hex, BRAND.rgb], `${where}: цвет бренда не применён (--brand-primary = «${color}»)`).toContain(color);
}

test('Т04.19: заданные цвета и логотип компании применяются во всех разделах и на входе', async ({ browser }) => {
  const master = await masterPage(browser);
  const page = master.page;
  try {
    await page.goto(SYSTEM);
    await page.getByTestId('system-room-appearance').click();
    await expect(page.getByTestId('appearance-page')).toBeVisible();
    await page.getByTestId('appearance-color-primary').fill(BRAND.hex);
    await page.getByTestId('appearance-logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: LOGO_PNG });
    await page.getByTestId('appearance-save').click();
    await expect(page.getByTestId('appearance-saved'), 'оформление не сохранилось').toBeVisible();

    for (const screen of [HOME, CABINET, SYSTEM]) {
      await page.goto(screen);
      await expectBrand(page, screen);
    }
  } finally {
    await master.context.close();
  }
  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const page2 = await context.newPage();
    await page2.goto(LOGIN);
    await expectBrand(page2, 'экран входа');
  } finally {
    await context.close();
  }
});

const REPO = fileURLToPath(new URL('../../../', import.meta.url));

/** Исходные файлы приложений (apps/*), без зависимостей и сборки. */
function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (['node_modules', 'dist', 'build', '.turbo', 'coverage'].includes(e.name)) return [];
    const path = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(path);
    return /\.(tsx?|jsx?|mjs|css|html)$/.test(e.name) ? [path] : [];
  });
}

test('Т04.20: в интерфейсе нет 3D-сцен и декоративных анимаций', async ({ browser, page }) => {
  // Правило записано в общем стиле (карточка 1.6, п. 5–6): docs/style.md есть и задаёт предел анимаций 200 мс.
  const style = join(REPO, 'docs', 'style.md');
  expect(existsSync(style), 'нет docs/style.md — общий стиль с правилом об анимациях (карточка 1.6, п. 5)').toBe(true);
  const rules = readFileSync(style, 'utf8');
  expect(rules, 'в docs/style.md нет правила об анимациях').toMatch(/анимац|animation/i);
  expect(rules, 'в docs/style.md нет предела переходов 200 мс').toMatch(/200\s*(мс|ms)/i);
  // В коде интерфейса нет 3D-сцен: canvas, WebGL, three.js (карточка 1.6, п. 6).
  const scenes = sourceFiles(join(REPO, 'apps')).filter((f) =>
    /<canvas\b|getContext\(\s*['"](webgl2?|experimental-webgl)['"]|from\s+['"](three|@react-three\/[^'"]+)['"]/.test(readFileSync(f, 'utf8')),
  );
  expect(scenes.map((f) => f.slice(REPO.length)), 'в коде интерфейса есть 3D-сцены или canvas').toEqual([]);

  await signInAsMaster(page, browser);
  for (const screen of SCREENS) {
    await page.goto(screen);
    await expectNoDecoration(page, screen);
  }
  // Экран входа — без сессии, в отдельном контексте (вошедшего человека вход может увести на главный).
  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const loginPage = await context.newPage();
    await loginPage.goto(LOGIN);
    await expect(loginPage.getByTestId('login-form'), 'экран входа не открылся').toBeVisible();
    await expectNoDecoration(loginPage, 'экран входа');
  } finally {
    await context.close();
  }
});

async function expectNoDecoration(page: Page, where: string): Promise<void> {
  // Анимации, которые стартуют после загрузки (появление, спиннер), должны успеть начаться.
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(500);
  await expect(page.locator('canvas'), `${where}: на экране canvas (3D/графическая сцена)`).toHaveCount(0);
  // Разрешены только переходы состояния до 200 мс (карточка 1.6); бесконечных и длинных анимаций нет.
  // Уже закончившиеся короткие переходы getAnimations не возвращает; бесконечные и идущие — возвращает.
  const long = await page.evaluate(() =>
    document.getAnimations().flatMap((a) => {
      const t = a.effect?.getComputedTiming();
      if (!t) return [];
      const duration = typeof t.duration === 'number' ? t.duration : 0;
      return t.iterations === Infinity || duration > 200 ? [`${a.constructor.name} ${duration} мс × ${t.iterations}`] : [];
    }),
  );
  expect(long, `${where}: анимации дольше 200 мс или бесконечные`).toEqual([]);
}
