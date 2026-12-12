import { expect, test } from '../../support/test';

// Карточка 0.2, этап 0. Строка ТЗ: Т01.18 «Система показывает свою текущую версию».
// Проверяет то, что обещает карточка 0.1: страница по BASE_URL показывает
// «Система, версия <полный хеш>», хеш совпадает с EXPECTED_SHA, /health отвечает 200.
// Тест «открыт по https» идёт только с REQUIRE_HTTPS=1 (живой адрес, сверка этапа, карточка 0.6);
// локально на docker compose адрес http.
// Пометки «ждём падения» — в tests/expected-fail.json по полным названиям тестов ниже.

const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/; // полный хеш git: SHA-1 (40) или SHA-256 (64 знака)
const VERSION_TEXT = /Система, версия ([0-9a-f]{40}(?:[0-9a-f]{24})?)\b/;

function requireBaseUrl(): string {
  const url = process.env.BASE_URL;
  expect(url, 'переменная BASE_URL не задана').toBeTruthy();
  return url as string;
}

function requireExpectedSha(): string {
  const sha = (process.env.EXPECTED_SHA ?? '').trim().toLowerCase();
  expect(sha, 'EXPECTED_SHA должен быть полным хешем правки (40 или 64 шестнадцатеричных знака)').toMatch(FULL_SHA);
  return sha;
}

test('Т01.18: адрес Системы открыт по https', async ({ page }) => {
  test.skip(process.env.REQUIRE_HTTPS !== '1', 'проверка https идёт только с REQUIRE_HTTPS=1 (живой адрес)');
  const url = requireBaseUrl();
  expect(new URL(url).protocol, 'BASE_URL должен начинаться с https://').toBe('https:');

  // Недоверенный сертификат роняет переход: ignoreHTTPSErrors здесь не включается.
  const response = await page.goto('/');
  expect(response, 'страница не ответила').not.toBeNull();
  expect(response!.ok(), `статус ответа ${response!.status()}`).toBe(true);
  expect(new URL(page.url()).protocol, 'после переходов страница ушла с https').toBe('https:');
  expect(await response!.securityDetails(), 'нет данных о TLS-соединении').not.toBeNull();
});

test('Т01.18: страница показывает «Система, версия <полный хеш>», и хеш равен EXPECTED_SHA', async ({ page }) => {
  requireBaseUrl();
  const sha = requireExpectedSha();

  const response = await page.goto('/');
  expect(response?.ok(), `страница не открылась, статус ${response?.status()}`).toBe(true);

  await expect(page.getByText(/Система, версия/), 'на странице нет надписи «Система, версия …»').toBeVisible();

  const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  const found = text.match(VERSION_TEXT);
  expect(found, `после «Система, версия» нет полного хеша; начало текста страницы: ${text.slice(0, 200)}`).not.toBeNull();
  expect(found![1], 'на странице другая версия, не та, что собрана').toBe(sha);
});

test('Т01.18: /health отвечает 200', async ({ request }) => {
  requireBaseUrl();
  const response = await request.get('/health', { maxRedirects: 0 });
  expect(response.status(), 'статус ответа /health').toBe(200);
});
// проба робота 0.3
