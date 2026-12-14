// Восстановление доступа Мастера запасным кодом (Э03) для теста журнала (карточка 2.0, блок 1).
// Меняет пароль и запасной код Мастера прогона, поэтому идёт под замком «master-credentials» —
// тем же, что тест Т03.06 этапа 1 (решение тимлида в #74, 7680255927, вопрос 3).

import type { Browser } from '@playwright/test';
import { expect } from '../../../support/test';
import { baseUrl, ensureInstalled, expectSignedIn, newPassword, readState, withMasterCredentials, writeState } from '../../stage1/support/install';
import { LOGIN, RECOVER } from '../../stage1/support/paths';
import { spendRecover } from '../../stage1/support/recover-budget';

/** Проходит Э03 с действующим кодом; состояние прогона (пароль, код) обновляет. */
export async function recoverMaster(browser: Browser): Promise<void> {
  await ensureInstalled(browser);
  await withMasterCredentials(async () => {
    const state = readState();
    const context = await browser.newContext({ baseURL: baseUrl() });
    try {
      const page = await context.newPage();
      await page.goto(LOGIN);
      await page.getByTestId('login-recover-link').click();
      await page.getByTestId('recover-code').fill(state.currentCode);
      await spendRecover('check');
      await page.getByTestId('recover-check').click();
      await expect(page.getByTestId('recover-new-password'), 'запасной код не вернул доступ').toBeVisible();
      const newCode = (await page.getByTestId('recover-new-code').innerText()).trim();
      await page.getByTestId('recover-new-code-saved').check();
      const password = newPassword();
      await page.getByTestId('recover-new-password').fill(password);
      writeState({ ...readState(), pendingPassword: password });
      // Сначала запас обращений: помощник может ждать окно предела, а ожидания ниже идут по 15 с с момента создания.
      await spendRecover('password');
      const passwordSet = page
        .waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/recover/password', { timeout: 15_000 })
        .then(() => undefined);
      const leftRecover = page.waitForURL((u) => u.pathname !== RECOVER, { timeout: 15_000 }).then(() => undefined);
      await page.getByTestId('recover-set-password').click();
      await Promise.any([passwordSet, leftRecover]).catch(() => {
        throw new Error('после «Сохранить пароль» нет ни ответа POST /api/recover/password, ни ухода с /recover');
      });
      await expectSignedIn(page);
      writeState({ ...readState(), password, currentCode: newCode, pendingPassword: undefined });
    } finally {
      await context.close();
    }
  });
}
