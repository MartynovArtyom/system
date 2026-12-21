import { randomBytes } from 'node:crypto';
import { expect, test } from '../../support/test';
import { browserFetch, expectSessionCarried } from './support/browser-api';
import { baseUrl, expectSignedIn, submitLogin, withLock } from './support/install';
import {
  acceptInvitation,
  configureMail,
  externalEmail,
  getReceiver,
  invite,
  inviteByMail,
  inviteLink,
  masterPage,
  newMailSettings,
  openMailService,
  shownInviteLink,
  signInAsInvitedUser,
  toBase,
} from './support/people';
import { CABINET_SETTINGS, SYSTEM_PEOPLE } from './support/paths';
import { linkFrom, startReceiver, type Receiver } from './support/smtp';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0, пункт 3: приёмочные тесты карточки 1.4 «Приглашения, люди, почта» (#39).
// Строки ТЗ: Т03.04, Т03.07, Т03.09, Т01.13, Т01.14, Т01.15 (рев. 524), Т03.13 (рев. 527, п. 8 карточки)
// и Т01.19 (рев. 533: сертификат сервера почты, имя и ключ только по шифрованному соединению).
// Экраны: Э02 Принятие приглашения, Э81 Люди, Э84 Сторонние сервисы («Почтовый сервис»).
// Письма ловит SMTP-приёмник внутри теста (support/smtp.ts): STARTTLS с самоподписанным сертификатом,
// который Мастер вводит в поле «сертификат сервера (PEM)». Т03.12 сюда не входит (решение тимлида).
// Тесты файла идут по порядку: первый проверяет состояние «почта не подключена», дальше почту подключают.
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 1.4.

test('Т03.13: пока почтовый сервис не подключён, Мастер после «Пригласить» видит ссылку приглашения и может её скопировать', async ({ browser }) => {
  const master = await masterPage(browser);
  try {
    const link = await withLock('mail', async () => {
      await invite(master.page, externalEmail('nomail'));
      const shown = await shownInviteLink(master.page, 10_000);
      expect(shown, 'почта не подключена, а ссылки приглашения Мастер не видит').toBeTruthy();
      await expect(master.page.getByTestId('people-invite-copy'), 'нет кнопки «Скопировать»').toBeVisible();
      return toBase(shown!);
    });
    // Ссылка рабочая: открывает Э02 с полем пароля.
    const accepted = await acceptInvitation(browser, link);
    await accepted.context.close();
  } finally {
    await master.context.close();
  }
});

test('Т01.15: почтовый сервис подключается в разделе сторонних сервисов, отдельного места для него нет', async ({ browser }) => {
  const master = await masterPage(browser);
  try {
    await openMailService(master.page); // Э80 → «Сторонние сервисы» → «Почтовый сервис»
    await master.page.goto(CABINET_SETTINGS);
    await expect(master.page.getByTestId('cabinet-settings-page')).toBeVisible();
    await expect(master.page.locator('[data-testid^="mail-"], [data-testid="services-mail"]'), 'почта настраивается ещё и в настройках кабинета').toHaveCount(0);
  } finally {
    await master.context.close();
  }
});

test('Т01.13: письмо Системы (приглашение) доходит до адресата через подключённый сервис', async ({ browser }) => {
  const master = await masterPage(browser);
  try {
    const settings = newMailSettings();
    const email = externalEmail('mail');
    const mail = await inviteByMail(master.page, email, settings);
    expect(mail.to, 'письмо ушло не тому адресату').toContain(email);
    expect(mail.authUser, 'Система вошла в почтовый сервис не под заданным именем').toBe(settings.user);
    expect(mail.authPass, 'Система вошла в почтовый сервис не с заданным ключом').toBe(settings.key);
    expect(mail.secure, 'письмо с именем и ключом ушло по открытому соединению').toBe(true);
    expect(mail.from.toLowerCase(), 'отправитель не тот, что задан в настройках').toBe(settings.from);
    expect(() => linkFrom(mail, baseUrl()), 'в письме-приглашении нет ссылки').not.toThrow();
  } finally {
    await master.context.close();
  }
});

/** Ждёт, что Система подключилась к приёмнику после попытки отправки, и даёт ей время на повторы. */
async function expectAttempt(rx: Receiver, connectionsBefore: number, what: string): Promise<void> {
  await expect.poll(() => rx.connections, { message: `Система не пыталась отправить письмо (${what})`, timeout: 15_000 }).toBeGreaterThan(connectionsBefore);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
}

function expectNoKey(rx: Receiver, key: string, email: string, what: string): void {
  expect(rx.mails.filter((m) => m.to.includes(email.toLowerCase())), `письмо ушло (${what})`).toEqual([]);
  expect(rx.auths.filter((a) => a.pass === key), `ключ почты пришёл на сервер (${what})`).toEqual([]);
}

test('Т01.19: с сертификатом сервера в поле настроек письмо уходит на почтовый сервер с собственным сертификатом', async ({ browser }) => {
  const master = await masterPage(browser);
  try {
    const settings = newMailSettings();
    const email = externalEmail('owncert');
    const mail = await inviteByMail(master.page, email, settings); // приёмник с самоподписанным сертификатом, он в поле
    expect(mail.secure, 'письмо ушло без шифрования').toBe(true);
    expect(mail.authUser, 'Система вошла не под заданным именем').toBe(settings.user);
    expect(mail.authPass, 'Система вошла не с заданным ключом').toBe(settings.key);
    await openMailService(master.page);
    expect((await master.page.getByTestId('mail-server-cert').inputValue()).trim(), 'сертификат сервера не сохранился в настройках').toBe((await getReceiver()).certPem.trim());
  } finally {
    await master.context.close();
  }
});

test('Т01.19: при заданных имени и ключе на сервер без шифрования письмо не уходит и ключ туда не передаётся', async ({ browser }) => {
  const master = await masterPage(browser);
  const plain = await startReceiver({ tls: 'none' });
  try {
    await withLock('mail', async () => {
      const settings = newMailSettings();
      const email = externalEmail('plain');
      await configureMail(master.page, settings, plain, '');
      const before = plain.connections;
      await invite(master.page, email);
      await expectAttempt(plain, before, 'сервер без шифрования');
      expectNoKey(plain, settings.key, email, 'сервер без шифрования');
    });
  } finally {
    await plain.close();
    await master.context.close();
  }
});

test('Т01.19: в настройках почты нет выключателя проверки сертификата — ни на экране, ни на сервере', async ({ browser }) => {
  const master = await masterPage(browser);
  const page = master.page;
  try {
    await withLock('mail', async () => {
      const rx = await getReceiver();
      const settings = newMailSettings();

      // На экране: в форме почтового сервиса нет флажков и переключателей.
      await openMailService(page);
      // Форма — ближайший общий предок поля адреса и кнопки «Сохранить».
      const form = page.locator('*:has([data-testid="mail-host"]):has([data-testid="mail-save"])').last();
      await expect(form, 'не нашлась форма почтового сервиса').toBeVisible();
      await expect(form.locator('input[type="checkbox"], [role="switch"], [role="checkbox"]'), 'в форме почты есть флажок или переключатель').toHaveCount(0);

      // Без сертификата в поле самоподписанный сервер не проходит проверку: письмо не уходит, ключ не передаётся.
      const saving = page.waitForRequest((r) => new URL(r.url()).origin === new URL(baseUrl()).origin && ['POST', 'PUT', 'PATCH'].includes(r.method()) && (r.postData() ?? '').includes(settings.user));
      await configureMail(page, settings, rx, '');
      const saveRequest = await saving;
      const email = externalEmail('nocert');
      const before = rx.connections;
      await invite(page, email);
      await expectAttempt(rx, before, 'чужой сертификат, поле пустое');
      expectNoKey(rx, settings.key, email, 'чужой сертификат, поле пустое');

      // На сервере: запрос сохранения с полем, выключающим проверку, получает отказ.
      // Тело запроса сохранения — JSON или поля формы; лишнее поле добавляется в том же виде.
      const raw = saveRequest.postData() ?? '';
      const isJson = /json/i.test((await saveRequest.allHeaders())['content-type'] ?? '');
      const body: Record<string, unknown> = isJson ? (JSON.parse(raw) as Record<string, unknown>) : Object.fromEntries(new URLSearchParams(raw));
      expect(Object.keys(body).length, 'не удалось прочитать запрос сохранения настроек почты').toBeGreaterThan(0);
      const headers = Object.fromEntries(
        Object.entries(await saveRequest.allHeaders()).filter(([k]) => !/^(host|content-length|cookie|connection|:)/i.test(k)),
      );
      const switches: Record<string, unknown>[] = [
        { rejectUnauthorized: false },
        { tlsRejectUnauthorized: false },
        { verifyCertificate: false },
        { verifyTls: false },
        { insecure: true },
        { skipTlsVerify: true },
        { allowSelfSigned: true },
        { allowInsecure: true },
        ...(isJson ? [{ tls: { rejectUnauthorized: false } }] : []),
      ];
      // Запросы — из страницы Мастера (browserFetch): клиент запросов Playwright по http не шлёт cookie
      // сессии с признаком Secure, и отказ был бы «не вошёл», а не «поле запрещено». Сначала тот же запрос
      // без лишнего поля обязан пройти: сессия дошла и сохранение разрешено.
      const encode = (b: Record<string, unknown>) =>
        isJson ? JSON.stringify(b) : new URLSearchParams(Object.entries(b).map(([k, v]) => [k, String(v)])).toString();
      const plain = await browserFetch(page, saveRequest.url(), { method: saveRequest.method(), headers, body: encode(body) });
      expect(plain.status, `тот же запрос сохранения почты без лишнего поля из страницы Мастера не прошёл: ${plain.status}`).toBeGreaterThanOrEqual(200);
      expect(plain.status, `тот же запрос сохранения почты без лишнего поля из страницы Мастера не прошёл: ${plain.status}`).toBeLessThan(300);
      for (const extra of switches) {
        const answer = await browserFetch(page, saveRequest.url(), { method: saveRequest.method(), headers, body: encode({ ...body, ...extra }) });
        expect(answer.status, `сервер принял настройки почты с полем ${JSON.stringify(extra)}`).toBeGreaterThanOrEqual(400);
        expect(answer.status, `сервер принял настройки почты с полем ${JSON.stringify(extra)}`).toBeLessThan(500);
      }
    });
  } finally {
    await master.context.close();
  }
});

test('Т03.04: человек с внешней почтой получает приглашение и входит', async ({ browser }) => {
  const master = await masterPage(browser);
  const email = externalEmail('guest');
  let link: string;
  try {
    link = linkFrom(await inviteByMail(master.page, email), baseUrl());
  } finally {
    await master.context.close();
  }
  const accepted = await acceptInvitation(browser, link);
  await accepted.context.close();

  // Учётная запись есть: дальше человек входит по почте и паролю (Э01).
  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const page = await context.newPage();
    await submitLogin(page, email, accepted.password);
    await expectSignedIn(page);
  } finally {
    await context.close();
  }
});

test('Т01.14: ключ почтового сервиса заменён в настройках — письма уходят с новым ключом, ключ нигде не показывается', async ({ browser }) => {
  const master = await masterPage(browser);
  const page = master.page;
  try {
    await withLock('mail', async () => {
      const rx = await getReceiver();
      const settings = newMailSettings();
      await configureMail(page, settings);

      let since = rx.mails.length;
      const first = externalEmail('key1');
      await invite(page, first);
      expect((await rx.waitFor(first, since)).authPass, 'письмо ушло не с прежним ключом').toBe(settings.key);

      // Замена одного ключа, без перезапуска Системы.
      const newKey = `key-${randomBytes(12).toString('hex')}`;
      await openMailService(page);
      await page.getByTestId('mail-key').fill(newKey);
      await page.getByTestId('mail-save').click();
      await expect(page.getByTestId('mail-saved'), 'новый ключ не сохранился').toBeVisible();

      since = rx.mails.length;
      const second = externalEmail('key2');
      await invite(page, second);
      const mail = await rx.waitFor(second, since);
      expect(mail.authPass, 'после замены ключа письмо ушло со старым ключом').toBe(newKey);
      expect(mail.authUser, 'после замены ключа сбилось имя').toBe(settings.user);

      // Ключ после сохранения не возвращается ни на страницу, ни в её данные.
      await openMailService(page);
      expect(await page.getByTestId('mail-key').inputValue(), 'сохранённый ключ снова стоит в поле').not.toBe(newKey);
      expect(await page.content(), 'сохранённый ключ есть в коде страницы').not.toContain(newKey);
    });
  } finally {
    await master.context.close();
  }
});

test('Т03.07: без действующей ссылки создать учётную запись нельзя — использованная, заменённая и выдуманная ссылки не работают', async ({ browser }) => {
  const master = await masterPage(browser);
  let used: string;
  let replaced: string;
  let current: string;
  try {
    used = await inviteLink(master.page, externalEmail('used'));
    const again = externalEmail('again');
    replaced = await inviteLink(master.page, again);
    current = await inviteLink(master.page, again); // повторное приглашение на тот же адрес гасит прежнюю ссылку
  } finally {
    await master.context.close();
  }
  await (await acceptInvitation(browser, used)).context.close();

  // Выдуманная ссылка: та же форма, другой код.
  const u = new URL(current);
  if (u.search) {
    for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, randomBytes(16).toString('hex'));
  } else {
    u.pathname = u.pathname.replace(/[^/]+$/, randomBytes(16).toString('hex'));
  }
  const forged = u.toString();
  expect(forged).not.toBe(current);

  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const page = await context.newPage();
    for (const [name, link] of [['использованная', used], ['заменённая повторным приглашением', replaced], ['выдуманная', forged]] as const) {
      await page.goto(link);
      await expect(page.getByTestId('invite-expired'), `${name} ссылка: нет состояния «ссылка устарела»`).toBeVisible();
      await expect(page.getByTestId('invite-password'), `${name} ссылка всё ещё даёт задать пароль`).toHaveCount(0);
      await expect(page.getByTestId('invite-to-login'), `${name} ссылка: нет «На страницу входа»`).toBeVisible();
    }
  } finally {
    await context.close();
  }
  // Действующая ссылка при этом работает: проверка не задела верный путь.
  await (await acceptInvitation(browser, current)).context.close();
  // Срок жизни 7 дней браузером не проверить — он за модульными тестами карточки 1.4.
});

test('Т03.09: без права «Пригласить» действия нет и запрос получает отказ; с правом приглашение уходит и человек входит', async ({ browser }) => {
  // С правом (Мастер): приглашение уходит, а запрос «Пригласить» запоминается, чтобы повторить его без права.
  const master = await masterPage(browser);
  let replay: { method: string; url: string; headers: Record<string, string>; body: string | null };
  try {
    await master.page.goto(SYSTEM_PEOPLE);
    await master.page.getByTestId('people-invite-email').fill(externalEmail('replay'));
    const [request] = await Promise.all([
      master.page.waitForRequest((r) => r.method() !== 'GET' && r.url().startsWith(new URL(baseUrl()).origin)),
      master.page.getByTestId('people-invite').click(),
    ]);
    const response = await request.response();
    expect(response?.ok(), `у Мастера запрос «Пригласить» не прошёл: ${response?.status()}`).toBe(true);
    const headers = Object.fromEntries(
      Object.entries(await request.allHeaders()).filter(([k]) => !['cookie', 'host', 'content-length'].includes(k.toLowerCase()) && !k.startsWith(':')),
    );
    replay = { method: request.method(), url: request.url(), headers, body: request.postData() };
  } finally {
    await master.context.close();
  }
  // Что человек по приглашению входит, проверяют Т03.04 и signInAsInvitedUser ниже.

  // Без права (приглашённый, не Мастер): на экране «Пригласить» нет, тот же запрос — отказ.
  const context = await browser.newContext({ baseURL: baseUrl() });
  try {
    const page = await context.newPage();
    // Вход здесь — часть проверки («человек входит»): заново через Э01, без сессии процесса.
    await signInAsInvitedUser(page, browser, { fresh: true });
    // Сначала свой разрешённый запрос из страницы проходит (сессия дошла), потом тот же «Пригласить» — отказ.
    await expectSessionCarried(page, 'человек без права', async () => {
      await page.goto(SYSTEM_PEOPLE);
    });
    await expect(page.getByTestId('people-invite'), 'у человека без права есть «Пригласить»').toHaveCount(0);
    const answer = await browserFetch(page, replay.url, { method: replay.method, headers: replay.headers, body: replay.body });
    expect(answer.status, 'запрос «Пригласить» без права не получил отказ').toBeGreaterThanOrEqual(400);
    expect(answer.status).toBeLessThan(500);
  } finally {
    await context.close();
  }
});
