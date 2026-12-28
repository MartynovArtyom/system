import { randomUUID } from 'node:crypto';
import type { Browser, Locator, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch, type BrowserResponse } from '../stage1/support/browser-api';
import { ensureInstalled, expectSignedIn, submitLogin } from '../stage1/support/install';
import { HOME, SYSTEM, SYSTEM_PEOPLE } from '../stage1/support/paths';
import { masterPage, newInvitedPerson, signInAsInvitedUser, type Person } from '../stage1/support/people';
import { BACKUPS_API, CATEGORIES_API, JOBS_API, JOURNAL_API, PERSONAL_KEY_API, THINGS_API } from '../stage2/support/paths';
import { createChatApi, ensurePersonalKey, json, parse } from '../stage3/support/llm';
import { AGENTS_API, NOTIFICATIONS_API, chatMessagesApi, chatPage } from '../stage3/support/paths';
import { fileApi, readContent, thingPage, uploadOk, uploadToBase, type FileCard } from './support/files';
import {
  PEOPLE_API,
  ROLES_API,
  SYSTEM_ACCESS,
  SYSTEM_ACCESS_CATEGORIES,
  SYSTEM_ROLES,
  TEST_ROLE_PREFIX,
  allowUpload,
  assignRole,
  createRole,
  idOf,
  personRoleApi,
  roleAccessApi,
  roleApi,
  rolePage,
  rolePerson,
  rolesOf,
  setAccess,
  withInvitedCategories,
  type Role,
} from './support/roles';
import { eicar } from './support/threats';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 5.0 (#252): роли и доступ к категориям, карточка 5.1 (#249), договор 7944385062, решение тимлида 7944417356,
// формы ответов — 7944775341.
// Строки ТЗ ревизии 553: Т11.16–Т11.18, Т11.20, Т11.25, Т11.26, Т16.28, Т16.31, Т16.40–Т16.42, Т16.47. «Раздел базы» в
// Т11.16 — категория. До раздела «Экраны» (5.3) всё проверяется запросами к серверу.
// Люди: Мастер; «человек» — второй приглашённый прогона, ему тесты меняют роль (rolePerson); «коллега» — общий
// приглашённый прогона, посторонний для вещей. Каждый тест сам ставит человеку роль и начинает со своих категорий.
// Не проверяются (перенос из п. 8 договора): проекты в примере Т11.25 (этап 9), Персонализатор и личная вики в Т11.20
// (этап 11), «людям ниже себя» в Т16.28 до иерархии ролей (этап 10), предложения вместо расширения круга (Т16.43).
// Пометки «ждём падения» — в tests/expected-fail.json под «5.1».

type Thing = { id: string; title: string; visibility: string; categoryIds: string[]; authorId?: string };
type Category = { id: string; name: string; parentId: string | null; visibility?: string | null; own?: boolean; canAssign?: boolean; canCreateSub?: boolean };

const rand = () => Math.random().toString(36).slice(2, 10);
const send = (page: Page, path: string, method: string, body: unknown = {}): Promise<BrowserResponse> => browserFetch(page, path, { method, ...json(body) });
const personRightApi = (categoryId: string, personId: string) => `${CATEGORIES_API}/${categoryId}/people/${personId}`;

function expectError(res: BrowserResponse, status: number, error: string, what: string): void {
  expect(res.status, `${what}: ответ не ${status} (${res.text.slice(0, 200)})`).toBe(status);
  expect(parse<{ error?: string }>(res).error, `${what}: причина не ${error}`).toBe(error);
}

async function newThing(page: Page, title: string, body: Record<string, unknown> = {}): Promise<Thing> {
  const res = await send(page, THINGS_API, 'POST', { kind: 'artifact', title: `${title} ${rand()}`, ...body });
  expect(res.status, `вещь не создана (${res.text.slice(0, 200)})`).toBe(201);
  return parse<Thing>(res);
}

async function newCategory(page: Page, name: string, body: Record<string, unknown> = {}): Promise<Category> {
  const res = await send(page, CATEGORIES_API, 'POST', { name: `${name} ${rand()}`, ...body });
  expect(res.status, `категория не создана (${res.text.slice(0, 200)})`).toBe(201);
  return parse<Category>(res);
}

/** Поставить вещи категории; вернуть её после изменения. */
async function putInto(page: Page, thing: Thing, categoryIds: string[], extra: Record<string, unknown> = {}): Promise<Thing> {
  const res = await send(page, `${THINGS_API}/${thing.id}`, 'PATCH', { categoryIds, ...extra });
  expect(res.status, `категории вещи не поставлены (${res.text.slice(0, 200)})`).toBe(200);
  return parse<Thing>(res);
}

async function categoriesOf(page: Page): Promise<Category[]> {
  const res = await browserFetch(page, CATEGORIES_API);
  expect(res.status, 'список категорий не читается').toBe(200);
  return parse<{ items: Category[] }>(res).items;
}

const listed = async (page: Page, thing: Thing): Promise<boolean> => {
  const res = await browserFetch(page, `${THINGS_API}?q=${encodeURIComponent(thing.title)}`);
  expect(res.status, 'поиск вещей не ответил').toBe(200);
  return parse<{ items: Array<{ id: string }> }>(res).items.some((t) => t.id === thing.id);
};

/** Открывает ли человек вещь: по адресу и в списке — одинаково. */
async function expectOpens(page: Page, thing: Thing, opens: boolean, what: string): Promise<void> {
  expect((await browserFetch(page, `${THINGS_API}/${thing.id}`)).status, `${what}: по адресу`).toBe(opens ? 200 : 404);
  expect(await listed(page, thing), `${what}: в списке`).toBe(opens);
}

/** Есть ли в списке вещь с таким названием. */
const titled = async (page: Page, title: string): Promise<boolean> => (await browserFetch(page, `${THINGS_API}?q=${encodeURIComponent(title)}`)).text.includes(title);

type Cast = { master: Page; person: Page; personId: string; peer: Page };

/** Мастер, человек с меняемой ролью и коллега; в конце человеку возвращается роль «пользователь». */
async function withCast(browser: Browser, page: Page, fn: (cast: Cast) => Promise<void>): Promise<void> {
  test.setTimeout(90_000);
  await ensureInstalled(browser);
  const master = await masterPage(browser);
  try {
    // Роли есть — иначе тест падает здесь, не приглашая второго человека.
    const user = (await rolesOf(master.page)).find((r) => r.builtin === 'user');
    expect(user, 'нет роли коробки «пользователь»').toBeTruthy();
    const person = await rolePerson(browser);
    try {
      await signInAsInvitedUser(page, browser);
      const personId = await idOf(person.page);
      await assignRole(master.page, personId, user!.id);
      try {
        await fn({ master: master.page, person: person.page, personId, peer: page });
      } finally {
        await assignRole(master.page, personId, user!.id);
      }
    } finally {
      await person.context.close();
    }
  } finally {
    await master.context.close();
  }
}

test('Т11.26: в коробке две роли — Мастер и пользователь без особых прав; приглашённый входит пользователем, роли коробки не переименовать, не удалить, Мастером не назначить', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const roles = await rolesOf(master);
    expect(roles.filter((r) => r.builtin !== null).map((r) => r.builtin).sort(), 'роли коробки — не «Мастер» и «пользователь»').toEqual(['master', 'user']);
    // Установка прогона общая: остальные роли могли завести только сами тесты.
    expect(roles.filter((r) => r.builtin === null && !r.name.startsWith(TEST_ROLE_PREFIX)).map((r) => r.name), 'в коробке есть третья роль').toEqual([]);
    const user = roles.find((r) => r.builtin === 'user')!;
    const boss = roles.find((r) => r.builtin === 'master')!;
    expect({ rights: user.rights, upload: user.upload, categoryIds: user.categoryIds }, 'у пользователя есть особые права').toMatchObject({
      rights: { createCategories: false, assignCategories: false, grantAccess: false },
      upload: [],
      categoryIds: [],
    });
    // Прав со временем больше (5.8 добавляет «уведомления безопасности») — у пользователя из них только «создавать скиллы» (6.1, Т11.37).
    expect(Object.entries(user.rights).filter(([k, v]) => v !== false && k !== 'createSkills'), 'у пользователя есть право, которого не было в 5.1').toEqual([]);

    const people = await browserFetch(master, PEOPLE_API);
    const row = parse<{ people: Array<{ id: string; isMaster: boolean; role?: { id: string; builtin: string | null } }> }>(people).people;
    expect(row.find((p) => p.id === personId)?.role, 'приглашённый — не пользователь').toMatchObject({ id: user.id, builtin: 'user' });
    expect(row.find((p) => p.isMaster)?.role?.builtin, 'у Мастера не роль «Мастер»').toBe('master');

    for (const role of [user, boss]) {
      expectError(await send(master, roleApi(role.id), 'PATCH', { name: 'Другое имя' }), 403, 'builtin-role', `переименование роли ${role.builtin}`);
      expectError(await browserFetch(master, roleApi(role.id), { method: 'DELETE' }), 403, 'builtin-role', `удаление роли ${role.builtin}`);
    }
    expectError(await send(master, personRoleApi(personId), 'PUT', { roleId: boss.id }), 403, 'builtin-role', 'назначить роль «Мастер» человеку');
    expectError(await send(master, personRoleApi(await idOf(master)), 'PUT', { roleId: user.id }), 403, 'builtin-role', 'снять роль у Мастера');

    // Пользователь ролями не управляет и категорий не заводит.
    for (const [what, res] of [
      ['список ролей', await browserFetch(person, ROLES_API)],
      ['создание роли', await send(person, ROLES_API, 'POST', { name: 'Своя роль' })],
      ['доступ роли', await send(person, roleAccessApi(user.id), 'PUT', { upload: ['file'] })],
      ['роль себе', await send(person, personRoleApi(personId), 'PUT', { roleId: boss.id })],
      ['категория', await send(person, CATEGORIES_API, 'POST', { name: 'Своя категория' })],
    ] as const) {
      expectError(res, 403, 'forbidden', `пользователь: ${what}`);
    }
  });
});

test('Т11.16, Т16.31, Т11.25, Т16.47: роль открывает категорию вместе с подкатегориями — вещь видна, если открыта хотя бы одна её категория; расшаренное лично добавляется и остаётся после смены роли', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const sales = await newCategory(master, 'Продажи');
    const deals = await newCategory(master, 'Сделки', { parentId: sales.id });
    const hr = await newCategory(master, 'Кадры');
    const make = async (title: string, ids: string[]) => putInto(master, await newThing(master, title), ids, { visibility: 'hidden' });
    const deal = await make('Сделка', [deals.id]);
    const vacancy = await make('Вакансия', [hr.id]);
    const both = await make('Сделка и вакансия', [deals.id, hr.id]);
    const shared = await make('Расшарено лично', [hr.id]);
    for (const t of [deal, vacancy, both, shared]) await expectOpens(person, t, false, `пользователь без доступа, «${t.title}»`);

    const role = await createRole(master, `продажи ${rand()}`, { categoryIds: [sales.id] });
    await assignRole(master, personId, role.id);
    // Права действуют со следующего запроса, без нового входа.
    await expectOpens(person, deal, true, 'вещь в подкатегории открытой категории');
    await expectOpens(person, both, true, 'вещь, у которой открыта одна из двух категорий');
    await expectOpens(person, vacancy, false, 'вещь в закрытой категории');
    await expectOpens(peer, deal, false, 'человек с другой ролью');

    const names = await categoriesOf(person);
    expect(names.map((c) => c.id), 'в списке нет открытой категории или её подкатегории').toEqual(expect.arrayContaining([sales.id, deals.id]));
    expect(names.map((c) => c.id), 'в списке категория, закрытая роли').not.toContain(hr.id);
    const seen = parse<Thing>(await browserFetch(person, `${THINGS_API}/${both.id}`));
    expect(seen.categoryIds, 'у вещи видна закрытая роли категория').toEqual([deals.id]);

    // Роль + личное: доступны оба; роль сняли — осталось личное.
    expect((await browserFetch(master, `${THINGS_API}/${shared.id}/access/${personId}`, { method: 'PUT' })).status, 'Мастер не поделился вещью').toBe(204);
    await expectOpens(person, shared, true, 'расшарено лично');
    await expectOpens(person, deal, true, 'дано ролью после личного');
    await setAccess(master, role.id, { categoryIds: [] });
    await expectOpens(person, deal, false, 'категорию у роли забрали');
    await setAccess(master, role.id, { categoryIds: [sales.id] });
    await expectOpens(person, deal, true, 'категорию роли вернули');
    await assignRole(master, personId, (await rolesOf(master)).find((r) => r.builtin === 'user')!.id);
    await expectOpens(person, deal, false, 'роль сменили');
    await expectOpens(person, shared, true, 'расшаренное лично после смены роли');
  });
});

test('Т11.17, Т11.18: роль грузит в базу только то, что ей разрешено, — иначе отказ; загруженное получает категории, заданные роли, и видно только тем, кому они открыты', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const upload = (kind: string) => send(person, THINGS_API, 'POST', { kind, title: `Загружено ${rand()}` });
    for (const kind of ['record', 'file']) expectError(await upload(kind), 403, 'upload-forbidden', `роль без загрузки: ${kind}`);

    const inbox = await newCategory(master, 'Входящие');
    const role = await createRole(master, `загрузка ${rand()}`, { upload: ['record'], uploadCategoryIds: [inbox.id] });
    await assignRole(master, personId, role.id);
    expectError(await upload('file'), 403, 'upload-forbidden', 'роль с загрузкой записей: file');
    const made = await upload('record');
    expect(made.status, `роль с правом не загрузила запись (${made.text.slice(0, 200)})`).toBe(201);
    const thing = parse<Thing>(made);
    expect(parse<Thing>(await browserFetch(master, `${THINGS_API}/${thing.id}`)).categoryIds, 'загруженное не получило категорию роли').toEqual([inbox.id]);

    await expectOpens(person, thing, true, 'автор');
    await expectOpens(master, thing, true, 'Мастер');
    await expectOpens(peer, thing, false, 'роль, которой загруженное не открыто');
    await withInvitedCategories(master, peer, [inbox.id], () => expectOpens(peer, thing, true, 'роль, которой открыта категория загруженного'));
    await expectOpens(peer, thing, false, 'доступ к категории загруженного забран');

    await setAccess(master, role.id, { upload: [] });
    expectError(await upload('record'), 403, 'upload-forbidden', 'право загрузки забрано');
  });
});

test('Т11.16, Т11.17: роль с правом давать доступ открывает другим ролям категории и загрузку, но не своей; роли не заводит, не назначает и прав не раздаёт', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const area = await newCategory(master, 'Отдел');
    const own = await createRole(master, `доступ ${rand()}`, {}, { grantAccess: true });
    const other = await createRole(master, `чужая ${rand()}`);
    await assignRole(master, personId, own.id);

    expect((await rolesOf(person)).map((r) => r.id), 'с правом давать доступ не виден список ролей').toEqual(expect.arrayContaining([own.id, other.id]));
    await setAccess(person, other.id, { categoryIds: [area.id], upload: ['file'], uploadCategoryIds: [area.id] });
    const now = (await rolesOf(master)).find((r) => r.id === other.id) as Role;
    expect({ categoryIds: now.categoryIds, upload: now.upload, uploadCategoryIds: now.uploadCategoryIds }, 'доступ роли не записан').toEqual({
      categoryIds: [area.id],
      upload: ['file'],
      uploadCategoryIds: [area.id],
    });
    expectError(await send(person, roleAccessApi(own.id), 'PUT', { categoryIds: [area.id] }), 403, 'own-role', 'доступ своей роли');
    // И в обход: ветку, закрытую своей роли, нельзя перенести под категорию, которая ей открыта (#249, решение 7945359239).
    const opened = await newCategory(master, 'Открыта своей роли');
    await setAccess(master, own.id, { categoryIds: [opened.id] });
    expect((await send(master, roleApi(own.id), 'PATCH', { rights: { grantAccess: true, createCategories: true } })).status, 'права роли не поставлены').toBe(200);
    const closed = await newCategory(person, 'Закрыта своей роли');
    expectError(await send(person, `${CATEGORIES_API}/${closed.id}`, 'PATCH', { parentId: opened.id }), 403, 'own-role', 'перенос ветки под категорию своей роли');
    for (const [what, res] of [
      ['создать роль', await send(person, ROLES_API, 'POST', { name: `${TEST_ROLE_PREFIX}лишняя` })],
      ['дать права роли', await send(person, roleApi(other.id), 'PATCH', { rights: { grantAccess: true } })],
      ['сменить себе роль', await send(person, personRoleApi(personId), 'PUT', { roleId: other.id })],
    ] as const) {
      expectError(res, 403, 'forbidden', what);
    }
  });
});

// Дополнение к 5.1 — #249, 7948821509 и 7948855470. Сама страница раздела для такой роли — экраны 5.3.
test('Т11.16, Т11.17, Т04.11: роль с правом давать доступ видит плитку «Система», но остальные адреса раздела ей закрыты; без права плитки нет; свою роль человек узнаёт из сведений о себе', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const roleId = async (who: Page) => parse<{ roleId?: string | null }>(await browserFetch(who, '/api/me')).roleId;
    const user = (await rolesOf(master)).find((r) => r.builtin === 'user')!;
    expect(await roleId(person), 'в сведениях о себе не роль «пользователь»').toBe(user.id);
    expect(await roleId(master), 'у Мастера в сведениях о себе есть роль').toBeNull();

    const plain = await createRole(master, `без доступа ${rand()}`, {}, { createCategories: true, assignCategories: true });
    const access = await createRole(master, `вход в Систему ${rand()}`, {}, { grantAccess: true });
    for (const [role, tile] of [
      [plain, 0],
      [access, 1],
    ] as const) {
      await assignRole(master, personId, role.id);
      expect(await roleId(person), 'в сведениях о себе не та роль').toBe(role.id);
      await person.goto(HOME);
      await expect(person.getByTestId('tile-cabinet'), 'главный экран не открылся').toBeVisible();
      await expect(person.getByTestId('tile-system'), tile ? 'с правом давать доступ нет плитки «Система»' : 'без права есть плитка «Система»').toHaveCount(tile);
      // Право давать доступ остального раздела не открывает. Список людей, задания, копии, ключ личного.
      for (const path of [PEOPLE_API, JOBS_API, BACKUPS_API, PERSONAL_KEY_API]) {
        expect((await browserFetch(person, path)).status, `роль «${role.name}»: ${path} не закрыт`).toBe(403);
      }
      expect((await send(person, '/api/appearance', 'PUT', {})).status, `роль «${role.name}»: оформление не закрыто`).toBe(403);
    }
  });
});

test('Т16.28, Т16.47: Мастер даёт человеку право присваивать категорию и заводить в ней подкатегории — только в этой ветке; вещей право не открывает, забранное не действует', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const branch = await newCategory(master, 'Ветка');
    const outside = await newCategory(master, 'Вне ветки');
    const mine = await newThing(person, 'Своя вещь');
    const masters = await putInto(master, await newThing(master, 'Вещь Мастера'), [branch.id], { visibility: 'hidden' });
    const assign = (ids: string[]) => send(person, `${THINGS_API}/${mine.id}`, 'PATCH', { categoryIds: ids });
    const sub = (parentId?: string) => send(person, CATEGORIES_API, 'POST', { name: `Подкатегория ${rand()}`, ...(parentId ? { parentId } : {}) });
    // Категорию, которой человек не видит, он назвать не может (400), видимую без права — запрещено (403); #249, 7944775341.
    expectError(await assign([branch.id]), 400, 'bad-category', 'без права: присвоить');
    expectError(await sub(branch.id), 403, 'forbidden', 'без права: завести подкатегорию');
    expectError(await send(master, personRightApi(branch.id, await idOf(master)), 'PUT', { assign: true, createSub: true }), 400, 'bad-person', 'право на категорию самому Мастеру');

    const give = await send(master, personRightApi(branch.id, personId), 'PUT', { assign: true, createSub: true });
    expect(give.status, `право человеку не дано (${give.text.slice(0, 200)})`).toBeLessThan(300);
    expect((await categoriesOf(person)).find((c) => c.id === branch.id), 'человек не видит категорию, на которую дали право').toMatchObject({ canAssign: true, canCreateSub: true });
    const made = await sub(branch.id);
    expect(made.status, `подкатегория в своей ветке не заведена (${made.text.slice(0, 200)})`).toBe(201);
    const child = parse<Category>(made);
    expect(child, 'подкатегория не в той ветке или не своя').toMatchObject({ parentId: branch.id, own: true });
    const put = await assign([branch.id, child.id]);
    expect(put.status, `категории ветки не присвоены (${put.text.slice(0, 200)})`).toBe(200);
    expect(parse<Thing>(put).categoryIds.sort(), 'у вещи не те категории').toEqual([branch.id, child.id].sort());
    await expectOpens(person, masters, false, 'право на категорию открыло чужую вещь в ней');
    expectError(await assign([branch.id, outside.id]), 400, 'bad-category', 'присвоить категорию вне ветки');
    expectError(await sub(outside.id), 400, 'bad-parent', 'подкатегория вне ветки');
    expectError(await sub(), 403, 'forbidden', 'категория в корне');

    const take = await browserFetch(master, personRightApi(branch.id, personId), { method: 'DELETE' });
    expect(take.status, `право не забрано (${take.text.slice(0, 200)})`).toBeLessThan(300);
    expectError(await sub(branch.id), 403, 'forbidden', 'право забрано: подкатегория');
    const fresh = await newThing(person, 'Ещё одна');
    expectError(await send(person, `${THINGS_API}/${fresh.id}`, 'PATCH', { categoryIds: [branch.id] }), 400, 'bad-category', 'право забрано: присвоить');
  });
});

test('Т16.40, Т16.41: вещь получает видимость категории, когда попадает в неё; из нескольких — самую закрытую, от родителя — тоже; снятие категории и смена её видимости вещь не открывают', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master }) => {
    const open = await newCategory(master, 'Публичная', { visibility: 'public' });
    const closed = await newCategory(master, 'Скрытая', { visibility: 'hidden' });
    const plain = await newCategory(master, 'Без видимости');
    const under = await newCategory(master, 'Под публичной', { parentId: open.id });

    const thing = await newThing(master, 'Вещь', { visibility: 'hidden' });
    expect((await putInto(master, thing, [plain.id])).visibility, 'категория без видимости изменила вещь').toBe('hidden');
    expect((await putInto(master, thing, [open.id])).visibility, 'вещь не получила видимость категории').toBe('public');
    expect((await putInto(master, thing, [open.id, closed.id])).visibility, 'из двух категорий взята не самая закрытая видимость').toBe('hidden');
    expect((await putInto(master, thing, [open.id])).visibility, 'снятие скрытой категории открыло вещь').toBe('hidden');

    const inherited = await newThing(master, 'В подкатегории', { visibility: 'hidden' });
    expect((await putInto(master, inherited, [under.id])).visibility, 'подкатегория не взяла видимость ближайшей сверху').toBe('public');
    const change = await send(master, `${CATEGORIES_API}/${open.id}`, 'PATCH', { visibility: 'hidden' });
    expect(change.status, `видимость категории не изменена (${change.text.slice(0, 200)})`).toBe(200);
    expect(parse<Thing>(await browserFetch(master, `${THINGS_API}/${inherited.id}`)).visibility, 'смена видимости категории изменила вещь, которая уже в ней').toBe('public');

    // Вручную видимость меняет тот, кто вправе менять вещь, — и названное явно главнее категории.
    const manual = await send(master, `${THINGS_API}/${thing.id}`, 'PATCH', { visibility: 'public' });
    expect(parse<Thing>(manual).visibility, 'видимость вещи не меняется вручную').toBe('public');
    const named = await newThing(master, 'Названо явно', { visibility: 'hidden' });
    expect((await putInto(master, named, [closed.id], { visibility: 'public' })).visibility, 'явно названная видимость уступила категории').toBe('public');
  });
});

test('Т16.42, Т11.20: «личное» на категорию ставит только её автор, Мастер на чужую не может; категория и вещь в ней закрыты от других, но не от Мастера; личный чат закрыт и от него', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const role = await createRole(master, `категории ${rand()}`, {}, { createCategories: true, assignCategories: true });
    await assignRole(master, personId, role.id);
    const own = await newCategory(person, 'Моё');
    // Вещь Мастера, открытая роли: пока категория обычная, человек вправе её поставить; «личную» на чужую вещь — нет.
    const common = await newCategory(master, 'Общая');
    await setAccess(master, role.id, { categoryIds: [common.id] });
    const foreign = await putInto(master, await newThing(master, 'Вещь Мастера'), [common.id], { visibility: 'hidden' });
    await putInto(person, foreign, [common.id, own.id]);
    await putInto(person, foreign, [common.id]);
    const byMaster = await send(master, `${CATEGORIES_API}/${own.id}`, 'PATCH', { visibility: 'personal' });
    expectError(byMaster, 403, 'forbidden', 'Мастер ставит «личное» на чужую категорию');
    const byAuthor = await send(person, `${CATEGORIES_API}/${own.id}`, 'PATCH', { visibility: 'personal' });
    expect(byAuthor.status, `автор не поставил «личное» на свою категорию (${byAuthor.text.slice(0, 200)})`).toBe(200);
    expect(parse<Category>(byAuthor).visibility).toBe('personal');
    expectError(await send(person, `${THINGS_API}/${foreign.id}`, 'PATCH', { categoryIds: [common.id, own.id] }), 403, 'forbidden', 'своя «личная» категория на чужую вещь (#249, решение 7945359239)');
    expect(parse<Thing>(await browserFetch(master, `${THINGS_API}/${foreign.id}`)), 'отказ изменил чужую вещь').toMatchObject({ visibility: 'hidden', categoryIds: [common.id] });

    const thing = await putInto(person, await newThing(person, 'Рабочая вещь'), [own.id]);
    expect(thing.visibility, 'вещь не стала личной вместе с категорией').toBe('personal');
    await expectOpens(master, thing, true, 'Мастер и личная рабочая вещь');
    expect((await categoriesOf(master)).map((c) => c.id), 'Мастер не видит чужую личную категорию').toContain(own.id);
    // Даже роль, которой категория открыта, личного не видит (Т16.24).
    await withInvitedCategories(master, peer, [own.id], async () => {
      await expectOpens(peer, thing, false, 'роль с доступом к категории и чужая личная вещь');
      expect((await categoriesOf(peer)).map((c) => c.id), 'чужая личная категория видна другому').not.toContain(own.id);
    });

    // Личный чат — личное по происхождению: Мастеру закрыт (Т11.20).
    const chatId = await createChatApi(person);
    const absent = await browserFetch(master, `${THINGS_API}/00000000-0000-4000-8000-000000000000`);
    const chat = await browserFetch(master, `${THINGS_API}/${chatId}`);
    expect({ status: chat.status, text: chat.text }, 'Мастер отличает чужой личный чат от несуществующей вещи').toEqual({ status: 404, text: absent.text });
  });
});

// --- Запрос доступа к вещи (карточка 5.5, #253) ---
// Договор — 7945444432, решение тимлида — 7945596812, объём — #252, 7945592000. Тесты стоят в этом файле, потому что тоже
// меняют роль человеку. Просит «коллега» (peer), отвечают Мастер, автор и человек с ролью, которая открывает категорию
// вещи и вправе присваивать категории. Пределы (20 запросов в час, 24 часа после отказа) — исполнителя; первый здесь не
// выбирается: на прогон у коллеги меньше десяти запросов. Чаты сейчас все личные, поэтому Т11.27 проверена только отказом:
// чужой чат неотличим от несуществующего. Экраны — свои карточки. Пометки — «5.5».

const ACCESS_REQUESTS_API = '/api/access-requests';
const requestApi = (id: string) => `${ACCESS_REQUESTS_API}/${id}`;
const askApi = (thingId: string) => `${THINGS_API}/${thingId}/access-requests`;
const accessApi = (thingId: string) => `${THINGS_API}/${thingId}/access`;

type AccessRequest = {
  id: string;
  thing: { id: string; kind: string; title: string };
  requester: { id: string; email: string };
  state: 'open' | 'granted' | 'denied';
  createdAt: string;
  decidedAt: string | null;
  decidedBy: { id: string; email: string } | null;
};
type SystemNotice = { id: string; code: string; params: { requestId?: string; thing?: { id: string; title: string }; person?: { id: string }; by?: { id: string } } };

/** Попросить доступ; вернуть новый запрос. */
async function ask(page: Page, thing: Thing): Promise<AccessRequest> {
  const res = await send(page, askApi(thing.id), 'POST');
  expect(res.status, `запрос доступа не создан (${res.text.slice(0, 200)})`).toBe(201);
  return parse<{ request: AccessRequest }>(res).request;
}

/** Системные уведомления человека по этому запросу с кодом code. */
async function noticesAbout(page: Page, code: string, requestId: string): Promise<SystemNotice[]> {
  const res = await browserFetch(page, `${NOTIFICATIONS_API}?kind=system&limit=100`);
  expect(res.status, 'уведомления не читаются').toBe(200);
  return parse<{ notifications: SystemNotice[] }>(res).notifications.filter((n) => n.code === code && n.params?.requestId === requestId);
}

async function expectOneNotice(page: Page, code: string, requestId: string, who: string): Promise<SystemNotice> {
  await expect.poll(async () => (await noticesAbout(page, code, requestId)).length, { message: `${who}: уведомление ${code} не одно` }).toBe(1);
  return (await noticesAbout(page, code, requestId))[0]!;
}

/** Записи журнала action об этой вещи (Мастер). */
async function journalAbout(master: Page, action: string, thingId: string): Promise<unknown[]> {
  const res = await browserFetch(master, `${JOURNAL_API}?action=${encodeURIComponent(action)}&pageSize=100`);
  expect(res.status, 'журнал не читается').toBe(200);
  return parse<{ entries: Array<{ action: string }> }>(res).entries.filter((e) => e.action === action && JSON.stringify(e).includes(thingId));
}

async function requestsOf(page: Page, query: string): Promise<string[]> {
  const res = await browserFetch(page, `${ACCESS_REQUESTS_API}?${query}`);
  expect(res.status, `список запросов ?${query} не читается (${res.text.slice(0, 200)})`).toBe(200);
  const body = parse<{ items?: AccessRequest[]; requests?: AccessRequest[] }>(res);
  return (body.items ?? body.requests ?? []).map((r) => r.id);
}

const statusOf = async (page: Page, thing: Thing) => (await browserFetch(page, `${THINGS_API}/${thing.id}`)).status;

/** Категория Мастера и роль человека, которая её открывает и вправе присваивать категории. */
async function withResponder(cast: Cast): Promise<{ category: Category; role: Role }> {
  const category = await newCategory(cast.master, 'Договоры');
  const role = await createRole(cast.master, `отвечает ${rand()}`, { categoryIds: [category.id] }, { assignCategories: true });
  await assignRole(cast.master, cast.personId, role.id);
  return { category, role };
}

test('Т11.23, Т11.24, Т11.29, Т11.30, Т11.31, Т11.34: публичную вещь без доступа видно названием, доступ к ней просят один раз; уведомление получают все, кто вправе дать; ответили двое сразу — засчитан один, доступ открыт и его можно забрать', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId, peer } = cast;
    const { category } = await withResponder(cast);
    const thing = await putInto(master, await newThing(master, 'Договор'), [category.id], { visibility: 'public' });
    const peerId = await idOf(peer);
    const masterId = await idOf(master);

    const closed = await browserFetch(peer, `${THINGS_API}/${thing.id}`);
    expectError(closed, 403, 'forbidden', 'вещь без доступа');
    expect(parse(closed), 'без доступа не названа вещь или есть лишний запрос').toMatchObject({ thing: { id: thing.id, kind: 'artifact', title: thing.title }, request: null });

    const request = await ask(peer, thing);
    expect(request, 'запрос не о той вещи или не открыт').toMatchObject({ thing: { id: thing.id, title: thing.title }, requester: { id: peerId }, state: 'open', decidedAt: null, decidedBy: null });
    const again = await send(peer, askApi(thing.id), 'POST');
    expect({ status: again.status, id: parse<{ request: AccessRequest }>(again).request?.id }, 'повторный запрос не вернул прежний').toEqual({ status: 200, id: request.id });
    expect(parse<{ request: AccessRequest | null }>(await browserFetch(peer, `${THINGS_API}/${thing.id}`)).request?.id, 'у вещи не видно моего запроса').toBe(request.id);
    for (const [who, p] of [['Мастер', master], ['человек с правом на категорию', person]] as const) {
      const notice = await expectOneNotice(p, 'access.requested', request.id, who);
      expect(notice.params, `${who}: в уведомлении не та вещь или не тот человек`).toMatchObject({ thing: { id: thing.id, title: thing.title }, person: { id: peerId } });
      expect(await requestsOf(p, 'state=open'), `${who}: запроса нет среди ждущих ответа`).toContain(request.id);
    }
    expect(await requestsOf(peer, 'mine=1'), 'просивший не видит своего запроса').toContain(request.id);
    expect(await requestsOf(peer, 'state=open'), 'просивший видит свой запрос среди тех, на которые вправе ответить').not.toContain(request.id);
    expect(await statusOf(peer, thing), 'доступ открылся до ответа').toBe(403);

    const answers = await Promise.all([master, person].map((p) => send(p, `${requestApi(request.id)}/grant`, 'POST')));
    expect(answers.map((r) => r.status).sort(), 'из двух ответов сразу засчитан не один').toEqual([200, 409]);
    const won = parse<{ request: AccessRequest }>(answers.find((r) => r.status === 200)!).request;
    const late = answers.find((r) => r.status === 409)!;
    expect(won, 'запрос не выдан').toMatchObject({ id: request.id, state: 'granted' });
    expect([masterId, personId], 'решил не тот, кто отвечал').toContain(won.decidedBy?.id);
    expectError(late, 409, 'already-decided', 'второй ответ');
    expect(parse<{ request: AccessRequest }>(late).request, 'опоздавшему не сказано, кто уже ответил').toMatchObject({ state: 'granted', decidedBy: { id: won.decidedBy!.id } });
    const told = await expectOneNotice(peer, 'access.granted', request.id, 'просивший');
    expect(told.params, 'просившему не сказано, что и кто открыл').toMatchObject({ thing: { id: thing.id }, by: { id: won.decidedBy!.id } });
    expect(await statusOf(peer, thing), 'после выдачи вещь не открывается').toBe(200);
    expectError(await send(peer, askApi(thing.id), 'POST'), 409, 'already-open', 'запрос к открытой вещи');

    // Выданное видно тем, кто вправе давать, и забирается любым из них.
    const list = await browserFetch(person, accessApi(thing.id));
    expect(list.status, `выданные доступы не читаются (${list.text.slice(0, 200)})`).toBe(200);
    expect(list.text, 'в выданных доступах нет просившего').toContain(peerId);
    expectError(await browserFetch(peer, accessApi(thing.id)), 403, 'forbidden', 'выданные доступы читает тот, кто их не даёт');
    expect((await browserFetch(person, `${accessApi(thing.id)}/${peerId}`, { method: 'DELETE' })).status, 'доступ по запросу не забран человеком с правом на категорию').toBe(204);
    expect(await statusOf(peer, thing), 'после возврата вещь открывается').toBe(403);
    for (const action of ['access.requested', 'thing.access-granted', 'thing.access-revoked']) {
      expect((await journalAbout(master, action, thing.id)).length, `в журнале не одна запись ${action}`).toBe(1);
    }
  });
});

test('Т11.33: автор отказал — просивший узнаёт об этом, вещь закрыта, сразу просить снова нельзя; другая вещь того же автора от этого не зависит', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const thing = await newThing(person, 'Черновик', { visibility: 'public' });
    const other = await newThing(person, 'Другой черновик', { visibility: 'public' });
    const request = await ask(peer, thing);
    await expectOneNotice(person, 'access.requested', request.id, 'автор');
    await expectOneNotice(master, 'access.requested', request.id, 'Мастер');
    const denied = await send(person, `${requestApi(request.id)}/deny`, 'POST');
    expect(denied.status, `отказ не принят (${denied.text.slice(0, 200)})`).toBe(200);
    expect(parse<{ request: AccessRequest }>(denied).request).toMatchObject({ state: 'denied', decidedBy: { id: personId } });
    expect((await expectOneNotice(peer, 'access.denied', request.id, 'просивший')).params).toMatchObject({ thing: { id: thing.id }, by: { id: personId } });
    expect(await noticesAbout(peer, 'access.granted', request.id), 'после отказа пришла выдача').toEqual([]);
    expect(await statusOf(peer, thing), 'после отказа вещь открывается').toBe(403);
    expectError(await send(master, `${requestApi(request.id)}/grant`, 'POST'), 409, 'already-decided', 'выдать после отказа');

    const soon = await send(peer, askApi(thing.id), 'POST');
    expectError(soon, 409, 'recently-denied', 'запрос сразу после отказа');
    expect(Date.parse(parse<{ retryAt: string }>(soon).retryAt), 'не сказано, когда можно просить снова').toBeGreaterThan(Date.now());
    const second = await ask(peer, other);
    expect(second.id, 'отказ по одной вещи закрыл другую').not.toBe(request.id);
    expect((await journalAbout(master, 'access.denied', thing.id)).length, 'в журнале не одна запись об отказе').toBe(1);
    expect((await send(person, `${requestApi(second.id)}/deny`, 'POST')).status).toBe(200);
  });
});

test('Т11.23, Т11.27, Т11.34: скрытую, чужую личную вещь и чужой чат запросить нельзя — ответ как на несуществующую; чужой запрос не прочитать, а ответить может только тот, кто вправе в момент ответа', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await withCast(browser, page, async (cast) => {
    const { master, person, personId, peer } = cast;
    const ghost = await send(peer, askApi('00000000-0000-4000-8000-000000000000'), 'POST');
    expectError(ghost, 404, 'not-found', 'несуществующая вещь');
    const hidden = await newThing(master, 'Скрытое', { visibility: 'hidden' });
    const personal = await newThing(person, 'Личное', { visibility: 'personal' });
    for (const [what, id] of [['скрытая', hidden.id], ['чужая личная', personal.id], ['чужой чат', await createChatApi(person)]] as const) {
      const res = await send(peer, askApi(id), 'POST');
      expect({ status: res.status, text: res.text }, `${what}: ответ отличается от ответа на несуществующую`).toEqual({ status: 404, text: ghost.text });
    }

    // Роль открывает категорию, но присваивать категории не вправе: ответить нельзя, запроса не видно.
    const category = await newCategory(master, 'Отчёты');
    const role = await createRole(master, `читает ${rand()}`, { categoryIds: [category.id] });
    await assignRole(master, personId, role.id);
    const thing = await putInto(master, await newThing(master, 'Отчёт'), [category.id], { visibility: 'public' });
    const request = await ask(peer, thing);
    await expectOneNotice(master, 'access.requested', request.id, 'Мастер');
    const missing = await browserFetch(person, requestApi('00000000-0000-4000-8000-000000000000'));
    const expectNoSay = async (what: string) => {
      const res = await browserFetch(person, requestApi(request.id));
      expect({ status: res.status, text: res.text }, `${what}: запрос виден`).toEqual({ status: 404, text: missing.text });
      expect((await send(person, `${requestApi(request.id)}/grant`, 'POST')).status < 300, `${what}: ответ принят`).toBe(false);
      expect(parse<{ request: AccessRequest }>(await browserFetch(master, requestApi(request.id))).request.state, `${what}: запрос решён`).toBe('open');
    };
    expect(await noticesAbout(person, 'access.requested', request.id), 'уведомление ушло тому, кто не вправе дать доступ').toEqual([]);
    await expectNoSay('роль без права присваивать');
    expect((await send(peer, `${requestApi(request.id)}/grant`, 'POST')).status < 300, 'просивший выдал доступ сам себе').toBe(false);

    // Право появилось — запрос виден; забрали — ответить уже нельзя.
    const rights = (assignCategories: boolean) => send(master, roleApi(role.id), 'PATCH', { rights: { assignCategories } });
    expect((await rights(true)).status).toBe(200);
    expect((await browserFetch(person, requestApi(request.id))).status, 'с правом на категорию запрос не виден').toBe(200);
    expect((await rights(false)).status).toBe(200);
    await expectNoSay('право забрали');
    expect((await send(master, `${requestApi(request.id)}/deny`, 'POST')).status).toBe(200);
  });
});

test('Т11.32, Т11.35: автор поделился вещью, пока запрос ждал, — запрос считается выданным; доступ только к этой вещи; категория и видимость сменились — выданный по запросу доступ остался и виден у вещи', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const category = await newCategory(master, 'Общее');
    const role = await createRole(master, `общее ${rand()}`, { categoryIds: [category.id] });
    await assignRole(master, personId, role.id);
    const make = async (title: string) => putInto(master, await newThing(master, title), [category.id], { visibility: 'public' });
    const thing = await make('Регламент');
    const neighbour = await make('Соседний регламент');
    const peerId = await idOf(peer);
    const request = await ask(peer, thing);
    expect((await browserFetch(master, `${accessApi(thing.id)}/${peerId}`, { method: 'PUT' })).status, 'вещью не поделились').toBe(204);
    expect(parse<{ request: AccessRequest }>(await browserFetch(peer, requestApi(request.id))).request.state, 'запрос не закрыт выдачей').toBe('granted');
    await expectOneNotice(peer, 'access.granted', request.id, 'просивший');
    expect(await statusOf(peer, thing), 'вещь не открылась').toBe(200);
    expect(await statusOf(peer, neighbour), 'доступ к одной вещи открыл соседнюю из той же категории').toBe(403);

    expect(await statusOf(person, thing), 'роль с категорией вещи её не открывает').toBe(200);

    const closed = await newCategory(master, 'Закрытое', { visibility: 'hidden' });
    expect((await putInto(master, thing, [closed.id])).visibility, 'вещь не стала скрытой').toBe('hidden');
    expect(await statusOf(peer, thing), 'после смены категории и видимости выданный доступ пропал').toBe(200);
    expect(await statusOf(person, thing), 'роль с прежней категорией всё ещё открывает вещь').toBe(404);
    await setAccess(master, role.id, { categoryIds: [closed.id] });
    expect(await statusOf(person, thing), 'роль с новой категорией вещь не открывает').toBe(200);
    const list = await browserFetch(master, accessApi(thing.id));
    const rows = parse<unknown>(list);
    const items = (Array.isArray(rows) ? rows : ((rows as { items?: unknown[] }).items ?? [])) as Array<{ person: { id: string }; byRequest: boolean; grantedBy?: unknown; grantedAt?: string }>;
    expect(items.map((r) => [r.person.id, r.byRequest]), 'выданный по запросу доступ не виден у вещи').toEqual([[peerId, true]]);
    expect(Number.isNaN(Date.parse(items[0]?.grantedAt ?? '')), 'не сказано, когда выдан доступ').toBe(false);
  });
});

// Карточка 5.6 (#268): загрузка прямо в базу — договор 7947819782, решение тимлида 7947833253, п. 1. Поиск и отбор — в
// base.spec.ts; здесь то, для чего человеку меняют роль. Пометка «5.6».
test('Т11.17, Т11.18, Т16.09: файл прямо в базу загружает только роль с правом на файлы — иначе отказ и в базе его нет; загруженный получает категории роли и виден только тем, кому они открыты', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const bytes = Buffer.from(`содержимое ${rand()}`, 'utf8');
    const refused = `Без права ${rand()}.txt`;
    expectError(await uploadToBase(person, refused, bytes), 403, 'upload-forbidden', 'роль без загрузки');

    const inbox = await newCategory(master, 'Входящие файлы');
    const role = await createRole(master, `загрузка файлов ${rand()}`, { upload: ['record'], uploadCategoryIds: [inbox.id] });
    await assignRole(master, personId, role.id);
    expectError(await uploadToBase(person, refused, bytes), 403, 'upload-forbidden', 'роль с загрузкой только записей');
    for (const who of [person, master]) expect(await titled(who, refused), 'файл, в загрузке которого отказано, попал в базу').toBe(false);

    await setAccess(master, role.id, { upload: ['file'] });
    const made = await uploadToBase(person, `По праву ${rand()}.txt`, bytes);
    expect(made.status, `роль с правом не загрузила файл (${made.text.slice(0, 200)})`).toBe(201);
    const file = parse<FileCard>(made);
    const card = await browserFetch(person, `/api/files/${file.id}`);
    expect(parse<FileCard>(card), 'источник файла — не загрузка в базу').toMatchObject({ source: 'base-upload', authorId: personId });
    // Другим файл виден после обработки (5.8): ждём её конца, без неё он готов сразу.
    await expect.poll(async () => parse<FileCard>(await browserFetch(person, `/api/files/${file.id}`)).state, { message: 'файл не обработан', timeout: 60_000 }).toBe('ready');

    const thing = { id: file.id, title: file.name } as Thing;
    expect(parse<Thing>(await browserFetch(master, `${THINGS_API}/${file.id}`)).categoryIds, 'файл не получил категорию роли').toEqual([inbox.id]);
    await expectOpens(person, thing, true, 'автор');
    await expectOpens(master, thing, true, 'Мастер');
    await expectOpens(peer, thing, false, 'роль, которой файл не открыт');
    await withInvitedCategories(master, peer, [inbox.id], () => expectOpens(peer, thing, true, 'роль, которой открыта категория файла'));

    await setAccess(master, role.id, { upload: [] });
    expectError(await uploadToBase(person, refused, bytes), 403, 'upload-forbidden', 'право загрузки забрано');
  });
});

// --- Экраны ролей и категорий (5.3) ---
// Метки и перечень (а)–(л) — #270, 7948810665; решение тимлида 7948821147; объём — #252, 7948821837. Экран меняет, итог
// сверяется с сервером и глазами человека, которому роль поставили. Пометка «5.3».

const at = (page: Page, testid: string, attrs: Record<string, string>): Locator =>
  page.locator(`[data-testid="${testid}"]${Object.entries(attrs).map(([k, v]) => `[data-${k}="${v}"]`).join('')}`);

async function openScreen(page: Page, path: string, testid: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByTestId(testid), `экран ${path} не открылся`).toBeVisible({ timeout: 15_000 });
}

/** Поставить или снять галочку и дождаться, что сервер это записал. */
async function toggle(page: Page, box: Locator, on: boolean, what: string): Promise<void> {
  const saved = page.waitForResponse((r) => r.request().method() !== 'GET' && new URL(r.url()).pathname.startsWith('/api/system/roles'), { timeout: 5_000 });
  await box.setChecked(on);
  expect((await saved).status(), `${what}: сервер не принял`).toBeLessThan(300);
  await expect(box, `${what}: галочка вернулась`).toBeChecked({ checked: on });
}

/** Почта человека из списка людей Мастера. */
const emailOf = async (master: Page, id: string): Promise<string> => parse<{ people: Array<{ id: string; email: string }> }>(await browserFetch(master, PEOPLE_API)).people.find((p) => p.id === id)!.email;

const newRoleName = () => `${TEST_ROLE_PREFIX}экран ${rand()}`;

test('Т11.26: экран «Роли» — две роли коробки; у Мастера права включены и заперты, роль «пользователь» не переименовать и не удалить', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master }) => {
    await openScreen(master, SYSTEM, 'system-room-roles');
    await master.getByTestId('system-room-roles').click();
    await expect(master.getByTestId('system-roles'), 'комната «Роли» не открыла экран').toBeVisible();
    const roles = await rolesOf(master);
    await expect(master.getByTestId('role-row'), 'в списке не все роли').toHaveCount(roles.length);
    for (const kind of ['master', 'user']) await expect(at(master, 'role-row', { builtin: kind }), `в списке нет роли коробки ${kind}`).toHaveCount(1);

    const screenOf = (kind: string) => rolePage(roles.find((r) => r.builtin === kind)!.id);
    const RIGHTS = ['createCategories', 'assignCategories', 'grantAccess', 'securityNotices'];
    await openScreen(master, screenOf('master'), 'role-page');
    for (const right of RIGHTS) {
      await expect(master.getByTestId(`role-right-${right}`), `у Мастера не включено право ${right}`).toBeChecked();
      await expect(master.getByTestId(`role-right-${right}`), `у Мастера право ${right} не заперто`).toBeDisabled();
    }
    await openScreen(master, screenOf('user'), 'role-page');
    for (const right of RIGHTS) await expect(master.getByTestId(`role-right-${right}`), `у пользователя право ${right} заперто`).toBeEnabled();
    for (const id of ['role-rename', 'role-delete']) await expect(master.getByTestId(id), `у роли «пользователь» есть ${id}`).toHaveCount(0);
  });
});

test('Т11.25, Т11.26: Мастер заводит роль на экране и назначает её в «Людях» — после перезагрузки она на месте; занятую роль не удалить, свободную можно', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const user = (await rolesOf(master)).find((r) => r.builtin === 'user')!;
    const personEmail = await emailOf(master, personId);
    const name = newRoleName();
    await openScreen(master, SYSTEM_ROLES, 'system-roles');
    await master.getByTestId('role-new-name').fill(name);
    await master.getByTestId('role-create').click();
    await expect.poll(async () => (await rolesOf(master)).some((r) => r.name === name), { message: 'роль не создана' }).toBe(true);
    const role = (await rolesOf(master)).find((r) => r.name === name)!;

    const inPeople = () => master.getByTestId('people-person').filter({ hasText: personEmail }).getByTestId('people-role');
    const give = async (roleId: string) => {
      await openScreen(master, SYSTEM_PEOPLE, 'people-list');
      await inPeople().selectOption(roleId);
      await expect.poll(async () => parse<{ roleId?: string }>(await browserFetch(person, '/api/me')).roleId, { message: 'роль из «Людей» человеку не назначена' }).toBe(roleId);
    };
    await give(role.id);
    await master.reload();
    await expect(inPeople(), 'после перезагрузки у человека другая роль').toHaveAttribute('data-role', role.id, { timeout: 15_000 });
    await openScreen(master, SYSTEM_ROLES, 'system-roles');
    await expect(at(master, 'role-row', { id: role.id }), 'у роли не то число людей').toHaveAttribute('data-people', '1');

    const remove = async () => {
      await openScreen(master, rolePage(role.id), 'role-page');
      await master.getByTestId('role-delete').click();
      await master.getByTestId('role-delete-confirm').click();
    };
    await remove();
    await expect(master.getByTestId('role-error'), 'нет причины, почему занятую роль не удалить').toHaveAttribute('data-error', 'role-in-use');
    expect((await rolesOf(master)).some((r) => r.id === role.id), 'занятая роль удалена').toBe(true);
    await give(user.id);
    await remove();
    await expect.poll(async () => (await rolesOf(master)).some((r) => r.id === role.id), { message: 'свободная роль не удалена' }).toBe(false);
  });
});

test('Т16.31, Т16.47, Т11.16: галочка роли у категории открывает вещь в подкатегории, у подкатегории галочка стоит и заперта; сняли — вещь снова закрыта', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const parent = await newCategory(master, 'Экран: отдел');
    const child = await newCategory(master, 'Экран: подотдел', { parentId: parent.id });
    const thing = await putInto(master, await newThing(master, 'В подотделе'), [child.id]);
    const role = await createRole(master, `доступ на экране ${rand()}`);
    await assignRole(master, personId, role.id);
    await expectOpens(person, thing, false, 'до галочки');

    await openScreen(master, SYSTEM_ACCESS, 'access-matrix');
    const cell = (category: string) => at(master, 'access-cell', { role: role.id, category });
    await toggle(master, cell(parent.id), true, 'доступ к категории');
    await expect(cell(child.id), 'у подкатегории нет галочки от родителя').toBeChecked();
    await expect(cell(child.id), 'галочка от родителя не заперта').toBeDisabled();
    await expect(cell(child.id), 'не сказано, что доступ — от родителя').toHaveAttribute('data-inherited', /.+/);
    await expect(cell(child.id)).not.toHaveAttribute('data-inherited', 'false');
    await expectOpens(person, thing, true, 'роли открыта категория выше');
    await toggle(master, cell(parent.id), false, 'снять доступ');
    await expect(cell(child.id), 'галочка от родителя осталась').not.toBeChecked();
    await expectOpens(person, thing, false, 'доступ снят');
  });
});

test('Т11.17, Т11.18: «Загрузка в базу» на экране — без галочки роль запись не создаёт, с галочкой создаёт, и та получает категорию роли', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const inbox = await newCategory(master, 'Экран: входящие');
    const role = await createRole(master, `загрузка на экране ${rand()}`);
    await assignRole(master, personId, role.id);
    const upload = () => send(person, THINGS_API, 'POST', { kind: 'record', title: `С экрана ${rand()}` });
    expectError(await upload(), 403, 'upload-forbidden', 'до галочки');

    await openScreen(master, SYSTEM_ACCESS, 'access-matrix');
    const block = at(master, 'access-upload', { role: role.id });
    await toggle(master, block.getByTestId('access-upload-record'), true, 'загрузка записей');
    await toggle(master, block.locator(`[data-testid="access-upload-category"][data-category="${inbox.id}"]`), true, 'категория загруженного');
    const made = await upload();
    expect(made.status, `с галочкой запись не создана (${made.text.slice(0, 200)})`).toBe(201);
    expect(parse<Thing>(await browserFetch(master, `${THINGS_API}/${parse<Thing>(made).id}`)).categoryIds, 'запись не получила категорию роли').toEqual([inbox.id]);
  });
});

/** Строка категории в дереве; вложенные могут лежать внутри, поэтому кнопка — первая. */
const branch = (page: Page, id: string, testid: string): Locator => at(page, 'category', { id }).getByTestId(testid).first();

test('Т16.28: Мастер на экране заводит категорию с подкатегорией и даёт человеку право создавать внутри — человек создаёт подкатегорию', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    await openScreen(master, SYSTEM_ACCESS_CATEGORIES, 'categories-tree');
    const named = async (name: string) => {
      await expect.poll(async () => (await categoriesOf(master)).some((c) => c.name === name), { message: `категория «${name}» не создана` }).toBe(true);
      return (await categoriesOf(master)).find((c) => c.name === name)!;
    };
    const [top, inner] = [`Экран: филиал ${rand()}`, `Экран: склад ${rand()}`];
    await master.getByTestId('category-new-name').first().fill(top);
    await master.getByTestId('category-create').first().click();
    const parent = await named(top);
    await branch(master, parent.id, 'category-add-sub').click();
    await master.getByTestId('category-new-name').last().fill(inner);
    await master.getByTestId('category-create').last().click();
    const child = await named(inner);
    expect(child.parentId, 'подкатегория создана не внутри').toBe(parent.id);
    await expect(at(master, 'category', { id: child.id, parent: parent.id }), 'подкатегории нет в дереве').toBeVisible();

    const sub = () => send(person, CATEGORIES_API, 'POST', { name: `От человека ${rand()}`, parentId: parent.id });
    expect((await sub()).status, 'человек без права создал подкатегорию').toBeGreaterThanOrEqual(400);
    // Люди категории — часть её правки (category-edit).
    await branch(master, parent.id, 'category-edit').click();
    await expect(master.getByTestId('category-people'), 'нет списка людей категории').toBeVisible();
    await master.getByTestId('category-person-add').selectOption(personId);
    const row = at(master, 'category-person', { id: personId });
    await row.getByTestId('category-person-create').check();
    await row.getByTestId('category-person-save').click();
    await expect.poll(async () => (await sub()).status, { message: 'с правом с экрана человек не создаёт подкатегорию' }).toBe(201);
  });
});

test('Т16.47: удаление категории с вещами — второй шаг с их числом; вещи остаются без категории', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master }) => {
    const category = await newCategory(master, 'Экран: удалить');
    const things = [await newThing(master, 'Первая'), await newThing(master, 'Вторая')];
    for (const t of things) await putInto(master, t, [category.id]);
    await openScreen(master, SYSTEM_ACCESS_CATEGORIES, 'categories-tree');
    await branch(master, category.id, 'category-delete').click();
    const confirm = master.getByTestId('category-delete-confirm');
    await confirm.click();
    await expect(confirm, 'нет второго шага с числом вещей').toHaveAttribute('data-things', '2');
    expect((await categoriesOf(master)).some((c) => c.id === category.id), 'категория удалена до второго подтверждения').toBe(true);
    await confirm.click();
    await expect.poll(async () => (await categoriesOf(master)).some((c) => c.id === category.id), { message: 'категория не удалена' }).toBe(false);
    for (const t of things) {
      const left = await browserFetch(master, `${THINGS_API}/${t.id}`);
      expect(left.status, 'вещь удалена вместе с категорией').toBe(200);
      expect(parse<Thing>(left).categoryIds, 'у вещи осталась удалённая категория').toEqual([]);
    }
  });
});

test('Т16.40, Т16.42: видимость категории ставится на экране и переходит на вещь; у чужой категории нет выбора «личное»', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const role = await createRole(master, `свои категории ${rand()}`, {}, { createCategories: true });
    await assignRole(master, personId, role.id);
    const [own, foreign] = [await newCategory(master, 'Экран: своя'), await newCategory(person, 'Экран: чужая')];
    await openScreen(master, SYSTEM_ACCESS_CATEGORIES, 'categories-tree');
    const options = async (id: string) => {
      await branch(master, id, 'category-edit').click();
      const select = master.getByTestId('category-visibility');
      await expect(select, 'у категории нет выбора видимости').toBeVisible();
      return select.locator('option').evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
    };
    expect(await options(foreign.id), 'у чужой категории есть выбор «личное»').not.toContain('personal');
    await master.reload();
    expect(await options(own.id), 'у своей категории нет выбора «личное»').toContain('personal');
    await master.getByTestId('category-visibility').selectOption('hidden');
    await master.getByTestId('category-save').click();
    await expect(at(master, 'category', { id: own.id }), 'видимость категории не сменилась').toHaveAttribute('data-visibility', 'hidden');
    const thing = await newThing(master, 'Публичная до категории', { visibility: 'public' });
    expect((await putInto(master, thing, [own.id])).visibility, 'вещь в скрытой категории не скрыта').toBe('hidden');
  });
});

test('Т11.16, Т11.17: роль с правом давать доступ видит в «Системе» одну комнату «Доступ к базе», свой столбец ей заперт; без права экранов ролей и доступа нет', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const area = await newCategory(master, 'Экран: общий');
    const own = await createRole(master, `даёт доступ ${rand()}`, {}, { grantAccess: true });
    const other = await createRole(master, `получает доступ ${rand()}`);
    await assignRole(master, personId, own.id);
    await openScreen(person, SYSTEM, 'system-room-baseAccess');
    await expect(person.locator('[data-testid^="system-room-"]'), 'роли с правом давать доступ открыты другие комнаты').toHaveCount(1);
    await person.getByTestId('system-room-baseAccess').click();
    await expect(person.getByTestId('access-matrix'), 'комната «Доступ к базе» не открыла экран').toBeVisible({ timeout: 15_000 });
    await expect(at(person, 'access-cell', { role: own.id, category: area.id }), 'свой столбец не заперт').toBeDisabled();
    await toggle(person, at(person, 'access-cell', { role: other.id, category: area.id }), true, 'доступ чужой роли');
    expect((await rolesOf(master)).find((r) => r.id === other.id)?.categoryIds, 'доступ чужой роли не записан').toEqual([area.id]);

    for (const [who, path, testid] of [
      [person, SYSTEM_ROLES, 'system-roles'],
      [peer, SYSTEM_ROLES, 'system-roles'],
      [peer, SYSTEM_ACCESS, 'system-access'],
    ] as const) {
      await who.goto(path);
      await expect(who, `${path} без права не увёл на главный экран`).toHaveURL(new RegExp(`${HOME}$`), { timeout: 15_000 });
      await expect(who.getByTestId(testid), `${path} открыт без права`).toHaveCount(0);
    }
  });
});

type Event = { id: string; messageId?: string; code?: string; params?: Record<string, unknown> };
const eventsOf = async (page: Page): Promise<Event[]> => {
  const res = await browserFetch(page, `${NOTIFICATIONS_API}?kind=system&limit=100`);
  expect(res.status, 'уведомления не читаются').toBe(200);
  return parse<{ notifications: Event[] }>(res).notifications;
};

/** Чат уведомлений человека (4.1). */
async function noticeChat(page: Page): Promise<string> {
  const chatId = parse<{ notifications?: { chatId?: string } }>(await browserFetch(page, AGENTS_API)).notifications?.chatId;
  expect(chatId, 'у человека нет чата уведомлений').toBeTruthy();
  return chatId!;
}

test('Т14.06: опция «уведомления безопасности» ставится роли на экране — человек с ней получает событие безопасности, без неё нет', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    test.setTimeout(150_000);
    const role = await createRole(master, `безопасность ${rand()}`);
    await assignRole(master, personId, role.id);
    // Событие — файл, пойманный в базе Мастера: у него нет предела «раз в час», как у события о входах, а имя отличает случай.
    const attack = async (): Promise<string> => {
      const name = `Сигнатура ${rand()}.txt`;
      parse<{ id: string }>(await uploadToBase(master, name, eicar()));
      await expect.poll(() => got(master, name), { message: 'Мастеру не пришло событие безопасности', timeout: 60_000 }).toBe(true);
      return name;
    };
    const got = async (who: Page, name: string) => (await eventsOf(who)).some((e) => e.code === 'security.file-blocked' && e.params?.['name'] === name);

    expect(await got(person, await attack()), 'событие безопасности пришло роли без опции').toBe(false);

    await openScreen(master, rolePage(role.id), 'role-page');
    await toggle(master, master.getByTestId('role-right-securityNotices'), true, 'уведомления безопасности');
    await master.reload();
    await expect(master.getByTestId('role-right-securityNotices'), 'после перезагрузки опция не стоит').toBeChecked({ timeout: 15_000 });
    const after = await attack();
    await expect.poll(() => got(person, after), { message: 'роли с опцией событие безопасности не пришло', timeout: 10_000 }).toBe(true);
  });
});

test('Т17.19, Т17.04, Т17.08, Т17.24: событие о закрытом файле в чате уведомлений Мастера — обычный файл назван, личный без имени; загрузившему ни события, ни слова о проверке', async ({ browser, page }) => {
  test.setTimeout(150_000);
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  const master = await masterPage(browser);
  try {
    await signInAsInvitedUser(page, browser);
    await allowUpload(master.page, page);
    const home = await noticeChat(master.page);
    const uploads: Array<[string, string, (name: string) => Promise<{ id: string }>]> = [
      ['обычный', `Договор ${rand()}.txt`, async (name) => parse<{ id: string }>(await uploadToBase(page, name, eicar()))],
      ['личный', `Дневник ${rand()}.txt`, async (name) => uploadOk(page, await createChatApi(page), name, eicar())],
    ];
    const blocked = master.page.locator('[data-testid="chat-event"][data-code="security.file-blocked"]');
    for (const [kind, name, upload] of uploads) {
      const seen = new Set((await eventsOf(master.page)).map((e) => e.id));
      const { id } = await upload(name);
      // Соседний файл тестов в это же время ловит свои файлы: берём событие о своём, а не последнее.
      const own = async () =>
        (await eventsOf(master.page)).find((e) => !seen.has(e.id) && e.code === 'security.file-blocked' && (kind === 'обычный' ? e.params?.['name'] === name : e.params?.['personal'] === true));
      await expect.poll(async () => (await own()) !== undefined, { message: `${kind} файл: Мастеру нет события`, timeout: 60_000 }).toBe(true);
      const messageId = (await own())?.messageId;
      expect(messageId, `${kind} файл: событие без сообщения в чате`).toBeTruthy();
      await master.page.goto(chatPage(home));
      const event = master.page.locator(`[data-testid="chat-message"][data-id="${messageId}"]`).getByTestId('chat-event');
      await expect(event, `${kind} файл: события нет в чате уведомлений`).toBeVisible({ timeout: 15_000 });
      const text = () => event.innerText();
      if (kind === 'обычный') await expect.poll(text, { message: 'обычный файл в событии не назван' }).toContain(name);
      else await expect.poll(async () => (await blocked.allInnerTexts()).some((t) => t.includes(name) || t.includes(id)), { message: 'личный файл назван в событии' }).toBe(false);
      expect(await text(), `${kind} файл: на экране код события или пустое поле вместо слов`).not.toMatch(/security\.|undefined|\bnull\b/);
    }
    expect((await eventsOf(page)).filter((e) => e.code?.startsWith('security.')), 'загрузившему пришло событие безопасности').toEqual([]);
    const mine = await noticeChat(page);
    await page.goto(chatPage(mine));
    await expect(page.getByTestId('chat-page'), 'чат уведомлений загрузившего не открылся').toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="chat-event"][data-code^="security."]'), 'загрузившему показано событие безопасности').toHaveCount(0);
  } finally {
    await master.context.close();
  }
});

test('Т11.01, Т16.40: на телефоне 390 px по-украински роли, доступ и категории — без боковой прокрутки', async ({ browser }) => {
  test.setTimeout(90_000);
  await ensureInstalled(browser);
  const { context, page } = await masterPage(browser);
  try {
    const role = await createRole(page, `с телефона ${rand()}`);
    const parent = await newCategory(page, 'Телефон: очень длинное название категории верхнего уровня');
    await newCategory(page, 'Телефон: вложенная', { parentId: parent.id });
    await page.setViewportSize({ width: 390, height: 844 });
    // Язык Мастера общий для соседних файлов тестов: на сервере не меняем, подменяем в ответе только этой вкладке.
    await page.route('**/api/me', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...((await res.json()) as object), language: 'uk' } });
    });
    for (const [path, testid] of [
      [SYSTEM_ROLES, 'system-roles'],
      [rolePage(role.id), 'role-page'],
      [SYSTEM_ACCESS, 'access-role-select'],
      [SYSTEM_ACCESS_CATEGORIES, 'categories-tree'],
    ] as const) {
      await openScreen(page, path, testid);
      await expect.poll(() => page.evaluate(() => document.documentElement.lang), { message: `${path}: страница не по-украински` }).toBe('uk');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path}: страница шире экрана, есть боковая прокрутка`).toBeLessThanOrEqual(1);
    }
  } finally {
    await context.close();
  }
});

// --- Экраны запроса доступа (5.7) ---
// Метки и перечень (ж)–(к) — #271, 7948843863; решение тимлида и объём — #252, 7948855809. Экран файла в чате — в
// stage3/chat.spec.ts. Пометка «5.7».

/** Открыть вещь, к которой нет доступа: на экране «нет доступа»; named — видно ли её название. */
async function openClosed(page: Page, id: string, named: boolean): Promise<Locator> {
  await page.goto(thingPage(id));
  const wall = page.getByTestId('no-access');
  await expect(wall, 'нет экрана «нет доступа»').toBeVisible({ timeout: 15_000 });
  await expect(wall, named ? 'закрытая вещь не названа' : 'вещь, которой человек не видит, названа').toHaveAttribute('data-named', String(named));
  return wall;
}

/** Последний запрос доступа к вещи в чате уведомлений человека. */
async function requestCard(page: Page, title: string): Promise<Locator> {
  const home = await noticeChat(page);
  await page.goto(chatPage(home));
  const card = page.getByTestId('access-request').filter({ hasText: title }).last();
  await expect(card, 'в чате уведомлений нет запроса').toBeVisible({ timeout: 15_000 });
  return card;
}

test('Т11.24, Т11.29, Т11.30, Т11.32, Т11.34, Т11.35: на экране закрытой вещи человек просит доступ, оба вправе дать видят запрос; один дал — просивший открывает вещь, второй видит, кто ответил; доступ видно на вещи и его можно забрать', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId, peer } = cast;
    const { category } = await withResponder(cast);
    const thing = await putInto(master, await newThing(master, 'Экран: смета'), [category.id], { visibility: 'public' });
    const peerId = await idOf(peer);
    const wall = await openClosed(peer, thing.id, true);
    await expect(wall, 'на экране нет названия закрытой вещи').toContainText(thing.title);
    await peer.getByTestId('access-ask').click();
    await expect(peer.getByTestId('access-asked'), 'нет «Запрос отправлен»').toBeVisible();
    await peer.reload();
    await expect(peer.getByTestId('access-asked'), 'после перезагрузки открытого запроса не видно').toBeVisible({ timeout: 15_000 });
    await expect(peer.getByTestId('access-ask'), 'открытый запрос можно отправить снова').toHaveCount(0);

    // Карточка у Мастера открыта до ответа второго: после перезагрузки она знает, кто ответил.
    const [atMaster, atPerson] = [await requestCard(master, thing.title), await requestCard(person, thing.title)];
    for (const card of [atMaster, atPerson]) await expect(card, 'запрос не ждёт ответа').toHaveAttribute('data-state', 'open');
    await atPerson.getByTestId('access-grant').click();
    await expect(atPerson, 'после «Дать доступ» запрос не выдан').toHaveAttribute('data-state', 'granted');
    await master.reload();
    await expect(atMaster, 'второму получателю не видно, что запрос решён').toHaveAttribute('data-state', 'granted', { timeout: 15_000 });
    await expect(atMaster.getByTestId('access-decided-by'), 'не сказано, кто ответил').toContainText(await emailOf(master, personId));
    await expect(atMaster.getByTestId('access-grant'), 'решённый запрос можно выдать ещё раз').toHaveCount(0);

    await peer.goto(thingPage(thing.id));
    await expect(peer.getByTestId('thing-title'), 'просивший не открыл вещь после выдачи').toContainText(thing.title, { timeout: 15_000 });
    await master.goto(thingPage(thing.id));
    const given = at(master, 'thing-access-person', { id: peerId });
    await expect(given, 'на вещи не видно, кому дан доступ').toBeVisible({ timeout: 15_000 });
    await expect(given, 'не сказано, что доступ дан по запросу').toHaveAttribute('data-by-request', 'true');
    await given.getByTestId('thing-access-revoke').click();
    await expect(given, 'забранный доступ остался в списке').toHaveCount(0);
    await openClosed(peer, thing.id, true);
  });
});

test('Т11.33: отказ на экране — просивший видит ответ, повторный запрос сразу не проходит и сказано почему', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, peer }) => {
    const thing = await newThing(master, 'Экран: отказ', { visibility: 'public' });
    await openClosed(peer, thing.id, true);
    await peer.getByTestId('access-ask').click();
    await expect(peer.getByTestId('access-asked'), 'нет «Запрос отправлен»').toBeVisible();
    const card = await requestCard(master, thing.title);
    await card.getByTestId('access-deny').click();
    await expect(card, 'после «Отказать» запрос не закрыт отказом').toHaveAttribute('data-state', 'denied');
    const home = await noticeChat(peer);
    await peer.goto(chatPage(home));
    await expect(peer.locator('[data-testid="chat-event"][data-code="access.denied"]').last(), 'просивший не видит отказа').toContainText(thing.title, { timeout: 15_000 });
    await openClosed(peer, thing.id, true);
    await peer.getByTestId('access-ask').click();
    await expect(peer.getByTestId('access-ask-error'), 'повтор сразу после отказа: не та причина').toHaveAttribute('data-error', 'recently-denied');
  });
});

test('Т11.27, Т16.39: скрытая вещь и вещь, которой нет, на экране одинаковы — без названия и без кнопки «Попросить доступ»', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, peer }) => {
    const hidden = await newThing(master, 'Экран: скрытая', { visibility: 'hidden' });
    const texts: string[] = [];
    for (const id of [hidden.id, randomUUID()]) {
      const wall = await openClosed(peer, id, false);
      texts.push((await wall.innerText()).trim());
      await expect(peer.getByTestId('access-ask'), 'к невидимой вещи предлагают просить доступ').toHaveCount(0);
      expect((await peer.locator('body').innerText()).includes(hidden.title), 'на экране название скрытой вещи').toBe(false);
    }
    expect(texts[0], 'скрытая вещь на экране отличается от несуществующей').toBe(texts[1]);
  });
});

// --- Скилл на полке, сервер (карточка 6.1, #292) ---
// Договор — 7960010007, решение тимлида — 7960025159, уточнение по ТЗ ред. 601 (Т16.49, Т16.50, Т11.37) — 7960090709; поле «когда применять»
// (Т10.47) — #292, 7987217248; имя права createSkills — 7963018365.
// Стоят в этом файле, потому что меняют роль человеку. Автор — «человек» без права присваивать категории. Экран «Полка»,
// применение агентом, версии, загрузка файлов и передача — свои карточки. Гонки и сбой журнала — тесты разработчика.
// Пометка «6.1».

const shareWith = async (owner: Page, thing: Thing, personId: string) =>
  expect((await browserFetch(owner, `${accessApi(thing.id)}/${personId}`, { method: 'PUT' })).status, 'вещью не поделились').toBe(204);

const SKILLS_API = '/api/skills';
const skillApi = (id: string) => `${SKILLS_API}/${id}`;

type Skill = Thing & { kind: string; type: string; text: string; whenToUse?: string | null; revision: number; mine: boolean; canEdit: boolean; author: { id: string; email: string } };

const postSkill = (page: Page, body: Record<string, unknown>) => send(page, SKILLS_API, 'POST', body);

async function newSkill(page: Page, body: Record<string, unknown>): Promise<Skill> {
  const res = await postSkill(page, { title: `Скилл ${rand()}`, text: 'Отвечай коротко.', visibility: 'hidden', categoryIds: [], ...body });
  expect(res.status, `скилл не создан (${res.text.slice(0, 200)})`).toBe(201);
  return parse<Skill>(res);
}

async function skillOf(page: Page, id: string): Promise<Skill> {
  const res = await browserFetch(page, skillApi(id));
  expect(res.status, `скилл не открывается (${res.text.slice(0, 200)})`).toBe(200);
  return parse<Skill>(res);
}

async function skillsOf(page: Page, query = ''): Promise<Skill[]> {
  const res = await browserFetch(page, `${SKILLS_API}?limit=200${query}`);
  expect(res.status, `список скиллов не читается (${res.text.slice(0, 200)})`).toBe(200);
  return parse<{ items: Skill[] }>(res).items;
}

/** Убрать категории, которые человек завёл сам: своя категория автору доступна при любой роли. Подкатегории — раньше. */
async function dropOwnCategories(person: Page): Promise<void> {
  for (;;) {
    const own = (await categoriesOf(person)).filter((c) => c.own);
    const leaf = own.find((c) => !own.some((x) => x.parentId === c.id));
    if (!leaf) return;
    const path = `${CATEGORIES_API}/${leaf.id}`;
    const res = await browserFetch(person, path, { method: 'DELETE' });
    const done = res.status === 409 ? await browserFetch(person, `${path}?things=${parse<{ count?: number }>(res).count ?? 0}`, { method: 'DELETE' }) : res;
    expect(done.status, `подготовка: своя категория не удалена (${done.text.slice(0, 200)})`).toBe(204);
  }
}

/** Роль без права присваивать категории, которой открыты новые категории; назначена человеку. */
async function authorWith(cast: Cast, names: string[]): Promise<{ categories: Category[]; role: Role }> {
  const categories: Category[] = [];
  for (const name of names) categories.push(await newCategory(cast.master, name));
  const role = await createRole(cast.master, `пишет скиллы ${rand()}`, { categoryIds: categories.map((c) => c.id) });
  await assignRole(cast.master, cast.personId, role.id);
  return { categories, role };
}

test('Т10.15, Т10.47, Т16.49: человек без права присваивать категории создаёт свой скилл с текстом, «когда применять», категорией и видимостью, правит текст и сам меняет категорию — но только на доступную его роли; в журнале текста нет', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId } = cast;
    const { categories: [sales, hr] } = await authorWith(cast, ['Продажи', 'Кадры']);
    const closed = await newCategory(master, 'Закрытая', { visibility: 'hidden' });
    const [before, after] = [`прежний текст ${rand()}`, `новый текст ${rand()}`];
    const skill = await newSkill(person, { text: before, categoryIds: [sales!.id] });
    expect(skill, 'созданный скилл не тот').toMatchObject({ kind: 'skill', text: before, visibility: 'hidden', categoryIds: [sales!.id], mine: true, canEdit: true, author: { id: personId } });

    expect(skill.whenToUse ?? null, '«когда применять» не названо, а чем-то заполнено').toBeNull();
    const whenToUse = `Когда просят отчёт ${rand()}`;
    const edited = await send(person, skillApi(skill.id), 'PATCH', { revision: skill.revision, text: after, whenToUse });
    expect(edited.status, `текст не исправлен (${edited.text.slice(0, 200)})`).toBe(200);
    const now = await skillOf(person, skill.id);
    expect(now, 'после правки открывается не то').toMatchObject({ text: after, title: skill.title, whenToUse });
    expect((await skillsOf(person, '&mine=true')).find((s) => s.id === skill.id)?.whenToUse, 'в списке нет «когда применять»').toBe(whenToUse);
    expect(now.revision, 'номер правки не вырос').toBeGreaterThan(skill.revision);

    expect((await putInto(person, skill, [hr!.id])).categoryIds, 'автор не сменил категорию своему скиллу').toEqual([hr!.id]);
    expect((await send(person, `${THINGS_API}/${skill.id}`, 'PATCH', { categoryIds: [closed.id] })).status, 'скиллу поставлена категория, закрытая от роли автора').toBeGreaterThanOrEqual(400);
    expect((await postSkill(person, { title: `Скилл ${rand()}`, text: 'x', visibility: 'hidden', categoryIds: [closed.id] })).status, 'скилл создан в категории, закрытой от роли автора').toBe(400);
    expect((await skillOf(person, skill.id)).categoryIds, 'отказ сменил категорию').toEqual([hr!.id]);

    for (const action of ['thing.created', 'thing.changed']) {
      const entries = await journalAbout(master, action, skill.id);
      expect(entries.length, `в журнале нет записи ${action}`).toBeGreaterThan(0);
      for (const text of [before, after]) expect(JSON.stringify(entries).includes(text), `${action}: в журнале текст скилла`).toBe(false);
    }
  });
});

test('Т19.03, Т16.50: без видимости скилл не создаётся, без категории — только когда роли автора не доступна ни одна; видимость даёт и категория', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { role } = await authorWith(cast, []);
    await dropOwnCategories(person);
    const title = () => `Скилл ${rand()}`;
    const alone = await newSkill(person, { visibility: 'hidden', categoryIds: [] });
    expect(alone.categoryIds, 'скилл без доступных категорий получил категорию').toEqual([]);
    expectError(await postSkill(person, { title: title(), text: 'x', categoryIds: [] }), 400, 'bad-visibility', 'без категорий и без видимости');

    const category = await newCategory(master, 'Общая', { visibility: 'public' });
    const plain = await newCategory(master, 'Без видимости');
    await setAccess(master, role.id, { categoryIds: [category.id, plain.id] });
    const mine = async () => (await skillsOf(person, '&mine=true')).map((s) => s.id).sort();
    const had = await mine();
    expectError(await postSkill(person, { title: title(), text: 'x', visibility: 'hidden', categoryIds: [] }), 400, 'bad-category', 'категория есть, но не выбрана');
    expectError(await postSkill(person, { title: title(), text: 'x', categoryIds: [plain.id] }), 400, 'bad-visibility', 'видимость не названа и не получена');
    expect(await mine(), 'после отказа в списке появился скилл').toEqual(had);

    const given = await postSkill(person, { title: title(), text: 'x', categoryIds: [category.id] });
    expect(given.status, `скилл с видимостью от категории не создан (${given.text.slice(0, 200)})`).toBe(201);
    expect(parse<Skill>(given).visibility, 'видимость не от категории').toBe('public');
    expect((await putInto(person, alone, [plain.id])).categoryIds, 'автор не поставил категорию скиллу, созданному без неё').toEqual([plain.id]);
  });
});

test('Т10.04: в списке скиллов только те, что человек открывает; скилл, которым поделились, стоит с хозяином и только читается', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId } = cast;
    const masterId = await idOf(master);
    const category = await newCategory(master, 'Скиллы Мастера');
    const hidden = await newSkill(master, { categoryIds: [category.id] });
    const open = await newSkill(master, { categoryIds: [category.id], visibility: 'public' });
    const listedFor = async (id: string) => (await skillsOf(person)).find((s) => s.id === id);
    for (const s of [hidden, open]) expect(await listedFor(s.id), `${s.visibility}: чужой скилл без доступа стоит в списке`).toBeUndefined();
    expect((await browserFetch(person, skillApi(hidden.id))).status, 'чужой скрытый скилл отличим от несуществующего').toBe(404);
    const named = await browserFetch(person, skillApi(open.id));
    expectError(named, 403, 'forbidden', 'чужой публичный скилл без доступа');
    expect(named.text.includes(open.text), 'без доступа отдан текст скилла').toBe(false);

    await shareWith(master, hidden, personId);
    expect(await listedFor(hidden.id), 'скилл, которым поделились, не в списке или без хозяина').toMatchObject({ title: hidden.title, mine: false, canEdit: false, author: { id: masterId } });
    expect((await skillsOf(person, '&mine=true')).map((s) => s.id), 'чужой скилл среди своих').not.toContain(hidden.id);
    const read = await skillOf(person, hidden.id);
    expect(read.text, 'текст скилла не читается').toBe(hidden.text);
    expectError(await send(person, skillApi(hidden.id), 'PATCH', { revision: read.revision, text: 'чужая правка' }), 403, 'forbidden', 'правка чужого скилла');
    expect((await skillOf(master, hidden.id)).text, 'чужая правка записана').toBe(hidden.text);
  });
});

test('Т10.28, Т10.32, Т10.33: двух своих скиллов с одним именем не бывает — ни при создании, ни при переименовании, и в другой категории тоже; свободное имя подсказано; у другого человека такое имя может быть', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [first, second] } = await authorWith(cast, ['Первая', 'Вторая']);
    const title = `Отчёт ${rand()}`;
    const report = await newSkill(person, { title, categoryIds: [first!.id] });
    const body = (name: string, category = first!) => ({ title: name, text: 'x', visibility: 'hidden', categoryIds: [category.id] });
    const taken = await postSkill(person, body(`  ${title.toUpperCase()} `));
    expectError(taken, 409, 'name-taken', 'то же имя другим регистром и с пробелами');
    const { suggestion } = parse<{ suggestion?: string }>(taken);
    expect(suggestion, 'свободное имя не подсказано').toBeTruthy();
    expectError(await postSkill(person, body(title, second!)), 409, 'name-taken', 'то же имя в другой категории');
    const other = await newSkill(person, body(suggestion!));
    expect(other.title, 'подсказанное имя не взято').toBe(suggestion);
    const category = await newCategory(master, 'Мастера');
    expect((await newSkill(master, { title, categoryIds: [category.id] })).title, 'у другого человека то же имя не принято').toBe(title);

    expectError(await send(person, skillApi(other.id), 'PATCH', { revision: other.revision, title }), 409, 'name-taken', 'переименование скилла в занятое имя');
    expectError(await send(person, `${THINGS_API}/${other.id}`, 'PATCH', { title }), 409, 'name-taken', 'переименование вещи в занятое имя');
    expect((await skillOf(person, other.id)).title, 'отказ сменил имя').toBe(suggestion);
    expect((await skillOf(person, report.id)).title, 'прежний скилл потерял имя').toBe(title);
  });
});

test('Т09.72: две правки скилла от одного номера — записана первая, второй сказано, что скилл изменился, и дан нынешний текст', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Правки']);
    const skill = await newSkill(person, { categoryIds: [category!.id] });
    const edit = (who: Page, text: string) => send(who, skillApi(skill.id), 'PATCH', { revision: skill.revision, text });
    expect((await edit(person, 'первая правка')).status, 'первая правка не принята').toBe(200);
    const late = await edit(master, 'вторая правка');
    expectError(late, 409, 'changed', 'правка от прежнего номера');
    expect(parse<{ skill?: Skill }>(late).skill?.text, 'не показан нынешний текст').toBe('первая правка');
    const now = await skillOf(person, skill.id);
    expect(now.text, 'вторая правка затёрла первую').toBe('первая правка');
    expect((await send(master, skillApi(skill.id), 'PATCH', { revision: now.revision, text: 'вторая правка' })).status, 'правка от нового номера не принята').toBe(200);
  });
});

test('Т10.03, Т16.34: «плагин» и скилл в обход полки не создаются; тип скиллу ставит Система', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Типы']);
    const made = [await newSkill(person, { categoryIds: [category!.id] }), await newSkill(person, { categoryIds: [category!.id] })];
    expect(made[0]!.type, 'у скилла нет типа').toBeTruthy();
    expect(made[1]!.type, 'у двух скиллов разный тип').toBe(made[0]!.type);
    for (const kind of ['plugin', 'skill']) {
      const title = `В обход ${rand()}`;
      expect((await send(person, THINGS_API, 'POST', { kind, title })).status, `вещь вида ${kind} создана общим адресом`).toBe(400);
      expect(await titled(person, title), `вещь вида ${kind} осталась в списке`).toBe(false);
    }
  });
});

test('Т11.37: право создавать скиллы включено у роли «пользователь» и у новых ролей; без него новый скилл не создать, а прежний свой правится', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category], role } = await authorWith(cast, ['Права']);
    const roles = await rolesOf(master);
    for (const r of [roles.find((x) => x.builtin === 'user')!, roles.find((x) => x.id === role.id)!]) {
      expect((r.rights as Role['rights'] & { createSkills?: boolean }).createSkills, `у роли «${r.name}» право создавать скиллы выключено`).toBe(true);
    }
    const skill = await newSkill(person, { categoryIds: [category!.id] });
    expect((await send(master, roleApi(role.id), 'PATCH', { rights: { createSkills: false } })).status, 'право не снято').toBe(200);
    expectError(await postSkill(person, { title: `Скилл ${rand()}`, text: 'x', visibility: 'hidden', categoryIds: [category!.id] }), 403, 'forbidden', 'создание без права');
    expect((await send(person, THINGS_API, 'POST', { kind: 'artifact', title: `Артефакт ${rand()}` })).status, 'артефакт создан без того же права').toBe(403);
    const edited = await send(person, skillApi(skill.id), 'PATCH', { revision: skill.revision, text: 'правка без права создавать' });
    expect(edited.status, `прежний свой скилл не правится (${edited.text.slice(0, 200)})`).toBe(200);
  });
});

// Слова владельца 24.12 (#439): личный скилл Мастеру закрыт. Договор — 8028175315 и 8028194607: «поделились — читает, но не правит» и «личное ставит
// только автор» — решения тимлида. Пометка «6.70»; агент Мастера и включение себе — stage3/chat.spec.ts, их закрывают 6.51 и 6.61.
test('Т07.57, Т11.20: чужой личный скилл Мастеру закрыт целиком — не открывается, не читается и не правится, версий, списков и поиска нет, как у несуществующего; хозяин поделился — Мастер читает, но не правит; забрал доступ — снова закрыт', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Личные скиллы']);
    const masterId = await idOf(master);
    const skill = await newSkill(person, { text: `правило ${rand()}`, visibility: 'personal', categoryIds: [category!.id] });
    const ghost = '00000000-0000-4000-8000-000000000000';
    const asked = async (id: string) => {
      const all: BrowserResponse[] = [];
      for (const path of [skillApi(id), `${skillApi(id)}/versions`, `${skillApi(id)}/versions/${skill.revision}`, `${THINGS_API}/${id}`]) all.push(await browserFetch(master, path));
      all.push(await send(master, skillApi(id), 'PATCH', { revision: skill.revision, text: 'правка Мастера' }), await send(master, `${THINGS_API}/${id}`, 'PATCH', { visibility: 'public' }));
      all.push(await send(master, `${skillApi(id)}/versions/${skill.revision}/restore`, 'POST', { revision: skill.revision }), await send(master, `${skillApi(id)}/seen`, 'PUT', { revision: skill.revision }));
      return all.map((res) => ({ status: res.status, text: res.text }));
    };
    const inLists = async () => {
      const found = await browserFetch(master, `/api/base?q=${encodeURIComponent(skill.title)}`);
      expect(found.status, 'поиск не отвечает').toBe(200);
      return { skills: (await skillsOf(master)).some((s) => s.id === skill.id), things: await titled(master, skill.title), search: found.text.includes(skill.id) };
    };
    const closed = async (when: string) => {
      const answers = await asked(skill.id);
      expect(answers.map((a) => a.status), `${when}: чужой личный скилл Мастеру не закрыт`).toEqual(answers.map(() => 404));
      expect(answers, `${when}: ответ отличается от ответа на несуществующий`).toEqual(await asked(ghost));
      expect(await inLists(), `${when}: скилл в списках Мастера`).toEqual({ skills: false, things: false, search: false });
    };
    await closed('не поделились');

    await shareWith(person, skill, masterId);
    expect((await skillOf(master, skill.id)).text, 'поделились, а скилл не читается').toBe(skill.text);
    expect(await inLists(), 'поделились, а в списках скилла нет').toEqual({ skills: true, things: true, search: true });
    expectError(await send(master, skillApi(skill.id), 'PATCH', { revision: skill.revision, text: 'правка Мастера' }), 403, 'forbidden', 'Мастер правит личный скилл, которым с ним поделились');
    expectError(await send(master, `${THINGS_API}/${skill.id}`, 'PATCH', { visibility: 'public' }), 403, 'forbidden', 'Мастер меняет видимость личного скилла');

    expect((await browserFetch(person, `${accessApi(skill.id)}/${masterId}`, { method: 'DELETE' })).status, 'доступ не забран').toBeLessThan(300);
    await closed('доступ забрали');
    expect(await skillOf(person, skill.id), 'автору его скилл изменился или закрылся').toMatchObject({ text: skill.text, visibility: 'personal', revision: skill.revision });
  });
});

test('Т07.57, Т16.24: «личным» скилл делает только автор — Мастеру отказ, и скилл прежний; имя личного скилла в журнале Мастеру не названо, запись о нём есть', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Чьё личное']);
    const work = await newSkill(person, { categoryIds: [category!.id] });
    expectError(await send(master, `${THINGS_API}/${work.id}`, 'PATCH', { visibility: 'personal' }), 403, 'forbidden', 'Мастер сделал чужой скилл личным');
    expect((await skillOf(master, work.id)).visibility, 'после отказа видимость другая').toBe('hidden');
    expect((await send(person, `${THINGS_API}/${work.id}`, 'PATCH', { visibility: 'personal' })).status, 'автор не сделал свой скилл личным').toBe(200);
    expectError(await browserFetch(master, skillApi(work.id)), 404, 'not-found', 'скилл стал личным, а Мастеру открыт');

    const names = [`Личный zq${rand()}`, `Переименован zq${rand()}`] as const;
    const skill = await newSkill(person, { title: names[0], visibility: 'personal', categoryIds: [category!.id] });
    expect((await send(person, skillApi(skill.id), 'PATCH', { revision: skill.revision, title: names[1] })).status, 'автор не переименовал скилл').toBe(200);
    for (const action of ['thing.created', 'thing.changed']) {
      const entries = await journalAbout(master, action, skill.id);
      expect(entries.length, `в журнале нет записи ${action}`).toBeGreaterThan(0);
      for (const name of names) expect(JSON.stringify(entries).includes(name), `${action}: в журнале имя личного скилла`).toBe(false);
    }
  });
});

// --- Версии скилла, сервер (карточка 6.3) ---
// Договор — #291, 7960530275 (раздел 6 — перечень тестов); решения — 7962669771 и 7963369114 (прошлые версии: автору и Мастеру — все,
// остальным — со дня, когда скилл им открыли). Экран — своя карточка; гонка правки с откатом, сбой журнала и обновление со старой
// версии — тесты разработчика. Пометка «6.3».

type VersionItem = { number: number; title: string; author: { id: string } | null; changed: string[] | null; restoredFrom: number | null };
type Version = VersionItem & { text: string; diff: Array<{ line: number; removed: string[]; added: string[] }> | null };
type VersionedSkill = Skill & { updated?: boolean; seenRevision?: number | null };

const versionsApi = (id: string) => `${skillApi(id)}/versions`;

async function versionsOf(page: Page, id: string): Promise<VersionItem[]> {
  const res = await browserFetch(page, `${versionsApi(id)}?limit=50`);
  expect(res.status, `версии не читаются (${res.text.slice(0, 200)})`).toBe(200);
  return parse<{ items: VersionItem[] }>(res).items;
}

async function versionOf(page: Page, id: string, number: number): Promise<Version> {
  const res = await browserFetch(page, `${versionsApi(id)}/${number}`);
  expect(res.status, `версия ${number} не открывается (${res.text.slice(0, 200)})`).toBe(200);
  return parse<Version>(res);
}

const numbersOf = async (page: Page, id: string) => (await versionsOf(page, id)).map((v) => v.number);
const restoreSkill = (page: Page, id: string, number: number, revision: number) => send(page, `${versionsApi(id)}/${number}/restore`, 'POST', { revision });

/** Правка скилла от его нынешнего номера; вернуть скилл после неё. */
async function editSkill(page: Page, id: string, patch: Record<string, unknown>): Promise<Skill> {
  const res = await send(page, skillApi(id), 'PATCH', { revision: (await skillOf(page, id)).revision, ...patch });
  expect(res.status, `скилл не исправлен (${res.text.slice(0, 200)})`).toBe(200);
  return parse<Skill>(res);
}

/** Человек открыл скилл: отметку ставит экран запросом, чтение её не ставит. */
async function markSeen(page: Page, id: string): Promise<void> {
  const { revision } = await skillOf(page, id);
  expect((await send(page, `${skillApi(id)}/seen`, 'PUT', { revision })).status, 'отметка «видел» не поставлена').toBe(204);
}

/** Скилл Мастера, который открыт человеку по имени. */
async function sharedSkill(cast: Cast, body: Record<string, unknown> = {}): Promise<Skill> {
  const category = await newCategory(cast.master, 'Версии');
  const skill = await newSkill(cast.master, { categoryIds: [category.id], ...body });
  await shareWith(cast.master, skill, cast.personId);
  return skill;
}

/** Человек отметил скилл «всегда»: он им пользуется (Т10.43). Отметка живёт, пока человек её не снял. */
const useAlways = async (page: Page, id: string) => expect((await browserFetch(page, `${skillApi(id)}/always`, { method: 'PUT' })).status, 'скилл не отмечен «всегда»').toBe(200);

/** Снять все отметки «всегда»: иначе они действуют на запросы этого человека в других тестах. */
async function dropAlways(page: Page): Promise<void> {
  const res = await browserFetch(page, `${SKILLS_API}/always`);
  expect(res.status, 'отметки «всегда» не читаются').toBe(200);
  for (const { key } of parse<{ items: Array<{ key: string }> }>(res).items) expect((await browserFetch(page, `${SKILLS_API}/always/${key}`, { method: 'DELETE' })).status, 'отметка «всегда» не снята').toBe(200);
}

const updatesAbout = async (page: Page, id: string) => (await eventsOf(page)).filter((e) => e.code === 'skill.updated' && (e.params?.thing as { id?: string } | undefined)?.id === id);

test('Т10.20, Т10.42, Т09.72: каждая правка скилла — версия; откат одним запросом возвращает прежний текст новой версией, имя остаётся нынешним, история цела; откат от прежнего номера — 409, скилл прежний', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person, personId } = cast;
    const { categories: [category] } = await authorWith(cast, ['Версии']);
    const [oldText, newText] = [`прежний ${rand()}`, `новый ${rand()}`];
    const name = `Переименован ${rand()}`;
    const first = await newSkill(person, { text: oldText, categoryIds: [category!.id] });
    const second = await editSkill(person, first.id, { text: newText });
    const third = await editSkill(person, first.id, { title: name });

    expectError(await restoreSkill(person, first.id, first.revision, second.revision), 409, 'changed', 'откат от прежнего номера');
    expect(await skillOf(person, first.id), 'отказ изменил скилл').toMatchObject({ text: newText, title: name, revision: third.revision });
    const back = await restoreSkill(person, first.id, first.revision, third.revision);
    expect(back.status, `откат не принят (${back.text.slice(0, 200)})`).toBe(200);
    const now = await skillOf(person, first.id);
    expect(now, 'после отката не прежний текст с нынешним именем').toMatchObject({ text: oldText, title: name });

    const versions = await versionsOf(person, first.id);
    expect(versions.map((v) => v.number), 'история не из четырёх версий, новые первыми').toEqual([now.revision, third.revision, second.revision, first.revision]);
    expect(versions.map((v) => v.restoredFrom), 'откат в истории не назван').toEqual([first.revision, null, null, null]);
    expect(versions.slice(0, 3).map((v) => v.changed), 'что изменено, названо неверно').toEqual([['text'], ['title'], ['text']]);
    expect(versions.map((v) => v.author?.id), 'в истории не тот, кто правил').toEqual([personId, personId, personId, personId]);
    expect(await versionOf(person, first.id, second.revision), 'прошлая версия изменилась').toMatchObject({ text: newText, title: first.title });
    expectError(await restoreSkill(person, first.id, first.revision, now.revision), 409, 'same', 'откат на такой же текст');
  });
});

test('Т10.20: откатывает тот, кто правит скилл; тому, кому он открыт на чтение, — отказ, постороннему — как о несуществующем', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, peer } = cast;
    const skill = await sharedSkill(cast, { text: 'первый' });
    const now = await editSkill(master, skill.id, { text: 'второй' });
    // Нынешнюю версию человек видит, прошлую — нет: отказ не должен зависеть от того, какую он назвал.
    for (const n of [now.revision, skill.revision]) expect([403, 404], `читатель откатил скилл к версии ${n}`).toContain((await restoreSkill(person, skill.id, n, now.revision)).status);
    expect((await restoreSkill(person, skill.id, now.revision, now.revision)).status, 'читателю отказано не «нет права»').toBe(403);
    for (const res of [await restoreSkill(peer, skill.id, skill.revision, now.revision), await browserFetch(peer, versionsApi(skill.id)), await browserFetch(peer, `${versionsApi(skill.id)}/${now.revision}`)]) {
      expect(res.status, 'постороннему ответили не 404').toBe(404);
    }
    expect(await skillOf(master, skill.id), 'отказ изменил скилл').toMatchObject({ text: 'второй', revision: now.revision });
    expect((await numbersOf(master, skill.id)).length, 'после отказов появилась версия').toBe(2);
  });
});

test('Т10.39, Т10.41: все прошлые версии видят автор и Мастер, остальные — с той, что была нынешней, когда скилл им открыли; стёртого раньше не видно ни версией, ни сравнением; доступ забрали и вернули — отсчёт новый', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId } = cast;
    const category = await newCategory(master, 'Версии');
    const secret = `стёртое ${rand()}`;
    const first = await newSkill(master, { text: `общее\n${secret}`, categoryIds: [category.id] });
    const second = await editSkill(master, first.id, { text: 'общее\nвидно' });
    await shareWith(master, first, personId);
    expect(await numbersOf(person, first.id), 'сразу после открытия видна не только нынешняя версия').toEqual([second.revision]);
    const third = await editSkill(master, first.id, { text: 'общее\nвидно\nи ещё' });

    expect(await numbersOf(person, first.id), 'видны не версии со дня открытия').toEqual([third.revision, second.revision]);
    expect(await versionOf(person, first.id, second.revision), 'первая видимая версия сравнивается со скрытой').toMatchObject({ text: 'общее\nвидно', changed: null, diff: null });
    expect((await versionOf(person, first.id, third.revision)).diff?.flatMap((d) => d.added), 'в сравнении видимых версий нет добавленной строки').toEqual(['и ещё']);
    expect((await browserFetch(person, `${versionsApi(first.id)}/${first.revision}`)).status, 'версия до открытия отдана').toBe(404);
    for (const path of [versionsApi(first.id), `${versionsApi(first.id)}/${second.revision}`]) expect((await browserFetch(person, path)).text.includes(secret), `${path}: видно стёртое до открытия`).toBe(false);
    expect(await numbersOf(master, first.id), 'автор видит не все версии').toEqual([third.revision, second.revision, first.revision]);
    expect((await versionOf(master, first.id, second.revision)).diff?.flatMap((d) => d.removed), 'автору не видно, что убрано').toEqual([secret]);

    expect((await browserFetch(master, `${accessApi(first.id)}/${personId}`, { method: 'DELETE' })).status, 'доступ не забран').toBe(204);
    expect((await browserFetch(person, versionsApi(first.id))).status, 'без доступа версии открыты').toBe(404);
    const fourth = await editSkill(master, first.id, { text: 'пока закрыто' });
    await shareWith(master, first, personId);
    expect(await numbersOf(person, first.id), 'после возврата доступа видны версии, правленные без него').toEqual([fourth.revision]);
  });
});

// Объём — #508, 8070927853; карточка #510. Граница для Мастера у бывшего личного скилла — решение тимлида в 6.70. Пометка «6.82».
test('Т10.41, Т10.39: откат ограничен теми же версиями, что и просмотр — бывший личный скилл Мастер к версии до своей границы не откатывает, ответ как о несуществующей, текст прежний; к видимой версии откат работает', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Бывший личный']);
    const [before, border, latest] = [`до границы ${rand()}`, `на границе ${rand()}`, `нынешний ${rand()}`];
    const first = await newSkill(person, { text: before, visibility: 'personal', categoryIds: [category!.id] });
    const second = await editSkill(person, first.id, { text: border });
    expect((await send(person, `${THINGS_API}/${first.id}`, 'PATCH', { visibility: 'hidden' })).status, 'автор не открыл свой личный скилл').toBe(200);
    const third = await editSkill(person, first.id, { text: latest });
    expect(await numbersOf(master, first.id), 'подготовка: Мастеру видны не версии с границы').toEqual([third.revision, second.revision]);

    const answer = async (number: number) => {
      const { status, text } = await restoreSkill(master, first.id, number, third.revision);
      return { status, text };
    };
    const ghost = await restoreSkill(master, first.id, third.revision + 100, third.revision);
    expectError(ghost, 404, 'not-found', 'откат к несуществующей версии');
    expect(await answer(first.revision), 'откат к версии до границы отвечает не как о несуществующей').toEqual({ status: ghost.status, text: ghost.text });
    expect(await skillOf(person, first.id), 'после отказа скилл другой').toMatchObject({ text: latest, revision: third.revision });
    expect(await numbersOf(person, first.id), 'после отказа у автора другая история').toEqual([third.revision, second.revision, first.revision]);

    expect((await answer(second.revision)).status, 'Мастер не откатил к версии, которую видит').toBe(200);
    expect((await skillOf(person, first.id)).text, 'после отката не текст видимой версии').toBe(border);
  });
});

test('Т10.19, Т10.31: автор поправил скилл — у того, кому он открыт, пометка «обновлён», открывал он его или нет, и видно, кто и что изменил; посмотрел — пометки нет; кто правил сам — без пометки', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const masterId = await idOf(master);
    const skill = await sharedSkill(cast, { text: 'строка\nбыло' });
    const mark = async (who: Page) => {
      const listed = (await skillsOf(who)).find((s) => s.id === skill.id) as VersionedSkill | undefined;
      const card = (await skillOf(who, skill.id)) as VersionedSkill;
      expect(listed?.updated, 'пометка в списке и в скилле разная').toBe(card.updated);
      return card.updated;
    };
    await editSkill(master, skill.id, { text: 'строка\nпока не открывал' });
    expect(await mark(person), 'скилл открыт человеку, он его не открывал — пометки нет').toBe(true);

    await markSeen(master, skill.id);
    await markSeen(person, skill.id);
    const { revision: seen } = await skillOf(person, skill.id);
    const edited = await editSkill(master, skill.id, { text: 'строка\nстало' });
    expect(await mark(person), 'после чужой правки пометки нет').toBe(true);
    expect(await mark(person), 'чтение сняло пометку').toBe(true);
    expect(await mark(master), 'своя правка помечена «обновлён»').toBe(false);
    expect(((await skillOf(person, skill.id)) as VersionedSkill).seenRevision, 'не сказано, что человек видел').toBe(seen);
    const fresh = (await versionsOf(person, skill.id)).filter((v) => v.number > seen);
    expect(fresh, 'в изменениях не та правка').toMatchObject([{ number: edited.revision, author: { id: masterId }, changed: ['text'] }]);
    expect((await versionOf(person, skill.id, edited.revision)).diff, 'не видно, что поменялось').toEqual([{ line: 2, removed: ['пока не открывал'], added: ['стало'] }]);

    await markSeen(person, skill.id);
    expect(await mark(person), 'посмотрел, а пометка осталась').toBe(false);
  });
});

test('Т14.06, Т10.43: об обновлении скилла уведомление приходит тому, кто им пользуется, — одно на несколько правок за час; правившему, тому, кто только открывал почитать, и тому, у кого доступ забрали, — нет', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, peer } = cast;
    const peerId = await idOf(peer);
    const skill = await sharedSkill(cast);
    const readOnly = await sharedSkill(cast);
    await shareWith(master, skill, peerId);
    // «Пользуется» здесь — отметка «всегда»; остальные признаки — в новых тестах «6.71». Мастер — автор: о чужой правке узнал бы и без отметки.
    for (const who of [person, peer]) await useAlways(who, skill.id);
    await markSeen(master, skill.id);
    await markSeen(person, readOnly.id);
    expect((await browserFetch(master, `${accessApi(skill.id)}/${peerId}`, { method: 'DELETE' })).status, 'доступ не забран').toBe(204);
    await editSkill(master, readOnly.id, { text: 'правка только прочитанного' });
    await editSkill(master, skill.id, { text: 'правка раз' });
    await editSkill(master, skill.id, { text: 'правка два' });
    for (const who of [person, peer]) await dropAlways(who);

    await expect.poll(async () => (await updatesAbout(person, skill.id)).length, { message: 'уведомления об обновлении нет', timeout: 15_000 }).toBeGreaterThan(0);
    const got = await updatesAbout(person, skill.id);
    expect(got.length, 'на две правки подряд не одно уведомление').toBe(1);
    expect(got[0]!.params, 'в уведомлении не скилл и не тот, кто правил').toMatchObject({ thing: { id: skill.id, kind: 'skill', title: skill.title }, by: { id: await idOf(master) } });
    expect((await updatesAbout(person, readOnly.id)).length, 'уведомление о скилле, который человек только открывал').toBe(0);
    expect((await updatesAbout(peer, skill.id)).length, 'уведомление тому, у кого доступ забрали').toBe(0);
    expect((await updatesAbout(master, skill.id)).length, 'уведомление о своей правке').toBe(0);
  });
});

// Кому пометка и кому уведомление (6.71, #459; договор 8070918616, случаи — #508, 8071054859). Признаки «в этом агенте», «назван у сообщения»
// и «брал агент» — в stage3/chat.spec.ts; срок 35 дней и час между уведомлениями — тесты разработчика. Уведомление пишется вместе с правкой:
// нет его сразу после неё — не будет и потом.

/** Пометка «обновлён» и версия, от которой показывать изменения; в списке и в самом скилле — одно и то же. */
async function updateMark(page: Page, id: string): Promise<{ updated: boolean | undefined; from: number | null | undefined }> {
  const listed = (await skillsOf(page)).find((s) => s.id === id) as VersionedSkill | undefined;
  const card = (await skillOf(page, id)) as VersionedSkill;
  expect(listed?.updated, 'пометка в списке и в скилле разная').toBe(card.updated);
  return { updated: card.updated, from: card.seenRevision };
}

/** Что человек знает о правке: стоит ли пометка и сколько пришло уведомлений. */
const knows = async (page: Page, id: string) => ({ mark: (await updateMark(page, id)).updated, notices: (await updatesAbout(page, id)).length });

test('Т10.43, Т10.31, Т10.41: скилл открыли, человек его не смотрел — пометка только о правках после этого дня и отсчёт от версии, которую он застал; доступ забрали и вернули — о правках без него пометки нет', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId } = cast;
    const category = await newCategory(master, 'Обновлён');
    const { id } = await newSkill(master, { text: 'первый', categoryIds: [category.id] });
    const found = await editSkill(master, id, { text: 'второй' });
    await shareWith(master, found, personId);
    expect((await updateMark(person, id)).updated, 'пометка о правке до открытия').toBe(false);
    await editSkill(master, id, { text: 'третий' });
    expect(await updateMark(person, id), 'после правки нет пометки или отсчёт не от застанной версии').toEqual({ updated: true, from: found.revision });

    expect((await browserFetch(master, `${accessApi(id)}/${personId}`, { method: 'DELETE' })).status, 'доступ не забран').toBe(204);
    const without = await editSkill(master, id, { text: 'без него' });
    await shareWith(master, found, personId);
    expect((await updateMark(person, id)).updated, 'пометка о правке, сделанной без доступа').toBe(false);
    await editSkill(master, id, { text: 'снова при нём' });
    expect(await updateMark(person, id), 'после возврата новая правка без пометки или отсчёт не от возврата').toEqual({ updated: true, from: without.revision });
  });
});

test('Т10.43: Мастер и чужой скилл, открытый ему по должности — ни пометки, ни уведомления; открывал сам или с ним поделились — пометка; пользуется — и уведомление; перестал пользоваться — пометка о той правке осталась', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const masterId = await idOf(master);
    const { categories: [category] } = await authorWith(cast, ['Чужие скиллы']);
    const make = () => newSkill(person, { categoryIds: [category!.id] });
    const [office, seen, shared, used, left] = [await make(), await make(), await make(), await make(), await make()];
    await markSeen(master, seen.id);
    await shareWith(person, shared, masterId);
    try {
      await useAlways(master, left.id);
      await dropAlways(master);
      await useAlways(master, used.id);
      for (const skill of [office, seen, shared, used, left]) await editSkill(person, skill.id, { text: `правка ${rand()}` });
    } finally {
      await dropAlways(master);
    }
    for (const [what, skill, expected] of [
      ['открыт только по должности', office, { mark: false, notices: 0 }],
      ['открывал сам', seen, { mark: true, notices: 0 }],
      ['поделились по имени', shared, { mark: true, notices: 0 }],
      ['«всегда» в миг правки, потом выключен', used, { mark: true, notices: 1 }],
      ['«всегда» выключен до правки', left, { mark: false, notices: 0 }],
    ] as const) expect(await knows(master, skill.id), what).toEqual(expected);
  });
});

test('Т10.43: скиллом пользуются, а доступ к нему забрали — о правках без доступа уведомления нет ни сразу, ни после возврата; следующая правка уведомление даёт, отметка «всегда» цела', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId } = cast;
    const skill = await sharedSkill(cast);
    try {
      await useAlways(person, skill.id);
      expect((await browserFetch(master, `${accessApi(skill.id)}/${personId}`, { method: 'DELETE' })).status, 'доступ не забран').toBe(204);
      await editSkill(master, skill.id, { text: 'правка без доступа' });
      expectError(await browserFetch(person, skillApi(skill.id)), 404, 'not-found', 'скилл без доступа');
      expect((await updatesAbout(person, skill.id)).length, 'уведомление о закрытом скилле').toBe(0);
      await shareWith(master, skill, personId);
      expect(await knows(person, skill.id), 'после возврата сообщено о правке без доступа').toEqual({ mark: false, notices: 0 });
      await editSkill(master, skill.id, { text: 'правка после возврата' });
      expect(await knows(person, skill.id), 'после возврата о новой правке не сообщено').toEqual({ mark: true, notices: 1 });
    } finally {
      await dropAlways(person);
    }
  });
});

// Решение координатора 25.12 (#459, 8070970327), не слова владельца.
test('Т10.43: чужой скилл поправил Мастер — автору пришло уведомление, кто правил, и стоит пометка, хотя сам он скиллом не пользуется', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Правка Мастера']);
    const skill = await newSkill(person, { categoryIds: [category!.id] });
    await editSkill(master, skill.id, { text: 'поправил Мастер' });
    expect(await knows(person, skill.id), 'автору о чужой правке не сообщено').toEqual({ mark: true, notices: 1 });
    expect((await updatesAbout(person, skill.id))[0]!.params, 'в уведомлении не тот, кто правил').toMatchObject({ thing: { id: skill.id }, by: { id: await idOf(master) } });
  });
});

test('Т10.20: правка и откат скилла стоят в журнале с номером версии, у отката — откуда восстановлено; текста скилла в журнале нет', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Журнал версий']);
    const [one, two] = [`первый ${rand()}`, `второй ${rand()}`];
    const skill = await newSkill(person, { text: one, categoryIds: [category!.id] });
    const edited = await editSkill(person, skill.id, { text: two });
    expect((await restoreSkill(person, skill.id, skill.revision, edited.revision)).status, 'откат не принят').toBe(200);
    const restored = await skillOf(person, skill.id);

    const entries = (await journalAbout(master, 'thing.changed', skill.id)) as Array<{ change?: Record<string, { after?: unknown }> }>;
    const steps = entries.map((e) => [e.change?.version?.after, e.change?.['restored-from']?.after ?? null]).sort((a, b) => Number(a[0]) - Number(b[0]));
    expect(steps, 'в журнале не правка и откат с номерами версий').toEqual([[edited.revision, null], [restored.revision, skill.revision]]);
    for (const text of [one, two]) expect(JSON.stringify(entries).includes(text), 'в журнале текст скилла').toBe(false);
  });
});

// --- Признаки выполнения у скилла, сервер (карточка 6.87) ---
// Договор — #519 (поле `signs`, отказ `bad-signs`, `conflicts`, `sign-tools`); случаи — #517, 8073539987, «да» — 8073549957. Как признаки
// проверяют ответ — карточка 6.88, экран — второй тестировщик. Точные границы пределов — тесты разработчика. Пометка «6.87».

type Sign = { kind: string; value?: unknown; everyAnswer?: boolean };
type SignedSkill = Skill & { signs?: Sign[]; conflicts?: number[][] };
type SignedVersion = Version & { signs?: Sign[] };

/** Как признаки приходят обратно: `everyAnswer` есть всегда. */
const stored = (signs: Sign[]): Sign[] => signs.map((s) => ({ everyAnswer: false, ...s }));
const signedSkill = async (page: Page, id: string) => (await skillOf(page, id)) as SignedSkill;

/** Отказ на негодные признаки: место негодного названо, а если негоден сам список — места нет. */
function expectBadSigns(res: BrowserResponse, index: number | undefined, what: string): void {
  expectError(res, 400, 'bad-signs', what);
  expect(parse<{ index?: number }>(res).index, `${what}: назван не тот признак`).toBe(index);
}

test('Т07.18, Т07.21: автор задаёт скиллу признаки выполнения всех видов — они читаются как заданы, «в каждом ответе» только там, где отмечено; правка без признаков их не трогает, пустой список убирает, те же признаки — не правка', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Признаки']);
    const all: Sign[] = [
      { kind: 'table' },
      { kind: 'list', everyAnswer: true },
      { kind: 'heading', value: 'Итоги' },
      { kind: 'words', value: ['договор', 'срок оплаты'] },
      { kind: 'max-words', value: 500, everyAnswer: true },
      { kind: 'min-words', value: 10 },
      { kind: 'tool', value: 'read_file' },
    ];
    const made = (await newSkill(person, { signs: all, categoryIds: [category!.id] })) as SignedSkill;
    expect(made.signs, 'скилл создан не с теми признаками').toEqual(stored(all));
    expect((await signedSkill(person, made.id)).signs, 'признаки читаются не так, как заданы').toEqual(stored(all));
    expect(((await newSkill(person, { categoryIds: [category!.id] })) as SignedSkill).signs, 'у скилла без признаков не пустой список').toEqual([]);

    const textOnly = (await editSkill(person, made.id, { text: `новый ${rand()}` })) as SignedSkill;
    expect(textOnly.signs, 'правка текста изменила признаки').toEqual(stored(all));
    const same = (await editSkill(person, made.id, { signs: stored(all) })) as SignedSkill;
    expect(same.revision, 'те же признаки записаны правкой').toBe(textOnly.revision);
    expect(await numbersOf(person, made.id), 'от тех же признаков появилась версия').toEqual([textOnly.revision, made.revision]);

    const other: Sign[] = [{ kind: 'table', everyAnswer: true }, { kind: 'max-words', value: 100 }];
    const late = await send(person, skillApi(made.id), 'PATCH', { revision: made.revision, signs: other });
    expectError(late, 409, 'changed', 'признаки от прежнего номера');
    expect((await signedSkill(person, made.id)).signs, 'отказ изменил признаки').toEqual(stored(all));
    const replaced = (await editSkill(person, made.id, { signs: other })) as SignedSkill;
    expect(replaced, 'признаки не заменены целиком или задет текст').toMatchObject({ signs: stored(other), text: textOnly.text });
    expect(replaced.revision, 'правка признаков не дала нового номера').toBeGreaterThan(textOnly.revision);
    expect(((await editSkill(person, made.id, { signs: [] })) as SignedSkill).signs, 'признаки не убраны').toEqual([]);
    expect((await signedSkill(person, made.id)).signs, 'убранные признаки читаются').toEqual([]);
  });
});

test('Т07.21: негодный признак не принят ни при создании, ни при правке, и сказано который; больше десяти признаков и не список — отказ; скилл прежний; инструменты для признака названы списком, и каждый из них годен', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Негодные']);
    const good: Sign = { kind: 'table' };
    const skill = (await newSkill(person, { signs: [good], categoryIds: [category!.id] })) as SignedSkill;
    expect(skill.signs, 'подготовка: годный признак не записан').toEqual(stored([good]));
    const patch = (signs: unknown) => send(person, skillApi(skill.id), 'PATCH', { revision: skill.revision, signs });

    const bad: unknown[] = [
      { kind: 'file' },
      { kind: 'meaning', value: 'ответ вежливый' },
      { value: 'без вида' },
      'table',
      { kind: 'heading' },
      { kind: 'heading', value: '' },
      { kind: 'heading', value: 'з'.repeat(201) },
      { kind: 'words', value: 'договор' },
      { kind: 'words', value: [] },
      { kind: 'words', value: ['договор', ''] },
      { kind: 'words', value: ['с'.repeat(101)] },
      { kind: 'words', value: Array.from({ length: 21 }, (_, i) => `слово${i}`) },
      { kind: 'max-words' },
      { kind: 'max-words', value: 0 },
      { kind: 'max-words', value: 1.5 },
      { kind: 'max-words', value: '100' },
      { kind: 'min-words', value: -1 },
      { kind: 'min-words', value: 100_001 },
      { kind: 'tool' },
      { kind: 'tool', value: `net_takogo_${rand()}` },
      { kind: 'table', everyAnswer: 'да' },
    ];
    for (const sign of bad) expectBadSigns(await patch([good, sign]), 1, JSON.stringify(sign).slice(0, 80));
    expectBadSigns(await patch([bad[0], good]), 0, 'негодный признак первым');
    for (const [list, what] of [[good, 'признак вместо списка'], ['table', 'строка вместо списка'], [Array.from({ length: 11 }, () => good), 'одиннадцать признаков']] as const) {
      expectBadSigns(await patch(list), undefined, what);
    }
    const title = `Негодный ${rand()}`;
    expectBadSigns(await postSkill(person, { title, text: 'x', visibility: 'hidden', categoryIds: [category!.id], signs: [good, bad[0]] }), 1, 'создание с негодным признаком');
    expect((await skillsOf(person, '&mine=true')).some((s) => s.title === title), 'после отказа скилл создан').toBe(false);
    expect(await signedSkill(person, skill.id), 'отказ изменил скилл').toMatchObject({ signs: stored([good]), revision: skill.revision });

    const res = await browserFetch(person, `${SKILLS_API}/sign-tools`);
    expect(res.status, `инструменты для признака не названы (${res.text.slice(0, 200)})`).toBe(200);
    const tools = parse<{ items: string[] }>(res).items;
    expect(tools, 'в списке нет чтения файла').toContain('read_file');
    for (let i = 0; i < tools.length; i += 10) {
      const signs = tools.slice(i, i + 10).map((value) => ({ kind: 'tool', value }));
      expect(((await editSkill(person, skill.id, { signs })) as SignedSkill).signs, 'инструмент из списка не принят признаком').toEqual(stored(signs));
    }
  });
});

test('Т07.18: признаки скилла видит каждый, кому он открыт, а меняет тот, кто правит скилл; постороннему — как о несуществующем', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, peer } = cast;
    const signs: Sign[] = [{ kind: 'heading', value: `Раздел ${rand()}` }, { kind: 'max-words', value: 200, everyAnswer: true }];
    const skill = await sharedSkill(cast, { signs });
    const seen = await signedSkill(person, skill.id);
    expect(seen.signs, 'тому, кому скилл открыт, признаки не видны').toEqual(stored(signs));
    expect((await versionOf(person, skill.id, skill.revision)) as SignedVersion, 'в версии признаки не видны').toMatchObject({ signs: stored(signs) });
    const change = (who: Page, id: string) => send(who, skillApi(id), 'PATCH', { revision: seen.revision, signs: [] });
    expectError(await change(person, skill.id), 403, 'forbidden', 'признаки меняет тот, кому скилл открыт на чтение');

    const missing = randomUUID();
    for (const ask of [(id: string) => browserFetch(peer, skillApi(id)), (id: string) => change(peer, id)]) {
      const [closed, none] = [await ask(skill.id), await ask(missing)];
      expectError(closed, 404, 'not-found', 'посторонний');
      expect(closed.text, 'закрытый скилл отличим от несуществующего').toBe(none.text);
    }
    expect(await signedSkill(master, skill.id), 'отказ изменил признаки').toMatchObject({ signs: stored(signs), revision: skill.revision });
  });
});

test('Т10.19, Т10.43, Т07.18: правка одних признаков — правка скилла: новая версия, в изменениях только признаки, у коллеги пометка «обновлён», тому, кто пользуется, уведомление; слов признака в журнале нет', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, peer } = cast;
    const [was, now] = [`Прежний ${rand()}`, `Новый ${rand()}`];
    const skill = await sharedSkill(cast, { signs: [{ kind: 'heading', value: was }] });
    await shareWith(master, skill, await idOf(peer));
    for (const who of [person, peer]) await markSeen(who, skill.id);
    await useAlways(person, skill.id);
    const signs: Sign[] = [{ kind: 'heading', value: now }];
    const edited = (await editSkill(master, skill.id, { signs })) as SignedSkill;
    await dropAlways(person);

    expect(edited.signs, 'признаки не исправлены').toEqual(stored(signs));
    const versions = await versionsOf(master, skill.id);
    expect(versions.map((v) => v.number), 'правка признаков — не версия').toEqual([edited.revision, skill.revision]);
    expect(versions[0]!.changed, 'изменены только признаки, а сказано другое').toEqual(['signs']);
    await expect.poll(() => knows(person, skill.id), { message: 'пользуется скиллом: не пометка и одно уведомление', timeout: 15_000 }).toEqual({ mark: true, notices: 1 });
    expect(await knows(peer, skill.id), 'только открывал скилл: не одна пометка').toEqual({ mark: true, notices: 0 });

    const created = await journalAbout(master, 'thing.created', skill.id);
    const changed = (await journalAbout(master, 'thing.changed', skill.id)) as Array<{ change?: Record<string, { after?: unknown }> }>;
    expect(created.length, 'в журнале нет создания скилла').toBeGreaterThan(0);
    expect(changed.map((e) => e.change?.version?.after), 'в журнале нет правки признаков с номером версии').toEqual([edited.revision]);
    for (const text of [was, now]) expect(JSON.stringify([created, changed]).includes(text), 'в журнале слова признака').toBe(false);
  });
});

test('Т10.42, Т07.18: у каждой версии скилла свои признаки; откат возвращает текст и признаки той версии, имя остаётся нынешним; версия, где другие только признаки, — тоже повод для отката', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Откат признаков']);
    const old: Sign[] = [{ kind: 'table', everyAnswer: true }, { kind: 'words', value: ['договор'] }];
    const fresh: Sign[] = [{ kind: 'list' }];
    const [oldText, newText, title] = [`прежний ${rand()}`, `новый ${rand()}`, `Переименован ${rand()}`];
    const first = await newSkill(person, { text: oldText, signs: old, categoryIds: [category!.id] });
    const second = await editSkill(person, first.id, { text: newText, signs: fresh });
    const third = await editSkill(person, first.id, { title });
    for (const [n, signs] of [[first.revision, old], [second.revision, fresh], [third.revision, fresh]] as const) {
      expect(((await versionOf(person, first.id, n)) as SignedVersion).signs, `у версии ${n} не свои признаки`).toEqual(stored(signs));
    }
    expect((await versionsOf(person, first.id))[1]!.changed?.slice().sort(), 'в изменениях не текст и признаки').toEqual(['signs', 'text']);

    expect((await restoreSkill(person, first.id, first.revision, third.revision)).status, 'откат не принят').toBe(200);
    const back = await signedSkill(person, first.id);
    expect(back, 'после отката не прежние текст и признаки с нынешним именем').toMatchObject({ text: oldText, title, signs: stored(old) });
    const signsOnly = await editSkill(person, first.id, { signs: [] });
    const again = await restoreSkill(person, first.id, back.revision, signsOnly.revision);
    expect(again.status, `версия с другими признаками и тем же текстом не вернулась (${again.text.slice(0, 200)})`).toBe(200);
    const last = await signedSkill(person, first.id);
    expect(last, 'признаки той версии не вернулись').toMatchObject({ text: oldText, signs: stored(old) });
    expectError(await restoreSkill(person, first.id, first.revision, last.revision), 409, 'same', 'откат на такие же текст и признаки');
  });
});

test('Т07.21: два признака, которые вместе не выполнить, названы парой, а скилл сохранён; спора нет — пар нет', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Спор признаков']);
    const signs: Sign[] = [{ kind: 'max-words', value: 5 }, { kind: 'table' }, { kind: 'min-words', value: 10 }];
    const made = (await newSkill(person, { signs, categoryIds: [category!.id] })) as SignedSkill;
    expect(made, 'спорящие признаки не названы или не сохранены').toMatchObject({ signs: stored(signs), conflicts: [[0, 2]] });
    expect((await signedSkill(person, made.id)).conflicts, 'в открытом скилле спор не назван').toEqual([[0, 2]]);
    const agreed = (await editSkill(person, made.id, { signs: [{ kind: 'max-words', value: 50 }, signs[1]!, signs[2]!] })) as SignedSkill;
    expect(agreed.conflicts, 'спора уже нет, а пара названа').toEqual([]);
  });
});

// Экран «База знаний» (5.12, #279, 7952103763 п. 5 (а)); остальное — в base.spec.ts. Пометка «5.12».
test('Т11.17, Т11.18, Т04.05: кнопка «Загрузить» в «Базе знаний» есть только у роли с правом на файлы', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const role = await createRole(master, `экран загрузки ${rand()}`, { upload: ['record'] });
    await assignRole(master, personId, role.id);
    for (const [upload, count] of [
      [['record'], 0],
      [['file'], 1],
    ] as Array<[string[], number]>) {
      await setAccess(master, role.id, { upload });
      await openScreen(person, '/home/knowledge', 'screen-knowledge');
      await expect(person.getByTestId('base-search'), 'поиска нет').toBeVisible();
      await expect(person.getByTestId('base-upload'), `загрузка роли ${upload.join()}: кнопка «Загрузить»`).toHaveCount(count);
    }
  });
});

// --- Свойства вещи и предложение категории (карточка 5.14, #281) ---
// Договор — 7952026876, решение тимлида — 7952042671. Экран свойств (Э66) — своя карточка. Предложение от Системы и ревизора
// (Т16.43) снаружи не вызвать: его проверяют тесты разработчика. «Личное» на чужую категорию (Т16.42) — выше, в тестах 5.1.
// Пометка «5.14».

const propertiesApi = (thingId: string) => `${THINGS_API}/${thingId}/properties`;
const proposalsApi = (thingId: string, proposalId?: string) => `${THINGS_API}/${thingId}/proposals${proposalId ? `/${proposalId}` : ''}`;

type Seen = { author: { id: string }; roles: Array<{ id: string; name: string; people: number }>; people: number; title: boolean };
type Properties = {
  categories: Array<{ id: string }>;
  visibility: { value: string; from: 'own' | 'category' | 'origin'; category: { id: string } | null };
  seen: Seen;
  can: Record<string, unknown>;
  proposals: Array<{ id: string }>;
};
type CategoryProposal = { id: string; source: string; by: { id: string } | null; state: string; categories: Array<{ id: string }>; canAnswer: boolean };

async function propertiesOf(page: Page, thing: Thing): Promise<Properties & { raw: string }> {
  const res = await browserFetch(page, propertiesApi(thing.id));
  expect(res.status, `свойства вещи не читаются (${res.text.slice(0, 200)})`).toBe(200);
  return { ...parse<Properties>(res), raw: res.text };
}

/** Поставить категории и вернуть, как изменился круг видящих. */
async function circleAfter(page: Page, thing: Thing, categoryIds: string[]): Promise<{ change: string; before: string[]; after: string[] }> {
  const res = await send(page, `${THINGS_API}/${thing.id}`, 'PATCH', { categoryIds });
  expect(res.status, `категории вещи не поставлены (${res.text.slice(0, 200)})`).toBe(200);
  const { circle } = parse<{ circle?: { change: string; before: Seen; after: Seen } }>(res);
  expect(circle, 'в ответе не сказано, как изменился круг видящих').toBeTruthy();
  return { change: circle!.change, before: circle!.before.roles.map((r) => r.id), after: circle!.after.roles.map((r) => r.id) };
}

async function propose(page: Page, thing: Thing, categoryIds: string[]): Promise<CategoryProposal> {
  const res = await send(page, proposalsApi(thing.id), 'POST', { categoryIds });
  expect(res.status, `предложение категории не создано (${res.text.slice(0, 200)})`).toBe(201);
  return parse<{ proposal: CategoryProposal }>(res).proposal;
}

const answerCategory = (page: Page, thing: Thing, proposalId: string, answer: 'yes' | 'no') => send(page, proposalsApi(thing.id, proposalId), 'POST', { answer });

/** Уведомления человека о предложении категории. */
async function proposalNotices(page: Page, proposalId: string): Promise<SystemNotice[]> {
  const res = await browserFetch(page, `${NOTIFICATIONS_API}?kind=system&limit=100`);
  expect(res.status, 'уведомления не читаются').toBe(200);
  return parse<{ notifications: Array<SystemNotice & { params: { proposalId?: string } }> }>(res).notifications.filter((n) => n.code === 'category.proposed' && n.params?.proposalId === proposalId);
}

test('Т16.32: человек с правом присваивать ставит чужой вещи категорию из доступных и снимает её — круг видящих тот же; недоступную не поставить и не снять, и в свойствах её не видно', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const common = await newCategory(master, 'Общая');
    const extra = await newCategory(master, 'Ещё доступная');
    const secret = await newCategory(master, 'Недоступная');
    const role = await createRole(master, `свойства ${rand()}`, { categoryIds: [common.id, extra.id] }, { assignCategories: true });
    await assignRole(master, personId, role.id);
    const thing = await putInto(master, await newThing(master, 'Чужая вещь'), [common.id, secret.id], { visibility: 'hidden' });
    const categoriesNow = async () => (await propertiesOf(master, thing)).categories.map((c) => c.id).sort();

    const seen = await propertiesOf(person, thing);
    expect(seen.categories.map((c) => c.id), 'в свойствах не те категории').toEqual([common.id]);
    expect([secret.id, secret.name].filter((s) => seen.raw.includes(s)), 'свойства сообщают о недоступной категории').toEqual([]);
    expect(seen.seen.roles, 'не сказано, какая роль видит вещь').toEqual([expect.objectContaining({ id: role.id, name: role.name, people: 1 })]);

    expect(await circleAfter(person, thing, [common.id, extra.id]), 'круг видящих не прежний').toEqual({ change: 'same', before: [role.id], after: [role.id] });
    expect(await categoriesNow(), 'категория не присвоена или пропала недоступная').toEqual([common.id, extra.id, secret.id].sort());
    expect((await circleAfter(person, thing, [common.id])).change, 'после снятия круг не прежний').toBe('same');
    expect(await categoriesNow(), 'снята не та категория').toEqual([common.id, secret.id].sort());

    const closed = await newCategory(master, 'Тоже недоступная');
    expectError(await send(person, `${THINGS_API}/${thing.id}`, 'PATCH', { categoryIds: [common.id, closed.id] }), 400, 'bad-category', 'недоступная категория');
    expect(await categoriesNow(), 'отказ изменил категории').toEqual([common.id, secret.id].sort());
  });
});

test('Т16.31, Т16.32: ответ на смену категорий говорит, как изменился круг видящих, — шире, уже или одним открыто, другим закрыто; роли названы до и после', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId }) => {
    const sales = await newCategory(master, 'Продажи');
    const hr = await newCategory(master, 'Кадры');
    const seller = await createRole(master, `продавцы ${rand()}`, { categoryIds: [sales.id] });
    const recruiter = await createRole(master, `кадры ${rand()}`, { categoryIds: [hr.id] });
    await assignRole(master, personId, seller.id);
    const thing = await newThing(master, 'Вещь', { visibility: 'hidden' });
    for (const [what, ids, change, before, after] of [
      ['добавлена первая', [sales.id], 'wider', [], [seller.id]],
      ['заменена другой', [hr.id], 'both', [seller.id], [recruiter.id]],
      ['снята', [], 'narrower', [recruiter.id], []],
    ] as Array<[string, string[], string, string[], string[]]>) {
      expect(await circleAfter(master, thing, ids), `категория ${what}: круг видящих не тот`).toEqual({ change, before, after });
      // Сказанное о круге — правда: человек с ролью «продавцы» открывает вещь ровно тогда, когда роль названа.
      expect(await statusOf(person, thing), `категория ${what}: вещь открыта не тем`).toBe(after.includes(seller.id) ? 200 : 404);
    }
  });
});

test('Т16.32: категорию, которая расширила бы круг видящих, человек без права делиться не ставит, а предлагает — автор получает одно уведомление; «нет» ничего не меняет, «да» ставит категорию и открывает вещь роли', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const wide = await newCategory(master, 'Широкая');
    const role = await createRole(master, `предлагает ${rand()}`, { categoryIds: [wide.id] }, { assignCategories: true });
    await assignRole(master, personId, role.id);
    for (const answer of ['no', 'yes'] as const) {
      const thing = await newThing(peer, `Вещь автора, ответ ${answer}`, { visibility: 'hidden' });
      await shareWith(peer, thing, personId);
      expect((await propertiesOf(person, thing)).can, 'не сказано, что категорию можно только предложить').toMatchObject({ addCategories: 'not-widening', propose: true });
      expectError(await send(person, `${THINGS_API}/${thing.id}`, 'PATCH', { categoryIds: [wide.id] }), 403, 'widens-access', 'расширить круг самому');
      expect((await propertiesOf(peer, thing)).categories, 'отказ изменил категории').toEqual([]);

      const made = await propose(person, thing, [wide.id]);
      expect(made, 'предложение не о том').toMatchObject({ source: 'person', by: { id: personId }, state: 'open', categories: [{ id: wide.id }], canAnswer: false });
      const again = await send(person, proposalsApi(thing.id), 'POST', { categoryIds: [wide.id] });
      expect({ status: again.status, id: parse<{ proposal?: { id: string } }>(again).proposal?.id }, 'повтор не вернул открытое предложение').toEqual({ status: 200, id: made.id });
      await expect.poll(async () => (await proposalNotices(peer, made.id)).length, { message: 'у автора не одно уведомление о предложении' }).toBe(1);
      expect((await proposalNotices(peer, made.id))[0]!.params, 'в уведомлении не та вещь или не тот человек').toMatchObject({ thing: { id: thing.id }, by: { id: personId } });
      expect((await propertiesOf(peer, thing)).proposals.map((p) => p.id), 'в свойствах у автора нет предложения').toEqual([made.id]);
      expect((await propertiesOf(peer, thing)).categories, 'предложение поставило категорию без ответа').toEqual([]);

      const done = await answerCategory(peer, thing, made.id, answer);
      expect(done.status, `ответ «${answer}» не принят (${done.text.slice(0, 200)})`).toBe(200);
      expect(parse<{ proposal: CategoryProposal }>(done).proposal.state).toBe(answer === 'yes' ? 'accepted' : 'declined');
      expectError(await answerCategory(peer, thing, made.id, 'yes'), 409, 'answered', 'второй ответ');
      expect(parse<Thing>(await browserFetch(master, `${THINGS_API}/${thing.id}`)).categoryIds, `после «${answer}» не те категории`).toEqual(answer === 'yes' ? [wide.id] : []);
      // Личный доступ забрали: вещь открывает только роль — и только если автор согласился.
      expect((await browserFetch(peer, `${accessApi(thing.id)}/${personId}`, { method: 'DELETE' })).status, 'личный доступ не забран').toBe(204);
      expect(await statusOf(person, thing), `после «${answer}» роль видит вещь не так`).toBe(answer === 'yes' ? 200 : 404);
    }
  });
});

test('Т16.32: предложить категорию может и человек без права присваивать, но не принять — ни сам, ни посторонний; кому вещь закрыта, не узнаёт ни о ней, ни о предложении', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const target = await newCategory(master, 'Предложенная');
    const role = await createRole(master, `без присвоения ${rand()}`, { categoryIds: [target.id] });
    await assignRole(master, personId, role.id);
    const thing = await newThing(master, 'Вещь Мастера', { visibility: 'hidden' });
    const peerId = await idOf(peer);
    await shareWith(master, thing, personId);
    await shareWith(master, thing, peerId);
    const made = await propose(person, thing, [target.id]);
    expect(parse<{ proposal: CategoryProposal }>(await browserFetch(person, proposalsApi(thing.id, made.id))).proposal, 'предложивший не видит своего предложения').toMatchObject({ id: made.id, canAnswer: false });

    const stands = async (what: string) => {
      const now = await propertiesOf(master, thing);
      expect({ proposals: now.proposals.map((p) => p.id), categories: now.categories }, `${what}: предложение решено или вещь изменена`).toEqual({ proposals: [made.id], categories: [] });
    };
    // Предложившему его предложение видно, поэтому 403; остальным предложения нет (#281, 7952026876, раздел 4) — 404.
    expectError(await answerCategory(person, thing, made.id, 'yes'), 403, 'forbidden', 'предложивший принимает сам');
    await stands('ответ предложившего');

    // Посторонний открывает вещь, но не вправе ответить: предложения для него нет.
    expect((await propertiesOf(peer, thing)).proposals, 'предложение видно постороннему').toEqual([]);
    expectError(await browserFetch(peer, proposalsApi(thing.id, made.id)), 404, 'not-found', 'чужое предложение');
    expectError(await answerCategory(peer, thing, made.id, 'yes'), 404, 'not-found', 'посторонний принимает предложение');
    await stands('ответ постороннего');

    // Вещь закрыли: свойства, предложение и ответ — как у несуществующей.
    expect((await browserFetch(master, `${accessApi(thing.id)}/${peerId}`, { method: 'DELETE' })).status).toBe(204);
    const ghost = { id: randomUUID() } as Thing;
    for (const [what, call] of [
      ['свойства', (t: Thing) => browserFetch(peer, propertiesApi(t.id))],
      ['предложение', (t: Thing) => browserFetch(peer, proposalsApi(t.id, made.id))],
      ['предложить', (t: Thing) => send(peer, proposalsApi(t.id), 'POST', { categoryIds: [target.id] })],
      ['ответить', (t: Thing) => answerCategory(peer, t, made.id, 'yes')],
    ] as const) {
      const [closed, none] = [await call(thing), await call(ghost)];
      expect({ status: closed.status, text: closed.text }, `${what}: закрытая вещь отличается от несуществующей`).toEqual({ status: 404, text: none.text });
    }
    await stands('ответ того, кому вещь закрыта');
    expect((await answerCategory(master, thing, made.id, 'no')).status, 'автор не отклонил предложение').toBe(200);
  });
});

test('Т16.40, Т16.41: в свойствах сказано, что видимость пришла от категории, и от какой — тому, кто её видит; снятие категории видимость не меняет, меняет её вручную только тот, кто вправе', async ({ browser, page }) => {
  await withCast(browser, page, async ({ master, person, personId, peer }) => {
    const hidden = await newCategory(master, 'Скрывает', { visibility: 'hidden' });
    const role = await createRole(master, `видимость ${rand()}`, { categoryIds: [hidden.id] }, { assignCategories: true });
    await assignRole(master, personId, role.id);
    const thing = await newThing(person, 'Вещь автора', { visibility: 'public' });
    expect((await propertiesOf(person, thing)).visibility, 'своя видимость названа чужой').toEqual({ value: 'public', from: 'own', category: null });
    await shareWith(person, thing, await idOf(peer));

    await putInto(person, thing, [hidden.id]);
    expect((await propertiesOf(person, thing)).visibility, 'не сказано, что видимость от категории').toMatchObject({ value: 'hidden', from: 'category', category: { id: hidden.id } });
    // Коллега открывает вещь лично, а категория ему закрыта: источник назван без неё.
    const stranger = await propertiesOf(peer, thing);
    expect(stranger.visibility, 'источник видимости для того, кому категория закрыта').toEqual({ value: 'hidden', from: 'category', category: null });
    expect([hidden.id, hidden.name].filter((s) => stranger.raw.includes(s)), 'свойства сообщают о закрытой категории').toEqual([]);

    await putInto(person, thing, []);
    expect((await propertiesOf(person, thing)).visibility.value, 'снятие категории изменило видимость').toBe('hidden');
    expectError(await send(peer, `${THINGS_API}/${thing.id}`, 'PATCH', { visibility: 'public' }), 403, 'forbidden', 'видимость меняет тот, кто не вправе');
    expect((await propertiesOf(person, thing)).visibility.value, 'отказ изменил видимость').toBe('hidden');
    expect((await send(person, `${THINGS_API}/${thing.id}`, 'PATCH', { visibility: 'public' })).status, 'автор не сменил видимость').toBe(200);
    expect((await propertiesOf(person, thing)).visibility, 'поставленная вручную видимость не своя').toEqual({ value: 'public', from: 'own', category: null });
  });
});

// --- Категория открытого личного чата (5.15) ---
// Карточка 5.15 (#290), строка ТЗ ред. 668 — 7964692622. Остальные тесты 5.15 — stage3/chat.spec.ts; этот здесь, потому
// что меняет роль человеку. Модель не нужна: история пуста, проверяется, открывается ли она. Пометка «5.15».

test('Т05.29: «публичное» не открывает историю чата роли, которой закрыта категория чата; роли с этой категорией и тому, с кем поделились, — открывает', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await withCast(browser, page, async ({ master, person, personId, peer: author }) => {
    const category = await newCategory(master, 'Закрытая');
    const [shut, open] = [await createRole(master, `без категории ${rand()}`), await createRole(master, `с категорией ${rand()}`, { categoryIds: [category.id] })];
    await assignRole(master, personId, shut.id);
    const chatId = await createChatApi(author);
    const history = () => browserFetch(person, `${chatMessagesApi(chatId)}?limit=50`);
    const show = async (body: Record<string, unknown>) => {
      const asked = await send(author, `${THINGS_API}/${chatId}`, 'PATCH', body);
      expectError(asked, 409, 'confirm-required', `«${String(body['visibility'])}» без подтверждения`);
      const done = await send(author, `${THINGS_API}/${chatId}`, 'PATCH', { ...body, confirm: parse<{ confirm: string }>(asked).confirm });
      expect(done.status, `с подтверждением видимость не сменилась (${done.text.slice(0, 200)})`).toBe(200);
    };
    await show({ visibility: 'hidden' });
    await putInto(master, { id: chatId } as Thing, [category.id]);
    await show({ visibility: 'public', history: 'all' });
    expect(parse<Thing>(await browserFetch(master, `${THINGS_API}/${chatId}`)), 'у чата не те видимость и категория').toMatchObject({ visibility: 'public', categoryIds: [category.id] });

    expectError(await history(), 404, 'not-found', 'история публичного чата для роли с закрытой категорией');
    await assignRole(master, personId, open.id);
    expect((await history()).status, 'роль с открытой категорией не читает историю').toBe(200);
    await assignRole(master, personId, shut.id);
    expectError(await history(), 404, 'not-found', 'история после возврата прежней роли');
    await shareWith(author, { id: chatId } as Thing, personId);
    expect((await history()).status, 'с человеком поделились, а категория роли закрыла историю').toBe(200);
  });
});

// --- Экран «Полка» и карточка скилла (карточка 6.56, #344) ---
// Объём — #421, 8039365965; метки — #344, 7987322332. Что можно и чего нельзя, решает сервер (6.1, 6.70, тесты выше): здесь — что человек видит
// и может на экране. Пометка «обновлён», версии и откат — карточка 6.73. Пометка «6.56».

const SHELF = '/cabinet/shelf';
const skillPage = (id: string) => `${SHELF}/skills/${id}`;
const field = (page: Page, name: string) => page.getByTestId(`skill-form-${name}`);
const onShelf = (page: Page, skill: { id: string }) => page.locator(`[data-testid="shelf-skill"][data-id="${skill.id}"]`);

/** Полка: свои или все доступные, найденные по слову; список дочитан. */
async function openShelf(page: Page, whose: 'mine' | 'all', word: string): Promise<void> {
  await page.goto(SHELF);
  await expect(page.getByTestId('shelf-skills-list'), 'на полке нет списка скиллов').toBeAttached({ timeout: 15_000 });
  await expect(page.getByTestId(`shelf-skills-${whose}`), 'на полке нет выбора «Мои» и «Все доступные мне»').toBeVisible();
  await page.getByTestId(`shelf-skills-${whose}`).click();
  await page.getByTestId('shelf-skills-search').fill(word);
  await page.getByTestId('shelf-skills-search-submit').click();
  await expect(page.getByTestId('shelf-skills-list'), 'список скиллов не дочитан').toHaveAttribute('aria-busy', 'false', { timeout: 15_000 });
}

/** Какие скиллы стоят на полке, найденные по слову. */
async function shelved(page: Page, whose: 'mine' | 'all', word: string): Promise<string[]> {
  await openShelf(page, whose, word);
  return (await page.getByTestId('shelf-skill').evaluateAll((all) => all.map((e) => e.getAttribute('data-id') ?? ''))).sort();
}

const ids = (...skills: Skill[]) => skills.map((s) => s.id).sort();

test('Т10.04, Т10.32, Т07.57: на полке человек видит свои скиллы и открытые ему чужие с хозяином, закрытых нет; чужого личного скилла нет и на полке Мастера, пока хозяин не поделился', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person, personId } = cast;
    const { categories: [category] } = await authorWith(cast, ['Полка']);
    const w = `zq${rand()}`;
    const put = { visibility: 'hidden', categoryIds: [category!.id] };
    const [mine, own] = [await newSkill(person, { ...put, title: `Свой ${w}` }), await newSkill(person, { ...put, title: `Личный ${w}`, visibility: 'personal' })];
    const [open, shut] = [await newSkill(master, { ...put, title: `Чужой ${w}` }), await newSkill(master, { ...put, title: `Закрытый ${w}`, visibility: 'personal' })];

    expect(await shelved(person, 'mine', w), 'среди своих не только свои скиллы').toEqual(ids(mine, own));
    expect(await shelved(person, 'all', w), 'среди доступных нет своего или открытого чужого, или виден закрытый').toEqual(ids(mine, own, open));
    await expect(onShelf(person, open), 'у чужого скилла не назван хозяин').toContainText(open.author.email);
    await expect(onShelf(person, mine), 'свой скилл не отмечен своим').toHaveAttribute('data-mine', 'true');
    await onShelf(person, open).getByRole('link').click();
    await expect(person.getByTestId('skill-page'), 'с полки чужой скилл не открылся').toHaveAttribute('data-id', open.id, { timeout: 15_000 });
    await expect(person.getByTestId('skill-text'), 'текст чужого скилла не показан').toHaveText(open.text);
    await expect(person.getByTestId('skill-edit'), 'чужой скилл предложено исправить').toHaveCount(0);

    expect(await shelved(master, 'all', w), 'на полке Мастера стоит чужой личный скилл или нет открытого').toEqual(ids(mine, open, shut));
    await master.goto(skillPage(own.id));
    await expect(master.getByTestId('no-access'), 'чужой личный скилл Мастеру по адресу не закрыт').toBeVisible({ timeout: 15_000 });
    await expect(master.locator('body'), 'на закрытой странице названо имя личного скилла').not.toContainText(own.title);
    await shareWith(person, own, await idOf(master));
    expect(await shelved(master, 'all', w), 'хозяин поделился, а на полке Мастера скилла нет').toEqual(ids(mine, own, open, shut));
    expect(own.author.id, 'подготовка: личный скилл не этого человека').toBe(personId);
  });
});

test('Т10.15, Т19.03, Т10.47: человек создаёт скилл формой — имя, текст, «когда применять», категория и видимость; без категории или видимости форма не принята, а написанное на месте; потом открывает его с полки и исправляет', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person } = cast;
    const { categories: [category, other] } = await authorWith(cast, ['Своя', 'Соседняя']);
    const w = `zq${rand()}`;
    const [title, text, when, fixed] = [`Отчёт ${w}`, `Правило ${rand()}: сначала цифры.`, `Когда просят ${rand()}`, `Правило ${rand()}: сначала вывод.`];
    await person.goto(SHELF);
    await expect(person.getByTestId('shelf-skill-create'), 'на полке нет кнопки «Создать скилл»').toBeVisible({ timeout: 15_000 });
    await person.getByTestId('shelf-skill-create').click();
    await expect(person.getByTestId('skill-form'), 'форма нового скилла не открылась').toBeVisible({ timeout: 15_000 });
    await field(person, 'title').fill(title);
    await field(person, 'text').fill(text);
    await field(person, 'when').fill(when);
    const refused = async (code: string) => {
      await field(person, 'save').click();
      await expect(field(person, 'error'), 'причина отказа не названа').toHaveAttribute('data-error', code);
      await expect(field(person, 'text'), 'после отказа написанное пропало').toHaveValue(text);
      expect(await skillsOf(person, `&q=${w}`), 'форма отказала, а скилл создан').toEqual([]);
    };
    await refused('bad-category');
    await person.locator(`[data-testid="skill-form-category"][data-id="${category!.id}"]`).check();
    await expect(person.locator(`[data-testid="skill-form-category"][data-id="${other!.id}"]`), 'вторая доступная категория не предложена').not.toBeChecked();
    await refused('bad-visibility');
    await field(person, 'visibility').selectOption('hidden');
    await field(person, 'save').click();

    await expect(person.getByTestId('skill-title'), 'после создания открыт не этот скилл').toHaveText(title, { timeout: 15_000 });
    await expect(person.getByTestId('skill-text')).toHaveText(text);
    await expect(person.getByTestId('skill-when')).toHaveText(when);
    await expect(person.getByTestId('skill-visibility')).toHaveAttribute('data-visibility', 'hidden');
    await expect(person.getByTestId('skill-categories')).toContainText(category!.name);
    const [made, ...more] = await skillsOf(person, `&q=${w}`);
    expect(more, 'скилл создан не один').toEqual([]);
    expect(await skillOf(person, made!.id), 'на сервере не то, что в форме').toMatchObject({ title, text, whenToUse: when, visibility: 'hidden', categoryIds: [category!.id], mine: true });

    await openShelf(person, 'mine', w);
    await onShelf(person, made!).getByRole('link').click();
    await person.getByTestId('skill-edit').click({ timeout: 15_000 });
    await expect(field(person, 'text'), 'в правке не нынешний текст').toHaveValue(text);
    await field(person, 'text').fill(fixed);
    await field(person, 'save').click();
    await expect(person.getByTestId('skill-text'), 'после правки показан прежний текст').toHaveText(fixed);
    await person.reload();
    await expect(person.getByTestId('skill-text'), 'после перезагрузки показан прежний текст').toHaveText(fixed, { timeout: 15_000 });
    expect(await skillOf(person, made!.id), 'правка не записана или задела остальное').toMatchObject({ title, text: fixed, whenToUse: when, visibility: 'hidden', categoryIds: [category!.id] });
  });
});

test('Т10.32, Т10.33: имя скилла занято — форма говорит об этом, написанное на месте, свободное имя подставляется кнопкой; со свободным скилл создан, прежний цел', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { person } = cast;
    const { categories: [category] } = await authorWith(cast, ['Имена']);
    const w = `zq${rand()}`;
    const first = await newSkill(person, { title: `Отчёт ${w}`, categoryIds: [category!.id] });
    const text = `Другой текст ${rand()}`;
    await person.goto(`${SHELF}/new-skill`);
    await expect(person.getByTestId('skill-form'), 'форма нового скилла не открылась').toBeVisible({ timeout: 15_000 });
    await field(person, 'title').fill(first.title);
    await field(person, 'text').fill(text);
    await person.locator(`[data-testid="skill-form-category"][data-id="${category!.id}"]`).check();
    await field(person, 'visibility').selectOption('hidden');
    await field(person, 'save').click();
    await expect(field(person, 'error'), 'не сказано, что имя занято').toHaveAttribute('data-error', 'name-taken');
    await expect(field(person, 'title'), 'занятое имя само сменилось').toHaveValue(first.title);
    await expect(field(person, 'text'), 'после отказа написанное пропало').toHaveValue(text);
    await field(person, 'suggest').click();
    const free = await field(person, 'title').inputValue();
    expect(free, 'кнопка не подставила другое имя').not.toBe(first.title);
    expect(free, 'предложенное имя не похоже на прежнее').toContain(first.title);
    await field(person, 'save').click();
    await expect(person.getByTestId('skill-title'), 'с предложенным именем скилл не создан').toHaveText(free, { timeout: 15_000 });
    expect((await skillsOf(person, `&q=${w}`)).map((s) => s.title).sort(), 'имена скиллов не те').toEqual([first.title, free].sort());
    expect((await skillOf(person, first.id)).text, 'прежний скилл изменился').toBe(first.text);
  });
});

test('Т11.37: без права «создавать скиллы и артефакты» на полке нет кнопки «Создать скилл», а по адресу формы сказано, что нельзя; прежний свой скилл по-прежнему правится', async ({ browser, page }) => {
  await withCast(browser, page, async (cast) => {
    const { master, person } = cast;
    const { categories: [category], role } = await authorWith(cast, ['Без права']);
    const w = `zq${rand()}`;
    const skill = await newSkill(person, { title: `Прежний ${w}`, categoryIds: [category!.id] });
    await openShelf(person, 'mine', w);
    await expect(person.getByTestId('shelf-skill-create'), 'право есть, а кнопки нет').toBeVisible();
    expect((await send(master, roleApi(role.id), 'PATCH', { rights: { createSkills: false } })).status, 'право не снято').toBe(200);

    expect(await shelved(person, 'mine', w), 'без права создавать прежний скилл пропал с полки').toEqual([skill.id]);
    await expect(person.getByTestId('shelf-skill-create'), 'права нет, а кнопка есть').toHaveCount(0);
    await person.goto(`${SHELF}/new-skill`);
    await expect(person.getByTestId('skill-create-forbidden'), 'по адресу формы не сказано, что создавать нельзя').toBeVisible({ timeout: 15_000 });
    await expect(person.getByTestId('skill-form'), 'права нет, а форма открыта').toHaveCount(0);
    await person.goto(skillPage(skill.id));
    await expect(person.getByTestId('skill-edit'), 'прежний свой скилл не правится').toBeVisible({ timeout: 15_000 });
  });
});

// --- Личный файл: поделиться и вернуть «личное»; «публичное» открывает только название (5.26) ---
// Карточка 5.26 (#395): договор — 8004369365, решения — 8004516974, 8004608887; Т16.69 — 8013266285 и 8013501602, объём —
// #252, 8013518198. Автор файла — «коллега», роль с правом на категорию — у «человека», посторонний — четвёртый человек.
// Файл загружен в личный чат, на вопрос «личное или рабочее» отвечено «личное». Личный файл, сделанный агентом (пример
// Т16.65), появится с 6.67: сейчас его снаружи не получить. Чат, открытый нескольким, — в stage3/chat.spec.ts. Пометка «5.26».

type FileNotice = {
  visibility: string;
  titleForAll?: boolean;
  seenAfter: { master: boolean; people: number; roles: Array<{ id: string }> };
  named: Array<{ id: string }>;
  confirm: string;
};
type OwnFile = Thing & { words: string };

const answerOrigin = async (page: Page, id: string, answer: 'personal' | 'work') =>
  expect((await send(page, '/api/files/origin', 'POST', { ids: [id], answer })).status, `ответ «${answer}» не принят`).toBe(204);

/** Файл автора в его личном чате; answer — что он ответил на «личное или рабочее», null — ещё не ответил. */
async function chatFile(author: Page, answer: 'personal' | 'work' | null = 'personal'): Promise<OwnFile> {
  const words = `содержимое zq${rand()}`;
  const file = await uploadOk(author, await createChatApi(author), `Анализы ${rand()}.txt`, Buffer.from(words));
  await expect.poll(async () => parse<FileCard>(await browserFetch(author, fileApi(file.id))).state, { message: 'подготовка: файл не обработан', timeout: 60_000 }).toBe('ready');
  if (answer) await answerOrigin(author, file.id, answer);
  return { id: file.id, title: file.name, words } as OwnFile;
}

/** Отказ «нужно подтверждение»; вернуть, кому файл откроется. */
function fileNotice(res: BrowserResponse, visibility: 'hidden' | 'public', what: string): FileNotice {
  expectError(res, 409, 'confirm-required', `${what} без подтверждения`);
  const notice = parse<FileNotice>(res);
  expect(notice.visibility, `${what}: подтверждается не та видимость`).toBe(visibility);
  expect(notice.confirm, `${what}: нет строки подтверждения`).toBeTruthy();
  return notice;
}

const giveFile = (page: Page, file: Thing, personId: string, body: Record<string, unknown> = {}) => send(page, `${accessApi(file.id)}/${personId}`, 'PUT', body);
const setFile = (page: Page, file: Thing, visibility: string, body: Record<string, unknown> = {}) => send(page, `${THINGS_API}/${file.id}`, 'PATCH', { visibility, ...body });

async function shareFile(author: Page, file: Thing, personId: string): Promise<FileNotice> {
  const notice = fileNotice(await giveFile(author, file, personId), 'hidden', '«поделиться»');
  const done = await giveFile(author, file, personId, { confirm: notice.confirm });
  expect(done.status, `с подтверждением не поделились (${done.text.slice(0, 200)})`).toBe(204);
  return notice;
}

/** Файл открыт: карточка и содержимое; не открыт: 404 — человек о нём не знает, 403 — видит только название. */
async function expectFile(reader: Page, file: OwnFile, status: 200 | 403 | 404, who: string): Promise<void> {
  expect((await browserFetch(reader, `${THINGS_API}/${file.id}`)).status, `${who}: файл как вещь`).toBe(status);
  const content = await readContent(reader, file.id);
  expect(content.status, `${who}: содержимое файла`).toBe(status);
  expect(content.bytes.toString('utf8').includes(file.words), `${who}: текст файла`).toBe(status === 200);
}

/** Видит ли человек название: в списке вещей и в поиске по базе — одинаково. */
async function expectTitle(reader: Page, file: OwnFile, sees: boolean, who: string): Promise<void> {
  expect(await listed(reader, file), `${who}: название в списке`).toBe(sees);
  const base = await browserFetch(reader, `/api/base?q=${encodeURIComponent(file.title)}`);
  expect(base.status, `${who}: поиск по базе не ответил`).toBe(200);
  expect(base.text.includes(file.id), `${who}: название в поиске по базе`).toBe(sees);
}

const ownFlags = async (reader: Page, file: Thing) => {
  const { personal, canMakePersonal } = parse<{ personal?: boolean; canMakePersonal?: boolean }>(await browserFetch(reader, fileApi(file.id)));
  return { personal: personal ?? false, canMakePersonal: canMakePersonal ?? false };
};

let fileReader: Person | undefined;
/** withCast и четвёртый человек, посторонний для файла; приглашается один раз. */
async function withReaders(browser: Browser, page: Page, fn: (cast: Cast & { author: Page; other: Page; otherId: string }) => Promise<void>): Promise<void> {
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  await withCast(browser, page, async (cast) => {
    test.setTimeout(180_000);
    const stranger = (fileReader ??= await newInvitedPerson(browser, 'file-reader'));
    const context = await browser.newContext();
    try {
      const other = await context.newPage();
      await submitLogin(other, stranger.email, stranger.password);
      await expectSignedIn(other);
      await fn({ ...cast, author: cast.peer, other, otherId: await idOf(other) });
    } finally {
      await context.close();
    }
  });
}

test('Т16.64, Т16.65: личным файлом делятся только с подтверждением, где назван и Мастер; после него файл открывают названный человек и Мастер, посторонний о нём не знает; отметку «личный» видит только автор', async ({ browser, page }) => {
  await withReaders(browser, page, async ({ master, person, personId, author, other, otherId }) => {
    const file = await chatFile(author);
    expect(await ownFlags(author, file), 'автору не сказано, что файл личный').toEqual({ personal: true, canMakePersonal: false });
    const said = fileNotice(await giveFile(author, file, personId), 'hidden', '«поделиться»');
    expect(said.seenAfter, 'в предупреждении не названы Мастер и один человек').toMatchObject({ master: true, people: 1, roles: [] });
    expect(said.named.map((p) => p.id), 'назван не тот человек').toEqual([personId]);
    expect(said.titleForAll, '«поделиться» обещает название всем').toBe(false);
    // Строка для другого человека не подходит.
    const wrong = fileNotice(await giveFile(author, file, otherId), 'hidden', '«поделиться» с другим').confirm;
    fileNotice(await giveFile(author, file, personId, { confirm: wrong }), 'hidden', 'чужая строка подтверждения');
    for (const [who, reader] of [['человек', person], ['Мастер', master], ['посторонний', other]] as const) await expectFile(reader, file, 404, `${who} до подтверждения`);

    expect((await giveFile(author, file, personId, { confirm: said.confirm })).status, 'с подтверждением не поделились').toBe(204);
    for (const [who, reader] of [['автор', author], ['человек', person], ['Мастер', master]] as const) await expectFile(reader, file, 200, who);
    await expectFile(other, file, 404, 'посторонний');
    await expectTitle(other, file, false, 'посторонний');
    expect(await ownFlags(author, file), 'автор: файл, которым поделились').toEqual({ personal: false, canMakePersonal: true });
    for (const [who, reader] of [['человек', person], ['Мастер', master]] as const) expect(await ownFlags(reader, file), `${who}: пришли отметки для автора`).toEqual({ personal: false, canMakePersonal: false });

    const entries = await journalAbout(master, 'file.shared', file.id);
    expect(entries.length, 'в журнале не одна запись о том, что файлом поделились').toBe(1);
    expect(JSON.stringify(entries).includes(file.title), 'в записи журнала название личного файла').toBe(false);
  });
});

test('Т16.65, Т05.31: доступ забран у последнего — Система предлагает вернуть «личное», Мастер видит файл, пока автор не вернул; вернуть может только автор, а новое «поделиться» предупреждает и о прежнем доступе', async ({ browser, page }) => {
  await withReaders(browser, page, async ({ master, person, personId, author, otherId }) => {
    const file = await chatFile(author);
    await shareFile(author, file, personId);
    // Файл уже открыт: второму — без предупреждения.
    expect((await giveFile(author, file, otherId)).status, 'открытым файлом не поделились').toBe(204);
    const take = (id: string) => browserFetch(author, `${accessApi(file.id)}/${id}`, { method: 'DELETE' });
    expect((await take(otherId)).status, 'доступ забран не у последнего').toBe(204);
    const last = await take(personId);
    expect(last.status, `доступ у последнего не забран или нет предложения (${last.text.slice(0, 200)})`).toBe(200);
    expect(parse<{ offer?: string }>(last), 'вернуть «личное» не предложено').toEqual({ offer: 'personal' });
    await expectFile(person, file, 404, 'человек без доступа');
    await expectFile(master, file, 200, 'Мастер до возврата');

    expectError(await setFile(master, file, 'personal'), 403, 'forbidden', '«личное» возвращает Мастер');
    await expectFile(master, file, 200, 'Мастер после своей попытки');
    await shareWith(author, file, personId);
    expect((await setFile(author, file, 'personal')).status, 'автор не вернул «личное»').toBe(200);
    for (const [who, reader] of [['человек', person], ['Мастер', master]] as const) await expectFile(reader, file, 404, `${who} после возврата`);
    await expectFile(author, file, 200, 'автор после возврата');
    expect(await ownFlags(author, file), 'после возврата').toEqual({ personal: true, canMakePersonal: false });

    const again = fileNotice(await giveFile(author, file, otherId), 'hidden', '«поделиться» снова');
    expect(again.named.map((p) => p.id).sort(), 'о прежнем доступе не предупредили').toEqual([personId, otherId].sort());
    await expectFile(person, file, 404, 'человек до нового подтверждения');
  });
});

test('Т16.51, Т16.52: пока на «личное или рабочее» не отвечено, файлом не поделиться и «публичным» его не сделать; рабочим делятся сразу, и «личным» он уже не становится', async ({ browser, page }) => {
  await withReaders(browser, page, async ({ master, person, personId, author }) => {
    const waiting = await chatFile(author, null);
    expectError(await giveFile(author, waiting, personId), 409, 'origin-unanswered', '«поделиться» без ответа');
    expectError(await setFile(author, waiting, 'public'), 409, 'origin-unanswered', '«публичное» без ответа');
    for (const [who, reader] of [['человек', person], ['Мастер', master]] as const) await expectFile(reader, waiting, 404, who);

    const work = await chatFile(author, 'work');
    expect((await giveFile(author, work, personId)).status, 'рабочим файлом не поделились сразу').toBe(204);
    await expectFile(person, work, 200, 'человек, рабочий файл');
    expect(await ownFlags(author, work), 'рабочий файл предлагают сделать личным').toEqual({ personal: false, canMakePersonal: false });
  });
});

test('Т16.69, Т16.24, Т11.34: личный файл отмечен «публичным» с подтверждением — название видят все, содержимое только автор, не Мастер и не роль с правом на категорию; просьба о доступе приходит только автору, и принять её — значит поделиться с подтверждением', async ({ browser, page }) => {
  await withReaders(browser, page, async (cast) => {
    // Автору нужна роль, чтобы поставить файлу категорию, а роль общего «коллеги» не меняют: автор здесь — четвёртый человек.
    const { master, person, personId, author: other, other: author, otherId: authorId } = cast;
    const otherId = await idOf(other);
    const category = await newCategory(master, 'Общая');
    const role = await createRole(master, `права на категорию ${rand()}`, { categoryIds: [category.id] }, { assignCategories: true });
    for (const id of [personId, authorId]) await assignRole(master, id, role.id);
    const file = await chatFile(author);
    await putInto(author, file, [category.id]);
    const strangers = [['Мастер', master], ['роль с правом на категорию', person], ['посторонний', other]] as const;

    const said = fileNotice(await setFile(author, file, 'public'), 'public', '«публичное»');
    expect(said.titleForAll, 'не сказано, что название увидят все').toBe(true);
    expect(said.seenAfter, 'сказано, что файл кому-то откроется').toMatchObject({ master: false, people: 0, roles: [] });
    const wrong = fileNotice(await giveFile(author, file, otherId), 'hidden', '«поделиться»').confirm;
    fileNotice(await setFile(author, file, 'public', { confirm: wrong }), 'public', 'строка от «поделиться»');
    for (const [who, reader] of strangers) {
      await expectFile(reader, file, 404, `${who} до подтверждения`);
      await expectTitle(reader, file, false, `${who} до подтверждения`);
    }

    expect((await setFile(author, file, 'public', { confirm: said.confirm })).status, 'с подтверждением файл не стал «публичным»').toBe(200);
    for (const [who, reader] of strangers) {
      await expectTitle(reader, file, true, who);
      await expectFile(reader, file, 403, who);
    }
    await expectFile(author, file, 200, 'автор');

    const request = await ask(other, file);
    await expectOneNotice(author, 'access.requested', request.id, 'автор');
    const missing = await browserFetch(master, requestApi(randomUUID()));
    for (const [who, reader] of strangers.slice(0, 2)) {
      expect(await noticesAbout(reader, 'access.requested', request.id), `${who}: пришла просьба о личном файле`).toEqual([]);
      expect((await requestsOf(reader, 'state=open')).includes(request.id), `${who}: просьба в списке`).toBe(false);
      const res = await browserFetch(reader, requestApi(request.id));
      expect({ status: res.status, text: res.text }, `${who}: просьба видна`).toEqual({ status: 404, text: missing.text });
      for (const answer of ['grant', 'deny']) expectError(await send(reader, `${requestApi(request.id)}/${answer}`, 'POST'), 404, 'not-found', `${who}: ${answer}`);
    }
    expect(await requestsOf(author, 'state=open'), 'у автора просьбы в списке нет').toContain(request.id);

    const grant = (body: Record<string, unknown> = {}) => send(author, `${requestApi(request.id)}/grant`, 'POST', body);
    const warned = fileNotice(await grant(), 'public', 'принять просьбу');
    expect(warned.seenAfter, 'в предупреждении не названы Мастер и просивший').toMatchObject({ master: true, people: 1 });
    expect(warned.named.map((p) => p.id), 'назван не просивший').toEqual([otherId]);
    expect(warned.seenAfter.roles.map((r) => r.id), 'не названа роль, которой открыта категория').toEqual([role.id]);
    expect(parse<{ request: AccessRequest }>(await browserFetch(other, requestApi(request.id))).request.state, 'без подтверждения просьба решена').toBe('open');
    for (const [who, reader] of strangers) await expectFile(reader, file, 403, `${who} до подтверждения просьбы`);

    const granted = await grant({ confirm: warned.confirm });
    expect(granted.status, `с подтверждением просьба не принята (${granted.text.slice(0, 200)})`).toBe(200);
    expect(parse<{ request: AccessRequest }>(granted).request.state).toBe('granted');
    await expectOneNotice(other, 'access.granted', request.id, 'просивший');
    for (const [who, reader] of strangers) await expectFile(reader, file, 200, `${who} после «да»`);
  });
});

test('Т16.69: файл, которым поделились, отмечен «публичным» — содержимое открыто прежним людям и Мастеру, остальные видят название и могут попросить; отметить и вернуть может только автор, а после «личного» название снова видит он один', async ({ browser, page }) => {
  await withReaders(browser, page, async ({ master, person, personId, author, other }) => {
    const file = await chatFile(author);
    await shareFile(author, file, personId);
    const said = fileNotice(await setFile(author, file, 'public'), 'public', '«публичное»');
    expect(said, 'в предупреждении не то').toMatchObject({ titleForAll: true, seenAfter: { master: true, people: 1 } });
    for (const [who, reader] of [['человек', person], ['Мастер', master]] as const) expectError(await setFile(reader, file, 'public', { confirm: said.confirm }), 403, 'forbidden', `«публичное» ставит ${who}`);
    await expectTitle(other, file, false, 'посторонний до подтверждения');

    expect((await setFile(author, file, 'public', { confirm: said.confirm })).status, 'с подтверждением файл не стал «публичным»').toBe(200);
    await expectTitle(other, file, true, 'посторонний');
    await expectFile(other, file, 403, 'посторонний');
    for (const [who, reader] of [['человек', person], ['Мастер', master]] as const) await expectFile(reader, file, 200, who);
    const request = await ask(other, file);

    expect((await setFile(author, file, 'personal')).status, 'автор не вернул «личное»').toBe(200);
    const ghost = await send(other, askApi(randomUUID()), 'POST');
    for (const [who, reader] of [['человек', person], ['Мастер', master], ['посторонний', other]] as const) {
      await expectFile(reader, file, 404, `${who} после возврата`);
      await expectTitle(reader, file, false, `${who} после возврата`);
      const res = await send(reader, askApi(file.id), 'POST');
      expect({ status: res.status, text: res.text }, `${who}: просьба о возвращённом файле отличается от просьбы о несуществующем`).toEqual({ status: 404, text: ghost.text });
    }
    const left = await browserFetch(other, `${ACCESS_REQUESTS_API}?mine=1`);
    expect(left.status, 'свои просьбы не читаются').toBe(200);
    expect(left.text.includes(file.title), 'название осталось в прежней просьбе').toBe(false);
    expect((await browserFetch(other, requestApi(request.id))).text.includes(file.title), 'название осталось в карточке прежней просьбы').toBe(false);
    await expectTitle(author, file, true, 'автор');
    await expectFile(author, file, 200, 'автор');
  });
});

// Карточка 5.40 (#484), договор 8049251709, объём #421 8049261588. Решение команды, не слова владельца. Пометка «5.40».
test('Т16.65: в журнале Мастера нет названия личного файла и личного чата, даже когда ими поделились, — ни прежнего, ни нового после переименования, ни при скачивании и удалении; у рабочего файла названия в записях остаются', async ({ browser, page }) => {
  await withReaders(browser, page, async ({ master, person, personId, author }) => {
    const rename = async (thing: Thing): Promise<string> => {
      const title = `Новое имя ${rand()}.txt`;
      const res = await send(author, `${THINGS_API}/${thing.id}`, 'PATCH', { title });
      expect(res.status, `не переименовать (${res.text.slice(0, 200)})`).toBe(200);
      return title;
    };
    /** Записи о вещи: сначала дождаться хотя бы одной, иначе «названия нет» ничего не значит. */
    const entries = async (action: string, id: string): Promise<string> => {
      let found: unknown[] = [];
      await expect.poll(async () => (found = await journalAbout(master, action, id)).length, { message: `в журнале нет записи ${action}`, timeout: 15_000 }).toBeGreaterThan(0);
      return JSON.stringify(found);
    };
    const drop = async (file: Thing) => expect((await browserFetch(author, fileApi(file.id), { method: 'DELETE' })).status, 'файл не удалён').toBeLessThan(300);
    const leaks: string[] = [];
    const noNames = async (what: string, action: string, id: string, names: string[]) => {
      const text = await entries(action, id);
      for (const name of names) if (text.includes(name)) leaks.push(`${what}, ${action}`);
    };

    // Рабочий файл: записи прежние, с названиями.
    const work = await chatFile(author, 'work');
    expect((await giveFile(author, work, personId)).status, 'рабочим файлом не поделились').toBe(204);
    const workName = await rename(work);
    await expectFile(person, work, 200, 'коллега, рабочий файл');
    await drop(work);
    const changed = await entries('thing.changed', work.id);
    for (const name of [work.title, workName]) expect(changed, 'в записи о рабочем файле нет названия').toContain(name);
    for (const action of ['file.downloaded', 'file.deleted']) expect(await entries(action, work.id), `${action}: в записи о рабочем файле нет названия`).toContain(workName);

    // Личный файл, которым поделились.
    const file = await chatFile(author);
    await shareFile(author, file, personId);
    const fileName = await rename(file);
    await expectFile(person, file, 200, 'коллега, личный файл');
    expect((await setFile(author, file, 'personal')).status, 'автор не вернул «личное»').toBe(200);
    for (const action of ['thing.changed', 'file.downloaded']) await noNames('личный файл', action, file.id, [file.title, fileName]);

    // Другой личный файл удалён, пока открыт.
    const removed = await chatFile(author);
    await shareFile(author, removed, personId);
    await drop(removed);
    await noNames('личный файл', 'file.deleted', removed.id, [removed.title]);

    // Личный чат, которым поделились: два переименования, чтобы и прежнее название было известным.
    const chat = { id: await createChatApi(author) } as Thing;
    await shareFile(author, chat, personId);
    const chatNames = [await rename(chat), await rename(chat)];
    expect((await setFile(author, chat, 'personal')).status, 'автор не вернул чату «личное»').toBe(200);
    await noNames('личный чат', 'thing.changed', chat.id, chatNames);

    expect(leaks, 'в журнале осталось название личного').toEqual([]);
  });
});

// --- Файл после ответа «рабочее»: решают категории (карточка 5.41, #497) ---
// Договор — 8058392872, решения — 8058406120 и 8058416586 (решения команды и координатора, не слова владельца). Прежние файлы, «самая
// закрытая из категорий» и агент коллеги — тесты разработчика; ответ агента по такому файлу — в stage3/chat.spec.ts. Пометка «5.41».

/** Роль автора ставит загруженному категории uploads; роль человека открывает категории opens. В конце автор — снова пользователь. */
async function withWorkRoles(cast: Cast & { other: Page; otherId: string }, opens: string[], fn: (work: (uploads: string[]) => Promise<OwnFile>) => Promise<void>): Promise<void> {
  const { master, personId, other: author, otherId: authorId } = cast;
  await assignRole(master, personId, (await createRole(master, `читает ${rand()}`, { categoryIds: opens })).id);
  const role = await createRole(master, `загружает ${rand()}`, { upload: ['file'] });
  await assignRole(master, authorId, role.id);
  try {
    await fn(async (uploads) => {
      await setAccess(master, role.id, { categoryIds: uploads, uploadCategoryIds: uploads });
      return chatFile(author, null);
    });
  } finally {
    await assignRole(master, authorId, (await rolesOf(master)).find((r) => r.builtin === 'user')!.id);
  }
}

test('Т11.18, Т16.39, Т16.31, Т16.51: ответили «рабочее» — файл сразу находит, открывает и скачивает роль с доступом к категории, в которую ложится загруженное автором; роль без доступа о нём не знает; до ответа и после «личное» его не видит никто', async ({ browser, page }) => {
  await withReaders(browser, page, async (cast) => {
    // Автор здесь — четвёртый человек: роль общего «коллеги» не меняют.
    const { master, person, author: outsider, other: author } = cast;
    const parent = await newCategory(master, 'Ремонт');
    const child = await newCategory(master, 'Сметы', { parentId: parent.id });
    await withWorkRoles(cast, [parent.id], async (upload) => {
      const [work, own] = [await upload([child.id]), await chatFile(author)];
      const shut = async (file: OwnFile, when: string) => {
        for (const [who, reader] of [['роль с доступом', person], ['Мастер', master], ['роль без доступа', outsider]] as const) {
          await expectFile(reader, file, 404, `${who}, ${when}`);
          await expectTitle(reader, file, false, `${who}, ${when}`);
        }
      };
      await shut(work, 'до ответа');
      await answerOrigin(author, work.id, 'work');
      for (const [who, reader] of [['роль с доступом', person], ['Мастер', master], ['автор', author]] as const) {
        await expectFile(reader, work, 200, who);
        await expectTitle(reader, work, true, who);
      }
      await expectFile(outsider, work, 404, 'роль без доступа');
      await expectTitle(outsider, work, false, 'роль без доступа');
      await shut(own, 'после «личное»');
    });
  });
});

test('Т16.39, Т16.31, Т11.18: видимость рабочего файла даёт категория — «публичная» показывает всем название, а содержимое только роли с доступом; «личная» и файл без категорий открыты лишь автору и Мастеру', async ({ browser, page }) => {
  await withReaders(browser, page, async (cast) => {
    const { master, person, author: outsider, other: author } = cast;
    const open = await newCategory(master, 'Общее', { visibility: 'public' });
    const closed = await newCategory(master, 'Закрытое', { visibility: 'personal' });
    await withWorkRoles(cast, [open.id, closed.id], async (upload) => {
      for (const [what, uploads, forRole, forOutsider] of [
        ['«публичная»', [open.id], 200, 403],
        ['«личная»', [closed.id], 404, 404],
        ['без категорий', [], 404, 404],
      ] as const) {
        const file = await upload([...uploads]);
        await answerOrigin(author, file.id, 'work');
        for (const [who, reader] of [['автор', author], ['Мастер', master]] as const) await expectFile(reader, file, 200, `${what}: ${who}`);
        for (const [who, reader, status] of [['роль с доступом', person, forRole], ['роль без доступа', outsider, forOutsider]] as const) {
          await expectFile(reader, file, status, `${what}: ${who}`);
          await expectTitle(reader, file, status !== 404, `${what}: ${who}`);
        }
      }
    });
  });
});
