import type { Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch } from './support/browser-api';
import { baseUrl, ensureInstalled, expectSignedIn, loginAsMaster, newPassword, readState, withMasterCredentials, writeState } from './support/install';
import { LOGIN, RECOVER, SYSTEM_SECURITY } from './support/paths';
import { spendRecover } from './support/recover-budget';
import { JOURNAL_API } from '../stage2/support/paths';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается).
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.15 (#107): ручной отзыв запасного кода Мастером. Строка ТЗ (рев. 536):
// Т03.12 «Запасной код Мастера одноразовый: после ввода Система выдаёт новый и аннулирует старый; Мастер или роль
// с этим правом может отозвать код вручную.» Готово, когда: «Повторный ввод уже использованного кода не даёт доступа;
// после ввода показан новый код; отозванный код не работает.» Одноразовость кода проверяет Т03.06 (login.spec);
// здесь — ручной отзыв. Часть «или роль с этим правом» перенесена на этап 10 (ролей ещё нет, карточка #107) и не
// проверяется. Экран — Э88 «Безопасность», вкладка «Вход», «запасной код Мастера: «Отозвать»» (прототип: «старый
// не работает, показан новый»). data-testid и код действия журнала — предложение тестировщика в карточке #107.
//
// Отзыв и восстановление меняют запасной код (и пароль) Мастера прогона, а восстановление гасит все его сессии,
// поэтому тест идёт писателем «master-credentials», как Т03.06 (support/install.ts). Новый код записывается
// в состояние прогона сразу, как только показан: после отзыва старый уже не действует.
// Пометка «ждём падения» — в tests/expected-fail.json под карточкой 1.15.

const ACTION = 'auth.recovery-code-revoked';

type Entry = { action?: string; who?: string; object?: { type?: string; id?: string | null } | null; change?: Record<string, { before?: unknown; after?: unknown }> };

async function readJournal(page: Page, query: string): Promise<{ text: string; entries: Entry[] }> {
  const res = await browserFetch(page, `${JOURNAL_API}${query}`);
  expect(res.status, `GET ${JOURNAL_API}${query} от Мастера не отдал записи`).toBe(200);
  const body = JSON.parse(res.text) as { entries?: Entry[] } | Entry[];
  return { text: res.text, entries: Array.isArray(body) ? body : (body.entries ?? []) };
}

test('Т03.12: Мастер отзывает запасной код в «Безопасности» — старый код не восстанавливает доступ, новый восстанавливает, в журнале запись без самого кода', async ({ browser, page }) => {
  test.setTimeout(120_000);
  await ensureInstalled(browser);
  await withMasterCredentials(async () => {
    const state = await loginAsMaster(page, browser);
    const oldCode = readState().currentCode;
    expect(oldCode, 'в состоянии прогона нет действующего запасного кода').not.toBe('');

    // Э88 → вкладка «Вход» → запасной код Мастера: «Отозвать».
    await page.goto(SYSTEM_SECURITY);
    await page.getByTestId('security-tab-login').click();
    const revoke = page.getByTestId('security-recovery-revoke');
    await expect(revoke, 'во вкладке «Вход» нет действия «Отозвать» запасной код').toBeVisible();
    await revoke.click();
    const confirm = page.getByTestId('security-recovery-revoke-confirm');
    if (await confirm.isVisible()) await confirm.click();

    // Показан новый код (один раз, с отметкой «я сохранил код», как в установщике и при восстановлении).
    const codeBox = page.getByTestId('security-recovery-new-code');
    await expect(codeBox, 'после «Отозвать» не показан новый запасной код').toBeVisible();
    const revokedCode = (await codeBox.innerText()).trim();
    expect(revokedCode, 'новый запасной код пустой').not.toBe('');
    expect(revokedCode, 'после «Отозвать» показан прежний код').not.toBe(oldCode);
    writeState({ ...readState(), currentCode: revokedCode });
    await page.getByTestId('security-recovery-new-code-saved').check();

    // Код показан один раз: после обновления страницы его на странице нет.
    await page.reload();
    await page.getByTestId('security-tab-login').click();
    await expect(page.getByTestId('security-recovery-revoke'), 'после обновления нет вкладки «Вход» с запасным кодом').toBeVisible();
    expect(await page.locator('body').innerText(), 'после обновления страницы новый код снова выведен').not.toContain(revokedCode);

    // Отозванный (старый) код не работает: Э03 отвечает ошибкой, доступа нет.
    const other = await browser.newContext({ baseURL: baseUrl() });
    try {
      const p = await other.newPage();
      await p.goto(LOGIN);
      await p.getByTestId('login-recover-link').click();
      await p.getByTestId('recover-code').fill(oldCode);
      await spendRecover('check');
      await p.getByTestId('recover-check').click();
      await expect(p.getByTestId('recover-error'), 'отозванный код: нет сообщения об ошибке').toBeVisible();
      await expect(p.getByTestId('recover-new-password'), 'отозванный код вернул доступ').toHaveCount(0);

      // Новый код работает: доступ возвращён, задан новый пароль, показан следующий код.
      await p.getByTestId('recover-code').fill(revokedCode);
      await spendRecover('check');
      await p.getByTestId('recover-check').click();
      await expect(p.getByTestId('recover-new-password'), 'новый код после отзыва не вернул доступ').toBeVisible();
      const nextCode = (await p.getByTestId('recover-new-code').innerText()).trim();
      await p.getByTestId('recover-new-code-saved').check();
      const password = newPassword();
      await p.getByTestId('recover-new-password').fill(password);
      writeState({ ...readState(), pendingPassword: password });
      // Сначала запас обращений: помощник может ждать окно предела, а ожидания ниже идут по 15 с с момента создания.
      await spendRecover('password');
      const passwordSet = p
        .waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/recover/password', { timeout: 15_000 })
        .then(() => undefined);
      const leftRecover = p.waitForURL((u) => u.pathname !== RECOVER, { timeout: 15_000 }).then(() => undefined);
      await p.getByTestId('recover-set-password').click();
      await Promise.any([passwordSet, leftRecover]).catch(() => {
        throw new Error('после «Сохранить пароль» нет ни ответа POST /api/recover/password, ни ухода с /recover');
      });
      await expectSignedIn(p);
      writeState({ ...readState(), password, currentCode: nextCode, pendingPassword: undefined });

      // Журнал глазами Мастера (сессия после восстановления): запись об отзыве — кто Мастер, объект его учётная
      // запись, «код действовал → заменён»; самих кодов (отозванного и выданного взамен) в журнале нет.
      let found: Entry[] = [];
      const deadline = Date.now() + 15_000;
      do {
        found = (await readJournal(p, `?action=${encodeURIComponent(ACTION)}&pageSize=100`)).entries.filter((e) => e.action === ACTION && (e.who ?? '').includes(state.email));
        if (found.length > 0) break;
        await p.waitForTimeout(1_000);
      } while (Date.now() < deadline);
      expect(found.length, `в журнале нет записи «${ACTION}» от Мастера`).toBeGreaterThan(0);
      const entry = found[0]!;
      expect(entry.object?.type, `в записи «${ACTION}» объект — не учётная запись (user)`).toBe('user');
      expect(entry.change?.backup, `в записи «${ACTION}» нет изменения «backup»: valid → replaced`).toEqual({ before: 'valid', after: 'replaced' });
      const all = await readJournal(p, '?pageSize=100');
      for (const code of [oldCode, revokedCode]) {
        expect(all.text.includes(code), 'запасной код попал в журнал').toBe(false);
      }
    } finally {
      await other.close();
    }
  });
});
