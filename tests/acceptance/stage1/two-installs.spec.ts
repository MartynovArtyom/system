import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext } from '@playwright/test';
import { expect, test } from '../../support/test';
import { expectSignedIn, newPassword, runInstaller, submitLogin, type MasterState } from './support/install';
import { HOME, SYSTEM_PEOPLE } from './support/paths';

// Карточка 1.0: приёмочный тест карточки 1.9 «Две установки из одной сборки» (#43).
// Строки ТЗ (рев. 527): Т01.02, Т01.03, Т01.04, Н.08. Т01.05 здесь только в части «ничего не доустанавливается»:
// обе установки поднимаются из готового образа без сборки и сразу проходят установщик (строку целиком сверит приёмщик).
//
// Тест сам поднимает из ОДНОГО образа system:<EXPECTED_SHA> две установки как два проекта docker compose
// с разными именами, портами и файлами пароля базы, проходит в каждой установщик и вход, проверяет
// пункты 3 и 4 карточки и гасит обе вместе с томами. Ему нужны docker на машине тестов и образ, собранный
// заранее (в CI его собирает шаг «Сборка образа»). Поэтому он идёт отдельным шагом CI с TWO_INSTALLS=1
// (как тест https этапа 0 с REQUIRE_HTTPS=1); в общем прогоне приёмочных тестов он пропускается.
//
// Что тест ждёт от docker-compose.yml (правка compose — отдельный PR правил, описано в #43):
//   порт наружу — из SYSTEM_PORT (по умолчанию 3000), файл пароля базы — из SYSTEM_DB_ENV_FILE
//   (по умолчанию /etc/system/db.env); имена томов и сетей — без жёстко заданного name, чтобы compose
//   ставил перед ними имя проекта.
// Пометки «ждём падения» — в tests/expected-fail.json под карточкой 1.9.

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const SHA = (process.env.EXPECTED_SHA ?? '').trim().toLowerCase();

type Install = { name: string; port: number; base: string; envDir: string; master?: MasterState };

const suffix = randomBytes(3).toString('hex');
const A: Install = { name: `system-a-${suffix}`, port: 3101, base: 'http://127.0.0.1:3101', envDir: '' };
const B: Install = { name: `system-b-${suffix}`, port: 3102, base: 'http://127.0.0.1:3102', envDir: '' };

function compose(inst: Install, args: string[]): string {
  return execFileSync('docker', ['compose', '-p', inst.name, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SYSTEM_VERSION: SHA,
      SYSTEM_PORT: String(inst.port),
      SYSTEM_DB_ENV_FILE: join(inst.envDir, 'db.env'),
    },
  });
}

function up(inst: Install): void {
  // Свой файл пароля базы у каждой установки: общих секретов нет (карточка 1.9, «Нельзя»).
  inst.envDir = mkdtempSync(join(tmpdir(), `${inst.name}-`));
  writeFileSync(join(inst.envDir, 'db.env'), `POSTGRES_PASSWORD=${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
  compose(inst, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120']);
}

function down(inst: Install): void {
  if (!inst.envDir) return;
  try {
    compose(inst, ['down', '-v', '--remove-orphans', '--timeout', '10']);
  } finally {
    rmSync(inst.envDir, { recursive: true, force: true });
  }
}

/** Сети и тома всех контейнеров проекта compose. */
function resources(inst: Install): { containers: string[]; networks: Set<string>; volumes: Set<string> } {
  const containers = compose(inst, ['ps', '-q']).split('\n').map((s) => s.trim()).filter(Boolean);
  const networks = new Set<string>();
  const volumes = new Set<string>();
  for (const id of containers) {
    const info = JSON.parse(execFileSync('docker', ['inspect', id], { encoding: 'utf8' }))[0] as {
      NetworkSettings: { Networks: Record<string, unknown> };
      Mounts: { Type: string; Name?: string; Source?: string }[];
    };
    for (const n of Object.keys(info.NetworkSettings.Networks ?? {})) networks.add(n);
    for (const m of info.Mounts ?? []) volumes.add(m.Type === 'volume' ? `volume:${m.Name}` : `${m.Type}:${m.Source}`);
  }
  return { containers, networks, volumes };
}

async function context(browser: Browser, inst: Install): Promise<BrowserContext> {
  return browser.newContext({ baseURL: inst.base });
}

test.skip(process.env.TWO_INSTALLS !== '1', 'тест двух установок идёт отдельным шагом CI с TWO_INSTALLS=1 (нужны docker и собранный образ)');

// Обе установки поднимаются при первом обращении из теста, а не в beforeAll: тогда пока карточки 1.9 нет,
// ошибка подъёма падает внутри теста и пометка «ждём падения» на нём срабатывает (ошибку хука она не покрывает).
let ready: Promise<void> | undefined;
let readyError: unknown;
function bothInstalls(browser: Browser): Promise<void> {
  test.setTimeout(400_000);
  ready ??= (async () => {
    expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
    up(A);
    up(B);
    // Установщик в каждой: А — личная (один человек), Б — установка компании.
    A.master = await runInstaller(browser, A.base);
    B.master = await runInstaller(browser, B.base);
  })().catch((e: unknown) => {
    readyError = e;
    throw e;
  });
  return ready;
}

test.afterAll(() => {
  for (const inst of [A, B]) {
    try {
      down(inst);
    } catch (e) {
      // Уборка не должна прятать причину падения тестов; если подъём не удался, docker мог быть недоступен.
      if (!readyError) throw e;
    }
  }
});

test('Т01.02: одна сборка развёрнута дважды, как личная и как установка компании, без правки кода', async ({ browser, request }) => {
  await bothInstalls(browser);
  // Один образ: обе установки показывают одну и ту же версию — хеш собранного образа.
  for (const inst of [A, B]) {
    const health = await request.get(`${inst.base}/health`);
    expect(health.status(), `${inst.name}: /health`).toBe(200);
    const images = execFileSync('docker', ['inspect', '-f', '{{.Config.Image}}', ...resources(inst).containers], { encoding: 'utf8' });
    expect(images, `${inst.name}: Система запущена не из образа system:${SHA}`).toContain(`system:${SHA}`);
  }
  // Вход Мастера в каждой.
  for (const inst of [A, B]) {
    const ctx = await context(browser, inst);
    try {
      const page = await ctx.newPage();
      await submitLogin(page, inst.master!.email, inst.master!.password);
      await expectSignedIn(page);
    } finally {
      await ctx.close();
    }
  }
  // Установка компании: Мастер приглашает человека, если приглашения уже есть (карточка 1.4); иначе только Мастер.
  const ctx = await context(browser, B);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, B.master!.email, B.master!.password);
    await expectSignedIn(page);
    await page.goto(SYSTEM_PEOPLE);
    const inviteButton = page.getByTestId('people-invite');
    if (await inviteButton.isVisible().catch(() => false)) {
      const email = `colleague-${randomBytes(3).toString('hex')}@outside.example.net`;
      await page.getByTestId('people-invite-email').fill(email);
      await inviteButton.click();
      const link = page.getByTestId('people-invite-link');
      await expect(link, 'в установке Б без почты нет ссылки приглашения (Т03.13)').toBeVisible();
      const tag = await link.evaluate((el) => el.tagName.toLowerCase());
      const href = new URL(tag === 'input' || tag === 'textarea' ? await link.inputValue() : await link.innerText(), B.base);
      const colleague = await context(browser, B);
      try {
        const p = await colleague.newPage();
        await p.goto(href.pathname + href.search);
        await p.getByTestId('invite-password').fill(newPassword());
        await p.getByTestId('invite-submit').click();
        await expectSignedIn(p);
      } finally {
        await colleague.close();
      }
    }
  } finally {
    await ctx.close();
  }
});

test('Т01.03: две установки работают параллельно, каждая со своей базой', async ({ browser, request }) => {
  await bothInstalls(browser);
  const a = resources(A);
  const b = resources(B);
  expect(a.containers.length, `${A.name}: нет контейнеров`).toBeGreaterThan(0);
  expect(b.containers.length, `${B.name}: нет контейнеров`).toBeGreaterThan(0);
  // Своя база: у каждой установки свой том данных.
  expect([...a.volumes].filter((v) => v.startsWith('volume:')), `${A.name}: нет своего тома данных`).not.toHaveLength(0);
  expect([...b.volumes].filter((v) => v.startsWith('volume:')), `${B.name}: нет своего тома данных`).not.toHaveLength(0);
  // Обе отвечают одновременно.
  const [ha, hb] = await Promise.all([request.get(`${A.base}/health`), request.get(`${B.base}/health`)]);
  expect(ha.status()).toBe(200);
  expect(hb.status()).toBe(200);
});

test('Н.08: у двух установок нет общей базы, общего тома и общей сети docker', async ({ browser }) => {
  await bothInstalls(browser);
  const a = resources(A);
  const b = resources(B);
  const sharedVolumes = [...a.volumes].filter((v) => b.volumes.has(v));
  expect(sharedVolumes, 'у установок общий том или общая папка').toEqual([]);
  // Внешняя сеть docker по умолчанию (bridge) не считается общей сетью установок (карточка 1.9, п. 4).
  const sharedNetworks = [...a.networks].filter((n) => b.networks.has(n) && n !== 'bridge');
  expect(sharedNetworks, 'у установок общая сеть docker').toEqual([]);
});

test('Т01.04: из установки А нельзя найти или открыть ни одной записи установки Б', async ({ browser }) => {
  await bothInstalls(browser);
  // Учётная запись Б не входит в А (и наоборот).
  for (const [from, to] of [[B, A], [A, B]] as const) {
    const ctx = await context(browser, to);
    try {
      const page = await ctx.newPage();
      await submitLogin(page, from.master!.email, from.master!.password);
      await expect(page.getByTestId('login-error'), `учётная запись ${from.name} вошла в ${to.name}`).toBeVisible();
    } finally {
      await ctx.close();
    }
  }

  // Сессия Б не принимается в А. Обе установки на одном хосте (127.0.0.1, разные порты), а cookie
  // в браузере привязаны к хосту, не к порту: браузер, вошедший в Б, отправляет её cookie и в А.
  // Тест собирает запросы интерфейса Б с идентификаторами записей, чтобы повторить их в А.
  const ctxB = await context(browser, B);
  try {
    const pageB = await ctxB.newPage();
    const urlsB = new Set<string>();
    pageB.on('response', (r) => {
      const u = new URL(r.url());
      if (u.origin === new URL(B.base).origin && r.request().method() === 'GET' && /\/[0-9a-f-]{8,}|\/\d+(\/|$)/i.test(u.pathname)) urlsB.add(u.pathname + u.search);
    });
    await submitLogin(pageB, B.master!.email, B.master!.password);
    await expectSignedIn(pageB);
    for (const path of [HOME, SYSTEM_PEOPLE]) await pageB.goto(path);

    const inA = await ctxB.newPage();
    await inA.goto(`${A.base}${HOME}`);
    await expect(inA.getByTestId('home'), `сессия ${B.name} принята в ${A.name}`).toHaveCount(0);

    // Прямые запросы с идентификаторами записей Б в А (с сессией Мастера А) — «не найдено».
    const ctxA = await context(browser, A);
    try {
      const pageA = await ctxA.newPage();
      await submitLogin(pageA, A.master!.email, A.master!.password);
      await expectSignedIn(pageA);
      for (const path of urlsB) {
        const answer = await ctxA.request.get(`${A.base}${path}`, { failOnStatusCode: false, maxRedirects: 0 });
        expect([403, 404], `${A.name} отдал запись ${B.name} по ${path}: ${answer.status()}`).toContain(answer.status());
      }
    } finally {
      await ctxA.close();
    }
  } finally {
    await ctxB.close();
  }
});
