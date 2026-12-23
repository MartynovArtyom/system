// Роли и доступ к категориям (карточка 5.0, #252). Договор 5.1 — #249, комментарий 7944385062; решение тимлида — 7944417356.
//
// Люди. Приглашённый человек прогона (signInAsInvitedUser) — общий для всех файлов тестов, поэтому роль ему меняет только
// этот помощник: одна роль с правом загрузки на весь прогон. Человек, которому роли меняют сами тесты, — отдельный
// (rolePerson): одно приглашение на прогон.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect } from '../../../support/test';
import { browserFetch, type BrowserResponse } from '../../stage1/support/browser-api';
import { baseUrl, expectSignedIn, stateDir, submitLogin, withLock } from '../../stage1/support/install';
import { newInvitedPerson, type Person } from '../../stage1/support/people';
import { json, parse } from '../../stage3/support/llm';

/** Роли: список (GET) и создание (POST { name }); одна — roleApi (PATCH имя и права, DELETE). */
export const ROLES_API = '/api/system/roles';
export const roleApi = (id: string): string => `${ROLES_API}/${id}`;
/** Доступ роли: PUT { categoryIds?, upload?, uploadCategoryIds? }, каждый список целиком. */
export const roleAccessApi = (id: string): string => `${roleApi(id)}/access`;
/** Люди (GET) и роль человека (PUT { roleId } → 204). */
export const PEOPLE_API = '/api/people';
export const personRoleApi = (personId: string): string => `${PEOPLE_API}/${personId}/role`;

/** Экраны ролей и категорий (карточка 5.3, #270, метки 7948810665). */
export const SYSTEM_ROLES = '/system/roles';
export const rolePage = (id: string): string => `${SYSTEM_ROLES}/${id}`;
export const SYSTEM_ACCESS = '/system/access';
export const SYSTEM_ACCESS_CATEGORIES = `${SYSTEM_ACCESS}/categories`;

export type RoleRights = { createCategories: boolean; assignCategories: boolean; grantAccess: boolean; securityNotices?: boolean };
export type Role = {
  id: string;
  builtin: 'master' | 'user' | null;
  name: string;
  people?: number;
  rights: RoleRights;
  upload: string[];
  categoryIds: string[];
  uploadCategoryIds: string[];
};
export type RoleAccess = { categoryIds?: string[]; upload?: string[]; uploadCategoryIds?: string[] };

/** Все роли, которые заводят тесты, начинаются так: по этому их отличает тест ролей коробки. */
export const TEST_ROLE_PREFIX = 'Приёмка: ';

const send = (page: Page, path: string, method: string, body: unknown): Promise<BrowserResponse> => browserFetch(page, path, { method, ...json(body) });

export async function rolesOf(page: Page): Promise<Role[]> {
  const res = await browserFetch(page, ROLES_API);
  expect(res.status, `список ролей не читается (${res.text.slice(0, 200)})`).toBe(200);
  return parse<{ items: Role[] }>(res).items;
}

/** Мастер заводит роль с доступом и правами. */
export async function createRole(master: Page, name: string, access: RoleAccess = {}, rights?: Partial<RoleRights>): Promise<Role> {
  const made = await send(master, ROLES_API, 'POST', { name: `${TEST_ROLE_PREFIX}${name}` });
  expect(made.status, `роль не создана (${made.text.slice(0, 200)})`).toBe(201);
  const role = parse<Role>(made);
  if (rights) {
    const res = await send(master, roleApi(role.id), 'PATCH', { rights });
    expect(res.status, `права роли не поставлены (${res.text.slice(0, 200)})`).toBe(200);
  }
  if (Object.keys(access).length > 0) await setAccess(master, role.id, access);
  return role;
}

export async function setAccess(master: Page, roleId: string, access: RoleAccess): Promise<void> {
  const res = await send(master, roleAccessApi(roleId), 'PUT', access);
  expect(res.status, `доступ роли не поставлен (${res.text.slice(0, 200)})`).toBe(200);
}

export async function assignRole(master: Page, personId: string, roleId: string): Promise<void> {
  const res = await send(master, personRoleApi(personId), 'PUT', { roleId });
  expect(res.status, `роль человеку не назначена (${res.text.slice(0, 200)})`).toBe(204);
}

export async function idOf(page: Page): Promise<string> {
  const me = await browserFetch(page, '/api/me');
  expect(me.status, '/api/me не ответил вошедшему').toBe(200);
  return parse<{ user: { id: string } }>(me).user.id;
}

const INVITED_ROLE = () => join(stateDir(), 'invited-role.json');

async function invitedRoleId(master: Page, invited: Page): Promise<string | null> {
  if (existsSync(INVITED_ROLE())) return (JSON.parse(readFileSync(INVITED_ROLE(), 'utf8')) as { id: string }).id;
  // До карточки 5.1 ролей нет (адрес не существует) и загрузку в базу ничто не ограничивает.
  if ((await browserFetch(master, ROLES_API)).status === 404) return null;
  const role = await createRole(master, 'загрузка в базу', { upload: ['file', 'record'] });
  await assignRole(master, await idOf(invited), role.id);
  writeFileSync(INVITED_ROLE(), JSON.stringify({ id: role.id }), { mode: 0o600 });
  return role.id;
}

/**
 * Приглашённому прогона — роль, у которой есть загрузка записей и файлов в базу (Т11.17): без неё он создать их не может.
 * Роль одна на прогон, без доступа к категориям. Вызывать перед тем, как приглашённый создаёт record или file.
 */
export async function allowUpload(master: Page, invited: Page): Promise<void> {
  await withLock('invited-role', () => invitedRoleId(master, invited));
}

/** На время fn открыть роли приглашённого категории ids; под замком — соседние файлы его категории в это время не меняют. */
export async function withInvitedCategories(master: Page, invited: Page, ids: string[], fn: () => Promise<void>): Promise<void> {
  await withLock('invited-role', async () => {
    const roleId = await invitedRoleId(master, invited);
    if (roleId !== null) await setAccess(master, roleId, { categoryIds: ids });
    try {
      await fn();
    } finally {
      if (roleId !== null) await setAccess(master, roleId, { categoryIds: [] });
    }
  });
}

const ROLE_PERSON = () => join(stateDir(), 'role-person.json');
let cookies: Awaited<ReturnType<BrowserContext['cookies']>> | undefined;

/** Второй приглашённый человек прогона — для тестов, которые меняют человеку роль. Контекст закрывает вызывающий. */
export async function rolePerson(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const person = await withLock('role-person', async () => {
    if (existsSync(ROLE_PERSON())) return JSON.parse(readFileSync(ROLE_PERSON(), 'utf8')) as Person;
    const fresh = await newInvitedPerson(browser, 'role');
    writeFileSync(ROLE_PERSON(), JSON.stringify(fresh), { mode: 0o600 });
    return fresh;
  });
  const context = await browser.newContext({ baseURL: baseUrl() });
  const page = await context.newPage();
  if (cookies) {
    await context.addCookies(cookies);
    await page.goto('/home');
  } else {
    await submitLogin(page, person.email, person.password);
    await expectSignedIn(page);
    cookies = await context.cookies();
  }
  return { context, page };
}
