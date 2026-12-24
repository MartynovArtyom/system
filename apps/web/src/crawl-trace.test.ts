// Печать обхода при падении ожидания (карточка 0.16): страница искусственно не дожидается ответа.
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { explained, trace } from './crawl-trace';

let server: Server;
let browser: Browser;
let base = '';

beforeAll(async () => {
  // `/slow` ждёт `/api/never`, который не отвечает; `/api/quick` отвечает сразу. `main` не появляется никогда.
  server = createServer((req, res) => {
    if (req.url === '/api/never') return;
    if (req.url === '/api/quick') return void res.end('{}');
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><link rel="icon" href="data:,"><button>+</button><script>console.error("boom"); fetch("/api/quick"); fetch("/api/never");</script>');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
}, 30_000);

afterAll(async () => {
  await browser.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

describe('печать обхода при падении', () => {
  it('ожидание не дождалось: в ошибке адрес, шаг, незавершённый запрос с возрастом и ошибка консоли', async () => {
    const page = await browser.newPage();
    const traced = trace(page);
    const failure = await explained(page, traced, '/slow', 'открытие страницы', async () => {
      await page.goto(`${base}/slow`);
      await page.waitForSelector('main', { timeout: 500 });
    }).then(() => null, (e: unknown) => e);
    await page.close();
    expect(failure).toBeInstanceOf(Error);
    const text = (failure as Error).message;
    // Прежний текст Playwright на месте, печать только добавлена.
    expect(text).toMatch(/Timeout 500ms exceeded/);
    expect(text).toContain('открывали: /slow');
    expect(text).toContain(`адрес сейчас: ${base}/slow`);
    expect(text).toContain('шаг: открытие страницы');
    expect(text).toMatch(/GET http:\/\/127\.0\.0\.1:\d+\/api\/never — \d+\.\d с/);
    expect(text).not.toContain('/api/quick');
    expect(text).toMatch(/ошибки консоли:\n\s+boom/);
  });

  it('дождалось — ответ как есть, печати нет; запросов и ошибок нет — так и сказано', async () => {
    const page = await browser.newPage();
    const traced = trace(page);
    expect(await explained(page, traced, '/', 'шаг', () => Promise.resolve(7))).toBe(7);
    await expect(explained(page, traced, '/', 'шаг', () => Promise.reject(new Error('нет main')))).rejects.toThrow(/^нет main\n[\s\S]*запросы: нет\n[\s\S]*консоли: нет$/);
    await page.close();
  });
});
