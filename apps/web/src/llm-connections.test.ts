// Э95 «Настройки», вкладка «Модели» (карточка 3.3; Т02.01, Т02.03, Т02.28, Т02.29; карточка 3.18: Т02.21, Т02.30, Т02.31).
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
import type { Browser, BrowserContext, Page, Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { ApiError, type LlmConnection, type LlmLimit, type LlmPrice, type LlmShare, type LlmStoreState } from './api';
import { entry, type Key } from './i18n';
import { LLM_ERRORS, llmError, localAddError, ROLE_ERRORS, roleError, vendorText } from './llm-connections';
import { modelName } from './model-name';
import { REVOKE_ERRORS, revokeError, SHARE_ADD_ERRORS, shareAddError, SHARES_ERRORS, sharesError } from './llm-shares';
import { dollarsText, LIMIT_ERRORS, limitError, parseDollars, PRICE_ERRORS, priceError, priceFromDraft, usd, type PriceDraft } from './llm-limits';
import { launchWarmBrowser } from './test-browser';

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
    expect(llmError(new ApiError(400, 'address-refused', undefined, undefined, undefined, 'baseUrl'))).toBe('address-refused');
    expect(llmError(new ApiError(400, 'address-unresolved', undefined, undefined, undefined, 'baseUrl'))).toBe('address-unresolved');
    expect(llmError(new ApiError(502, 'address-refused'))).toBe('address-refused');
    expect(llmError(new Error('network'))).toBe('failed');
  });

  it('у каждой причины свой текст на EN и UK', () => {
    for (const e of LLM_ERRORS) {
      const text = entry(`llmError_${e}`);
      expect(text.en.trim()).not.toBe('');
      expect(text.uk.trim()).not.toBe('');
    }
    for (const e of ROLE_ERRORS) {
      const text = entry(`llmRoleError_${e}`);
      expect(text.en.trim()).not.toBe('');
      expect(text.uk.trim()).not.toBe('');
    }
  });

  it('отказ на смену роли (3.18): 409 main-required и not-created, 404, 400, 423, 503, 429 — по договору 3.6; прочее и сеть — failed', () => {
    expect(roleError(new ApiError(409, 'main-required'))).toBe('main-required');
    expect(roleError(new ApiError(409, 'not-created'))).toBe('not-created');
    expect(roleError(new ApiError(409, 'busy'))).toBe('failed');
    expect(roleError(new ApiError(404, 'not-found'))).toBe('not-found');
    expect(roleError(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'role'))).toBe('bad-request');
    expect(roleError(new ApiError(423, 'personal-closed'))).toBe('personal-closed');
    expect(roleError(new ApiError(503, 'keys-unavailable'))).toBe('keys-unavailable');
    expect(roleError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(roleError(new ApiError(500, 'oops'))).toBe('failed');
    expect(roleError(new Error('network'))).toBe('failed');
  });

  it('без сервера видно: нет ни ключа, ни адреса; короткий ключ или с пробелом; адрес не https (Т02.45)', () => {
    const ok = { key: 'sk-12345678', baseUrl: '' };
    expect(localAddError(ok)).toBeNull();
    expect(localAddError({ key: '', baseUrl: '' })).toBe('key');
    expect(localAddError({ key: 'short', baseUrl: '' })).toBe('key');
    expect(localAddError({ key: 'sk-1234 5678', baseUrl: '' })).toBe('key');
    // Модель по своему адресу — и без ключа; но начатый ключ должен быть годным.
    expect(localAddError({ key: '', baseUrl: 'https://api.example.com/v1' }, false)).toBeNull();
    expect(localAddError({ key: 'short', baseUrl: 'https://api.example.com/v1' }, false)).toBe('key');
    // Без права «Система» — только https; с правом — ещё http (адрес своей сети числом).
    expect(localAddError({ ...ok, baseUrl: 'http://api.example.com/v1' }, false)).toBe('baseUrl');
    expect(localAddError({ ...ok, baseUrl: 'http://10.0.0.5:8000/v1' }, true)).toBeNull();
    expect(localAddError({ ...ok, baseUrl: 'ftp://example.com' }, true)).toBe('baseUrl');
    expect(localAddError({ ...ok, baseUrl: 'https://user:pw@example.com/v1' }, true)).toBe('baseUrl');
    expect(localAddError({ ...ok, baseUrl: 'не адрес' }, true)).toBe('baseUrl');
  });

  it('кого узнала Система: имя поставщика, у известных совместимых — по адресу, у своего адреса — хост', () => {
    const tr = (k: Key): string => entry(k).en;
    expect(vendorText({ provider: 'google', baseUrl: null }, tr)).toBe('Google Gemini');
    expect(vendorText({ provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1' }, tr)).toBe('OpenRouter');
    expect(vendorText({ provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com' }, tr)).toBe('DeepSeek');
    expect(vendorText({ provider: 'openai-compatible', baseUrl: 'http://10.0.0.5:8000/v1' }, tr)).toBe('10.0.0.5:8000');
    expect(vendorText({ provider: 'openai-compatible', baseUrl: null }, tr)).toBe(entry('llmProvider_openai-compatible').en);
  });

  it('имя модели руками: видимая латиница без пробелов, до 200 знаков; пробелы по краям срезаются', () => {
    expect(modelName('  vendor/model-1:free ')).toBe('vendor/model-1:free');
    for (const bad of ['', '  ', 'две модели', 'a b', 'модель', 'x'.repeat(201)]) expect(modelName(bad)).toBeNull();
  });
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
const KEY = 'test-provider-key-Hk3Vx8Qw';
/** Ключ вида Anthropic (выдуманный): сервер узнаёт его сам. */
const ANT_KEY = 'sk-ant-test-Hk3Vx8Qw';
const WHOSE = [
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'openai', name: 'OpenAI' },
  { id: 'deepseek', name: 'DeepSeek' },
];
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
  browser = await launchWarmBrowser(base);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

interface Fail {
  status: number;
  body: Record<string, unknown>;
}

/** Адреса подключений по договору #184: список, добавление, проверка, модели, модель по умолчанию, удаление. */
class FakeLlm {
  store: LlmStoreState = 'open';
  list: LlmConnection[] = [];
  requests: { method: string; path: string; body: unknown }[] = [];
  /** Отказ на следующие запросы данного вида. */
  fail: Partial<
    Record<'create' | 'auto' | 'check' | 'models' | 'model' | 'delete' | 'role' | 'limit' | 'prices' | 'price' | 'shares' | 'grant' | 'revoke' | 'shareLimit', Fail>
  > = {};
  /** Выдачи по подключениям (3.10) и люди установки по почте. */
  shares: Record<string, LlmShare[]> = {};
  people: Record<string, string> = { 'anna@example.com': '00000000-0000-4000-8000-0000000000b1', 'ivan@example.com': '00000000-0000-4000-8000-0000000000b2' };
  /** Расход каждого получателя за период, µUSD. */
  shareSpent: Record<string, number> = {};
  /** Таблица цен (3.9): GET у всех, правка — только при priceRight. */
  prices: LlmPrice[] = [];
  priceRight = true;
  priceRequests: { method: string; body: unknown }[] = [];
  /** Израсходовано в текущем периоде, µUSD: ставится в лимит при сохранении. */
  spent = 0;
  /** Задержка ответа на проверку, мс: чтобы увидеть «проверяем». */
  checkDelay = 0;
  seq = 0;
  createDelay = 0;
  models = [
    { id: 'stub-fast', name: 'Stub fast' },
    { id: 'stub-slow', name: 'stub-slow' },
  ];

  async attach(context: BrowserContext): Promise<void> {
    await context.route(/\/api\/me\/llm-connections(\/.*)?$/, (route) => this.handle(route));
    await context.route(/\/api\/llm-prices$/, (route) => this.handlePrices(route));
  }

  limitOf(amount: number, period: 'day' | 'month'): LlmLimit {
    return {
      amount,
      period,
      currency: 'USD',
      spent: this.spent,
      periodStart: period === 'day' ? '2026-12-21T00:00:00.000Z' : '2026-12-01T00:00:00.000Z',
      resetsAt: period === 'day' ? '2026-12-22T00:00:00.000Z' : '2027-01-01T00:00:00.000Z',
      reached: this.spent >= amount,
    };
  }

  private async handlePrices(route: Route): Promise<void> {
    const req = route.request();
    const method = req.method();
    const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
    this.priceRequests.push({ method, body });
    if (method === 'GET') {
      if (this.fail.prices) return this.json(route, this.fail.prices.status, this.fail.prices.body);
      return this.json(route, 200, { currency: 'USD', unit: 'micro-usd-per-million', prices: this.prices });
    }
    if (!this.priceRight) return this.json(route, 403, { error: 'forbidden' });
    if (this.fail.price) return this.json(route, this.fail.price.status, this.fail.price.body);
    const same = (p: LlmPrice): boolean => p.provider === body?.['provider'] && p.model === body?.['model'];
    if (method === 'PUT') {
      const price = { ...(body as unknown as LlmPrice), updatedAt: '2026-12-21T09:30:00.000Z' };
      this.prices = [...this.prices.filter((p) => !same(p)), price];
      return this.json(route, 200, { price });
    }
    if (method === 'DELETE') {
      if (!this.prices.some(same)) return this.json(route, 404, { error: 'not-found' });
      this.prices = this.prices.filter((p) => !same(p));
      return this.json(route, 200, { ok: true });
    }
    return this.json(route, 405, { error: 'method' });
  }

  private json(route: Route, status: number, body?: unknown): Promise<void> {
    return route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });
  }

  /** Выдачи (договор #220): только у своего; у выданного — 403. */
  private handleShares(route: Route, method: string, body: Record<string, unknown> | null, id: string, personId: string | undefined, limit: boolean): Promise<void> {
    const c = this.list.find((x) => x.id === id);
    if (!c) return this.json(route, 404, { error: 'not-found' });
    if (c.shared) return this.json(route, 403, { error: 'forbidden' });
    const list = this.shares[id] ?? [];
    const withSpent = (s: LlmShare): LlmShare => ({ ...s, spent: this.shareSpent[s.person.id] ?? 0 });
    if (!personId) {
      if (method === 'GET') {
        if (this.fail.shares) return this.json(route, this.fail.shares.status, this.fail.shares.body);
        return this.json(route, 200, {
          period: { period: 'month', start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' },
          own: { spent: this.spent },
          shares: list.map(withSpent),
        });
      }
      if (this.fail.grant) return this.json(route, this.fail.grant.status, this.fail.grant.body);
      const email = typeof body?.['email'] === 'string' ? body['email'].trim().toLowerCase() : '';
      if (email === '' || email === 'master@example.com') return this.json(route, 400, { error: 'bad-request', field: 'email' });
      const pid = this.people[email];
      if (!pid) return this.json(route, 404, { error: 'unknown-person' });
      const was = list.find((s) => s.person.id === pid);
      if (was) return this.json(route, 200, { share: was });
      const share: LlmShare = { person: { id: pid, email }, role: null, limit: null, createdAt: '2026-12-21T10:00:00.000Z' };
      this.shares[id] = [...list, share];
      return this.json(route, 201, { share });
    }
    const s = list.find((x) => x.person.id === personId);
    if (!s) return this.json(route, 404, { error: 'not-found' });
    if (!limit) {
      if (this.fail.revoke) return this.json(route, this.fail.revoke.status, this.fail.revoke.body);
      this.shares[id] = list.filter((x) => x !== s);
      return route.fulfill({ status: 204 });
    }
    if (this.fail.shareLimit) return this.json(route, this.fail.shareLimit.status, this.fail.shareLimit.body);
    let next: LlmShare;
    if (method === 'DELETE') next = { ...s, limit: null };
    else {
      const amount = body?.['amount'];
      const period = body?.['period'] ?? 'month';
      if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1) return this.json(route, 400, { error: 'bad-request', field: 'amount' });
      if (period !== 'day' && period !== 'month') return this.json(route, 400, { error: 'bad-request', field: 'period' });
      if (c.defaultModel && !this.prices.some((p) => p.provider === c.provider && p.model === c.defaultModel)) {
        return this.json(route, 409, { error: 'no-price', field: 'defaultModel' });
      }
      const spent = this.shareSpent[s.person.id] ?? 0;
      next = { ...s, limit: { ...this.limitOf(amount, period), spent, reached: spent >= amount } };
    }
    this.shares[id] = list.map((x) => (x === s ? next : x));
    return this.json(route, 200, { share: next });
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice('/api/me/llm-connections'.length);
    const method = req.method();
    const body = req.postData() ? (req.postDataJSON() as Record<string, unknown>) : null;
    this.requests.push({ method, path, body });
    if (path === '' && method === 'GET') return this.json(route, 200, { store: this.store, connections: this.list });
    if (path === '' && method === 'POST') {
      if (this.createDelay) await new Promise((ok) => setTimeout(ok, this.createDelay));
      if (this.fail.create) return this.json(route, this.fail.create.status, this.fail.create.body);
      // Кого узнаёт сервер (3.31): назван → адрес → вид ключа → вопрос.
      const key = typeof body?.['key'] === 'string' ? body['key'] : '';
      const url = typeof body?.['baseUrl'] === 'string' ? body['baseUrl'] : body?.['provider'] === 'deepseek' ? 'https://api.deepseek.com' : null;
      const named = body?.['provider'] === 'deepseek' ? undefined : body?.['provider'];
      const provider = named ?? (url ? 'openai-compatible' : key.startsWith('sk-ant-') ? 'anthropic' : key.startsWith('AIza') ? 'google' : null);
      if (provider === null) return this.json(route, 400, { error: 'provider-unknown', field: 'provider', providers: WHOSE });
      const c: LlmConnection = {
        id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`,
        provider: provider as LlmConnection['provider'],
        name: typeof body?.['name'] === 'string' ? body['name'] : url ? new URL(url).hostname : String(provider),
        baseUrl: url,
        keyLast4: key === '' ? null : key.slice(-4),
        defaultModel: null,
        // 3.6: первое подключение само становится основным.
        role: this.list.length === 0 ? 'main' : null,
        createdAt: `2026-12-21T08:00:${String(this.seq).padStart(2, '0')}.000Z`,
      };
      // Экран просит проверить ключ сразу; без auto сервер сохранил бы и негодный.
      if (body?.['auto'] !== true) return this.json(route, 500, { error: 'auto-expected' });
      if (!this.fail.auto) c.defaultModel = this.models[0]?.id ?? null;
      this.list = [c, ...this.list];
      return this.json(route, 201, this.fail.auto ? { connection: c, models: null, reason: this.fail.auto.body['error'] } : { connection: c, models: this.models });
    }
    const sh = /^\/([^/]+)\/shares(?:\/([^/]+))?(\/limit)?$/.exec(path);
    if (sh) return this.handleShares(route, method, body, sh[1] as string, sh[2], Boolean(sh[3]));
    const m = /^\/([^/]+)(\/check|\/models|\/default-model|\/role|\/limit)?$/.exec(path);
    const c = this.list.find((x) => x.id === m?.[1]);
    if (!m || !c) return this.json(route, 404, { error: 'not-found' });
    // Выданное другим (3.10): менять может только владелец; модели и роль — можно.
    if (c.shared && m[2] !== '/models' && m[2] !== '/role') return this.json(route, 403, { error: 'forbidden' });
    if (m[2] === '/check') {
      if (this.checkDelay) await new Promise((r) => setTimeout(r, this.checkDelay));
      if (this.fail.check) return this.json(route, this.fail.check.status, this.fail.check.body);
      return this.json(route, 200, { ok: true });
    }
    if (m[2] === '/default-model' && body?.['auto'] === true) {
      if (this.checkDelay) await new Promise((r) => setTimeout(r, this.checkDelay));
      if (this.fail.auto) return this.json(route, this.fail.auto.status, this.fail.auto.body);
      const connection = { ...c, defaultModel: c.defaultModel ?? this.models[0]?.id ?? null };
      this.list = this.list.map((x) => (x.id === c.id ? connection : x));
      return this.json(route, 200, { connection, models: this.models });
    }
    if (m[2] === '/models') {
      if (this.fail.models) return this.json(route, this.fail.models.status, this.fail.models.body);
      return this.json(route, 200, { models: this.models });
    }
    if (m[2] === '/default-model') {
      if (this.fail.model) return this.json(route, this.fail.model.status, this.fail.model.body);
      const next = { ...c, defaultModel: (body?.['model'] as string | null) ?? null };
      this.list = this.list.map((x) => (x.id === c.id ? next : x));
      return this.json(route, 200, { connection: next });
    }
    if (m[2] === '/limit') {
      if (this.fail.limit) return this.json(route, this.fail.limit.status, this.fail.limit.body);
      if (method === 'DELETE') {
        this.list = this.list.map((x) => (x.id === c.id ? { ...x, limit: null } : x));
        return this.json(route, 200, { store: this.store, connections: this.list });
      }
      const amount = body?.['amount'];
      const period = body?.['period'] ?? 'month';
      if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1) return this.json(route, 400, { error: 'bad-request', field: 'amount' });
      if (period !== 'day' && period !== 'month') return this.json(route, 400, { error: 'bad-request', field: 'period' });
      if (c.defaultModel && !this.prices.some((p) => p.provider === c.provider && p.model === c.defaultModel)) {
        return this.json(route, 409, { error: 'no-price', field: 'defaultModel' });
      }
      this.list = this.list.map((x) => (x.id === c.id ? { ...x, limit: this.limitOf(amount, period) } : x));
      return this.json(route, 200, { store: this.store, connections: this.list });
    }
    if (m[2] === '/role') {
      if (this.fail.role) return this.json(route, this.fail.role.status, this.fail.role.body);
      const role = body?.['role'] as LlmConnection['role'];
      if (role !== 'main' && role !== 'secondary' && role !== null) return this.json(route, 400, { error: 'bad-request', field: 'role' });
      if (c.role === 'main' && role !== 'main') return this.json(route, 409, { error: 'main-required' });
      this.list = this.list.map((x) => {
        if (x.id === c.id) return { ...x, role };
        // Основная на вторую — обмен местами; основная на подключение без роли — прежняя основная без роли.
        if (role === 'main' && x.role === 'main') return { ...x, role: c.role === 'secondary' ? 'secondary' : null };
        if (role === 'secondary' && x.role === 'secondary') return { ...x, role: null };
        return x;
      });
      return this.json(route, 200, { store: this.store, connections: this.list });
    }
    if (method === 'DELETE') {
      if (this.fail.delete) return this.json(route, this.fail.delete.status, this.fail.delete.body);
      this.list = this.list.filter((x) => x.id !== c.id);
      // Удалили основную: основной становится вторая, без второй — самое раннее из оставшихся.
      if (c.role === 'main' && this.list.length > 0) {
        const next =
          this.list.find((x) => x.role === 'secondary') ?? [...this.list].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
        this.list = this.list.map((x) => (x.id === next?.id ? { ...x, role: 'main' } : x));
      }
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

async function add(page: Page, input: { baseUrl?: string; name?: string; key?: string }): Promise<void> {
  await page.getByTestId('llm-add-base-url').fill(input.baseUrl ?? '');
  await page.getByTestId('llm-add-name').fill(input.name ?? '');
  await page.getByTestId('llm-add-key').fill(input.key ?? '');
  await page.getByTestId('llm-add-save').click();
}
const posts = (fake: FakeLlm): unknown[] => fake.requests.filter((r) => r.method === 'POST' && r.path === '').map((r) => r.body);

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
  it('пусто: объяснение (Т02.03); в форме ключ, адрес и название, списка поставщиков нет (Т02.45); у сотрудника адрес — публичный https', async () => {
    const fake = new FakeLlm();
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-empty').waitFor();
      expect(await page.getByTestId('llm-empty').textContent()).toBe(entry('llmEmpty').en);
      expect(await page.getByTestId('llm-add').locator('select').count()).toBe(0);
      expect(await page.getByTestId('llm-add').textContent()).toContain(entry('llmBaseUrlHintPublic').en);
      const key = page.getByTestId('llm-add-key');
      expect(await key.getAttribute('type')).toBe('password');
      expect(await key.getAttribute('autocomplete')).toBe('off');
      // Публичный адрес по http видно без сервера: только https.
      await add(page, { baseUrl: 'http://api.example.com/v1', key: KEY });
      await expect.poll(() => page.getByTestId('llm-add-error').getAttribute('data-field')).toBe('baseUrl');
      expect(await page.getByTestId('llm-add-error').textContent()).toBe(entry('llmField_baseUrlPublic').en);
      expect(posts(fake)).toEqual([]);
      for (const id of ['llm-store-absent', 'llm-store-closed', 'llm-add-whose']) expect(await page.getByTestId(id).count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('один ключ: Система узнала поставщика, проверила ключ и сама поставила модель; человек меняет её в том же списке (Т02.45, Т02.48)', async () => {
    const fake = new FakeLlm();
    fake.createDelay = 300;
    const { context, page, errors } = await open(fake, 'employee');
    try {
      await add(page, { key: ANT_KEY });
      const row = page.getByTestId('llm-connection');
      const status = row.getByTestId('llm-connection-status');
      await page.getByTestId('llm-add-checking').waitFor();
      await expect.poll(() => status.getAttribute('data-state')).toBe('ok');
      expect(posts(fake)).toEqual([{ key: ANT_KEY, auto: true }]);
      // Один запрос к поставщику: отдельных «проверить» и «список» нет.
      const id = fake.list[0]?.id;
      expect(fake.requests.filter((r) => r.path !== '')).toEqual([]);
      expect(await row.getByTestId('llm-connection-provider').textContent()).toBe('Anthropic');
      expect(await row.getByTestId('llm-connection-key').textContent()).toBe('••••x8Qw');
      expect(await page.getByTestId('llm-add-key').inputValue()).toBe('');
      expect(await page.content()).not.toContain(ANT_KEY);

      const select = row.getByTestId('llm-connection-model-select');
      expect(await select.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'stub-fast', 'stub-slow']);
      expect(await select.inputValue()).toBe('stub-fast');
      expect(await row.getByTestId('llm-connection-model').textContent()).toBe('Stub fast');
      expect(await row.getByTestId('llm-connection-model-auto').textContent()).toBe(entry('llmModelAuto').en);

      await select.selectOption('stub-slow');
      await row.getByTestId('llm-connection-model-saved').waitFor();
      expect(fake.requests.at(-1)).toMatchObject({ method: 'PUT', path: `/${id}/default-model`, body: { model: 'stub-slow' } });
      expect(await row.getByTestId('llm-connection-model-auto').count()).toBe(0);
      // Выбор человека переживает обновление страницы.
      await page.reload();
      await expect.poll(() => select.inputValue()).toBe('stub-slow');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('ключ не узнан: вопрос «чей это ключ», введённое на месте, ничего не сохранено; ответ — одно нажатие (Т02.46)', async () => {
    const fake = new FakeLlm();
    const { context, page } = await open(fake, 'employee');
    try {
      await add(page, { name: 'Моя', key: KEY });
      const whose = page.getByTestId('llm-add-whose');
      await whose.waitFor();
      expect(await whose.locator('button').allTextContents()).toEqual(['Anthropic', 'OpenAI', 'DeepSeek', entry('llmWhoseOther').en]);
      expect(await page.getByTestId('llm-connection').count()).toBe(0);
      expect(fake.requests.filter((r) => r.path !== '')).toEqual([]);
      expect(await page.getByTestId('llm-add-key').inputValue()).toBe(KEY);
      expect(await page.getByTestId('llm-add-name').inputValue()).toBe('Моя');

      // «Другой»: просим адрес и ставим в него курсор, запроса нет.
      await page.getByTestId('llm-add-whose-other').click();
      const error = page.getByTestId('llm-add-error');
      expect(await error.getAttribute('data-error')).toBe('address-needed');
      expect(await error.getAttribute('data-field')).toBe('baseUrl');
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('llm-add-base-url');
      expect(posts(fake)).toHaveLength(1);

      // Вопрос уходит, когда ключ меняют: он был о прежнем ключе.
      await page.getByTestId('llm-add-save').click();
      await whose.waitFor();
      await page.getByTestId('llm-add-key').fill(`${KEY}2`);
      expect(await whose.count()).toBe(0);
      await page.getByTestId('llm-add-save').click();
      await page.getByTestId('llm-add-whose-deepseek').click();
      const row = page.getByTestId('llm-connection');
      await expect.poll(() => row.getByTestId('llm-connection-status').getAttribute('data-state')).toBe('ok');
      expect(posts(fake).at(-1)).toEqual({ key: `${KEY}2`, name: 'Моя', provider: 'deepseek', auto: true });
      expect(await row.getByTestId('llm-connection-provider').textContent()).toBe('DeepSeek');
      expect(await row.getByTestId('llm-connection-name').textContent()).toBe('Моя');
      expect(await whose.count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('один адрес без ключа: подключилось, «без ключа», виден хост (Т02.45)', async () => {
    const fake = new FakeLlm();
    const { context, page } = await open(fake, 'master');
    try {
      await add(page, { baseUrl: ' http://10.0.0.5:8000/v1 ' });
      const row = page.getByTestId('llm-connection');
      await expect.poll(() => row.getByTestId('llm-connection-status').getAttribute('data-state')).toBe('ok');
      expect(posts(fake)).toEqual([{ baseUrl: 'http://10.0.0.5:8000/v1', auto: true }]);
      expect(await row.getByTestId('llm-connection-key').textContent()).toBe(entry('llmKeyNone').en);
      expect(await row.getByTestId('llm-connection-status').textContent()).toBe(entry('llmOkNoKey').en);
      expect(await row.getByTestId('llm-connection-check').textContent()).toBe(entry('llmCheckNoKey').en);
      expect(await row.getByTestId('llm-connection-provider').textContent()).toBe('10.0.0.5:8000');
      await row.getByTestId('llm-connection-delete').click();
      expect(await page.getByTestId('llm-delete-confirm').textContent()).toContain(entry('llmKeyNone').en);
      await page.getByTestId('llm-delete-confirm-no').click();
      // Адрес без ключа не пустил: дело не в «неверном ключе», его просто нет.
      fake.fail.create = { status: 502, body: { error: 'bad-key' } };
      await add(page, { baseUrl: 'http://10.0.0.6:8000/v1' });
      await expect.poll(() => page.getByTestId('llm-add-error').textContent()).toBe(entry('llmNeedsKey').en);
      expect(await row.count()).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('поставщик не принял новый ключ: причина в форме, строки нет, адрес и название на месте; экран ничего не удаляет и не досылает (#299)', async () => {
    const fake = new FakeLlm();
    fake.fail.create = { status: 502, body: { error: 'bad-key' } };
    fake.createDelay = 300;
    const { context, page } = await open(fake, 'employee');
    try {
      await add(page, { baseUrl: 'https://models.example.com/v1', name: 'Своя', key: KEY });
      expect(await page.getByTestId('llm-add-checking').textContent()).toBe(entry('llmChecking').en);
      const error = page.getByTestId('llm-add-error');
      await expect.poll(() => error.getAttribute('data-error')).toBe('bad-key');
      expect(await error.getAttribute('data-field')).toBe('key');
      expect(await error.textContent()).toBe(entry('llmError_bad-key').en);
      expect(await page.getByTestId('llm-add-checking').count()).toBe(0);
      expect(await page.getByTestId('llm-connection').count()).toBe(0);
      expect(fake.requests.filter((r) => r.method !== 'GET').map((r) => r.method)).toEqual(['POST']);
      expect(await page.getByTestId('llm-add-key').inputValue()).toBe('');
      expect(await page.getByTestId('llm-add-base-url').inputValue()).toBe('https://models.example.com/v1');
      expect(await page.getByTestId('llm-add-name').inputValue()).toBe('Своя');
    } finally {
      await context.close();
    }
  });

  it('первая проверка упёрлась в предел: «Проверить ключ» потом ставит среднюю модель, и после обновления страницы тоже (Т02.48)', async () => {
    const fake = new FakeLlm();
    fake.fail.auto = { status: 429, body: { error: 'too-many' } };
    const { context, page } = await open(fake, 'employee');
    try {
      await add(page, { key: ANT_KEY });
      const status = page.getByTestId('llm-connection-status');
      await expect.poll(() => status.getAttribute('data-error')).toBe('too-many');
      await page.reload();
      await page.getByTestId('llm-connection').waitFor();
      delete fake.fail.auto;
      await page.getByTestId('llm-connection-check').click();
      await expect.poll(() => status.getAttribute('data-state')).toBe('ok');
      expect(await page.getByTestId('llm-connection-model-select').inputValue()).toBe('stub-fast');
      expect(await page.getByTestId('llm-connection-model-auto').count()).toBe(1);
    } finally {
      await context.close();
    }
  });

  it('поставщик списка не отдаёт: сказано про список, а не про «недоступную модель»; вписали имя — причина ушла (Т02.47)', async () => {
    const fake = new FakeLlm();
    fake.fail.auto = { status: 502, body: { error: 'model-unavailable' } };
    const { context, page } = await open(fake, 'employee');
    try {
      await add(page, { key: ANT_KEY });
      const status = page.getByTestId('llm-connection-status');
      await expect.poll(() => status.textContent()).toBe(entry('llmNoList').en);
      await page.getByTestId('llm-connection-model-name').fill('vendor/any');
      await page.getByTestId('llm-connection-model-name-save').click();
      await page.getByTestId('llm-connection-model-saved').waitFor();
      expect(await status.count()).toBe(0);
      expect(await page.getByTestId('llm-connection-model').textContent()).toBe('vendor/any');
    } finally {
      await context.close();
    }
  });

  it('списка нет: подключение остаётся с причиной, имя модели вписывают сразу; негодное имя не уходит (Т02.47)', async () => {
    const fake = new FakeLlm();
    fake.fail.auto = { status: 502, body: { error: 'provider-unavailable' } };
    const { context, page } = await open(fake, 'employee');
    try {
      await add(page, { key: ANT_KEY });
      const row = page.getByTestId('llm-connection');
      await expect.poll(() => row.getByTestId('llm-connection-status').getAttribute('data-error')).toBe('provider-unavailable');
      const field = row.getByTestId('llm-connection-model-name');
      await field.fill('две модели');
      await row.getByTestId('llm-connection-model-name-save').click();
      expect(await field.getAttribute('aria-invalid')).toBe('true');
      expect(fake.requests.at(-1)?.method).toBe('POST');

      // «Проверить ключ» пробует то же ещё раз: модель ставится сама.
      delete fake.fail.auto;
      await row.getByTestId('llm-connection-check').click();
      await expect.poll(() => row.getByTestId('llm-connection-model-select').inputValue()).toBe('stub-fast');
      expect(await field.count()).toBe(0);

      // Вписать имя вместо списка: показано так же, как выбранное.
      await row.getByTestId('llm-connection-model-manual').click();
      await field.fill(' vendor/new-1 ');
      await field.press('Enter');
      await row.getByTestId('llm-connection-model-saved').waitFor();
      expect(fake.requests.at(-1)?.body).toEqual({ model: 'vendor/new-1' });
      expect(await row.getByTestId('llm-connection-model').textContent()).toBe('vendor/new-1');
      expect(await row.getByTestId('llm-connection-model-select').inputValue()).toBe('vendor/new-1');
    } finally {
      await context.close();
    }
  });

  it('отказы формы: пусто — сразу, без запроса; сервер не принял адрес — baseUrl; нет права — forbidden', async () => {
    const fake = new FakeLlm();
    const { context, page } = await open(fake, 'master');
    try {
      const error = page.getByTestId('llm-add-error');
      await page.getByTestId('llm-add-save').click();
      await expect.poll(() => error.getAttribute('data-field')).toBe('key');
      expect(await error.getAttribute('data-error')).toBe('bad-request');
      expect(await error.getAttribute('role')).toBe('alert');
      expect(posts(fake)).toEqual([]);

      fake.fail.create = { status: 400, body: { error: 'bad-request', field: 'baseUrl' } };
      await add(page, { baseUrl: 'http://example.com/v1', name: 'Работа', key: KEY });
      await expect.poll(() => posts(fake).length).toBe(1);
      await expect.poll(() => error.getAttribute('data-field')).toBe('baseUrl');
      expect(await error.getAttribute('data-error')).toBe('bad-request');
      // Отказ ничего не стирает.
      expect(await page.getByTestId('llm-add-key').inputValue()).toBe(KEY);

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
    fake.list = [connection({ defaultModel: 'stub-fast' })];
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
      // Выбор модели виден и без проверки, в нём пока только «не выбрана» и текущая.
      const only = await row.getByTestId('llm-connection-model-select').locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
      expect(only).toEqual(['', 'stub-fast']);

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

  it('хранилище: «код не создан» — Мастеру ссылка на «Система → Данные», сотруднику нет; формы нет, пока ключи сохранять некуда (3.30)', async () => {
    for (const role of ['master', 'employee'] as const) {
      const fake = new FakeLlm();
      fake.store = 'absent';
      const { context, page } = await open(fake, role);
      try {
        await page.getByTestId('llm-store-absent').waitFor();
        expect(await page.getByTestId('llm-store-absent-link').count()).toBe(role === 'master' ? 1 : 0);
        // Неработающей формы нет вовсе, и звать «добавьте ниже» некуда (3.30).
        expect(await page.getByTestId('llm-add').count()).toBe(0);
        expect(await page.getByTestId('llm-empty').count()).toBe(0);
        if (role === 'master') {
          expect(await page.getByTestId('llm-store-absent-link').getAttribute('href')).toBe('/system/data?from=models');
        }
        // Код создали, человек вернулся на вкладку: форма на месте без обновления страницы.
        fake.store = 'open';
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.getByTestId('llm-add-key').waitFor();
        expect(await page.getByTestId('llm-add-key').isEnabled()).toBe(true);
        expect(await page.getByTestId('llm-store-absent').count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it('хранилище заперто у сотрудника: список виден, формы нет; Мастер ввёл код — форма возвращается сама (3.30)', async () => {
    // Внутри настоящее ожидание: вкладка перечитывает хранилище раз в 3 с, поэтому предел теста больше обычных 5 с.
    const fake = new FakeLlm();
    fake.store = 'closed';
    fake.list = [connection()];
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-store-closed').waitFor();
      expect(await page.getByTestId('llm-store-absent').count()).toBe(0);
      expect(await page.getByTestId('llm-store-closed-link').count()).toBe(0);
      expect(await page.getByTestId('llm-add').count()).toBe(0);
      // Список виден и при запертом хранилище.
      expect(await page.getByTestId('llm-connection').count()).toBe(1);
      // Код ввёл Мастер у себя: форма возвращается сама.
      fake.store = 'open';
      await page.getByTestId('llm-add-save').waitFor({ timeout: 4_500 });
      expect(await page.getByTestId('llm-store-closed').count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 15_000);

  it('заперто у Мастера — кнопка «Ввести код»; хранилище не отвечает — форма и кнопка не показаны (3.30)', async () => {
    const fake = new FakeLlm();
    fake.store = 'closed';
    const { context, page } = await open(fake, 'master');
    try {
      expect(await page.getByTestId('llm-store-closed-link').getAttribute('href')).toBe('/system/data?from=models');
      fake.store = 'unavailable';
      await page.reload();
      await page.getByTestId('llm-store-unavailable').waitFor();
      expect(await page.getByTestId('llm-add').count()).toBe(0);
      expect(await page.getByTestId('llm-store-unavailable').locator('a').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('хранилище заперли, пока вкладка открыта: 423 на проверке — причина у строки и «заперто» вместо формы', async () => {
    const fake = new FakeLlm();
    fake.list = [connection({ defaultModel: 'stub-fast' })];
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-connection').waitFor();
      expect(await page.getByTestId('llm-store-closed').count()).toBe(0);
      fake.fail.check = { status: 423, body: { error: 'personal-closed' } };
      await page.getByTestId('llm-connection-check').click();
      await page.getByTestId('llm-store-closed').waitFor();
      expect(await page.getByTestId('llm-connection-status').getAttribute('data-error')).toBe('personal-closed');
      expect(await page.getByTestId('llm-add').count()).toBe(0);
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

describe('Э95 «Модели»: основная и вторая, второй поставщик (3.18)', () => {
  const A = '00000000-0000-4000-8000-0000000000a1';
  const B = '00000000-0000-4000-8000-0000000000b2';
  const C = '00000000-0000-4000-8000-0000000000c3';
  const three = (): LlmConnection[] => [
    connection({ id: C, name: 'Третье', provider: 'google', createdAt: '2026-12-21T07:03:00.000Z' }),
    connection({ id: B, name: 'Второе', provider: 'openai', createdAt: '2026-12-21T07:02:00.000Z' }),
    connection({ id: A, name: 'Первое', role: 'main', defaultModel: 'stub-fast', createdAt: '2026-12-21T07:01:00.000Z' }),
  ];
  const rowOf = (page: Page, id: string) => page.locator(`[data-testid="llm-connection"][data-id="${id}"]`);
  const roles = (page: Page) =>
    page.getByTestId('llm-connection').evaluateAll((els) => els.map((e) => `${(e as HTMLElement).dataset['id']?.slice(-2)}:${(e as HTMLElement).dataset['role']}`));
  const buttons = (page: Page, id: string) =>
    rowOf(page, id)
      .locator('.llm-actions button')
      .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset['testid']));

  it('роль видна у каждого; кнопки только те, что имеют смысл; обмен местами и «убрать вторую» — роли из ответа сервера', async () => {
    const fake = new FakeLlm();
    fake.list = three();
    const { context, page, errors } = await open(fake, 'employee');
    try {
      await rowOf(page, A).waitFor();
      expect(await roles(page)).toEqual(['c3:none', 'b2:none', 'a1:main']);
      expect(await rowOf(page, A).getByTestId('llm-connection-role').textContent()).toBe(entry('llmRoleMain').en);
      expect(await rowOf(page, A).getByTestId('llm-connection-main-hint').textContent()).toBe(entry('llmRoleMainHint').en);
      expect(await rowOf(page, B).getByTestId('llm-connection-role').count()).toBe(0);
      expect(await buttons(page, A)).toEqual(['llm-connection-check', 'llm-connection-delete']);
      expect(await buttons(page, B)).toEqual(['llm-connection-make-main', 'llm-connection-make-secondary', 'llm-connection-check', 'llm-connection-delete']);
      expect(await rowOf(page, C).getByTestId('llm-connection-provider').textContent()).toBe('Google Gemini');

      await rowOf(page, B).getByTestId('llm-connection-make-secondary').click();
      await expect.poll(() => roles(page)).toEqual(['c3:none', 'b2:secondary', 'a1:main']);
      expect(fake.requests.at(-1)).toMatchObject({ method: 'PUT', path: `/${B}/role`, body: { role: 'secondary' } });
      expect(await rowOf(page, B).getByTestId('llm-connection-role').textContent()).toBe(entry('llmRoleSecondary').en);
      expect(await buttons(page, B)).toEqual(['llm-connection-make-main', 'llm-connection-clear-secondary', 'llm-connection-check', 'llm-connection-delete']);

      // Основная на вторую: меняются две строки сразу, обе из ответа сервера.
      await rowOf(page, B).getByTestId('llm-connection-make-main').click();
      await expect.poll(() => roles(page)).toEqual(['c3:none', 'b2:main', 'a1:secondary']);
      expect(await page.getByTestId('llm-connection-main-hint').count()).toBe(1);

      await rowOf(page, A).getByTestId('llm-connection-clear-secondary').click();
      await expect.poll(() => roles(page)).toEqual(['c3:none', 'b2:main', 'a1:none']);
      expect(fake.requests.at(-1)?.body).toEqual({ role: null });
      expect(await page.getByTestId('llm-connection-role-error').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('отказ на смену роли: main-required и сбой сети — понятный текст у строки, отметки как были', async () => {
    const fake = new FakeLlm();
    fake.list = three();
    const { context, page } = await open(fake, 'employee');
    try {
      await rowOf(page, A).waitFor();
      fake.fail.role = { status: 409, body: { error: 'main-required' } };
      await rowOf(page, B).getByTestId('llm-connection-make-main').click();
      const err = rowOf(page, B).getByTestId('llm-connection-role-error');
      await expect.poll(() => err.getAttribute('data-error')).toBe('main-required');
      expect(await err.textContent()).toBe(entry('llmRoleError_main-required').en);
      expect(await err.getAttribute('role')).toBe('alert');
      expect(await roles(page)).toEqual(['c3:none', 'b2:none', 'a1:main']);

      delete fake.fail.role;
      await context.route(/\/role$/, (route) => route.abort());
      await rowOf(page, C).getByTestId('llm-connection-make-secondary').click();
      await expect.poll(() => rowOf(page, C).getByTestId('llm-connection-role-error').getAttribute('data-error')).toBe('failed');
      expect(await rowOf(page, B).getByTestId('llm-connection-role-error').count()).toBe(0);
      expect(await roles(page)).toEqual(['c3:none', 'b2:none', 'a1:main']);
      expect(await rowOf(page, C).getByTestId('llm-connection-make-secondary').isEnabled()).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('удалили основную — новая основная видна сразу: вторая, а без второй — самое раннее (назначает сервер)', async () => {
    const fake = new FakeLlm();
    fake.list = three().map((c) => (c.id === C ? { ...c, role: 'secondary' as const } : c));
    const { context, page } = await open(fake, 'employee');
    try {
      await rowOf(page, A).getByTestId('llm-connection-delete').click();
      await page.getByTestId('llm-delete-confirm-yes').click();
      await expect.poll(() => roles(page)).toEqual(['c3:main', 'b2:none']);
      await rowOf(page, C).getByTestId('llm-connection-delete').click();
      await page.getByTestId('llm-delete-confirm-yes').click();
      await expect.poll(() => roles(page)).toEqual(['b2:main']);
      await rowOf(page, B).getByTestId('llm-connection-main-hint').waitFor();
    } finally {
      await context.close();
    }
  });

  it('модель по умолчанию: выбор виден сразу с текущей; список — только при открытии выбора; у каждой строки своя', async () => {
    const fake = new FakeLlm();
    fake.list = [
      connection({ id: B, name: 'Второе', provider: 'openai', defaultModel: 'stub-slow' }),
      connection({ id: A, name: 'Первое', role: 'main', defaultModel: 'stub-fast' }),
    ];
    const { context, page } = await open(fake, 'employee');
    try {
      const selA = rowOf(page, A).getByTestId('llm-connection-model-select');
      const selB = rowOf(page, B).getByTestId('llm-connection-model-select');
      await selA.waitFor();
      const values = (sel: typeof selA) => sel.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
      expect(await values(selA)).toEqual(['', 'stub-fast']);
      expect(await selA.inputValue()).toBe('stub-fast');
      expect(await selB.inputValue()).toBe('stub-slow');
      // При открытии вкладки к поставщику не ходим.
      expect(fake.requests.filter((r) => r.path !== '')).toEqual([]);

      await selA.focus();
      await expect.poll(() => values(selA)).toEqual(['', 'stub-fast', 'stub-slow']);
      expect(fake.requests.filter((r) => r.path.endsWith('/models')).map((r) => r.path)).toEqual([`/${A}/models`]);
      expect(fake.requests.some((r) => r.path.endsWith('/check'))).toBe(false);
      await selA.selectOption('stub-slow');
      await rowOf(page, A).getByTestId('llm-connection-model-saved').waitFor();
      expect(fake.requests.at(-1)).toMatchObject({ method: 'PUT', path: `/${A}/default-model`, body: { model: 'stub-slow' } });
      expect(await selB.inputValue()).toBe('stub-slow');
      expect(await values(selB)).toEqual(['', 'stub-slow']);

      // Сбой подгрузки списка — причина у строки, текущая модель остаётся; повторное открытие спрашивает снова.
      fake.fail.models = { status: 502, body: { error: 'provider-unavailable' } };
      await selB.focus();
      const err = rowOf(page, B).getByTestId('llm-connection-model-error');
      await expect.poll(() => err.getAttribute('data-error')).toBe('provider-unavailable');
      expect(await selB.inputValue()).toBe('stub-slow');
      delete fake.fail.models;
      await selA.focus();
      await selB.focus();
      await expect.poll(() => values(selB)).toEqual(['', 'stub-fast', 'stub-slow']);
      expect(await selB.inputValue()).toBe('stub-slow');
    } finally {
      await context.close();
    }
  });

  it('добавление: google; публичный «совместимый» у сотрудника; адрес отклонён или не найден — у поля адреса; address-refused при проверке', async () => {
    const fake = new FakeLlm();
    const { context, page } = await open(fake, 'employee');
    try {
      await add(page, { name: 'Gemini', key: 'AIza-test-Hk3Vx8Qw' });
      const row = page.getByTestId('llm-connection');
      await row.waitFor();
      expect(await row.getAttribute('data-provider')).toBe('google');
      expect(await row.getAttribute('data-role')).toBe('main');
      expect(fake.requests.find((r) => r.method === 'POST')?.body).toEqual({ name: 'Gemini', key: 'AIza-test-Hk3Vx8Qw', auto: true });

      const error = page.getByTestId('llm-add-error');
      for (const code of ['address-refused', 'address-unresolved']) {
        fake.fail.create = { status: 400, body: { error: code, field: 'baseUrl' } };
        await add(page, { baseUrl: 'https://models.example.com/v1', name: 'Своя', key: KEY });
        await expect.poll(() => error.getAttribute('data-error')).toBe(code);
        expect(await error.getAttribute('data-field')).toBe('baseUrl');
        expect(await error.textContent()).toBe(entry(`llmError_${code}` as 'llmError_address-refused').en);
      }
      expect(fake.requests.filter((r) => r.method === 'POST').at(-1)?.body).toEqual({
        name: 'Своя',
        key: KEY,
        baseUrl: 'https://models.example.com/v1',
        auto: true,
      });
      expect(await page.getByTestId('llm-connection').count()).toBe(1);

      fake.fail.check = { status: 502, body: { error: 'address-refused' } };
      await row.getByTestId('llm-connection-check').click();
      await expect.poll(() => row.getByTestId('llm-connection-status').getAttribute('data-error')).toBe('address-refused');
    } finally {
      await context.close();
    }
  });

  it('телефон 390 px и украинский: метка роли, подсказка основной и кнопки ролей без боковой прокрутки', async () => {
    const fake = new FakeLlm();
    fake.list = three().map((c) => (c.id === B ? { ...c, role: 'secondary' as const } : c));
    const { context, page } = await open(fake, 'employee', { width: 390, height: 844 });
    try {
      await rowOf(page, A).waitFor();
      await page.goto(base + '/cabinet/settings');
      await page.getByTestId('lang-uk').click();
      await page.waitForFunction(() => document.documentElement.lang === 'uk');
      await page.goto(base + '/cabinet/settings/models');
      await rowOf(page, A).getByTestId('llm-connection-role').waitFor();
      expect(await rowOf(page, A).getByTestId('llm-connection-role').textContent()).toBe(entry('llmRoleMain').uk);
      expect(await rowOf(page, B).getByTestId('llm-connection-clear-secondary').textContent()).toBe(entry('llmClearSecondary').uk);
      expect(await noHScroll(page)).toBe(true);
    } finally {
      await context.close();
    }
  });
});

// ---- Карточка 3.20 (#217; Т02.32–Т02.38, Т02.40): лимит трат, справка цен, вкладка «Цены моделей» ----

describe('3.20: суммы и причины без браузера', () => {
  it('доллары в µUSD — разбором строки, без плавающей точки; лишние знаки, ноль и мусор — отказ', () => {
    expect(parseDollars('5', 2)).toBe(5_000_000);
    expect(parseDollars('5.5', 2)).toBe(5_500_000);
    expect(parseDollars(' $5.25 ', 2)).toBe(5_250_000);
    expect(parseDollars('0.29', 2)).toBe(290_000);
    expect(parseDollars('5.123', 2)).toBeNull();
    expect(parseDollars('0.075', 6)).toBe(75_000);
    expect(parseDollars('0.000001', 6)).toBe(1);
    expect(parseDollars('0.0000001', 6)).toBeNull();
    for (const bad of ['', '5,25', '-5', '5.', '.5', '1e3', 'abc']) expect(parseDollars(bad, 6)).toBeNull();
    expect(usd(0)).toBe('$0.00');
    expect(usd(5_120_000)).toBe('$5.12');
    expect(usd(4_999)).toBe('$0.00');
    expect(usd(5_000)).toBe('$0.01');
    expect(dollarsText(3_000_000)).toBe('3');
    expect(dollarsText(75_000)).toBe('0.075');
    expect(dollarsText(15_000_001)).toBe('15.000001');
  });

  it('строка цены: вход и выход обязательны; цены выше порога только вместе с порогом', () => {
    const d: PriceDraft = {
      provider: 'anthropic',
      model: 'stub-fast',
      input: '3',
      output: '15',
      cachedInput: '',
      cacheWrite: '',
      tierThreshold: '',
      tierInput: '',
      tierOutput: '',
      tierCachedInput: '',
      tierCacheWrite: '',
    };
    const ok = priceFromDraft(d);
    expect(ok).toEqual({
      ok: true,
      price: {
        provider: 'anthropic',
        model: 'stub-fast',
        input: 3_000_000,
        output: 15_000_000,
        cachedInput: null,
        cacheWrite: null,
        tierThreshold: null,
        tierInput: null,
        tierOutput: null,
        tierCachedInput: null,
        tierCacheWrite: null,
      },
    });
    expect(priceFromDraft({ ...d, model: ' ' })).toEqual({ ok: false, field: 'model' });
    expect(priceFromDraft({ ...d, output: '' })).toEqual({ ok: false, field: 'output' });
    expect(priceFromDraft({ ...d, input: '0.0000001' })).toEqual({ ok: false, field: 'input' });
    expect(priceFromDraft({ ...d, tierInput: '6' })).toEqual({ ok: false, field: 'tierThreshold' });
    expect(priceFromDraft({ ...d, tierThreshold: '200000' })).toEqual({ ok: false, field: 'tierInput' });
    expect(priceFromDraft({ ...d, tierThreshold: '200000', tierInput: '6' })).toEqual({ ok: false, field: 'tierOutput' });
    expect(priceFromDraft({ ...d, tierThreshold: '1.5', tierInput: '6', tierOutput: '22.5' })).toEqual({ ok: false, field: 'tierThreshold' });
    const tier = priceFromDraft({ ...d, tierThreshold: '200000', tierInput: '6', tierOutput: '22.5' });
    expect(tier.ok && tier.price.tierOutput).toBe(22_500_000);
  });

  it('причины отказа: лимит и цены — по договору 3.9; прочее и сеть — failed; у каждой текст EN и UK', () => {
    expect(limitError(new ApiError(409, 'no-price', undefined, undefined, undefined, 'defaultModel'))).toBe('no-price');
    expect(limitError(new ApiError(409, 'not-created'))).toBe('not-created');
    expect(limitError(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'amount'))).toBe('bad-request');
    expect(limitError(new ApiError(404, 'not-found'))).toBe('not-found');
    expect(limitError(new ApiError(423, 'personal-closed'))).toBe('personal-closed');
    expect(limitError(new ApiError(503, 'keys-unavailable'))).toBe('keys-unavailable');
    expect(limitError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(limitError(new ApiError(503, 'journal-unavailable'))).toBe('failed');
    expect(limitError(new Error('network'))).toBe('failed');
    expect(llmError(new ApiError(409, 'no-price'))).toBe('no-price');
    expect(priceError(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'input'))).toBe('bad-request');
    expect(priceError(new ApiError(403, 'forbidden'))).toBe('forbidden');
    expect(priceError(new ApiError(503, 'unavailable'))).toBe('failed');
    for (const e of LIMIT_ERRORS) {
      expect(entry(`llmLimitError_${e}`).en.trim()).not.toBe('');
      expect(entry(`llmLimitError_${e}`).uk.trim()).not.toBe('');
    }
    for (const e of PRICE_ERRORS) {
      expect(entry(`llmPriceError_${e}`).en.trim()).not.toBe('');
      expect(entry(`llmPriceError_${e}`).uk.trim()).not.toBe('');
    }
  });
});

const price = (over: Partial<LlmPrice> = {}): LlmPrice => ({
  provider: 'anthropic',
  model: 'stub-fast',
  input: 3_000_000,
  output: 15_000_000,
  cachedInput: 300_000,
  cacheWrite: null,
  tierThreshold: null,
  tierInput: null,
  tierOutput: null,
  tierCachedInput: null,
  tierCacheWrite: null,
  updatedAt: '2026-12-21T08:00:00.000Z',
  ...over,
});

describe('Э95 «Модели»: лимит трат на подключение (3.20)', () => {
  it('поставить $5 на месяц, изменить на день, снять: числа и период из ответа сервера; подсказка про второй замок', async () => {
    const fake = new FakeLlm();
    fake.list = [connection({ role: 'main', defaultModel: 'stub-fast' })];
    fake.prices = [price()];
    const { context, page, errors } = await open(fake, 'employee');
    try {
      const line = page.getByTestId('llm-connection-limit');
      expect(await line.getAttribute('data-state')).toBe('none');
      expect(await page.getByTestId('llm-connection-limit-clear').count()).toBe(0);
      await page.getByTestId('llm-connection-limit-edit').click();
      expect(await page.getByTestId('llm-limit-period').inputValue()).toBe('month');
      expect((await page.getByTestId('llm-limit-hint').textContent())?.length).toBeGreaterThan(40);
      await page.getByTestId('llm-limit-amount').fill('5');
      await page.getByTestId('llm-limit-save').click();
      await expect.poll(() => line.getAttribute('data-state')).toBe('set');
      expect(fake.requests.filter((r) => r.path.endsWith('/limit')).at(-1)).toMatchObject({ method: 'PUT', body: { amount: 5_000_000, period: 'month' } });
      const text = (await line.textContent()) ?? '';
      expect(text).toContain('$0.00');
      expect(text).toContain('$5.00');
      expect(text).toContain('UTC');
      expect(await page.getByTestId('llm-limit-form').count()).toBe(0);

      // Изменить: форма с текущей суммой и периодом; день.
      fake.spent = 1_234_567;
      await page.getByTestId('llm-connection-limit-edit').click();
      expect(await page.getByTestId('llm-limit-amount').inputValue()).toBe('5');
      await page.getByTestId('llm-limit-period').selectOption('day');
      await page.getByTestId('llm-limit-amount').fill('1.2');
      await page.getByTestId('llm-limit-save').click();
      await expect.poll(() => line.getAttribute('data-state')).toBe('reached');
      expect(fake.requests.filter((r) => r.path.endsWith('/limit')).at(-1)).toMatchObject({ body: { amount: 1_200_000, period: 'day' } });
      expect(await line.textContent()).toContain('$1.23');

      await page.getByTestId('llm-connection-limit-clear').click();
      await expect.poll(() => line.getAttribute('data-state')).toBe('none');
      expect(fake.requests.filter((r) => r.path.endsWith('/limit')).at(-1)?.method).toBe('DELETE');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('отказы: лишние знаки — сразу, без запроса; модель без цены — no-price, Мастеру ссылка на цены, сотруднику нет', async () => {
    for (const role of ['master', 'employee'] as const) {
      const fake = new FakeLlm();
      fake.list = [connection({ role: 'main', defaultModel: 'stub-slow' })];
      fake.prices = [price()];
      const { context, page } = await open(fake, role);
      try {
        await page.getByTestId('llm-connection-limit-edit').click();
        await page.getByTestId('llm-limit-amount').fill('5.123');
        await page.getByTestId('llm-limit-save').click();
        const err = page.getByTestId('llm-limit-error');
        expect(await err.getAttribute('data-error')).toBe('bad-request');
        expect(await err.getAttribute('data-field')).toBe('amount');
        expect(fake.requests.filter((r) => r.path.endsWith('/limit'))).toEqual([]);

        await page.getByTestId('llm-limit-amount').fill('5');
        await page.getByTestId('llm-limit-save').click();
        await expect.poll(() => err.getAttribute('data-error')).toBe('no-price');
        // Отказ «нет цены» сам раскрывает справку: модели этого поставщика; у модели по умолчанию цены нет.
        expect(await page.getByTestId('llm-limit-prices').evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
        await page.getByTestId('llm-limit-price').first().waitFor();
        if (role === 'master') expect(await page.getByTestId('llm-limit-prices-link').isVisible()).toBe(true);
        expect(await page.getByTestId('llm-limit-price').getAttribute('data-model')).toBe('stub-fast');
        expect(await page.getByTestId('llm-limit-price-missing').getAttribute('data-model')).toBe('stub-slow');
        expect(await page.getByTestId('llm-limit-prices-link').count()).toBe(role === 'master' ? 1 : 0);
        expect(await page.getByTestId('llm-connection-limit').getAttribute('data-state')).toBe('none');
        await page.getByTestId('llm-limit-cancel').click();
        expect(await page.getByTestId('llm-limit-form').count()).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  it('справка цен: модель по умолчанию отмечена; «совместимый» без цен — «цены задаёт Мастер»; сбой сервера — понятный текст', async () => {
    const fake = new FakeLlm();
    fake.list = [
      connection({ role: 'main', defaultModel: 'stub-fast' }),
      connection({ id: '00000000-0000-4000-8000-0000000000bb', provider: 'openai-compatible', baseUrl: 'https://llm.example.com/v1', name: 'Свой сервер' }),
    ];
    fake.prices = [price(), price({ model: 'stub-slow', input: 1_000_000, output: 5_000_000 }), price({ provider: 'openai', model: 'gpt-x' })];
    const { context, page } = await open(fake, 'employee');
    try {
      const rows = page.getByTestId('llm-connection');
      await rows.nth(0).getByTestId('llm-connection-limit-edit').click();
      await rows.nth(0).getByTestId('llm-limit-prices').locator('summary').click();
      await expect.poll(() => rows.nth(0).getByTestId('llm-limit-price').count()).toBe(2);
      expect(await rows.nth(0).locator('[data-testid="llm-limit-price"][data-default="true"]').getAttribute('data-model')).toBe('stub-fast');
      expect(await rows.nth(0).getByTestId('llm-limit-prices').textContent()).toContain('$0.3');
      await rows.nth(1).getByTestId('llm-connection-limit-edit').click();
      await rows.nth(1).getByTestId('llm-limit-prices').locator('summary').click();
      await expect.poll(() => rows.nth(1).getByTestId('llm-limit-prices').textContent()).toContain(entry('llmLimitPricesCompatible').en);
      expect(await rows.nth(1).getByTestId('llm-limit-price').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('модель по умолчанию без цены на подключении с лимитом: отказ no-price у выбора модели', async () => {
    const fake = new FakeLlm();
    fake.list = [connection({ role: 'main', defaultModel: 'stub-fast' })];
    fake.fail.model = { status: 409, body: { error: 'no-price', field: 'model' } };
    const { context, page } = await open(fake, 'employee');
    try {
      const select = page.getByTestId('llm-connection-model-select');
      await select.focus();
      await expect.poll(() => select.locator('option').count()).toBe(3);
      await select.selectOption('stub-slow');
      await expect.poll(() => page.getByTestId('llm-connection-model-error').getAttribute('data-error')).toBe('no-price');
    } finally {
      await context.close();
    }
  });

  it('телефон 390 px и украинский: строка лимита, форма и справка без боковой прокрутки', async () => {
    const fake = new FakeLlm();
    fake.list = [connection({ role: 'main', defaultModel: 'stub-fast', limit: fake.limitOf(5_000_000, 'month') })];
    fake.prices = [price({ tierThreshold: 200_000, tierInput: 6_000_000, tierOutput: 22_500_000 })];
    const { context, page } = await open(fake, 'employee', { width: 390, height: 844 });
    try {
      await page.getByTestId('llm-connection').waitFor();
      await page.goto(base + '/cabinet/settings');
      await page.getByTestId('lang-uk').click();
      await page.waitForFunction(() => document.documentElement.lang === 'uk');
      await page.goto(base + '/cabinet/settings/models');
      expect(await page.getByTestId('llm-connection-limit').textContent()).toContain(entry('llmLimitUtc').uk);
      await page.getByTestId('llm-connection-limit-edit').click();
      await page.getByTestId('llm-limit-prices').locator('summary').click();
      await page.getByTestId('llm-limit-price').waitFor();
      expect(await noHScroll(page)).toBe(true);
    } finally {
      await context.close();
    }
  });
});

async function openServices(fake: FakeLlm, role: 'master' | 'employee', path: string, viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'system-stub-user', value: `${role}:pr${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  await fake.attach(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base + path);
  return { context, page, errors };
}

describe('модель без памяти и инструментов (З7, 3.27)', () => {
  it('пояснение — только у подключения, где сервер сказал «нет»; у обычной модели, без модели и без поля его нет', async () => {
    const fake = new FakeLlm();
    fake.list = [false, true, null, undefined].map((tools, i) =>
      connection({ id: `c${i}`, name: `n${i}`, defaultModel: tools === null ? null : 'm', ...(tools === undefined ? {} : { defaultModelTools: tools }) }),
    );
    const { context, page } = await open(fake);
    try {
      const rows = page.getByTestId('llm-connection');
      await expect.poll(() => rows.count()).toBe(4);
      const notes = page.getByTestId('llm-connection-no-tools');
      expect(await notes.count()).toBe(1);
      expect(await rows.filter({ has: notes }).getAttribute('data-id')).toBe('c0');
      expect(await notes.innerText()).toBe(entry('llmNoTools').en);
    } finally {
      await context.close();
    }
  });
});

describe('Э84 «Сервисы»: вкладка «Цены моделей» (3.20, Т02.40)', () => {
  it('вкладки «Сервисы» и «Цены моделей»: содержимое меняется, шаг в историю не добавляется', async () => {
    const fake = new FakeLlm();
    fake.prices = [price()];
    const { context, page, errors } = await openServices(fake, 'master', '/system/services');
    try {
      await page.getByTestId('services-login').waitFor();
      const prices = page.getByTestId('services-tab-prices');
      expect(await page.getByTestId('services-tab-services').getAttribute('aria-selected')).toBe('true');
      const before = await page.evaluate(() => history.length);
      await prices.click();
      await page.getByTestId('llm-prices').waitFor();
      expect(new URL(page.url()).pathname).toBe('/system/services/prices');
      expect(await prices.getAttribute('aria-selected')).toBe('true');
      expect(await page.getByTestId('services-login').count()).toBe(0);
      expect(await page.evaluate(() => history.length)).toBe(before);
      const row = page.locator('[data-testid="llm-price"][data-provider="anthropic"][data-model="stub-fast"]');
      expect(await row.textContent()).toContain('$15');
      expect(await row.textContent()).toContain('$0.3');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('«Модели» среди сервисов (З12, 3.27): число своих подключений без выданных, пусто — «не подключено», по нажатию — «Модели» в настройках', async () => {
    const own = connection();
    const given = connection({ id: 'given', role: null, shared: { from: { id: 'o', email: 'o@example.com' } } });
    for (const [connections, count, text] of [
      [[], '0', entry('servicesLlmNone').en],
      [[own, given], '1', `${entry('servicesLlmOwn').en}: 1`],
      [[given], '0', `${entry('servicesLlmOwn').en}: 0`],
    ] as const) {
      const fake = new FakeLlm();
      fake.list = [...connections];
      const { context, page, errors } = await openServices(fake, 'master', '/system/services');
      try {
        const link = page.getByTestId('services-llm');
        await expect.poll(() => link.getAttribute('data-count')).toBe(count);
        expect(await link.innerText()).toContain(text);
        await link.click();
        await page.getByTestId('llm-connections').waitFor();
        expect(new URL(page.url()).pathname).toBe('/cabinet/settings/models');
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  it('Мастер добавляет цену, правит её и удаляет через подтверждение; «Отмена» оставляет', async () => {
    const fake = new FakeLlm();
    const { context, page, errors } = await openServices(fake, 'master', '/system/services/prices');
    try {
      await page.getByTestId('llm-prices-empty').waitFor();
      await page.getByTestId('llm-price-add').click();
      await page.getByTestId('llm-price-provider').selectOption('openai-compatible');
      await page.getByTestId('llm-price-model').fill('stub-fast');
      await page.getByTestId('llm-price-input').fill('0.5');
      // Местная проверка: выход обязателен; цена выше порога — только с порогом.
      await page.getByTestId('llm-price-save').click();
      expect(await page.getByTestId('llm-price-error').getAttribute('data-field')).toBe('output');
      await page.getByTestId('llm-price-output').fill('1.5');
      await page.getByTestId('llm-price-tier-input').fill('1');
      await page.getByTestId('llm-price-save').click();
      expect(await page.getByTestId('llm-price-error').getAttribute('data-field')).toBe('tierThreshold');
      expect(fake.priceRequests.filter((r) => r.method === 'PUT')).toEqual([]);
      await page.getByTestId('llm-price-tier-input').fill('');
      await page.getByTestId('llm-price-save').click();
      const row = page.locator('[data-testid="llm-price"][data-model="stub-fast"]');
      await row.waitFor();
      expect(fake.priceRequests.at(-1)).toMatchObject({ method: 'PUT', body: { provider: 'openai-compatible', model: 'stub-fast', input: 500_000, output: 1_500_000, cachedInput: null } });

      await row.getByTestId('llm-price-edit').click();
      expect(await page.getByTestId('llm-price-input').inputValue()).toBe('0.5');
      expect(await page.getByTestId('llm-price-model').getAttribute('readonly')).not.toBeNull();
      await page.getByTestId('llm-price-output').fill('2.25');
      await page.getByTestId('llm-price-save').click();
      await expect.poll(() => row.textContent()).toContain('$2.25');

      await row.getByTestId('llm-price-delete').click();
      await page.getByTestId('llm-price-delete-cancel').click();
      expect(await row.count()).toBe(1);
      await row.getByTestId('llm-price-delete').click();
      expect(await row.textContent()).toContain(entry('llmPriceDeleteWarn').en);
      await page.getByTestId('llm-price-delete-confirm').click();
      await page.getByTestId('llm-prices-empty').waitFor();
      expect(fake.priceRequests.at(-1)).toMatchObject({ method: 'DELETE', body: { provider: 'openai-compatible', model: 'stub-fast' } });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('отказ сервера: 400 с полем — у формы; 403 — forbidden', async () => {
    const fake = new FakeLlm();
    fake.prices = [price()];
    const { context, page } = await openServices(fake, 'master', '/system/services/prices');
    try {
      await page.getByTestId('llm-price-edit').click();
      fake.fail.price = { status: 400, body: { error: 'bad-request', field: 'cacheWrite' } };
      await page.getByTestId('llm-price-save').click();
      const err = page.getByTestId('llm-price-error');
      await expect.poll(() => err.getAttribute('data-field')).toBe('cacheWrite');
      delete fake.fail.price;
      fake.priceRight = false;
      await page.getByTestId('llm-price-save').click();
      await expect.poll(() => err.getAttribute('data-error')).toBe('forbidden');
    } finally {
      await context.close();
    }
  });

  it('человек без права: вкладки нет, по адресу экрана нет — главный экран', async () => {
    const fake = new FakeLlm();
    const { context, page } = await openServices(fake, 'employee', '/system/services/prices');
    try {
      await page.waitForURL('**/home');
      expect(await page.getByTestId('llm-prices').count()).toBe(0);
      expect(await page.getByTestId('services-tab-prices').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('телефон 390 px и украинский: таблица цен и форма без боковой прокрутки страницы', async () => {
    const fake = new FakeLlm();
    fake.prices = [price({ tierThreshold: 200_000, tierInput: 6_000_000, tierOutput: 22_500_000 }), price({ provider: 'google', model: 'gemini-x' })];
    const { context, page } = await openServices(fake, 'master', '/system/services/prices', { width: 390, height: 844 });
    try {
      await page.getByTestId('llm-prices').waitFor();
      await page.goto(base + '/cabinet/settings');
      await page.getByTestId('lang-uk').click();
      await page.waitForFunction(() => document.documentElement.lang === 'uk');
      await page.goto(base + '/system/services/prices');
      await page.getByTestId('llm-prices').waitFor();
      expect(await page.getByTestId('services-tab-prices').textContent()).toBe(entry('servicesTabPrices').uk);
      expect(await noHScroll(page)).toBe(true);
      await page.getByTestId('llm-price-add').click();
      expect(await noHScroll(page)).toBe(true);
    } finally {
      await context.close();
    }
  });
});

describe('3.21: причины выдачи без браузера', () => {
  it('отказы по договору #220; у каждого текст на EN и UK', () => {
    expect(sharesError(new ApiError(403, 'forbidden'))).toBe('forbidden');
    expect(sharesError(new ApiError(404, 'not-found'))).toBe('not-found');
    expect(sharesError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(sharesError(new ApiError(500, 'x'))).toBe('failed');
    expect(sharesError(new Error('net'))).toBe('failed');
    expect(shareAddError(new ApiError(400, 'bad-request', undefined, undefined, undefined, 'email'))).toBe('bad-request');
    expect(shareAddError(new ApiError(404, 'unknown-person'))).toBe('unknown-person');
    expect(shareAddError(new ApiError(404, 'not-found'))).toBe('failed');
    expect(shareAddError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(shareAddError(new ApiError(403, 'forbidden'))).toBe('forbidden');
    expect(shareAddError(new Error('net'))).toBe('failed');
    expect(revokeError(new ApiError(404, 'not-found'))).toBe('not-found');
    expect(revokeError(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(revokeError(new ApiError(503, 'journal-unavailable'))).toBe('failed');
    const keys = [
      ...SHARES_ERRORS.map((e) => `llmSharesError_${e}`),
      ...SHARE_ADD_ERRORS.map((e) => `llmShareAddError_${e}`),
      ...REVOKE_ERRORS.map((e) => `llmShareRevokeError_${e}`),
    ];
    for (const k of keys) {
      const text = entry(k as Parameters<typeof entry>[0]);
      expect(text.en.trim()).not.toBe('');
      expect(text.uk.trim()).not.toBe('');
    }
  });
});

describe('Э95 «Модели»: выдать своё подключение другому (3.21)', () => {
  const OWN = (): LlmConnection => connection({ role: 'main', defaultModel: 'stub-fast' });
  const SHARED = (over: Partial<LlmConnection> = {}): LlmConnection =>
    connection({
      id: '00000000-0000-4000-8000-0000000000cc',
      name: 'Ключ офиса',
      keyLast4: null,
      defaultModel: 'stub-fast',
      role: null,
      shared: { from: { id: '00000000-0000-4000-8000-0000000000d1', email: 'owner@example.com' } },
      ...over,
    });
  const sharesGets = (fake: FakeLlm): number => fake.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/shares')).length;

  it('блок «Кому дано» свёрнут: список читается при первом раскрытии; выдать, уже выдано, нет такого, пустое поле', async () => {
    const fake = new FakeLlm();
    fake.list = [OWN()];
    fake.spent = 1_230_000;
    const { context, page, errors } = await open(fake);
    try {
      const block = page.getByTestId('llm-shares');
      await block.waitFor();
      expect(await page.getByTestId('llm-connection').getAttribute('data-shared')).toBe('false');
      expect(sharesGets(fake)).toBe(0);
      await page.getByTestId('llm-shares-toggle').click();
      await page.getByTestId('llm-shares-empty').waitFor();
      expect(sharesGets(fake)).toBe(1);
      expect(await page.getByTestId('llm-shares-period').getAttribute('data-period')).toBe('month');
      expect(await page.getByTestId('llm-shares-own').innerText()).toContain('$1.23');
      // Пустое поле — без запроса.
      await page.getByTestId('llm-share-add-save').click();
      const err = page.getByTestId('llm-share-add-error');
      expect(await err.getAttribute('data-error')).toBe('bad-request');
      expect(await err.getAttribute('data-field')).toBe('email');
      expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);
      await page.getByTestId('llm-share-add-email').fill('nobody@example.com');
      await page.getByTestId('llm-share-add-save').click();
      await expect.poll(() => err.getAttribute('data-error')).toBe('unknown-person');
      expect(await err.innerText()).toBe(entry('llmShareAddError_unknown-person').en);
      await page.getByTestId('llm-share-add-email').fill('master@example.com');
      await page.getByTestId('llm-share-add-save').click();
      await expect.poll(() => err.getAttribute('data-error')).toBe('bad-request');
      expect(await err.innerText()).toBe(entry('llmShareAddError_bad-request').en);
      await page.getByTestId('llm-share-add-email').fill('anna@example.com');
      await page.getByTestId('llm-share-add-save').click();
      await expect.poll(() => page.getByTestId('llm-share-add-done').getAttribute('data-state')).toBe('added');
      const row = page.getByTestId('llm-share');
      await expect.poll(() => row.getAttribute('data-email')).toBe('anna@example.com');
      expect(await row.getAttribute('data-person')).toBe('00000000-0000-4000-8000-0000000000b1');
      expect(await page.getByTestId('llm-share-add-email').inputValue()).toBe('');
      expect(await row.getByTestId('llm-share-spent').innerText()).toContain('$0.00');
      expect(await row.getByTestId('llm-share-limit').getAttribute('data-state')).toBe('none');
      await page.getByTestId('llm-share-add-email').fill('anna@example.com');
      await page.getByTestId('llm-share-add-save').click();
      await expect.poll(() => page.getByTestId('llm-share-add-done').getAttribute('data-state')).toBe('already');
      expect(await page.getByTestId('llm-share').count()).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('лимит человеку: $5 на месяц → set; снять → none; модель без цены → no-price, Мастеру ссылка на цены', async () => {
    const fake = new FakeLlm();
    fake.list = [OWN()];
    fake.prices = [price()];
    fake.shares[OWN().id] = [{ person: { id: '00000000-0000-4000-8000-0000000000b1', email: 'anna@example.com' }, role: null, limit: null, createdAt: '2026-12-21T10:00:00.000Z' }];
    fake.shareSpent['00000000-0000-4000-8000-0000000000b1'] = 400_000;
    const { context, page, errors } = await open(fake);
    try {
      await page.getByTestId('llm-shares-toggle').click();
      const row = page.getByTestId('llm-share');
      expect(await row.getByTestId('llm-share-spent').innerText()).toContain('$0.40');
      await row.getByTestId('llm-share-limit-edit').click();
      await row.getByTestId('llm-share-limit-amount').fill('abc');
      await row.getByTestId('llm-share-limit-save').click();
      expect(await row.getByTestId('llm-share-limit-error').getAttribute('data-field')).toBe('amount');
      await row.getByTestId('llm-share-limit-amount').fill('5');
      await row.getByTestId('llm-share-limit-period').selectOption('month');
      await row.getByTestId('llm-share-limit-save').click();
      await expect.poll(() => row.getByTestId('llm-share-limit').getAttribute('data-state')).toBe('set');
      expect(await row.getByTestId('llm-share-limit').innerText()).toContain('$5.00');
      const put = fake.requests.find((r) => r.method === 'PUT' && r.path.endsWith('/limit'));
      expect(put?.body).toEqual({ amount: 5_000_000, period: 'month' });
      await row.getByTestId('llm-share-limit-clear').click();
      await expect.poll(() => row.getByTestId('llm-share-limit').getAttribute('data-state')).toBe('none');
      fake.prices = [];
      await row.getByTestId('llm-share-limit-edit').click();
      await row.getByTestId('llm-share-limit-amount').fill('5');
      await row.getByTestId('llm-share-limit-save').click();
      await expect.poll(() => row.getByTestId('llm-share-limit-error').getAttribute('data-error')).toBe('no-price');
      await row.getByTestId('llm-limit-prices-link').waitFor();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('забрать право: «Отмена» оставляет, «Забрать» убирает; отказ — причина у строки; сбой списка — «Ещё раз»', async () => {
    const fake = new FakeLlm();
    fake.list = [OWN()];
    fake.shares[OWN().id] = [{ person: { id: '00000000-0000-4000-8000-0000000000b2', email: 'ivan@example.com' }, role: 'main', limit: null, createdAt: '2026-12-21T10:00:00.000Z' }];
    fake.fail.shares = { status: 503, body: { error: 'journal-unavailable' } };
    const { context, page, errors } = await open(fake);
    try {
      await page.getByTestId('llm-shares-toggle').click();
      await expect.poll(() => page.getByTestId('llm-shares-error').getAttribute('data-error')).toBe('failed');
      delete fake.fail.shares;
      await page.getByTestId('llm-shares-retry').click();
      const row = page.getByTestId('llm-share');
      await row.waitFor();
      await row.getByTestId('llm-share-revoke').click();
      expect(await row.innerText()).toContain(entry('llmShareRevokeText').en);
      await row.getByTestId('llm-share-revoke-cancel').click();
      expect(await page.getByTestId('llm-share').count()).toBe(1);
      fake.fail.revoke = { status: 429, body: { error: 'too-many' } };
      await row.getByTestId('llm-share-revoke').click();
      await row.getByTestId('llm-share-revoke-confirm').click();
      await expect.poll(() => row.getByTestId('llm-share-revoke-error').getAttribute('data-error')).toBe('too-many');
      delete fake.fail.revoke;
      await row.getByTestId('llm-share-revoke-confirm').click();
      await page.getByTestId('llm-shares-empty').waitFor();
      expect(fake.shares[OWN().id]).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('получатель: «От: почта», без ключа, проверки, удаления, выбора модели и блока выдач; свой лимит — только чтение; может сделать основным', async () => {
    const fake = new FakeLlm();
    fake.spent = 1_000_000;
    fake.list = [{ ...OWN(), limit: fake.limitOf(9_000_000, 'month') }, SHARED({ limit: fake.limitOf(5_000_000, 'month') })];
    const { context, page, errors } = await open(fake, 'employee');
    try {
      const shared = page.getByTestId('llm-connection').and(page.locator('[data-shared="true"]'));
      const own = page.getByTestId('llm-connection').and(page.locator('[data-shared="false"]'));
      await shared.waitFor();
      expect(await shared.getByTestId('llm-connection-shared-from').innerText()).toBe(`${entry('llmSharedFrom').en} owner@example.com`);
      for (const id of ['llm-connection-key', 'llm-connection-check', 'llm-connection-delete', 'llm-connection-model-select', 'llm-shares', 'llm-connection-limit-edit', 'llm-connection-limit-clear']) {
        expect(await shared.getByTestId(id).count(), id).toBe(0);
      }
      expect(await shared.getByTestId('llm-connection-model').innerText()).toBe('stub-fast');
      const line = shared.getByTestId('llm-connection-limit');
      expect(await line.getAttribute('data-scope')).toBe('person');
      expect(await line.innerText()).toContain(entry('llmLimitYours').en);
      expect(await line.innerText()).toContain('$5.00');
      expect(await own.getByTestId('llm-connection-limit').getAttribute('data-scope')).toBe('connection');
      await own.getByTestId('llm-shares').waitFor();
      await shared.getByTestId('llm-connection-make-main').click();
      await expect.poll(() => shared.getAttribute('data-role')).toBe('main');
      expect(await page.getByTestId('llm-connection-gone').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('получатель без лимита: строки лимита нет; право забрали — после действия строка уходит с пояснением, без перезагрузки', async () => {
    const fake = new FakeLlm();
    fake.list = [OWN(), SHARED()];
    const { context, page, errors } = await open(fake, 'employee');
    try {
      const shared = page.getByTestId('llm-connection').and(page.locator('[data-shared="true"]'));
      await shared.waitFor();
      expect(await shared.getByTestId('llm-connection-limit').count()).toBe(0);
      // Владелец забрал право: следующее действие с этой строкой — 404, список перечитывается.
      fake.list = [OWN()];
      await shared.getByTestId('llm-connection-make-secondary').click();
      const gone = page.getByTestId('llm-connection-gone');
      await gone.waitFor();
      expect(await gone.innerText()).toContain('«Ключ офиса»');
      expect(await page.getByTestId('llm-connection').count()).toBe(1);
      expect(await page.getByTestId('llm-connection-role-error').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('право забрали, а действие было со своей строкой: ответ со списком без выданной — тоже пояснение', async () => {
    const fake = new FakeLlm();
    fake.list = [connection({ role: 'main' }), connection({ id: '00000000-0000-4000-8000-0000000000ab', name: 'Второй', role: null }), SHARED()];
    const { context, page } = await open(fake, 'employee');
    try {
      await page.getByTestId('llm-connection').nth(2).waitFor();
      fake.list = fake.list.filter((x) => !x.shared);
      await page.getByTestId('llm-connection').nth(1).getByTestId('llm-connection-make-secondary').click();
      await page.getByTestId('llm-connection-gone').waitFor();
      expect(await page.getByTestId('llm-connection').count()).toBe(2);
    } finally {
      await context.close();
    }
  });

  it('телефон 390 px, UK: раскрытый блок с выдачей и формой лимита без боковой прокрутки', async () => {
    const fake = new FakeLlm();
    fake.list = [OWN(), SHARED({ limit: fake.limitOf(5_000_000, 'month') })];
    fake.shares[OWN().id] = [{ person: { id: '00000000-0000-4000-8000-0000000000b1', email: 'anna.very-long-address@example.com' }, role: null, limit: fake.limitOf(5_000_000, 'day'), createdAt: '2026-12-21T10:00:00.000Z' }];
    const { context, page, errors } = await open(fake, 'master', { width: 390, height: 844 });
    try {
      await page.evaluate(() => fetch('/api/me/language', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"language":"uk"}' }));
      await page.reload();
      await page.getByTestId('llm-shares-toggle').click();
      await page.getByTestId('llm-share').waitFor();
      await page.getByTestId('llm-share-limit-edit').click();
      await page.getByTestId('llm-share-revoke').click();
      expect(await page.getByTestId('llm-shares-toggle').innerText()).toBe(entry('llmSharesTitle').uk);
      expect(await noHScroll(page)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
