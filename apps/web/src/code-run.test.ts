// Агент считает кодом (карточка 6.68; Т16.61, Т16.63). Адреса чата подменены по описанию #391 8003254045 (сервер — #385), остальное —
// настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page, Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { CODE_REASONS, codeOutcome, workKey } from './code-run';
import { entry, type Key } from './i18n';
import { launchWarmBrowser } from './test-browser';

const CHAT = 'c0000000-0000-4000-8000-000000000001';
const AT = '2026-12-23T08:00:00.000Z';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-code-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler('0123456789abcdef0123456789abcdef01234567', async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await launchWarmBrowser(base);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

/** Чат с одним ответом. Пока он пишется, «что нового» отвечает, только если изменилось что-то показанное. */
class FakeAnswer {
  status: 'streaming' | 'done' | 'stopped' | 'error' = 'done';
  text = 'Сумма: 42.';
  code: string | null = null;
  run: string | null = null;
  checking = false;
  result: { code: string; output: string; outputCut: boolean } | null = { code: 'print(6 * 7)', output: '42\n', outputCut: false };
  /** Файлы, которые сделал код: видны в истории, когда ответ готов. */
  files: { name: string; state: 'ready' | 'processing' | 'failed' | null; personal?: boolean }[] = [];
  /** Сколько чужих личных файлов в готовом ответе: имён сервер не отдаёт. */
  closedFiles = 0;
  /** Чат коллеги: «что нового» ему не отдаётся (5.5). */
  reader = false;
  /** Сколько раз спрошен код. */
  asked = 0;
  /** Сколько раз спросили «что нового». */
  polls = 0;
  private wake: (() => void)[] = [];

  change(more: Partial<Pick<FakeAnswer, 'status' | 'text' | 'code' | 'run' | 'checking'>>): void {
    Object.assign(this, more);
    for (const w of this.wake.splice(0)) w();
  }
  private get extra(): object {
    return this.status === 'streaming' ? { code: this.code, checking: this.checking } : this.run === null ? {} : { codeRun: { status: this.run } };
  }

  async show(work: (page: Page) => Promise<void>, viewport = { width: 1280, height: 900 }): Promise<void> {
    const context = await browser.newContext({ viewport });
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|llm-connections|notifications|files|me\/llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(`${base}/cabinet/comp/chats/${CHAT}`);
      await answer(page).waitFor();
      await work(page);
    } finally {
      await context.close();
    }
  }

  private async handle(route: Route): Promise<void> {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/tasks')) return json(404, { error: 'not-found' });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path.endsWith('/stop')) {
      this.change({ status: 'stopped', code: null });
      return json(200, { stopped: true });
    }
    if (path.endsWith('/messages/m-2/code')) {
      this.asked++;
      return this.result ? json(200, this.result) : json(404, { error: 'not-found' });
    }
    if (path.startsWith('/api/files/')) return json(200, { file: { id: 'f-0', state: this.files[0]?.state } });
    if (path.endsWith('/updates')) {
      if (this.reader) return json(404, { error: 'not-found' });
      this.polls++;
      // Правило сервера (6.67): показанное совпало с нынешним (пусто — ничего) — ответ ждёт, иначе приходит сразу.
      if (this.status === 'streaming' && [null, this.code ?? ''].includes(url.searchParams.get('code')) && Number(url.searchParams.get('after')) === this.text.length)
        await new Promise<void>((r) => this.wake.push(r));
      return json(200, { position: this.text.length, text: this.text, status: this.status, errorReason: null, provider: 'openai', model: 'm', reset: true, nextMessageId: null, ...this.extra });
    }
    if (path.endsWith('/messages')) {
      const common = { errorReason: null, position: 0, provider: 'openai', model: 'm', createdAt: AT };
      const messages = [
        { id: 'm-2', seq: 2, role: 'agent', status: this.status, parts: [{ type: 'text', text: this.text }, ...(this.status === 'done' ? this.files.map((f, i) => ({ type: 'file', fileId: `f-${i}`, mime: 'text/csv', sizeBytes: 2048, source: 'agent', ...f })) : []), ...(this.status === 'done' ? Array.from({ length: this.closedFiles }, () => ({ type: 'personal-file' })) : [])], ...common, ...this.extra },
        { id: 'm-1', seq: 1, role: 'person', status: 'done', parts: [{ type: 'text', text: 'Посчитай' }], ...common },
      ].filter((m) => m.seq > Number(url.searchParams.get('after') ?? 0));
      return json(200, { messages, waiting: [], nextBefore: null, nextAfter: null });
    }
    return json(200, { chat: { id: CHAT, title: 'Чат', system: null, agentId: null, connectionId: null, model: null, modelSource: 'default', connectionMissing: false, canSend: !this.reader, tools: true, runningMessageId: this.status === 'streaming' ? 'm-2' : null } });
  }
}
const answer = (page: Page) => page.locator('[data-testid=chat-message][data-id=m-2]');
const working = (page: Page) => page.getByTestId('chat-message-work');
const mark = (page: Page) => page.getByTestId('chat-message-code');
const failed = (page: Page) => page.getByTestId('chat-message-code-failed');

describe('слова подсчёта кодом', () => {
  it('у каждой причины текст на EN и UK без чисел; сбой и незнакомое — «недоступно»; остановлено — без слов', () => {
    for (const r of CODE_REASONS)
      for (const lang of ['en', 'uk'] as const) {
        const words = entry(`chatCodeWhy_${r}` as Key)[lang];
        expect(words.trim()).not.toBe('');
        expect(words).not.toMatch(/\d/);
      }
    expect(codeOutcome({ status: 'ok' })).toBe('ok');
    expect(codeOutcome({ status: 'time' })).toBe('time');
    expect(codeOutcome({ status: 'failed' })).toBe('unavailable');
    expect(codeOutcome({ status: 'новое' })).toBe('unavailable');
    expect(codeOutcome({ status: 'stopped' })).toBeNull();
    expect(codeOutcome(null)).toBeNull();
    expect(workKey(undefined)).toBe('chatTyping');
  });
});

describe('пока код работает', () => {
  it('очередь, подсчёт, снова ответ, готово; текст ответа на месте; перезагрузка посреди подсчёта показывает то же', async () => {
    const fake = new FakeAnswer();
    fake.change({ status: 'streaming', text: 'Считаю.', code: 'queued' });
    await fake.show(async (page) => {
      await expect.poll(() => working(page).innerText()).toBe('Waiting in the queue…');
      fake.change({ code: 'running' });
      await expect.poll(() => working(page).innerText()).toBe('The agent is calculating with code…');
      expect(await answer(page).innerText()).toContain('Считаю.');
      await page.reload();
      await expect.poll(() => working(page).innerText()).toBe('The agent is calculating with code…');
      expect(await mark(page).count()).toBe(0);
      fake.change({ code: null });
      await expect.poll(() => working(page).innerText()).toBe('The agent is answering…');
      // Ничего не меняется — запрос стоит и ждёт, а не повторяется без конца.
      await page.waitForTimeout(300);
      const { polls } = fake;
      await page.waitForTimeout(500);
      expect(fake.polls).toBe(polls);
      fake.change({ status: 'done', run: 'ok', text: 'Сумма: 42.' });
      await mark(page).waitFor();
      expect(await working(page).count()).toBe(0);
      expect(await failed(page).count()).toBe(0);
    });
  });

  it('«Стоп» во время подсчёта: «Остановлено», ни пометки, ни строки неудачи; проверка важнее строки хода', async () => {
    const fake = new FakeAnswer();
    fake.change({ status: 'streaming', code: 'running', checking: true, run: 'stopped' });
    await fake.show(async (page) => {
      await page.getByTestId('chat-message-checking').waitFor();
      expect(await working(page).count()).toBe(0);
      fake.change({ code: 'queued', checking: false });
      await expect.poll(() => working(page).getAttribute('data-code')).toBe('queued');
      await page.getByTestId('chat-stop').click();
      await expect.poll(() => answer(page).getAttribute('data-status')).toBe('stopped');
      expect(await answer(page).innerText()).toContain('Stopped');
      expect((await mark(page).count()) + (await failed(page).count())).toBe(0);
    });
  });
});

describe('пометка «Посчитано кодом»', () => {
  it('закрыта; код и вывод грузятся один раз при открытии, с клавиатуры тоже (Т16.61)', async () => {
    const fake = new FakeAnswer();
    fake.run = 'ok';
    await fake.show(async (page) => {
      const toggle = page.getByTestId('chat-message-code-toggle');
      expect(await toggle.innerText()).toBe('Calculated with code');
      expect(fake.asked).toBe(0);
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect.poll(() => page.getByTestId('chat-message-code-text').textContent()).toBe('print(6 * 7)');
      expect(await page.getByTestId('chat-message-code-output').textContent()).toBe('42\n');
      expect(await page.getByTestId('chat-message-code-cut').count()).toBe(0);
      await toggle.click();
      await toggle.click();
      await page.getByTestId('chat-message-code-text').waitFor();
      expect(fake.asked).toBe(1);
    });
  });

  it('вывод — только текст: разметка, ссылка и картинка в нём не оживают', async () => {
    const fake = new FakeAnswer();
    fake.run = 'ok';
    const output = '# Заголовок\n[нажми](https://example.com) ![x](https://example.com/x.png)\n<img src="https://example.com/y.png"><a href="https://example.com">z</a>';
    fake.result = { code: `print("""${output}""")`, output, outputCut: true };
    await fake.show(async (page) => {
      await page.getByTestId('chat-message-code-toggle').click();
      await expect.poll(() => page.getByTestId('chat-message-code-output').textContent()).toBe(output);
      expect(await mark(page).locator('a, img, h1').count()).toBe(0);
      expect(await page.getByTestId('chat-message-code-cut').innerText()).toBe('Only the beginning of the output is shown.');
    });
  });

  it('код ничего не вывел; не загрузилось — причина и повтор', async () => {
    const fake = new FakeAnswer();
    fake.run = 'ok';
    fake.result = null;
    await fake.show(async (page) => {
      await page.getByTestId('chat-message-code-toggle').click();
      await page.getByTestId('chat-message-code-error').waitFor();
      expect(await page.getByTestId('chat-message-code-text').count()).toBe(0);
      fake.result = { code: 'x = 1', output: '', outputCut: false };
      await page.getByTestId('chat-message-code-retry').click();
      await page.getByTestId('chat-message-code-silent').waitFor();
      expect(await page.getByTestId('chat-message-code-output').count()).toBe(0);
    });
  });

  it('узкий экран: длинная строка прокручивается в своей рамке, страница вбок не едет', async () => {
    const fake = new FakeAnswer();
    fake.run = 'ok';
    fake.result = { code: `x = "${'a'.repeat(600)}"`, output: `${'9'.repeat(600)}\n${'строка\n'.repeat(200)}`, outputCut: false };
    await fake.show(
      async (page) => {
        expect((await page.getByTestId('chat-message-code-toggle').boundingBox())?.height).toBeGreaterThanOrEqual(44);
        await page.getByTestId('chat-message-code-toggle').click();
        const output = page.getByTestId('chat-message-code-output');
        await output.waitFor();
        expect(await output.evaluate((e) => e.scrollWidth > e.clientWidth && e.scrollHeight > e.clientHeight)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      },
      { width: 390, height: 844 },
    );
  });
});

describe('файл, который сделал код', () => {
  const file = (page: Page) => answer(page).getByTestId('chat-message-file');

  it('появляется под ответом сразу, без перезагрузки, выше пометки; открывается как обычный файл', async () => {
    const fake = new FakeAnswer();
    fake.files = [{ name: 'итог.csv', state: 'ready' }];
    fake.change({ status: 'streaming', text: 'Считаю.', code: 'running' });
    await fake.show(async (page) => {
      await expect.poll(() => working(page).getAttribute('data-code')).toBe('running');
      expect(await file(page).count()).toBe(0);
      fake.change({ status: 'done', code: null, run: 'ok', text: 'Готово.' });
      await file(page).waitFor();
      expect(await file(page).getByRole('link', { name: 'итог.csv' }).getAttribute('href')).toBe('/home/things/f-0');
      const [f, m] = [await file(page).boundingBox(), await mark(page).boundingBox()];
      expect(f && m && f.y < m.y).toBe(true);
    });
  });

  it('чужой личный файл закрыт сразу под готовым ответом, без перезагрузки', async () => {
    const fake = new FakeAnswer();
    fake.closedFiles = 1;
    fake.change({ status: 'streaming', text: 'Считаю.', code: 'running' });
    await fake.show(async (page) => {
      await expect.poll(() => working(page).getAttribute('data-code')).toBe('running');
      expect(await answer(page).getByTestId('chat-message-personal-file').count()).toBe(0);
      fake.change({ status: 'done', code: null, text: 'Готово.' });
      await answer(page).getByTestId('chat-message-personal-file').waitFor();
      expect(await file(page).count()).toBe(0);
    });
  });

  it('коллега, которому виден ответ, видит и файл, и пометку', async () => {
    const fake = new FakeAnswer();
    fake.reader = true;
    fake.files = [{ name: 'итог.csv', state: 'ready' }];
    fake.run = 'ok';
    await fake.show(async (page) => {
      await file(page).waitFor();
      expect(await mark(page).count()).toBe(1);
      expect(await page.getByTestId('chat-send').count()).toBe(0);
    });
  });

  it('личный готовый файл помечен у того, чей он; прочий — без отметки; вопроса «личное или рабочее» нет', async () => {
    const fake = new FakeAnswer();
    fake.files = [{ name: 'мой.csv', state: 'ready', personal: true }, { name: 'общий.csv', state: 'ready' }];
    fake.run = 'ok';
    await fake.show(async (page) => {
      await file(page).first().waitFor();
      expect(await file(page).first().getByTestId('chat-message-file-personal').innerText()).toContain('personal, only you can open it');
      expect(await file(page).nth(1).getByTestId('chat-message-file-personal').count()).toBe(0);
      expect(await answer(page).getByRole('button').count()).toBe(0);
      // Середина строки приходится на отметку: щелчок по ней тоже открывает файл.
      await file(page).first().click();
      await page.waitForURL('**/home/things/f-0');
    });
  });

  it('состояния те же, что у файлов человека: обрабатывается, не прошёл, удалён', async () => {
    const fake = new FakeAnswer();
    fake.files = [{ name: 'а.csv', state: 'processing' }, { name: 'б.csv', state: 'failed' }, { name: 'в.csv', state: null }];
    fake.run = 'ok';
    await fake.show(async (page) => {
      await expect.poll(() => file(page).evaluateAll((all) => all.map((x) => x.getAttribute('data-state')))).toEqual(['processing', 'failed', 'gone']);
      expect(await file(page).getByRole('link').count()).toBe(1);
    });
  });
});

describe('подсчёт не удался или закрыт', () => {
  it('строка Системы с причиной, кода и пометки нет (Т16.63)', async () => {
    const fake = new FakeAnswer();
    fake.run = 'time';
    await fake.show(async (page) => {
      expect(await failed(page).innerText()).toBe('Could not calculate with code. The calculation took too long.');
      expect(await mark(page).count()).toBe(0);
      expect(fake.asked).toBe(0);
    });
  });

  it('сервер о подсчёте не сказал (ответ закрыт или кода не было): ни пометки, ни файла, ни запроса кода (Т16.61)', async () => {
    const fake = new FakeAnswer();
    await fake.show(async (page) => {
      expect(await answer(page).innerText()).toContain('Сумма: 42.');
      expect(await page.getByTestId('chat-message-file').count()).toBe(0);
      expect((await mark(page).count()) + (await failed(page).count())).toBe(0);
      expect(fake.asked).toBe(0);
    });
  });
});
