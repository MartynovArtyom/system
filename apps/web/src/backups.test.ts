// Э90 «Система → Данные», блок «Копии» (карточка 2.5э). Сервер адресов копий — карточка 2.5 (#130): здесь вместо него
// поддельные ответы по договору из #130 (page.route), остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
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
import type { Backups, BackupTarget } from './api';
import { formatSize, formatWhen, formFrom, jobFinished, MAX_POLL_ERRORS, MAX_POLL_MISSING, pollStep, targetInput, type PollCount } from './backups';

describe('место копий: что уходит на сервер', () => {
  const s3 = { kind: 's3' as const, endpoint: ' https://s3.example.test ', bucket: 'b', prefix: '', accessKeyId: 'AK', secretAccessKey: '' };

  it('сервер установки — без полей S3', () => {
    expect(targetInput({ ...s3, kind: 'server' })).toEqual({ kind: 'server' });
  });

  it('пустой секрет и пустой префикс не отправляются: сервер оставляет прежний секрет (#130)', () => {
    expect(targetInput(s3)).toEqual({ kind: 's3', endpoint: 'https://s3.example.test', bucket: 'b', accessKeyId: 'AK' });
    expect(targetInput({ ...s3, prefix: 'sys/', secretAccessKey: 'S' })).toMatchObject({ prefix: 'sys/', secretAccessKey: 'S' });
  });

  it('форма из ответа сервера: поле секрета всегда пустое', () => {
    const target: BackupTarget = { kind: 's3', endpoint: 'e', bucket: 'b', accessKeyId: 'k', hasSecret: true };
    expect(formFrom(target)).toEqual({ kind: 's3', endpoint: 'e', bucket: 'b', prefix: '', accessKeyId: 'k', secretAccessKey: '' });
  });

  it('размер, время в UTC и конец задания', () => {
    expect(formatSize(512, 'en')).toBe('512 B');
    expect(formatSize(1536, 'en')).toBe('1.5 KB');
    expect(formatSize(5 * 1024 * 1024, 'uk')).toBe('5 МБ');
    expect(formatWhen('2026-12-14T03:00:12.345Z')).toBe('2026-12-14 03:00 UTC');
    expect(jobFinished(undefined)).toBe(false);
    expect(jobFinished({ id: '1', name: 'backup.run', state: 'active', error: null })).toBe(false);
    expect(jobFinished({ id: '1', name: 'backup.run', state: 'completed', error: null })).toBe(true);
    expect(jobFinished({ id: '1', name: 'backup.run', state: 'failed', error: 'x' })).toBe(true);
  });
});

describe('опрос задания копии: сбой и отсутствие — ждать дальше, но не бесконечно', () => {
  const zero: PollCount = { errors: 0, missing: 0 };
  const run = (outcomes: Parameters<typeof pollStep>[1][]) => {
    let count = zero;
    const verdicts = outcomes.map((o) => {
      const step = pollStep(count, o);
      count = step.count;
      return step.verdict;
    });
    return verdicts;
  };

  it('конец задания — «готово»; идёт — ждать', () => {
    expect(run(['finished'])).toEqual(['done']);
    expect(run(['running', 'running', 'finished'])).toEqual(['wait', 'wait', 'done']);
  });

  it('сбой чтения списка — не конец: ждать, сбои подряд до предела, потом «не узнать»', () => {
    expect(run(['error', 'running', 'finished'])).toEqual(['wait', 'wait', 'done']);
    const errors = run(Array(MAX_POLL_ERRORS).fill('error'));
    expect(errors.slice(0, -1).every((v) => v === 'wait')).toBe(true);
    expect(errors.at(-1)).toBe('lost');
    // Удачный опрос между сбоями обнуляет счёт.
    expect(run([...Array(MAX_POLL_ERRORS - 1).fill('error'), 'running', ...Array(MAX_POLL_ERRORS - 1).fill('error')]).includes('lost')).toBe(false);
  });

  it('задания нет в списке — ждать до предела, потом «не узнать»', () => {
    const missing = run(Array(MAX_POLL_MISSING).fill('missing'));
    expect(missing.slice(0, -1).every((v) => v === 'wait')).toBe(true);
    expect(missing.at(-1)).toBe('lost');
  });
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-backups-'));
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

/** Поддельный сервер копий по договору #130: место, пробная запись, задание копии и его конец. */
class FakeBackups {
  state: Backups = { target: { kind: 'server', hasSecret: false }, schedule: { everyDayAtUtc: '03:00' }, last: null };
  puts: unknown[] = [];
  unreachable = false;
  jobPolls = 0;
  /** Ответы опроса заданий по порядку; после конца списка — последний. Без списка — «идёт», потом «готово». */
  jobScript: ('error' | 'active' | 'missing' | 'completed' | 'failed')[] | null = null;
  runFails = false;

  async attach(context: BrowserContext): Promise<void> {
    await context.route('**/api/system/backups**', (route) => this.backups(route));
    await context.route('**/api/system/jobs', (route) => this.jobs(route));
  }

  private json(route: Route, status: number, body: unknown): Promise<void> {
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  }

  private async backups(route: Route): Promise<void> {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === '/api/system/backups' && req.method() === 'GET') return this.json(route, 200, this.state);
    if (path === '/api/system/backups/target' && req.method() === 'PUT') {
      const body = req.postDataJSON() as { kind: string; secretAccessKey?: string; endpoint?: string; bucket?: string; accessKeyId?: string; prefix?: string };
      this.puts.push(body);
      if (this.unreachable) return this.json(route, 400, { error: 'target-unreachable', reason: 'connect ECONNREFUSED' });
      let target: BackupTarget = { kind: 'server', hasSecret: false };
      if (body.kind === 's3') {
        const { endpoint, bucket, accessKeyId, prefix } = body;
        if (!endpoint || !bucket || !accessKeyId) return this.json(route, 400, { error: 'bad-target' });
        const hasSecret = body.secretAccessKey !== undefined || this.state.target.hasSecret;
        target = { kind: 's3', endpoint, bucket, accessKeyId, hasSecret, ...(prefix ? { prefix } : {}) };
      }
      this.state = { ...this.state, target };
      return this.json(route, 200, this.state);
    }
    if (path === '/api/system/backups/run' && req.method() === 'POST') {
      if (this.runFails) return this.json(route, 500, { error: 'internal' });
      return this.json(route, 202, { jobId: 'job-1' });
    }
    return this.json(route, 404, { error: 'not-found' });
  }

  private async jobs(route: Route): Promise<void> {
    this.jobPolls += 1;
    if (this.jobScript) {
      const step = this.jobScript[Math.min(this.jobPolls, this.jobScript.length) - 1];
      if (step === 'error') return this.json(route, 500, { error: 'internal' });
      if (step === 'missing') return this.json(route, 200, { items: [{ id: 'other', name: 'selftest.count', state: 'active', error: null }] });
      if (step === 'failed') {
        this.state = { ...this.state, last: { at: '2026-12-14T07:00:00.000Z', name: '20261214T070000Z-0123456.dump', sizeBytes: 0, ok: false, error: 'pg_dump: connection refused' } };
      }
      return this.json(route, 200, { items: [{ id: 'job-1', name: 'backup.run', state: step, error: step === 'failed' ? 'pg_dump: connection refused' : null }] });
    }
    // Первый опрос — задание ещё идёт, второй — готово, и копия появилась.
    const done = this.jobPolls >= 2;
    if (done) this.state = { ...this.state, last: { at: '2026-12-14T07:00:00.000Z', name: '20261214T070000Z-0123456.dump', sizeBytes: 1536, ok: true } };
    return this.json(route, 200, { items: [{ id: 'job-1', name: 'backup.run', state: done ? 'completed' : 'active', error: null }] });
  }
}

async function masterPage(fake: FakeBackups, viewport = { width: 1280, height: 900 }, lang?: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'system-stub-user', value: `master:data${Math.random().toString(36).slice(2, 8)}`, url: base }]);
  await fake.attach(context);
  const page = await context.newPage();
  if (lang) {
    await page.goto(`${base}/home`);
    await page.getByTestId(`lang-${lang}`).click();
    await page.waitForFunction((l) => document.documentElement.lang === l, lang);
  }
  return { context, page };
}

describe('Э90 «Данные»: блок «Копии»', () => {
  it('Мастер доходит из «Системы», видит место, расписание и «копий ещё не было», возвращается в «Систему»', async () => {
    const fake = new FakeBackups();
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system`);
      await page.getByTestId('system-data-link').click();
      await page.waitForURL('**/system/data');
      await expect.poll(() => page.getByTestId('backup-target-kind').inputValue()).toBe('server');
      expect(await page.getByTestId('backup-s3-endpoint').count()).toBe(0);
      expect(await page.getByTestId('backup-schedule').textContent()).toContain('03:00 UTC');
      expect(await page.getByTestId('backup-last').textContent()).toMatch(/no backups yet|копій ще не було/i);
      expect(await page.getByTestId('backup-last').getAttribute('data-ok')).toBeNull();
      await page.getByTestId('system-data-back').click();
      await page.waitForURL('**/system');
    } finally {
      await context.close();
    }
  });

  it('недоступное место: видна причина, форма не сбрасывается; доступное — сохраняется, секрет «задан» и не показан', async () => {
    const fake = new FakeBackups();
    fake.unreachable = true;
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system/data`);
      await page.getByTestId('backup-target-kind').selectOption('s3');
      await page.getByTestId('backup-s3-endpoint').fill('https://s3.example.test');
      await page.getByTestId('backup-s3-bucket').fill('copies');
      await page.getByTestId('backup-s3-prefix').fill('system/');
      await page.getByTestId('backup-s3-key-id').fill('AKIDEXAMPLE');
      await page.getByTestId('backup-s3-secret').fill('secret-value');
      await page.getByTestId('backup-save').click();
      const error = page.getByTestId('backup-save-error');
      await error.waitFor();
      expect(await error.getAttribute('role')).toBe('alert');
      expect(await error.textContent()).toContain('ECONNREFUSED');
      expect(await page.getByTestId('backup-s3-bucket').inputValue()).toBe('copies');

      fake.unreachable = false;
      await page.getByTestId('backup-save').click();
      await page.getByTestId('backup-saved').waitFor();
      expect(await page.getByTestId('backup-save-error').count()).toBe(0);
      expect(fake.puts.at(-1)).toEqual({
        kind: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'copies',
        prefix: 'system/',
        accessKeyId: 'AKIDEXAMPLE',
        secretAccessKey: 'secret-value',
      });
      const secret = page.getByTestId('backup-s3-secret');
      expect(await secret.inputValue()).toBe('');
      expect(await secret.getAttribute('type')).toBe('password');
      await page.getByTestId('backup-s3-secret-set').waitFor();
      expect(await page.content()).not.toContain('secret-value');

      // Снова «Сохранить» с пустым секретом — секрет не отправляется, остаётся прежний.
      await page.getByTestId('backup-save').click();
      await expect.poll(() => fake.puts.length).toBe(3);
      expect(fake.puts.at(-1)).not.toHaveProperty('secretAccessKey');
    } finally {
      await context.close();
    }
  });

  it('«Сделать копию сейчас»: «делается», затем обновлённая последняя копия', async () => {
    const fake = new FakeBackups();
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system/data`);
      const run = page.getByTestId('backup-run');
      await run.click();
      await expect.poll(() => run.isDisabled()).toBe(true);
      await expect.poll(() => page.getByTestId('backup-last').getAttribute('data-ok'), { timeout: 10_000 }).toBe('true');
      expect(await page.getByTestId('backup-last').textContent()).toContain('20261214T070000Z-0123456.dump');
      expect(await page.getByTestId('backup-last').textContent()).toContain('1.5 KB');
      expect(await run.isDisabled()).toBe(false);
    } finally {
      await context.close();
    }
  });

  it('сбой опроса заданий: кнопка остаётся «делается», опрос повторяется; задание кончилось неудачей — причина в последней копии', async () => {
    const fake = new FakeBackups();
    fake.jobScript = ['error', 'error', 'active', 'failed'];
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system/data`);
      const run = page.getByTestId('backup-run');
      await run.click();
      // После двух сбоев опроса задание ещё идёт: кнопка недоступна, «последняя копия» прежняя.
      await expect.poll(() => fake.jobPolls, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
      expect(await run.isDisabled()).toBe(true);
      expect(await page.getByTestId('backup-last').getAttribute('data-ok')).toBeNull();
      await expect.poll(() => page.getByTestId('backup-last').getAttribute('data-ok'), { timeout: 10_000 }).toBe('false');
      expect(await page.getByTestId('backup-last').textContent()).toContain('pg_dump: connection refused');
      expect(await run.isDisabled()).toBe(false);
      expect(await page.getByTestId('backup-run-error').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('задания нет в списке: после предела опросов кнопка снова доступна и сказано, что исход не узнать', async () => {
    const fake = new FakeBackups();
    fake.jobScript = ['missing'];
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system/data`);
      const run = page.getByTestId('backup-run');
      await run.click();
      await expect.poll(() => run.isDisabled()).toBe(true);
      const error = page.getByTestId('backup-run-error');
      await error.waitFor({ timeout: (MAX_POLL_MISSING + 3) * 1000 });
      expect(await error.getAttribute('role')).toBe('alert');
      expect(await error.textContent()).toMatch(/could not find out how the backup ended/i);
      expect(fake.jobPolls).toBe(MAX_POLL_MISSING);
      expect(await run.isDisabled()).toBe(false);
    } finally {
      await context.close();
    }
  }, 30_000);

  it('запуск копии отклонён: сообщение backup-run-error, кнопка доступна', async () => {
    const fake = new FakeBackups();
    fake.runFails = true;
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system/data`);
      await page.getByTestId('backup-run').click();
      await expect.poll(() => page.getByTestId('backup-run-error').textContent()).toMatch(/could not start the backup/i);
      expect(await page.getByTestId('backup-run').isDisabled()).toBe(false);
      expect(fake.jobPolls).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('копия удачна, но старые не удалены: строка с причиной, data-ok остаётся true (#131, комментарий 7707133629)', async () => {
    const fake = new FakeBackups();
    fake.state = {
      ...fake.state,
      last: { at: '2026-12-14T03:00:00.000Z', name: '20261214T030000Z-0123456.dump', sizeBytes: 2048, ok: true, cleanupError: 'AccessDenied: delete not allowed' },
    };
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system/data`);
      const last = page.getByTestId('backup-last');
      await last.waitFor();
      expect(await last.getAttribute('data-ok')).toBe('true');
      expect(await last.textContent()).toContain('succeeded');
      expect(await page.getByTestId('backup-cleanup-error').textContent()).toBe('old backups were not removed: AccessDenied: delete not allowed');
      // Без cleanupError строки нет.
      fake.state = { ...fake.state, last: { at: '2026-12-14T03:00:00.000Z', name: 'x.dump', sizeBytes: 1, ok: true } };
      await page.reload();
      await page.getByTestId('backup-last').waitFor();
      expect(await page.getByTestId('backup-cleanup-error').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('человек без права не видит пункта «Данные» и по прямому адресу экран не открывает', async () => {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'employee:nodata', url: base }]);
      const page = await context.newPage();
      await page.goto(`${base}/system/data`);
      await page.waitForURL('**/home');
      expect(await page.getByTestId('system-data-page').count()).toBe(0);
      expect(await page.getByTestId('system-data-link').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('украинский язык и телефон/планшет: тексты на месте, без горизонтальной прокрутки', async () => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
    ]) {
      const fake = new FakeBackups();
      fake.state = {
        ...fake.state,
        target: { kind: 's3', endpoint: 'https://s3.eu-central-1.example-storage.test', bucket: 'company-backups', accessKeyId: 'AKIDEXAMPLE', hasSecret: true },
        last: { at: '2026-12-14T03:00:00.000Z', name: '20261214T030000Z-0123456789abcdef0123456789abcdef01234567.dump', sizeBytes: 3_500_000, ok: false, error: 'storage refused the write' },
      };
      const { context, page } = await masterPage(fake, viewport, 'uk');
      try {
        await page.goto(`${base}/system/data`);
        await page.getByTestId('backup-s3-endpoint').waitFor();
        expect(await page.getByTestId('backup-last').getAttribute('data-ok')).toBe('false');
        expect(await page.getByTestId('backup-last').textContent()).toContain('не вдалося: storage refused the write');
        expect(await page.getByTestId('backup-run').textContent()).toBe('Зробити копію зараз');
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, `горизонтальная прокрутка на ${viewport.width}px`).toBeLessThanOrEqual(0);
      } finally {
        await context.close();
      }
    }
  });
});
