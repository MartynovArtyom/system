// Э95 «Настройки», блок «Пароль» (карточка 2.22; Т03.16). Серверную смену пароля делает разработчик входа:
// здесь вместо неё поддельные ответы по договору из #178 (комментарий 7904504403, page.route),
// остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { ApiError } from './api';
import { localError, passwordError } from './password-change';

describe('смена пароля: причина отказа', () => {
  it('400 wrong-current и bad-password, 429 — предел, прочее — сбой', () => {
    expect(passwordError(new ApiError(400, 'wrong-current'))).toBe('wrong-current');
    expect(passwordError(new ApiError(400, 'bad-password'))).toBe('bad-password');
    expect(passwordError(new ApiError(429, 'error'))).toBe('too-many');
    expect(passwordError(new ApiError(400, 'something-else'))).toBe('failed');
    expect(passwordError(new ApiError(500, 'internal'))).toBe('failed');
    expect(passwordError(new Error('network'))).toBe('failed');
  });

  it('без сервера: пустой текущий — empty-current (не wrong-current), короткий новый — bad-password', () => {
    expect(localError('', 'short')).toBe('empty-current');
    expect(localError('', 'n'.repeat(12))).toBe('empty-current');
    expect(localError('x', 'short')).toBe('bad-password');
    expect(localError('x', 'n'.repeat(12))).toBeNull();
  });
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
const CURRENT = 'Old-long-password-1';
const NEXT = 'New-long-password-22';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-password-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler(SHA, async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

/** Поддельная смена пароля по договору #178: верный текущий — 200, иначе 400 wrong-current; можно задать отказ. */
class FakePassword {
  current = CURRENT;
  bodies: unknown[] = [];
  /** Ответ на следующие запросы вместо обычной проверки. */
  forced: { status: number; error: string } | null = null;

  async attach(context: BrowserContext): Promise<void> {
    await context.route('**/api/me/password', (route) => this.handle(route));
  }

  private json(route: Route, status: number, body: unknown): Promise<void> {
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    if (req.method() !== 'POST') return this.json(route, 405, { error: 'method' });
    const body = req.postDataJSON() as { currentPassword?: string; newPassword?: string };
    this.bodies.push(body);
    if (this.forced) return this.json(route, this.forced.status, { error: this.forced.error });
    if (body.currentPassword !== this.current) return this.json(route, 400, { error: 'wrong-current' });
    if ((body.newPassword ?? '').length < 12) return this.json(route, 400, { error: 'bad-password' });
    this.current = body.newPassword ?? '';
    return this.json(route, 200, { ok: true });
  }
}

async function open(fake: FakePassword, role: 'master' | 'employee' = 'master', viewport = { width: 1280, height: 900 }): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'system-stub-user', value: `${role}:pw${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  await fake.attach(context);
  const page = await context.newPage();
  await page.goto(`${base}/cabinet/settings`);
  await page.getByTestId('settings-password').waitFor();
  return { context, page };
}

async function fill(page: Page, current: string, next: string): Promise<void> {
  await page.getByTestId('settings-password-current').fill(current);
  await page.getByTestId('settings-password-new').fill(next);
  await page.getByTestId('settings-password-save').click();
}

describe('Э95 «Настройки»: блок «Пароль»', () => {
  it('неверный текущий — причина wrong-current, пароль не сменён; верный — «Пароль изменён», поля пусты', async () => {
    const fake = new FakePassword();
    const { context, page } = await open(fake);
    try {
      const current = page.getByTestId('settings-password-current');
      const next = page.getByTestId('settings-password-new');
      expect(await current.getAttribute('type')).toBe('password');
      expect(await current.getAttribute('autocomplete')).toBe('current-password');
      expect(await next.getAttribute('type')).toBe('password');
      expect(await next.getAttribute('autocomplete')).toBe('new-password');
      expect(await page.getByTestId('settings-password-error').count()).toBe(0);
      expect(await page.getByTestId('settings-password-saved').count()).toBe(0);

      await fill(page, 'Not-the-password-1', NEXT);
      const error = page.getByTestId('settings-password-error');
      await error.waitFor();
      expect(await error.getAttribute('data-error')).toBe('wrong-current');
      expect(await error.getAttribute('role')).toBe('alert');
      expect(await error.textContent()).toBe('The current password is wrong.');
      expect(fake.current).toBe(CURRENT);
      expect(await page.getByTestId('settings-password-saved').count()).toBe(0);

      await fill(page, CURRENT, NEXT);
      await page.getByTestId('settings-password-saved').waitFor();
      expect(await page.getByTestId('settings-password-error').count()).toBe(0);
      expect(fake.current).toBe(NEXT);
      expect(fake.bodies.at(-1)).toEqual({ currentPassword: CURRENT, newPassword: NEXT });
      expect(await current.inputValue()).toBe('');
      expect(await next.inputValue()).toBe('');
      expect(await page.content()).not.toContain(NEXT);

      // Правка поля снимает отметку «Пароль изменён».
      await current.fill('x');
      expect(await page.getByTestId('settings-password-saved').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('пустой текущий и новый короче 12 знаков: причина сразу, запроса нет; сервер отказал bad-password — причина bad-password', async () => {
    const fake = new FakePassword();
    const { context, page } = await open(fake);
    try {
      expect(await page.getByTestId('settings-password-new').getAttribute('minlength')).toBe('12');
      await page.getByTestId('settings-password-save').click();
      await expect.poll(() => page.getByTestId('settings-password-error').getAttribute('data-error')).toBe('empty-current');
      expect(await page.getByTestId('settings-password-error').textContent()).toBe('Enter your current password.');
      await fill(page, CURRENT, 'short');
      await expect.poll(() => page.getByTestId('settings-password-error').getAttribute('data-error')).toBe('bad-password');
      await fill(page, '', NEXT);
      await expect.poll(() => page.getByTestId('settings-password-error').getAttribute('data-error')).toBe('empty-current');
      await page.waitForTimeout(300);
      expect(fake.bodies).toHaveLength(0);

      fake.forced = { status: 400, error: 'bad-password' };
      await fill(page, CURRENT, NEXT);
      await expect.poll(() => page.getByTestId('settings-password-error').getAttribute('data-error')).toBe('bad-password');
      expect(await page.getByTestId('settings-password-error').textContent()).toBe('The password must be at least 12 characters.');
    } finally {
      await context.close();
    }
  });

  it('предел попыток (429) — too-many; прочий сбой — failed; кнопка снова доступна', async () => {
    const fake = new FakePassword();
    const { context, page } = await open(fake);
    try {
      fake.forced = { status: 429, error: 'too-many-requests' };
      await fill(page, CURRENT, NEXT);
      await expect.poll(() => page.getByTestId('settings-password-error').getAttribute('data-error')).toBe('too-many');
      expect(await page.getByTestId('settings-password-error').textContent()).toBe('Too many attempts. Wait a minute and try again.');

      fake.forced = { status: 500, error: 'internal' };
      await page.getByTestId('settings-password-save').click();
      await expect.poll(() => page.getByTestId('settings-password-error').getAttribute('data-error')).toBe('failed');
      expect(await page.getByTestId('settings-password-save').isDisabled()).toBe(false);
    } finally {
      await context.close();
    }
  });

  it('сотрудник тоже меняет свой пароль; блок стоит над «Выйти»', async () => {
    const fake = new FakePassword();
    const { context, page } = await open(fake, 'employee');
    try {
      const order = await page.evaluate(() => {
        const block = document.querySelector('[data-testid=settings-password]');
        const logout = document.querySelector('[data-testid=settings-logout]');
        return block && logout ? block.compareDocumentPosition(logout) & Node.DOCUMENT_POSITION_FOLLOWING : 0;
      });
      expect(order).toBeTruthy();
      await fill(page, CURRENT, NEXT);
      await page.getByTestId('settings-password-saved').waitFor();
    } finally {
      await context.close();
    }
  });

  it('UK: подписи и причина по-украински; телефон и планшет без горизонтальной прокрутки', async () => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
    ]) {
      const fake = new FakePassword();
      const { context, page } = await open(fake, 'master', viewport);
      try {
        await page.getByTestId('lang-uk').click();
        await page.waitForFunction(() => document.documentElement.lang === 'uk');
        expect(await page.getByTestId('settings-password-save').textContent()).toBe('Змінити пароль');
        await fill(page, 'Not-the-password-1', NEXT);
        await expect.poll(() => page.getByTestId('settings-password-error').textContent()).toBe('Поточний пароль неправильний.');
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, `горизонтальная прокрутка на ${viewport.width}px`).toBeLessThanOrEqual(0);
      } finally {
        await context.close();
      }
    }
  });
});
