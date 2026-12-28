// Агент идёт по пунктам плана сам (карточка 6.62, сервер 6.59; Т07.49); сообщения, которые ждут, — waiting.test.ts (6.63). Адреса чата подменены по договору #354 7990913983, остальное —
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
import { launchWarmBrowser } from './test-browser';

const CHAT = 'c0000000-0000-4000-8000-000000000001';
let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-plan-run-'));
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

interface FakeMsg {
  id: string;
  seq: number;
  role: 'person' | 'agent';
  status: 'streaming' | 'done' | 'stopped';
  text: string;
  continued: boolean;
}
/** Сервер хода: ответ за ответом, пока есть пункты; сообщение человека ждёт и останавливает ход после текущего. */
class FakeRun {
  msgs: FakeMsg[] = [];
  /** Сколько ещё пунктов впереди. */
  left = 0;
  sent: string[] = [];
  /** О каких ответах спрашивали «что нового». */
  watched: string[] = [];
  /** Придержать чтение ленты после сообщения: человек успевает уйти из чата. */
  hold: Promise<void> | null = null;
  held = 0;
  private queue: string[] = [];
  private readonly waiting = new Map<string, () => void>();

  private add(role: 'person' | 'agent', text: string, continued = false): FakeMsg {
    const seq = this.msgs.length + 1;
    const m: FakeMsg = { id: `m-${seq}`, seq, role, text, status: role === 'agent' ? 'streaming' : 'done', continued };
    this.msgs.push(m);
    return m;
  }
  get now(): FakeMsg | undefined {
    return this.msgs.find((m) => m.status === 'streaming');
  }
  /** Текущий ответ закончен; следующий начинается сам, если ход не остановлен. */
  finish(status: 'done' | 'stopped' = 'done'): void {
    const m = this.now;
    if (!m) throw new Error('ничего не идёт');
    m.status = status;
    m.text = `Ответ ${m.seq}.`;
    if (this.queue.length > 0) {
      for (const text of this.queue) this.add('person', text);
      this.queue = [];
      this.add('agent', '');
    } else if (status === 'done' && this.left > 0) {
      this.left--;
      this.add('agent', '', true);
    }
    this.waiting.get(m.id)?.();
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
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.endsWith('/tasks')) return json(404, { error: 'not-found' });
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    if (path.endsWith('/stop')) {
      this.finish('stopped');
      return json(200, { stopped: true });
    }
    if (path.endsWith('/updates')) {
      const m = this.msgs.find((x) => path.includes(`/${x.id}/`));
      if (!m) return json(404, { error: 'not-found' });
      this.watched.push(m.id);
      if (m.status === 'streaming') await new Promise<void>((r) => this.waiting.set(m.id, r));
      const next = this.msgs[m.seq];
      return json(200, { position: 9, text: m.text, status: m.status, errorReason: null, provider: 'openai', model: 'm', reset: true, nextMessageId: next?.continued ? next.id : null });
    }
    if (path.endsWith('/messages')) {
      if (req.method() === 'POST') {
        const { text } = req.postDataJSON() as { text: string };
        this.sent.push(text);
        if (this.now) {
          this.queue.push(text);
          return json(202, { waiting: { id: `w-${this.queue.length}`, createdAt: '2026-12-23T08:00:00.000Z' } });
        }
        const person = this.add('person', text);
        const agent = this.add('agent', '');
        return json(202, { person: { id: person.id, seq: person.seq }, agent: { id: agent.id, seq: agent.seq, status: 'streaming', provider: 'openai', model: 'm' } });
      }
      const after = url.searchParams.get('after');
      if (after !== null && this.hold) {
        this.held++;
        await this.hold;
      }
      const messages = this.msgs.filter((m) => after === null || m.seq > Number(after)).map(({ text, ...m }) => ({ ...m, errorReason: null, parts: [{ type: 'text', text }], position: 0, provider: 'openai', model: 'm', createdAt: '2026-12-23T08:00:00.000Z' }));
      return json(200, { messages: messages.reverse(), waiting: this.queue.map((text, i) => ({ id: `w-${i + 1}`, text, files: [], createdAt: '2026-12-23T08:00:00.000Z' })), nextBefore: null, nextAfter: null });
    }
    return json(200, { chat: { id: CHAT, title: 'Чат', system: null, agentId: null, connectionId: null, model: null, modelSource: 'default', connectionMissing: false, canSend: true, tools: true, runningMessageId: this.now?.id ?? null } });
  }
}

const talk = (page: Page) => page.getByTestId('chat-message').evaluateAll((all) => all.map((x) => `${x.getAttribute('data-role')} ${x.getAttribute('data-status')}`));
const say = async (page: Page, text: string): Promise<void> => {
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-send').click();
};

describe('агент идёт по пунктам сам', () => {
  it('следующий ответ встаёт ниже без сообщений человека и показывается дальше, пока ход не кончится', async () => {
    const fake = new FakeRun();
    fake.left = 2;
    await fake.run(async (page) => {
      await say(page, 'Ок');
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent streaming']);
      fake.finish();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'agent streaming']);
      fake.finish();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'agent done', 'agent streaming']);
      expect(await page.getByTestId('chat-stop').count()).toBe(1);
      fake.finish();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'agent done', 'agent done']);
      expect(await page.getByTestId('chat-stop').count()).toBe(0);
      expect(fake.sent).toEqual(['Ок']);
    });
  });

  it('сообщение во время хода принято и ждёт; следующий пункт не начат, уходит оно', async () => {
    const fake = new FakeRun();
    fake.left = 5;
    await fake.run(async (page) => {
      await say(page, 'Ок');
      await page.getByTestId('chat-stop').waitFor();
      // Отправлять нечего — рядом со «Стоп» кнопки нет.
      expect(await page.getByTestId('chat-send').count()).toBe(0);
      await say(page, 'Подожди');
      await page.getByTestId('chat-waiting').waitFor();
      fake.finish();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'person done', 'agent streaming']);
      expect(await page.getByTestId('chat-waiting').count()).toBe(0);
      expect(fake.sent).toEqual(['Ок', 'Подожди']);
    });
  });

  it('«Стоп» во время хода: следующий ответ сам не начинается, писать снова можно', async () => {
    const fake = new FakeRun();
    fake.left = 2;
    await fake.run(async (page) => {
      await say(page, 'Ок');
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent streaming']);
      fake.finish();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'agent streaming']);
      await page.getByTestId('chat-stop').click();
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent done', 'agent stopped']);
      await page.getByTestId('chat-send').waitFor();
      expect(await page.getByTestId('chat-stop').count()).toBe(0);
    });
  });

  it('человек ушёл из чата, пока лента догружалась: за следующим ответом никто не следит', async () => {
    const fake = new FakeRun();
    fake.left = 1;
    await fake.run(async (page) => {
      await say(page, 'Ок');
      await expect.poll(() => talk(page)).toEqual(['person done', 'agent streaming']);
      let release = (): void => undefined;
      fake.hold = new Promise<void>((r) => (release = r));
      fake.finish();
      await expect.poll(() => fake.held).toBe(1);
      await page.evaluate(() => {
        history.pushState(null, '', '/');
        dispatchEvent(new PopStateEvent('popstate'));
      });
      await page.getByTestId('chat-page').waitFor({ state: 'detached' });
      release();
      await page.waitForTimeout(500);
      expect(fake.watched).toEqual(['m-2']);
    });
  });
});
