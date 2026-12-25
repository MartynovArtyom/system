import { randomUUID } from 'node:crypto';
import { request as playwrightRequest, type Browser, type Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch, type BrowserResponse } from '../stage1/support/browser-api';
import { baseUrl, ensureInstalled } from '../stage1/support/install';
import { invitedPerson, masterPage, signInAsInvitedUser } from '../stage1/support/people';
import { JOURNAL_API, THINGS_API } from '../stage2/support/paths';
import { createChatApi, ensurePersonalKey, json, parse } from '../stage3/support/llm';
import { NOTIFICATIONS_API } from '../stage3/support/paths';
import { fileApi, fileContentApi, readContent, uploadFile, uploadOk, uploadToBase, type FileCard, type Uploaded } from './support/files';
import { cleanDocx, disguisedProgram, eicar, macroDocx } from './support/threats';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 5.0 (#252): хранение файлов на сервере, карточка 5.2 (#250), договор 7944301976, решение тимлида 7944321067,
// точные поля и тексты — 7944461665.
// Строки ТЗ ревизии 542: Т16.03, Т16.09, Т16.10, Т16.11, Т16.13 и серверная часть Т04.05. Т16.12 (файл в запросе к
// модели) — в stage3/chat.spec.ts: подключения Мастера к модели меняются только там. Экранов у файлов ещё нет, всё
// проверяется запросами к серверу. Чаты сейчас только личные, поэтому файл из чата — «личное по происхождению»:
// закрыт от всех, включая Мастера (решение 7944321067, п. 2). Файл, созданный агентом (Т08.30), доступ по ролям (5.1)
// и доступ к чату, выданный после загрузки (Т05.07), — другие карточки.
// Люди: Мастер и один приглашённый человек прогона; новых приглашений тест не делает.
// Пометки «ждём падения» — в tests/expected-fail.json под «5.2».

const rand = () => Math.random().toString(36).slice(2, 10);

type ListItem = { id: string; kind?: string; title?: string; access?: boolean };

async function people(browser: Browser, page: Page) {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  const master = await masterPage(browser);
  await signInAsInvitedUser(page, browser);
  return master;
}

async function myId(page: Page): Promise<string> {
  const me = await browserFetch(page, '/api/me');
  expect(me.status, '/api/me не ответил вошедшему').toBe(200);
  return parse<{ user: { id: string } }>(me).user.id;
}

async function found(page: Page, q: string): Promise<{ items: ListItem[]; text: string }> {
  const res = await browserFetch(page, `${THINGS_API}?q=${encodeURIComponent(q)}`);
  expect(res.status, 'поиск вещей по названию не ответил').toBe(200);
  return { items: parse<{ items: ListItem[] }>(res).items, text: res.text };
}

/** Все адреса файла отвечают человеку так же, как у файла, которого нет; в списке вещей файла нет ни по id, ни по имени. */
async function expectNoFile(page: Page, file: { id: string; name: string }, who: string): Promise<void> {
  const ghost = randomUUID();
  const requests: Array<[string, (id: string) => Promise<BrowserResponse>]> = [
    ['карточка', (id) => browserFetch(page, fileApi(id))],
    ['скачивание', (id) => browserFetch(page, fileContentApi(id))],
    ['просмотр', (id) => browserFetch(page, fileContentApi(id, true))],
    ['удаление', (id) => browserFetch(page, fileApi(id), { method: 'DELETE' })],
    ['вещь', (id) => browserFetch(page, `${THINGS_API}/${id}`)],
  ];
  for (const [what, request] of requests) {
    const absent = await request(ghost);
    const res = await request(file.id);
    expect(absent.status, `${who}: ${what} несуществующего файла — не 404`).toBe(404);
    expect(parse<{ error?: string }>(absent).error, `${who}: ${what} несуществующего файла — причина не not-found`).toBe('not-found');
    expect(res.status, `${who}: ${what} закрытого файла — не 404`).toBe(404);
    expect(res.text, `${who}: ${what} — ответ на закрытый файл отличается от ответа на несуществующий`).toBe(absent.text);
  }
  const list = await found(page, file.name);
  expect(list.items.map((i) => i.id), `${who}: закрытый файл нашёлся в списке`).not.toContain(file.id);
  expect(list.text.includes(file.name), `${who}: имя закрытого файла есть в ответе списка`).toBe(false);
}

test('Т16.03, Т16.09, Т16.11, Т04.05, Т17.14: файл, загруженный в чат, сразу в базе у автора, готов после обработки — с автором, источником, датой и чатом; находится по имени вне чата и скачивается теми же байтами', async ({ browser, page }) => {
  const master = await people(browser, page);
  try {
    const author = await myId(page);
    const chatId = await createChatApi(page);
    const name = `Резюме ${rand()}.txt`;
    const bytes = Buffer.from(`Опыт работы: ${rand()}\nУкраїнська, English, русский.\n`, 'utf8');
    // Часы машины тестов и сервера могут расходиться: дату загрузки сверяем с запасом в минуту.
    const before = Date.now() - 60_000;
    const file = await uploadOk(page, chatId, name, bytes);
    expect(file.id, 'у файла нет id').toMatch(/^[0-9a-f-]{36}$/i);
    expect(file.name, 'имя файла изменилось').toBe(name);
    expect(file.sizeBytes, 'размер не равен числу загруженных байт').toBe(bytes.length);
    expect(file.mime, 'тип простого текста определён неверно').toMatch(/^text\/plain\b/);
    // С 5.8 (#265, 7947538156, п. 3) файл сначала обрабатывается; автор работает с ним, не дожидаясь.
    expect(file.state, 'загруженный файл не в обработке').toBe('processing');

    // Сразу, без ожидания: карточка, список вещей и содержимое.
    const got = await browserFetch(page, fileApi(file.id));
    expect(got.status, `карточка файла не открылась (${got.text.slice(0, 200)})`).toBe(200);
    const card = parse<FileCard>(got);
    expect({ ...card, state: file.state }, 'карточка не совпадает с ответом на загрузку').toMatchObject(file);
    expect(card.authorId, 'автор файла — не тот, кто загрузил').toBe(author);
    expect(card.source, 'источник файла — не загрузка в чат').toBe('chat-upload');
    expect(card.chatId, 'место рождения файла — не этот чат').toBe(chatId);
    const at = Date.parse(card.createdAt);
    expect(at, 'дата загрузки раньше самой загрузки').toBeGreaterThanOrEqual(before);
    expect(at, 'дата загрузки в будущем').toBeLessThanOrEqual(Date.now() + 60_000);

    const item = (await found(page, name)).items.find((i) => i.id === file.id);
    expect(item, 'загруженный файл не находится в базе по имени').toBeTruthy();
    expect(item, 'в списке базы файл не тем видом или без имени').toMatchObject({ kind: 'file', title: name, access: true });

    const content = await readContent(page, file.id);
    expect(content.status, 'файл не скачивается').toBe(200);
    expect(content.bytes.equals(bytes), 'скачанные байты отличаются от загруженных').toBe(true);
    await settled(page, file.id, 'ready');
  } finally {
    await master.context.close();
  }
});

test('Т16.10, Т16.13: файл из личного чата личный — ни Мастер, ни другой человек не открывает, не находит и не удаляет его, даже если автор поделился им или назвал публичным', async ({ browser, page }) => {
  const master = await people(browser, page);
  try {
    const ids = { master: await myId(master.page), invited: await myId(page) };
    for (const [who, own, whoOther, other, otherId] of [
      ['приглашённый', page, 'Мастер', master.page, ids.master],
      ['Мастер', master.page, 'приглашённый', page, ids.invited],
    ] as const) {
      const chatId = await createChatApi(own);
      const name = `Личный договор ${rand()}.txt`;
      const bytes = Buffer.from(`секрет ${rand()}`, 'utf8');
      const file = await uploadOk(own, chatId, name, bytes);
      await expectNoFile(other, file, whoOther);

      // Автор пробует открыть файл другим: чем бы ни ответил сервер, файл остаётся закрытым.
      await browserFetch(own, `${THINGS_API}/${file.id}`, { method: 'PATCH', ...json({ visibility: 'public' }) });
      await browserFetch(own, `${THINGS_API}/${file.id}/access/${otherId}`, { method: 'PUT' });
      await expectNoFile(other, file, `${whoOther} (автор пробовал поделиться)`);

      // В чужой чат файл не загрузить: чат отвечает как несуществующий.
      const foreign = await uploadFile(other, chatId, `чужой ${rand()}.txt`, bytes);
      const ghost = await uploadFile(other, randomUUID(), `чужой ${rand()}.txt`, bytes);
      expect(foreign.status, `${whoOther}: загрузка в чужой чат — не 404`).toBe(404);
      expect(foreign.text, `${whoOther}: ответ на загрузку в чужой чат отличается от ответа на несуществующий`).toBe(ghost.text);

      const still = await readContent(own, file.id);
      expect(still.status, `${who}: автор больше не открывает свой файл`).toBe(200);
      expect(still.bytes.equals(bytes), `${who}: содержимое своего файла изменилось`).toBe(true);
    }

    // Без входа — 401 на всех адресах файлов.
    const anon = await playwrightRequest.newContext({ baseURL: baseUrl() });
    try {
      for (const path of [fileApi(randomUUID()), fileContentApi(randomUUID())]) {
        expect((await anon.get(path)).status(), `без входа GET ${path} — не 401`).toBe(401);
      }
    } finally {
      await anon.dispose();
    }
  } finally {
    await master.context.close();
  }
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n2 0 obj\n<</Type/Pages/Kids[]/Count 0>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n', 'latin1');
const HTML = Buffer.from('<!doctype html><html><body><script>document.title="x"</script></body></html>', 'utf8');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>document.title="x"</script></svg>', 'utf8');

test('Т04.05: файл смотрят вне чата — картинка, PDF и текст показываются, HTML и SVG только скачиваются; тип берётся из содержимого, а не из имени', async ({ browser, page }) => {
  const master = await people(browser, page);
  try {
    const chatId = await createChatApi(page);
    for (const [ext, bytes, mime, shown] of [
      ['png', PNG, /^image\/png$/, true],
      ['pdf', PDF, /^application\/pdf$/, true],
      ['txt', Buffer.from('обычный текст', 'utf8'), /^text\/plain\b/, true],
      ['html', HTML, /^text\/html\b/, false],
      ['svg', SVG, /^image\/svg\+xml\b/, false],
      ['png', HTML, /^text\/html\b/, false], // страница под именем картинки
      ['txt', PNG, /^image\/png$/, true], // картинка под именем текста
    ] as const) {
      const file = await uploadOk(page, chatId, `Просмотр ${rand()}.${ext}`, bytes);
      const what = `файл .${ext} (${file.mime})`;
      expect(file.mime, `${what}: тип определён не по содержимому`).toMatch(mime);
      for (const view of [false, true]) {
        const got = await readContent(page, file.id, view);
        const how = `${what}, ${view ? 'просмотр' : 'скачивание'}`;
        expect(got.status, `${how}: содержимое не отдано`).toBe(200);
        expect(got.bytes.equals(bytes), `${how}: байты изменились`).toBe(true);
        expect(got.headers['content-disposition'] ?? '', `${how}: не тот способ отдачи`).toMatch(view && shown ? /^inline\b/ : /^attachment\b/);
        expect(got.headers['x-content-type-options'], `${how}: нет nosniff`).toBe('nosniff');
        expect(got.headers['cache-control'] ?? '', `${how}: ответ можно сохранить в кэше`).toContain('no-store');
        expect(got.headers['content-security-policy'] ?? '', `${how}: содержимое не изолировано`).toMatch(/(^|;)\s*sandbox\b/);
        if (view && shown) expect(got.headers['content-type'] ?? '', `${how}: показан не тем типом`).toContain(file.mime.split(';')[0]!);
      }
    }
  } finally {
    await master.context.close();
  }
});

/** Дождаться конца обработки файла: 'ready' — годен, 'failed' — «файл не загрузился». */
async function settled(page: Page, id: string, state: 'ready' | 'failed'): Promise<BrowserResponse> {
  let last: BrowserResponse | undefined;
  await expect
    .poll(async () => parse<FileCard>((last = await browserFetch(page, fileApi(id)))).state, { message: `файл не дошёл до состояния ${state}`, timeout: 60_000, intervals: [500] })
    .not.toBe('processing');
  expect(parse<FileCard>(last!).state, 'обработка кончилась не тем состоянием').toBe(state);
  return last!;
}

type FileEntry = {
  id?: string;
  action?: string;
  who?: string;
  place?: { open?: boolean; chatId?: string } | null;
  object?: { type?: string; id?: string | null } | null;
  change?: Record<string, { before?: unknown; after?: unknown }>;
};

/** Записи журнала action о файле id, видимые Мастеру. */
async function entriesOf(master: Page, action: string, id: string): Promise<FileEntry[]> {
  const res = await browserFetch(master, `${JOURNAL_API}?action=${encodeURIComponent(action)}&pageSize=100`);
  expect(res.status, `Мастер не читает журнал (${res.text.slice(0, 200)})`).toBe(200);
  return (parse<{ entries?: FileEntry[] }>(res).entries ?? []).filter((e) => e.action === action && e.object?.id === id);
}

test('Т16.11, Т16.13: удалённый автором файл пропадает у всех; загрузка, скачивание и удаление — в журнале Мастера без имени личного файла', async ({ browser, page }) => {
  const master = await people(browser, page);
  try {
    const { email } = await invitedPerson(browser);
    const chatId = await createChatApi(page);
    const name = `Удаляемый ${rand()}.txt`;
    const bytes = Buffer.from(`содержимое ${rand()}`, 'utf8');
    const file = await uploadOk(page, chatId, name, bytes);
    expect((await readContent(page, file.id)).status, 'файл не скачивается').toBe(200);
    const gone = await browserFetch(page, fileApi(file.id), { method: 'DELETE' });
    expect(gone.status, `автор не удалил свой файл (${gone.text.slice(0, 200)})`).toBeGreaterThanOrEqual(200);
    expect(gone.status, `автор не удалил свой файл (${gone.text.slice(0, 200)})`).toBeLessThan(300);
    await expectNoFile(page, file, 'автор удалённого файла');
    await expectNoFile(master.page, file, 'Мастер (удалённый файл)');

    for (const action of ['file.uploaded', 'file.downloaded', 'file.deleted']) {
      await expect.poll(async () => (await entriesOf(master.page, action, file.id)).length, { message: `в журнале не одна запись ${action}` }).toBe(1);
      const entry = (await entriesOf(master.page, action, file.id))[0]!;
      expect(entry.who, `${action}: в записи не тот человек`).toBe(email);
      expect(entry.object?.type, `${action}: объект записи — не вещь`).toBe('thing');
      expect(entry.change?.['mime']?.after, `${action}: в записи нет типа файла`).toBe(file.mime);
      expect(entry.change?.['sizeBytes']?.after, `${action}: в записи нет размера файла`).toBe(bytes.length);
      // Чат личный и чужой: место записано, но Мастеру закрыто, без id чата (Т13.05).
      expect(entry.place, `${action}: место записи — не закрытый чат`).toEqual({ open: false });
      expect(JSON.stringify(entry).includes(name), `${action}: в журнале имя личного файла`).toBe(false);
    }
  } finally {
    await master.context.close();
  }
});

// --- Проверка загружаемых файлов (5.8) ---
// Договор — #265, 7947521175; решение тимлида 7947538156. Объём — #252, 7947538523. Чаты только личные, поэтому и файлы
// из них личные: имени в уведомлении и журнале нет. Роль с опцией securityNotices, недоступная проверка, карантин на
// диске и файлы, загруженные до 5.8, — тесты разработчика.

type Notice = { id: string; code?: string; params?: Record<string, unknown> };

async function systemNotices(page: Page): Promise<Notice[]> {
  const res = await browserFetch(page, `${NOTIFICATIONS_API}?kind=system&limit=100`);
  expect(res.status, `уведомления не читаются (${res.text.slice(0, 200)})`).toBe(200);
  return parse<{ notifications: Notice[] }>(res).notifications;
}

/** Слова, по которым рядовой человек узнал бы о проверке (Т17.08, Т17.24). */
const TELLS = /virus|вірус|вирус|malware|threat|загроз|угроз|macro|макрос|quarantin|карантин|checking|scan|security|безпек|безопасн|blocked|заблок|перевірк|проверк/i;

test('Т17.22, Т17.02, Т17.14, Т17.24: программа под видом документа, документ с макросом и файл с сигнатурой вируса не проходят — другие их не видят, автору только «не загрузился», Мастеру уведомление и запись в журнале без имени файла', async ({ browser, page }) => {
  test.setTimeout(240_000);
  const master = await people(browser, page);
  try {
    const { email } = await invitedPerson(browser);
    const author = await myId(page);
    const chatId = await createChatApi(page);
    for (const [threat, ext, bytes] of [
      ['program', 'pdf', disguisedProgram()],
      ['macro', 'docx', macroDocx()],
      ['virus', 'txt', eicar()],
    ] as const) {
      const seen = new Set((await systemNotices(master.page)).map((n) => n.id));
      const secret = `Особое ${rand()}`;
      const file = await uploadOk(page, chatId, `${secret}.${ext}`, bytes);
      expect(file.state, `${threat}: загрузка сразу выдала итог`).toBe('processing');
      await expectNoFile(master.page, file, `Мастер (${threat}, в обработке)`);

      const card = await settled(page, file.id, 'failed');
      await expectNoFile(master.page, file, `Мастер (${threat}, пойман)`);
      for (const view of [false, true]) expect((await readContent(page, file.id, view)).status, `${threat}: байты пойманного файла отданы автору`).toBe(404);
      const list = await found(page, secret);
      // Тип файла — его свойство, а не слово о проверке.
      for (const [what, text] of [['карточка', card.text], ['список', list.text]] as const) {
        expect(text.replaceAll(file.mime, '').match(TELLS)?.[0], `${threat}: ${what} автора выдаёт проверку`).toBeUndefined();
      }

      let notice: Notice | undefined;
      await expect
        .poll(async () => (notice = (await systemNotices(master.page)).find((n) => !seen.has(n.id) && n.code === 'security.file-blocked' && n.params?.['threat'] === threat && n.params?.['personId'] === author)), {
          message: `${threat}: Мастеру не пришло уведомление`,
          timeout: 15_000,
        })
        .toBeTruthy();
      expect(notice?.params, `${threat}: в уведомлении не те сведения`).toMatchObject({ personId: author, email, threat, mime: file.mime, sizeBytes: bytes.length, personal: true });
      expect(Number.isNaN(Date.parse(String(notice?.params?.['at']))), `${threat}: в уведомлении нет времени`).toBe(false);
      for (const trace of [secret, chatId]) expect(JSON.stringify(notice).includes(trace), `${threat}: в уведомлении имя или чат личного файла`).toBe(false);

      const entries = await entriesOf(master.page, 'file.blocked', file.id);
      expect(entries.length, `${threat}: в журнале не одна запись о случае`).toBe(1);
      expect(entries[0]!.who, `${threat}: в записи не тот человек`).toBe(email);
      expect(JSON.stringify(entries[0]).includes(threat), `${threat}: в записи нет вида угрозы`).toBe(true);
      expect(JSON.stringify(entries[0]).includes(secret), `${threat}: в журнале имя личного файла`).toBe(false);
    }
    expect((await systemNotices(page)).filter((n) => n.code?.startsWith('security.')), 'загрузившему пришло уведомление безопасности').toEqual([]);
    expect((await browserFetch(page, '/api/me')).status, 'загрузившего выкинули из Системы').toBe(200);
    expect((await uploadFile(page, chatId, `После ${rand()}.txt`, Buffer.from('чистый текст', 'utf8'))).status, 'после пойманного файла загрузка закрыта').toBe(201);
  } finally {
    await master.context.close();
  }
});

test('Т17.14, Т17.22: чистый файл проходит обработку сам — автор читает его, не дожидаясь, байты те же, уведомления о нём нет', async ({ browser, page }) => {
  test.setTimeout(180_000);
  const master = await people(browser, page);
  try {
    const author = await myId(page);
    const seen = new Set((await systemNotices(master.page)).map((n) => n.id));
    const chatId = await createChatApi(page);
    for (const [ext, bytes] of [['docx', cleanDocx()], ['pdf', PDF], ['png', PNG]] as const) {
      const file = await uploadOk(page, chatId, `Чистый ${rand()}.${ext}`, bytes);
      expect(file.state, `.${ext}: файл не в обработке сразу после загрузки`).toBe('processing');
      expect((await readContent(page, file.id)).bytes.equals(bytes), `.${ext}: пока файл в обработке, автор его не читает`).toBe(true);
      await settled(page, file.id, 'ready');
      expect((await readContent(page, file.id)).bytes.equals(bytes), `.${ext}: после обработки байты другие`).toBe(true);
    }
    const about = (await systemNotices(master.page)).filter((n) => !seen.has(n.id) && n.code === 'security.file-blocked' && n.params?.['personId'] === author);
    expect(about, 'о чистом файле пришло уведомление').toEqual([]);
  } finally {
    await master.context.close();
  }
});

// Обычный (не личный) файл до 5.6 получить нельзя: любой чат личный. Поэтому этот вид уведомления — под пометкой «5.6».
test('Т17.22, Т17.19: пойманный файл, загруженный прямо в базу, не личный — Мастер видит в уведомлении и в журнале его имя; в базе его не находят', async ({ browser, page }) => {
  test.setTimeout(150_000);
  const master = await people(browser, page);
  try {
    const name = `Обычный ${rand()}.txt`;
    const author = await myId(master.page);
    const file = parse<Uploaded>(await uploadToBase(master.page, name, eicar()));
    await settled(master.page, file.id, 'failed');
    let notice: Notice | undefined;
    await expect
      .poll(async () => (notice = (await systemNotices(master.page)).find((n) => n.code === 'security.file-blocked' && n.params?.['name'] === name)), { message: 'нет уведомления с именем файла', timeout: 15_000 })
      .toBeTruthy();
    expect(notice?.params, 'в уведомлении не те сведения').toMatchObject({ personId: author, threat: 'virus', personal: false, name, sizeBytes: eicar().length });
    const entries = await entriesOf(master.page, 'file.blocked', file.id);
    expect(entries.length, 'в журнале не одна запись о случае').toBe(1);
    expect(JSON.stringify(entries[0]).includes(name), 'в журнале нет имени обычного файла').toBe(true);
    await expectNoFile(page, file, 'другой человек');
    expect((await found(page, name)).items, 'пойманный файл находит другой человек').toEqual([]);
  } finally {
    await master.context.close();
  }
});
