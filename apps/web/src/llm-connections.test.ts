// Э95 «Настройки», вкладка «Модели» (карточка 3.3; Т02.01, Т02.03, Т02.28, Т02.29).
// Адреса подключений здесь подменены по договору #184 (7904653327, 7904795878, 7904862055) через page.route:
// так видны все ответы и отказы поставщика без живого ключа. Сам сервер подключений проверяют тесты карточки 3.2.
// Остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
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
import { ApiError, type LlmConnection, type LlmStoreState } from './api';
import { entry } from './i18n';
import { LLM_ERRORS, llmError, localAddError } from './llm-connections';

describe('подключения к моделям: причина отказа', () => {
  it('502 — причина поставщика; 429, 409, 423, 503, 403, 400 — по договору; прочее — failed', () => {
    for (const r of ['bad-key', 'no-funds', 'model-unavailable', 'rate-limited', 'provider-unavailable', 'other']) {
      expect(llmError(new ApiError(502, r))).toBe(r);
    }
    expect(llmError(new ApiError(502, 'something'))).toBe('failed');
    expect(llmError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(llmError(new ApiError(409, 'not-created'))).toBe('not-created');
    expect(llmError(new ApiError(423, 'personal-closed'))).toBe('personal-closed');
    expect(llmError(new ApiError(503, 'keys-unavailable'))).toBe('keys-unavailable');
    expect(llmError(new ApiError(503, 'journal-unavailable'))).toBe('failed');
    expect(llmError(new ApiError(403, 'forbidden'))).toBe('forbidden');
    expect(llmError(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'key'))).toBe('bad-request');
    expect(llmError(new ApiError(400, 'provider-not-supported'))).toBe('provider-not-supported');
    expect(llmError(new ApiError(404, 'not-found'))).toBe('failed');
    expect(llmError(new Error('network'))).toBe('failed');
  });

  it('у каждой причины свой текст на EN и UK', () => {
    for (const e of LLM_ERRORS) {
      const text = entry(`llmError_${e}`);
      expect(text.en.trim()).not.toBe('');
      expect(text.uk.trim()).not.toBe('');
    }
  });

  it('без сервера видно: нет адреса у «совместимого», пустое название, короткий ключ или ключ с пробелом', () => {
    const ok = { provider: 'anthropic' as const, name: 'Работа', key: 'sk-12345678', baseUrl: '' };
    expect(localAddError(ok)).toBeNull();
    expect(localAddError({ ...ok, provider: 'openai-compatible' })).toBe('baseUrl');
    expect(localAddError({ ...ok, name: '  ' })).toBe('name');
    expect(localAddError({ ...ok, key: 'short' })).toBe('key');
    expect(localAddError({ ...ok, key: 'sk-1234 5678' })).toBe('key');
  });
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
const KEY = 'test-provider-key-Hk3Vx8Qw';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-llm-'));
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

interface Fail {
  status: number;
  body: Record<string, string>;
}

/** Адреса подключений по договору #184: список, добавление, проверка, модели, модель по умолчанию, удаление. */
class FakeLlm {
  store: LlmStoreState = 'open';
  list: LlmConnection[] = [];
  requests: { method: string; path: string; body: unknown }[] = [];
  /** Отказ на следующие запросы данного вида. */
  fail: Partial<Record<'create' | 'check' | 'models' | 'model' | 'delete', Fail>> = {};
  /** Задержка ответа на проверку, мс: чтобы увидеть «проверяем». */
  checkDelay = 0;
  seq = 0;

  async attach(context: BrowserContext): Promise<void> {
    await context.route(/\/api\/me\/llm-connections(\/.*)?$/, (route) => this.handle(route));
  }

  private json(route: Route, status: number, body?: unknown): Promise<void> {
    return route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice('/api/me/llm-connections'.length);
    const method = req.method();
    const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
    this.requests.push({ method, path, body });
    if (path === '' && method === 'GET') return this.json(route, 200, { store: this.store, connections: this.list });
    if (path === '' && method === 'POST') {
      if (this.fail.create) return this.json(route, this.fail.create.status, this.fail.create.body);
      const key = String(body?.['key']);
      const c: LlmConnection = {
        id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`,
        provider: body?.['provider'] as LlmConnection['provider'],
        name: String(body?.['name']),
        baseUrl: typeof body?.['baseUrl'] === 'string' ? body['baseUrl'] : null,
        keyLast4: key.slice(-4),
        defaultModel: null,
        createdAt: '2026-12-21T08:00:00.000Z',
      };
      this.list = [c, ...this.list];
      return this.json(route, 201, { connection: c });
    }
    const m = /^\/([^/]+)(\/check|\/models|\/default-model)?$/.exec(path);
    const c = this.list.find((x) => x.id === m?.[1]);
    if (!m || !c) return this.json(route, 404, { error: 'not-found' });
    if (m[2] === '/check') {
      if (this.checkDelay) await new Promise((r) => setTimeout(r, this.checkDelay));
      if (this.fail.check) return this.json(route, this.fail.check.status, this.fail.check.body);
      return this.json(route, 200, { ok: true });
    }
    if (m[2] === '/models') {
      if (this.fail.models) return this.json(route, this.fail.models.status, this.fail.models.body);
      return this.json(route, 200, {
        models: [
          { id: 'stub-fast', name: 'Stub fast' },
          { id: 'stub-slow', name: 'stub-slow' },
        ],
      });
    }
    if (m[2] === '/default-model') {
      if (this.fail.model) return this.json(route, this.fail.model.status, this.fail.model.body);
      const next = { ...c, defaultModel: (body?.['model'] as string | null) ?? null };
      this.list = this.list.map((x) => (x.id === c.id ? next : x));
      return this.json(route, 200, { connection: next });
    }
    if (method === 'DELETE') {
      if (this.fail.delete) return this.json(route, this.fail.delete.status, this.fail.delete.body);
      this.list = this.list.filter((x) => x.id !== c.id);
      return route.fulfill({ status: 204 });
    }
    return this.json(route, 405, { error: 'method' });
  }
}

const connection = (over: Partial<LlmConnection> = {}): LlmConnection => ({
  id: '00000000-0000-4000-8000-0000000000aa',
  provider: 'anthropic',
  name: 'Рабочий ключ',
  baseUrl: null,
  keyLast4: 'x9Qa',
  defaultModel: null,
  createdAt: '2026-12-21T07:00:00.000Z',
  ...over,
});

async function open(
  fake: FakeLlm,
  role: 'master' | 'employee' = 'master',
  viewport = { width: 1280, height: 900 },
  path = '/cabinet/settings/models',
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'system-stub-user', value: `${role}:llm${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  await fake.attach(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + path);
  await page.getByTestId('cabinet-settings-page').waitFor();
  return { context, page, errors };
}

async function add(page: Page, input: { provider?: string; baseUrl?: string; name: string; key: string }): Promise<void> {
  if (input.provider) await page.getByTestId('llm-add-provider').selectOption(input.provider);
  if (input.baseUrl !== undefined) await page.getByTestId('llm-add-base-url').fill(input.baseUrl);
  await page.getByTestId('llm-add-name').fill(input.name);
  await page.getByTestId('llm-add-key').fill(input.key);
  await page.getByTestId('llm-add-save').click();
}

const noHScroll = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

describe('Э95 «Настройки»: вкладки', () => {
  it('«Общие» и «Модели»: вкладка меняет содержимое, заголовок и ряд на месте, шаг в историю не добавляется', async () => {
    const fake = new FakeLlm();
    const { context, page, errors } = await open(fake, 'employee', undefined, '/cabinet/settings');
    try {
      const general = page.getByTestId('settings-tab-general');
      const models = page.getByTestId('settings-tab-models');
      expect(await general.getAttribute('aria-selected')).toBe('true');
      expect(await models.getAttribute('aria-selected')).toBe('false');
      await page.getByTestId('settings-password').waitFor();
      const before = await page.evaluate(() => history.length);
      await models.click();
      await page.getByTestId('llm-connections').waitFor();
      expect(new URL(page.url()).pathname).toBe('/cabinet/settings/models');
      expect(await models.getAttribute('aria-selected')).toBe('true');
      expect(await general.getAttribute('aria-selected')).toBe('false');
      expect(await page.getByTestId('settings-password').count()).toBe(0);
      expect(await page.locator('h1').textContent()).toBe(entry('settingsTitle').en);
      expect(await page.evaluate(() => history.length)).toBe(before);
      await general.click();
      await page.getByTestId('settings-logout').waitFor();
      expect(new URL(page.url()).pathname).toBe('/cabinet/settings');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe('Э95 «Модели»: подключения к моделям', () => {
  it('пусто: объяснение, что без подключения агент не отвечает (Т02.03); у сотрудника только Anthropic и OpenAI', async () => {
    const fake = new FakeLlm();
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-empty').waitFor();
      expect(await page.getByTestId('llm-empty').textContent()).toBe(entry('llmEmpty').en);
      const values = await page.getByTestId('llm-add-provider').locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
      expect(values).toEqual(['anthropic', 'openai']);
      expect(await page.getByTestId('llm-add-base-url').count()).toBe(0);
      const key = page.getByTestId('llm-add-key');
      expect(await key.getAttribute('type')).toBe('password');
      expect(await key.getAttribute('autocomplete')).toBe('off');
      for (const id of ['llm-store-absent', 'llm-store-closed', 'llm-add-error']) expect(await page.getByTestId(id).count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('Мастер добавляет «совместимого»: ключ проверен, модели подтянулись сами (Т02.29), ключ нигде не виден; выбор модели сохраняется сразу', async () => {
    const fake = new FakeLlm();
    fake.checkDelay = 300;
    const { context, page, errors } = await open(fake, 'master');
    try {
      const values = await page.getByTestId('llm-add-provider').locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
      expect(values).toEqual(['anthropic', 'openai', 'openai-compatible']);
      await add(page, { provider: 'openai-compatible', baseUrl: 'http://10.0.0.5:8000/v1', name: 'Своя модель', key: KEY });

      const row = page.getByTestId('llm-connection');
      await row.waitFor();
      expect(await row.getAttribute('data-provider')).toBe('openai-compatible');
      expect(await row.getAttribute('data-id')).toBe(fake.list[0]?.id);
      const status = row.getByTestId('llm-connection-status');
      await expect.poll(() => status.getAttribute('data-state')).toBe('checking');
      await expect.poll(() => status.getAttribute('data-state')).toBe('ok');
      expect(await row.getByTestId('llm-connection-key').textContent()).toBe('••••x8Qw');
      expect(await row.getByTestId('llm-connection-name').textContent()).toBe('Своя модель');
      expect(await row.getByTestId('llm-connection-model').textContent()).toBe('not selected');
      expect(await page.getByTestId('llm-empty').count()).toBe(0);

      const select = row.getByTestId('llm-connection-model-select');
      const options = await select.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
      expect(options).toEqual(['', 'stub-fast', 'stub-slow']);
      expect(await page.getByTestId('llm-add-key').inputValue()).toBe('');
      expect(await page.content()).not.toContain(KEY);
      expect(fake.requests.find((r) => r.method === 'POST' && r.path === '')?.body).toEqual({
        provider: 'openai-compatible',
        name: 'Своя модель',
        key: KEY,
        baseUrl: 'http://10.0.0.5:8000/v1',
      });

      await select.selectOption('stub-fast');
      await row.getByTestId('llm-connection-model-saved').waitFor();
      expect(fake.requests.at(-1)).toMatchObject({ method: 'PUT', path: `/${fake.list[0]?.id}/default-model`, body: { model: 'stub-fast' } });
      expect(await row.getByTestId('llm-connection-model').textContent()).toBe('Stub fast');
      await select.selectOption('');
      await expect.poll(() => fake.requests.at(-1)?.body).toEqual({ model: null });
      await expect.poll(() => row.getByTestId('llm-connection-model').textContent()).toBe('not selected');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('отказы формы: пустые поля — сразу, без запроса; сервер не принял адрес — baseUrl; нет права — forbidden', async () => {
    const fake = new FakeLlm();
    const { context, page } = await open(fake, 'master');
    try {
      const error = page.getByTestId('llm-add-error');
      await page.getByTestId('llm-add-save').click();
      await expect.poll(() => error.getAttribute('data-field')).toBe('name');
      expect(await error.getAttribute('data-error')).toBe('bad-request');
      expect(await error.getAttribute('role')).toBe('alert');
      await page.getByTestId('llm-add-name').fill('Работа');
      await page.getByTestId('llm-add-save').click();
      await expect.poll(() => error.getAttribute('data-field')).toBe('key');
      await page.getByTestId('llm-add-provider').selectOption('openai-compatible');
      await add(page, { baseUrl: '', name: 'Работа', key: KEY });
      await expect.poll(() => error.getAttribute('data-field')).toBe('baseUrl');
      expect(fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

      fake.fail.create = { status: 400, body: { error: 'bad-request', field: 'baseUrl' } };
      await add(page, { baseUrl: 'http://example.com/v1', name: 'Работа', key: KEY });
      await expect.poll(() => fake.requests.filter((r) => r.method === 'POST').length).toBe(1);
      await expect.poll(() => error.getAttribute('data-field')).toBe('baseUrl');
      expect(await error.getAttribute('data-error')).toBe('bad-request');

      fake.fail.create = { status: 403, body: { error: 'forbidden' } };
      await page.getByTestId('llm-add-save').click();
      await expect.poll(() => error.getAttribute('data-error')).toBe('forbidden');
      expect(await error.getAttribute('data-field')).toBeNull();

      fake.fail.create = { status: 400, body: { error: 'provider-not-supported' } };
      await page.getByTestId('llm-add-save').click();
      await expect.poll(() => error.getAttribute('data-error')).toBe('provider-not-supported');
      expect(await page.getByTestId('llm-connection').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('поставщик не принял ключ — причина простыми словами; «Проверить ключ» повторяет проверку; 429 — too-many', async () => {
    const fake = new FakeLlm();
    fake.list = [connection()];
    const { context, page } = await open(fake, 'employee');
    try {
      const row = page.getByTestId('llm-connection');
      await row.waitFor();
      expect(await row.getByTestId('llm-connection-status').count()).toBe(0);
      expect(await row.getByTestId('llm-connection-provider').textContent()).toBe('Anthropic');
      expect(await row.getByTestId('llm-connection-key').textContent()).toBe('••••x9Qa');

      fake.fail.check = { status: 502, body: { error: 'bad-key' } };
      await row.getByTestId('llm-connection-check').click();
      const status = row.getByTestId('llm-connection-status');
      await expect.poll(() => status.getAttribute('data-error')).toBe('bad-key');
      expect(await status.getAttribute('data-state')).toBe('error');
      expect(await status.textContent()).toBe(entry('llmError_bad-key').en);
      expect(await row.getByTestId('llm-connection-model-select').count()).toBe(0);

      fake.fail.check = { status: 429, body: { error: 'too-many' } };
      await row.getByTestId('llm-connection-check').click();
      await expect.poll(() => status.getAttribute('data-error')).toBe('too-many');

      delete fake.fail.check;
      fake.fail.models = { status: 502, body: { error: 'provider-unavailable' } };
      await row.getByTestId('llm-connection-check').click();
      await expect.poll(() => status.getAttribute('data-error')).toBe('provider-unavailable');

      delete fake.fail.models;
      await row.getByTestId('llm-connection-check').click();
      await expect.poll(() => status.getAttribute('data-state')).toBe('ok');
      await row.getByTestId('llm-connection-model-select').waitFor();
    } finally {
      await context.close();
    }
  });

  it('хранилище: «код не создан» — Мастеру ссылка на «Система → Данные», сотруднику нет; «заперто»; форма недоступна сразу', async () => {
    for (const role of ['master', 'employee'] as const) {
      const fake = new FakeLlm();
      fake.store = 'absent';
      const { context, page } = await open(fake, role);
      try {
        await page.getByTestId('llm-store-absent').waitFor();
        expect(await page.getByTestId('llm-store-absent-link').count()).toBe(role === 'master' ? 1 : 0);
        expect(await page.getByTestId('llm-add-save').isDisabled()).toBe(true);
        expect(await page.getByTestId('llm-add-key').isDisabled()).toBe(true);
        if (role === 'master') {
          expect(await page.getByTestId('llm-store-absent-link').getAttribute('href')).toBe('/system/data');
        }
      } finally {
        await context.close();
      }
    }
    const fake = new FakeLlm();
    fake.store = 'closed';
    fake.list = [connection()];
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-store-closed').waitFor();
      expect(await page.getByTestId('llm-store-absent').count()).toBe(0);
      expect(await page.getByTestId('llm-add-save').isDisabled()).toBe(true);
      // Список виден и при запертом хранилище.
      expect(await page.getByTestId('llm-connection').count()).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('хранилище заперли, пока вкладка открыта: 423 на проверке — причина у строки и «заперто» над формой', async () => {
    const fake = new FakeLlm();
    fake.list = [connection()];
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-connection').waitFor();
      expect(await page.getByTestId('llm-store-closed').count()).toBe(0);
      fake.fail.check = { status: 423, body: { error: 'personal-closed' } };
      await page.getByTestId('llm-connection-check').click();
      await page.getByTestId('llm-store-closed').waitFor();
      expect(await page.getByTestId('llm-connection-status').getAttribute('data-error')).toBe('personal-closed');
      expect(await page.getByTestId('llm-add-save').isDisabled()).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('удаление — через окно с названием: «Отмена» оставляет, «Удалить» удаляет; дальше пустое состояние', async () => {
    const fake = new FakeLlm();
    fake.list = [connection()];
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-connection-delete').click();
      const dialog = page.getByTestId('llm-delete-confirm');
      await dialog.waitFor();
      expect(await dialog.getAttribute('role')).toBe('dialog');
      expect(await dialog.textContent()).toContain('Рабочий ключ');
      await page.getByTestId('llm-delete-confirm-no').click();
      expect(await dialog.count()).toBe(0);
      expect(fake.requests.some((r) => r.method === 'DELETE')).toBe(false);

      await page.getByTestId('llm-connection-delete').click();
      fake.fail.delete = { status: 503, body: { error: 'keys-unavailable' } };
      await page.getByTestId('llm-delete-confirm-yes').click();
      await expect.poll(() => page.getByTestId('llm-delete-error').getAttribute('data-error')).toBe('keys-unavailable');
      delete fake.fail.delete;
      await page.getByTestId('llm-delete-confirm-yes').click();
      await page.getByTestId('llm-empty').waitFor();
      expect(await dialog.count()).toBe(0);
      expect(fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.path)).toEqual([`/${connection().id}`, `/${connection().id}`]);
    } finally {
      await context.close();
    }
  });

  it('телефон 390 px: строка, форма и окно удаления без боковой прокрутки', async () => {
    const fake = new FakeLlm();
    fake.list = [connection({ name: 'Очень длинное название подключения к модели без пробелов_'.repeat(3) })];
    const { context, page } = await open(fake, 'master', { width: 390, height: 844 });
    try {
      await page.getByTestId('llm-connection').waitFor();
      await page.getByTestId('llm-add-provider').selectOption('openai-compatible');
      await page.getByTestId('llm-connection-check').click();
      await page.getByTestId('llm-connection-model-select').waitFor();
      expect(await noHScroll(page)).toBe(true);
      await page.getByTestId('llm-connection-delete').click();
      await page.getByTestId('llm-delete-confirm').waitFor();
      expect(await noHScroll(page)).toBe(true);
    } finally {
      await context.close();
    }
  });
});
