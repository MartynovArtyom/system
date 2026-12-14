// Э88 «Безопасность», карточка 1.15 (Т03.12): Мастер отзывает запасной код, новый показывается один раз.
// Собирает интерфейс Vite во временную папку, отдаёт его маленьким статическим сервером, ответы /api/*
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
  outDir = mkdtempSync(join(tmpdir(), 'web-recovery-'));
  await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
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

const BASE_REPLIES: Record<string, Reply> = {
  'GET /api/brand': { status: 200, body: { language: 'en', primary: null, logo: null } },
  'GET /api/me': { status: 200, body: { user: { id: 'm1', role: 'master' }, canOpenSystem: true, language: 'en' } },
  'GET /api/tiles': { status: 200, body: { tiles: [] } },
  'GET /api/system/login-settings': {
    status: 200,
    body: { totp: false, google: { clientId: '', hasSecret: false }, microsoft: { clientId: '', hasSecret: false } },
  },
};

async function openSecurity(replies: Record<string, Reply>): Promise<{ page: Page; calls: Record<string, number>; close: () => Promise<void> }> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const calls: Record<string, number> = {};
  const all = { ...BASE_REPLIES, ...replies };
  await page.route('**/api/**', async (route) => {
    const key = `${route.request().method()} ${new URL(route.request().url()).pathname}`;
    calls[key] = (calls[key] ?? 0) + 1;
    const r = all[key] ?? { status: 404, body: { error: 'not-found' } };
    await route.fulfill({ status: r.status, contentType: 'application/json', body: JSON.stringify(r.body) });
  });
  await page.goto(`${base}/system/security`);
  await page.getByTestId('security-recovery').waitFor();
  return { page, calls, close: () => ctx.close() };
}

const REVOKE = 'POST /api/system/login-settings/recovery-code';

describe('Э88: отзыв запасного кода Мастера (Т03.12, карточка 1.15)', () => {
  it('до нажатия кода на экране нет и запроса нет', async () => {
    const { page, calls, close } = await openSecurity({});
    try {
      expect(await page.getByTestId('security-recovery-new-code').count()).toBe(0);
      expect(calls[REVOKE]).toBeUndefined();
    } finally {
      await close();
    }
  });

  it('отзыв — новый код показан; «Готово» доступно только после «Я сохранил код» и убирает код с экрана', async () => {
    const { page, calls, close } = await openSecurity({ [REVOKE]: { status: 200, body: { recoveryCode: 'NEW-CODE-9' } } });
    try {
      await page.getByTestId('security-recovery-revoke').click();
      await page.getByTestId('security-recovery-new-code').waitFor();
      expect(await page.getByTestId('security-recovery-new-code').textContent()).toBe('NEW-CODE-9');
      expect(calls[REVOKE]).toBe(1);
      expect(await page.getByTestId('security-recovery-done').isDisabled()).toBe(true);
      await page.getByTestId('security-recovery-new-code-saved').check();
      await page.getByTestId('security-recovery-done').click();
      await page.getByTestId('security-recovery-revoke').waitFor();
      expect(await page.getByTestId('security-recovery-new-code').count()).toBe(0);
      expect(await page.getByText('NEW-CODE-9').count()).toBe(0);
    } finally {
      await close();
    }
  });

  it('сервер отказал — сообщение об ошибке, кода нет, можно повторить', async () => {
    const { page, close } = await openSecurity({ [REVOKE]: { status: 503, body: { error: 'journal-unavailable' } } });
    try {
      await page.getByTestId('security-recovery-revoke').click();
      await page.getByTestId('security-recovery').getByRole('alert').waitFor();
      expect(await page.getByTestId('security-recovery-new-code').count()).toBe(0);
      expect(await page.getByTestId('security-recovery-revoke').isEnabled()).toBe(true);
    } finally {
      await close();
    }
  });
});
