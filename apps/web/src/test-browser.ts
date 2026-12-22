// Браузер для модульных тестов экранов (карточка 2.28, #285). Только для *.test.ts, в сборку сайта не входит.
import { chromium, type Browser } from '@playwright/test';

/**
 * Запустить браузер и один раз открыть в нём страницу Системы. Первая страница в свежем браузере на машине робота
 * открывалась до 5 с, и это время тратил первый тест файла, чей предел 5 с. Здесь оно уходит в beforeAll.
 * Время печатается в лог, чтобы видеть, туда ли ушла задержка.
 */
export async function launchWarmBrowser(base: string): Promise<Browser> {
  const t0 = performance.now();
  // В CI модульные тесты идут без установки браузера Playwright; тогда берётся Chrome, который уже стоит на машине.
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
  const t1 = performance.now();
  try {
    const page = await browser.newPage();
    await page.goto(base);
    await page.locator('#root > *').first().waitFor();
    await page.mouse.click(1, 1);
    await page.close();
  } catch (error) {
    await browser.close();
    throw error;
  }
  console.log(`браузер: запуск ${Math.round(t1 - t0)} мс, прогрев ${Math.round(performance.now() - t1)} мс`);
  return browser;
}
