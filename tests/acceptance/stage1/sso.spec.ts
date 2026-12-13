import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, stateDir, withLock } from './support/install';
import { masterPage } from './support/people';
import { HOME, LOGIN, SYSTEM, SYSTEM_SERVICES } from './support/paths';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0: строки Т03.02 и Т03.03 карточки 1.8 «Вход через Google и Microsoft, код из приложения» (#33).
// Решение тимлида о схеме проверки — #28, комментарий 7657500271.
// Настоящий вход аккаунтом Google/Microsoft в тесте невозможен, поэтому проверяется всё до страницы поставщика
// и после неё: Мастер вносит client id и secret в «Сторонних сервисах» (Э84: services-google, services-microsoft);
// пока служба не настроена, кнопки на входе нет (проверяется перед первой настройкой в прогоне); после — кнопка ведёт на страницу входа поставщика (OAuth/OIDC,
// response_type=code, state, redirect_uri на эту Систему); ответ с чужим state не впускает.
// Т03.03 «войти можно с некорпоративного аккаунта»: у Google нет ограничения домена (hd=), у Microsoft тенант common.
// Запросы к поставщикам перехватываются в браузере и наружу не уходят. Пометки — под карточкой 1.8.

type Provider = {
  name: 'google' | 'microsoft';
  host: string;
};
const GOOGLE: Provider = { name: 'google', host: 'accounts.google.com' };
const MICROSOFT: Provider = {
  name: 'microsoft',
  host: 'login.microsoftonline.com',
};

/** Отметка прогона «служба уже настраивалась» (до первой настройки кнопки на входе быть не должно). */
const configuredMark = (p: Provider) => join(stateDir(), `sso-configured-${p.name}`);

/** Э80 → «Сторонние сервисы» → служба входа: вносит client id и secret. Вызывать под замком «sso». */
async function configure(page: Page, p: Provider, clientId: string): Promise<void> {
  if (!existsSync(configuredMark(p))) {
    // Первая настройка в этом прогоне: до неё кнопки поставщика на входе нет.
    const anon = await page.context().browser()!.newContext({ baseURL: baseUrl() });
    try {
      const login = await anon.newPage();
      await login.goto(LOGIN);
      await expect(login.getByTestId('login-form'), 'экран входа не открылся').toBeVisible();
      await expect(login.getByTestId(`login-${p.name}`), `кнопка ${p.name} видна, хотя служба входа не настроена`).toHaveCount(0);
    } finally {
      await anon.close();
    }
  }
  await page.goto(SYSTEM);
  await page.getByTestId('system-room-services').click();
  await expect
    .poll(() => new URL(page.url()).pathname, {
      message: '«Сторонние сервисы» не открылись',
    })
    .toBe(SYSTEM_SERVICES);
  await page.getByTestId(`services-${p.name}`).click();
  await page.getByTestId(`${p.name}-client-id`).fill(clientId);
  await page.getByTestId(`${p.name}-client-secret`).fill(`secret-${randomBytes(12).toString('hex')}`);
  await page.getByTestId(`${p.name}-save`).click();
  await expect(page.getByTestId(`${p.name}-saved`), `настройки входа ${p.name} не сохранились`).toBeVisible();
  writeFileSync(configuredMark(p), '1', { mode: 0o600 });
}

/** Нажимает кнопку поставщика на входе и возвращает адрес, куда Система отправила браузер (перехвачен). */
async function authorizeUrl(context: BrowserContext, p: Provider): Promise<URL> {
  let captured: string | undefined;
  await context.route(`https://${p.host}/**`, (route) => {
    captured ??= route.request().url();
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<p>provider stub</p>',
    });
  });
  const page = await context.newPage();
  await page.goto(LOGIN);
  await page.getByTestId(`login-${p.name}`).click();
  await expect
    .poll(() => captured, {
      message: `кнопка ${p.name} не повела на ${p.host}`,
    })
    .toBeTruthy();
  return new URL(captured!);
}

for (const p of [GOOGLE, MICROSOFT]) {
  const label = p.name === 'google' ? 'Google' : 'Microsoft';
  test(`Т03.02: вход кнопкой ${label} — кнопка появляется после настройки и ведёт на вход ${label} с возвратом в Систему`, async ({ browser }) => {
    await withLock('sso', async () => {
      const master = await masterPage(browser);
      const anon = await browser.newContext({ baseURL: baseUrl() });
      try {
        const clientId = `client-${randomBytes(6).toString('hex')}`;
        await configure(master.page, p, clientId);
        const u = await authorizeUrl(anon, p);
        expect(u.searchParams.get('client_id'), 'client_id не тот, что внесён в настройках').toBe(clientId);
        expect(u.searchParams.get('response_type'), 'response_type не code').toBe('code');
        expect(u.searchParams.get('state'), 'нет state').toBeTruthy();
        expect(u.searchParams.get('scope') ?? '', 'в scope нет openid').toMatch(/\bopenid\b/);
        const redirect = new URL(u.searchParams.get('redirect_uri') ?? 'about:blank');
        expect(redirect.origin, 'redirect_uri ведёт не в эту Систему').toBe(new URL(baseUrl()).origin);

        // Ответ поставщика с чужим state не впускает.
        const back = await anon.newPage();
        redirect.searchParams.set('code', `code-${randomBytes(6).toString('hex')}`);
        redirect.searchParams.set('state', `forged-${randomBytes(6).toString('hex')}`);
        await back.goto(redirect.toString()).catch(() => null);
        await back.goto(HOME);
        await expect(back.getByTestId('home'), 'ответ с чужим state впустил в Систему').toHaveCount(0);
      } finally {
        await anon.close();
        await master.context.close();
      }
    });
  });

  test(`Т03.03: кнопка ${label} пускает и личный, некорпоративный аккаунт`, async ({ browser }) => {
    await withLock('sso', async () => {
      const master = await masterPage(browser);
      const anon = await browser.newContext({ baseURL: baseUrl() });
      try {
        await configure(master.page, p, `client-${randomBytes(6).toString('hex')}`);
        const u = await authorizeUrl(anon, p);
        if (p.name === 'google') {
          expect(u.searchParams.has('hd'), 'вход Google ограничен доменом компании (hd=)').toBe(false);
        } else {
          expect(u.pathname.split('/')[1], 'вход Microsoft не через тенант common — личные аккаунты не войдут').toBe('common');
        }
      } finally {
        await anon.close();
        await master.context.close();
      }
    });
  });
}
