import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled, loginAsMaster, submitLogin, withLock } from '../stage1/support/install';
import { acceptInvitation, configureMail, externalEmail, inviteLink, masterPage, newMailSettings, signInAsInvitedUser } from '../stage1/support/people';
import { CABINET_SETTINGS, HOME, SYSTEM } from '../stage1/support/paths';
import { ACTION, applyFilters, expectWhatWhoWhen, findEntry, openJournal, readEntries } from './support/journal';
import { JOURNAL_API, SYSTEM_JOURNAL } from './support/paths';
import { recoverMaster } from './support/recover';
import { browserFetch, expectSessionCarried } from '../stage1/support/browser-api';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 1 (#74): приёмочные тесты журнала — карточка 2.2.
// Строки ТЗ (рев. 533): Т13.01, Т13.02, Т13.03, Т13.04, Т13.07, Т13.10, Т13.18. Экран Э87 «Журнал».
// Список действий этапа 2 — карточка #74 с правкой тимлида (7680255927): установка завершена, вход, выход,
// неудачный вход, приглашение создано, приглашение принято, настройка установки изменена, восстановление
// по запасному коду. Отзыв приглашения, смена роли, отключение человека и смена пароля вне восстановления
// уходят из этапа 2 (действий ещё нет). Переключатель второго шага входа — journal-totp.spec.ts (TOTP_SWITCH=1).
// Агент, процесс, Персонализатор, разблюр, «объяснение» и ссылки в транскрипт — этапы 3 и 6, здесь их нет.
// Тесты файла идут по порядку; последний (Т13.18) смотрит запись установки после всех остальных действий.
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 2.2.

/** Неудачный вход на несуществующий адрес: возвращает введённый адрес. */
async function failedSignIn(page: Page): Promise<string> {
  const email = externalEmail('nobody');
  await submitLogin(page, email, `wrong-${randomBytes(6).toString('hex')}`);
  await expect(page.getByTestId('login-form'), 'вход с чужим паролем прошёл').toBeVisible();
  return email;
}

test('Т13.02, Т13.04, Т13.01: вход, выход и неудачный вход дают записи; в каждой видно, что изменилось, кто и когда; у неудачного входа записан введённый адрес', async ({ browser, page }) => {
  test.setTimeout(120_000);
  const state = await ensureInstalled(browser);
  const since = new Date();

  // Вход и выход Мастера в своём контексте.
  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const own = await context.newPage();
    await loginAsMaster(own, browser);
    await own.goto(CABINET_SETTINGS);
    await own.getByTestId('settings-logout').click();
    await expect(own.getByTestId('login-form'), '«Выйти» не вернул на вход').toBeVisible();
  } finally {
    await context.close();
  }

  // Неудачный вход: человека нет, в записи — введённый адрес (Т13.01).
  const failed = await failedSignIn(page);

  const master = await masterPage(browser);
  try {
    const signIn = await findEntry(master.page, ACTION.signIn, state.email, since);
    await expectWhatWhoWhen(master.page, signIn, state.email, since);
    const signOut = await findEntry(master.page, ACTION.signOut, state.email, since);
    await expectWhatWhoWhen(master.page, signOut, state.email, since);
    const bad = await findEntry(master.page, ACTION.signInFailed, failed, since);
    await expectWhatWhoWhen(master.page, bad, failed, since);
  } finally {
    await master.context.close();
  }
});

test('Т13.02, Т13.04: приглашение создано и принято — записи с тем, что изменилось, кто и когда', async ({ browser }) => {
  test.setTimeout(120_000);
  const state = await ensureInstalled(browser);
  const since = new Date();
  const email = externalEmail('journal');
  const master = await masterPage(browser);
  try {
    const link = await inviteLink(master.page, email);
    const accepted = await acceptInvitation(browser, link);
    await accepted.context.close();

    const created = await findEntry(master.page, ACTION.inviteCreated, state.email, since);
    await expectWhatWhoWhen(master.page, created, state.email, since);
    const acc = await findEntry(master.page, ACTION.inviteAccepted, email, since);
    await expectWhatWhoWhen(master.page, acc, email, since);
  } finally {
    await master.context.close();
  }
});

test('Т13.02, Т13.04: изменение настройки установки даёт запись с тем, что изменилось, кто и когда', async ({ browser }) => {
  test.setTimeout(120_000);
  const state = await ensureInstalled(browser);
  const since = new Date();
  const master = await masterPage(browser);
  try {
    // Настройка установки — почтовый сервис (Э84): под замком «mail», как в тестах 1.4, чтобы не мешать соседям.
    await withLock('mail', async () => {
      await configureMail(master.page, newMailSettings());
    });
    const changed = await findEntry(master.page, ACTION.settingsChanged, state.email, since);
    await expectWhatWhoWhen(master.page, changed, state.email, since);
  } finally {
    await master.context.close();
  }
});

test('Т13.02, Т13.04: восстановление по запасному коду даёт запись с тем, что изменилось, кто и когда', async ({ browser }) => {
  test.setTimeout(120_000);
  const state = await ensureInstalled(browser);
  const since = new Date();
  await recoverMaster(browser);
  const master = await masterPage(browser);
  try {
    const entry = await findEntry(master.page, ACTION.recovered, state.email, since);
    await expectWhatWhoWhen(master.page, entry, state.email, since);
  } finally {
    await master.context.close();
  }
});

test('Т13.03: Мастер находит запись поиском и фильтрами «кто», «что», «когда»; «Сбросить фильтры» снимает их', async ({ browser, page }) => {
  test.setTimeout(120_000);
  await ensureInstalled(browser);
  const since = new Date();
  const failed = await failedSignIn(page);
  const master = await masterPage(browser);
  try {
    // Запись есть (ждём, пока появится).
    const target = await findEntry(master.page, ACTION.signInFailed, failed, since);
    const p = master.page;

    // Поиск по адресу.
    await openJournal(p);
    await applyFilters(p, { search: failed });
    await expect.poll(async () => (await readEntries(p)).map((e) => e.id), { message: 'поиск по адресу не нашёл запись' }).toContain(target.id);
    for (const e of await readEntries(p)) expect(e.who, 'поиск по адресу показал чужую запись').toContain(failed);

    // Фильтр «кто».
    await openJournal(p);
    await applyFilters(p, { who: failed });
    await expect.poll(async () => (await readEntries(p)).map((e) => e.id), { message: 'фильтр «кто» не показал запись' }).toContain(target.id);
    for (const e of await readEntries(p)) expect(e.who, 'фильтр «кто» пропустил чужую запись').toContain(failed);

    // Фильтр «что».
    await openJournal(p);
    await applyFilters(p, { what: ACTION.signInFailed });
    await expect.poll(async () => (await readEntries(p)).map((e) => e.id), { message: 'фильтр «что» не показал запись' }).toContain(target.id);
    for (const e of await readEntries(p)) expect(e.action, 'фильтр «что» пропустил запись другого вида').toBe(ACTION.signInFailed);

    // Фильтр «когда»: промежуток вокруг записи её показывает, промежуток в прошлом — нет.
    await openJournal(p);
    await applyFilters(p, { who: failed, from: new Date(since.getTime() - 24 * 3600_000), to: new Date(Date.now() + 24 * 3600_000) });
    await expect.poll(async () => (await readEntries(p)).map((e) => e.id), { message: 'фильтр «когда» потерял запись' }).toContain(target.id);
    await openJournal(p);
    await applyFilters(p, { who: failed, from: new Date('2001-01-01T00:00:00Z'), to: new Date('2001-01-02T00:00:00Z') });
    await expect.poll(async () => (await readEntries(p)).map((e) => e.id), { message: 'фильтр «когда» в прошлом показал сегодняшнюю запись' }).not.toContain(target.id);

    // «Сбросить фильтры».
    await p.getByTestId('journal-filter-reset').click();
    await expect(p.getByTestId('journal-filter-who'), '«Сбросить фильтры» не очистил «кто»').toHaveValue('');
    await expect(p.getByTestId('journal-filter-from'), '«Сбросить фильтры» не очистил «когда»').toHaveValue('');
    await expect.poll(async () => (await readEntries(p)).length, { message: 'после сброса фильтров лента пуста' }).toBeGreaterThan(0);
  } finally {
    await master.context.close();
  }
});

/** Ответ сервера журнала: JSON со списком записей (массив или поле entries/items). */
async function journalIds(page: Page): Promise<string[]> {
  const res = await browserFetch(page, JOURNAL_API);
  expect(res.status, `GET ${JOURNAL_API} от Мастера не отдал записи`).toBe(200);
  const body = JSON.parse(res.text) as unknown;
  const list = (Array.isArray(body) ? body : ((body as { entries?: unknown[]; items?: unknown[] }).entries ?? (body as { items?: unknown[] }).items ?? [])) as {
    id?: string;
  }[];
  return list.map((e) => e.id ?? '').filter(Boolean);
}

test('Т13.03: человек без права на журнал не видит входа в журнал, не открывает /system/journal и получает отказ от сервера', async ({ browser, page }) => {
  test.setTimeout(120_000);
  await ensureInstalled(browser);
  const master = await masterPage(browser);
  let someId: string | undefined;
  try {
    someId = (await journalIds(master.page))[0];
  } finally {
    await master.context.close();
  }
  expect(someId, 'в журнале нет ни одной записи').toBeTruthy();

  await signInAsInvitedUser(page, browser);
  await page.goto(SYSTEM);
  await expect(page.getByTestId('system-room-journal'), 'человеку без права виден вход в журнал').toHaveCount(0);
  await page.goto(SYSTEM_JOURNAL);
  await expect(page.getByTestId('journal-page'), 'человек без права открыл журнал по прямому адресу').toHaveCount(0);
  await expect(page.getByTestId('journal-entry'), 'человеку без права видны записи журнала').toHaveCount(0);
  await expectSessionCarried(page, 'человек без права', async () => {
    await page.goto(HOME);
  });
  for (const path of [JOURNAL_API, `${JOURNAL_API}/${someId}`]) {
    const res = await browserFetch(page, path);
    expect([401, 403], `GET ${path} от человека без права: ${res.status}`).toContain(res.status);
  }
});

test('Т13.07, Т13.10: в журнале нет действий правки и удаления; PUT, PATCH и DELETE записи отклоняются, запись остаётся прежней', async ({ browser }) => {
  test.setTimeout(120_000);
  await ensureInstalled(browser);
  const master = await masterPage(browser);
  try {
    const p = master.page;
    await openJournal(p);
    const first = p.getByTestId('journal-entry').first();
    await expect(first, 'в журнале нет записей').toBeVisible();
    await first.click();
    await expect(p.getByTestId('journal-detail'), 'запись не открылась').toBeVisible();
    // Ни на экране, ни в записи — никаких действий изменения.
    const page = p.getByTestId('journal-page');
    await expect(page.locator('[data-testid*="edit"], [data-testid*="delete"], [data-testid*="remove"], [data-testid*="undo"], [data-testid*="rollback"]'), 'в журнале есть действие правки или удаления').toHaveCount(0);
    const detail = p.getByTestId('journal-detail');
    await expect(detail.locator('input, textarea, select, [contenteditable=""], [contenteditable="true"]'), 'в записи журнала есть поле для правки').toHaveCount(0);
    await expect(detail.locator('button, [role="button"]'), 'в записи журнала есть кнопки действий').toHaveCount(0);

    const id = (await journalIds(p))[0];
    expect(id, 'сервер журнала не отдал ни одной записи').toBeTruthy();
    const path = `${JOURNAL_API}/${id}`;
    const before = await browserFetch(p, path);
    expect(before.status, `GET ${path} от Мастера`).toBe(200);
    const original = before.text;
    const forged = { action: 'auth.sign-in', who: 'forged@example.org', change: 'подделка', when: '2001-01-01T00:00:00Z' };
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      const res = await browserFetch(p, path, method === 'DELETE' ? { method } : { method, contentType: 'application/json', body: JSON.stringify(forged) });
      expect(res.status, `${method} ${path} от Мастера не отклонён: ${res.status}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `${method} ${path}: ошибка сервера вместо отказа`).toBeLessThan(500);
    }
    const after = await browserFetch(p, path);
    expect(after.status, `после попыток правки запись ${id} пропала`).toBe(200);
    expect(after.text, `после попыток правки запись ${id} изменилась`).toBe(original);
  } finally {
    await master.context.close();
  }
});

test('Т13.18: запись «установка завершена» доступна в журнале после всех остальных действий', async ({ browser }) => {
  test.setTimeout(120_000);
  const state = await ensureInstalled(browser);
  const master = await masterPage(browser);
  try {
    const p = master.page;
    await openJournal(p);
    await applyFilters(p, { what: ACTION.installCompleted });
    await expect.poll(async () => (await readEntries(p)).length, { message: 'в журнале нет записи «установка завершена»' }).toBeGreaterThan(0);
    const entries = await readEntries(p);
    expect(entries.length, 'запись «установка завершена» не одна').toBe(1);
    const install = entries[0]!;
    expect(install.action).toBe(ACTION.installCompleted);
    expect(install.who, 'в записи установки не видно Мастера').toContain(state.email);
    // Она раньше любой другой записи прогона.
    await openJournal(p);
    await applyFilters(p, { who: state.email });
    for (const e of await readEntries(p)) {
      expect(e.when.getTime(), `запись «${e.action}» раньше записи установки`).toBeGreaterThanOrEqual(install.when.getTime());
    }
  } finally {
    await master.context.close();
  }
});
