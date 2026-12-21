import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch } from '../stage1/support/browser-api';
import { expectSignedIn, newPassword, runInstaller, submitLogin } from '../stage1/support/install';
import { HOME, SYSTEM_PEOPLE } from '../stage1/support/paths';
import { BACKUPS_API, BACKUPS_RUN_API, BACKUPS_TARGET_API, JOBS_API, JOURNAL_API, PERSONAL_KEY_API, PERSONAL_KEY_OPEN_API, PERSONAL_KEY_SELFTEST_API, THINGS_API } from './support/paths';
import { startS3Stub } from './support/s3stub';

// Карточка 2.20 (#176), часть 1: приёмочный тест «обновление с данными». Строки ТЗ: Т01.08 (после обновления
// записи на месте и открываются), Т01.09 (обновление без ручных правок данных), Н.11 (обновление без потерь).
// Источник: отчёт сверки этапа 2 (docs/reports/stage-2.md, находка З1), решение в #163 (комментарий 7897304277).
//
// Тест поднимает отдельную установку (свой проект docker compose, порт 3110, свой файл пароля базы) из образа
// ПРЕЖНЕЙ версии system:<UPGRADE_FROM_SHA>, наполняет её данными, затем делает то же, что выкатка: `up` с новым
// SYSTEM_VERSION на тех же томах — образ НОВОЙ версии system:<EXPECTED_SHA>. После этого проверяет, что всё на месте
// и открывается, и сносит установку с томами. Образы тест не собирает: оба должны быть собраны заранее.
// Включается UPGRADE=1 (по образцу TWO_INSTALLS); в общем прогоне пропускается. Нужны docker и оба образа.
// Пометки «ждём падения» нет: тест должен проходить на main.

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const FROM = (process.env.UPGRADE_FROM_SHA ?? '').trim().toLowerCase();
const TO = (process.env.EXPECTED_SHA ?? '').trim().toLowerCase();
const FULL_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const NAME = `system-u-${randomBytes(3).toString('hex')}`;
const PORT = 3110;
const BASE = `http://127.0.0.1:${PORT}`;
let envDir = '';

test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });
test.skip(process.env.UPGRADE !== '1', 'тест обновления с данными идёт отдельным шагом CI с UPGRADE=1 (нужны docker и образы обеих версий)');

function compose(version: string, args: string[]): string {
  return execFileSync('docker', ['compose', '-p', NAME, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SYSTEM_VERSION: version, SYSTEM_PORT: String(PORT), SYSTEM_DB_ENV_FILE: join(envDir, 'db.env') },
  });
}

test.afterAll(() => {
  if (!envDir) return;
  try {
    compose(TO || FROM, ['down', '-v', '--remove-orphans', '--timeout', '10']);
  } finally {
    rmSync(envDir, { recursive: true, force: true });
  }
});

type Entry = { id?: string; action?: string };
async function journalEntries(page: Page): Promise<{ entries: Entry[]; text: string }> {
  const res = await browserFetch(page, `${JOURNAL_API}?pageSize=100`);
  expect(res.status, `Мастер не читает журнал (${res.text.slice(0, 200)})`).toBe(200);
  const body = JSON.parse(res.text) as { entries?: Entry[] } | Entry[];
  return { entries: Array.isArray(body) ? body : (body.entries ?? []), text: res.text };
}

async function signIn(browser: Browser, email: string, password: string, why: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const ctx = await browser.newContext({ baseURL: BASE });
  const page = await ctx.newPage();
  await submitLogin(page, email, password);
  await test.step(why, () => expectSignedIn(page));
  return { page, close: () => ctx.close() };
}

test('Т01.08, Т01.09, Н.11: обновление установки с данными с прежней версии на новую — люди, вещь, оформление, язык, журнал, копия и код личного на месте и открываются', async ({ browser }) => {
  test.setTimeout(600_000);
  expect(FROM, 'UPGRADE_FROM_SHA должен быть полным хешем образа прежней версии system:<хеш>').toMatch(FULL_SHA);
  expect(TO, 'EXPECTED_SHA должен быть полным хешем образа новой версии system:<хеш>').toMatch(FULL_SHA);
  expect(FROM, 'прежняя и новая версии совпадают — обновления нет').not.toBe(TO);

  const stub = await startS3Stub();
  try {
    // 1. Установка из образа прежней версии.
    envDir = mkdtempSync(join(tmpdir(), `${NAME}-`));
    writeFileSync(join(envDir, 'db.env'), `POSTGRES_PASSWORD=${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
    compose(FROM, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120']);
    const health = async (): Promise<string> => {
      const r = await fetch(`${BASE}/health`);
      return ((await r.json()) as { version?: string }).version ?? '';
    };
    expect(await health(), 'прежняя установка отдаёт не прежнюю версию').toBe(FROM);

    // 2. Данные на прежней версии.
    const master = await runInstaller(browser, BASE);
    const person = { email: `upgrade-${randomBytes(3).toString('hex')}@outside.example.net`, password: newPassword() };
    const title = `вещь до обновления ${randomBytes(4).toString('hex')}`;
    const bucket = `upgrade-${randomBytes(4).toString('hex')}`;
    const prefix = 'copies';
    stub.ensureBucket(bucket);
    const primary = '#2a6f4e';
    let thingId = '';
    let code = '';
    let backupName = '';
    let target: Record<string, unknown> = {};
    let before: Entry[] = [];

    const m = await signIn(browser, master.email, master.password, 'Мастер входит на прежней версии');
    try {
      const page = m.page;
      const put = (path: string, body: unknown) => browserFetch(page, path, { method: 'PUT', contentType: 'application/json', body: JSON.stringify(body) });
      const post = (path: string, body: unknown = {}) => browserFetch(page, path, { method: 'POST', contentType: 'application/json', body: JSON.stringify(body) });

      // Человек: приглашение по ссылке на экране (почты на этой установке нет).
      await page.goto(SYSTEM_PEOPLE);
      await page.getByTestId('people-invite-email').fill(person.email);
      await page.getByTestId('people-invite').click();
      const link = page.getByTestId('people-invite-link');
      await expect(link, 'на прежней версии без почты нет ссылки приглашения').toBeVisible();
      const tag = await link.evaluate((el) => el.tagName.toLowerCase());
      const href = new URL(tag === 'input' || tag === 'textarea' ? await link.inputValue() : await link.innerText(), BASE);
      const invited = await browser.newContext({ baseURL: BASE });
      try {
        const p = await invited.newPage();
        await p.goto(href.pathname + href.search);
        await p.getByTestId('invite-password').fill(person.password);
        await p.getByTestId('invite-submit').click();
        await expectSignedIn(p);
      } finally {
        await invited.close();
      }

      // Вещь.
      const created = await post(THINGS_API, { kind: 'record', title });
      expect(created.status, `на прежней версии не создана вещь (${created.text.slice(0, 200)})`).toBe(201);
      thingId = (JSON.parse(created.text) as { id: string }).id;

      // Оформление и язык: язык встречи и цвет установки (Э89), свой язык Мастера.
      const appearance = await put('/api/appearance', { language: 'uk', primary });
      expect(appearance.status, `на прежней версии не сохранено оформление (${appearance.text.slice(0, 200)})`).toBe(200);
      const own = await put('/api/me/language', { language: 'en' });
      expect(own.status, `на прежней версии не сохранён язык Мастера (${own.text.slice(0, 200)})`).toBe(200);

      // Код личного.
      const key = await post(PERSONAL_KEY_API);
      expect(key.status, `на прежней версии не создан код личного (${key.text.slice(0, 200)})`).toBe(201);
      code = (JSON.parse(key.text) as { code?: string }).code ?? '';
      expect(code.length, 'в ответе создания нет кода').toBeGreaterThan(0);

      // Место копий и копия «сейчас».
      const saved = await put(BACKUPS_TARGET_API, {
        kind: 's3',
        endpoint: stub.endpoint,
        bucket,
        prefix,
        accessKeyId: 'AKUPGRADE',
        secretAccessKey: `secret-${randomBytes(12).toString('hex')}`,
      });
      expect(saved.status, `на прежней версии не сохранено место копий (${saved.text.slice(0, 300)})`).toBe(200);
      target = (JSON.parse(saved.text) as { target: Record<string, unknown> }).target;
      const run = await post(BACKUPS_RUN_API);
      expect(run.status, `на прежней версии не поставлена копия (${run.text.slice(0, 200)})`).toBe(202);
      const jobId = (JSON.parse(run.text) as { jobId?: string }).jobId ?? '';
      let state = '';
      const deadline = Date.now() + 90_000;
      do {
        const jobs = await browserFetch(page, JOBS_API);
        const job = ((JSON.parse(jobs.text) as { items?: { id: string; state: string; finishedAt: string | null }[] }).items ?? []).find((j) => j.id === jobId);
        state = job?.state ?? '';
        if (job?.finishedAt) break;
        await page.waitForTimeout(1_000);
      } while (Date.now() < deadline);
      expect(state, 'копия на прежней версии не завершилась за 90 с').toBe('completed');
      const last = (JSON.parse((await browserFetch(page, BACKUPS_API)).text) as { last: { name: string; ok: boolean } | null }).last;
      expect(last?.ok, 'последняя копия на прежней версии не удалась').toBe(true);
      backupName = last!.name;

      before = (await journalEntries(page)).entries;
      for (const a of ['install.completed', 'invite.created', 'invite.accepted', 'settings.changed']) {
        expect(before.map((e) => e.action), `на прежней версии в журнале нет записи ${a}`).toContain(a);
      }
    } finally {
      await m.close();
    }

    // 3. Обновление, как выкатка: `up` с новым SYSTEM_VERSION на тех же томах.
    compose(TO, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120']);

    // 4. Проверки на новой версии.
    expect(await health(), '/health после обновления показывает не новую версию').toBe(TO);

    const brand = JSON.parse(await (await fetch(`${BASE}/api/brand`)).text()) as { language?: string; primary?: string | null };
    expect(brand.language, 'после обновления язык встречи не тот, что был').toBe('uk');
    expect(brand.primary?.toLowerCase(), 'после обновления цвет оформления не тот, что был').toBe(primary);

    const after = await signIn(browser, master.email, master.password, 'Мастер входит прежним паролем после обновления');
    try {
      const page = after.page;
      const post = (path: string, body: unknown = {}) => browserFetch(page, path, { method: 'POST', contentType: 'application/json', body: JSON.stringify(body) });

      const me = JSON.parse((await browserFetch(page, '/api/me')).text) as { language?: string; version?: string };
      expect(me.language, 'после обновления свой язык Мастера не тот, что был').toBe('en');
      expect(me.version, 'после обновления Мастер видит не новую версию').toBe(TO);

      const thing = await browserFetch(page, `${THINGS_API}/${thingId}`);
      expect(thing.status, `после обновления вещь не открывается (${thing.text.slice(0, 200)})`).toBe(200);
      expect((JSON.parse(thing.text) as { title?: string }).title, 'после обновления вещь не та').toBe(title);
      const list = await browserFetch(page, THINGS_API);
      expect(list.text.includes(thingId), 'после обновления вещи нет в списке').toBe(true);

      const backups = JSON.parse((await browserFetch(page, BACKUPS_API)).text) as { target: Record<string, unknown>; last: { name: string; ok: boolean } | null };
      expect(backups.last?.name, 'после обновления последней копии нет в списке').toBe(backupName);
      expect(backups.last?.ok).toBe(true);
      expect(backups.target, 'после обновления место копий не то').toEqual(target);
      expect(stub.get(bucket, `${prefix}/${backupName}`), 'копии нет в хранилище').toBeTruthy();

      const journal = await journalEntries(page);
      const ids = new Set(journal.entries.map((e) => e.id));
      const lost = before.filter((e) => !ids.has(e.id)).map((e) => `${e.action} ${e.id}`);
      expect(lost, 'после обновления в журнале нет записей о действиях до обновления').toEqual([]);
      const invite = before.find((e) => e.action === 'invite.created');
      const one = await browserFetch(page, `${JOURNAL_API}/${invite!.id}`);
      expect(one.status, 'после обновления запись журнала о приглашении не открывается').toBe(200);

      // Хранилище ключей: после перезапуска заперто и открывается прежним кодом.
      compose(TO, ['restart', 'keys']);
      const keyState = async (): Promise<string> => (JSON.parse((await browserFetch(page, PERSONAL_KEY_API)).text) as { state?: string }).state ?? '';
      await expect.poll(keyState, { message: 'после обновления и перезапуска хранилища личное не закрылось за 60 с', timeout: 60_000, intervals: [500, 1_000] }).toBe('closed');
      const opened = await post(PERSONAL_KEY_OPEN_API, { code });
      expect(opened.status, `после обновления прежний код личного не открыл хранилище (${opened.text.slice(0, 200)})`).toBe(200);
      expect(await keyState()).toBe('open');
      expect((await post(PERSONAL_KEY_SELFTEST_API)).status, 'после обновления пробное шифрование не проходит').toBe(200);
    } finally {
      await after.close();
    }

    const p = await signIn(browser, person.email, person.password, 'приглашённый входит прежним паролем после обновления');
    try {
      await p.page.goto(HOME);
      await expect(p.page.getByTestId('login-form'), 'приглашённый после обновления не открывает главный экран').toHaveCount(0);
      const me = await browserFetch(p.page, '/api/me');
      expect(me.status, 'сессия приглашённого после обновления не держится').toBe(200);
    } finally {
      await p.close();
    }
  } finally {
    await stub.close();
  }
});
