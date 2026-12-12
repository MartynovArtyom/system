// «Кто вошёл» для приёмочных тестов карточки 1.5 (карточка 1.0, пункт 2).
//
// Решение тимлида в #32 (комментарий 7653314880): заглушки входа нет; тесты 1.5 ходят через настоящий
// вход — свежая установка, установщик создаёт Мастера, вход по почте и паролю (support/install.ts).
// Человек без права на раздел «Система» появится с приглашениями (карточка 1.4): до тех пор
// signInAsInvitedUser падает с причиной, а зависящий тест помечен «ждём падения» под карточкой 1.4.

import type { Browser, BrowserContext, Page } from '@playwright/test';
import { loginAsMaster } from './install';
import { HOME } from './paths';

// Cookie входа Мастера в этом процессе: чтобы не упираться в ограничение частоты входов,
// остальные тесты процесса берут их, а не входят заново (кроме теста, которому нужен сам вход).
let masterCookies: Awaited<ReturnType<BrowserContext['cookies']>> | undefined;

/** Вход Мастера; страница остаётся там, куда привёл вход (fresh: заново через Э01, иначе — сразу на Э10). */
export async function signInAsMaster(page: Page, browser: Browser, { fresh = false } = {}): Promise<void> {
  if (masterCookies && !fresh) {
    await page.context().addCookies(masterCookies);
    await page.goto(HOME);
    return;
  }
  await loginAsMaster(page, browser);
  masterCookies = await page.context().cookies();
}

/** Вход приглашённого человека без права на раздел «Система». Появится с тестами карточки 1.4. */
export async function signInAsInvitedUser(page: Page, browser: Browser): Promise<void> {
  void page;
  void browser;
  throw new Error('второго человека пока нет: приглашения — карточка 1.4; вход приглашённого допишут тесты 1.4');
}
