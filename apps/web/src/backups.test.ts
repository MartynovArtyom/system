// Э90 «Система → Данные», блок «Копии» (карточка 2.5э). Сервер адресов копий — карточка 2.5 (#130): здесь вместо него
// поддельные ответы по договору из #130 (page.route), остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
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
import { TARGET_REASON_CODES } from '../../server/src/backup-store';
import { INVALID_REASON_CODES, KEYS_REASON_CODES, RESULT_ONLY_REASON_CODES } from '../../server/src/backups';
import { ApiError, type Backups, type BackupTarget } from './api';
import {
  asSentence,
  formatSize,
  formatWhen,
  formFrom,
  jobFinished,
  keysText,
  MAX_POLL_ERRORS,
  MAX_POLL_MISSING,
  pollStep,
  reasonText,
  saveError,
  targetInput,
  type PollCount,
} from './backups';
import { isKey, LANGS, t } from './i18n';
import { launchWarmBrowser } from './test-browser';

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

describe('причины отказов на языке человека (карточка 2.12)', () => {
  const ALL = [...INVALID_REASON_CODES, ...TARGET_REASON_CODES, ...RESULT_ONLY_REASON_CODES];

  it('у каждого кода сервера — свой текст на EN и UK, тексты разные', () => {
    expect(new Set(ALL).size).toBe(ALL.length);
    for (const lang of LANGS) {
      const texts = ALL.map((code) => {
        const key = `backupReason.${code}`;
        expect(isKey(key), `${lang}: нет текста для ${code}`).toBe(true);
        return t(lang, key as Parameters<typeof t>[1]);
      });
      expect(new Set(texts).size, `${lang}: одинаковые тексты у разных кодов`).toBe(ALL.length);
      for (const text of texts) expect(text).not.toMatch(/[ыэъёЫЭЪЁ]/); // не русская фраза сервера
    }
  });

  it('подробность — в скобках; незнакомый код и код без перевода — общий текст', () => {
    const tr = (k: Parameters<typeof t>[1]): string => t('en', k);
    expect(reasonText(tr, 'bucket-invalid')).toMatch(/^bucket name: 3–63 characters/);
    expect(reasonText(tr, 'storage-access-denied', '403 AccessDenied')).toBe(
      'the storage refused access. Check the key ID, the secret and the key’s rights to the bucket. (403 AccessDenied)',
    );
    expect(reasonText(tr, 'something-new', 'x')).toBe('something went wrong. (x)');
    expect(reasonText(tr, undefined)).toBe('something went wrong.');
    expect(asSentence('the storage')).toBe('The storage');
    expect(reasonText((k) => t('uk', k), 'storage-no-bucket', '404 NoSuchBucket')).toBe('у сховищі немає такого кошика. (404 NoSuchBucket)');
  });

  it('отказ сохранения: код и подробность из ответа; без кода — общий текст и фраза сервера', () => {
    expect(saveError(new ApiError(400, 'invalid', 'имя корзины', 'bucket-invalid'))).toEqual({ kind: 'error', message: 'backupNotSaved', code: 'bucket-invalid', detail: undefined });
    expect(saveError(new ApiError(400, 'target-unreachable', 'не отвечает', 'storage-no-answer', 'ECONNREFUSED'))).toEqual({
      kind: 'error',
      message: 'backupUnreachable',
      code: 'storage-no-answer',
      detail: 'ECONNREFUSED',
    });
    expect(saveError(new ApiError(400, 'target-unreachable', 'старая фраза'))).toEqual({ kind: 'error', message: 'backupUnreachable', code: 'failed', detail: 'старая фраза' });
    expect(saveError(new ApiError(500, 'internal'))).toEqual({ kind: 'error', message: 'backupSaveFailed' });
    expect(saveError(new Error('x'))).toEqual({ kind: 'error', message: 'backupSaveFailed' });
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
  browser = await launchWarmBrowser(base);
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
      if (this.unreachable) {
        return this.json(route, 400, { error: 'target-unreachable', reasonCode: 'storage-no-answer', reason: 'хранилище не отвечает (ECONNREFUSED)', detail: 'ECONNREFUSED' });
      }
      let target: BackupTarget = { kind: 'server', hasSecret: false };
      if (body.kind === 's3') {
        const { endpoint, bucket, accessKeyId, prefix } = body;
        if (!endpoint || !accessKeyId) return this.json(route, 400, { error: 'invalid', reasonCode: 'endpoint-missing', reason: 'нет адреса хранилища' });
        if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
          return this.json(route, 400, { error: 'invalid', reasonCode: 'bucket-invalid', reason: 'имя корзины: 3–63 знака' });
        }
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
        this.state = {
          ...this.state,
          last: {
            at: '2026-12-14T07:00:00.000Z',
            name: '20261214T070000Z-0123456.dump',
            sizeBytes: 0,
            ok: false,
            error: 'pg_dump: connection refused',
            errorCode: 'dump-failed',
            errorDetail: 'pg_dump: connection refused',
          },
        };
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
      expect(await error.textContent()).toBe(
        'The place is unreachable, nothing was changed. The storage does not answer. Check the address and that the storage can be reached from the server. (ECONNREFUSED)',
      );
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

  it('недопустимое имя корзины и недоступный адрес — разные понятные тексты на EN и UK, без русской фразы сервера', async () => {
    const want = {
      en: {
        bucket: 'Not saved. Bucket name: 3–63 characters, lowercase Latin letters, digits, dots and hyphens, starting and ending with a letter or digit.',
        unreachable:
          'The place is unreachable, nothing was changed. The storage does not answer. Check the address and that the storage can be reached from the server. (ECONNREFUSED)',
      },
      uk: {
        bucket: 'Не збережено. Назва кошика: 3–63 символи, малі латинські літери, цифри, крапки й дефіси, на початку й у кінці — літера або цифра.',
        unreachable: 'Місце недоступне, нічого не змінено. Сховище не відповідає. Перевірте адресу і чи досяжне сховище з сервера. (ECONNREFUSED)',
      },
    };
    for (const lang of ['en', 'uk'] as const) {
      const fake = new FakeBackups();
      const { context, page } = await masterPage(fake, undefined, lang);
      try {
        await page.goto(`${base}/system/data`);
        await page.getByTestId('backup-target-kind').selectOption('s3');
        await page.getByTestId('backup-s3-endpoint').fill('https://s3.example.test');
        await page.getByTestId('backup-s3-bucket').fill('Bad_Bucket');
        await page.getByTestId('backup-s3-key-id').fill('AKIDEXAMPLE');
        await page.getByTestId('backup-s3-secret').fill('secret-value');
        await page.getByTestId('backup-save').click();
        const error = page.getByTestId('backup-save-error');
        await expect.poll(() => error.textContent()).toBe(want[lang].bucket);
        fake.unreachable = true;
        await page.getByTestId('backup-s3-bucket').fill('copies');
        await page.getByTestId('backup-save').click();
        await expect.poll(() => error.textContent()).toBe(want[lang].unreachable);
        expect(await error.textContent()).not.toContain('хранилище');
      } finally {
        await context.close();
      }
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
    // Последний ответ повторяется, пока его не сменят: «ещё идёт» держится, сколько нужно проверкам.
    fake.jobScript = ['error', 'error', 'active'];
    const { context, page } = await masterPage(fake);
    // Секунды между опросами проматываются, а не ждутся.
    const nextPoll = async <T>(seen: () => T | Promise<T>): Promise<T> => {
      await page.clock.runFor(1_000);
      return seen();
    };
    try {
      await page.clock.install();
      await page.goto(`${base}/system/data`);
      const run = page.getByTestId('backup-run');
      await run.click();
      // После двух сбоев опроса задание ещё идёт: кнопка недоступна, «последняя копия» прежняя.
      await expect.poll(() => nextPoll(() => fake.jobPolls), { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
      expect(await run.isDisabled()).toBe(true);
      expect(await page.getByTestId('backup-last').getAttribute('data-ok')).toBeNull();
      fake.jobScript = ['failed'];
      await expect.poll(() => nextPoll(() => page.getByTestId('backup-last').getAttribute('data-ok')), { timeout: 10_000 }).toBe('false');
      expect(await page.getByTestId('backup-last').textContent()).toContain('failed: the database could not be read for the backup. (pg_dump: connection refused)');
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
      last: {
        at: '2026-12-14T03:00:00.000Z',
        name: '20261214T030000Z-0123456.dump',
        sizeBytes: 2048,
        ok: true,
        cleanupError: 'старая копия не удалена: хранилище ответило (403 AccessDenied)',
        cleanupErrorCode: 'storage-access-denied',
        cleanupErrorDetail: '403 AccessDenied',
      },
    };
    const { context, page } = await masterPage(fake);
    try {
      await page.goto(`${base}/system/data`);
      const last = page.getByTestId('backup-last');
      await last.waitFor();
      expect(await last.getAttribute('data-ok')).toBe('true');
      expect(await last.textContent()).toContain('succeeded');
      expect(await page.getByTestId('backup-cleanup-error').textContent()).toBe(
        'old backups were not removed: the storage refused access. Check the key ID, the secret and the key’s rights to the bucket. (403 AccessDenied)',
      );
      // Без cleanupError строки нет.
      fake.state = { ...fake.state, last: { at: '2026-12-14T03:00:00.000Z', name: 'x.dump', sizeBytes: 1, ok: true } };
      await page.reload();
      await page.getByTestId('backup-last').waitFor();
      expect(await page.getByTestId('backup-cleanup-error').count()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('ключи личного в копии (2.13): included / none / skipped с причиной; у копии до 2.13 и у неудачной строки нет', async () => {
    const fake = new FakeBackups();
    const last = { at: '2026-12-21T03:00:00.000Z', name: '20261221T030000Z-0123456.dump', sizeBytes: 2048, ok: true };
    const { context, page } = await masterPage(fake);
    try {
      const cases = [
        { keys: { state: 'included' as const }, text: 'Personal data keys are included in this backup.', bad: false },
        { keys: { state: 'none' as const }, text: 'There is no personal data code yet, so there are no keys to back up.', bad: false },
        {
          keys: { state: 'skipped' as const, reason: 'closed' },
          text: 'Personal data keys are not included in this backup: personal data is closed. Enter the code, and the next backup will include the keys.',
          bad: true,
        },
      ];
      for (const c of cases) {
        fake.state = { ...fake.state, last: { ...last, keys: c.keys } };
        await page.goto(`${base}/system/data`);
        const row = page.getByTestId('backup-keys-state');
        await row.waitFor();
        expect(await row.getAttribute('data-state')).toBe(c.keys.state);
        expect(await row.textContent()).toBe(c.text);
        expect(await row.evaluate((el) => el.classList.contains('bad'))).toBe(c.bad);
      }
      for (const l of [{ ...last }, { ...last, ok: false, error: 'x', errorCode: 'failed', keys: { state: 'included' as const } }]) {
        fake.state = { ...fake.state, last: l };
        await page.goto(`${base}/system/data`);
        await page.getByTestId('backup-last').waitFor();
        expect(await page.getByTestId('backup-keys-state').count()).toBe(0);
      }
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
        last: {
          at: '2026-12-14T03:00:00.000Z',
          name: '20261214T030000Z-0123456789abcdef0123456789abcdef01234567.dump',
          sizeBytes: 3_500_000,
          ok: false,
          error: 'копия не записана: хранилище ответило (507)',
          errorCode: 'storage-refused',
          errorDetail: '507',
        },
      };
      const { context, page } = await masterPage(fake, viewport, 'uk');
      try {
        await page.goto(`${base}/system/data`);
        await page.getByTestId('backup-s3-endpoint').waitFor();
        expect(await page.getByTestId('backup-last').getAttribute('data-ok')).toBe('false');
        expect(await page.getByTestId('backup-last').textContent()).toContain('не вдалося: сховище відхилило запит. (507)');
        expect(await page.getByTestId('backup-run').textContent()).toBe('Зробити копію зараз');
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, `горизонтальная прокрутка на ${viewport.width}px`).toBeLessThanOrEqual(0);
      } finally {
        await context.close();
      }
    }
  });
});

describe('ключи личного в копии: тексты по коду (2.13)', () => {
  it('у каждого кода причины свой текст на EN и UK; незнакомый код — общий текст', () => {
    for (const lang of LANGS) {
      const tr = (k: Parameters<typeof t>[1]) => t(lang, k);
      const texts = KEYS_REASON_CODES.map((reason) => {
        expect(isKey(`backupKeysReason.${reason}`), `${lang}: нет текста для ${reason}`).toBe(true);
        return keysText(tr, { state: 'skipped', reason });
      });
      expect(new Set(texts).size).toBe(KEYS_REASON_CODES.length);
      expect(keysText(tr, { state: 'skipped', reason: 'что-то новое' })).toBe(`${t(lang, 'backupKeys.skipped')}: ${t(lang, 'backupReason.failed')}`);
    }
    expect(keysText((k) => t('uk', k), { state: 'skipped', reason: 'old-policy' })).toBe(
      'Ключі особистого не ввійшли в цю копію: код особистого створено раніше, ніж Система навчилася копіювати ключі, тож права копіювати їх вона не має.',
    );
    expect(keysText((k) => t('uk', k), { state: 'included' })).toBe('Ключі особистого входять у цю копію.');
  });
});
