// Помощники приёмочных тестов этапа 3 (карточка 3.0, #182): код личного, подключение заглушки модели, чат.
// Договор адресов и идентификаторов — #181, комментарий 7904676096.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, Locator, Page } from '@playwright/test';
import { expect, test } from '../../../support/test';
import { browserFetch, type BrowserResponse } from '../../stage1/support/browser-api';
import { stateDir, withLock } from '../../stage1/support/install';
import { masterPage } from '../../stage1/support/people';
import { CABINET_COMP } from '../../stage1/support/paths';
import { JOBS_API } from '../../stage2/support/paths';
import { PERSONAL_KEY_API, PERSONAL_KEY_OPEN_API } from '../../stage2/support/paths';
import { CHATS_API, LLM_CONNECTIONS_API, SETTINGS_MODELS, chatMessagesApi, llmDefaultModelApi, messageUpdatesApi } from './paths';
import type { LlmStub } from './llm-stub';

export const json = (body: unknown) => ({ contentType: 'application/json', body: JSON.stringify(body) });

export const parse = <T>(res: BrowserResponse): T => {
  try {
    return JSON.parse(res.text) as T;
  } catch {
    throw new Error(`ответ не JSON (${res.status}): ${res.text.slice(0, 200)}`);
  }
};

/** Список из ответа: { connections | chats | messages | models | agents: [...] }. */
export function listOf<T>(res: BrowserResponse): T[] {
  const body = parse<unknown>(res);
  if (Array.isArray(body)) return body as T[];
  for (const k of ['connections', 'chats', 'messages', 'models', 'agents']) {
    const v = (body as Record<string, unknown>)[k];
    if (Array.isArray(v)) return v as T[];
  }
  throw new Error(`в ответе нет списка: ${res.text.slice(0, 200)}`);
}

const PERSONAL_CODE = () => join(stateDir(), 'personal-code.json');

/**
 * Код личного установки прогона (карточка 2.4): без него личные чаты и ключи моделей не работают (план этапа 3, #181).
 * Создаёт его Мастер один раз на установку; код хранится в каталоге прогона. Хранилище заперто — открывает этим кодом.
 */
export async function ensurePersonalKey(browser: Browser): Promise<void> {
  await withLock('personal-key', async () => {
    const master = await masterPage(browser);
    try {
      const page = master.page;
      const state = parse<{ state?: string }>(await browserFetch(page, PERSONAL_KEY_API)).state;
      if (state === 'absent') {
        const created = await browserFetch(page, PERSONAL_KEY_API, { method: 'POST', ...json({}) });
        expect(created.status, `Мастер не создал код личного (${created.text.slice(0, 200)})`).toBe(201);
        writeFileSync(PERSONAL_CODE(), JSON.stringify({ code: parse<{ code: string }>(created).code }), { mode: 0o600 });
      } else if (state === 'closed') {
        expect(existsSync(PERSONAL_CODE()), 'хранилище заперто, а кода личного этого прогона нет').toBe(true);
        const { code } = JSON.parse(readFileSync(PERSONAL_CODE(), 'utf8')) as { code: string };
        const opened = await browserFetch(page, PERSONAL_KEY_OPEN_API, { method: 'POST', ...json({ code }) });
        expect(opened.status, `код личного прогона не открыл хранилище (${opened.text.slice(0, 200)})`).toBe(200);
      } else {
        expect(state, `код личного в неожиданном состоянии «${state}»`).toBe('open');
      }
    } finally {
      await master.context.close();
    }
  });
}

export type Connection = { id: string; provider?: string; name?: string; baseUrl?: string | null; keyLast4?: string; defaultModel?: string | null; role?: 'main' | 'secondary' | null };

/** Ключ для заглушки: любой, кроме BAD_KEY_PREFIX…; последние 4 знака случайны, чтобы их было видно. */
export function stubKey(): string {
  return `sk-stub-ok-${Math.random().toString(36).slice(2, 10)}${Math.floor(1000 + Math.random() * 9000)}`;
}

/** Подключения своего человека по адресу сервера: { connections, store }. */
export async function listConnections(page: Page): Promise<Connection[]> {
  const res = await browserFetch(page, LLM_CONNECTIONS_API);
  expect(res.status, `список подключений не открылся (${res.text.slice(0, 200)})`).toBe(200);
  return listOf<Connection>(res);
}

/** Удалить все свои подключения: тесты одного файла идут по порядку и начинают с чистого листа. */
export async function clearConnections(page: Page): Promise<void> {
  for (const c of await listConnections(page)) {
    const res = await browserFetch(page, `${LLM_CONNECTIONS_API}/${c.id}`, { method: 'DELETE' });
    expect(res.status, `подключение ${c.id} не удалилось (${res.text.slice(0, 200)})`).toBe(204);
  }
}

/** Добавить подключение к заглушке как «совместимый с OpenAI» по адресу сервера; ответ как есть. */
export function addConnection(page: Page, stub: LlmStub, key: string, name = `заглушка ${stub.port}`): Promise<BrowserResponse> {
  return browserFetch(page, LLM_CONNECTIONS_API, { method: 'POST', ...json({ provider: 'openai-compatible', name, baseUrl: stub.baseUrl, key }) });
}

/** Подключение из ответа на добавление: { connection: {...} }. */
export const connectionOf = (res: BrowserResponse): Connection => parse<{ connection: Connection }>(res).connection;

/** Добавить подключение к заглушке и сделать модель model умолчанием подключения; вернуть подключение. */
export async function connectStub(page: Page, stub: LlmStub, model: string): Promise<Connection> {
  const res = await addConnection(page, stub, stubKey());
  expect(res.status, `подключение к заглушке не добавилось (${res.text.slice(0, 300)})`).toBe(201);
  const conn = connectionOf(res);
  const set = await browserFetch(page, llmDefaultModelApi(conn.id), { method: 'PUT', ...json({ model }) });
  expect(set.status, `модель ${model} не стала умолчанием подключения (${set.text.slice(0, 200)})`).toBe(200);
  return conn;
}

export type Message = {
  id: string;
  seq?: number;
  role: string;
  status?: string;
  errorReason?: string | null;
  /** Ответ оборван поставщиком: пределом длины или фильтром; иначе null (3.24). */
  cut?: 'length' | 'filter' | null;
  /** Лимит на момент отказа — только у limit-reached (3.24). */
  limit?: Record<string, unknown> | null;
  text?: string;
  parts?: { type: string; text?: string }[];
};

/** Текст сообщения: текстовые части формата Системы (карточка 3.1) по порядку. */
export const textOf = (m: Message): string => m.text ?? (m.parts ?? []).filter((p) => p.type === 'text').map((p) => p.text ?? '').join('');

/** Новый чат по адресу сервера → id. */
export async function createChatApi(page: Page): Promise<string> {
  const res = await browserFetch(page, CHATS_API, { method: 'POST', ...json({}) });
  expect(res.status, `чат не создан (${res.text.slice(0, 200)})`).toBe(201);
  return parse<{ chat: { id: string } }>(res).chat.id;
}

/** Новый чат ставит в очередь пересказ прежних чатов человека (3.25): дождаться, пока эти задания кончатся. master —
 *  страница Мастера: список заданий открыт только ему. */
export async function previousSummariesDone(master: Page): Promise<void> {
  await master.waitForTimeout(300); // задание ставится сразу после ответа на создание чата
  await expect
    .poll(
      async () => {
        const res = await browserFetch(master, JOBS_API);
        expect(res.status, 'список заданий не читается').toBe(200);
        return parse<{ items: Array<{ name: string; state: string }> }>(res).items.filter((j) => j.name === 'chats.summaries' && ['created', 'retry', 'active'].includes(j.state)).length;
      },
      { message: 'пересказ прежних чатов не закончился', timeout: 60_000 },
    )
    .toBe(0);
}

/** Новый чат, за которым уже не идёт фоновый пересказ прежних. */
export async function createQuietChat(master: Page): Promise<string> {
  const chatId = await createChatApi(master);
  await previousSummariesDone(master);
  return chatId;
}

/** Пересказать всё, что осталось от прежних тестов: дальше новый чат фоновых запросов к модели не вызывает, и расход и
 *  «Стоп» считаются только за сам тест. Нужно подключение к stub. true — пересказы были, расход подключения уже не ноль. */
export async function drainPreviousChats(master: Page, stub: LlmStub): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    const asked = stub.summaries().length;
    await createQuietChat(master);
    if (stub.summaries().length === asked) return i > 0;
  }
  throw new Error('пересказ прежних чатов не кончается за 20 новых чатов');
}

/** Отправить сообщение по адресу сервера: ответ сразу (202), ответ агента идёт на сервере. */
export function sendApi(page: Page, chatId: string, text: string): Promise<BrowserResponse> {
  return browserFetch(page, chatMessagesApi(chatId), { method: 'POST', ...json({ text }) });
}

export type Sent = { person: { id: string }; agent: { id: string; status?: string } };

/** Отправить по адресу сервера с учётом предела продукта — 30 отправок в минуту на человека (#186). В тестах предел
 *  не ослабляется: на 429 ждём окно (65 с; заголовок Retry-After запрос из страницы не отдаёт), продлив тест на это
 *  ожидание, и шлём снова. Ответ как есть: 202 или отказ, который проверяет тест. */
export async function sendWithinLimit(page: Page, chatId: string, text: string): Promise<BrowserResponse> {
  let res = await sendApi(page, chatId, text);
  for (let i = 0; i < 2 && res.status === 429; i++) {
    test.info().setTimeout(test.info().timeout + 70_000);
    await page.waitForTimeout(65_000);
    res = await sendApi(page, chatId, text);
  }
  return res;
}

/** Отправить и дождаться конца ответа агента (запросы «что нового», позиция непрозрачна); вернуть итог. */
export async function sendAndWait(page: Page, chatId: string, text: string, timeoutMs = 30_000): Promise<{ text: string; status: string }> {
  const res = await sendWithinLimit(page, chatId, text);
  expect(res.status, `сообщение не отправлено (${res.text.slice(0, 200)})`).toBe(202);
  return waitAgent(page, chatId, parse<Sent>(res).agent.id, timeoutMs);
}

/** Читать «что нового» в сообщении агента, пока ответ не закончится. */
export async function waitAgent(page: Page, chatId: string, messageId: string, timeoutMs = 30_000): Promise<{ text: string; status: string }> {
  let after = 0;
  let text = '';
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await browserFetch(page, messageUpdatesApi(chatId, messageId, after));
    expect(res.status, `«что нового» в ответе не читается (${res.text.slice(0, 200)})`).toBe(200);
    const u = parse<{ position: number; text: string; status: string; reset?: boolean }>(res);
    text = u.reset ? u.text : text + u.text;
    after = u.position;
    if (u.status !== 'streaming') return { text, status: u.status };
    if (Date.now() > deadline) throw new Error(`ответ агента не закончился за ${timeoutMs / 1000} с; пришло: «${text.slice(0, 80)}»`);
  }
}

/** Все сообщения чата по адресу сервера, от старых к новым (страницы по 200 через nextBefore). */
export async function readAllMessages(page: Page, chatId: string): Promise<Message[]> {
  const out: Message[] = [];
  let before: number | null | undefined;
  for (let i = 0; i < 100; i++) {
    const q = new URLSearchParams({ limit: '200', ...(before != null ? { before: String(before) } : {}) });
    const res = await browserFetch(page, `${chatMessagesApi(chatId)}?${q}`);
    expect(res.status, `сообщения чата не читаются (${res.text.slice(0, 200)})`).toBe(200);
    const body = parse<{ messages: Message[]; nextBefore: number | null }>(res);
    out.push(...body.messages);
    before = body.nextBefore;
    if (before === null || body.messages.length === 0) break;
  }
  return out.reverse();
}

/** Э23 → «Создать чат/агент» → Э28 «Создать» → Э24; вернуть id чата. */
export async function createChatUi(page: Page): Promise<string> {
  await page.goto(CABINET_COMP);
  await page.getByTestId('comp-new-chat').click();
  await page.getByTestId('chat-create-submit').click();
  const chat = page.getByTestId('chat-page');
  await expect(chat, 'после «Создать» не открылся чат (Э24)').toBeVisible();
  const id = await chat.getAttribute('data-chat-id');
  expect(id, 'у экрана чата нет data-chat-id').toBeTruthy();
  return id!;
}

/** Э24: написать и отправить сообщение. */
export async function sendUi(page: Page, text: string): Promise<void> {
  await page.getByTestId('chat-input').fill(text);
  await page.getByTestId('chat-send').click();
}

export const messages = (page: Page, role: 'person' | 'agent'): Locator => page.getByTestId('chat-message').and(page.locator(`[data-role="${role}"]`));

/** Э95: вкладка «Модели» в настройках кабинета (прямой адрес, #185). */
export async function openLlmTab(page: Page): Promise<void> {
  await page.goto(SETTINGS_MODELS);
  await expect(page.getByTestId('llm-connections'), 'нет вкладки «Модели» в настройках кабинета').toBeVisible();
}
