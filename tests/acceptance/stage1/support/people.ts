// Приглашения и почта для приёмочных тестов (карточка 1.0, пункт 3: карточки 1.4 и 1.6).
//
// Ссылку приглашения тест берёт одним из двух путей карточки 1.4:
//  - пока почтовый сервис не подключён, Мастер после «Пригласить» видит ссылку (Т03.13);
//  - когда подключён, ссылка приходит письмом на тестовый SMTP-приёмник (support/smtp.ts).
// Почтовые настройки Системы одни на весь прогон, а приёмник живёт в своём процессе Playwright,
// поэтому всё, что настраивает почту и ждёт письмо, идёт под замком «mail»: под ним процесс
// направляет почту Системы на свой приёмник и только потом приглашает.

import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect } from '../../../support/test';
import { baseUrl, expectSignedIn, newPassword, stateDir, submitLogin, withLock } from './install';
import { browserFetch } from './browser-api';
import { HOME, SYSTEM, SYSTEM_PEOPLE, SYSTEM_SERVICES } from './paths';
import { signInAsMaster } from './session';
import { linkFrom, startReceiver, type Mail, type Receiver } from './smtp';

let receiver: Receiver | undefined;

export async function getReceiver(): Promise<Receiver> {
  receiver ??= await startReceiver();
  return receiver;
}

export type MailSettings = { user: string; key: string; from: string };

export function newMailSettings(): MailSettings {
  return { user: `mailer-${randomBytes(3).toString('hex')}`, key: `key-${randomBytes(12).toString('hex')}`, from: 'system@company.example.com' };
}

export function externalEmail(prefix: string): string {
  // Внешний, не корпоративный адрес (Т03.04).
  return `${prefix}-${randomBytes(4).toString('hex')}@outside.example.net`;
}

/** Э80 → «Сторонние сервисы» (Э84) → «Почтовый сервис». */
export async function openMailService(page: Page): Promise<void> {
  await page.goto(SYSTEM);
  await page.getByTestId('system-room-services').click();
  await expect.poll(() => new URL(page.url()).pathname, { message: 'комната «Сторонние сервисы» не открылась' }).toBe(SYSTEM_SERVICES);
  await page.getByTestId('services-mail').click();
  await expect(page.getByTestId('mail-host'), 'не открылась форма почтового сервиса').toBeVisible();
}

// Куда сейчас направлена почта Системы: пишет configureMail под замком «mail» (сначала «неизвестно»,
// после сохранения — адрес приёмника). По этой записи inviteLink приглашает один раз, а не два:
// предел приглашений Мастера (30 в час) на весь прогон общий, лишнее приглашение его съедает.
const MAIL_TARGET = () => join(stateDir(), 'mail-target.json');
type MailTarget = { pid: number; host: string; port: number; cert: string } | { unknown: true };

function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Почта Системы направлена на приёмник этого процесса и с его сертификатом (по записи configureMail). */
function mailIsMine(rx: Receiver | undefined): boolean {
  const target = readJson<MailTarget>(MAIL_TARGET());
  return !!rx && !!target && !('unknown' in target) && target.pid === process.pid && target.host === rx.host && target.port === rx.port && target.cert === rx.certPem;
}

/**
 * Направляет почту Системы на приёмник (по умолчанию — приёмник этого процесса). Вызывать под замком «mail».
 * В поле «сертификат сервера (PEM)» (Т01.19) идёт сертификат приёмника; cert = '' оставляет поле пустым.
 */
export async function configureMail(page: Page, settings: MailSettings, rx?: Receiver, cert?: string): Promise<void> {
  const target = rx ?? (await getReceiver());
  writeJson(MAIL_TARGET(), { unknown: true } satisfies MailTarget);
  await openMailService(page);
  await page.getByTestId('mail-host').fill(target.host);
  await page.getByTestId('mail-port').fill(String(target.port));
  await page.getByTestId('mail-user').fill(settings.user);
  await page.getByTestId('mail-key').fill(settings.key);
  await page.getByTestId('mail-from').fill(settings.from);
  await page.getByTestId('mail-server-cert').fill(cert ?? target.certPem);
  await page.getByTestId('mail-save').click();
  await expect(page.getByTestId('mail-saved'), 'настройки почты не сохранились').toBeVisible();
  writeJson(MAIL_TARGET(), { pid: process.pid, host: target.host, port: target.port, cert: cert ?? target.certPem } satisfies MailTarget);
}

/** Э81: «Пригласить» на адрес. */
export async function invite(page: Page, email: string): Promise<void> {
  await page.goto(SYSTEM_PEOPLE);
  await page.getByTestId('people-invite-email').fill(email);
  await page.getByTestId('people-invite').click();
}

/** Ссылка, которую Мастер видит, пока почта не подключена; undefined, если её нет. */
export async function shownInviteLink(page: Page, timeout = 3_000): Promise<string | undefined> {
  const link = page.getByTestId('people-invite-link');
  const sent = page.getByTestId('people-invite-sent');
  const which = await Promise.race([
    link.waitFor({ state: 'visible', timeout }).then(() => 'link' as const, () => 'none' as const),
    sent.waitFor({ state: 'visible', timeout }).then(() => 'sent' as const, () => 'none' as const),
  ]);
  if (which !== 'link') return undefined;
  const tag = await link.evaluate((el) => el.tagName.toLowerCase());
  const text = tag === 'input' || tag === 'textarea' ? await link.inputValue() : await link.innerText();
  return text.trim();
}

/** Приглашает по почте: под замком направляет почту на свой приёмник, приглашает, ждёт письмо. */
export async function inviteByMail(page: Page, email: string, settings = newMailSettings()): Promise<Mail> {
  return withLock('mail', async () => {
    const rx = await getReceiver();
    await configureMail(page, settings);
    const since = rx.mails.length;
    await invite(page, email);
    await expect(page.getByTestId('people-invite-sent'), 'после «Пригласить» нет отметки «письмо отправлено»').toBeVisible();
    return rx.waitFor(email, since);
  });
}

/** Ссылка, переведённая на адрес проверяемой Системы (путь и запрос те же). */
export function toBase(link: string): string {
  const u = new URL(link, baseUrl());
  return new URL(u.pathname + u.search + u.hash, baseUrl()).toString();
}

/**
 * Ссылка приглашения любым из двух путей карточки 1.4 (см. начало файла), одним приглашением:
 * если почта уже подключена (кем-то в прогоне), сначала направляет её на свой приёмник, потом приглашает.
 * Запасной путь — когда записи нет, а Система всё же шлёт письмо — стоит второго приглашения.
 */
export async function inviteLink(page: Page, email: string): Promise<string> {
  return withLock('mail', async () => {
    if (readJson<MailTarget>(MAIL_TARGET())) {
      const rx = await getReceiver();
      if (!mailIsMine(rx)) await configureMail(page, newMailSettings());
      const since = rx.mails.length;
      await invite(page, email);
      return linkFrom(await rx.waitFor(email, since), baseUrl());
    }
    await invite(page, email);
    const shown = await shownInviteLink(page);
    if (shown) return toBase(shown);
    const rx = await getReceiver();
    await configureMail(page, newMailSettings());
    const since = rx.mails.length;
    await invite(page, email); // повторное приглашение гасит прежнюю ссылку, новая придёт письмом
    return linkFrom(await rx.waitFor(email, since), baseUrl());
  });
}

/** Страница Мастера в отдельном контексте браузера. */
export async function masterPage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: baseUrl() });
  const page = await context.newPage();
  await signInAsMaster(page, browser);
  return { context, page };
}

/** Э02: открывает ссылку в новом контексте, задаёт пароль и входит. Контекст закрывает вызывающий. Адрес Системы — из
 *  самой ссылки: в тестах со своей установкой (two-installs) общего BASE_URL нет. */
export async function acceptInvitation(
  browser: Browser,
  link: string,
  onInvitePage?: (page: Page) => Promise<void>,
): Promise<{ context: BrowserContext; page: Page; password: string }> {
  const context = await browser.newContext({ baseURL: new URL(link).origin });
  const page = await context.newPage();
  await page.goto(link);
  await expect(page.getByTestId('invite-password'), 'по ссылке приглашения нет поля пароля (Э02)').toBeVisible();
  if (onInvitePage) await onInvitePage(page);
  const password = newPassword();
  await page.getByTestId('invite-password').fill(password);
  await page.getByTestId('invite-submit').click();
  // Со страницы приглашения уводит только принятый сервером ответ. Без этого ожидания проверка входа проходит сразу
  // (формы входа на Э02 нет), и тест входит раньше, чем человек записан: «Wrong email or password.».
  await expect
    .poll(() => new URL(page.url()).pathname, { message: 'после принятия приглашения страница приглашения не сменилась' })
    .not.toBe(new URL(link).pathname);
  await expectSignedIn(page);
  return { context, page, password };
}

export type Person = { email: string; password: string };

/** Новый приглашённый человек (не Мастер), уже задавший пароль. */
export async function newInvitedPerson(browser: Browser, prefix = 'person'): Promise<Person> {
  const email = externalEmail(prefix);
  const master = await masterPage(browser);
  let link: string;
  try {
    link = await inviteLink(master.page, email);
  } finally {
    await master.context.close();
  }
  const accepted = await acceptInvitation(browser, link);
  await accepted.context.close();
  return { email, password: accepted.password };
}

let invited: Person | undefined;
const INVITED = () => join(stateDir(), 'invited.json');

/**
 * Приглашённый человек прогона без права на раздел «Система», без входа.
 * Человек один на весь прогон (общий для процессов, запись в каталоге прогона): правило #28 —
 * новое приглашение делает только тест самого приглашения, остальным нужен готовый человек.
 * Человек общий, поэтому его настройки не меняет никто, кроме Т04.32 (appearance.spec: первый случай ждёт,
 * что своего языка у него ещё нет, второй задаёт EN).
 */
export async function invitedPerson(browser: Browser): Promise<Person> {
  invited ??= await withLock('invited', async () => {
    const saved = readJson<Person>(INVITED());
    if (saved) return saved;
    const person = await newInvitedPerson(browser, 'invited');
    writeJson(INVITED(), person);
    return person;
  });
  return invited;
}

// Cookie входа приглашённого в этом процессе (карточка 2.17, #167, решение 7898481147). Вход по паролю — 20 в минуту
// на пару «адрес + почта» (RULES.signIn), а полный прогон входил этим человеком 21 раз. Поэтому тесты процесса берут
// вошедшую сессию, как у Мастера (signInAsMaster), а заново входят только тесты самого входа (fresh).
let invitedCookies: Awaited<ReturnType<BrowserContext['cookies']>> | undefined;

/** Вход приглашённого человека; страница — после входа (fresh: заново через Э01, иначе — вошедшая сессия процесса). */
export async function signInAsInvitedUser(page: Page, browser: Browser, { fresh = false } = {}): Promise<Person> {
  const person = await invitedPerson(browser);
  if (invitedCookies && !fresh) {
    await page.context().addCookies(invitedCookies);
    await page.goto(HOME);
    // Сессию сверяем по серверу; погашена — входим заново.
    const me = await browserFetch(page, '/api/me');
    if (me.status >= 200 && me.status < 300) return person;
  }
  await submitLogin(page, person.email, person.password);
  await expectSignedIn(page);
  invitedCookies = await page.context().cookies();
  return person;
}
