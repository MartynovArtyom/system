import { request as playwrightRequest, type Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled } from '../stage1/support/install';
import { masterPage, signInAsInvitedUser } from '../stage1/support/people';
import { browserFetch } from '../stage1/support/browser-api';
import { JOBS_API, JOBS_SELFTEST_API } from './support/paths';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 2б (#74, решение тимлида 7699378679): очередь заданий — карточка 2.3 (#126).
// Договор адресов — тело #126 и комментарий тимлида 7699443708: POST /api/system/jobs/selftest → 202 { id };
// GET /api/system/jobs → { items: [{ id, name, state, attempts, checkpoint, createdAt, finishedAt, error }] };
// у selftest.count checkpoint = { step, starts }. Оба адреса — только Мастер (иначе 403), без входа 401.
// Здесь, на общей установке: права и обычный прогон тестового задания до конца. Продолжение с точки после
// перезапуска сервера — в stage1/two-installs.spec.ts на своей установке E (общую установку тест не гасит).
// Пометки «ждём падения» — в tests/expected-fail.json под «2.3».

type Job = {
  id: string;
  name: string;
  state: string;
  attempts: number;
  checkpoint: { step?: number; starts?: number[] } | null;
  createdAt: string;
  finishedAt: string | null;
  error: unknown;
};

async function jobs(page: Page): Promise<Job[]> {
  const res = await browserFetch(page, JOBS_API);
  expect(res.status, `Мастер: GET ${JOBS_API} не отдал задания (${res.text.slice(0, 200)})`).toBe(200);
  const items = (JSON.parse(res.text) as { items?: Job[] }).items;
  expect(Array.isArray(items), `GET ${JOBS_API}: нет списка items`).toBe(true);
  return items ?? [];
}

test('Т01.16: тестовое задание очереди, поставленное Мастером, проходит до конца с точкой после каждого шага', async ({ browser }) => {
  test.setTimeout(90_000);
  await ensureInstalled(browser);
  const master = await masterPage(browser);
  try {
    const posted = await browserFetch(master.page, JOBS_SELFTEST_API, { method: 'POST', contentType: 'application/json', body: '{}' });
    expect(posted.status, `Мастер: POST ${JOBS_SELFTEST_API} не поставил задание (${posted.text.slice(0, 200)})`).toBe(202);
    const id = (JSON.parse(posted.text) as { id?: string }).id ?? '';
    expect(id, 'в ответе постановки нет id задания').toBeTruthy();

    let job: Job | undefined;
    const deadline = Date.now() + 60_000;
    do {
      job = (await jobs(master.page)).find((j) => j.id === id);
      if (job?.finishedAt) break;
      await master.page.waitForTimeout(500);
    } while (Date.now() < deadline);
    expect(job, 'поставленного задания нет в списке').toBeTruthy();
    expect(job?.name, 'имя задания не selftest.count').toBe('selftest.count');
    expect(job?.state, 'задание не дошло до «завершено» за 60 с').toBe('completed');
    expect(job?.checkpoint?.step, 'задание завершено не на 5-м шаге').toBe(5);
    expect(job?.checkpoint?.starts, 'без перезапуска обработчик должен запуститься один раз, с шага 0').toEqual([0]);
    expect(job?.error ?? null, 'у завершённого задания есть ошибка').toBeNull();
  } finally {
    await master.context.close();
  }
});

test('Т11.03: адреса очереди заданий — только Мастер: человек без этого права получает 403, без входа 401', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await signInAsInvitedUser(page, browser);
  for (const [method, path] of [
    ['GET', JOBS_API],
    ['POST', JOBS_SELFTEST_API],
  ] as const) {
    const res = await browserFetch(page, path, method === 'POST' ? { method, contentType: 'application/json', body: '{}' } : { method });
    expect(res.status, `не-Мастер: ${method} ${path} не отклонён 403`).toBe(403);
  }
  const anon = await playwrightRequest.newContext({ baseURL: baseUrl() });
  try {
    for (const [method, path] of [
      ['GET', JOBS_API],
      ['POST', JOBS_SELFTEST_API],
    ] as const) {
      const res = await anon.fetch(path, { method, maxRedirects: 0 });
      expect(res.status(), `без входа ${method} ${path} не ответил 401`).toBe(401);
    }
  } finally {
    await anon.dispose();
  }
});
