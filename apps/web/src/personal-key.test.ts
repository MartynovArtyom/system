// Э90 «Данные», блок «Код личного» (карточка 2.4э). Сервер кода — карточка 2.4 (#133): здесь вместо него поддельные
// ответы по договору из #133 (page.route), остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page, Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { ApiError, type PersonalKeyState } from './api';
import { openError } from './personal-key';
import { launchWarmBrowser } from './test-browser';

describe('код личного: сообщение у поля', () => {
  it('неверный код, слишком часто и прочее', () => {
    expect(openError(new ApiError(400, 'wrong-code'))).toBe('personalKeyWrong');
    expect(openError(new ApiError(429, 'error'))).toBe('personalKeyTooOften');
    expect(openError(new Error('network'))).toBe('personalKeyFailed');
  });
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
const CODE = 'k7Qm-2xVr-9pLs-4dTa-Hw3e';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-personal-key-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler(SHA, async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await launchWarmBrowser(base);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

/** Поддельный сервер кода личного по договору #133: создание один раз, ввод кода, предел 5 попыток. */
class FakeKey {
  constructor(public state: PersonalKeyState) {}
  attempts = 0;
  creates = 0;

  async attach(context: BrowserContext): Promise<void> {
    await context.route('**/api/system/personal-key**', (route) => this.handle(route));
    // Блок «Копии» на том же экране: пусть отвечает, чтобы не мешал.
    await context.route('**/api/system/backups', (route) =>
      this.json(route, 200, { target: { kind: 'server', hasSecret: false }, schedule: { everyDayAtUtc: '03:00' }, last: null }),
    );
  }

  private json(route: Route, status: number, body: unknown): Promise<void> {
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/api/system/personal-key' && req.method() === 'GET') return this.json(route, 200, { state: this.state });
    if (path === '/api/system/personal-key' && req.method() === 'POST') {
      this.creates += 1;
      if (this.state !== 'absent') return this.json(route, 409, { error: 'exists' });
      this.state = 'open';
      return this.json(route, 201, { code: CODE });
    }
    if (path === '/api/system/personal-key/open' && req.method() === 'POST') {
      if (this.state === 'absent' || this.state === 'foreign') return this.json(route, 409, { error: 'not-created' });
      this.attempts += 1;
      if (this.attempts > 5) return this.json(route, 429, { error: 'too-many' });
      const { code } = req.postDataJSON() as { code: string };
      if (code !== CODE) return this.json(route, 400, { error: 'wrong-code' });
      this.state = 'open';
      return this.json(route, 200, { state: 'open' });
    }
    return this.json(route, 404, { error: 'not-found' });
  }
}

async function master(fake: FakeKey, viewport = { width: 1280, height: 900 }): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await context.addCookies([{ name: 'system-stub-user', value: `master:pk${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  await fake.attach(context);
  const page = await context.newPage();
  await page.goto(`${base}/system/data`);
  await page.getByTestId('personal-key-state').waitFor();
  return { context, page };
}

const stateOf = (page: Page): Promise<string | null> => page.getByTestId('personal-key-state').getAttribute('data-state');

describe('Э90 «Данные»: блок «Код личного»', () => {
  it('absent: пояснение и «Создать код»; код показан один раз, «Готово» только после флажка, потом кода нет нигде', async () => {
    const fake = new FakeKey('absent');
    const { context, page } = await master(fake);
    try {
      expect(await stateOf(page)).toBe('absent');
      expect(await page.getByTestId('personal-key-error').count()).toBe(0);
      await page.getByTestId('personal-key-create').click();
      await expect.poll(() => page.getByTestId('personal-key-code').textContent()).toBe(CODE);
      expect(await stateOf(page)).toBe('open');
      expect(await page.getByTestId('personal-key-create').count()).toBe(0);

      await page.getByTestId('personal-key-copy').click();
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(CODE);

      const done = page.getByTestId('personal-key-done');
      expect(await done.isDisabled()).toBe(true);
      await page.getByTestId('personal-key-saved').check();
      await done.click();
      expect(await page.getByTestId('personal-key-code').count()).toBe(0);
      expect(await page.content()).not.toContain(CODE);
      expect(fake.creates).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('closed: поле скрыто и без автозаполнения; неверный код — сообщение, состояние прежнее; верный открывает', async () => {
    const fake = new FakeKey('closed');
    const { context, page } = await master(fake);
    try {
      expect(await stateOf(page)).toBe('closed');
      const input = page.getByTestId('personal-key-input');
      expect(await input.getAttribute('type')).toBe('password');
      expect(await input.getAttribute('autocomplete')).toBe('off');
      await input.fill('wrong-code');
      await page.getByTestId('personal-key-open').click();
      const error = page.getByTestId('personal-key-error');
      await error.waitFor();
      expect(await error.getAttribute('role')).toBe('alert');
      expect(await error.textContent()).toMatch(/wrong code/i);
      expect(await stateOf(page)).toBe('closed');

      await input.fill(CODE);
      expect(await page.getByTestId('personal-key-error').count()).toBe(0);
      await page.getByTestId('personal-key-open').click();
      await expect.poll(() => stateOf(page)).toBe('open');
      expect(await page.getByTestId('personal-key-input').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('пришли с «Моделей» (3.30): блок кода первый, обратный переход — когда код создан и сохранён; иначе перехода нет', async () => {
    const fake = new FakeKey('absent');
    const { context, page } = await master(fake);
    try {
      const back = page.getByTestId('personal-key-to-models');
      await page.goto(`${base}/system/data?from=models`);
      await page.getByTestId('personal-key-create').waitFor();
      expect(await page.locator('main section h2').first().textContent()).toBe('Personal data code');
      expect(await back.count()).toBe(0);
      await page.getByTestId('personal-key-create').click();
      await page.getByTestId('personal-key-code').waitFor();
      expect(await back.count()).toBe(0);
      await page.getByTestId('personal-key-saved').check();
      await page.getByTestId('personal-key-done').click();
      await back.click();
      await page.waitForURL('**/cabinet/settings/models');
      await page.goto(`${base}/system/data`);
      await expect.poll(() => stateOf(page)).toBe('open');
      expect(await back.count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('слишком часто (429): сказано подождать минуту', async () => {
    const fake = new FakeKey('closed');
    fake.attempts = 5;
    const { context, page } = await master(fake);
    try {
      await page.getByTestId('personal-key-input').fill(CODE);
      await page.getByTestId('personal-key-open').click();
      await expect.poll(() => page.getByTestId('personal-key-error').textContent()).toMatch(/wait a minute/i);
      expect(await stateOf(page)).toBe('closed');
    } finally {
      await context.close();
    }
  });

  it('foreign: «создано не Системой», без кнопок; open — «Личное открыто»', async () => {
    for (const [state, text] of [
      ['foreign', /not created by the System/],
      ['open', /Personal data is open/],
    ] as const) {
      const { context, page } = await master(new FakeKey(state));
      try {
        expect(await stateOf(page)).toBe(state);
        expect(await page.getByTestId('personal-key-state').textContent()).toMatch(text);
        expect(await page.getByTestId('personal-key-state').locator('button, input').count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it('телефон и планшет: показанный код и поле ввода без горизонтальной прокрутки', async () => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
    ]) {
      for (const state of ['absent', 'closed'] as const) {
        const { context, page } = await master(new FakeKey(state), viewport);
        try {
          if (state === 'absent') {
            await page.getByTestId('personal-key-create').click();
            await page.getByTestId('personal-key-code').waitFor();
          }
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          expect(overflow, `горизонтальная прокрутка на ${viewport.width}px, ${state}`).toBeLessThanOrEqual(0);
        } finally {
          await context.close();
        }
      }
    }
  });
});
