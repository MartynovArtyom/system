import { randomBytes, randomUUID } from 'node:crypto';
import { request as playwrightRequest, type Browser, type Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled } from '../stage1/support/install';
import { masterPage, signInAsInvitedUser } from '../stage1/support/people';
import { browserFetch } from '../stage1/support/browser-api';
import { CATEGORIES_API, THINGS_API } from './support/paths';
import { allowUpload, withInvitedCategories } from '../stage5/support/roles';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 2а (#74, решение тимлида 7699378679): вещи, категории, видимость, кто видит — карточка 2.1 (#125).
// Строки ТЗ: Т16.24, Т16.25, Т16.34, Т16.38, Т16.39, Т11.03 (для вещей), Т11.20.
// Экранов у вещей на этапе 2 нет: всё проверяется запросами к серверу по договору адресов в #125.
// Запросы идут из страницы вошедшего человека (browserFetch: cookie сессии с признаком Secure клиент запросов
// Playwright по http не шлёт); без входа — клиентом запросов Playwright, ему и нужен ответ 401.
// Люди: Мастер и один приглашённый человек прогона (signInAsInvitedUser; новых приглашений тест не делает,
// правило #28 7689622703). Посторонний для вещи Мастера — приглашённый; вещь приглашённого Мастер видит (Т16.39).
// Правило «кто видит» — по уточнению тимлида в #125, комментарий 7699443350 (а не по телу карточки):
// hidden и чужая personal постороннему не видны вовсе (404, в списке нет); public без доступа видна в списке
// только названием (access: false) и по адресу даёт 403; Мастер открывает чужие hidden и personal.
// Ветку «роль по категории» приёмка на этапе 2 не проверяет: адреса настройки ролей нет (этап 5), её
// покрывают интеграционные тесты шва (#125). Пометки «ждём падения» — в tests/expected-fail.json под «2.1».

type Thing = {
  id: string;
  kind: string;
  title: string;
  authorId: string;
  type: string;
  subtype: unknown;
  visibility: string;
  categoryIds: string[];
  createdAt: string;
};
type ListItem = Partial<Thing> & { id: string; title: string; access: boolean };
type Category = { id: string; name: string; parentId: string | null };

// Скилл общим адресом не создаётся (6.1, #292, решение 7960025159, п. 3): его тип проверяет stage5/roles.spec.ts.
const KINDS = ['record', 'file', 'chat', 'project', 'process', 'artifact', 'agent'] as const;
const JSON_TYPE = 'application/json';

function uniqueTitle(prefix: string): string {
  return `${prefix} ${randomBytes(6).toString('hex')}`;
}

async function call(page: Page, path: string, method = 'GET', body?: unknown) {
  return browserFetch(page, path, {
    method,
    ...(body === undefined ? {} : { contentType: JSON_TYPE, body: JSON.stringify(body) }),
  });
}

function json<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${what}: ответ не JSON: ${text.slice(0, 200)}`);
  }
}

async function myId(page: Page): Promise<string> {
  const me = await call(page, '/api/me');
  expect(me.status, '/api/me не ответил вошедшему').toBe(200);
  const id = json<{ user: { id: string } }>(me.text, '/api/me').user.id;
  expect(id, '/api/me без id человека').toBeTruthy();
  return id;
}

async function createThing(page: Page, body: Record<string, unknown>, who: string): Promise<Thing> {
  const res = await call(page, THINGS_API, 'POST', body);
  expect(res.status, `${who}: POST ${THINGS_API} не создал вещь (${res.text.slice(0, 200)})`).toBe(201);
  const thing = json<Thing>(res.text, `POST ${THINGS_API}`);
  expect(thing.id, 'у созданной вещи нет id').toMatch(/^[0-9a-f-]{36}$/i);
  return thing;
}

async function createCategory(page: Page, body: Record<string, unknown>): Promise<Category> {
  const res = await call(page, CATEGORIES_API, 'POST', body);
  expect(res.status, `Мастер: POST ${CATEGORIES_API} не создал категорию (${res.text.slice(0, 200)})`).toBe(201);
  return json<Category>(res.text, `POST ${CATEGORIES_API}`);
}

async function list(page: Page, q: string): Promise<{ items: ListItem[]; ids: string[]; text: string }> {
  const res = await call(page, `${THINGS_API}?q=${encodeURIComponent(q)}`);
  expect(res.status, `GET ${THINGS_API}?q= не ответил вошедшему`).toBe(200);
  const items = json<{ items: ListItem[] }>(res.text, `GET ${THINGS_API}`).items;
  expect(Array.isArray(items), `GET ${THINGS_API}: нет списка items`).toBe(true);
  return { items, ids: items.map((t) => t.id), text: res.text };
}

/** Вещь есть в списке человека как доступная (access: true). */
async function expectListed(page: Page, thing: { id: string; title: string }, who: string): Promise<void> {
  const found = (await list(page, thing.title)).items.find((t) => t.id === thing.id);
  expect(found, `${who} не нашёл вещь по названию`).toBeTruthy();
  expect(found?.access, `${who}: у доступной вещи в списке не access: true`).toBe(true);
}

/** Ответ на вещь, которой нет: с ним сравнивается ответ постороннему (Т16.39 — не узнаёт, что вещь есть). */
async function notFound(page: Page): Promise<{ status: number; text: string }> {
  const res = await call(page, `${THINGS_API}/${randomUUID()}`);
  expect(res.status, 'вещь, которой нет, не дала 404').toBe(404);
  return res;
}

/** Посторонний не видит вещь: по адресу — как несуществующая, в списке нет даже по точному названию. */
async function expectHidden(page: Page, thing: Thing, who: string): Promise<void> {
  const absent = await notFound(page);
  const got = await call(page, `${THINGS_API}/${thing.id}`);
  expect(got.status, `${who} открыл по адресу вещь, которую не должен видеть`).toBe(404);
  expect(got.text, `${who}: ответ по адресу чужой вещи отличается от ответа на несуществующую`).toBe(absent.text);
  const found = await list(page, thing.title);
  expect(found.ids, `${who} нашёл чужую вещь в списке по точному названию`).not.toContain(thing.id);
  expect(found.text, `${who}: в ответе списка есть название чужой вещи`).not.toContain(thing.title);
}

/** public без доступа: в списке только названием (access: false, без остальных полей), по адресу и на изменение 403. */
async function expectTitleOnly(page: Page, thing: Thing, who: string, personId: string): Promise<void> {
  const found = (await list(page, thing.title)).items.find((t) => t.id === thing.id);
  expect(found, `${who} не видит публичную вещь в списке даже названием`).toBeTruthy();
  expect(found?.access, `${who}: у публичной вещи без доступа не access: false`).toBe(false);
  expect(Object.keys(found ?? {}).sort(), `${who}: у вещи без доступа в списке лишние поля`).toEqual(
    ['access', 'id', 'kind', 'subtype', 'title', 'type'],
  );
  expect(found?.title).toBe(thing.title);
  expect(found?.kind).toBe(thing.kind);
  const got = await call(page, `${THINGS_API}/${thing.id}`);
  expect(got.status, `${who} открыл по адресу публичную вещь без доступа`).toBe(403);
  expect(got.text, `${who}: ответ 403 выдал автора вещи`).not.toContain(thing.authorId);
  for (const [method, path, body] of [
    ['PATCH', `${THINGS_API}/${thing.id}`, { title: 'чужая правка' }],
    ['PUT', `${THINGS_API}/${thing.id}/access/${personId}`, undefined],
    ['DELETE', `${THINGS_API}/${thing.id}/access/${personId}`, undefined],
  ] as const) {
    const res = await call(page, path, method, body);
    expect(res.status, `${who}: ${method} ${path} публичной вещи без доступа не отклонён 403`).toBe(403);
  }
}

async function people(browser: Browser, page: Page) {
  await ensureInstalled(browser);
  const master = await masterPage(browser);
  await signInAsInvitedUser(page, browser);
  // Записи и файлы в базу грузит только роль с этим правом (Т11.17, карточка 5.1; решение #252, 7944417792).
  await allowUpload(master.page, page);
  return { master, masterId: await myId(master.page), invitedId: await myId(page) };
}

test('Т16.24, Т16.38, Т16.39, Т11.20: автор видит, находит и меняет свою скрытую вещь; Мастер видит и меняет чужую скрытую вещь', async ({ browser, page }) => {
  const { master, invitedId } = await people(browser, page);
  try {
    const title = uniqueTitle('вещь автора');
    const thing = await createThing(page, { kind: 'record', title }, 'приглашённый');
    expect(thing.visibility, 'видимость по умолчанию не «скрытое»').toBe('hidden');
    expect(thing.authorId, 'автор вещи не тот, кто её создал').toBe(invitedId);
    expect(thing.title).toBe(title);
    expect(thing.categoryIds, 'вещь, созданная без категорий, получила категории').toEqual([]);

    const own = await call(page, `${THINGS_API}/${thing.id}`);
    expect(own.status, 'автор не открыл свою вещь').toBe(200);
    expect(json<Thing>(own.text, 'GET вещи').id).toBe(thing.id);
    await expectListed(page, thing, 'автор');

    const renamed = uniqueTitle('переименована автором');
    const patch = await call(page, `${THINGS_API}/${thing.id}`, 'PATCH', { title: renamed });
    expect(patch.status, 'автор не смог переименовать свою вещь').toBe(200);
    expect(json<Thing>(patch.text, 'PATCH вещи').title).toBe(renamed);

    // Мастер видит чужую скрытую вещь (Т16.39) и может её менять (#125: автор и Мастер).
    const byMaster = await call(master.page, `${THINGS_API}/${thing.id}`);
    expect(byMaster.status, 'Мастер не видит чужую скрытую вещь').toBe(200);
    await expectListed(master.page, { id: thing.id, title: renamed }, 'Мастер (чужая скрытая вещь)');
    const masterPatch = await call(master.page, `${THINGS_API}/${thing.id}`, 'PATCH', { visibility: 'public' });
    expect(masterPatch.status, 'Мастер не смог изменить видимость чужой вещи').toBe(200);
    expect(json<Thing>(masterPatch.text, 'PATCH вещи').visibility).toBe('public');
  } finally {
    await master.context.close();
  }
});

test('Т16.39, Т11.03, Т11.20: посторонний не узнаёт о скрытой вещи; после «поделиться» видит, но не меняет; после «забрать» снова не видит', async ({ browser, page }) => {
  const { master, invitedId } = await people(browser, page);
  try {
    const thing = await createThing(master.page, { kind: 'record', title: uniqueTitle('вещь Мастера') }, 'Мастер');

    // Не видит: адрес, список, прямые запросы изменения и выдачи доступа в обход интерфейса (Т11.03) — как несуществующая.
    await expectHidden(page, thing, 'посторонний');
    const absent = await notFound(page);
    for (const [method, path, body] of [
      ['PATCH', `${THINGS_API}/${thing.id}`, { title: 'чужая правка' }],
      ['PUT', `${THINGS_API}/${thing.id}/access/${invitedId}`, undefined],
      ['DELETE', `${THINGS_API}/${thing.id}/access/${invitedId}`, undefined],
    ] as const) {
      const res = await call(page, path, method, body);
      expect(res.status, `посторонний: ${method} ${path} не отклонён как несуществующая вещь`).toBe(404);
      expect(res.text, `посторонний: ответ на ${method} чужой вещи отличается от ответа на несуществующую`).toBe(absent.text);
    }

    // Поделились — видит и находит, но изменить не может (403), раздать доступ дальше тоже.
    const share = await call(master.page, `${THINGS_API}/${thing.id}/access/${invitedId}`, 'PUT');
    expect(share.status, 'Мастер не смог поделиться вещью').toBe(204);
    const seen = await call(page, `${THINGS_API}/${thing.id}`);
    expect(seen.status, 'после «поделиться» человек не видит вещь').toBe(200);
    expect(json<Thing>(seen.text, 'GET вещи').title).toBe(thing.title);
    await expectListed(page, thing, 'человек, с которым поделились');
    const change = await call(page, `${THINGS_API}/${thing.id}`, 'PATCH', { title: 'правка того, с кем поделились' });
    expect(change.status, 'тот, с кем поделились, смог изменить вещь').toBe(403);
    const reshare = await call(page, `${THINGS_API}/${thing.id}/access/${invitedId}`, 'PUT');
    expect(reshare.status, 'тот, с кем поделились, смог раздавать доступ').toBe(403);
    const after = await call(master.page, `${THINGS_API}/${thing.id}`);
    expect(json<Thing>(after.text, 'GET вещи').title, 'название вещи изменилось после отказа').toBe(thing.title);

    // Забрали — снова как несуществующая.
    const revoke = await call(master.page, `${THINGS_API}/${thing.id}/access/${invitedId}`, 'DELETE');
    expect(revoke.status, 'Мастер не смог забрать доступ').toBe(204);
    await expectHidden(page, thing, 'человек, у которого забрали доступ');
  } finally {
    await master.context.close();
  }
});

test('Т16.38, Т11.20: публичная вещь без доступа видна в списке только названием и не открывается (403); после «поделиться» открывается', async ({ browser, page }) => {
  const { master, invitedId } = await people(browser, page);
  try {
    const thing = await createThing(master.page, { kind: 'file', title: uniqueTitle('публичная вещь Мастера'), visibility: 'public' }, 'Мастер');
    expect(thing.visibility, 'видимость из запроса не сохранилась').toBe('public');
    await expectTitleOnly(page, thing, 'посторонний', invitedId);
    const still = await call(master.page, `${THINGS_API}/${thing.id}`);
    expect(json<Thing>(still.text, 'GET вещи').title, 'название вещи изменилось после отказа').toBe(thing.title);

    const share = await call(master.page, `${THINGS_API}/${thing.id}/access/${invitedId}`, 'PUT');
    expect(share.status, 'Мастер не смог поделиться вещью').toBe(204);
    const seen = await call(page, `${THINGS_API}/${thing.id}`);
    expect(seen.status, 'после «поделиться» публичная вещь не открылась').toBe(200);
    expect(json<Thing>(seen.text, 'GET вещи').authorId, 'открытая вещь без полей').toBeTruthy();
    await expectListed(page, thing, 'человек, с которым поделились');
    const change = await call(page, `${THINGS_API}/${thing.id}`, 'PATCH', { title: 'правка того, с кем поделились' });
    expect(change.status, 'тот, с кем поделились, смог изменить публичную вещь').toBe(403);

    const revoke = await call(master.page, `${THINGS_API}/${thing.id}/access/${invitedId}`, 'DELETE');
    expect(revoke.status, 'Мастер не смог забрать доступ').toBe(204);
    await expectTitleOnly(page, thing, 'человек, у которого забрали доступ', invitedId);

    // Скрыли — пропала и из списка.
    const hide = await call(master.page, `${THINGS_API}/${thing.id}`, 'PATCH', { visibility: 'hidden' });
    expect(hide.status, 'автор (Мастер) не сменил видимость своей вещи').toBe(200);
    await expectHidden(page, thing, 'посторонний (вещь снова скрытая)');
  } finally {
    await master.context.close();
  }
});

test('Т16.24, Т16.39: личную рабочую вещь открывают автор, тот, с кем поделились, и Мастер; посторонний не узнаёт о ней', async ({ browser, page }) => {
  const { master, invitedId } = await people(browser, page);
  try {
    // Личная вещь приглашённого: Мастер её открывает и находит (visibility=personal от Мастера не закрывает).
    const own = await createThing(page, { kind: 'record', title: uniqueTitle('личная вещь приглашённого'), visibility: 'personal' }, 'приглашённый');
    expect(own.visibility).toBe('personal');
    const byMaster = await call(master.page, `${THINGS_API}/${own.id}`);
    expect(byMaster.status, 'Мастер не открыл чужую личную рабочую вещь').toBe(200);
    await expectListed(master.page, own, 'Мастер (чужая личная вещь)');

    // Личная вещь Мастера: посторонний не видит вовсе; поделились — открывает; забрали — снова не видит.
    const mine = await createThing(master.page, { kind: 'record', title: uniqueTitle('личная вещь Мастера'), visibility: 'personal' }, 'Мастер');
    await expectHidden(page, mine, 'посторонний (чужая личная вещь)');
    const share = await call(master.page, `${THINGS_API}/${mine.id}/access/${invitedId}`, 'PUT');
    expect(share.status, 'автор не смог поделиться личной вещью').toBe(204);
    expect((await call(page, `${THINGS_API}/${mine.id}`)).status, 'после «поделиться» личная вещь не открылась').toBe(200);
    await expectListed(page, mine, 'человек, с которым поделились личной вещью');
    const revoke = await call(master.page, `${THINGS_API}/${mine.id}/access/${invitedId}`, 'DELETE');
    expect(revoke.status).toBe(204);
    await expectHidden(page, mine, 'человек, у которого забрали доступ к личной вещи');

  } finally {
    await master.context.close();
  }
});

test('Т16.25: категорию создаёт только Мастер, у вещи может быть несколько категорий, категории видны вошедшим', async ({ browser, page }) => {
  const { master } = await people(browser, page);
  try {
    const refused = await call(page, CATEGORIES_API, 'POST', { name: uniqueTitle('категория не Мастера') });
    expect(refused.status, 'категорию создал не Мастер').toBe(403);

    const parent = await createCategory(master.page, { name: uniqueTitle('категория') });
    const child = await createCategory(master.page, { name: uniqueTitle('подкатегория'), parentId: parent.id });
    expect(child.parentId, 'подкатегория без родителя').toBe(parent.id);

    // Человек видит категории, открытые его роли, вместе с подкатегориями (Т16.31, карточка 5.1).
    await withInvitedCategories(master.page, page, [parent.id], async () => {
      const all = await call(page, CATEGORIES_API);
      expect(all.status, 'вошедший не получил список категорий').toBe(200);
      const items = json<{ items: Category[] }>(all.text, `GET ${CATEGORIES_API}`).items;
      expect(items.map((c) => c.id), 'в списке категорий нет созданных').toEqual(expect.arrayContaining([parent.id, child.id]));
      expect(items.find((c) => c.id === child.id)?.parentId).toBe(parent.id);
    });

    const thing = await createThing(master.page, { kind: 'file', title: uniqueTitle('вещь в двух категориях'), categoryIds: [parent.id, child.id] }, 'Мастер');
    expect([...thing.categoryIds].sort(), 'у вещи не обе категории').toEqual([parent.id, child.id].sort());
    const one = await call(master.page, `${THINGS_API}/${thing.id}`, 'PATCH', { categoryIds: [child.id] });
    expect(one.status, 'автор не сменил категории вещи').toBe(200);
    expect(json<Thing>(one.text, 'PATCH вещи').categoryIds).toEqual([child.id]);
    const none = await call(master.page, `${THINGS_API}/${thing.id}`, 'PATCH', { categoryIds: [] });
    expect(none.status, 'вещь нельзя оставить без категории').toBe(200);
    expect(json<Thing>(none.text, 'PATCH вещи').categoryIds).toEqual([]);

    const unknown = await call(master.page, THINGS_API, 'POST', { kind: 'record', title: uniqueTitle('вещь'), categoryIds: [randomUUID()] });
    expect(unknown.status, 'вещь с несуществующей категорией создана').toBe(400);
  } finally {
    await master.context.close();
  }
});

test('Т16.34: тип вещи ставит Система по виду без действий человека; неизвестный вид и пустое название отклоняются', async ({ browser, page }) => {
  await people(browser, page).then(({ master }) => master.context.close());
  const types = new Map<string, string>();
  for (const kind of KINDS) {
    const a = await createThing(page, { kind, title: uniqueTitle(`вещь ${kind}`) }, 'приглашённый');
    expect(a.kind).toBe(kind);
    expect(typeof a.type === 'string' && a.type.length > 0, `у вещи вида ${kind} Система не поставила тип`).toBe(true);
    const b = await createThing(page, { kind, title: uniqueTitle(`ещё вещь ${kind}`) }, 'приглашённый');
    expect(b.type, `две вещи вида ${kind} получили разный тип`).toBe(a.type);
    types.set(kind, a.type);
  }
  expect(types.size).toBe(KINDS.length);

  const badKind = await call(page, THINGS_API, 'POST', { kind: 'unknown-kind', title: uniqueTitle('вещь') });
  expect(badKind.status, 'вещь неизвестного вида создана').toBe(400);
  const empty = await call(page, THINGS_API, 'POST', { kind: 'record', title: '' });
  expect(empty.status, 'вещь с пустым названием создана').toBe(400);
});

test('Т11.03: без входа адреса вещей и категорий отвечают 401; чужие методы — 405', async ({ browser, page }) => {
  const { master } = await people(browser, page);
  try {
    const thing = await createThing(page, { kind: 'record', title: uniqueTitle('вещь для 405') }, 'приглашённый');
    const anon = await playwrightRequest.newContext({ baseURL: baseUrl() });
    try {
      const id = thing.id;
      for (const [method, path] of [
        ['GET', THINGS_API],
        ['POST', THINGS_API],
        ['GET', `${THINGS_API}/${id}`],
        ['PATCH', `${THINGS_API}/${id}`],
        ['PUT', `${THINGS_API}/${id}/access/${randomUUID()}`],
        ['DELETE', `${THINGS_API}/${id}/access/${randomUUID()}`],
        ['GET', CATEGORIES_API],
        ['POST', CATEGORIES_API],
      ] as const) {
        const res = await anon.fetch(path, { method, headers: { 'content-type': JSON_TYPE }, ...(method === 'GET' ? {} : { data: '{}' }), maxRedirects: 0 });
        expect(res.status(), `без входа ${method} ${path} не ответил 401`).toBe(401);
      }
    } finally {
      await anon.dispose();
    }

    // Автору вещи: методы, которых нет в договоре (#125), — 405, вещь не меняется.
    for (const [method, path] of [
      ['DELETE', `${THINGS_API}/${thing.id}`],
      ['PUT', `${THINGS_API}/${thing.id}`],
      ['POST', `${THINGS_API}/${thing.id}`],
      ['DELETE', THINGS_API],
      ['PATCH', CATEGORIES_API],
    ] as const) {
      const res = await call(page, path, method, {});
      expect(res.status, `${method} ${path} не ответил 405`).toBe(405);
    }
    const still = await call(page, `${THINGS_API}/${thing.id}`);
    expect(still.status, 'вещь пропала после запроса чужим методом').toBe(200);
  } finally {
    await master.context.close();
  }
});
