// Под ответом названы файлы, содержимого которых агент не увидел (карточка 5.17, Т16.53). Адреса чата подменены по договору
// #326 7983768417, остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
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
import type { FileUnread } from './api';
import { UNREAD_REASONS } from './files-unread';
import { entry } from './i18n';
import { launchWarmBrowser } from './test-browser';

const CHAT = 'c0000000-0000-4000-8000-000000000001';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-files-unread-'));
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

interface Answer {
  status: string;
  errorReason: string | null;
  text: string;
  filesUnread: FileUnread[];
}
/** Переписка: файлы человека и ответ на них, пара за парой. */
class FakeChat {
  messages: Record<string, unknown>[] = [];
  /** Что ответит «что нового» по порядку; последнее повторяется. */
  updates: Answer[] = [];
  /** Пока не отпустить, второй ответ «что нового» ждёт. */
  finish: () => void = () => undefined;
  private readonly finished = new Promise<void>((r) => (this.finish = r));
  private asked = 0;

  ask(names: string[], answer: Partial<Answer>): string[] {
    const n = this.messages.length;
    const files = names.map((name, i) => ({ type: 'file', fileId: `f-${n}-${i}`, name, mime: 'text/plain', sizeBytes: 10 }));
    this.add('person', [...files, { type: 'text', text: 'Что в файлах?' }]);
    const { text = 'Не знаю.', ...rest } = answer;
    this.add('agent', [{ type: 'text', text }], rest);
    return files.map((f) => f.fileId);
  }
  private add(role: string, parts: unknown[], more: Record<string, unknown> = {}): void {
    const seq = this.messages.length + 1;
    this.messages.push({ id: `m-${seq}`, seq, role, status: 'done', errorReason: null, parts, position: 0, provider: 'openai', model: 'm', createdAt: '2026-12-23T08:00:00.000Z', ...more });
  }

  async run(work: (page: Page) => Promise<void>): Promise<void> {
    const context = await browser.newContext();
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|llm-connections|notifications|me\/llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(`${base}/cabinet/comp/chats/${CHAT}`);
      await page.getByTestId('chat-page').waitFor();
      await work(page);
    } finally {
      await context.close();
    }
  }

  private async handle(route: Route): Promise<void> {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown): Promise<void> => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path.startsWith('/api/notifications')) return json(path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json({ agents: [] });
    if (path.endsWith('/llm-connections')) return json({ store: 'open', connections: [] });
    if (path === '/api/chats') return json({ chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/updates')) {
      if (this.asked > 0) await this.finished;
      const now = this.updates[Math.min(this.asked++, this.updates.length - 1)] as Answer;
      Object.assign(this.messages.at(-1) ?? {}, { ...now, parts: [{ type: 'text', text: now.text }] });
      return json({ position: now.text.length, provider: 'openai', model: 'm', reset: true, ...now });
    }
    if (path.endsWith('/messages')) return json({ messages: [...this.messages].reverse(), nextBefore: null, nextAfter: null });
    if (path.endsWith('/read')) return json({ unread: 0, counters: { answers: 0, system: 0 } });
    return json({ chat: { id: CHAT, title: 'Файлы', system: false, agentId: null, connectionId: null, model: null, modelSource: 'default', connectionMissing: false, runningMessageId: null } });
  }
}

const seen = (page: Page) => page.getByTestId('chat-message-files-unread').evaluateAll((all) => all.map((x) => [x.getAttribute('data-reason'), x.getAttribute('data-ids'), x.textContent]));
const said = (list: string, reason = ''): string => `The agent did not see the contents: ${list}.${reason && ` ${reason}`}`;

describe('файлы, содержимого которых агент не увидел', () => {
  it('по строке на причину с именами файлов, после перезагрузки то же; незнакомая причина — без объяснения, прочитанный файл не назван', async () => {
    const chat = new FakeChat();
    const names = ['а.zip', 'б.txt', 'в.zip', 'г.txt', 'д.txt'];
    const reasons = ['kind-any', 'too-large', 'kind-any', 'новая'];
    const ids = chat.ask(names, { filesUnread: reasons.map((reason, i) => ({ fileId: `f-0-${i}`, reason })) });
    const want = [
      ['kind-any', `${ids[0]},${ids[2]}`, said('а.zip, в.zip', entry('fileUnread_kind-any').en)],
      ['too-large', ids[1], said('б.txt', entry('fileUnread_too-large').en)],
      ['новая', ids[3], said('г.txt')],
    ];
    await chat.run(async (page) => {
      await expect.poll(() => seen(page)).toEqual(want);
      // Ни в одном из этих случаев другая модель не поможет.
      expect(await page.getByTestId('chat-message-switch').count()).toBe(0);
      await page.reload();
      await expect.poll(() => seen(page)).toEqual(want);
    });
  });

  it('строка видна, пока ответ ещё идёт; другая модель предложена, когда он закончен', async () => {
    const chat = new FakeChat();
    const [id = ''] = chat.ask(['схема.pdf'], { status: 'streaming', text: '' });
    const now = { errorReason: null, filesUnread: [{ fileId: id, reason: 'kind' }] };
    chat.updates = [{ ...now, status: 'streaming', text: 'Не ' }, { ...now, status: 'done', text: 'Не вижу.' }];
    await chat.run(async (page) => {
      const want = [['kind', id, said('схема.pdf', entry('fileUnread_kind').en)]];
      await expect.poll(() => seen(page)).toEqual(want);
      expect(await page.getByTestId('chat-message').last().getAttribute('data-status')).toBe('streaming');
      expect(await page.getByTestId('chat-message-switch').count()).toBe(0);
      chat.finish();
      await page.getByTestId('chat-message-switch').waitFor();
      expect(await seen(page)).toEqual(want);
    });
  });

  it('«Выбрать другую модель» — только у последнего ответа, одна и при ошибке ответа', async () => {
    for (const end of [{}, { status: 'error', errorReason: 'other' }]) {
      const chat = new FakeChat();
      chat.ask(['схема.pdf'], { filesUnread: [{ fileId: 'f-0-0', reason: 'kind' }] });
      chat.ask(['книга.txt'], { filesUnread: [{ fileId: 'f-2-0', reason: 'no-tools' }], ...end });
      await chat.run(async (page) => {
        await expect.poll(() => page.getByTestId('chat-message-files-unread').count()).toBe(2);
        expect(await page.getByTestId('chat-message-switch').count()).toBe(1);
        await page.getByTestId('chat-message').last().getByTestId('chat-message-switch').click();
        await page.getByTestId('chat-model-save').waitFor();
      });
    }
  });

  it('сообщения с файлом на экране нет — строка без имени; у каждой причины договора есть объяснение на двух языках', async () => {
    const chat = new FakeChat();
    chat.ask([], { filesUnread: [{ fileId: 'f-давно', reason: 'unavailable' }] });
    await chat.run(async (page) => {
      await expect.poll(() => seen(page)).toEqual([['unavailable', 'f-давно', `${entry('filesUnreadUnnamed').en} ${entry('fileUnread_unavailable').en}`]]);
    });
    const texts = UNREAD_REASONS.map((r) => entry(`fileUnread_${r}`));
    expect(new Set(texts.flatMap((t) => [t.en, t.uk])).size).toBe(UNREAD_REASONS.length * 2);
  });
});
