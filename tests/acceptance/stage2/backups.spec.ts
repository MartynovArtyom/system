import { randomBytes } from 'node:crypto';
import { request as playwrightRequest, type Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl, ensureInstalled, withLock } from '../stage1/support/install';
import { masterPage, signInAsInvitedUser } from '../stage1/support/people';
import { browserFetch, expectSessionCarried } from '../stage1/support/browser-api';
import { HOME, SYSTEM } from '../stage1/support/paths';
import { BACKUPS_API, BACKUPS_RUN_API, BACKUPS_TARGET_API, JOBS_API, SYSTEM_DATA } from './support/paths';
import { startS3Stub, type S3Stub } from './support/s3stub';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 2.0, блок 3а (#74, задание тимлида 7701033320): резервные копии. Сервер — карточка 2.5 (#130),
// экран «Система → Данные» — карточка 2.5э (#131, тестовые метки там). Строки ТЗ: Т01.11, Т01.12.
// Договор адресов — тело #130; уточнения приняты тимлидом в #74, комментарий 7701153246: заглушка S3 по http
// (сервер принимает http для localhost и частных сетей числом), адресация по пути, имя копии
// YYYYMMDDTHHMMSSZ-<полный хеш>.dump, ключ = префикс без крайних слешей + «/» + имя. Метки экрана — #131 и
// комментарий 7701152917: backup-target-kind — select (server, s3), поля backup-s3-* только при s3,
// backup-s3-secret всегда пустой, backup-save-error — role=alert (без ошибки его нет), backup-last несёт data-ok;
// не Мастера /system/data уводит на главный экран.
// Хранилище S3 — заглушка в самом тесте (support/s3stub.ts), подпись запросов она не проверяет.
// Место копий общее на установку, поэтому тесты, которые его меняют, идут под замком «backup-target»
// и в конце возвращают место «на сервере установки». Подъём из копии (Т01.16, Т13.19) — на своих установках
// в stage1/two-installs.spec.ts. Расписание 03:00 UTC приёмкой не ждём (интеграционные тесты очереди).
// Пометки «ждём падения» — в tests/expected-fail.json под «2.5» (сервер) и «2.5э» (экран).

type Target = { kind: 'server' | 's3'; endpoint?: string; bucket?: string; prefix?: string; accessKeyId?: string; hasSecret: boolean };
type Backups = {
  target: Target;
  schedule: { everyDayAtUtc: string };
  last: { at: string; name: string; sizeBytes: number; ok: boolean; error?: unknown } | null;
};
type Job = { id: string; name: string; state: string; error: unknown; finishedAt: string | null };

const JSON_TYPE = 'application/json';
const SHA = (process.env.EXPECTED_SHA ?? '').trim().toLowerCase();
/** Адрес, где наверняка никто не слушает (порт 1 у самой Системы): пробная запись туда не проходит. */
const UNREACHABLE = 'http://127.0.0.1:1';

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

async function backups(page: Page): Promise<{ data: Backups; text: string }> {
  const res = await call(page, BACKUPS_API);
  expect(res.status, `Мастер: GET ${BACKUPS_API} не ответил (${res.text.slice(0, 200)})`).toBe(200);
  return { data: json<Backups>(res.text, `GET ${BACKUPS_API}`), text: res.text };
}

function s3Target(stub: S3Stub, bucket: string, prefix: string, secret: string) {
  return { kind: 's3', endpoint: stub.endpoint, bucket, prefix, accessKeyId: `AKTEST${randomBytes(6).toString('hex').toUpperCase()}`, secretAccessKey: secret };
}

/** Ключ объекта копии в корзине: префикс без крайних слешей, «/», имя последней копии (#74 7701153246). */
function objectKey(prefix: string, name: string): string {
  const p = prefix.replace(/^\/+|\/+$/g, '');
  return p ? `${p}/${name}` : name;
}

/** «Сделать сейчас» запросом: 202 { jobId }, ждём задание backup.run в «завершено». */
async function runNow(page: Page): Promise<Job> {
  const res = await call(page, BACKUPS_RUN_API, 'POST', {});
  expect(res.status, `Мастер: POST ${BACKUPS_RUN_API} не поставил копию (${res.text.slice(0, 200)})`).toBe(202);
  const jobId = json<{ jobId?: string }>(res.text, `POST ${BACKUPS_RUN_API}`).jobId ?? '';
  expect(jobId, 'в ответе «сделать сейчас» нет jobId').toBeTruthy();
  return waitJob(page, jobId);
}

async function waitJob(page: Page, jobId: string): Promise<Job> {
  let job: Job | undefined;
  const deadline = Date.now() + 60_000;
  do {
    const res = await call(page, JOBS_API);
    expect(res.status, `Мастер: GET ${JOBS_API} не ответил`).toBe(200);
    job = (json<{ items?: Job[] }>(res.text, `GET ${JOBS_API}`).items ?? []).find((j) => j.id === jobId);
    if (job?.finishedAt) break;
    await page.waitForTimeout(500);
  } while (Date.now() < deadline);
  expect(job, 'задания копии нет в списке заданий').toBeTruthy();
  expect(job?.name, 'имя задания копии не backup.run').toBe('backup.run');
  expect(job?.state, `задание копии не завершилось за 60 с (ошибка: ${JSON.stringify(job?.error ?? null)})`).toBe('completed');
  return job!;
}

async function resetToServer(page: Page): Promise<void> {
  const res = await call(page, BACKUPS_TARGET_API, 'PUT', { kind: 'server' });
  expect(res.status, 'Мастер не вернул место копий «на сервере установки»').toBe(200);
}

/** Возврат места «на сервере установки» после падения: без проверки ответа, чтобы причина падения осталась видна. */
async function restoreServerQuietly(page: Page): Promise<void> {
  await call(page, BACKUPS_TARGET_API, 'PUT', { kind: 'server' }).catch(() => undefined);
}

test('Т01.11, Т01.12: Мастер сохраняет место копий S3, «сделать сейчас» кладёт туда копию базы целиком; секрет ключа наружу не отдаётся', async ({ browser }) => {
  test.setTimeout(180_000);
  await ensureInstalled(browser);
  const stub = await startS3Stub();
  const master = await masterPage(browser);
  try {
    await withLock('backup-target', async () => {
      const p = master.page;
      try {
        const before = await backups(p);
        expect(before.data.schedule?.everyDayAtUtc, 'расписание копий не «каждый день в 03:00 UTC»').toBe('03:00');

        const bucket = `copies-${randomBytes(4).toString('hex')}`;
        stub.ensureBucket(bucket);
        const prefix = `system-${randomBytes(3).toString('hex')}`;
        const secret = `secret-${randomBytes(16).toString('hex')}`;
        const target = s3Target(stub, bucket, prefix, secret);
        const saved = await call(p, BACKUPS_TARGET_API, 'PUT', target);
        expect(saved.status, `место S3 не сохранено (${saved.text.slice(0, 300)})`).toBe(200);
        expect(saved.text, 'ответ на сохранение места выдал секрет ключа').not.toContain(secret);
        const got = json<Backups>(saved.text, `PUT ${BACKUPS_TARGET_API}`).target;
        expect(got, 'сохранённое место не то, что ввёл Мастер').toMatchObject({
          kind: 's3', endpoint: target.endpoint, bucket, prefix, accessKeyId: target.accessKeyId, hasSecret: true,
        });
        const read = await backups(p);
        expect(read.text, 'GET копий выдал секрет ключа').not.toContain(secret);
        expect(read.data.target).toMatchObject({ kind: 's3', bucket, prefix, hasSecret: true });

        const ran = Date.now();
        await runNow(p);
        const last = (await backups(p)).data.last;
        expect(last, 'после «сделать сейчас» нет последней копии').toBeTruthy();
        expect(last?.ok, `последняя копия не удалась: ${JSON.stringify(last?.error ?? null)}`).toBe(true);
        expect(new Date(last?.at ?? 0).getTime(), 'время последней копии раньше «сделать сейчас»').toBeGreaterThanOrEqual(ran - 60_000);
        expect(last?.name ?? '', 'имя копии не «<время UTC>-<версия>.dump»').toMatch(new RegExp(`^\\d{8}T\\d{6}Z-${SHA || '[0-9a-f]{40}'}\\.dump$`));

        // Копия лежит в заглушке целиком: ключ = префикс + имя, размер совпадает, формат pg_dump (начало «PGDMP»).
        const key = objectKey(prefix, last!.name);
        const obj = stub.get(bucket, key);
        expect(obj, `в хранилище нет объекта ${key}; есть: ${stub.keys(bucket).join(', ') || 'ничего'}`).toBeTruthy();
        expect(obj!.body.length, 'размер объекта в хранилище не равен размеру последней копии').toBe(last!.sizeBytes);
        expect(obj!.body.subarray(0, 5).toString('latin1'), 'объект копии не в пользовательском формате pg_dump').toBe('PGDMP');
        expect(stub.keys(bucket, prefix).filter((k) => k !== key).every((k) => !k.endsWith('.dump')), 'кроме копии, в хранилище остался ещё один .dump (временное имя не убрано)').toBe(true);

        // Без нового секрета остаётся прежний (признак «задан»).
        const again = await call(p, BACKUPS_TARGET_API, 'PUT', { ...target, secretAccessKey: undefined });
        expect(again.status, 'место без нового секрета не сохранено').toBe(200);
        expect(json<Backups>(again.text, `PUT ${BACKUPS_TARGET_API}`).target.hasSecret, 'без нового секрета прежний пропал').toBe(true);
        await resetToServer(p);
      } finally {
        // Место общее на установку: возвращается и при падении проверки, иначе на нём останется адрес закрытой заглушки.
        // Здесь без своей проверки, чтобы не заслонить причину падения.
        await restoreServerQuietly(p);
      }
    });
  } finally {
    await master.context.close();
    await stub.close();
  }
});

test('Т01.11: недоступное место копий не сохраняется — 400 target-unreachable с причиной, место прежнее; неполные поля — 400', async ({ browser }) => {
  test.setTimeout(180_000);
  await ensureInstalled(browser);
  const master = await masterPage(browser);
  try {
    await withLock('backup-target', async () => {
      const p = master.page;
      const before = (await backups(p)).data.target;
      const secret = `secret-${randomBytes(16).toString('hex')}`;
      const res = await call(p, BACKUPS_TARGET_API, 'PUT', {
        kind: 's3', endpoint: UNREACHABLE, bucket: 'nowhere', prefix: 'x', accessKeyId: 'AKUNREACHABLE', secretAccessKey: secret,
      });
      expect(res.status, 'недоступное место не отклонено').toBe(400);
      const body = json<{ error?: string; reason?: unknown }>(res.text, `PUT ${BACKUPS_TARGET_API}`);
      expect(body.error, 'отказ без кода target-unreachable').toBe('target-unreachable');
      expect(typeof body.reason === 'string' && body.reason.length > 0, 'отказ без причины').toBe(true);
      expect(res.text, 'отказ выдал секрет ключа').not.toContain(secret);
      expect((await backups(p)).data.target, 'после отказа место копий изменилось').toEqual(before);

      const partial = await call(p, BACKUPS_TARGET_API, 'PUT', { kind: 's3', endpoint: UNREACHABLE, accessKeyId: 'AK' });
      expect(partial.status, 'место S3 без корзины принято').toBe(400);
      const unknown = await call(p, BACKUPS_TARGET_API, 'PUT', { kind: 'ftp' });
      expect(unknown.status, 'неизвестный вид места принят').toBe(400);
      expect((await backups(p)).data.target, 'после отказов место копий изменилось').toEqual(before);
    });
  } finally {
    await master.context.close();
  }
});

test('Т11.03: адреса копий — только Мастер: человек без этого права получает 403, без входа 401', async ({ browser, page }) => {
  await ensureInstalled(browser);
  await signInAsInvitedUser(page, browser);
  const requests = [
    ['GET', BACKUPS_API, undefined],
    ['PUT', BACKUPS_TARGET_API, { kind: 'server' }],
    ['POST', BACKUPS_RUN_API, {}],
  ] as const;
  for (const [method, path, body] of requests) {
    const res = await call(page, path, method, body);
    expect(res.status, `не-Мастер: ${method} ${path} не отклонён 403`).toBe(403);
  }
  const anon = await playwrightRequest.newContext({ baseURL: baseUrl() });
  try {
    for (const [method, path, body] of requests) {
      const res = await anon.fetch(path, { method, maxRedirects: 0, ...(body === undefined ? {} : { headers: { 'content-type': JSON_TYPE }, data: JSON.stringify(body) }) });
      expect(res.status(), `без входа ${method} ${path} не ответил 401`).toBe(401);
    }
  } finally {
    await anon.dispose();
  }
});

test('Т01.11, Т01.12: экран «Система → Данные» — Мастер сохраняет место S3, видит расписание, делает копию и видит её; недоступное место показывает ошибку', async ({ browser }) => {
  test.setTimeout(180_000);
  await ensureInstalled(browser);
  const stub = await startS3Stub();
  const master = await masterPage(browser);
  try {
    await withLock('backup-target', async () => {
      const p = master.page;
      try {
        await p.goto(SYSTEM);
        const link = p.getByTestId('system-data-link');
        await expect(link, 'в «Системе» нет пункта «Данные»').toBeVisible();
        await link.click();
        await expect(p, 'пункт «Данные» не ведёт на /system/data').toHaveURL(new RegExp(`${SYSTEM_DATA}$`));
        await expect(p.getByTestId('backup-schedule'), 'на экране нет расписания 03:00 UTC').toContainText('03:00');

        const bucket = `screen-${randomBytes(4).toString('hex')}`;
        stub.ensureBucket(bucket);
        const prefix = `screen-${randomBytes(3).toString('hex')}`;
        const secret = `secret-${randomBytes(16).toString('hex')}`;
        await p.getByTestId('backup-target-kind').selectOption('s3');
        await p.getByTestId('backup-s3-endpoint').fill(stub.endpoint);
        await p.getByTestId('backup-s3-bucket').fill(bucket);
        await p.getByTestId('backup-s3-prefix').fill(prefix);
        await p.getByTestId('backup-s3-key-id').fill('AKSCREEN');
        await p.getByTestId('backup-s3-secret').fill(secret);
        const saved = p.waitForResponse((r) => new URL(r.url()).pathname === BACKUPS_TARGET_API && r.request().method() === 'PUT');
        await p.getByTestId('backup-save').click();
        expect((await saved).status(), 'экран не сохранил место S3').toBe(200);
        await expect(p.getByTestId('backup-save-error'), 'после удачного сохранения видна ошибка').toHaveCount(0);
        expect((await backups(p)).data.target, 'сохранённое с экрана место не то').toMatchObject({ kind: 's3', endpoint: stub.endpoint, bucket, prefix, hasSecret: true });
        await p.reload();
        await expect(p.getByTestId('backup-target-kind'), 'после обновления экрана выбрано не сохранённое место S3').toHaveValue('s3');
        await expect(p.getByTestId('backup-s3-secret'), 'поле секрета после сохранения не пустое').toHaveValue('');
        expect(await p.content(), 'секрет ключа есть в странице').not.toContain(secret);

        await p.getByTestId('backup-run').click();
        let name = '';
        await expect
          .poll(async () => {
            const last = (await backups(p)).data.last;
            name = last?.ok && stub.get(bucket, objectKey(prefix, last.name)) ? last.name : '';
            return name;
          }, { message: 'после «Сделать копию сейчас» копия не появилась в хранилище за 60 с', timeout: 60_000 })
          .not.toBe('');
        const lastBox = p.getByTestId('backup-last');
        await expect(lastBox, 'на экране нет имени последней копии').toContainText(name, { timeout: 15_000 });
        await expect(lastBox, 'последняя копия на экране не отмечена удачной').toHaveAttribute('data-ok', 'true');

        // Недоступное место: ошибка видна, сохранённое место прежнее.
        const before = (await backups(p)).data.target;
        await p.getByTestId('backup-s3-endpoint').fill(UNREACHABLE);
        await p.getByTestId('backup-s3-secret').fill(secret);
        await p.getByTestId('backup-save').click();
        await expect(p.getByTestId('backup-save-error'), 'ошибка недоступного места не видна').toBeVisible({ timeout: 30_000 });
        expect((await backups(p)).data.target, 'после ошибки место копий изменилось').toEqual(before);
        await resetToServer(p);
      } finally {
        await restoreServerQuietly(p);
      }
    });
  } finally {
    await master.context.close();
    await stub.close();
  }
});

test('Т01.11: пункт «Данные» в «Системе» виден Мастеру; человек без права его не видит и /system/data не открывает', async ({ browser, page }) => {
  await ensureInstalled(browser);
  const master = await masterPage(browser);
  try {
    await master.page.goto(SYSTEM);
    await expect(master.page.getByTestId('system-data-link'), 'Мастер не видит пункт «Данные»').toBeVisible();
  } finally {
    await master.context.close();
  }
  await signInAsInvitedUser(page, browser);
  await page.goto(SYSTEM);
  await expect(page.getByTestId('system-data-link'), 'человеку без права виден пункт «Данные»').toHaveCount(0);
  await page.goto(SYSTEM_DATA);
  await expect(page, '/system/data не увёл человека без права на главный экран').toHaveURL(new RegExp(`${HOME}$`));
  for (const id of ['backup-save', 'backup-run', 'backup-last', 'backup-target-kind']) {
    await expect(page.getByTestId(id), `человек без права видит ${id} на /system/data`).toHaveCount(0);
  }
  await expectSessionCarried(page, 'человек без права', async () => {
    await page.goto(HOME);
  });
});
