// Экран установщика (Э04), карточка 1.12: возврат на шаг «запасной код» тем же браузером.
// Собирает интерфейс Vite во временную папку, отдаёт его маленьким статическим сервером, ответы /api/install*
// подменяет page.route — так проверяются ветки экрана без базы и без настоящего сервера.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-install-'));
  await build({
    root: fileURLToPath(new URL('../..', import.meta.url)),
    logLevel: 'error',
    build: { outDir, emptyOutDir: true },
  });
  // Файл сборки — как есть, любой другой адрес — index.html (одностраничное приложение).
  server = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    const file = join(outDir, path);
    const hit = file.startsWith(outDir) && existsSync(file) && statSync(file).isFile();
    const body = readFileSync(hit ? file : join(outDir, 'index.html'));
    res.writeHead(200, { 'Content-Type': TYPES[extname(hit ? file : 'index.html')] ?? 'application/octet-stream' });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // В CI модульные тесты идут до установки браузера Playwright; тогда берётся Chrome, который уже стоит на машине.
  browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

type Reply = { status: number; body: unknown };

/** Открывает /install с подменёнными ответами; возвращает страницу и счётчик вызовов по адресу. */
async function openInstall(replies: Record<string, Reply>): Promise<{ page: Page; calls: Record<string, number>; close: () => Promise<void> }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const calls: Record<string, number> = {};
  await page.route('**/api/**', async (route) => {
    const key = `${route.request().method()} ${new URL(route.request().url()).pathname}`;
    calls[key] = (calls[key] ?? 0) + 1;
    const r = replies[key] ?? { status: 404, body: { error: 'not-found' } };
    await route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) });
  });
  await page.goto(`${base}/install`);
  return { page, calls, close: () => ctx.close() };
}

describe('экран установщика: возврат на шаг кода (карточка 1.12)', () => {
  it('установлено, этот браузер не подтвердил код — выпускается новый код и показывается шаг кода', async () => {
    const { page, calls, close } = await openInstall({
      'GET /api/install': { status: 200, body: { open: false, pending: true } },
      'POST /api/install/code': { status: 200, body: { recoveryCode: 'NEW-CODE-2' } },
    });
    try {
      await expect.poll(() => page.getByTestId('recovery-code').textContent()).toBe('NEW-CODE-2');
      expect(calls['POST /api/install/code']).toBe(1);
      expect(await page.getByTestId('installer-next').isDisabled()).toBe(true);
    } finally {
      await close();
    }
  });

  it('установлено, ожидания нет — «уже установлено», новый код не запрашивается', async () => {
    const { page, calls, close } = await openInstall({
      'GET /api/install': { status: 200, body: { open: false } },
    });
    try {
      await page.getByTestId('installer-closed').waitFor();
      expect(calls['POST /api/install/code']).toBeUndefined();
      expect(await page.getByTestId('recovery-code').count()).toBe(0);
    } finally {
      await close();
    }
  });

  it('новый код выдать не удалось — «уже установлено», кода на экране нет', async () => {
    const { page, calls, close } = await openInstall({
      'GET /api/install': { status: 200, body: { open: false, pending: true } },
      'POST /api/install/code': { status: 409, body: { error: 'installed' } },
    });
    try {
      await page.getByTestId('installer-closed').waitFor();
      expect(calls['POST /api/install/code']).toBe(1);
      expect(await page.getByTestId('recovery-code').count()).toBe(0);
    } finally {
      await close();
    }
  });

  it('«код сохранён» подтверждён сервером — шаг «готово»', async () => {
    const { page, calls, close } = await openInstall({
      'GET /api/install': { status: 200, body: { open: false, pending: true } },
      'POST /api/install/code': { status: 200, body: { recoveryCode: 'NEW-CODE-3' } },
      'POST /api/install/saved': { status: 200, body: { ok: true } },
    });
    try {
      await page.getByTestId('recovery-code').waitFor();
      await page.getByTestId('recovery-code-saved').check();
      await page.getByTestId('installer-next').click();
      await page.getByTestId('installer-done').waitFor();
      expect(calls['POST /api/install/saved']).toBe(1);
    } finally {
      await close();
    }
  });

  it('подтверждение не прошло — ошибка на шаге кода, код остаётся на экране', async () => {
    const { page, close } = await openInstall({
      'GET /api/install': { status: 200, body: { open: false, pending: true } },
      'POST /api/install/code': { status: 200, body: { recoveryCode: 'NEW-CODE-4' } },
      'POST /api/install/saved': { status: 500, body: { error: 'server' } },
    });
    try {
      await page.getByTestId('recovery-code').waitFor();
      await page.getByTestId('recovery-code-saved').check();
      await page.getByTestId('installer-next').click();
      await page.getByRole('alert').waitFor();
      expect(await page.getByTestId('installer-done').count()).toBe(0);
      expect(await page.getByTestId('recovery-code').textContent()).toBe('NEW-CODE-4');
      expect(await page.getByTestId('installer-next').isEnabled()).toBe(true);
    } finally {
      await close();
    }
  });
});
