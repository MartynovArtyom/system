import type { Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { ensureInstalled } from '../stage1/support/install';
import { masterPage } from '../stage1/support/people';
import { SYSTEM, SYSTEM_SECURITY } from '../stage1/support/paths';
import { ACTION, applyFilters, expectWhatWhoWhen, openJournal, readEntries } from './support/journal';

// Короткие пределы на действия и переходы (как во всех тестах этапов 1–2).
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 1 (#74): Т13.02/Т13.04 для настройки «второй шаг входа» (переключатель в Э88) — карточка 2.2.
// Переключатель общий на установку и ломает вход параллельным тестам, поэтому файл идёт только при TOTP_SWITCH=1,
// в том же отдельном последовательном шаге CI, что stage1/totp.spec.ts (придёт с кодом 1.8; решение тимлида
// в #74, 7680255927, вопрос 2). Мастер включает и сразу выключает переключатель; в журнале две записи.
// Пометка «ждём падения» — в tests/expected-fail.json под карточкой 2.2.

// Только --workers=1: файлы totp.spec.ts и journal-totp.spec.ts делят один переключатель установки (решение тимлида: #28, комментарий 7697601273, пункт «г»).
test.skip(process.env.TOTP_SWITCH !== '1', 'только при TOTP_SWITCH=1 (отдельный последовательный шаг CI)');

async function setSwitch(page: Page, on: boolean): Promise<void> {
  await page.goto(SYSTEM);
  await page.getByTestId('system-room-security').click();
  await expect.poll(() => new URL(page.url()).pathname, { message: 'комната «Безопасность» не открылась' }).toBe(SYSTEM_SECURITY);
  await page.getByTestId('security-tab-login').click();
  const state = page.getByTestId('security-totp-state');
  if ((await state.getAttribute('data-on')) === String(on)) return;
  await page.getByTestId(on ? 'security-totp-enable' : 'security-totp-disable').click();
  await expect(state, `переключатель второго шага не стал ${on ? 'включён' : 'выключен'}`).toHaveAttribute('data-on', String(on));
}

test('Т13.02, Т13.04: включение и выключение второго шага входа дают записи с тем, что изменилось, кто и когда', async ({ browser }) => {
  test.setTimeout(120_000);
  const state = await ensureInstalled(browser);
  const since = new Date();
  const master = await masterPage(browser);
  try {
    const p = master.page;
    try {
      await setSwitch(p, true);
    } finally {
      await setSwitch(p, false);
    }
    await openJournal(p);
    await applyFilters(p, { what: ACTION.settingsChanged, who: state.email });
    await expect
      .poll(async () => (await readEntries(p)).filter((e) => e.when.getTime() >= since.getTime() - 60_000).length, {
        message: 'в журнале нет двух записей «настройка установки изменена» (включение и выключение)',
        timeout: 20_000,
      })
      .toBeGreaterThanOrEqual(2);
    const entry = (await readEntries(p)).find((e) => e.when.getTime() >= since.getTime() - 60_000)!;
    await expectWhatWhoWhen(p, entry, state.email, since);
  } finally {
    await master.context.close();
  }
});
