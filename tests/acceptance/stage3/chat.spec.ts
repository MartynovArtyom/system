import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch } from '../stage1/support/browser-api';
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
  sendUi,
  stubKey,
  textOf,
  waitAgent,
  type Message,
  type Sent,
} from './support/llm';
import { ALT_MODEL, BAD_KEY_PREFIX, FAST_MODEL, SLOW_MODEL, fastAnswer, messageText, startLlmStub, type LlmStub } from './support/llm-stub';
import { CHATS_API, LLM_CONNECTIONS_API, SETTINGS_MODELS, chatMessagesApi, chatPage, chatStopApi, llmCheckApi, llmModelsApi, llmRoleApi } from './support/paths';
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
