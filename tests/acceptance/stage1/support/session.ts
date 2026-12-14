// «Кто вошёл» для приёмочных тестов карточки 1.5 (карточка 1.0, пункт 2).
//
// Решение тимлида в #32 (комментарий 7653314880): заглушки входа нет; тесты 1.5 ходят через настоящий
// вход — свежая установка, установщик создаёт Мастера, вход по почте и паролю (support/install.ts).
// Вход приглашённого человека (не Мастера) — signInAsInvitedUser в support/people.ts (карточка 1.4).

import type { Browser, BrowserContext, Page } from '@playwright/test';
import { browserFetch } from './browser-api';
import { holdMasterSession, loginAsMaster } from './install';
import { HOME } from './paths';

// Cookie входа Мастера в этом процессе: чтобы не упираться в ограничение частоты входов,
// остальные тесты процесса берут их, а не входят заново (кроме теста, которому нужен сам вход).
let masterCookies: Awaited<ReturnType<BrowserContext['cookies']>> | undefined;

/** Вход Мастера; страница остаётся там, куда привёл вход (fresh: заново через Э01, иначе — сразу на Э10). */
export async function signInAsMaster(page: Page, browser: Browser, { fresh = false } = {}): Promise<void> {
  if (masterCookies && !fresh) {
    await holdMasterSession(page.context());
    await page.context().addCookies(masterCookies);
    await page.goto(HOME);
    // Сессию мог погасить выход (Т04.23) или восстановление запасным кодом: проверяем по серверу, иначе входим заново.
    const me = await browserFetch(page, '/api/me');
    if (me.status >= 200 && me.status < 300) return;
  }
  await loginAsMaster(page, browser);
  masterCookies = await page.context().cookies();
}
