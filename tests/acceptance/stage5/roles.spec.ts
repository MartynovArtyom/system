import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch, type BrowserResponse } from '../stage1/support/browser-api';
import { ensureInstalled } from '../stage1/support/install';
import { HOME } from '../stage1/support/paths';
import { masterPage, signInAsInvitedUser } from '../stage1/support/people';
import { BACKUPS_API, CATEGORIES_API, JOBS_API, PERSONAL_KEY_API, THINGS_API } from '../stage2/support/paths';
import { createChatApi, ensurePersonalKey, json, parse } from '../stage3/support/llm';
import {
  PEOPLE_API,
  ROLES_API,
  TEST_ROLE_PREFIX,
  assignRole,
  createRole,
  idOf,
  personRoleApi,
  roleAccessApi,
  roleApi,
  rolePerson,
  rolesOf,
  setAccess,
  withInvitedCategories,
  type Role,
} from './support/roles';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 5.0 (#252): роли и доступ к категориям, карточка 5.1 (#249), договор 7944385062, решение тимлида 7944417356,
// формы ответов — 7944775341.
// Строки ТЗ ревизии 553: Т11.16–Т11.18, Т11.20, Т11.25, Т11.26, Т16.28, Т16.31, Т16.40–Т16.42, Т16.47. «Раздел базы» в
// Т11.16 — категория. Экранов ещё нет (5.3), всё проверяется запросами к серверу.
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
    // Прав со временем больше (5.8 добавляет «уведомления безопасности») — у пользователя нет ни одного.
    expect(Object.values(user.rights).filter((v) => v !== false), 'у пользователя есть право, которого не было в 5.1').toEqual([]);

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
