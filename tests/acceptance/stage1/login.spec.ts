import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled, expectSignedIn, loginAsMaster, newPassword, readState, submitLogin, withMasterCredentials, writeState } from './support/install';
import { INSTALL, LOGIN, RECOVER } from './support/paths';
import { spendRecover } from './support/recover-budget';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0, пункт 1: приёмочные тесты карточки 1.3 «Вход по почте и паролю, установщик, запасной код».
// Строки ТЗ (рев. 524): Т03.01, Т03.05, Т03.06, Т03.07 (часть «без приглашения зарегистрироваться нельзя»),
// Т03.08, Т01.01. Экраны UX-документа: Э01 Вход, Э03 Восстановление доступа Мастера кодом, Э04 Установщик.
// Интерфейс на EN и UK (решение тимлида), русских подписей UX-документа на экране нет, поэтому элементы
// ищутся по data-testid; их список — комментарием тестировщика в карточке 1.3 (#31).
// Свежую установку и первого Мастера создаёт установщик в самом прогоне (support/install.ts).
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 1.3, по названиям тестов ниже.

test('Т01.01: свежая установка пустая — установщик открыт, учётных записей нет, поля не заполнены чужими данными', async ({ browser }) => {
  const state = await ensureInstalled(browser);
  // Установщик открыт только пока в базе нет ни одного Мастера (решение тимлида в 1.3),
  // значит на свежей установке не было ни одной учётной записи.
  expect(state.fresh.installerOpen, 'на свежей установке установщик был закрыт').toBe(true);
  expect(state.fresh.emailPrefill, 'в установщике заранее стояла чья-то почта').toBe('');
  expect(state.fresh.passwordPrefill, 'в установщике заранее стоял пароль').toBe('');
  // Документов и подключений на этапе 1 в интерфейсе нет; эта часть строки проверяется тестами этапов базы
  // и внешних систем. Здесь проверено то, что видно человеку сейчас: ни учёток, ни заполненных чужих настроек.
});

test('Т03.05: установщик показывает запасной код при установке', async ({ browser }) => {
  const state = await ensureInstalled(browser);
  expect(state.installCode, 'установщик не показал запасной код').not.toBe('');
});

test('Т03.08: после установки есть учётная запись Мастера; код показан один раз и больше не выводится', async ({ browser, page }) => {
  const state = await ensureInstalled(browser);

  // Повторный заход на установщик: отказ, ни формы создания Мастера, ни кода.
  await page.goto(INSTALL);
  await expect(page.getByTestId('installer-closed'), 'после установки установщик не отвечает отказом').toBeVisible();
  await expect(page.getByTestId('installer-create'), 'после установки снова можно создать Мастера').toHaveCount(0);
  await expect(page.getByTestId('recovery-code'), 'после установки установщик снова показывает код').toHaveCount(0);
  expect(await page.locator('body').innerText(), 'код установки снова выведен на странице установщика').not.toContain(state.installCode);

  // Учётная запись Мастера есть: вход по почте и паролю пускает.
  await loginAsMaster(page, browser);
  expect(await page.locator('body').innerText(), 'код установки выведен после входа Мастера').not.toContain(state.installCode);
});

test('Т03.01: Мастер, созданный установщиком, входит по почте и паролю; с неверным паролем не входит', async ({ browser, page }) => {
  const state = await ensureInstalled(browser);

  await submitLogin(page, state.email, `${state.password}-wrong`);
  await expect(page.getByTestId('login-error'), 'неверный пароль: нет сообщения о неверных данных').toBeVisible();
  await expect(page.getByTestId('login-form'), 'неверный пароль: форма входа пропала').toBeVisible();

  await loginAsMaster(page, browser);
});

test('Т03.07: без приглашения зарегистрироваться нельзя', async ({ browser, page, request }) => {
  await ensureInstalled(browser);

  // На входе нет ни кнопки, ни ссылки регистрации (Э01: «свободной регистрации нет»).
  await page.goto(LOGIN);
  await expect(page.getByTestId('login-form'), 'нет формы входа').toBeVisible();
  await expect(
    page.getByText(/sign\s*-?\s*up|register|create (an )?account|зареєстр|реєстрац|регистрац|зарегистр/i),
    'на странице входа есть регистрация',
  ).toHaveCount(0);

  // Обход интерфейса: попытка зарегистрироваться запросом напрямую (в том числе по адресу
  // регистрации Better Auth по умолчанию). Что бы ни ответил сервер, учётная запись не должна появиться.
  const email = `stranger-${Date.now()}@example.com`;
  const password = newPassword();
  for (const path of ['/api/auth/sign-up/email', '/api/auth/signup', '/api/register', '/api/signup', '/register', '/signup', '/sign-up']) {
    await request.post(path, { data: { email, password, name: 'Stranger' }, failOnStatusCode: false, maxRedirects: 0 });
  }

  await submitLogin(page, email, password);
  await expect(page.getByTestId('login-error'), 'человек без приглашения зарегистрировался и вошёл').toBeVisible();
  await expect(page.getByTestId('login-form')).toBeVisible();
});

test('Т03.06: при утраченном пароле ввод запасного кода возвращает вход с правами Мастера', async ({ browser, page }) => {
  await ensureInstalled(browser);
  // Писатель «master-credentials»: восстановление гасит все сессии Мастера, поэтому ждёт, пока сессии Мастера в других процессах закроются (support/install.ts).
  await withMasterCredentials(async () => {
    const state = readState();

    // Э01 → «Восстановить доступ Мастера» → Э03.
    await page.goto(LOGIN);
    await page.getByTestId('login-recover-link').click();
    await expect(page.getByTestId('recover-code'), 'ссылка со входа не открыла восстановление кодом').toBeVisible();

    // Неверный код не пускает.
    await page.getByTestId('recover-code').fill(`${state.currentCode}x`);
    await spendRecover('check');
    await page.getByTestId('recover-check').click();
    await expect(page.getByTestId('recover-error'), 'неверный код: нет сообщения').toBeVisible();

    // Верный код: доступ возвращён — новый пароль; показан новый запасной код с отметкой «я сохранил код» (Э03).
    await page.getByTestId('recover-code').fill(state.currentCode);
    await spendRecover('check');
    await page.getByTestId('recover-check').click();
    await expect(page.getByTestId('recover-new-password'), 'верный код не вернул доступ: нет поля нового пароля').toBeVisible();
    const newCodeBox = page.getByTestId('recover-new-code');
    await expect(newCodeBox, 'после ввода кода не показан новый запасной код').toBeVisible();
    const newCode = (await newCodeBox.innerText()).trim();
    expect(newCode, 'новый запасной код пустой или совпадает со старым').not.toBe('');
    expect(newCode).not.toBe(state.currentCode);
    await page.getByTestId('recover-new-code-saved').check();

    const password = newPassword();
    await page.getByTestId('recover-new-password').fill(password);
    // Новый пароль — в состояние как ожидаемый до отправки, как действующий — после (см. loginAsMaster).
    writeState({ ...readState(), pendingPassword: password });
    // Ждём, пока смена пароля дойдёт до сервера (ответ POST /api/recover/password или уход с /recover),
    // и только потом проверяем вход: перезагрузка в expectSignedIn могла оборвать неотправленный запрос (#28, 7679839650).
    // Сначала запас обращений: помощник может ждать окно предела, а ожидания ниже идут по 15 с с момента создания.
    await spendRecover('password');
    const passwordSet = page
      .waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/recover/password', { timeout: 15_000 })
      .then(() => undefined);
    const leftRecover = page
      .waitForURL((u) => u.pathname !== RECOVER, { timeout: 15_000 })
      .then(() => undefined);
    await page.getByTestId('recover-set-password').click();
    await Promise.any([passwordSet, leftRecover]).catch(() => {
      throw new Error('после «Сохранить пароль» нет ни ответа POST /api/recover/password, ни ухода с /recover');
    });
    await expectSignedIn(page);
    writeState({ ...readState(), password, currentCode: newCode, pendingPassword: undefined });

    // Вход с правами Мастера: это та самая учётка Мастера — новый пароль пускает по его почте.
    // (Видимые признаки прав Мастера — плитка «Система» — проверяются тестами карточки 1.5.)
    const context = await browser.newContext({ baseURL: baseUrl() });
    try {
      const again = await context.newPage();
      await submitLogin(again, state.email, password);
      await expectSignedIn(again);
    } finally {
      await context.close();
    }
  });
});
