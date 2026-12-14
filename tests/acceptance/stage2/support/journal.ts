// Помощники приёмочных тестов журнала (карточка 2.0, блок 1; код — карточка 2.2).
// Договор с кодом: #74, комментарий 7680251131 (принят тимлидом в 7680255927):
// Э87 по адресу /system/journal, вход «Система» → system-room-journal; лента journal-entry с data-id и data-action,
// фильтры journal-filter-who / -what / -from / -to, поиск journal-search, «Сбросить фильтры» journal-filter-reset,
// запись справа journal-detail (who, when, change).

import type { Locator, Page } from '@playwright/test';
import { expect } from '../../../support/test';
import { SYSTEM } from '../../stage1/support/paths';
import { SYSTEM_JOURNAL } from './paths';

/** Коды видов действий этапа 2 (data-action и значения фильтра «что»). */
export const ACTION = {
  installCompleted: 'install.completed',
  signIn: 'auth.sign-in',
  signOut: 'auth.sign-out',
  signInFailed: 'auth.sign-in-failed',
  inviteCreated: 'invite.created',
  inviteAccepted: 'invite.accepted',
  settingsChanged: 'settings.changed',
  recovered: 'auth.recovered',
} as const;

/** Э87 через раздел «Система»: «Система» → «Журнал». */
export async function openJournal(page: Page): Promise<void> {
  await page.goto(SYSTEM);
  await page.getByTestId('system-room-journal').click();
  await expect.poll(() => new URL(page.url()).pathname, { message: 'комната «Журнал» не открылась' }).toBe(SYSTEM_JOURNAL);
  await expect(page.getByTestId('journal-page'), 'нет экрана журнала (Э87)').toBeVisible();
}

export type Filters = { search?: string; who?: string; what?: string; from?: Date; to?: Date };

/** Значение для поля даты/времени в часовом поясе браузера (поле может быть date или datetime-local). */
async function dateValue(input: Locator, at: Date): Promise<string> {
  return input.evaluate((el, ms) => {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return (el as HTMLInputElement).type === 'date' ? day : `${day}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }, at.getTime());
}

/** Ставит фильтры и поиск на открытом Э87 (незаданные не трогает). */
export async function applyFilters(page: Page, f: Filters): Promise<void> {
  if (f.search !== undefined) {
    await page.getByTestId('journal-search').fill(f.search);
    await page.getByTestId('journal-search').press('Enter');
  }
  if (f.who !== undefined) {
    await page.getByTestId('journal-filter-who').fill(f.who);
    await page.getByTestId('journal-filter-who').press('Enter');
  }
  if (f.what !== undefined) await page.getByTestId('journal-filter-what').selectOption(f.what);
  for (const [id, at] of [
    ['journal-filter-from', f.from],
    ['journal-filter-to', f.to],
  ] as const) {
    if (at === undefined) continue;
    const input = page.getByTestId(id);
    await input.fill(await dateValue(input, at));
    await input.press('Enter');
  }
}

export type Entry = { id: string; action: string; who: string; when: Date; row: Locator };

/** Строки ленты, как они видны сейчас. */
export async function readEntries(page: Page): Promise<Entry[]> {
  const rows = page.getByTestId('journal-entry');
  const out: Entry[] = [];
  for (const row of await rows.all()) {
    const when = await row.getByTestId('journal-entry-when').getAttribute('datetime');
    out.push({
      id: (await row.getAttribute('data-id')) ?? '',
      action: (await row.getAttribute('data-action')) ?? '',
      who: (await row.getByTestId('journal-entry-who').innerText()).trim(),
      when: new Date(when ?? 'invalid'),
      row,
    });
  }
  return out;
}

/**
 * Ищет на Э87 запись вида action от человека who не раньше since (с запасом на часы): фильтры «что» и «кто».
 * Запись может появиться не сразу — до 20 с с повторным открытием журнала.
 */
export async function findEntry(page: Page, action: string, who: string, since: Date): Promise<Entry> {
  const deadline = Date.now() + 20_000;
  let seen: Entry[];
  for (;;) {
    await openJournal(page);
    await applyFilters(page, { what: action, who });
    await page.waitForTimeout(500);
    seen = await readEntries(page);
    const hit = seen.find((e) => e.action === action && e.who.includes(who) && e.when.getTime() >= since.getTime() - 60_000);
    if (hit) return hit;
    if (Date.now() > deadline) break;
    await page.waitForTimeout(1_500);
  }
  throw new Error(
    `в журнале нет записи «${action}» от ${who} после ${since.toISOString()}; видно: ` +
      (seen.map((e) => `${e.action}/${e.who}/${Number.isNaN(e.when.getTime()) ? '?' : e.when.toISOString()}`).join(', ') || 'ничего'),
  );
}

/** Т13.04 (и Т13.01): в записи видно, что изменилось, кто и когда — и в строке, и в записи справа. */
export async function expectWhatWhoWhen(page: Page, entry: Entry, who: string, since: Date): Promise<void> {
  expect(entry.id, `у записи «${entry.action}» нет data-id`).toMatch(/^[0-9a-f-]{36}$/i);
  expect(entry.who, `в строке «${entry.action}» не видно, кто`).toContain(who);
  expect(Number.isNaN(entry.when.getTime()), `в строке «${entry.action}» нет времени (<time datetime>)`).toBe(false);
  expect(entry.when.getTime(), `время записи «${entry.action}» раньше действия`).toBeGreaterThanOrEqual(since.getTime() - 60_000);
  expect(entry.when.getTime(), `время записи «${entry.action}» в будущем`).toBeLessThanOrEqual(Date.now() + 60_000);
  expect((await entry.row.getByTestId('journal-entry-what').innerText()).trim(), `в строке «${entry.action}» не видно, что`).not.toBe('');

  await entry.row.click();
  const detail = page.getByTestId('journal-detail');
  await expect(detail, `запись «${entry.action}» не открылась справа`).toBeVisible();
  await expect(detail.getByTestId('journal-detail-who'), `в записи «${entry.action}» не видно, кто`).toContainText(who);
  const when = await detail.getByTestId('journal-detail-when').getAttribute('datetime');
  expect(Number.isNaN(new Date(when ?? 'invalid').getTime()), `в записи «${entry.action}» нет времени`).toBe(false);
  const change = (await detail.getByTestId('journal-detail-change').innerText()).trim();
  expect(change, `в записи «${entry.action}» не видно, что изменилось`).not.toBe('');
}
