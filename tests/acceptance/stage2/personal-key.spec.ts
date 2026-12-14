import { request as playwrightRequest } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled } from '../stage1/support/install';
import { signInAsInvitedUser } from '../stage1/support/people';
import { browserFetch } from '../stage1/support/browser-api';
import { PERSONAL_KEY_API, PERSONAL_KEY_OPEN_API, PERSONAL_KEY_SELFTEST_API } from './support/paths';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 3б (#74, задание тимлида 7701198585): код личного — карточка 2.4 (#133, уточнения 7701738744).
// Здесь, на общей установке, только права: адреса кода личного — только Мастер (иначе 403), без входа 401.
// Код личного на общей установке тест не создаёт и хранилище не перезапускает: это делает тест на своей установке H
// в stage1/two-installs.spec.ts. Пометка «ждём падения» — в tests/expected-fail.json под «2.4».

test('Т08.29, Т11.03: адреса кода личного — только Мастер: человек без этого права получает 403, без входа 401', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await signInAsInvitedUser(page, browser);
  const requests = [
    ['GET', PERSONAL_KEY_API, undefined],
    ['POST', PERSONAL_KEY_API, {}],
    ['POST', PERSONAL_KEY_OPEN_API, { code: 'not-a-code' }],
    ['POST', PERSONAL_KEY_SELFTEST_API, {}],
  ] as const;
  for (const [method, path, body] of requests) {
    const res = await browserFetch(page, path, body === undefined ? { method } : { method, contentType: 'application/json', body: JSON.stringify(body) });
    expect(res.status, `не-Мастер: ${method} ${path} не отклонён 403`).toBe(403);
  }
  const anon = await playwrightRequest.newContext({ baseURL: baseUrl() });
  try {
    for (const [method, path, body] of requests) {
      const res = await anon.fetch(path, { method, maxRedirects: 0, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, data: JSON.stringify(body) }) });
      expect(res.status(), `без входа ${method} ${path} не ответил 401`).toBe(401);
    }
  } finally {
    await anon.dispose();
  }
});
