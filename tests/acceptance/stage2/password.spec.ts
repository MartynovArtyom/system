import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch } from '../stage1/support/browser-api';
import { baseUrl, ensureInstalled, expectSignedIn, loginAsMaster, newPassword, readState, submitLogin, withMasterCredentials, writeState } from '../stage1/support/install';
import { CABINET_SETTINGS } from '../stage1/support/paths';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.21 (#177), суженная до Т03.16 по слову владельца (решение тимлида 7904729700): человек сам меняет свой
// пароль в настройках кабинета, введя текущий. Готово, когда (ТЗ ревизии 542): «После смены старый не подходит, новый
// подходит; без верного текущего пароля смена не проходит». Код — карточка 2.22 (#178); идентификаторы блока
// и адрес — #178, комментарий 7904504403 (приняты тимлидом в 7904508866 и 7904729478):
// блок settings-password на /cabinet/settings, поля settings-password-current / -new, кнопка -save, отметка -saved,
// причина отказа settings-password-error с data-error (wrong-current, bad-password, too-many);
// POST /api/me/password { currentPassword, newPassword } → 200 { ok: true } или 400 { error }.
//
// Меняется пароль Мастера прогона, поэтому тесты идут под замком «master-credentials» (как восстановление, Т03.06):
// новый пароль записывается в состояние прогона как ожидаемый до отправки и как действующий после.
// Пометки «ждём падения» — в tests/expected-fail.json под «2.22».

const PASSWORD_API = '/api/me/password';

/** Э01 в отдельном контексте: вход с этим паролем проходит (true) или экран входа показывает отказ (false). */
async function canSignIn(browser: Browser, email: string, password: string): Promise<boolean> {
  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const page = await context.newPage();
    await submitLogin(page, email, password);
    const outcome = await Promise.race([
      page.getByTestId('login-error').waitFor({ state: 'visible', timeout: 10_000 }).then(() => false, () => undefined),
      page.getByTestId('login-form').waitFor({ state: 'hidden', timeout: 10_000 }).then(() => true, () => undefined),
    ]);
    if (outcome === undefined) throw new Error('после «Войти» нет ни отказа, ни входа за 10 с');
    if (outcome) await expectSignedIn(page);
    return outcome;
  } finally {
    await context.close();
  }
}

async function openPasswordBlock(page: Page): Promise<void> {
  await page.goto(CABINET_SETTINGS);
  await expect(page.getByTestId('settings-password'), 'в настройках кабинета нет блока смены пароля').toBeVisible();
}

test('Т03.16: без верного текущего пароля смена своего пароля не проходит, пароль остаётся прежним', async ({ browser }) => {
  test.setTimeout(120_000);
  await ensureInstalled(browser);
  await withMasterCredentials(async () => {
    const context = await browser.newContext({ baseURL: baseUrl() });
    try {
      const page = await context.newPage();
      const state = await loginAsMaster(page, browser);
      const attempted = newPassword();

      // Экран: неверный текущий — отказ с причиной, отметки «изменён» нет.
      await openPasswordBlock(page);
      await page.getByTestId('settings-password-current').fill(newPassword());
      await page.getByTestId('settings-password-new').fill(attempted);
      await page.getByTestId('settings-password-save').click();
      const error = page.getByTestId('settings-password-error');
      await expect(error, 'при неверном текущем пароле нет сообщения об отказе').toBeVisible();
      await expect(error, 'причина отказа не «неверный текущий пароль»').toHaveAttribute('data-error', 'wrong-current');
      await expect(page.getByTestId('settings-password-saved'), 'при неверном текущем пароле показано «Пароль изменён»').toHaveCount(0);

      // Адрес сервера: то же без экрана.
      const res = await browserFetch(page, PASSWORD_API, {
        method: 'POST',
        contentType: 'application/json',
        body: JSON.stringify({ currentPassword: newPassword(), newPassword: attempted }),
      });
      expect(res.status, `смена с неверным текущим паролем не отклонена 400 (${res.text.slice(0, 200)})`).toBe(400);
      expect((JSON.parse(res.text) as { error?: string }).error, 'причина отказа сервера не wrong-current').toBe('wrong-current');

      // Пароль прежний: прежний подходит, предложенный — нет.
      expect(await canSignIn(browser, state.email, state.password), 'после отказа прежний пароль перестал подходить').toBe(true);
      expect(await canSignIn(browser, state.email, attempted), 'после отказа подошёл пароль, который предлагали').toBe(false);
    } finally {
      await context.close();
    }
  });
});

test('Т03.16: после смены своего пароля в настройках кабинета старый не подходит, новый подходит', async ({ browser }) => {
  test.setTimeout(120_000);
  await ensureInstalled(browser);
  await withMasterCredentials(async () => {
    const context = await browser.newContext({ baseURL: baseUrl() });
    try {
      const page = await context.newPage();
      const state = await loginAsMaster(page, browser);
      const old = readState().password;
      const fresh = newPassword();

      await openPasswordBlock(page);
      await page.getByTestId('settings-password-current').fill(old);
      await page.getByTestId('settings-password-new').fill(fresh);
      writeState({ ...readState(), pendingPassword: fresh });
      await page.getByTestId('settings-password-save').click();
      await expect(page.getByTestId('settings-password-saved'), 'после смены нет отметки «Пароль изменён»').toBeVisible();
      await expect(page.getByTestId('settings-password-error'), 'после смены показан отказ').toHaveCount(0);
      writeState({ ...readState(), password: fresh, pendingPassword: undefined });
      // Поля очищаются: пароли не остаются на экране.
      await expect(page.getByTestId('settings-password-current'), 'после смены в поле остался текущий пароль').toHaveValue('');
      await expect(page.getByTestId('settings-password-new'), 'после смены в поле остался новый пароль').toHaveValue('');

      expect(await canSignIn(browser, state.email, old), 'после смены старый пароль всё ещё подходит').toBe(false);
      expect(await canSignIn(browser, state.email, fresh), 'после смены новый пароль не подходит').toBe(true);
    } finally {
      await context.close();
    }
  });
});
