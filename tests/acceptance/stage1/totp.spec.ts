import { createHmac } from 'node:crypto';
import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, expectSignedIn, holdMasterSession, readState, submitLogin } from './support/install';
import { HOME, SYSTEM, SYSTEM_SECURITY } from './support/paths';
import { signInAsMaster } from './support/session';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0: строка Т03.10 карточки 1.8 (#33). Решение тимлида — #28, комментарий 7657500271:
// по прототипу (Э88 «Безопасность», вкладка «Вход») это один переключатель на всю установку; после включения код
// из приложения нужен всем, включая Мастера; каждый при следующем входе видит свой секрет и подтверждает кодом.
// Готово, когда (ТЗ): «В свежей установке код не спрашивается; после включения вход без кода не проходит».
//
// Переключатель общий: пока он включён, любой вход паролем в других тестах прогона потребовал бы код. Поэтому
// файл идёт отдельным шагом CI после общего прогона, с TOTP_SWITCH=1 и одним исполнителем (как тест двух установок
// с TWO_INSTALLS=1); в общем прогоне он пропускается. Тесты файла идут по порядку, последний выключает переключатель,
// а afterAll выключает его ещё раз на случай падения посередине. Код тест считает сам по секрету (RFC 6238, SHA-1,
// 30 с, 6 цифр), без зависимостей. Пометки «ждём падения» — под карточкой 1.8.

// Только --workers=1: файлы totp.spec.ts и journal-totp.spec.ts делят один переключатель установки (решение тимлида: #28, комментарий 7697601273, пункт «г»).
test.skip(process.env.TOTP_SWITCH !== '1', 'тест кода из приложения идёт отдельным шагом CI с TOTP_SWITCH=1 (переключатель общий на установку)');
test.describe.configure({ mode: 'default' });

function base32(s: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of s.toUpperCase().replace(/[\s=-]/g, '')) {
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error(`секрет не в base32: «${ch}»`);
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function totp(secret: string, at = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac('sha1', base32(secret)).update(counter).digest();
  const off = h[h.length - 1]! & 0x0f;
  const n = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(n % 1_000_000).padStart(6, '0');
}

/** Окно (30 с) последнего введённого в Систему кода: использованный код второй раз не принимается (карточка 1.8, #68 7679850384). */
let lastUsedWindow = -1;

/**
 * Код для ввода: из окна новее последнего введённого (иначе ждём следующего окна)
 * и с запасом не меньше 5 с до смены окна. Окно запоминается как использованное.
 */
async function freshCode(secret: string): Promise<string> {
  for (;;) {
    const now = Date.now();
    const window = Math.floor(now / 30_000);
    const left = 30_000 - (now % 30_000);
    if (window > lastUsedWindow && left >= 5_000) {
      lastUsedWindow = window;
      return totp(secret, now);
    }
    await new Promise((r) => setTimeout(r, left + 200));
  }
}

/** Секрет из ссылки otpauth:// или из текста элемента. */
async function readSecret(page: Page): Promise<string> {
  const el = page.getByTestId('totp-secret');
  await expect(el, 'при первом входе после включения не показан секрет для приложения').toBeVisible();
  const raw = (await el.getAttribute('data-secret')) ?? (await el.innerText());
  const fromUri = raw.match(/secret=([A-Z2-7=]+)/i)?.[1];
  const secret = (fromUri ?? raw).replace(/\s+/g, '');
  expect(secret, `секрет не в base32: «${raw.slice(0, 60)}»`).toMatch(/^[A-Z2-7=]{16,}$/i);
  return secret;
}

async function setSwitch(page: Page, on: boolean): Promise<void> {
  await page.goto(SYSTEM);
  await page.getByTestId('system-room-security').click();
  await expect
    .poll(() => new URL(page.url()).pathname, {
      message: 'комната «Безопасность» не открылась',
    })
    .toBe(SYSTEM_SECURITY);
  await page.getByTestId('security-tab-login').click();
  const state = page.getByTestId('security-totp-state');
  if ((await state.getAttribute('data-on')) === String(on)) return;
  await page.getByTestId(on ? 'security-totp-enable' : 'security-totp-disable').click();
  await expect(state, `переключатель кода из приложения не стал ${on ? 'включён' : 'выключен'}`).toHaveAttribute('data-on', String(on));
}

let secret: string | undefined;
let masterSession: Page | undefined;

async function passwordStep(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: baseUrl() });
  const page = await context.newPage();
  // Доля читателя до чтения пароля: восстановление в другом процессе меняет пароль и гасит сессии Мастера.
  await holdMasterSession(context);
  const s = readState();
  await submitLogin(page, s.email, s.password);
  return page;
}

test.afterAll(async ({ browser }) => {
  test.setTimeout(90_000); // ожидание следующего окна кода — до 30 с
  // Страховка: переключатель не должен остаться включённым после файла.
  if (!masterSession) return;
  try {
    await setSwitch(masterSession, false);
  } catch {
    if (secret) {
      const page = await passwordStep(browser);
      await page.getByTestId('login-totp-code').fill(await freshCode(secret));
      await page.getByTestId('login-totp-submit').click();
      await setSwitch(page, false).catch(() => undefined);
    }
  }
});

test('Т03.10: в свежей установке код из приложения не спрашивается и переключатель выключен', async ({ browser, page }) => {
  await signInAsMaster(page, browser); // установка прогона
  const login = await passwordStep(browser);
  await expectSignedIn(login);
  await expect(login.getByTestId('login-totp-code'), 'в свежей установке спрошен код из приложения').toHaveCount(0);
  masterSession = login;
  // Переключатель в Э88 есть и по умолчанию выключен.
  await login.goto(SYSTEM);
  await login.getByTestId('system-room-security').click();
  await expect.poll(() => new URL(login.url()).pathname, { message: 'комната «Безопасность» не открылась' }).toBe(SYSTEM_SECURITY);
  await login.getByTestId('security-tab-login').click();
  await expect(login.getByTestId('security-totp-state'), 'в свежей установке код из приложения не выключен').toHaveAttribute('data-on', 'false');
});

test('Т03.10: после включения Мастером вход без кода не проходит, с кодом из приложения проходит', async ({ browser }) => {
  test.setTimeout(120_000); // два кода подряд: второй ждёт следующего 30-секундного окна
  expect(masterSession, 'нет сессии Мастера из предыдущего теста').toBeTruthy();
  await setSwitch(masterSession!, true);

  // Первый вход после включения: секрет показан, без подтверждения кодом входа нет.
  const first = await passwordStep(browser);
  secret = await readSecret(first);
  await first.goto(HOME);
  await expect(first.getByTestId('home'), 'после включения вошёл без кода, не подтвердив секрет').toHaveCount(0);

  const enroll = await passwordStep(browser);
  secret = await readSecret(enroll);
  await enroll.getByTestId('login-totp-code').fill(await freshCode(secret));
  await enroll.getByTestId('login-totp-submit').click();
  await expectSignedIn(enroll);

  // Следующий вход: после пароля — шаг кода; без кода и с неверным кодом не входит.
  const noCode = await passwordStep(browser);
  await expect(noCode.getByTestId('login-totp-code'), 'после пароля нет шага кода из приложения').toBeVisible();
  await noCode.goto(HOME);
  await expect(noCode.getByTestId('home'), 'вошёл паролем без кода').toHaveCount(0);

  const wrong = await passwordStep(browser);
  const good = totp(secret);
  await wrong.getByTestId('login-totp-code').fill(good === '000000' ? '111111' : '000000');
  await wrong.getByTestId('login-totp-submit').click();
  await wrong.goto(HOME);
  await expect(wrong.getByTestId('home'), 'вошёл с неверным кодом').toHaveCount(0);

  const right = await passwordStep(browser);
  await right.getByTestId('login-totp-code').fill(await freshCode(secret));
  await right.getByTestId('login-totp-submit').click();
  await expectSignedIn(right);
  masterSession = right;
});

test('Т03.10: после выключения вход снова идёт без кода', async ({ browser }) => {
  expect(masterSession, 'нет сессии Мастера из предыдущего теста').toBeTruthy();
  await setSwitch(masterSession!, false);
  const login = await passwordStep(browser);
  await expectSignedIn(login);
  await expect(login.getByTestId('login-totp-code'), 'после выключения всё ещё спрошен код').toHaveCount(0);
});
