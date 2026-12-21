import type { Browser, Locator, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch, type BrowserResponse } from '../stage1/support/browser-api';
import { ensureInstalled } from '../stage1/support/install';
import { signInAsInvitedUser } from '../stage1/support/people';
import { CABINET_COMP } from '../stage1/support/paths';
import { signInAsMaster } from '../stage1/support/session';
import {
  addConnection,
  clearConnections,
  connectionOf,
  connectStub,
  createChatApi,
  createChatUi,
  ensurePersonalKey,
  json,
  listConnections,
  listOf,
  messages,
  openLlmTab,
  parse,
  readAllMessages,
  sendAndWait,
  sendApi,
  sendWithinLimit,
  sendUi,
  stubKey,
  textOf,
  waitAgent,
  type Message,
  type Sent,
} from './support/llm';
import {
  ALT_MODEL,
  BAD_KEY_PREFIX,
  ERR_KEY_PREFIX,
  FAST_MODEL,
  NO_FINISH_TEXT,
  RAW_PROVIDER_TEXT,
  SLOW_MODEL,
  fastAnswer,
  messageText,
  startLlmStub,
  type LlmStub,
  type StubFailure,
} from './support/llm-stub';
import {
  CHATS_API,
  LLM_CONNECTIONS_API,
  SETTINGS_MODELS,
  chatMessagesApi,
  chatModelApi,
  chatPage,
  chatStopApi,
  llmCheckApi,
  llmModelsApi,
  llmRoleApi,
  messageUpdatesApi,
} from './support/paths';
import { JOURNAL_API } from '../stage2/support/paths';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 3.0 (#182), план этапа 3 — #181. Строки ТЗ ревизии 542: Т01.06, Т02.01–Т02.03, Т02.28, Т02.29, Т05.01,
// Т05.03, Т05.05, Т05.24, Т08.22. Модель — заглушка поставщика (support/llm-stub.ts), подключённая как «совместимый
// с OpenAI» по частному адресу; добавить такое подключение может только человек с правом «Система» (решение тимлида
// в #184, 7904862055), поэтому ответы модели получает Мастер. Живых поставщиков и ключей нет.
// Договоры: подключения — #184 (7904653327, 7904795878); сервер чата — #186 (7904831906, принят в 7904836603):
// отправка отвечает 202, текст ответа забирается короткими запросами «что нового», позиция непрозрачна;
// вкладка «Модели» — #185 (7904791672, 7905121606; подтверждено в 7904796095, 7905133700);
// экран чата — #187 (7905121806, подтверждено в 7905133988).
//
// Подключения к моделям здесь меняет только Мастер прогона и только в этом файле: тесты файла идут по порядку в одном
// процессе, каждый начинает с удаления своих подключений Мастера и подключает свою заглушку. Приглашённый человек
// прогона подключений не получает (Т02.03 проверяет как раз человека без подключения).
// Пометки «ждём падения» — в tests/expected-fail.json: адреса сервера — «3.4» (чат) и «3.6» (основная и вторая),
// экраны — «3.3» (вкладка подключений) и «3.5» (чат). Тесты подключений 3.2 пометок не имеют: код 3.2 слит раньше
// тестов (решение тимлида в #182, 7909150235).

let stubA: LlmStub;
let stubB: LlmStub;

test.beforeAll(async () => {
  stubA = await startLlmStub();
  stubB = await startLlmStub();
});

test.afterAll(async () => {
  await stubA?.close();
  await stubB?.close();
});

const marker = (what: string) => `${what} ${Math.random().toString(36).slice(2, 10)}`;

/** Мастер прогона с открытым личным и одним подключением к заглушке с моделью model. */
async function masterWithStub(page: Page, browser: Browser, stub: LlmStub, model: string): Promise<void> {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  await connectStub(page, stub, model);
}

const agentReplies = (all: Message[]) => all.filter((m) => m.role === 'agent');

// --- Подключения: адреса сервера (3.2) ---

test('Т02.01, Т02.29: подключение по адресу сервера — ключ проверяется у поставщика, список моделей приходит сам, ключ после сохранения не возвращается', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const key = stubKey();
  const added = await addConnection(page, stubA, key, 'заглушка Т02.29');
  expect(added.status, `подключение не добавилось (${added.text.slice(0, 300)})`).toBe(201);
  expect(added.text, 'ответ на добавление содержит ключ целиком').not.toContain(key);
  const conn = connectionOf(added);
  expect(conn.keyLast4, 'в ответе нет последних 4 знаков ключа').toBe(key.slice(-4));

  const check = await browserFetch(page, llmCheckApi(conn.id), { method: 'POST', ...json({}) });
  expect(check.status, `проверка ключа не прошла (${check.text.slice(0, 200)})`).toBe(200);
  const models = await browserFetch(page, llmModelsApi(conn.id));
  expect(models.status, `список моделей подключения не открылся (${models.text.slice(0, 200)})`).toBe(200);
  const ids = listOf<{ id: string }>(models).map((m) => m.id);
  expect(ids, 'список моделей не тот, что отдаёт поставщик').toEqual(expect.arrayContaining([FAST_MODEL, SLOW_MODEL]));
  expect(stubA.calls.some((c) => c.path.endsWith('/models') && c.keyLast4 === key.slice(-4)), 'Система не спрашивала у поставщика модели с этим ключом').toBe(true);

  const list = await browserFetch(page, LLM_CONNECTIONS_API);
  expect(list.text, 'список подключений содержит ключ целиком').not.toContain(key);
  expect(listOf<{ id: string }>(list).map((c) => c.id), 'добавленного подключения нет в списке').toContain(conn.id);
  for (const r of [check, models]) expect(r.text, 'ответ проверки или списка моделей содержит ключ целиком').not.toContain(key);
});

test('Т02.01: неверный ключ — проверка подключения и список моделей отвечают «ключ неверен»', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const added = await addConnection(page, stubA, `${BAD_KEY_PREFIX}-${Math.random().toString(36).slice(2, 10)}`);
  expect(added.status, `подключение не добавилось (${added.text.slice(0, 200)})`).toBe(201);
  const conn = connectionOf(added);
  for (const [what, res] of [
    ['проверка ключа', await browserFetch(page, llmCheckApi(conn.id), { method: 'POST', ...json({}) })],
    ['список моделей', await browserFetch(page, llmModelsApi(conn.id))],
  ] as const) {
    expect(res.status, `${what} с неверным ключом не 502 (${res.text.slice(0, 200)})`).toBe(502);
    expect(parse<{ error?: string }>(res).error, `${what}: причина не «ключ неверен»`).toBe('bad-key');
  }
});

test('Т02.01: подключение к модели в частной сети добавляет только человек с правом «Система», остальным отказ', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsInvitedUser(page, browser);
  const res = await addConnection(page, stubA, stubKey());
  expect(res.status, `приглашённый без права «Система» добавил подключение к частному адресу (${res.text.slice(0, 200)})`).toBe(403);
  expect(await listConnections(page), 'у приглашённого появилось подключение').toEqual([]);
});

test('Т02.28: третье и четвёртое подключение добавляются, и все работают', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const ids: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const res = await addConnection(page, i % 2 ? stubA : stubB, stubKey(), `подключение ${i}`);
    expect(res.status, `подключение ${i} не добавилось (${res.text.slice(0, 200)})`).toBe(201);
    ids.push(connectionOf(res).id);
  }
  expect((await listConnections(page)).map((c) => c.id).sort(), 'в списке не все четыре подключения').toEqual([...ids].sort());
  for (const [i, id] of ids.entries()) {
    const check = await browserFetch(page, llmCheckApi(id), { method: 'POST', ...json({}) });
    expect(check.status, `подключение ${i + 1} не проходит проверку ключа (${check.text.slice(0, 200)})`).toBe(200);
    const models = await browserFetch(page, llmModelsApi(id));
    expect(models.status, `у подключения ${i + 1} не открылся список моделей`).toBe(200);
    expect(models.text, `у подключения ${i + 1} нет моделей поставщика`).toContain(FAST_MODEL);
  }
});

// --- Подключения: вкладка «Модели» в настройках кабинета (3.3) ---

test('Т02.01, Т02.29: во вкладке «Модели» настроек кабинета человек добавляет подключение, список моделей появляется сам, ключ после сохранения не виден', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const key = stubKey();
  const name = marker('заглушка экрана');
  await openLlmTab(page);
  await page.getByTestId('llm-add-provider').selectOption('openai-compatible');
  await page.getByTestId('llm-add-base-url').fill(stubA.baseUrl);
  await page.getByTestId('llm-add-name').fill(name);
  await page.getByTestId('llm-add-key').fill(key);
  await page.getByTestId('llm-add-save').click();

  const row = page.getByTestId('llm-connection').filter({ hasText: name });
  await expect(row, 'сохранённого подключения нет во вкладке').toBeVisible();
  await expect(row, 'у строки подключения не тот поставщик').toHaveAttribute('data-provider', 'openai-compatible');
  await expect(row.getByTestId('llm-connection-key'), 'вместо ключа не видны его последние 4 знака').toContainText(key.slice(-4));
  await expect(row.getByTestId('llm-connection-status'), 'ключ не прошёл проверку у поставщика').toHaveAttribute('data-state', 'ok', { timeout: 15_000 });
  const select = row.getByTestId('llm-connection-model-select');
  await expect(select.locator(`option[value="${FAST_MODEL}"]`), 'список моделей поставщика не появился сам').toHaveCount(1);
  await expect(select.locator(`option[value="${SLOW_MODEL}"]`)).toHaveCount(1);
  await expect(page.getByTestId('llm-add-key'), 'после сохранения ключ остался в поле').toHaveValue('');

  // Ключа целиком нет ни на экране после сохранения, ни после перезагрузки.
  expect((await page.content()).includes(key), 'ключ целиком виден на странице после сохранения').toBe(false);
  await page.reload();
  await expect(page.getByTestId('llm-connection').filter({ hasText: name }), 'подключение пропало после перезагрузки').toBeVisible();
  expect((await page.content()).includes(key), 'ключ целиком виден на странице после перезагрузки').toBe(false);
});

// Правило 3.2 «совместимый только с правом „Система“» заменено в 3.6 (#194, решение 7909152402): «совместимый» и поле
// адреса есть у всех, публичный адрес по https разрешён всем, адрес своей сети у человека без права «Система» даёт
// отказ. Экран — карточка 3.18 (#203: testid 7913419465, решение 7913428893, п. 3 и 4).
test('Т02.01: во вкладке «Модели» человек без права «Система» выбирает «совместимый» и видит поле адреса; адрес во внутренней сети отклоняется, подключение не появляется', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsInvitedUser(page, browser);
  await openLlmTab(page);
  const provider = page.getByTestId('llm-add-provider');
  for (const value of ['anthropic', 'openai', 'openai-compatible']) {
    await expect(provider.locator(`option[value="${value}"]`), `в форме нет поставщика ${value}`).toHaveCount(1);
  }
  await provider.selectOption('openai-compatible');
  await expect(page.getByTestId('llm-add-base-url'), 'при «совместимом» нет поля адреса').toBeVisible();

  const error = page.getByTestId('llm-add-error');
  // Каждая попытка — со своим именем; отказ проверяется по ответу сервера именно на эту попытку,
  // а не по блоку ошибки, который мог остаться от прошлой.
  const tryAdd = async (baseUrl: string, name: string) => {
    await page.getByTestId('llm-add-base-url').fill(baseUrl);
    await page.getByTestId('llm-add-name').fill(name);
    await page.getByTestId('llm-add-key').fill(stubKey());
    const answer = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === LLM_CONNECTIONS_API);
    await page.getByTestId('llm-add-save').click();
    const res = await answer;
    return { status: res.status(), body: (await res.json().catch(() => ({}))) as { error?: string; field?: string } };
  };

  // Имя, которое ведёт во внутреннюю сеть: сервер разрешает имя и отказывает (address-refused).
  const byName = marker('внутренняя сеть по имени');
  const first = await tryAdd(`https://localhost:${stubA.port}/v1`, byName);
  expect(first.status, 'сервер не отказал адресу во внутренней сети по имени').toBe(400);
  expect(first.body.error, 'причина отказа сервера не address-refused').toBe('address-refused');
  await expect(error, 'адрес во внутренней сети по имени не дал отказа на экране').toBeVisible();
  await expect(error, 'причина отказа на экране не address-refused').toHaveAttribute('data-error', 'address-refused');
  await expect(error, 'отказ не указывает на поле адреса').toHaveAttribute('data-field', 'baseUrl');

  // Адрес своей сети числом — только с правом «Система» (решение #184, 7904862055).
  const byNumber = marker('внутренняя сеть числом');
  const second = await tryAdd(stubA.baseUrl.replace(/^http:/, 'https:'), byNumber);
  expect(second.status >= 400 && second.status < 500, `сервер не отказал адресу своей сети числом (статус ${second.status})`).toBe(true);
  await expect(error, 'адрес своей сети числом не дал отказа на экране').toBeVisible();

  // Подключений с этими именами и адресами нет ни на экране, ни в списке.
  for (const name of [byName, byNumber]) {
    await expect(page.getByTestId('llm-connection').filter({ hasText: name }), `на экране появилось подключение «${name}»`).toHaveCount(0);
  }
  const leaked = (await listConnections(page)).filter((c) => c.name === byName || c.name === byNumber || (c.baseUrl ?? '').includes(`:${stubA.port}`));
  expect(leaked, 'у человека без права «Система» появилось подключение к внутренней сети').toEqual([]);
});

// --- Чат: адреса сервера (3.4) ---

test('Т01.06: первое сообщение агенту по адресу сервера получает ответ модели без других настроек', async ({ browser, page }) => {
  await masterWithStub(page, browser, stubA, FAST_MODEL);
  const chatId = await createChatApi(page);
  const text = marker('первое сообщение');
  const reply = await sendAndWait(page, chatId, text);
  expect(reply.status, 'ответ агента не завершён').toBe('done');
  expect(reply.text, 'ответ агента не тот, что дала модель').toBe(fastAnswer(text));
  const call = stubA.completions().at(-1);
  expect(call, 'запрос к поставщику не ушёл').toBeTruthy();
  expect(call!.model, 'запрос ушёл не к модели по умолчанию подключения').toBe(FAST_MODEL);
  expect(messageText(call!.messages.filter((m) => m.role === 'user').at(-1)?.content), 'поставщик получил не то сообщение').toBe(text);

  const all = await readAllMessages(page, chatId);
  expect(all.filter((m) => m.role === 'person').map(textOf), 'сообщения человека нет в истории').toEqual([text]);
  const saved = agentReplies(all).at(-1);
  expect(saved && textOf(saved), 'ответа агента нет в истории').toBe(fastAnswer(text));
  expect(saved!.status).toBe('done');
});

test('Т02.02: человек меняет подключение на другой адрес, и следующие ответы идут оттуда', async ({ browser, page }) => {
  await masterWithStub(page, browser, stubA, FAST_MODEL);
  const first = await createChatApi(page);
  expect((await sendAndWait(page, first, marker('к первому'))).status).toBe('done');
  const fromA = stubA.completions().length;

  await clearConnections(page);
  await connectStub(page, stubB, FAST_MODEL);
  const fromB = stubB.completions().length;
  const text = marker('ко второму');
  const chat = await createChatApi(page);
  const reply = await sendAndWait(page, chat, text);
  expect(stubB.completions().length, 'после смены адреса ответ шёл не от нового поставщика').toBe(fromB + 1);
  expect(stubA.completions().length, 'после смены адреса запрос ушёл к прежнему поставщику').toBe(fromA);
  expect(reply.text, 'ответ не от нового поставщика').toBe(fastAnswer(text));
});

test('Т05.24: «стоп» по адресу сервера обрывает запрос к поставщику, сказанное до остановки остаётся', async ({ browser, page }) => {
  test.setTimeout(90_000);
  await masterWithStub(page, browser, stubA, SLOW_MODEL);
  const chatId = await createChatApi(page);
  const before = stubA.completions().length;
  const sent = await sendApi(page, chatId, marker('долгий ответ'));
  expect(sent.status, `сообщение не отправлено (${sent.text.slice(0, 200)})`).toBe(202);
  const agentId = parse<Sent>(sent).agent.id;
  await expect.poll(() => stubA.completions().length, { message: 'запрос к поставщику не ушёл', timeout: 15_000 }).toBe(before + 1);
  const call = stubA.completions().at(-1)!;
  await page.waitForTimeout(2_000); // часть ответа успела прийти
  const stop = await browserFetch(page, chatStopApi(chatId), { method: 'POST', ...json({}) });
  expect(stop.status, `«стоп» не принят (${stop.text.slice(0, 200)})`).toBe(200);
  expect(parse<{ stopped?: boolean }>(stop).stopped, '«стоп» ответил, что ничего не шло').toBe(true);
  await expect.poll(() => call.aborted, { message: 'после «стоп» запрос к поставщику не оборван', timeout: 10_000 }).toBe(true);
  expect(call.finished, 'поставщик успел дописать ответ — остановка ничего не остановила').toBe(false);

  const result = await waitAgent(page, chatId, agentId, 10_000);
  expect(result.status, 'ответ не в состоянии «остановлено»').toBe('stopped');
  expect(result.text, 'сказанное до остановки не сохранилось').toMatch(/^слово 1 слово 2 /);
  await page.waitForTimeout(1_500);
  const saved = agentReplies(await readAllMessages(page, chatId)).at(-1)!;
  expect(saved.status, 'в истории ответ не «остановлено»').toBe('stopped');
  expect(textOf(saved), 'после «стоп» ответ в истории продолжил расти или потерял сказанное').toBe(result.text);
  const again = await browserFetch(page, chatStopApi(chatId), { method: 'POST', ...json({}) });
  expect(again.status, 'повторный «стоп» дал ошибку').toBe(200);
});

test('Т08.22: чужой личный чат не открывает ни Мастер, ни другой человек — по адресу сервера ответ как у несуществующего', async ({ browser, page }) => {
  await masterWithStub(page, browser, stubA, FAST_MODEL);
  const secret = marker('личное Мастера');
  const masterChat = await createChatApi(page);
  expect((await sendAndWait(page, masterChat, secret)).status).toBe('done');

  const ctx = await browser.newContext();
  try {
    const other = await ctx.newPage();
    await signInAsInvitedUser(other, browser);
    const ownChat = await createChatApi(other); // без подключения чат создаётся, ответа в нём нет
    const missing = '00000000-0000-4000-8000-000000000000';

    // Приглашённый — к чату Мастера; Мастер — к чату приглашённого. Ответ тот же, что у несуществующего.
    for (const [who, p, chat] of [
      ['приглашённый', other, masterChat],
      ['Мастер', page, ownChat],
    ] as const) {
      for (const [path, ghostPath] of [
        [`${CHATS_API}/${chat}`, `${CHATS_API}/${missing}`],
        [chatMessagesApi(chat), chatMessagesApi(missing)],
      ] as const) {
        const ghost = await browserFetch(p, ghostPath);
        const res = await browserFetch(p, path);
        expect(res.status, `${who}: GET ${path} чужого личного чата не 404`).toBe(404);
        expect(res.text, `${who}: ответ на чужой личный чат отличается от ответа на несуществующий`).toBe(ghost.text);
      }
      const post = await sendApi(p, chat, 'чужое сообщение');
      expect(post.status, `${who}: отправка в чужой личный чат не 404`).toBe(404);
      const stop = await browserFetch(p, chatStopApi(chat), { method: 'POST', ...json({}) });
      expect(stop.status, `${who}: «стоп» в чужом личном чате не 404`).toBe(404);
      const own = await browserFetch(p, CHATS_API);
      expect(own.text.includes(chat), `${who}: чужой личный чат есть в своём списке чатов`).toBe(false);
    }
    expect((await browserFetch(other, `${CHATS_API}/${masterChat}`)).text.includes(secret), 'приглашённый видит текст чата Мастера').toBe(false);
  } finally {
    await ctx.close();
  }
});

test('Т02.03: человек без своего подключения не получает ответа модели — причина «нет подключения»', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsInvitedUser(page, browser);
  expect(await listConnections(page), 'у приглашённого прогона есть подключение — он должен быть без него').toEqual([]);
  const calls = stubA.completions().length + stubB.completions().length;
  const chatId = await createChatApi(page);
  const res = await sendApi(page, chatId, marker('без подключения'));
  expect(res.status, `сообщение без подключения не отклонено 409 (${res.text.slice(0, 200)})`).toBe(409);
  expect(parse<{ error?: string }>(res).error, 'причина не «нет подключения»').toBe('no-connection');
  expect(stubA.completions().length + stubB.completions().length, 'запрос ушёл к чужому поставщику').toBe(calls);
  expect(await readAllMessages(page, chatId), 'без подключения в чате что-то сохранилось').toEqual([]);
});

// --- Чат: экраны компа и чата (3.5) ---

test('Т01.06, Т05.01: после входа человек открывает в компе чат с агентом, первое сообщение получает ответ', async ({ browser, page }) => {
  await masterWithStub(page, browser, stubA, FAST_MODEL);
  const chatId = await createChatUi(page);
  const text = marker('первое сообщение экрана');
  await sendUi(page, text);
  await expect(messages(page, 'person').last().getByTestId('chat-message-text'), 'своего сообщения нет в чате').toHaveText(text);
  const reply = messages(page, 'agent').last();
  await expect(reply.getByTestId('chat-message-text'), 'ответ агента не пришёл').toHaveText(fastAnswer(text), { timeout: 15_000 });
  await expect(reply, 'ответ агента не завершён').toHaveAttribute('data-status', 'done');
  await expect(reply.getByTestId('chat-message-model'), 'под ответом не видно, какая модель ответила').toContainText(FAST_MODEL);

  // Чат есть в списке компа и открывается оттуда.
  await page.goto(CABINET_COMP);
  await page.getByTestId('comp-chat').and(page.locator(`[data-id="${chatId}"]`)).click();
  await expect(page.getByTestId('chat-page'), 'чат из списка компа не открылся').toHaveAttribute('data-chat-id', chatId);
  await expect(messages(page, 'agent').last().getByTestId('chat-message-text')).toHaveText(fastAnswer(text));
});

test('Т05.24: «Стоп» на экране чата останавливает идущий ответ, сказанное до остановки остаётся', async ({ browser, page }) => {
  test.setTimeout(90_000);
  await masterWithStub(page, browser, stubA, SLOW_MODEL);
  await createChatUi(page);
  const before = stubA.completions().length;
  await sendUi(page, marker('долгий ответ экрана'));
  const reply = messages(page, 'agent').last();
  await expect(reply.getByTestId('chat-message-text'), 'ответ не идёт потоком: нет первых слов').toContainText('слово 3', { timeout: 15_000 });
  await expect(page.getByTestId('chat-send'), '«Отправить» не сменилась на «Стоп» во время ответа').toHaveCount(0);
  await page.getByTestId('chat-stop').click();
  await expect(reply, 'ответ не в состоянии «остановлено»').toHaveAttribute('data-status', 'stopped', { timeout: 10_000 });
  const call = stubA.completions()[before];
  await expect.poll(() => call?.aborted, { message: 'после «Стоп» поток к поставщику не оборван', timeout: 10_000 }).toBe(true);
  const kept = (await reply.getByTestId('chat-message-text').innerText()).trim();
  expect(kept, 'сказанное до остановки не осталось на экране').toMatch(/^слово 1 слово 2 слово 3/);
  await page.waitForTimeout(1_500);
  expect((await reply.getByTestId('chat-message-text').innerText()).trim(), 'после «Стоп» ответ продолжил расти').toBe(kept);
  await expect(page.getByTestId('chat-stop'), '«Стоп» остался после остановки').toHaveCount(0);
  await expect(page.getByTestId('chat-send'), '«Отправить» не вернулась после остановки').toBeVisible();

  await page.reload();
  const again = messages(page, 'agent').last();
  await expect(again, 'после перезагрузки ответ не «остановлено»').toHaveAttribute('data-status', 'stopped');
  await expect(again.getByTestId('chat-message-text'), 'после перезагрузки сказанное до остановки пропало').toHaveText(kept);
});

test('Т05.05, Т05.03: после перезагрузки страницы история чата на месте, длинная история листается до первого сообщения', async ({ browser, page }) => {
  test.setTimeout(300_000); // 31 отправка при пределе 30 в минуту на человека (#186)
  await masterWithStub(page, browser, stubA, FAST_MODEL);
  const chatId = await createChatUi(page);
  const first = marker('самое первое');
  await sendUi(page, first);
  await expect(messages(page, 'agent').last().getByTestId('chat-message-text')).toHaveText(fastAnswer(first), { timeout: 15_000 });
  // Длинная история: ещё 30 обменов по адресу сервера (62 сообщения — больше страницы истории в 50 по умолчанию, #186).
  const N = 30;
  let last = '';
  for (let i = 1; i <= N; i++) {
    last = `сообщение ${i} ${chatId.slice(0, 8)}`;
    const reply = await sendAndWait(page, chatId, last);
    expect(reply.status, `ответ на сообщение ${i} не завершён`).toBe('done');
  }

  await page.goto(chatPage(chatId));
  await page.reload();
  await expect(page.getByTestId('chat-page'), 'чат не открылся по адресу после перезагрузки').toHaveAttribute('data-chat-id', chatId);
  await expect(messages(page, 'agent').last().getByTestId('chat-message-text'), 'после перезагрузки нет последнего ответа').toHaveText(fastAnswer(last));

  // Листаем вверх: «раньше» (chat-history-more), пока не покажется начало чата (chat-history-start; #187, 7905121806).
  const firstMsg = messages(page, 'person').filter({ hasText: first });
  const start = page.getByTestId('chat-history-start');
  for (let i = 0; i < 30 && (await start.count()) === 0; i++) {
    await page.getByTestId('chat-history-more').click();
    await page.waitForTimeout(300);
  }
  await expect(start, 'до начала чата не долистать').toBeVisible();
  await expect(firstMsg, 'первое сообщение не долистывается').toHaveCount(1);
  await expect(messages(page, 'agent').filter({ hasText: fastAnswer(first) }), 'ответ на первое сообщение не долистывается').toHaveCount(1);
  expect(await messages(page, 'person').count(), 'после пролистывания видны не все сообщения человека').toBe(N + 1);
});

test('Т08.22: чужой личный чат не открывается на экране ни Мастеру, ни другому человеку', async ({ browser, page }) => {
  await masterWithStub(page, browser, stubA, FAST_MODEL);
  const secret = marker('личное Мастера на экране');
  const masterChat = await createChatApi(page);
  expect((await sendAndWait(page, masterChat, secret)).status).toBe('done');

  const ctx = await browser.newContext();
  try {
    const other = await ctx.newPage();
    await signInAsInvitedUser(other, browser);
    const ownChat = await createChatApi(other); // без подключения чат создаётся, сообщений в нём нет

    for (const [who, p, chat, text] of [
      ['приглашённый', other, masterChat, secret],
      ['Мастер', page, ownChat, fastAnswer(secret)],
    ] as const) {
      await p.goto(chatPage(chat));
      await expect(p.getByTestId('chat-not-found'), `${who}: по прямому адресу чужого чата нет экрана «не найдено»`).toBeVisible();
      await expect(p.getByTestId('chat-message'), `${who}: на экране видны сообщения чужого чата`).toHaveCount(0);
      expect((await p.content()).includes(text), `${who}: на странице видно чужое сообщение`).toBe(false);
      await p.goto(CABINET_COMP);
      await expect(p.getByTestId('comp-chat').and(p.locator(`[data-id="${chat}"]`)), `${who}: чужой чат в списке компа`).toHaveCount(0);
    }
  } finally {
    await ctx.close();
  }
});

test('Т02.03: человек без своего подключения видит в чате, что нужно подключить модель', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsInvitedUser(page, browser);
  await createChatUi(page);
  await sendUi(page, marker('без подключения на экране'));
  const banner = page.getByTestId('chat-no-model');
  await expect(banner, 'нет плашки «нет доступа к модели»').toBeVisible({ timeout: 15_000 });
  await expect(messages(page, 'agent').and(page.locator('[data-status="done"]')), 'человек без подключения получил ответ модели').toHaveCount(0);
  await banner.getByTestId('chat-no-model-setup').click();
  await expect.poll(() => new URL(page.url()).pathname, { message: '«настроить» не ведёт во вкладку «Модели» настроек кабинета (Э95)' }).toBe(SETTINGS_MODELS);
});

// --- Основная и вторая, модель по умолчанию у каждого подключения: адреса сервера (3.6) ---
// Договор — #194, 7908541601; решения тимлида 7909152402 (причина no-model, address-refused) и 7909158070 (запись
// журнала: role с before/after). Экран ролей — карточка 3.18, здесь не проверяется.

type Role = 'main' | 'secondary' | null;

/** Добавить n подключений к заглушке по очереди; вернуть их id в порядке добавления. */
async function addStubs(page: Page, n: number, model = FAST_MODEL): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await connectStub(page, i % 2 ? stubB : stubA, model)).id);
  return ids;
}

/** Роли подключений по id из списка подключений. */
async function rolesOf(page: Page): Promise<Record<string, Role>> {
  const out: Record<string, Role> = {};
  for (const c of await listConnections(page)) {
    expect('role' in c, `в списке подключений у ${c.id} нет поля role`).toBe(true);
    out[c.id] = c.role ?? null;
  }
  return out;
}

/** Ожидаемые роли: [id, роль]; у всех остальных — без роли. */
function rolesExpected(ids: string[], set: Array<[string, Role]>): Record<string, Role> {
  const out: Record<string, Role> = Object.fromEntries(ids.map((id) => [id, null]));
  for (const [id, r] of set) out[id] = r;
  return out;
}

function putRole(page: Page, id: string, role: unknown) {
  return browserFetch(page, llmRoleApi(id), { method: 'PUT', ...json({ role }) });
}

async function setRole(page: Page, id: string, role: Role, what: string): Promise<void> {
  const res = await putRole(page, id, role);
  expect(res.status, `${what}: смена роли не прошла (${res.text.slice(0, 200)})`).toBe(200);
  const body = parse<{ connections?: Array<{ id: string; role?: Role }> }>(res);
  expect(Array.isArray(body.connections), `${what}: в ответе на смену роли нет всего списка подключений`).toBe(true);
}

type JournalEntry = {
  id?: string;
  action?: string;
  object?: { type?: string; id?: string | null } | null;
  change?: Record<string, { before?: unknown; after?: unknown }>;
};

/** Записи журнала с действием action, видимые Мастеру. */
async function journalOf(page: Page, action: string): Promise<{ text: string; entries: JournalEntry[] }> {
  const res = await browserFetch(page, `${JOURNAL_API}?action=${encodeURIComponent(action)}&pageSize=100`);
  expect(res.status, `Мастер не читает журнал (${res.text.slice(0, 200)})`).toBe(200);
  const body = JSON.parse(res.text) as { entries?: JournalEntry[] } | JournalEntry[];
  const entries = (Array.isArray(body) ? body : (body.entries ?? [])).filter((e) => e.action === action);
  return { text: res.text, entries };
}

const ROLE_CHANGED = 'llm-connection.role-changed';

test('Т02.30: первое подключение само становится основным, следующие добавляются без роли', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const first = await addConnection(page, stubA, stubKey(), 'первое');
  expect(first.status, `первое подключение не добавилось (${first.text.slice(0, 200)})`).toBe(201);
  expect(connectionOf(first).role, 'первое подключение не стало основным само').toBe('main');
  const second = await addConnection(page, stubB, stubKey(), 'второе');
  expect(second.status, `второе подключение не добавилось (${second.text.slice(0, 200)})`).toBe(201);
  expect(connectionOf(second).role ?? null, 'второе подключение получило роль само').toBeNull();
  expect(await rolesOf(page), 'в списке подключений роли не те').toEqual(
    rolesExpected([connectionOf(first).id, connectionOf(second).id], [[connectionOf(first).id, 'main']]),
  );
});

test('Т02.30: человек отмечает основную и вторую — основная всегда одна, вторая не больше одной, основную нельзя снять', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const [a, b, c] = (await addStubs(page, 3)) as [string, string, string];
  const ids = [a, b, c];
  expect(await rolesOf(page), 'после добавления основная — не первое подключение').toEqual(rolesExpected(ids, [[a, 'main']]));

  await setRole(page, b, 'secondary', 'вторая на B');
  expect(await rolesOf(page), 'B не стала второй').toEqual(rolesExpected(ids, [[a, 'main'], [b, 'secondary']]));

  await setRole(page, c, 'secondary', 'вторая на C');
  expect(await rolesOf(page), 'новая вторая не сняла роль с прежней второй').toEqual(rolesExpected(ids, [[a, 'main'], [c, 'secondary']]));

  await setRole(page, c, 'main', 'основная на вторую C');
  expect(await rolesOf(page), 'основная и вторая не поменялись местами').toEqual(rolesExpected(ids, [[c, 'main'], [a, 'secondary']]));

  await setRole(page, b, 'main', 'основная на B без роли');
  expect(await rolesOf(page), 'прежняя основная не осталась без роли').toEqual(rolesExpected(ids, [[b, 'main'], [a, 'secondary']]));

  await setRole(page, b, 'main', 'та же роль ещё раз');
  expect(await rolesOf(page), 'повтор той же роли что-то поменял').toEqual(rolesExpected(ids, [[b, 'main'], [a, 'secondary']]));

  for (const role of [null, 'secondary'] as const) {
    const res = await putRole(page, b, role);
    expect(res.status, `снятие основной (${role}) не отклонено 409 (${res.text.slice(0, 200)})`).toBe(409);
    expect(parse<{ error?: string }>(res).error, 'причина отказа — не main-required').toBe('main-required');
  }
  expect(await rolesOf(page), 'после отказа роли поменялись').toEqual(rolesExpected(ids, [[b, 'main'], [a, 'secondary']]));

  await setRole(page, a, null, 'снять вторую');
  expect(await rolesOf(page), 'роль второй не снялась').toEqual(rolesExpected(ids, [[b, 'main']]));

  const bad = await putRole(page, a, 'third');
  expect(bad.status, `неизвестная роль не отклонена 400 (${bad.text.slice(0, 200)})`).toBe(400);
  expect(parse<{ field?: string }>(bad).field, 'в отказе на неизвестную роль нет поля role').toBe('role');

  const missing = await putRole(page, '00000000-0000-4000-8000-000000000000', 'secondary');
  expect(missing.status, `роль несуществующего подключения не 404 (${missing.text.slice(0, 200)})`).toBe(404);

  // Чужое подключение: у приглашённого его не видно, и роль ему не поменять.
  const ctx = await browser.newContext();
  try {
    const other = await ctx.newPage();
    await signInAsInvitedUser(other, browser);
    const foreign = await putRole(other, a, 'secondary');
    expect(foreign.status, `приглашённый поменял роль чужого подключения (${foreign.text.slice(0, 200)})`).toBe(404);
  } finally {
    await ctx.close();
  }
  expect(await rolesOf(page), 'попытки с ошибкой поменяли роли').toEqual(rolesExpected(ids, [[b, 'main']]));
});

test('Т02.30: удалили основную — основной становится вторая, а без второй — самое раннее из оставшихся', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const [a, b, c, d] = (await addStubs(page, 4)) as [string, string, string, string];
  await setRole(page, c, 'secondary', 'вторая на C');

  const del = async (id: string) => {
    const res = await browserFetch(page, `${LLM_CONNECTIONS_API}/${id}`, { method: 'DELETE' });
    expect(res.status, `подключение не удалилось (${res.text.slice(0, 200)})`).toBe(204);
  };
  await del(a);
  expect(await rolesOf(page), 'после удаления основной основной не стала вторая').toEqual(rolesExpected([b, c, d], [[c, 'main']]));
  await del(c);
  expect(await rolesOf(page), 'без второй основной не стало самое раннее из оставшихся').toEqual(rolesExpected([b, d], [[b, 'main']]));
});

test('Т02.21, Т02.30, Т02.31: новый чат без своего выбора отвечает основной и её моделью по умолчанию', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  await connectStub(page, stubA, FAST_MODEL);
  const b = await connectStub(page, stubB, ALT_MODEL);

  const ask = async (stub: LlmStub, other: LlmStub, model: string, what: string) => {
    const before = stub.completions().length;
    const otherBefore = other.completions().length;
    const text = marker(what);
    const reply = await sendAndWait(page, await createChatApi(page), text);
    expect(reply.status, `${what}: ответ не завершён`).toBe('done');
    expect(reply.text, `${what}: ответ не от модели`).toBe(fastAnswer(text));
    expect(stub.completions().length, `${what}: запрос не ушёл к поставщику основной`).toBe(before + 1);
    expect(other.completions().length, `${what}: запрос ушёл к поставщику не основной`).toBe(otherBefore);
    expect(stub.completions().at(-1)?.model, `${what}: запрос ушёл не к модели по умолчанию основной`).toBe(model);
  };
  await ask(stubA, stubB, FAST_MODEL, 'основная A');
  await setRole(page, b.id, 'main', 'основная на B');
  await ask(stubB, stubA, ALT_MODEL, 'основная B');
});

test('Т02.01: «совместимый с OpenAI» по имени, ведущему в частную сеть, не добавляется ни человеку, ни Мастеру — address-refused', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  const refused = (res: { status: number; text: string }, who: string) => {
    expect(res.status, `${who}: подключение к имени, ведущему в частную сеть, не отклонено 400 (${res.text.slice(0, 200)})`).toBe(400);
    const body = parse<{ error?: string; field?: string }>(res as never);
    expect(body.error, `${who}: причина не address-refused`).toBe('address-refused');
    expect(body.field, `${who}: в отказе нет поля baseUrl`).toBe('baseUrl');
  };
  const add = (p: Page) =>
    browserFetch(p, LLM_CONNECTIONS_API, {
      method: 'POST',
      ...json({ provider: 'openai-compatible', name: 'имя в частную сеть', baseUrl: `https://localhost:${stubA.port}/v1`, key: stubKey() }),
    });

  const ctx = await browser.newContext();
  try {
    const other = await ctx.newPage();
    await signInAsInvitedUser(other, browser);
    refused(await add(other), 'приглашённый');
    expect(await listConnections(other), 'у приглашённого появилось подключение').toEqual([]);
  } finally {
    await ctx.close();
  }

  await signInAsMaster(page, browser);
  await clearConnections(page);
  refused(await add(page), 'Мастер');
  expect(await listConnections(page), 'у Мастера появилось подключение').toEqual([]);
});

test('Т02.30: смена основной и второй пишется в журнал — прежняя и новая роль, причина, без ключа', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const keys = [stubKey(), stubKey(), stubKey()];
  const ids: string[] = [];
  for (const [i, key] of keys.entries()) {
    const res = await addConnection(page, i % 2 ? stubB : stubA, key, `журнал ${i + 1}`);
    expect(res.status, `подключение ${i + 1} не добавилось (${res.text.slice(0, 200)})`).toBe(201);
    ids.push(connectionOf(res).id);
  }
  const [a, b] = ids as [string, string, string];
  const seen = new Set((await journalOf(page, ROLE_CHANGED)).entries.map((e) => e.id));
  const fresh = async () => (await journalOf(page, ROLE_CHANGED)).entries.filter((e) => !seen.has(e.id));
  const roleOf = (e: JournalEntry) => e.change?.role;
  // Форма записи — настоящий вывод журнала из кода 3.6 (#194, 7911687159): change.role { before, after },
  // change.cause { after: 'person' | 'main-deleted' }, полей key и keyLast4 нет.
  const causeOf = (e: JournalEntry) => e.change?.cause?.after;

  await setRole(page, b, 'secondary', 'вторая на B');
  await setRole(page, b, 'main', 'основная на вторую B');
  let got: JournalEntry[] = [];
  await expect
    .poll(async () => (got = await fresh()).length, { message: 'в журнале нет трёх записей: B стала второй, затем B и A поменялись местами', timeout: 15_000 })
    .toBeGreaterThanOrEqual(3);
  const forB = got.filter((e) => e.object?.id === b).map(roleOf);
  const forA = got.filter((e) => e.object?.id === a).map(roleOf);
  expect(forB, 'у B нет записей «без роли → вторая» и «вторая → основная»').toEqual(
    expect.arrayContaining([{ before: null, after: 'secondary' }, { before: 'secondary', after: 'main' }]),
  );
  expect(forA, 'у A нет записи «основная → вторая» при обмене').toEqual(expect.arrayContaining([{ before: 'main', after: 'secondary' }]));
  for (const e of got) expect(causeOf(e), 'в записи смены роли человеком причина (change.cause) не person').toBe('person');
  const noKey = (e: JournalEntry) => {
    const text = JSON.stringify(e);
    for (const k of keys) expect(text.includes(k), 'в записи смены роли есть ключ').toBe(false);
    expect(Object.keys(e.change ?? {}).filter((f) => /key/i.test(f)), 'в записи смены роли есть поле ключа').toEqual([]);
  };
  got.forEach(noKey);

  for (const e of got) seen.add(e.id);
  const del = await browserFetch(page, `${LLM_CONNECTIONS_API}/${b}`, { method: 'DELETE' });
  expect(del.status, `основная не удалилась (${del.text.slice(0, 200)})`).toBe(204);
  await expect
    .poll(async () => (got = await fresh()).filter((e) => e.object?.id === a).length, { message: 'после удаления основной нет записи о новой основной', timeout: 15_000 })
    .toBeGreaterThanOrEqual(1);
  const promoted = got.find((e) => e.object?.id === a)!;
  expect(roleOf(promoted), 'запись о новой основной: роль не «вторая → основная»').toEqual({ before: 'secondary', after: 'main' });
  expect(causeOf(promoted), 'причина смены после удаления основной (change.cause) не main-deleted').toBe('main-deleted');
  noKey(promoted);
});

// --- Модель у чата: выбор при создании, смена посреди чата, возврат к умолчанию (3.7) ---
// Договор — #204, 7913431269; решение тимлида 7913444006: смена во время идущего ответа принимается и действует со
// следующего ответа; пропажа модели у поставщика — причина model-unavailable из ответа поставщика; выбранное
// подключение удалено — 409 no-connection, к умолчанию Система сама не уходит. Экран выбора модели — отдельная
// карточка, здесь только адреса сервера. Модель агента ставится с экрана только с 3.14, здесь не проверяется.

type ChatView = { id: string; connectionId?: string | null; model?: string | null; connectionMissing?: boolean };
type Reply = Message & { provider?: string | null; model?: string | null };

const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const MODEL_CHANGED = 'chat.model-changed';
const chatOf = (res: BrowserResponse): ChatView => parse<{ chat: ChatView }>(res).chat;
const chatState = (c: ChatView) => ({ connectionId: c.connectionId, model: c.model, connectionMissing: c.connectionMissing });
const rand = () => Math.random().toString(36).slice(2, 10);

/** Запрос, который может упереться в предел обращений к поставщику (20 в минуту на человека, 3.2): на 429 too-many
 *  ждём окно и повторяем один раз; предел в тестах не ослабляется. */
async function withProviderBudget(page: Page, call: () => Promise<BrowserResponse>): Promise<BrowserResponse> {
  let res = await call();
  if (res.status === 429) {
    test.info().setTimeout(test.info().timeout + 70_000);
    await page.waitForTimeout(65_000);
    res = await call();
  }
  return res;
}

function createChatWith(page: Page, body: Record<string, unknown>): Promise<BrowserResponse> {
  return withProviderBudget(page, () => browserFetch(page, CHATS_API, { method: 'POST', ...json(body) }));
}

function putChatModel(page: Page, chatId: string, connectionId: string, model: string): Promise<BrowserResponse> {
  return withProviderBudget(page, () => browserFetch(page, chatModelApi(chatId), { method: 'PUT', ...json({ connectionId, model }) }));
}

const resetChatModel = (page: Page, chatId: string) => browserFetch(page, chatModelApi(chatId), { method: 'DELETE' });

async function getChat(page: Page, chatId: string): Promise<ChatView> {
  const res = await browserFetch(page, `${CHATS_API}/${chatId}`);
  expect(res.status, `чат не открывается (${res.text.slice(0, 200)})`).toBe(200);
  return chatOf(res);
}

function expectRefusal(res: BrowserResponse, status: number, error: string, field: string | undefined, what: string): void {
  expect(res.status, `${what}: ответ не ${status} (${res.text.slice(0, 200)})`).toBe(status);
  const body = parse<{ error?: string; field?: string }>(res);
  expect(body.error, `${what}: причина не ${error}`).toBe(error);
  if (field) expect(body.field, `${what}: отказ не указывает на поле ${field}`).toBe(field);
}

/** Мастер прогона с двумя подключениями: A (основная, FAST_MODEL по умолчанию) и B (ALT_MODEL по умолчанию). */
async function masterWithTwo(page: Page, browser: Browser, modelA = FAST_MODEL): Promise<{ a: string; b: string }> {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const a = (await connectStub(page, stubA, modelA)).id;
  const b = (await connectStub(page, stubB, ALT_MODEL)).id;
  return { a, b };
}

test('Т02.08, Т02.25: чат, созданный со своим подключением и моделью, отвечает ими, а не основной; чужое, несуществующее и неполное не выбирается', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const { b } = await masterWithTwo(page, browser);
  const created = await createChatWith(page, { connectionId: b, model: FAST_MODEL });
  expect(created.status, `чат со своим выбором не создан (${created.text.slice(0, 200)})`).toBe(201);
  const chat = chatOf(created);
  expect(chatState(chat), 'в созданном чате не записан свой выбор подключения и модели').toEqual({ connectionId: b, model: FAST_MODEL, connectionMissing: false });
  expect(chatState(await getChat(page, chat.id)), 'чат по адресу сервера не показывает свой выбор').toEqual({ connectionId: b, model: FAST_MODEL, connectionMissing: false });

  const fromA = stubA.completions().length;
  const fromB = stubB.completions().length;
  const text = marker('свой выбор');
  const reply = await sendAndWait(page, chat.id, text);
  expect(reply.status, 'ответ не завершён').toBe('done');
  expect(reply.text, 'ответ не от модели').toBe(fastAnswer(text));
  expect(stubA.completions().length, 'ответ ушёл к основной, а не к выбранному подключению').toBe(fromA);
  expect(stubB.completions().length, 'запрос к выбранному подключению не ушёл').toBe(fromB + 1);
  expect(stubB.completions().at(-1)?.model, 'запрос ушёл не к выбранной модели, а к модели по умолчанию подключения').toBe(FAST_MODEL);
  const saved = agentReplies(await readAllMessages(page, chat.id)).at(-1) as Reply | undefined;
  expect({ provider: saved?.provider, model: saved?.model }, 'у ответа не записаны поставщик и модель, которые его дали').toEqual({
    provider: 'openai-compatible',
    model: FAST_MODEL,
  });

  // Отказы при создании: оба поля или ни одного; несуществующее подключение; модели нет у поставщика.
  for (const [body, what] of [
    [{ connectionId: b }, 'подключение без модели'],
    [{ model: FAST_MODEL }, 'модель без подключения'],
  ] as const) {
    const res = await createChatWith(page, body);
    expect(res.status, `${what}: чат создан или ответ не 400 (${res.text.slice(0, 200)})`).toBe(400);
    const refusal = parse<{ error?: string; field?: string }>(res);
    expect(refusal.error, `${what}: причина не bad-request`).toBe('bad-request');
    expect(['connectionId', 'model'], `${what}: отказ не указывает на поле подключения или модели`).toContain(refusal.field);
  }
  expectRefusal(await createChatWith(page, { connectionId: MISSING_ID, model: FAST_MODEL }), 400, 'unknown-connection', 'connectionId', 'несуществующее подключение');
  expectRefusal(await createChatWith(page, { connectionId: b, model: 'stub-no-such-model' }), 400, 'unknown-model', 'model', 'модель, которой нет у поставщика');

  // Чужое подключение не выбирается ни при создании, ни сменой; чужой чат не меняется — как несуществующий.
  const ctx = await browser.newContext();
  try {
    const other = await ctx.newPage();
    await signInAsInvitedUser(other, browser);
    const foreign = await createChatWith(other, { connectionId: b, model: FAST_MODEL });
    expectRefusal(foreign, 400, 'unknown-connection', 'connectionId', 'приглашённый создаёт чат с подключением Мастера');
    const ghost = await createChatWith(other, { connectionId: MISSING_ID, model: FAST_MODEL });
    expect(foreign.text, 'отказ на чужое подключение отличается от отказа на несуществующее').toBe(ghost.text);
    const own = await createChatApi(other);
    expectRefusal(await putChatModel(other, own, b, FAST_MODEL), 400, 'unknown-connection', 'connectionId', 'приглашённый ставит в свой чат подключение Мастера');
    const intoForeign = await putChatModel(other, chat.id, b, ALT_MODEL);
    const intoMissing = await putChatModel(other, MISSING_ID, b, ALT_MODEL);
    expect(intoForeign.status, `смена модели в чужом чате не 404 (${intoForeign.text.slice(0, 200)})`).toBe(404);
    expect(intoForeign.text, 'ответ на смену в чужом чате отличается от ответа на несуществующий').toBe(intoMissing.text);
    expect((await resetChatModel(other, chat.id)).status, 'возврат к умолчанию в чужом чате не 404').toBe(404);
  } finally {
    await ctx.close();
  }
  expect(chatState(await getChat(page, chat.id)), 'после чужих попыток выбор в чате Мастера изменился').toEqual({ connectionId: b, model: FAST_MODEL, connectionMissing: false });
});

test('Т02.09, Т02.24, Т02.25: смена модели посреди чата — следующий ответ даёт новая с прежней историей, старые ответы помнят свою модель; возврат к умолчанию', async ({ browser, page }) => {
  test.setTimeout(90_000);
  const { b } = await masterWithTwo(page, browser);
  const chatId = await createChatApi(page);
  const t1 = marker('первое');
  const t2 = marker('второе');
  for (const t of [t1, t2]) expect((await sendAndWait(page, chatId, t)).status, 'ответ до смены не завершён').toBe('done');
  const fromA = stubA.completions().length;

  const put = await putChatModel(page, chatId, b, ALT_MODEL);
  expect(put.status, `смена модели не принята (${put.text.slice(0, 200)})`).toBe(200);
  expect(chatState(chatOf(put)), 'после смены в чате не новый выбор').toEqual({ connectionId: b, model: ALT_MODEL, connectionMissing: false });

  const fromB = stubB.completions().length;
  const t3 = marker('после смены');
  const r3 = await sendAndWait(page, chatId, t3);
  expect(r3.status, 'ответ после смены не завершён').toBe('done');
  expect(r3.text).toBe(fastAnswer(t3));
  expect(stubA.completions().length, 'после смены запрос ушёл к прежнему поставщику').toBe(fromA);
  expect(stubB.completions().length, 'после смены запрос к новому поставщику не ушёл').toBe(fromB + 1);
  const call = stubB.completions().at(-1)!;
  expect(call.model, 'после смены запрос ушёл не к выбранной модели').toBe(ALT_MODEL);
  const history = call.messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => `${m.role}: ${messageText(m.content)}`);
  expect(history, 'новый поставщик не получил прежнюю историю чата: сообщения человека и ответы прежней модели').toEqual([
    `user: ${t1}`,
    `assistant: ${fastAnswer(t1)}`,
    `user: ${t2}`,
    `assistant: ${fastAnswer(t2)}`,
    `user: ${t3}`,
  ]);

  const replies = agentReplies(await readAllMessages(page, chatId)) as Reply[];
  expect(replies.map((m) => `${m.provider}/${m.model}`), 'у ответов не те поставщик и модель: до смены — прежние, после — новые').toEqual([
    `openai-compatible/${FAST_MODEL}`,
    `openai-compatible/${FAST_MODEL}`,
    `openai-compatible/${ALT_MODEL}`,
  ]);
  const first = await browserFetch(page, messageUpdatesApi(chatId, replies[0]!.id, 0));
  expect(first.status, `«что нового» первого ответа не читается (${first.text.slice(0, 200)})`).toBe(200);
  expect(parse<{ model?: string }>(first).model, '«что нового» первого ответа после смены называет не прежнюю модель').toBe(FAST_MODEL);

  // Отказы смены: выбор в чате не меняется.
  expectRefusal(await putChatModel(page, chatId, b, 'stub-no-such-model'), 400, 'unknown-model', 'model', 'смена на модель, которой нет у поставщика');
  expectRefusal(await putChatModel(page, chatId, MISSING_ID, FAST_MODEL), 400, 'unknown-connection', 'connectionId', 'смена на несуществующее подключение');
  const down = await addConnection(page, stubA, `${ERR_KEY_PREFIX}server-error-${rand()}`, 'поставщик не отвечает');
  expect(down.status, `подключение не добавилось (${down.text.slice(0, 200)})`).toBe(201);
  expectRefusal(await putChatModel(page, chatId, connectionOf(down).id, FAST_MODEL), 502, 'provider-unavailable', undefined, 'смена на подключение, у которого не получить список моделей');
  expect(chatState(await getChat(page, chatId)), 'после отказов выбор в чате изменился').toEqual({ connectionId: b, model: ALT_MODEL, connectionMissing: false });

  // Вернуть к умолчанию: отвечает основная; повтор без ошибки.
  const reset = await resetChatModel(page, chatId);
  expect(reset.status, `возврат к умолчанию не принят (${reset.text.slice(0, 200)})`).toBe(200);
  expect(chatState(chatOf(reset)), 'после возврата к умолчанию в чате остался свой выбор').toEqual({ connectionId: null, model: null, connectionMissing: false });
  expect((await resetChatModel(page, chatId)).status, 'повторный возврат к умолчанию дал ошибку').toBe(200);
  const a4 = stubA.completions().length;
  expect((await sendAndWait(page, chatId, marker('снова умолчание'))).status, 'после возврата к умолчанию ответ не завершён').toBe('done');
  expect(stubA.completions().length, 'после возврата к умолчанию ответ дала не основная').toBe(a4 + 1);
  expect(stubA.completions().at(-1)?.model, 'после возврата к умолчанию запрос ушёл не к модели по умолчанию основной').toBe(FAST_MODEL);
});

test('Т02.09: смена модели во время идущего ответа принимается и действует со следующего ответа', async ({ browser, page }) => {
  test.setTimeout(90_000);
  const { b } = await masterWithTwo(page, browser, SLOW_MODEL);
  const chatId = await createChatApi(page);
  const beforeA = stubA.completions().length;
  const sent = await sendWithinLimit(page, chatId, marker('долгий ответ'));
  expect(sent.status, `сообщение не отправлено (${sent.text.slice(0, 200)})`).toBe(202);
  const agentId = parse<Sent>(sent).agent.id;
  await expect.poll(() => stubA.completions().length, { message: 'запрос к поставщику не ушёл', timeout: 15_000 }).toBe(beforeA + 1);
  const running = stubA.completions().at(-1)!;
  await page.waitForTimeout(1_000);

  const put = await putChatModel(page, chatId, b, ALT_MODEL);
  expect(put.status, `смена модели во время идущего ответа не принята (${put.text.slice(0, 200)})`).toBe(200);
  expect(chatState(chatOf(put))).toEqual({ connectionId: b, model: ALT_MODEL, connectionMissing: false });
  await page.waitForTimeout(1_000);
  expect(running.aborted, 'смена модели оборвала идущий ответ').toBe(false);
  const mid = parse<{ status?: string; model?: string }>(await browserFetch(page, messageUpdatesApi(chatId, agentId, 0)));
  expect(mid.status, 'идущий ответ закончился после смены модели').toBe('streaming');
  expect(mid.model, 'идущий ответ после смены приписан новой модели').toBe(SLOW_MODEL);

  const stop = await browserFetch(page, chatStopApi(chatId), { method: 'POST', ...json({}) });
  expect(stop.status, `«стоп» не принят (${stop.text.slice(0, 200)})`).toBe(200);
  expect((await waitAgent(page, chatId, agentId, 10_000)).status, 'прерванный ответ не в состоянии «остановлено»').toBe('stopped');

  const fromA = stubA.completions().length;
  const fromB = stubB.completions().length;
  const t = marker('следующий');
  const next = await sendAndWait(page, chatId, t);
  expect(next.status, 'следующий ответ не завершён').toBe('done');
  expect(next.text).toBe(fastAnswer(t));
  expect(stubB.completions().length, 'следующий ответ дала не новая модель').toBe(fromB + 1);
  expect(stubA.completions().length, 'следующий ответ ушёл к прежней модели').toBe(fromA);
  const replies = agentReplies(await readAllMessages(page, chatId)) as Reply[];
  expect(replies.map((m) => m.model), 'у ответов не те модели: прерванный — прежняя, следующий — новая').toEqual([SLOW_MODEL, ALT_MODEL]);
});

test('Т02.08, Т02.09: выбранное подключение удалено или модель пропала у поставщика — ответа нет, причина названа, к другой модели Система сама не уходит', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const { a, b } = await masterWithTwo(page, browser);
  const created = await createChatWith(page, { connectionId: b, model: ALT_MODEL });
  expect(created.status, `чат со своим выбором не создан (${created.text.slice(0, 200)})`).toBe(201);
  const chatId = chatOf(created).id;

  const del = await browserFetch(page, `${LLM_CONNECTIONS_API}/${b}`, { method: 'DELETE' });
  expect(del.status, `подключение не удалилось (${del.text.slice(0, 200)})`).toBe(204);
  expect(chatState(await getChat(page, chatId)), 'чат не показывает, что выбранное подключение удалено').toEqual({ connectionId: null, model: ALT_MODEL, connectionMissing: true });
  const calls = stubA.completions().length + stubB.completions().length;
  expectRefusal(await sendWithinLimit(page, chatId, marker('подключение удалено')), 409, 'no-connection', undefined, 'отправка при удалённом выбранном подключении');
  expect(stubA.completions().length + stubB.completions().length, 'при удалённом выбранном подключении ответ ушёл к другой модели').toBe(calls);
  expect(await readAllMessages(page, chatId), 'при удалённом выбранном подключении в чате что-то сохранилось').toEqual([]);

  // Модель выбрана, но поставщик её снял: причина из ответа поставщика, повтора и ухода к умолчанию нет.
  expect((await putChatModel(page, chatId, a, ALT_MODEL)).status, 'смена на модель основной не принята').toBe(200);
  stubA.dropModel(ALT_MODEL);
  try {
    const before = stubA.completions().length;
    const r = await sendAndWait(page, chatId, marker('модель пропала'));
    expect(r.status, 'при пропавшей модели ответ не в состоянии «ошибка»').toBe('error');
    const saved = agentReplies(await readAllMessages(page, chatId)).at(-1);
    expect(saved?.errorReason, 'причина не «модель недоступна»').toBe('model-unavailable');
    expect(stubA.completions().length, 'запрос повторён или ушёл не туда').toBe(before + 1);
    expect(stubA.completions().at(-1)?.model, 'Система сама ушла к модели по умолчанию').toBe(ALT_MODEL);
    expect(chatState(await getChat(page, chatId)), 'выбор в чате сбросился сам').toEqual({ connectionId: a, model: ALT_MODEL, connectionMissing: false });
  } finally {
    stubA.restoreModels();
  }
});

test('Т02.09: смена модели чата пишется в журнал — прежние и новые подключение, поставщик и модель; повтор той же модели записи не даёт', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const { a, b } = await masterWithTwo(page, browser);
  const chatId = await createChatApi(page);
  // Форма записи — договор 3.7 (#204, 7913431269, п. 6): объект — чат; change.connection, change.provider,
  // change.model с before/after; возврат к умолчанию — after null; названия чата и ключа в записи нет.
  const seen = new Set((await journalOf(page, MODEL_CHANGED)).entries.map((e) => e.id));
  const fresh = async () => (await journalOf(page, MODEL_CHANGED)).entries.filter((e) => !seen.has(e.id) && e.object?.id === chatId);
  const nextEntry = async (what: string): Promise<JournalEntry> => {
    let got: JournalEntry[] = [];
    await expect.poll(async () => (got = await fresh()).length, { message: `в журнале нет записи: ${what}`, timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    expect(got.length, `${what}: в журнале больше одной записи`).toBe(1);
    seen.add(got[0]!.id);
    return got[0]!;
  };
  const fields = (e: JournalEntry) => ({ connection: e.change?.connection, model: e.change?.model, provider: e.change?.provider?.after });

  expect((await putChatModel(page, chatId, b, ALT_MODEL)).status, 'смена «умолчание → B» не принята').toBe(200);
  expect(fields(await nextEntry('умолчание → B')), 'запись смены «умолчание → B»: не те поля').toEqual({
    connection: { before: null, after: b },
    model: { before: null, after: ALT_MODEL },
    provider: 'openai-compatible',
  });

  expect((await putChatModel(page, chatId, b, ALT_MODEL)).status, 'повторная установка той же модели дала ошибку').toBe(200);
  await page.waitForTimeout(2_000);
  expect(await fresh(), 'повторная установка той же модели дала запись в журнале').toEqual([]);

  expect((await putChatModel(page, chatId, a, FAST_MODEL)).status, 'смена «B → A» не принята').toBe(200);
  expect(fields(await nextEntry('B → A')), 'запись смены «B → A»: не те поля').toEqual({
    connection: { before: b, after: a },
    model: { before: ALT_MODEL, after: FAST_MODEL },
    provider: 'openai-compatible',
  });

  expect((await resetChatModel(page, chatId)).status, 'возврат к умолчанию не принят').toBe(200);
  const reset = await nextEntry('возврат к умолчанию');
  expect(fields(reset), 'запись возврата к умолчанию: не те поля').toEqual({
    connection: { before: a, after: null },
    model: { before: FAST_MODEL, after: null },
    provider: null,
  });
  const all = (await journalOf(page, MODEL_CHANGED)).entries.filter((e) => e.object?.id === chatId);
  for (const e of all) expect(Object.keys(e.change ?? {}).filter((f) => /key|title/i.test(f)), 'в записи смены модели есть поле ключа или названия чата').toEqual([]);
});

// --- Причины, когда ответа нет; к другому поставщику Система сама не уходит (3.8) ---
// Договор — #206, 7914465941, принят целиком в 7914475632. Заглушка отдаёт отказы с кодами OpenAI (подключение
// «совместимый с OpenAI» разбирается адаптером OpenAI); в тексте каждого отказа — RAW_PROVIDER_TEXT, которого не
// должно быть нигде в ответах Системы. Лог сервера приёмочный тест не читает.

const CHECK_CASES: Array<[StubFailure, string]> = [
  ['invalid-key', 'bad-key'],
  ['quota-code', 'no-funds'],
  ['quota-type', 'no-funds'],
  ['credit-exhausted', 'no-funds'],
  ['project-spend-limit', 'no-funds'],
  ['rate-limit', 'rate-limited'],
  ['server-error', 'provider-unavailable'],
  ['forbidden-no-code', 'other'],
];

test('Т02.12: проверка ключа называет причину отказа поставщика — ключ не подходит, нет денег, предел запросов, поставщик не отвечает; текста поставщика в ответе нет', async ({ browser, page }) => {
  test.setTimeout(60_000);
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsMaster(page, browser);
  await clearConnections(page);
  const got: Record<string, string> = {};
  const leaks: string[] = [];
  for (const [kind] of CHECK_CASES) {
    const added = await addConnection(page, stubA, `${ERR_KEY_PREFIX}${kind}-${rand()}`, `отказ ${kind}`);
    expect(added.status, `${kind}: подключение не добавилось (${added.text.slice(0, 200)})`).toBe(201);
    const res = await withProviderBudget(page, () => browserFetch(page, llmCheckApi(connectionOf(added).id), { method: 'POST', ...json({}) }));
    got[kind] = `${res.status} ${parse<{ error?: string }>(res).error ?? ''}`;
    if (res.text.includes(RAW_PROVIDER_TEXT)) leaks.push(kind);
  }
  expect(got, 'причины проверки ключа не те, что в таблице договора 3.8').toEqual(Object.fromEntries(CHECK_CASES.map(([k, r]) => [k, `502 ${r}`])));
  expect(leaks, 'в ответе проверки ключа есть текст поставщика').toEqual([]);
  expect((await browserFetch(page, LLM_CONNECTIONS_API)).text.includes(RAW_PROVIDER_TEXT), 'в списке подключений есть текст поставщика').toBe(false);
});

const CHAT_CASES: Array<[StubFailure, string]> = [
  ['quota-code', 'no-funds'],
  ['quota-type', 'no-funds'],
  ['credit-exhausted', 'no-funds'],
  ['rate-limit', 'rate-limited'],
  ['model-gone', 'model-unavailable'],
  ['server-error', 'provider-unavailable'],
  ['forbidden-no-code', 'other'],
  ['no-finish', 'provider-unavailable'],
];

test('Т02.12, Т02.39: когда ответа нет, в чате причина; запрос не повторяется и не уходит ко второй модели, текста поставщика нигде нет', async ({ browser, page }) => {
  test.setTimeout(120_000);
  const { b } = await masterWithTwo(page, browser);
  await setRole(page, b, 'secondary', 'вторая на B');
  const chatId = await createChatApi(page);
  const got: Record<string, string> = {};
  const leaks: string[] = [];
  try {
    for (const [kind] of CHAT_CASES) {
      stubA.failCompletions(kind);
      const fromA = stubA.completions().length;
      const fromB = stubB.completions().length;
      const r = await sendAndWait(page, chatId, marker(kind));
      const saved = agentReplies(await readAllMessages(page, chatId)).at(-1);
      got[kind] = `${r.status} ${saved?.errorReason ?? ''}`;
      expect(stubA.completions().length, `${kind}: запрос к основной повторён или не ушёл`).toBe(fromA + 1);
      expect(stubB.completions().length, `${kind}: Система сама ушла ко второй модели`).toBe(fromB);
      if (r.text.includes(RAW_PROVIDER_TEXT) || JSON.stringify(saved ?? {}).includes(RAW_PROVIDER_TEXT)) leaks.push(kind);
      if (kind === 'no-finish') expect(saved && textOf(saved), 'текст, пришедший до обрыва потока, не остался в сообщении').toBe(NO_FINISH_TEXT);
    }
  } finally {
    stubA.failCompletions(null);
  }
  expect(got, 'состояние и причина ответа не те, что в таблице договора 3.8').toEqual(Object.fromEntries(CHAT_CASES.map(([k, r]) => [k, `error ${r}`])));
  expect(leaks, 'в ответе или сообщении есть текст поставщика').toEqual([]);
  const history = await browserFetch(page, `${chatMessagesApi(chatId)}?limit=200`);
  expect(history.text.includes(RAW_PROVIDER_TEXT), 'в истории чата есть текст поставщика').toBe(false);
});

test('Т02.39: основная не отвечает — человек сам выбирает в чате вторую, и следующий ответ даёт она', async ({ browser, page }) => {
  // Перед этим тестом тест 3.8 шлёт 8 сообщений: первая отправка может упереться в предел 30 в минуту и ждать окно 65 с
  // (#197, 7916295487).
  test.setTimeout(150_000);
  const { b } = await masterWithTwo(page, browser);
  await setRole(page, b, 'secondary', 'вторая на B');
  const chatId = await createChatApi(page);
  stubA.failCompletions('server-error');
  try {
    const fromB = stubB.completions().length;
    const failed = await sendAndWait(page, chatId, marker('основная молчит'));
    expect(failed.status, 'при отказе основной ответ не в состоянии «ошибка»').toBe('error');
    expect(stubB.completions().length, 'Система сама ушла ко второй модели').toBe(fromB);

    const put = await putChatModel(page, chatId, b, ALT_MODEL);
    expect(put.status, `выбор второй в чате не принят (${put.text.slice(0, 200)})`).toBe(200);
    const fromA = stubA.completions().length;
    const t = marker('вторая');
    const next = await sendAndWait(page, chatId, t);
    expect(next.status, 'после выбора второй ответ не завершён').toBe('done');
    expect(next.text).toBe(fastAnswer(t));
    expect(stubB.completions().length, 'после выбора второй ответ дала не она').toBe(fromB + 1);
    expect(stubB.completions().at(-1)?.model).toBe(ALT_MODEL);
    expect(stubA.completions().length, 'после выбора второй запрос ушёл к основной').toBe(fromA);
  } finally {
    stubA.failCompletions(null);
  }
});

test('Т02.01: адрес внутренней сети в виде IPv6 — IPv4-совместимый ::a.b.c.d и 6to4 2002::/16 — у человека без права «Система» не добавляется', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await signInAsInvitedUser(page, browser);
  // Адреса — из договора 3.8 (#206, 7914465941, п. 4).
  const urls = ['https://[::7f00:1]/v1', 'https://[::127.0.0.1]/v1', 'https://[::a00:1]/v1', 'https://[2002:7f00:1::1]/v1', 'https://[2002:c0a8:101::]/v1'];
  const accepted: string[] = [];
  try {
    for (const baseUrl of urls) {
      const res = await browserFetch(page, LLM_CONNECTIONS_API, { method: 'POST', ...json({ provider: 'openai-compatible', name: marker('ipv6'), baseUrl, key: stubKey() }) });
      if (res.status !== 400 && res.status !== 403) accepted.push(`${baseUrl} → ${res.status}`);
    }
  } finally {
    // Без закрытых сетей подключение добавляется; у приглашённого прогона подключений быть не должно (Т02.03).
    await clearConnections(page);
  }
  expect(accepted, 'адрес внутренней сети в виде IPv6 не отклонён (ждём 400 или 403)').toEqual([]);
});

// --- Экран: выбор и смена модели в чате, причины без ответа (3.19) ---
// testid и поведение — #211, комментарий 7918635107; решение тимлида 7918643466 (принято целиком, тесты (а)–(г)).

/** Имя модели в тексте целиком: stub-fast не совпадает с stub-fast-alt. */
const modelRe = (model: string) => new RegExp(`${model.replace(/[-]/g, '\\-')}(?![\\w-])`);

/** Выбрать в select пункт, текст которого содержит text (значение пункта договор не называет). */
async function pickOption(select: Locator, text: string, what: string): Promise<void> {
  const option = select.locator('option', { hasText: text });
  await expect(option, `${what}: в списке нет «${text}»`).toHaveCount(1, { timeout: 15_000 });
  await select.selectOption((await option.getAttribute('value')) ?? '');
}

/** Отправить с экрана чата с учётом предела 30 отправок в минуту (#186): на отказ too-many ждём окно, продлив тест,
 *  и отправляем снова. Возвращает, когда сообщение появилось в чате или экран показал другой отказ. */
async function sendUiWithinLimit(page: Page, text: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await sendUi(page, text);
    const sent = messages(page, 'person').filter({ hasText: text });
    const refused = page.getByTestId('chat-send-error');
    await expect(sent.or(refused).first(), 'после отправки нет ни сообщения, ни отказа').toBeVisible({ timeout: 10_000 });
    if ((await sent.count()) > 0 || (await refused.getAttribute('data-error')) !== 'too-many') return;
    test.info().setTimeout(test.info().timeout + 70_000);
    await page.waitForTimeout(65_000);
  }
  throw new Error('отправка с экрана трижды упёрлась в предел 30 отправок в минуту');
}

/** Отправить с экрана и дождаться завершённого ответа агента с этим текстом. */
async function askUi(page: Page, text: string): Promise<Locator> {
  await sendUiWithinLimit(page, text);
  const reply = messages(page, 'agent').last();
  await expect(reply.getByTestId('chat-message-text'), 'ответ агента не пришёл').toHaveText(fastAnswer(text), { timeout: 15_000 });
  await expect(reply, 'ответ агента не завершён').toHaveAttribute('data-status', 'done');
  return reply;
}

test('Т02.08, Т02.25: в окне создания чата человек видит умолчание, выбирает подключение и модель — первый ответ даёт она, под ответом её имя', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const { b } = await masterWithTwo(page, browser);
  await page.goto(CABINET_COMP);
  await page.getByTestId('comp-new-chat').click();
  const defaultLine = page.getByTestId('chat-create-default');
  await expect(defaultLine, 'в окне создания не видно, какая модель сейчас по умолчанию').toHaveAttribute('data-state', 'ok');
  await expect(defaultLine, 'строка умолчания не называет модель основной').toContainText(modelRe(FAST_MODEL));
  const connection = page.getByTestId('chat-create-connection');
  await expect(connection, 'в окне создания сразу выбран не пункт «По умолчанию»').toHaveValue('');
  await expect(page.getByTestId('chat-create-model'), 'список моделей виден до выбора подключения').toBeHidden();
  await pickOption(connection, `заглушка ${stubB.port}`, 'выбор подключения при создании');
  await pickOption(page.getByTestId('chat-create-model'), FAST_MODEL, 'выбор модели при создании');
  await page.getByTestId('chat-create-submit').click();

  const chat = page.getByTestId('chat-page');
  await expect(chat, 'после «Создать» не открылся чат').toBeVisible();
  const chatId = (await chat.getAttribute('data-chat-id')) ?? '';
  await expect(page.getByTestId('chat-model'), 'строка модели не показывает свой выбор чата').toHaveAttribute('data-source', 'own');
  await expect(page.getByTestId('chat-model-current'), 'строка модели не называет выбранную модель').toContainText(modelRe(FAST_MODEL));

  const fromA = stubA.completions().length;
  const fromB = stubB.completions().length;
  const reply = await askUi(page, marker('выбор при создании'));
  await expect(reply.getByTestId('chat-message-model'), 'под ответом не имя выбранной модели').toContainText(modelRe(FAST_MODEL));
  expect(stubA.completions().length, 'первый ответ дала основная, а не выбранная').toBe(fromA);
  expect(stubB.completions().length, 'запрос к выбранному подключению не ушёл').toBe(fromB + 1);
  expect(stubB.completions().at(-1)?.model, 'запрос ушёл не к выбранной модели').toBe(FAST_MODEL);
  expect(chatState(await getChat(page, chatId)), 'выбор из окна создания не дошёл до сервера').toEqual({ connectionId: b, model: FAST_MODEL, connectionMissing: false });
});

test('Т02.09, Т02.24, Т02.25: на экране чата человек меняет модель посреди чата — следующий ответ от новой, у прежнего ответа прежняя; «Вернуть к умолчанию» — снова основная', async ({ browser, page }) => {
  test.setTimeout(90_000);
  await masterWithTwo(page, browser);
  const chatId = await createChatUi(page);
  const line = page.getByTestId('chat-model');
  await expect(line, 'новый чат без выбора не показывает умолчание').toHaveAttribute('data-source', 'default');
  await expect(page.getByTestId('chat-model-current'), 'строка умолчания не называет модель основной').toContainText(modelRe(FAST_MODEL));
  await expect(page.getByTestId('chat-model-reset'), '«Вернуть к умолчанию» видна, когда чат и так на умолчании').toBeHidden();
  await askUi(page, marker('до смены'));

  await page.getByTestId('chat-model-change').click();
  await pickOption(page.getByTestId('chat-model-connection'), `заглушка ${stubB.port}`, 'выбор подключения в чате');
  await pickOption(page.getByTestId('chat-model-select'), ALT_MODEL, 'выбор модели в чате');
  await page.getByTestId('chat-model-save').click();
  await expect(line, 'после смены строка модели не показывает свой выбор').toHaveAttribute('data-source', 'own');
  await expect(page.getByTestId('chat-model-current'), 'после смены строка модели не называет новую модель').toContainText(modelRe(ALT_MODEL));

  const fromA = stubA.completions().length;
  const after = await askUi(page, marker('после смены'));
  await expect(after.getByTestId('chat-message-model'), 'под ответом после смены не новая модель').toContainText(modelRe(ALT_MODEL));
  await expect(messages(page, 'agent').first().getByTestId('chat-message-model'), 'у ответа до смены сменилась модель').toContainText(modelRe(FAST_MODEL));
  expect(stubA.completions().length, 'после смены ответ дала прежняя модель').toBe(fromA);
  expect(stubB.completions().at(-1)?.model, 'после смены запрос ушёл не к выбранной модели').toBe(ALT_MODEL);

  await page.getByTestId('chat-model-reset').click();
  await expect(line, 'после «Вернуть к умолчанию» строка не показывает умолчание').toHaveAttribute('data-source', 'default');
  const back = await askUi(page, marker('снова умолчание'));
  await expect(back.getByTestId('chat-message-model'), 'после возврата к умолчанию ответ не от основной').toContainText(modelRe(FAST_MODEL));
  expect(stubA.completions().length, 'после возврата к умолчанию запрос к основной не ушёл').toBe(fromA + 1);
  expect(chatState(await getChat(page, chatId)), 'возврат к умолчанию не дошёл до сервера').toEqual({ connectionId: null, model: null, connectionMissing: false });
});

test('Т02.08: выбранное в чате подключение удалено — на экране «Подключение удалено — выберите модель» и выбор, отправка даёт отказ «нет подключения»', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const { b } = await masterWithTwo(page, browser);
  const created = await createChatWith(page, { connectionId: b, model: ALT_MODEL });
  expect(created.status, `чат со своим выбором не создан (${created.text.slice(0, 200)})`).toBe(201);
  const chatId = chatOf(created).id;
  const del = await browserFetch(page, `${LLM_CONNECTIONS_API}/${b}`, { method: 'DELETE' });
  expect(del.status, `подключение не удалилось (${del.text.slice(0, 200)})`).toBe(204);

  await page.goto(chatPage(chatId));
  await expect(page.getByTestId('chat-model'), 'строка модели не показывает, что подключение удалено').toHaveAttribute('data-source', 'missing');
  await expect(page.getByTestId('chat-model-missing'), 'нет строки «Подключение удалено — выберите модель»').toBeVisible();
  await expect(page.getByTestId('chat-model-connection'), 'выбор модели не открыт сразу').toBeVisible();
  await expect(page.getByTestId('chat-model-reset'), 'нет «Вернуть к умолчанию»').toBeVisible();

  const calls = stubA.completions().length + stubB.completions().length;
  await sendUiWithinLimit(page, marker('подключение удалено'));
  await expect(page.getByTestId('chat-send-error'), 'отправка при удалённом подключении не дала отказа «нет подключения»').toHaveAttribute('data-error', 'no-connection');
  expect(stubA.completions().length + stubB.completions().length, 'при удалённом подключении ответ ушёл к другой модели').toBe(calls);
});

test('Т02.12, Т02.39: ответ с причиной — на экране причина и «Выбрать другую модель»; нажатие только открывает выбор, модель не меняется', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const { b } = await masterWithTwo(page, browser);
  await setRole(page, b, 'secondary', 'вторая на B');
  const chatId = await createChatUi(page);
  stubA.failCompletions('server-error');
  try {
    const fromB = stubB.completions().length;
    await sendUiWithinLimit(page, marker('основная молчит'));
    const reply = messages(page, 'agent').last();
    await expect(reply, 'ответ при отказе основной не в состоянии «ошибка»').toHaveAttribute('data-status', 'error', { timeout: 15_000 });
    await expect(reply.getByTestId('chat-message-error'), 'у ответа не та причина').toHaveAttribute('data-error', 'provider-unavailable');
    const change = reply.getByTestId('chat-message-switch');
    await expect(change, 'рядом с причиной нет «Выбрать другую модель»').toBeVisible();
    await change.click();
    await expect(page.getByTestId('chat-model-connection'), '«Выбрать другую модель» не открыла выбор модели').toBeVisible();
    await expect(page.getByTestId('chat-model'), 'нажатие само сменило модель чата').toHaveAttribute('data-source', 'default');
    await page.waitForTimeout(1_000);
    expect(chatState(await getChat(page, chatId)), 'нажатие само сменило модель чата на сервере').toEqual({ connectionId: null, model: null, connectionMissing: false });
    expect(stubB.completions().length, 'Система сама ушла ко второй модели').toBe(fromB);
    expect((await page.content()).includes(RAW_PROVIDER_TEXT), 'на экране текст поставщика').toBe(false);
  } finally {
    stubA.failCompletions(null);
  }
});
