// Файлы в чате, страница вещи, «нет доступа» и запрос доступа (карточка 5.7; Т16.11, Т11.24, Т11.29–Т11.35, Т17.08,
// Т17.14, Т17.24). Адреса подменены по договорам 5.2 (#250), 5.4 (#255), 5.5 (#253) и 5.8 (#265): так видны все отказы.
// Остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContextOptions, type Page, type Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { ApiError, type AccessRequest, type FileState, type ThingGrant } from './api';
import { entry } from './i18n';
import { eventText } from './notification-text';
import { ATTACH_ERRORS, canView, pauseMs, THING_ERRORS, thingAddress, thingFail, uploadFail } from './thing-model';

describe('файлы и доступ: коды и тексты', () => {
  it('отказ загрузки: свой текст только у пределов, прочее — одно «не загрузился» (Т17.24)', () => {
    expect(uploadFail(new ApiError(413, 'too-large'))).toBe('too-large');
    expect(uploadFail(new ApiError(400, 'empty-file'))).toBe('empty-file');
    expect(uploadFail(new ApiError(507, 'no-space'))).toBe('no-space');
    expect(uploadFail(new ApiError(429, 'too-many'))).toBe('too-many');
    expect(uploadFail(new ApiError(423, 'personal-closed'))).toBe('personal-closed');
    expect(uploadFail(new ApiError(409, 'not-created'))).toBe('not-created');
    for (const err of [new ApiError(400, 'bad-request'), new ApiError(404, 'not-found'), new ApiError(503, 'unavailable'), new Error('network')]) expect(uploadFail(err)).toBe('failed');
  });

  it('у каждого отказа текст на EN и UK', () => {
    for (const key of [...ATTACH_ERRORS.map((e) => `attachError_${e}` as const), ...THING_ERRORS.map((e) => `thingError_${e}` as const)]) {
      expect(entry(key).en.trim()).not.toBe('');
      expect(entry(key).uk.trim()).not.toBe('');
    }
  });

  it('вещь: время повтора из отказа; незнакомое и сеть — failed; чат открывается в чате', () => {
    const denied = new ApiError(409, 'recently-denied', undefined, undefined, undefined, undefined, undefined, { retryAt: '2026-12-23T10:00:00.000Z' });
    expect(thingFail(denied)).toEqual({ code: 'recently-denied', retryAt: '2026-12-23T10:00:00.000Z' });
    expect(thingFail(new ApiError(503, 'oops'))).toEqual({ code: 'failed', retryAt: null });
    expect(thingFail(new Error('network')).code).toBe('failed');
    expect(thingAddress({ id: 'a', kind: 'chat' })).toBe('/cabinet/comp/chats/a');
    expect(thingAddress({ id: 'a', kind: 'file' })).toBe('/home/things/a');
  });

  it('открыть в браузере можно то же, что разрешает сервер; паузы опроса растут до 30 с', () => {
    expect(canView('image/png')).toBe(true);
    expect(canView('text/html')).toBe(false);
    expect(canView('image/svg+xml')).toBe(false);
    const pauses = Array.from({ length: 12 }, (_, i) => pauseMs(i));
    expect(pauses).toEqual([...pauses].sort((a, b) => a - b));
    expect(pauses.at(-1)).toBe(30_000);
  });

  it('события запроса: кто, что и кем решено', () => {
    const thing = { id: 't', kind: 'file', title: 'План' };
    expect(eventText({ code: 'access.requested', params: { requestId: 'r', thing, person: { id: 'p', email: 'anna@example.com' } } }, 'uk')).toBe('anna@example.com просить доступ до «План».');
    expect(eventText({ code: 'access.granted', params: { requestId: 'r', thing, by: { id: 'm', email: 'boss@example.com' } } }, 'en')).toContain('boss@example.com');
    expect(eventText({ code: 'access.denied', params: { requestId: 'r', thing, by: { id: 'm', email: 'boss@example.com' } } }, 'en')).toContain('denied');
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-files-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler('0123456789abcdef0123456789abcdef01234567', async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

const AT = '2026-12-22T08:00:00.000Z';
const CHAT = 'c0000000-0000-4000-8000-000000000001';
const ANNA = { id: 'p-anna', email: 'anna@example.com' };
const BOSS = { id: 'p-master', email: 'master@example.com' };

interface FakeFile {
  id: string;
  name: string;
  sizeBytes: number;
  mime: string;
  state: FileState;
  authorId: string;
  deleted: boolean;
  /** Спросить автора «личное или рабочее» (5.15); нет поля — вопроса нет. */
  ask?: boolean;
  /** Личный; shared — был личным, открыт через «Поделиться» (5.26). */
  personal?: boolean;
  shared?: boolean;
  /** Название видят все (Т16.69). */
  named?: boolean;
}

class FakeFiles {
  files: FakeFile[] = [];
  messages: Record<string, unknown>[] = [];
  system: 'notifications' | null = null;
  /** Право писать в чат (5.5); undefined — сервер до 5.5. */
  canSend: boolean | undefined = undefined;
  /** Почта автора из /api/base/<id> (5.6); null — сервер до 5.6. */
  author: string | null = null;
  /** Чат закрыт для смотрящего. */
  chatClosed = false;
  /** Закрытые вещи: видна названием или скрыта (null). */
  closed: Record<string, { title: string; kind: string } | null> = {};
  request: AccessRequest | null = null;
  grants: ThingGrant[] | null = [];
  /** Круг в предупреждении; строка подтверждения из него же: сменился — прежняя не годится (5.26). */
  named = [ANNA];
  /** Отказ на следующий запрос по виду; thing — пока не снят: страница читает вещь дважды (StrictMode в сборке тестов). */
  fail: Partial<Record<'upload' | 'send' | 'remove' | 'ask' | 'answer' | 'thing' | 'revoke' | 'origin', { status: number; body: Record<string, unknown> } | undefined>> = {};
  uploadState: FileState = 'ready';
  /** Загруженное в чат ждёт ответа «личное или рабочее». */
  uploadAsk = false;
  /** Загрузка ждёт, пока её отпустят. */
  hold: Promise<void> | null = null;
  notSent: string[] = [];
  counters = { answers: 0, system: 0 };
  requests: { method: string; path: string; body: unknown }[] = [];
  seq = 0;

  file(name: string, more: Partial<FakeFile> = {}): FakeFile {
    const f: FakeFile = { id: `f0000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`, name, sizeBytes: 2048, mime: 'application/pdf', state: 'ready', authorId: 'p-master', deleted: false, ...more };
    this.files.push(f);
    return f;
  }

  /** Предупреждение сервера 5.26 у файла: opened — файл откроется или открыт названным и Мастеру; title — название видят все. */
  warning = (opened: boolean, title: boolean): Record<string, unknown> => ({
    visibility: title ? 'public' : 'hidden',
    titleForAll: title,
    seenAfter: { author: BOSS, master: opened, roles: [], people: opened ? this.named.length : 0, title, everyone: false },
    named: opened ? this.named : [],
  });

  message(role: 'person' | 'agent' | 'system', parts: unknown[], more: Record<string, unknown> = {}): void {
    const seq = ++this.seq;
    this.messages.push({ id: `m-${seq}`, seq, role, status: 'done', errorReason: null, parts, position: 0, provider: null, model: null, createdAt: AT, ...more });
  }

  part = (f: FakeFile): unknown => ({ type: 'file', fileId: f.id, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes });

  last(method: string, end: string): { path: string; body: unknown } | undefined {
    return this.requests.findLast((r) => r.method === method && r.path.endsWith(end));
  }

  async open(path: string, options: BrowserContextOptions = {}, user = 'master:p-master'): Promise<Page> {
    const context = await browser.newContext(options);
    await context.addCookies([{ name: 'system-stub-user', value: user, url: base }]);
    await context.route(/\/api\/(chats|files|things|base|access-requests|notifications|agents|llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.goto(base + path);
    return page;
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    const upload = method === 'POST' && path.endsWith('/files');
    const body: unknown = upload ? req.postDataBuffer() : req.postData() ? req.postDataJSON() : null;
    this.requests.push({ method, path, body });
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    const failed = (what: keyof FakeFiles['fail']): Promise<void> | null => {
      const f = this.fail[what];
      if (what !== 'thing') this.fail = { ...this.fail, [what]: undefined };
      return f ? json(f.status, f.body) : null;
    };
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? this.counters : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.startsWith('/api/llm-connections')) return json(200, { connections: [], store: 'open' });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.startsWith('/api/chats/')) {
      if (this.chatClosed || !path.startsWith(`/api/chats/${CHAT}`)) return json(404, { error: 'not-found' });
      if (upload) {
        const no = failed('upload');
        if (no) return no;
        await this.hold;
        const f = this.file(url.searchParams.get('name') ?? '', { sizeBytes: (body as Buffer).length, mime: 'text/plain', state: this.uploadState, ...(this.uploadAsk ? { ask: true } : {}) });
        return json(201, { ...f, ask: undefined, createdAt: AT });
      }
      if (path.endsWith('/read')) return json(200, { unread: 0, counters: this.counters });
      if (path.endsWith('/messages') && method === 'POST') {
        const no = failed('send');
        if (no) return no;
        const sent = body as { text: string; files?: string[] };
        this.message('person', [...(sent.files ?? []).map((id) => this.part(this.files.find((f) => f.id === id) as FakeFile)), ...(sent.text ? [{ type: 'text', text: sent.text }] : [])]);
        const person = this.messages.at(-1) as { id: string; seq: number };
        this.message('agent', [{ type: 'text', text: 'Готово.' }], { filesNotSent: this.notSent });
        const agent = this.messages.at(-1) as { id: string; seq: number };
        return json(202, { person: { id: person.id, seq: person.seq }, agent: { id: agent.id, seq: agent.seq, status: 'streaming', provider: 'openai', model: 'm' } });
      }
      if (path.endsWith('/updates') && this.canSend === false) return json(404, { error: 'not-found' });
      if (path.endsWith('/updates')) return json(200, { position: 7, text: 'Готово.', status: 'done', errorReason: null, provider: 'openai', model: 'm', reset: true, filesNotSent: this.notSent });
      if (path.endsWith('/messages')) {
        const withState = this.messages.map((m) => ({
          ...m,
          parts: (m['parts'] as { type: string; fileId?: string }[]).map((p) => {
            const f = this.files.find((x) => x.id === p.fileId);
            return f ? { ...p, state: f.deleted ? null : f.state, ...(f.ask ? { ask: true } : {}) } : p;
          }),
        }));
        return json(200, { messages: withState.reverse(), nextBefore: null });
      }
      return json(200, { chat: { id: CHAT, agentId: 'a', title: 'Отчёты', personal: false, createdAt: AT, lastMessageAt: AT, runningMessageId: null, connectionId: null, model: null, system: this.system, canSend: this.canSend } });
    }
    if (path.startsWith('/api/base/')) return this.author ? json(200, { type: 'file', subtype: null, categoryIds: [], visibility: 'hidden', chatId: null, file: null, author: { id: 'p-x', email: this.author } }) : json(404, { error: 'not-found' });
    if (path === '/api/files/origin') {
      const no = failed('origin');
      if (no) return no;
      const { ids } = body as { ids: string[] };
      const asked = this.files.filter((f) => ids.includes(f.id));
      if (asked.some((f) => !f.ask)) return json(409, { error: 'answered' });
      for (const f of asked) f.ask = false;
      return route.fulfill({ status: 204 });
    }
    if (path.startsWith('/api/files/')) {
      const f = this.files.find((x) => x.id === path.split('/')[3] && !x.deleted);
      if (!f) return json(404, { error: 'not-found' });
      if (path.endsWith('/content')) return route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'Content-Disposition': 'attachment; filename="a.txt"' }, body: 'содержимое' });
      if (method === 'DELETE') {
        const no = failed('remove');
        if (no) return no;
        f.deleted = true;
        return route.fulfill({ status: 204 });
      }
      const { shared, named, ...card } = f;
      return json(200, { ...card, ...(shared || named ? { canMakePersonal: true } : {}), ...(named ? { titleForAll: true } : {}), createdAt: AT, chatId: CHAT });
    }
    if (path.startsWith('/api/access-requests/')) {
      if (method === 'POST') {
        const no = failed('answer');
        if (no) return no;
        // Просьба к своему личному файлу с открытым названием: дать доступ — значит поделиться (Т16.69).
        const asked = this.files.find((x) => x.id === this.request?.thing.id && x.personal);
        if (asked && path.endsWith('/grant')) {
          const line = `c-${this.named.length}`;
          if ((body as { confirm?: string }).confirm !== line) return json(409, { error: 'confirm-required', ...this.warning(true, true), confirm: line });
          Object.assign(asked, { personal: undefined, shared: true });
        }
        if (this.request) this.request = { ...this.request, state: path.endsWith('/grant') ? 'granted' : 'denied', decidedAt: AT, decidedBy: BOSS };
      }
      return this.request ? json(200, { request: this.request }) : json(404, { error: 'not-found' });
    }
    // Вещи и доступ к ним.
    const id = path.split('/')[3] ?? '';
    const no = path.endsWith('/access-requests') ? failed('ask') : method === 'DELETE' ? failed('revoke') : path.endsWith('/access') ? null : failed('thing');
    if (no) return no;
    const closed = this.closed[id];
    if (path.endsWith('/access-requests')) {
      this.request = { id: 'r-1', thing: { id, kind: closed?.kind ?? 'file', title: closed?.title ?? '' }, requester: ANNA, state: 'open', createdAt: AT, decidedAt: null, decidedBy: null };
      return json(201, { request: this.request });
    }
    const own = this.files.find((x) => x.id === id && !x.deleted);
    if (method === 'DELETE') {
      this.grants = (this.grants ?? []).filter((g) => g.person.id !== path.split('/')[5]);
      if (own?.shared && this.grants.length === 0) return json(200, { offer: 'personal' });
      return route.fulfill({ status: 204 });
    }
    if (method === 'POST' && path.endsWith('/access')) {
      const { email, confirm } = body as { email: string; confirm?: string };
      if (email !== ANNA.email) return json(404, { error: 'unknown-person' });
      const line = `c-${this.named.length}`;
      if (own?.personal && confirm !== line)
        return json(409, { error: 'confirm-required', ...this.warning(true, own.named === true), confirm: line });
      if (own?.personal) Object.assign(own, { personal: undefined, shared: true });
      this.grants = [...(this.grants ?? []), { person: ANNA, grantedAt: AT, grantedBy: BOSS, byRequest: false }];
      return json(201, { person: ANNA });
    }
    if (method === 'PATCH' && own) {
      const { visibility, confirm } = body as { visibility: string; confirm?: string };
      if (visibility === 'public') {
        const line = `t-${own.shared === true}`;
        if (confirm !== line) return json(409, { error: 'confirm-required', ...this.warning(own.shared === true, true), confirm: line });
        own.named = true;
        return json(200, { id, kind: 'file', title: own.name, authorId: own.authorId, createdAt: AT });
      }
      Object.assign(own, { personal: true, shared: undefined, named: undefined });
      this.grants = [];
      return json(200, { id, kind: 'file', title: own.name, authorId: own.authorId, createdAt: AT });
    }
    if (path.endsWith('/access')) return this.grants ? json(200, { items: this.grants }) : json(403, { error: 'forbidden' });
    if (closed) return json(403, { error: 'forbidden', thing: { id, ...closed, type: closed.kind, subtype: null }, request: this.request });
    const f = this.files.find((x) => x.id === id && !x.deleted);
    return f ? json(200, { id, kind: 'file', title: f.name, authorId: f.authorId, createdAt: AT }) : json(404, { error: 'not-found' });
  }
}

const at = `/cabinet/comp/chats/${CHAT}`;
const txt = (name: string, text = 'строка'): { name: string; mimeType: string; buffer: Buffer } => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
const pick = (page: Page, ...files: ReturnType<typeof txt>[]): Promise<void> => page.getByTestId('chat-attach-input').setInputFiles(files);
const state = (page: Page, testId: string, nth = 0): Promise<string | null> => page.getByTestId(testId).nth(nth).getAttribute('data-state');

async function run(fake: FakeFiles, path: string, work: (page: Page) => Promise<void>, options: BrowserContextOptions = {}, user?: string): Promise<void> {
  const page = await fake.open(path, options, user);
  try {
    await work(page);
  } finally {
    await page.context().close();
  }
}

describe('файлы в чате', () => {
  it('приложить и отправить без слов: загрузка сразу, байты как есть, «Отправить» заперта, пока файл грузится', async () => {
    const fake = new FakeFiles();
    let release = (): void => undefined;
    fake.hold = new Promise((r) => (release = r));
    await run(fake, at, async (page) => {
      await pick(page, txt('план.txt', 'байт в байт'));
      expect(await state(page, 'chat-attachment')).toBe('uploading');
      expect(await page.getByTestId('chat-send').isDisabled()).toBe(true);
      release();
      await expect.poll(() => state(page, 'chat-attachment')).toBe('ready');
      expect((fake.last('POST', '/files')?.body as Buffer).toString()).toBe('байт в байт');
      await page.getByTestId('chat-send').click();
      const file = page.getByTestId('chat-message-file');
      await file.waitFor();
      expect(fake.last('POST', '/messages')?.body).toEqual({ text: '', files: [fake.files[0]?.id], wait: true });
      expect(await page.getByTestId('chat-attachment').count()).toBe(0);
      await page.reload();
      expect(await file.innerText()).toContain('план.txt');
      await file.getByRole('link').click();
      await page.getByTestId('thing-page').waitFor();
      expect(new URL(page.url()).pathname).toBe(`/home/things/${fake.files[0]?.id}`);
    });
  });

  it('пустой, одиннадцатый и отказ по месту: свой текст, остальные файлы на месте', async () => {
    const fake = new FakeFiles();
    await run(fake, at, async (page) => {
      const error = (): Promise<string | null> => page.getByTestId('chat-attach-error').getAttribute('data-error');
      await pick(page, txt('пусто.txt', ''));
      expect(await error()).toBe('empty-file');
      expect(await page.getByTestId('chat-attachment').count()).toBe(0);
      await pick(page, ...Array.from({ length: 11 }, (_, i) => txt(`${i + 1}.txt`)));
      expect(await error()).toBe('too-many-files');
      expect(await page.getByTestId('chat-attach-error').innerText()).toContain('11.txt');
      expect(await page.getByTestId('chat-attachment').count()).toBe(10);
      await expect.poll(() => page.locator('[data-testid="chat-attachment"][data-state="ready"]').count()).toBe(10);
      // Крестик удаляет файл и на сервере; на освободившееся место можно приложить другой.
      await page.getByTestId('chat-attachment-remove').first().click();
      await expect.poll(() => page.getByTestId('chat-attachment').count()).toBe(9);
      expect(fake.files.filter((f) => f.deleted)).toHaveLength(1);
      fake.fail.upload = { status: 507, body: { error: 'no-space' } };
      await pick(page, txt('много.txt'));
      await expect.poll(error).toBe('no-space');
      expect(await page.getByTestId('chat-attachment').count()).toBe(9);
      expect(fake.last('POST', '/messages')).toBeUndefined();
    });
  });

  it('обычный сбой и пойманный проверкой выглядят одинаково: одна фраза, кнопки «повторить» нет (Т17.08, Т17.24)', async () => {
    const fake = new FakeFiles();
    await run(fake, at, async (page) => {
      fake.fail.upload = { status: 503, body: { error: 'unavailable' } };
      await pick(page, txt('а.txt'));
      await expect.poll(() => state(page, 'chat-attachment')).toBe('failed');
      fake.uploadState = 'processing';
      await pick(page, txt('б.txt'));
      await expect.poll(() => state(page, 'chat-attachment', 1)).toBe('processing');
      for (const f of fake.files) f.state = 'failed';
      await expect.poll(() => state(page, 'chat-attachment', 1), { timeout: 4_000 }).toBe('failed');
      const [a, b] = await page.getByTestId('chat-attachment').allInnerTexts();
      expect(a?.replace('а.txt', '')).toBe(b?.replace('б.txt', ''));
      expect(await page.getByTestId('chat-attachment').first().getByRole('button').count()).toBe(1);
      expect(await page.getByTestId('chat-attach-error').count()).toBe(0);
      // Отправлять нечего: незагруженное сообщением не уходит.
      await page.getByTestId('chat-send').click();
      expect(await page.getByTestId('chat-send-error').getAttribute('data-error')).toBe('bad-request');
      expect(fake.last('POST', '/messages')).toBeUndefined();
    });
  });

  it('файл в обработке отправляется, в ленте становится готовым; пойманный — «не загрузился» без ссылки (Т17.14)', async () => {
    const fake = new FakeFiles();
    fake.uploadState = 'processing';
    await run(fake, at, async (page) => {
      await pick(page, txt('первый.txt'), txt('второй.txt'));
      await expect.poll(() => page.locator('[data-testid="chat-attachment"][data-state="processing"]').count()).toBe(2);
      await page.getByTestId('chat-input').fill('Посмотри');
      await page.getByTestId('chat-send').click();
      await page.getByTestId('chat-message-file').nth(1).waitFor();
      expect(await state(page, 'chat-message-file')).toBe('processing');
      const [first, second] = fake.files;
      if (first) first.state = 'ready';
      if (second) second.state = 'failed';
      await expect.poll(() => page.getByTestId('chat-message-file').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')).sort()), { timeout: 4_000 }).toEqual(['failed', 'ready']);
      const lost = page.locator('[data-testid="chat-message-file"][data-state="failed"]');
      expect(await lost.getByTestId('chat-message-file-failed').count()).toBe(1);
      expect(await lost.getByRole('link').count()).toBe(0);
    });
  });

  it('файл не загрузился, пока сообщение отправляли: не ушло ничего, видно какой', async () => {
    const fake = new FakeFiles();
    await run(fake, at, async (page) => {
      await pick(page, txt('а.txt'), txt('б.txt'));
      await expect.poll(() => page.locator('[data-testid="chat-attachment"][data-state="ready"]').count()).toBe(2);
      const second = fake.files.find((f) => f.name === 'б.txt');
      if (second) second.state = 'failed';
      fake.fail.send = { status: 400, body: { error: 'bad-request', field: 'files' } };
      await page.getByTestId('chat-input').fill('Слова остаются');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => page.getByTestId('chat-attach-error').getAttribute('data-error')).toBe('not-sent');
      expect(await page.getByTestId('chat-attach-error').innerText()).toContain('б.txt');
      expect(await page.getByTestId('chat-input').inputValue()).toBe('Слова остаются');
      expect(await page.getByTestId('chat-attachment').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')))).toEqual(['ready', 'failed']);
    });
  });

  it('поставщик отклонил запрос с файлом: имя и причина под ответом сразу и после перезагрузки (5.4)', async () => {
    const fake = new FakeFiles();
    await run(fake, at, async (page) => {
      await pick(page, txt('фото.txt'));
      await expect.poll(() => state(page, 'chat-attachment')).toBe('ready');
      fake.notSent = [fake.files[0]?.id ?? ''];
      await page.getByTestId('chat-send').click();
      const line = page.getByTestId('chat-message-files-not-sent');
      await line.waitFor();
      expect(await line.innerText()).toContain('фото.txt');
      await page.reload();
      expect(await line.getAttribute('data-ids')).toBe(fake.notSent[0]);
      expect(await line.innerText()).toContain('фото.txt');
      expect(await line.innerText()).toBe('The provider rejected the request with this file: фото.txt. The answer was given without it.');
      // Вложения прежних сообщений, которых в ленте нет, не замалчиваются.
      fake.notSent.push('00000000-0000-4000-8000-0000000000aa', '00000000-0000-4000-8000-0000000000ab');
      await page.getByTestId('chat-input').fill('Ещё раз');
      await page.getByTestId('chat-send').click();
      await expect.poll(() => line.last().innerText()).toBe('The provider rejected the request with these files: фото.txt, 2 more. The answer was given without them.');
    });
  });

  it('«личное или рабочее»: один вопрос на все файлы сообщения, сразу после отправки и после перезагрузки; «рабочее» необратимо — сказано до нажатия (5.24, Т16.51, Т16.52)', async () => {
    const fake = new FakeFiles();
    fake.uploadAsk = true;
    await run(fake, at, async (page) => {
      await pick(page, txt('а.txt'), txt('б.txt'));
      await expect.poll(() => page.getByTestId('chat-attachment').count()).toBe(2);
      await page.getByTestId('chat-send').click();
      const ask = page.getByTestId('file-origin');
      await ask.waitFor();
      await page.reload();
      await ask.waitFor();
      expect(await ask.count()).toBe(1);
      expect(await ask.getAttribute('data-count')).toBe('2');
      expect(await ask.innerText()).toContain('One answer for all: 2');
      expect(await ask.innerText()).toContain('This cannot be undone');
      expect(await ask.innerText()).toContain('closed as personal');
      const answers = page.getByTestId('file-origin-answer');
      const looks = await answers.evaluateAll((list) => list.map((b) => [b.className, getComputedStyle(b).backgroundColor].join()));
      expect(looks[0]).toBe(looks[1]);
      await page.locator('[data-testid="file-origin-answer"][data-value="work"]').click();
      const done = page.getByTestId('file-origin-done');
      await done.waitFor();
      expect([await done.getAttribute('data-value'), await done.innerText()]).toEqual(['work', 'The files are for work, they are in the knowledge base.']);
      expect(fake.last('POST', '/origin')?.body).toEqual({ ids: fake.files.map((f) => f.id), answer: 'work' });
      expect(await ask.count()).toBe(0);
      await page.reload();
      await page.getByTestId('chat-message-file').first().waitFor();
      expect((await ask.count()) + (await done.count())).toBe(0);
    });
  });

  it('вопрос только о файлах без ответа: незагрузившийся и отвеченный не в счёт; отказ — словами, вопрос остаётся (5.24)', async () => {
    const fake = new FakeFiles();
    const files = [fake.file('а.pdf', { ask: true }), fake.file('б.pdf', { ask: true, state: 'failed' }), fake.file('в.pdf'), fake.file('г.pdf', { ask: true, state: 'processing' })];
    fake.message('person', files.map(fake.part));
    fake.message('person', [fake.part(files[2] as FakeFile)]);
    await run(fake, at, async (page) => {
      const ask = page.getByTestId('file-origin');
      await ask.waitFor();
      expect([await ask.count(), await ask.getAttribute('data-count')]).toEqual([1, '2']);
      fake.fail.origin = { status: 423, body: { error: 'personal-closed' } };
      await page.locator('[data-testid="file-origin-answer"][data-value="work"]').click();
      await expect.poll(() => page.getByTestId('file-origin-error').getAttribute('data-error')).toBe('personal-closed');
      expect(await ask.count()).toBe(1);
      await page.locator('[data-testid="file-origin-answer"][data-value="personal"]').click();
      await page.getByTestId('file-origin-done').waitFor();
      expect(await page.getByTestId('file-origin-error').count()).toBe(0);
      expect(fake.last('POST', '/origin')?.body).toEqual({ ids: [files[0]?.id, files[3]?.id], answer: 'personal' });
    });
  });

  it('уже ответили в другой вкладке: ответ не записан, вопрос перечитан — о прочих остаётся, без них уходит (5.24)', async () => {
    const fake = new FakeFiles();
    const [a, b] = [fake.file('а.pdf', { ask: true }), fake.file('б.pdf', { ask: true })];
    fake.message('person', [a, b].map(fake.part));
    await run(fake, at, async (page) => {
      const ask = page.getByTestId('file-origin');
      await ask.waitFor();
      a.ask = false;
      await page.getByTestId('file-origin-answer').first().click();
      await expect.poll(() => ask.getAttribute('data-count')).toBe('1');
      expect(await page.getByTestId('file-origin-error').getAttribute('data-error')).toBe('answered');
      b.ask = false;
      await page.getByTestId('file-origin-answer').first().click();
      await expect.poll(() => ask.count()).toBe(0);
      expect(await page.getByTestId('file-origin-error').getAttribute('data-error')).toBe('answered');
    });
  });

  it('тот же вопрос на странице файла — об одном; телефон, без боковой прокрутки (5.24)', async () => {
    const fake = new FakeFiles();
    const f = fake.file('Договор.pdf', { ask: true });
    await run(fake, `/home/things/${f.id}`, async (page) => {
      const ask = page.getByTestId('file-origin');
      await ask.waitFor();
      expect(await ask.getAttribute('data-count')).toBe('1');
      expect(await ask.innerText()).toContain('Is this file personal or for work?');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await page.locator('[data-testid="file-origin-answer"][data-value="personal"]').click();
      const done = page.getByTestId('file-origin-done');
      await done.waitFor();
      expect(await done.innerText()).toBe('The file is personal.');
      expect(await done.evaluate((x) => x === document.activeElement)).toBe(true);
    }, { viewport: { width: 390, height: 844 } });
  });

  it('«рабочее»: до нажатия сказано, кто увидит файл, — об одном и о нескольких, EN и UK (5.41, Т16.51, Т16.52)', async () => {
    const TEXT = {
      en: [
        'It goes to the knowledge base. Colleagues with access to its categories will see it right away. This cannot be undone.',
        'They go to the knowledge base. Colleagues with access to their categories will see them right away. This cannot be undone.',
      ],
      uk: [
        'Потрапить у базу знань. Колеги з доступом до його категорій одразу його побачать. Скасувати це не можна.',
        'Потраплять у базу знань. Колеги з доступом до їхніх категорій одразу їх побачать. Скасувати це не можна.',
      ],
    };
    for (const count of [1, 2]) {
      const fake = new FakeFiles();
      fake.message('person', Array.from({ length: count }, (_, i) => fake.part(fake.file(`${i}.pdf`, { ask: true }))));
      await run(fake, at, async (page) => {
        const ask = page.getByTestId('file-origin');
        await ask.waitFor();
        expect(await ask.innerText()).toContain(TEXT.en[count - 1]);
        await page.route(/\/api\/me$/, async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, json: { ...((await res.json()) as object), language: 'uk' } });
        });
        await page.reload();
        await ask.waitFor();
        await expect.poll(() => ask.innerText()).toContain(TEXT.uk[count - 1]);
        expect(fake.last('POST', '/origin')).toBeUndefined();
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      }, { viewport: { width: 390, height: 844 } });
    }
  });

  it('в чате уведомлений скрепки нет; удалённый файл в ленте без ссылки', async () => {
    const fake = new FakeFiles();
    const gone = fake.file('старый.pdf', { deleted: true });
    fake.message('person', [fake.part(gone)]);
    await run(fake, at, async (page) => {
      await page.getByTestId('chat-attach').waitFor();
      expect(await state(page, 'chat-message-file')).toBe('gone');
      expect(await page.getByTestId('chat-message-file').getByRole('link').count()).toBe(0);
      fake.system = 'notifications';
      await page.reload();
      await page.getByTestId('chat-page').waitFor();
      expect(await page.getByTestId('chat-attach').count()).toBe(0);
    });
  });

  it('чужой чат, писать нельзя (canSend: false): читается, вместо поля, скрепки и выбора модели — «только чтение»', { timeout: 15_000 }, async () => {
    const fake = new FakeFiles();
    fake.canSend = false;
    fake.message('person', [{ type: 'text', text: 'Чужой вопрос' }]);
    await run(fake, at, async (page) => {
      expect(await page.getByTestId('chat-read-only').innerText()).toContain('Read only');
      expect(await page.getByTestId('chat-history').innerText()).toMatch(/Chat author\s+Чужой вопрос/);
      for (const id of ['chat-input', 'chat-send', 'chat-attach', 'chat-model-change']) expect(await page.getByTestId(id).count()).toBe(0);
      fake.canSend = true;
      await page.reload();
      await page.getByTestId('chat-input').waitFor();
      expect(await page.getByTestId('chat-read-only').count()).toBe(0);
    });
  });
});

describe('страница файла', () => {
  it('открыть, скачать, удалить с подтверждением; отказ виден', async () => {
    const fake = new FakeFiles();
    const f = fake.file('Договор.pdf');
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await page.getByTestId('thing-page').waitFor();
      expect(await page.getByTestId('thing-title').innerText()).toBe('Договор.pdf');
      expect(await page.getByTestId('thing-meta').innerText()).toContain('2 KB');
      expect(await page.getByTestId('file-open').getAttribute('href')).toBe(`/api/files/${f.id}/content?view=1`);
      const download = page.waitForEvent('download');
      await page.getByTestId('file-download').click();
      expect((await download).suggestedFilename()).not.toBe('');
      await page.getByTestId('file-delete').click();
      await page.getByTestId('file-delete-cancel').click();
      fake.fail.remove = { status: 403, body: { error: 'forbidden' } };
      await page.getByTestId('file-delete').click();
      await page.getByTestId('file-delete-confirm').click();
      await expect.poll(() => page.getByTestId('thing-error').getAttribute('data-error')).toBe('forbidden');
      await page.getByTestId('file-delete').click();
      await page.getByTestId('file-delete-confirm').click();
      await page.waitForURL(`${base}/home`);
      expect(f.deleted).toBe(true);
    });
  });

  it('чужой файл: удалить нельзя; что браузер не показывает — только скачать; блока доступов без права нет', async () => {
    const fake = new FakeFiles();
    fake.grants = null;
    const f = fake.file('page.html', { mime: 'text/html', authorId: 'p-other' });
    await run(
      fake,
      `/home/things/${f.id}`,
      async (page) => {
        await page.getByTestId('file-download').waitFor();
        expect(await page.getByTestId('file-open').count()).toBe(0);
        expect(await page.getByTestId('file-delete').count()).toBe(0);
        expect(await page.getByTestId('thing-access').count()).toBe(0);
        expect(await page.getByTestId('thing-error').count()).toBe(0);
        expect(await page.getByTestId('thing-meta').innerText()).toContain('added by someone else');
        fake.author = 'olga@example.com';
        await page.reload();
        await expect.poll(() => page.getByTestId('thing-meta').innerText()).toContain('added by olga@example.com');
      },
      {},
      'employee:p-anna',
    );
  });

  it('кому дан доступ: забрать; роль с правом забирает только выданное по запросу (Т11.34, Т11.35)', async () => {
    const fake = new FakeFiles();
    const f = fake.file('a.pdf', { authorId: 'p-other' });
    fake.grants = [
      { person: ANNA, grantedAt: AT, grantedBy: BOSS, byRequest: true },
      { person: { id: 'p-bob', email: 'bob@example.com' }, grantedAt: AT, grantedBy: null, byRequest: false },
    ];
    await run(
      fake,
      `/home/things/${f.id}`,
      async (page) => {
        const person = (id: string) => page.locator(`[data-testid="thing-access-person"][data-id="${id}"]`);
        await person('p-anna').waitFor();
        expect(await person('p-bob').getByTestId('thing-access-revoke').count()).toBe(0);
        fake.fail.revoke = { status: 503, body: { error: 'unavailable' } };
        await person('p-anna').getByTestId('thing-access-revoke').click();
        await expect.poll(() => page.getByTestId('thing-error').getAttribute('data-error')).toBe('failed');
        await person('p-anna').getByTestId('thing-access-revoke').click();
        await expect.poll(() => person('p-anna').count()).toBe(0);
      },
      {},
      'employee:p-hr',
    );
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await page.getByTestId('thing-access-revoke').click();
      await page.getByTestId('thing-access-empty').waitFor();
    });
  });
});

describe('«Поделиться» файлом (5.26, Т16.64, Т16.65)', () => {
  const share = async (page: Page, email = ANNA.email): Promise<void> => {
    await page.getByTestId('thing-share').click();
    await page.getByTestId('chat-share-email').fill(email);
    await page.getByTestId('chat-share-submit').click();
  };
  const meta = (page: Page): Promise<string> => page.getByTestId('thing-meta').innerText();

  it('обычный свой файл: доступ сразу, без предупреждения; коллега в списке; снял — предложения вернуть «личное» нет', async () => {
    const fake = new FakeFiles();
    const f = fake.file('a.pdf');
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await page.getByTestId('thing-share').waitFor();
      expect(await meta(page)).not.toContain('personal');
      await share(page, 'nobody@example.com');
      await expect.poll(() => page.getByTestId('chat-share-error').getAttribute('data-error')).toBe('unknown-person');
      await page.getByTestId('chat-share-email').fill(ANNA.email);
      await page.getByTestId('chat-share-submit').click();
      await page.getByTestId('chat-share-person').waitFor();
      expect(await page.getByTestId('chat-open-warning').count()).toBe(0);
      expect(await page.getByTestId('chat-share-dialog').innerText()).toContain('Neither the chat nor the answer opens');
      await page.getByTestId('chat-share-close').click();
      await page.getByTestId('thing-access-revoke').click();
      await page.getByTestId('thing-access-empty').waitFor();
      expect((await page.getByTestId('chat-offer-personal').count()) + (await page.getByTestId('thing-make-personal').count())).toBe(0);
    });
  });

  it('личный: в предупреждении коллега и Мастер, отказ ничего не открывает; подтвердил — отметки «личный» нет', async () => {
    const fake = new FakeFiles();
    const f = fake.file('a.pdf', { personal: true });
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await expect.poll(() => meta(page)).toContain('personal, only you can open it');
      await share(page);
      const warning = page.getByTestId('chat-open-warning');
      await warning.waitFor();
      expect(await warning.innerText()).toContain('The file will no longer be personal');
      expect(await page.getByTestId('chat-open-seen').innerText()).toMatch(/the Master[\s\S]*anna@example\.com/);
      expect(await warning.innerText()).not.toMatch(/chat|undefined|NaN/i);
      expect(await page.getByTestId('chat-open-counts').count()).toBe(0);
      await page.getByTestId('chat-open-cancel').click();
      expect([f.personal, fake.grants]).toEqual([true, []]);
      await page.getByTestId('chat-share-submit').click();
      await warning.waitFor();
      // Пока читал, круг сменился: подтверждается только показанное.
      fake.named = [ANNA, { id: 'p-bob', email: 'bob@example.com' }];
      await page.getByTestId('chat-open-confirm').click();
      await page.getByTestId('chat-open-changed').waitFor();
      expect(f.personal).toBe(true);
      await page.getByTestId('chat-open-confirm').click();
      await page.getByTestId('chat-share-person').waitFor();
      await page.getByTestId('chat-share-close').click();
      expect(await meta(page)).not.toContain('personal');
      await page.getByTestId('thing-access-person').waitFor();
    });
  });

  it('доступ забран у последнего: предложение вернуть «личное»; отказался — вернуть можно и потом, после перезагрузки (Т05.31)', async () => {
    const fake = new FakeFiles();
    const f = fake.file('a.pdf', { shared: true });
    fake.grants = [{ person: ANNA, grantedAt: AT, grantedBy: BOSS, byRequest: false }];
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await page.getByTestId('thing-access-revoke').click();
      const offer = page.getByTestId('chat-offer-personal');
      await offer.waitFor();
      expect(await offer.innerText()).toContain('the Master still sees the file');
      await page.getByTestId('chat-offer-personal-no').click();
      expect(f.personal).toBeUndefined();
      await page.reload();
      await page.getByTestId('thing-make-personal').click();
      await expect.poll(() => meta(page)).toContain('personal, only you can open it');
      expect(fake.last('PATCH', f.id)?.body).toEqual({ visibility: 'personal' });
      expect(await page.getByTestId('thing-make-personal').count()).toBe(0);
    });
  });

  it('«Показати назву всім»: сказано до отметки, отказ ничего не меняет; подтвердил — строка есть и после перезагрузки; вернул «личное» — её нет (Т16.69)', async () => {
    const fake = new FakeFiles();
    const f = fake.file('a.pdf', { personal: true });
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await page.getByTestId('thing-show-title').click();
      const dialog = page.getByTestId('file-title-dialog');
      await dialog.waitFor();
      expect(await dialog.innerText()).toContain('Everyone will see the name of the file');
      expect(await page.getByTestId('file-title-readers').innerText()).toBe('Only you can open the file.');
      expect(fake.last('PATCH', f.id)?.body).toEqual({ visibility: 'public' });
      await page.getByTestId('file-title-cancel').click();
      await expect.poll(() => dialog.count()).toBe(0);
      expect(f.named).toBeUndefined();
      await page.getByTestId('thing-show-title').click();
      await page.getByTestId('file-title-confirm').click();
      await page.getByTestId('thing-title-shown').waitFor();
      expect(fake.last('PATCH', f.id)?.body).toEqual({ visibility: 'public', confirm: 't-false' });
      await page.reload();
      await page.getByTestId('thing-title-shown').waitFor();
      // Открывает по-прежнему только он; повторно отметить нечего.
      expect(await meta(page)).toContain('personal, only you can open it');
      expect(await page.getByTestId('thing-show-title').count()).toBe(0);
      expect(await page.locator('#thing-make-personal-hint').innerText()).toBe('Only you will see the name again.');
      await page.getByTestId('thing-make-personal').click();
      await page.getByTestId('thing-show-title').waitFor();
      expect(await page.getByTestId('thing-title-shown').count()).toBe(0);
    });
  });

  it('файлом делились: в предупреждении о названии Мастер и названные; пока читал, круг сменился — подтверждается новое (Т16.69)', async () => {
    const fake = new FakeFiles();
    const f = fake.file('a.pdf', { personal: true });
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await page.getByTestId('thing-show-title').click();
      await page.getByTestId('file-title-dialog').waitFor();
      // Поделился в другой вкладке.
      Object.assign(f, { personal: undefined, shared: true });
      await page.getByTestId('file-title-confirm').click();
      await page.getByTestId('file-title-changed').waitFor();
      expect(f.named).toBeUndefined();
      expect(await page.getByTestId('file-title-readers').innerText()).toContain('the Master and the people you gave access to');
      await page.getByTestId('file-title-confirm').click();
      await page.getByTestId('thing-title-shown').waitFor();
      expect(await page.locator('#thing-make-personal-hint').innerText()).toContain('lose it until you share again');
    });
  });

  it('название уже открыто всем: «Поделиться» спрашивает о файле, истории чата в окне нет, подтвердить можно сразу (Т16.69)', async () => {
    const fake = new FakeFiles();
    const f = fake.file('a.pdf', { personal: true, named: true });
    await run(fake, `/home/things/${f.id}`, async (page) => {
      await share(page);
      await page.getByTestId('chat-open-warning').waitFor();
      expect(await page.getByTestId('chat-open-history').count()).toBe(0);
      expect(await page.getByTestId('chat-open-warning').innerText()).toContain('The others will see only the name of the file.');
      await page.getByTestId('chat-open-confirm').click();
      await page.getByTestId('chat-share-person').waitFor();
      expect(f.shared).toBe(true);
    });
  });

  it('просьба о доступе к такому файлу: «Дать доступ» предупреждает о Мастере; отказ оставляет просьбу; ответили в другой вкладке — видно кто (Т16.69)', async () => {
    const fake = new FakeFiles();
    fake.system = 'notifications';
    const f = fake.file('a.pdf', { personal: true, named: true });
    const thing = { id: f.id, kind: 'file', title: f.name };
    fake.request = { id: 'r-1', thing, requester: ANNA, state: 'open', createdAt: AT, decidedAt: null, decidedBy: null };
    fake.message('system', [], { event: { code: 'access.requested', params: { requestId: 'r-1', thing, person: ANNA } } });
    await run(fake, at, async (page) => {
      const card = page.getByTestId('access-request');
      await page.getByTestId('access-grant').click();
      const dialog = page.getByTestId('access-grant-dialog');
      await dialog.waitFor();
      expect(await page.getByTestId('chat-open-seen').innerText()).toMatch(/the Master[\s\S]*anna@example\.com/);
      await page.getByTestId('chat-open-cancel').click();
      expect([await dialog.count(), await card.getAttribute('data-state'), f.personal]).toEqual([0, 'open', true]);
      await page.getByTestId('access-grant').click();
      await page.getByTestId('chat-open-confirm').click();
      await expect.poll(() => card.getAttribute('data-state')).toBe('granted');
      expect(fake.last('POST', '/grant')?.body).toEqual({ confirm: 'c-1' });
      expect([await dialog.count(), f.shared]).toEqual([0, true]);

      Object.assign(f, { personal: true, shared: undefined });
      const open: AccessRequest = { id: 'r-1', thing, requester: ANNA, state: 'open', createdAt: AT, decidedAt: null, decidedBy: null };
      fake.request = open;
      await page.reload();
      await page.getByTestId('access-grant').click();
      await dialog.waitFor();
      fake.fail.answer = { status: 409, body: { error: 'already-decided', request: { ...open, state: 'denied', decidedAt: AT, decidedBy: BOSS } } };
      await page.getByTestId('chat-open-confirm').click();
      await expect.poll(() => card.getAttribute('data-state')).toBe('denied');
      expect(await dialog.count()).toBe(0);
    });
  });

  it('кнопки нет: чужой файл, ещё не отвечено «личное или рабочее», файл не прошёл', async () => {
    const fake = new FakeFiles();
    const files = [fake.file('a.pdf', { authorId: 'p-other' }), fake.file('b.pdf', { ask: true }), fake.file('c.pdf', { state: 'failed' })];
    for (const f of files)
      await run(fake, `/home/things/${f.id}`, async (page) => {
        await page.getByTestId('thing-access').waitFor();
        expect((await page.getByTestId('thing-share').count()) + (await page.getByTestId('thing-show-title').count())).toBe(0);
      });
  });
});

describe('нет доступа и запрос', () => {
  const T = 'd0000000-0000-4000-8000-000000000001';

  it('закрытая вещь: имя, «Попросить доступ», отправлено — и после перезагрузки; доступ дали — вещь открылась', async () => {
    const fake = new FakeFiles();
    fake.closed[T] = { title: 'Отчёт за год', kind: 'file' };
    await run(
      fake,
      `/home/things/${T}`,
      async (page) => {
        await page.getByTestId('no-access').waitFor();
        expect(await page.getByTestId('no-access').getAttribute('data-named')).toBe('true');
        expect(await page.getByTestId('no-access').innerText()).toContain('Отчёт за год');
        fake.fail.ask = { status: 409, body: { error: 'recently-denied', retryAt: '2026-12-23T10:00:00.000Z' } };
        await page.getByTestId('access-ask').click();
        await expect.poll(() => page.getByTestId('access-ask-error').getAttribute('data-error')).toBe('recently-denied');
        expect(await page.getByTestId('access-ask-error').innerText()).toContain('23');
        await page.getByTestId('access-ask').click();
        await page.getByTestId('access-asked').waitFor();
        await page.reload();
        await page.getByTestId('access-asked').waitFor();
        expect(await page.getByTestId('access-ask').count()).toBe(0);
        fake.closed = {};
        fake.file('Отчёт за год', { id: T });
        fake.counters = { answers: 0, system: 1 };
        // Счётчики перечитываются при возвращении на вкладку.
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.getByTestId('thing-page').waitFor();
      },
      {},
      'employee:p-anna',
    );
  });

  it('скрытая и несуществующая — одинаково: без имени и без кнопки', async () => {
    const fake = new FakeFiles();
    fake.closed[T] = null;
    await run(fake, `/home/things/${T}`, async (page) => {
      const card = page.getByTestId('no-access');
      await card.waitFor();
      const hidden = await card.innerHTML();
      expect(await card.getAttribute('data-named')).toBe('false');
      expect(await page.getByTestId('access-ask').count()).toBe(0);
      await page.goto(`${base}/home/things/nothing`);
      await card.waitFor();
      expect(await card.innerHTML()).toBe(hidden);
    });
  });

  it('закрытый чат по ссылке — «нет доступа» с запросом; которого нет — «не найдено»; сбой страницы вещи — повтор', async () => {
    const fake = new FakeFiles();
    fake.chatClosed = true;
    fake.closed[CHAT] = { title: 'Планы', kind: 'chat' };
    await run(fake, at, async (page) => {
      await page.getByTestId('access-ask').click();
      await page.getByTestId('access-asked').waitFor();
      fake.closed = {};
      await page.reload();
      await page.getByTestId('chat-not-found').waitFor();
      const f = fake.file('a.pdf');
      fake.fail.thing = { status: 503, body: { error: 'unavailable' } };
      await page.goto(`${base}/home/things/${f.id}`);
      expect(await page.getByTestId('thing-error').getAttribute('data-error')).toBe('failed');
      fake.fail.thing = undefined;
      await page.getByRole('main').getByRole('button', { name: 'Try again' }).click();
      await page.getByTestId('thing-page').waitFor();
    });
  });

  it('запрос в чате уведомлений: ответить; ответил другой — кто именно; права больше нет — кнопок нет (Т11.29–Т11.32)', async () => {
    const fake = new FakeFiles();
    fake.system = 'notifications';
    const thing = { id: T, kind: 'file', title: 'Отчёт' };
    fake.request = { id: 'r-1', thing, requester: ANNA, state: 'open', createdAt: AT, decidedAt: null, decidedBy: null };
    fake.message('system', [], { event: { code: 'access.requested', params: { requestId: 'r-1', thing, person: ANNA } } });
    await run(fake, at, async (page) => {
      const card = page.getByTestId('access-request');
      await page.getByTestId('access-grant').waitFor();
      expect(await card.getAttribute('data-state')).toBe('open');
      expect(await card.innerText()).toContain('anna@example.com');
      fake.fail.answer = { status: 503, body: { error: 'unavailable' } };
      await page.getByTestId('access-grant').click();
      await expect.poll(() => page.getByTestId('access-request-error').getAttribute('data-error')).toBe('failed');
      fake.fail.answer = { status: 409, body: { error: 'already-decided', request: { ...fake.request, state: 'denied', decidedAt: AT, decidedBy: { id: 'x', email: 'other@example.com' } } } };
      await page.getByTestId('access-grant').click();
      await expect.poll(() => card.getAttribute('data-state')).toBe('denied');
      expect(await page.getByTestId('access-decided-by').innerText()).toContain('other@example.com');
      expect(await page.getByTestId('access-deny').count()).toBe(0);

      await page.reload();
      await page.getByTestId('access-grant').click();
      await expect.poll(() => card.getAttribute('data-state')).toBe('granted');
      expect(await page.getByTestId('access-open-thing').getAttribute('href')).toBe(`/home/things/${T}`);

      fake.request = null;
      await page.reload();
      await expect.poll(() => page.getByTestId('access-request-error').getAttribute('data-error')).toBe('not-found');
      expect(await page.getByTestId('access-grant').count()).toBe(0);
    });
  });

  it('просившему: выдан — ссылка на вещь, чат — в чат; отказ — без ссылки (Т11.33)', async () => {
    const fake = new FakeFiles();
    fake.system = 'notifications';
    fake.message('system', [], { event: { code: 'access.granted', params: { requestId: 'r-1', thing: { id: T, kind: 'chat', title: 'Планы' }, by: BOSS } } });
    fake.message('system', [], { event: { code: 'access.denied', params: { requestId: 'r-2', thing: { id: T, kind: 'file', title: 'Отчёт' }, by: BOSS } } });
    await run(fake, at, async (page) => {
      const card = (s: string) => page.locator(`[data-testid="access-request"][data-state="${s}"]`);
      await card('granted').waitFor();
      expect(await card('granted').getByTestId('access-open-thing').getAttribute('href')).toBe(`/cabinet/comp/chats/${T}`);
      expect(await card('denied').innerText()).toContain('master@example.com');
      expect(await card('denied').getByRole('link').count()).toBe(0);
    });
  });
});

describe('широкий экран 1280×800', () => {
  it('десять файлов: «Отправить» остаётся в окне', async () => {
    const wide = { viewport: { width: 1280, height: 800 } };
    await run(new FakeFiles(), at, async (page) => {
      await pick(page, ...Array.from({ length: 10 }, (_, i) => txt(`${i}.txt`)));
      await expect.poll(() => page.locator('[data-testid="chat-attachment"][data-state="ready"]').count()).toBe(10);
      const send = await page.getByTestId('chat-send').boundingBox();
      expect((send?.y ?? 0) + (send?.height ?? 0)).toBeLessThanOrEqual(800);
      expect((await page.getByTestId('chat-history').boundingBox())?.height).toBeGreaterThan(100);
    }, wide);
  });
});

describe('телефон 390×844, UK', () => {
  it('поле с тремя файлами выше нижней полосы; страница вещи и «нет доступа» без боковой прокрутки', async () => {
    const fake = new FakeFiles();
    const long = `${'дуже-довга-назва-'.repeat(8)}.pdf`;
    const f = fake.file(long);
    fake.closed['d0000000-0000-4000-8000-000000000001'] = { title: long, kind: 'file' };
    fake.grants = [{ person: ANNA, grantedAt: AT, grantedBy: BOSS, byRequest: true }];
    const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
    await run(
      fake,
      at,
      async (page) => {
        const overflow = (): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        await page.route(/\/api\/me$/, async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, json: { ...((await res.json()) as object), language: 'uk' } });
        });
        await page.reload();
        await pick(page, txt('а.txt'), txt(long), txt('в.txt'));
        await expect.poll(() => page.locator('[data-testid="chat-attachment"][data-state="ready"]').count()).toBe(3);
        const bar = await page.getByTestId('mobile-nav').boundingBox();
        const send = await page.getByTestId('chat-send').boundingBox();
        expect((send?.y ?? 0) + (send?.height ?? 0)).toBeLessThanOrEqual(bar?.y ?? 0);
        expect((await page.getByTestId('chat-attachment').first().boundingBox())?.y).toBeGreaterThan(0);
        expect(await overflow()).toBeLessThanOrEqual(1);
        await page.goto(`${base}/home/things/${f.id}`);
        await page.getByTestId('thing-access-person').waitFor();
        expect(await overflow()).toBeLessThanOrEqual(1);
        await page.goto(`${base}/home/things/d0000000-0000-4000-8000-000000000001`);
        await page.getByTestId('access-ask').waitFor();
        expect(await overflow()).toBeLessThanOrEqual(1);
      },
      phone,
    );
  });
});
