import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, Page, Request as PwRequest, Response as PwResponse } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch, expectSessionCarried } from './support/browser-api';
import { expectSignedIn, newPassword, runInstaller, submitLogin, type MasterState } from './support/install';
import { CABINET_COMP, HOME, INSTALL, LOGIN, SYSTEM_PEOPLE } from './support/paths';
import { acceptInvitation, invite, shownInviteLink } from './support/people';
import { hostForSystem } from './support/smtp';
import {
  BACKUPS_API,
  BACKUPS_RUN_API,
  BACKUPS_TARGET_API,
  JOBS_API,
  JOBS_SELFTEST_API,
  JOURNAL_API,
  PERSONAL_KEY_API,
  PERSONAL_KEY_OPEN_API,
  PERSONAL_KEY_SELFTEST_API,
  SYSTEM_DATA,
  THINGS_API,
} from '../stage2/support/paths';
import { startS3Stub } from '../stage2/support/s3stub';
import { OWNER, REPO as STUB_REPO, startRepoStub } from '../master/support/repo-stub';
import { connectStub, createChatApi, json, listConnections, messages, parse, sendAndWait, sendApi, type Sent } from '../stage3/support/llm';
import { FAST_MODEL, SLOW_MODEL, fastAnswer, messageText, startLlmStub } from '../stage3/support/llm-stub';
import { AGENTS_API, LLM_PRICES_API, SETTINGS_MODELS, agentPage, chatMessagesApi, chatPage, llmDefaultModelApi, llmLimitApi } from '../stage3/support/paths';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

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

type Install = { name: string; port: number; base: string; envDir: string; master?: MasterState; systemEnv?: Record<string, string> };

const suffix = randomBytes(3).toString('hex');
const A: Install = { name: `system-a-${suffix}`, port: 3101, base: 'http://127.0.0.1:3101', envDir: '' };
const B: Install = { name: `system-b-${suffix}`, port: 3102, base: 'http://127.0.0.1:3102', envDir: '' };
// Третья, отдельная свежая установка — только для теста карточки 1.12 (установщик при обновлении страницы).
const C: Install = { name: `system-c-${suffix}`, port: 3103, base: 'http://127.0.0.1:3103', envDir: '' };
// Четвёртая свежая установка — только для теста записи журнала о перевыпуске запасного кода (карточка 2.0).
const D: Install = { name: `system-d-${suffix}`, port: 3104, base: 'http://127.0.0.1:3104', envDir: '' };
// Пятая свежая установка — только для теста очереди заданий (карточка 2.0, блок 2б): тест останавливает её сервер.
const E: Install = { name: `system-e-${suffix}`, port: 3105, base: 'http://127.0.0.1:3105', envDir: '' };
// Шестая и седьмая — только для теста подъёма из копии (карточка 2.0, блок 3а): F — откуда копия, G — куда поднимаем.
const F: Install = { name: `system-f-${suffix}`, port: 3106, base: 'http://127.0.0.1:3106', envDir: '' };
const G: Install = { name: `system-g-${suffix}`, port: 3107, base: 'http://127.0.0.1:3107', envDir: '' };
// Восьмая — только для теста кода личного (карточка 2.0, блок 3б): тест перезапускает её хранилище ключей.
const H: Install = { name: `system-h-${suffix}`, port: 3108, base: 'http://127.0.0.1:3108', envDir: '' };
// Девятая — только для теста экрана «Код личного» (карточка 2.0, блок 3в): тест перезапускает её хранилище ключей.
const I: Install = { name: `system-i-${suffix}`, port: 3109, base: 'http://127.0.0.1:3109', envDir: '' };
// Десятая — только для теста чата при запертом хранилище (карточка 3.0): тест перезапускает её хранилище ключей.
const J: Install = { name: `system-j-${suffix}`, port: 3111, base: 'http://127.0.0.1:3111', envDir: '' };
// Одиннадцатая — только для теста экрана агента при запертом хранилище (карточка 3.23): тест перезапускает её хранилище ключей.
const K: Install = { name: `system-k-${suffix}`, port: 3112, base: 'http://127.0.0.1:3112', envDir: '' };
// Двенадцатая — только для теста вкладки «Модели» до кода личного (карточка 3.30): код создаёт сам тест.
const L: Install = { name: `system-l-${suffix}`, port: 3113, base: 'http://127.0.0.1:3113', envDir: '' };
// Тринадцатая — только для теста поиска по чатам при запертом хранилище (карточка 5.11): тест перезапускает её хранилище ключей.
const M: Install = { name: `system-m-${suffix}`, port: 3114, base: 'http://127.0.0.1:3114', envDir: '' };
/** Узел задачи после перезапуска Системы (Т07.29, карточка 6.43). */
const N: Install = { name: `system-n-${suffix}`, port: 3115, base: 'http://127.0.0.1:3115', envDir: '' };
/** Расход ответа, посреди которого сервер убит (Т02.50, карточка 3.36). */
const O: Install = { name: `system-o-${suffix}`, port: 3116, base: 'http://127.0.0.1:3116', envDir: '' };
/** Ключ репозитория (Т18.11, карточка 7.1): адрес заглушки GitHub задаётся только окружением сервера. */
const R: Install = { name: `system-r-${suffix}`, port: 3119, base: 'http://127.0.0.1:3119', envDir: '' };

// Идентификатор записи: UUID или длинный шестнадцатеричный/числовой код. В пути — только сегмент целиком.
const ID_IN_PATH = /\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d+)(?:\/|$)/i;
const ID_IN_BODY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function compose(inst: Install, args: string[]): string {
  // Окружение сервера сверх обычного — вторым файлом compose во временной папке: сам docker-compose.yml о заглушках не знает.
  const extra = inst.systemEnv ? ['-f', 'docker-compose.yml', '-f', join(inst.envDir, 'extra.json')] : [];
  return execFileSync('docker', ['compose', '-p', inst.name, ...extra, ...args], {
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

/** Свой файл пароля базы у каждой установки: общих секретов нет (карточка 1.9, «Нельзя»). */
function prepare(inst: Install): void {
  inst.envDir = mkdtempSync(join(tmpdir(), `${inst.name}-`));
  writeFileSync(join(inst.envDir, 'db.env'), `POSTGRES_PASSWORD=${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
  if (inst.systemEnv) writeFileSync(join(inst.envDir, 'extra.json'), JSON.stringify({ services: { system: { environment: inst.systemEnv } } }));
}

function up(inst: Install): void {
  prepare(inst);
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
  for (const inst of [A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, R]) {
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
  // Тест собирает запросы данных интерфейса Б (fetch/xhr, не статику) и идентификаторы записей из их
  // ответов, чтобы повторить запросы в А. Ожидание к коду 1.9: экраны HOME и SYSTEM_PEOPLE получают данные
  // запросами fetch/xhr, а в ответах есть идентификаторы записей (хотя бы учётной записи Мастера).
  const ctxB = await context(browser, B);
  try {
    const pageB = await ctxB.newPage();
    const dataB = new Set<string>();
    const idPathsB = new Set<string>();
    const idsB = new Set<string>();
    // Тела ответов читаются по документу: после каждого перехода и networkidle ждём все чтения этого документа,
    // и только потом делаем следующий переход, так что документ с недочитанным телом не заменяется (Playwright
    // зависает на чтении тела заменённого документа: run 49165829216, run 49233586231, #28 7691238415).
    // Вход через те же submitLogin/expectSignedIn с шагами между действиями: страница входа дочитывается до «Войти»
    // (после входа интерфейс сам делает полный переход на главный экран), главный экран — до перезагрузки,
    // перезагрузка — до следующего перехода.
    // Тела заменённых документов не пропускаются: если такое чтение повисло, тест падает по сроку 30 с.
    // Чтение не гонится с таймером: оно кончается либо телом, либо событием requestfailed этого запроса
    // (тело оборвано). Непрочитанные тела считаются и пишутся в отчёт; тело ответа по адресу с id обязано
    // быть прочитано. Если чтение не кончилось за 30 с — тест падает, а не идёт дальше без него.
    type Read = { path: string; req: PwRequest; done: Promise<'read' | 'failed'> };
    let reads: Read[] = [];
    const unread: string[] = [];
    const failedSignals = new Map<PwRequest, () => void>();
    pageB.on('requestfailed', (req) => failedSignals.get(req)?.());
    const onResponse = (r: PwResponse) => {
      const u = new URL(r.url());
      const kind = r.request().resourceType();
      if (u.origin !== new URL(B.base).origin || r.request().method() !== 'GET' || !r.ok()) return;
      if (kind !== 'fetch' && kind !== 'xhr') return;
      const path = u.pathname + u.search;
      dataB.add(path);
      if (ID_IN_PATH.test(u.pathname)) idPathsB.add(path);
      const failed = new Promise<'failed'>((resolve) => failedSignals.set(r.request(), () => resolve('failed')));
      const body = r.text().then(
        (text) => {
          for (const m of text.matchAll(ID_IN_BODY)) idsB.add(m[0].toLowerCase());
          return 'read' as const;
        },
        () => 'failed' as const,
      );
      reads.push({ path, req: r.request(), done: Promise.race([body, failed]) });
    };
    pageB.on('response', onResponse);
    const settleReads = async () => {
      const batch = reads;
      reads = [];
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        Promise.all(batch.map(async (r) => ({ path: r.path, how: await r.done }))),
        new Promise<null>((resolve) => {
          deadline = setTimeout(() => resolve(null), 30_000);
        }),
      ]).finally(() => clearTimeout(deadline));
      expect(outcome, `чтение тел ответов ${B.name} не закончилось за 30 с: ${batch.map((r) => r.path).join(', ')}`).not.toBeNull();
      for (const r of outcome!) if (r.how === 'failed') unread.push(r.path);
      for (const r of batch) failedSignals.delete(r.req);
    };
    // Те же помощники входа, что везде; между их действиями документ дочитывается до следующего перехода.
    const settle = async () => {
      await pageB.waitForLoadState('networkidle');
      await settleReads();
    };
    await submitLogin(pageB, B.master!.email, B.master!.password, { beforeSubmit: settle });
    await expectSignedIn(pageB, { beforeReload: settle });
    await expect(pageB.getByTestId('home'), `после перезагрузки ${B.name} нет главного экрана`).toBeVisible();
    await settle();
    for (const path of [HOME, SYSTEM_PEOPLE]) {
      await pageB.goto(path);
      await pageB.waitForLoadState('networkidle');
      await settleReads();
    }
    // Ответы, пришедшие после последнего дочитывания, тоже дочитываются; дальше страница Б не слушается.
    pageB.off('response', onResponse);
    await settleReads();
    test.info().annotations.push({ type: 'непрочитанные тела', description: `${unread.length}${unread.length ? `: ${unread.join(', ')}` : ''}` });
    console.log(`Т01.04: непрочитанных тел ответов ${B.name}: ${unread.length}${unread.length ? ` (${unread.join(', ')})` : ''}`);
    const unreadWithId = unread.filter((path) => idPathsB.has(path));
    expect(unreadWithId, `тела ответов ${B.name} по адресам с идентификатором не прочитаны — их утечку не проверить`).toEqual([]);
    expect(dataB.size, `интерфейс ${B.name} не сделал ни одного запроса данных (fetch/xhr) на ${HOME} и ${SYSTEM_PEOPLE}`).toBeGreaterThan(0);
    expect(idsB.size, `в ответах данных ${B.name} нет ни одного идентификатора записи — проверять нечего`).toBeGreaterThan(0);

    const inA = await ctxB.newPage();
    await inA.goto(`${A.base}${HOME}`);
    await expect(inA.getByTestId('home'), `сессия ${B.name} принята в ${A.name}`).toHaveCount(0);

    // Те же запросы данных в А с сессией Мастера А: адреса с идентификатором записи Б — «не найдено»,
    // а ни в одном ответе А нет идентификаторов записей Б.
    const ctxA = await context(browser, A);
    try {
      const pageA = await ctxA.newPage();
      await submitLogin(pageA, A.master!.email, A.master!.password);
      await expectSignedIn(pageA);
      // Запросы — из страницы А (browserFetch): клиент запросов Playwright по http не шлёт cookie сессии
      // с признаком Secure, и ответ «не вошёл» скрыл бы утечку. Сначала свой разрешённый запрос А проходит.
      await expectSessionCarried(pageA, `Мастер ${A.name}`, async () => {
        await pageA.goto(`${A.base}${HOME}`);
      });
      for (const path of dataB) {
        const answer = await browserFetch(pageA, `${A.base}${path}`);
        if (idPathsB.has(path)) {
          expect([403, 404], `${A.name} отдал запись ${B.name} по ${path}: ${answer.status}`).toContain(answer.status);
        }
        const body = answer.text.toLowerCase();
        const leaked = [...idsB].filter((id) => body.includes(id));
        expect(leaked, `${A.name} по ${path} вернул идентификаторы записей ${B.name}`).toEqual([]);
      }
    } finally {
      await ctxA.close();
    }
  } finally {
    await ctxB.close();
  }
});

// Карточка 1.12 (#89): на шаге 2 установщика (запасной код) обновление страницы или повторное открытие /install
// тем же браузером, пока Мастер не отметил «код сохранён», возвращает на шаг с кодом: код виден снова или выпущен
// новый, а прежний тогда не работает. Без сессии Мастера /install отвечает «уже установлено» и кода не показывает.
// Идёт на своей свежей установке C (тот же образ и тот же способ подъёма), поэтому в этом файле и под TWO_INSTALLS=1.
// Пометка «ждём падения» — в tests/expected-fail.json под карточкой 1.12.
test('Т01.13–Т01.15: пока Мастер не подтвердил запасной код, обновление и повторное открытие установщика возвращают шаг с кодом; без сессии Мастера установщик закрыт', async ({ browser }) => {
  test.setTimeout(300_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(C);
  const ctx = await context(browser, C);
  try {
    const page = await ctx.newPage();
    await page.goto(INSTALL);
    await expect(page.getByTestId('installer-create'), 'на свежей установке нет формы создания Мастера').toBeVisible();
    const email = `master-${randomBytes(4).toString('hex')}@example.com`;
    await page.getByTestId('installer-email').fill(email);
    await page.getByTestId('installer-password').fill(newPassword());
    await page.getByTestId('installer-create').click();
    const codeBox = page.getByTestId('recovery-code');
    await expect(codeBox, 'после «Создать Мастера» нет запасного кода').toBeVisible();
    const shown = [(await codeBox.innerText()).trim()];
    expect(shown[0], 'запасной код пустой').not.toBe('');

    // Не отмечая «код сохранён»: обновить страницу, затем открыть /install заново.
    for (const [how, go] of [
      ['обновления страницы', () => page.reload()],
      ['повторного открытия /install', () => page.goto(INSTALL)],
    ] as const) {
      await go();
      await expect(page.getByTestId('installer-closed'), `после ${how} установщик ответил «уже установлено», шаг с кодом потерян`).toHaveCount(0);
      await expect(codeBox, `после ${how} нет шага с запасным кодом`).toBeVisible();
      const code = (await codeBox.innerText()).trim();
      expect(code, `после ${how} запасной код пустой`).not.toBe('');
      shown.push(code);
    }

    // Без сессии Мастера: «уже установлено», кода нет.
    const anon = await context(browser, C);
    try {
      const other = await anon.newPage();
      await other.goto(INSTALL);
      await expect(other.getByTestId('installer-closed'), 'без сессии Мастера /install не ответил «уже установлено»').toBeVisible();
      await expect(other.getByTestId('recovery-code'), 'без сессии Мастера /install показал запасной код').toHaveCount(0);
    } finally {
      await anon.close();
    }

    // Мастер подтверждает последний показанный код, установщик доходит до «готово».
    await page.getByTestId('recovery-code-saved').check();
    await page.getByTestId('installer-next').click();
    await expect(page.getByTestId('installer-done'), 'после подтверждения кода нет шага «готово»').toBeVisible();

    // Прежние коды, если вместо них выпущен новый, не работают; последний показанный — работает.
    const last = shown[shown.length - 1]!;
    const tryCode = async (code: string) => {
      const c = await context(browser, C);
      try {
        const p = await c.newPage();
        await p.goto(LOGIN);
        await p.getByTestId('login-recover-link').click();
        await p.getByTestId('recover-code').fill(code);
        await p.getByTestId('recover-check').click();
        const ok = p.getByTestId('recover-new-password');
        const err = p.getByTestId('recover-error');
        await expect(ok.or(err), 'восстановление по коду не дало ни шага нового пароля, ни ошибки').toBeVisible();
        return await ok.isVisible();
      } finally {
        await c.close();
      }
    };
    for (const old of new Set(shown.filter((c) => c !== last))) {
      expect(await tryCode(old), 'вместо прежнего кода выпущен новый, а прежний всё ещё восстанавливает доступ').toBe(false);
    }
    expect(await tryCode(last), 'последний показанный установщиком запасной код не восстанавливает доступ').toBe(true);
  } finally {
    await ctx.close();
  }
});

// Карточка 2.0 (#74), запись журнала install.recovery-code-reissued (код — вторая часть журнала, карточка 2.2):
// установщик при возврате на шаг с кодом (обновление страницы, повторное открытие /install) выпускает новый запасной
// код — это действие пишется в журнал: кто — Мастер, объект — его учётная запись (user), изменение «backup»:
// valid → replaced; самого кода (ни прежнего, ни нового) в записи нет. Сценарий тот же, что в тесте 1.12, но на своей
// свежей установке D: установщик проходится один раз на установку. Журнал читается запросом из страницы Мастера,
// вошедшего после установщика (cookie Secure: только browserFetch), формат — GET /api/journal → { entries: JournalEntry[] }.
// Запись делает карточка 2.2 (PR #104), пометка «ждём падения» снята.
test('Т13.02, Т13.04: перевыпуск запасного кода в установщике даёт запись журнала — кто Мастер, объект его учётная запись, код действовал → заменён, самого кода в записи нет', async ({ browser }) => {
  test.setTimeout(300_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(D);
  const ctx = await context(browser, D);
  try {
    const page = await ctx.newPage();
    await page.goto(INSTALL);
    await expect(page.getByTestId('installer-create'), 'на свежей установке нет формы создания Мастера').toBeVisible();
    const email = `master-${randomBytes(4).toString('hex')}@example.com`;
    await page.getByTestId('installer-email').fill(email);
    const password = newPassword();
    await page.getByTestId('installer-password').fill(password);
    await page.getByTestId('installer-create').click();
    const codeBox = page.getByTestId('recovery-code');
    await expect(codeBox, 'после «Создать Мастера» нет запасного кода').toBeVisible();
    const shown = [(await codeBox.innerText()).trim()];
    for (const go of [() => page.reload(), () => page.goto(INSTALL)]) {
      await go();
      await expect(codeBox, 'после возврата на установщик нет шага с запасным кодом').toBeVisible();
      shown.push((await codeBox.innerText()).trim());
    }
    const reissued = shown.slice(1).filter((code, i) => code !== shown[i]).length;
    expect(reissued, 'при возврате на шаг с кодом установщик не выпустил новый код — записи перевыпуска нечего проверять').toBeGreaterThan(0);
    await page.getByTestId('recovery-code-saved').check();
    await page.getByTestId('installer-next').click();
    await expect(page.getByTestId('installer-done'), 'после подтверждения кода нет шага «готово»').toBeVisible();

    // Записи журнала глазами Мастера: установщик сессию входа не создаёт, поэтому Мастер входит по почте и паролю.
    await submitLogin(page, email, password);
    await expectSignedIn(page);
    type Entry = { action?: string; who?: string; object?: { type?: string; id?: string | null } | null; change?: Record<string, { before?: unknown; after?: unknown }> };
    const read = async (query: string): Promise<{ text: string; entries: Entry[] }> => {
      const res = await browserFetch(page, `${JOURNAL_API}${query}`);
      expect(res.status, `GET ${JOURNAL_API}${query} от Мастера не отдал записи`).toBe(200);
      const body = JSON.parse(res.text) as { entries?: Entry[] } | Entry[];
      return { text: res.text, entries: Array.isArray(body) ? body : (body.entries ?? []) };
    };
    const action = 'install.recovery-code-reissued';
    let found: Entry[] = [];
    const deadline = Date.now() + 20_000;
    do {
      found = (await read(`?action=${encodeURIComponent(action)}&pageSize=100`)).entries.filter((e) => e.action === action);
      if (found.length >= reissued) break;
      await page.waitForTimeout(1_000);
    } while (Date.now() < deadline);
    expect(found.length, `в журнале записей «${action}» не столько, сколько раз установщик выпустил новый код (${reissued})`).toBe(reissued);
    for (const e of found) {
      expect(e.who ?? '', `в записи «${action}» кто — не Мастер`).toContain(email);
      expect(e.object?.type, `в записи «${action}» объект — не учётная запись (user)`).toBe('user');
      expect(e.change?.backup, `в записи «${action}» нет изменения «backup»: valid → replaced`).toEqual({ before: 'valid', after: 'replaced' });
    }
    // Самого кода нет ни в одной записи журнала: ни прежних, ни последнего.
    const all = await read('?pageSize=100');
    for (const code of new Set(shown)) {
      expect(all.text.includes(code), 'запасной код попал в журнал').toBe(false);
    }
  } finally {
    await ctx.close();
  }
});

// Карточка 2.0, блок 2б (#74, решение тимлида 7699378679): очередь заданий, карточка 2.3 (#126). Договор —
// тело #126 и комментарий тимлида 7699443708: тестовое задание selftest.count считает до 5, шаг в 1 с, точка
// checkpoint = { step: число завершённых шагов, starts: [шаг, с которого начинался каждый запуск обработчика] }.
// Тест на своей свежей установке E (общую установку не гасит): Мастер ставит задание, дожидается шага 1–4,
// сервер установки убивается (docker compose kill system — без мягкой остановки, база остаётся) и поднимается снова.
// После этого задание доходит до step = 5 и «завершено», запусков ≥ 2, последний начался не с нуля и не раньше
// шага, который Мастер видел перед остановкой (точного шага в момент kill снаружи не прочесть: между чтением
// и kill шаг может вырасти на один). Пометка «ждём падения» — в tests/expected-fail.json под «2.3».
test('Т01.16: задание очереди, прерванное остановкой сервера, после подъёма продолжается с последней точки, а не с начала', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(E);
  const ctx = await context(browser, E);
  try {
    const page = await ctx.newPage();
    const master = await runInstaller(browser, E.base);
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);

    type Job = { id: string; name: string; state: string; checkpoint: { step?: number; starts?: number[] } | null; finishedAt: string | null };
    const readJob = async (id: string): Promise<Job | undefined> => {
      const res = await browserFetch(page, JOBS_API);
      expect(res.status, `Мастер: GET ${JOBS_API} не отдал задания (${res.text.slice(0, 200)})`).toBe(200);
      return ((JSON.parse(res.text) as { items?: Job[] }).items ?? []).find((j) => j.id === id);
    };

    const posted = await browserFetch(page, JOBS_SELFTEST_API, { method: 'POST', contentType: 'application/json', body: '{}' });
    expect(posted.status, `Мастер: POST ${JOBS_SELFTEST_API} не поставил задание (${posted.text.slice(0, 200)})`).toBe(202);
    const id = (JSON.parse(posted.text) as { id?: string }).id ?? '';
    expect(id, 'в ответе постановки нет id задания').toBeTruthy();

    // Ждём, пока задание сделает хотя бы один шаг, но не закончит.
    let seen = 0;
    const startDeadline = Date.now() + 30_000;
    while (Date.now() < startDeadline) {
      const step = (await readJob(id))?.checkpoint?.step ?? 0;
      if (step >= 1) {
        seen = step;
        break;
      }
      await page.waitForTimeout(150);
    }
    expect(seen, 'задание не сделало ни одного шага за 30 с').toBeGreaterThanOrEqual(1);
    expect(seen, 'задание закончилось раньше, чем его успели прервать').toBeLessThan(5);

    compose(E, ['kill', 'system']);
    compose(E, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120']);

    // Сессия Мастера переживает перезапуск сервера (она в базе); если нет — входим снова.
    await page.goto('/');
    if ((await browserFetch(page, '/api/me')).status !== 200) {
      await submitLogin(page, master.email, master.password);
      await expectSignedIn(page);
    }

    let job: Job | undefined;
    const deadline = Date.now() + 120_000;
    do {
      job = await readJob(id);
      if (job?.finishedAt) break;
      await page.waitForTimeout(1_000);
    } while (Date.now() < deadline);
    expect(job?.name, 'имя задания не selftest.count').toBe('selftest.count');
    expect(job?.state, 'прерванное задание не дошло до «завершено» за 120 с после подъёма').toBe('completed');
    expect(job?.checkpoint?.step, 'задание завершено не на 5-м шаге').toBe(5);
    const starts = job?.checkpoint?.starts ?? [];
    expect(starts.length, `после остановки обработчик не запускался снова (starts = ${JSON.stringify(starts)})`).toBeGreaterThanOrEqual(2);
    expect(starts[0], 'первый запуск начался не с шага 0').toBe(0);
    const last = starts[starts.length - 1] ?? 0;
    expect(last, `после подъёма задание начато с начала, а не с точки (starts = ${JSON.stringify(starts)})`).toBeGreaterThan(0);
    expect(last, `после подъёма задание начато раньше шага ${seen}, который был сделан до остановки`).toBeGreaterThanOrEqual(seen);
    expect(last, 'после подъёма задание начато с шага, которого не было').toBeLessThan(5);
  } finally {
    await ctx.close();
  }
});

// Карточка 2.0, блок 3а (#74, задание тимлида 7701033320; уточнения 7701153246): подъём Системы из копии —
// карточка 2.5 (#130). Строки ТЗ: Т01.16 (подъём из копии), Т01.12, Т13.19 (журнал в копию не входит).
// На своей установке F Мастер приглашает человека (почты нет — ссылка на экране), создаёт вещь, сохраняет место
// копий — заглушку S3 теста — и делает копию «сейчас». Файл копии тест берёт из заглушки.
// `restore` на заполненной F без --force отказывает кодом 2, данные F целы. Новая установка G: поднимается только
// база (сервер не запускался, миграций нет — база пустая), `docker compose run … system restore --from <файл>`,
// затем установка целиком. На G входят прежний Мастер и человек, вещь та же, место копий то же; в журнале G нет
// ни одной записи о действиях на F (журнал в копию не входит), записи после подъёма (вход) допустимы.
// Копию прежней версии на новой (Т01.08, Т01.09, Н.11) приёмка не проверяет: образ в прогоне один, это
// интеграционные тесты карточки. Пометка «ждём падения» — в tests/expected-fail.json под «2.5».
test('Т01.16, Т13.19: Систему поднимают из копии одной командой на пустой базе — люди, вещь и настройки на месте, журнала из копии нет; на непустой базе без --force отказ', async ({ browser }) => {
  test.setTimeout(600_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  const stub = await startS3Stub();
  const dumpDir = mkdtempSync(join(tmpdir(), 'system-restore-'));
  chmodSync(dumpDir, 0o755);
  try {
    up(F);
    const master = await runInstaller(browser, F.base);
    const person = { email: `kept-${randomBytes(3).toString('hex')}@outside.example.net`, password: newPassword() };
    const title = `вещь до копии ${randomBytes(4).toString('hex')}`;
    const bucket = `restore-${randomBytes(4).toString('hex')}`;
    const prefix = 'copies';
    stub.ensureBucket(bucket);
    let thingId = '';
    let name = '';
    let target: Record<string, unknown> = {};

    const ctxF = await context(browser, F);
    try {
      const page = await ctxF.newPage();
      await submitLogin(page, master.email, master.password);
      await expectSignedIn(page);

      // Человек: приглашение по ссылке на экране (почты на F нет).
      await page.goto(SYSTEM_PEOPLE);
      await page.getByTestId('people-invite-email').fill(person.email);
      await page.getByTestId('people-invite').click();
      const link = page.getByTestId('people-invite-link');
      await expect(link, 'на F без почты нет ссылки приглашения').toBeVisible();
      const tag = await link.evaluate((el) => el.tagName.toLowerCase());
      const href = new URL(tag === 'input' || tag === 'textarea' ? await link.inputValue() : await link.innerText(), F.base);
      const invited = await context(browser, F);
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
      const created = await browserFetch(page, THINGS_API, { method: 'POST', contentType: 'application/json', body: JSON.stringify({ kind: 'record', title }) });
      expect(created.status, `на F не создана вещь (${created.text.slice(0, 200)})`).toBe(201);
      thingId = (JSON.parse(created.text) as { id: string }).id;

      // Место копий и копия «сейчас».
      const saved = await browserFetch(page, BACKUPS_TARGET_API, {
        method: 'PUT', contentType: 'application/json',
        body: JSON.stringify({ kind: 's3', endpoint: stub.endpoint, bucket, prefix, accessKeyId: 'AKRESTORE', secretAccessKey: `secret-${randomBytes(12).toString('hex')}` }),
      });
      expect(saved.status, `на F не сохранено место копий (${saved.text.slice(0, 300)})`).toBe(200);
      target = (JSON.parse(saved.text) as { target: Record<string, unknown> }).target;
      const run = await browserFetch(page, BACKUPS_RUN_API, { method: 'POST', contentType: 'application/json', body: '{}' });
      expect(run.status, `на F не поставлена копия (${run.text.slice(0, 200)})`).toBe(202);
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
      expect(state, 'копия на F не завершилась за 90 с').toBe('completed');
      const last = (JSON.parse((await browserFetch(page, BACKUPS_API)).text) as { last: { name: string; ok: boolean } | null }).last;
      expect(last?.ok, 'последняя копия на F не удалась').toBe(true);
      name = last!.name;
      const obj = stub.get(bucket, `${prefix}/${name}`);
      expect(obj, `копии ${prefix}/${name} нет в хранилище; есть: ${stub.keys(bucket).join(', ') || 'ничего'}`).toBeTruthy();
      writeFileSync(join(dumpDir, name), obj!.body, { mode: 0o644 });

      // На заполненной базе без --force — отказ кодом 2, данные на месте.
      let refused: { status?: number | null } | undefined;
      try {
        compose(F, ['run', '--rm', '-T', '-v', `${dumpDir}:/restore:ro`, 'system', 'restore', '--from', `/restore/${name}`]);
      } catch (e) {
        refused = e as { status?: number | null };
      }
      expect(refused, 'restore на непустой базе без --force прошёл').toBeTruthy();
      expect(refused?.status, 'restore на непустой базе без --force вышел не с кодом 2').toBe(2);
      const still = await browserFetch(page, `${THINGS_API}/${thingId}`);
      expect(still.status, 'после отказа restore вещи на F нет').toBe(200);
    } finally {
      await ctxF.close();
    }

    // Новая установка G: только база, подъём из копии, затем установка целиком.
    prepare(G);
    compose(G, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120', 'db']);
    compose(G, ['run', '--rm', '-T', '-v', `${dumpDir}:/restore:ro`, 'system', 'restore', '--from', `/restore/${name}`]);
    compose(G, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120']);

    const ctxG = await context(browser, G);
    try {
      const page = await ctxG.newPage();
      await page.goto(INSTALL);
      await expect(page.getByTestId('installer-create'), 'поднятая из копии G предлагает установщик, как пустая').toHaveCount(0);
      await submitLogin(page, master.email, master.password);
      await expectSignedIn(page);
      const thing = await browserFetch(page, `${THINGS_API}/${thingId}`);
      expect(thing.status, 'на G нет вещи из копии').toBe(200);
      expect((JSON.parse(thing.text) as { title: string }).title, 'вещь на G не та').toBe(title);
      const backups = JSON.parse((await browserFetch(page, BACKUPS_API)).text) as { target: Record<string, unknown> };
      expect(backups.target, 'место копий на G не то, что было на F').toEqual(target);

      const journal = await browserFetch(page, `${JOURNAL_API}?pageSize=100`);
      expect(journal.status, 'Мастер на G не читает журнал').toBe(200);
      const body = JSON.parse(journal.text) as { entries?: { action?: string }[] } | { action?: string }[];
      const entries = Array.isArray(body) ? body : (body.entries ?? []);
      const fromF = entries.filter((e) => ['install.completed', 'invite.created', 'invite.accepted', 'settings.changed'].includes(e.action ?? '') || (e.action ?? '').startsWith('thing.') || (e.action ?? '').startsWith('backup.'));
      expect(fromF.map((e) => e.action), 'в журнале G есть записи о действиях на F — журнал попал в копию').toEqual([]);
      expect(journal.text.includes(thingId), 'в журнале G есть запись о вещи с F').toBe(false);
      expect(journal.text.includes(person.email), 'в журнале G есть запись о человеке с F').toBe(false);

      const personCtx = await context(browser, G);
      try {
        const p = await personCtx.newPage();
        await submitLogin(p, person.email, person.password);
        await expectSignedIn(p);
      } finally {
        await personCtx.close();
      }
    } finally {
      await ctxG.close();
    }
  } finally {
    await stub.close();
    rmSync(dumpDir, { recursive: true, force: true });
  }
});

// Карточка 2.0, блок 3б (#74, задание тимлида 7701198585): код личного — карточка 2.4 (#133, уточнения 7701738744).
// Строки ТЗ: Т08.29, Т01.16 (личное после перезапуска закрыто до ввода кода — в части состояния).
// На своей установке H (общую установку тест не трогает): до создания — absent, пробное шифрование и ввод кода 409;
// Мастер создаёт код (201, состояние open), второе создание 409, пробное шифрование 200. `docker compose restart keys`
// → состояние closed, пробное шифрование 423 personal-closed, но вход, вещи и копии отвечают как обычно; неверный код
// → 400 wrong-code, состояние прежнее; верный → open, пробное шифрование 200. Пересоздание одного сервиса system
// (как при выкатке) личное не закрывает. В журнале есть personal-key.created, .open-failed, .opened; кода в журнале нет.
// Права не-Мастера и без входа — в stage2/personal-key.spec.ts на общей установке. Пометка «ждём падения» — «2.4».
test('Т08.29, Т01.16: код личного создаётся один раз; после перезапуска хранилища личное закрыто до ввода кода, остальное работает; выкатка system личное не закрывает', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(H);
  const master = await runInstaller(browser, H.base);
  const ctx = await context(browser, H);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);
    const post = (path: string, body: unknown = {}) => browserFetch(page, path, { method: 'POST', contentType: 'application/json', body: JSON.stringify(body) });
    const state = async (): Promise<string> => {
      const res = await browserFetch(page, PERSONAL_KEY_API);
      expect(res.status, `Мастер: GET ${PERSONAL_KEY_API} не ответил (${res.text.slice(0, 200)})`).toBe(200);
      return (JSON.parse(res.text) as { state?: string }).state ?? '';
    };
    const waitState = async (want: string, why: string): Promise<void> => {
      await expect.poll(state, { message: why, timeout: 60_000, intervals: [500, 1_000] }).toBe(want);
    };

    // До создания: личного ещё нет.
    expect(await state(), 'до создания кода состояние не absent').toBe('absent');
    const early = await post(PERSONAL_KEY_SELFTEST_API);
    expect(early.status, 'пробное шифрование до создания кода не 409').toBe(409);
    expect((JSON.parse(early.text) as { error?: string }).error).toBe('not-created');
    expect((await post(PERSONAL_KEY_OPEN_API, { code: 'x' })).status, 'ввод кода до создания не 409').toBe(409);

    // Создание: один раз.
    const created = await post(PERSONAL_KEY_API);
    expect(created.status, `код личного не создан (${created.text.slice(0, 200)})`).toBe(201);
    const code = (JSON.parse(created.text) as { code?: string }).code ?? '';
    expect(code.length, 'в ответе создания нет кода').toBeGreaterThan(0);
    expect(await state(), 'после создания кода состояние не open').toBe('open');
    const twice = await post(PERSONAL_KEY_API);
    expect(twice.status, 'код личного создан второй раз').toBe(409);
    expect(twice.text, 'повторное создание выдало код').not.toContain(code);
    const ok = await post(PERSONAL_KEY_SELFTEST_API);
    expect(ok.status, `пробное шифрование при открытом личном не прошло (${ok.text.slice(0, 200)})`).toBe(200);
    expect(JSON.parse(ok.text)).toEqual({ ok: true });

    // Перезапуск хранилища: личное закрыто, остальное работает.
    compose(H, ['restart', 'keys']);
    await waitState('closed', 'после перезапуска хранилища ключей личное не закрылось за 60 с');
    const locked = await post(PERSONAL_KEY_SELFTEST_API);
    expect(locked.status, 'пробное шифрование при закрытом личном не 423').toBe(423);
    expect((JSON.parse(locked.text) as { error?: string }).error).toBe('personal-closed');
    for (const path of ['/api/me', THINGS_API, BACKUPS_API]) {
      const res = await browserFetch(page, path);
      expect(res.status, `при закрытом личном GET ${path} не отвечает как обычно`).toBe(200);
    }
    const fresh = await context(browser, H);
    try {
      const p = await fresh.newPage();
      await submitLogin(p, master.email, master.password);
      await expectSignedIn(p);
    } finally {
      await fresh.close();
    }

    // Неверный код — отказ, состояние прежнее; верный — open.
    const wrong = await post(PERSONAL_KEY_OPEN_API, { code: `${code}x` });
    expect(wrong.status, 'неверный код принят').toBe(400);
    expect((JSON.parse(wrong.text) as { error?: string }).error).toBe('wrong-code');
    expect(await state(), 'после неверного кода состояние изменилось').toBe('closed');
    const opened = await post(PERSONAL_KEY_OPEN_API, { code });
    expect(opened.status, `верный код не открыл личное (${opened.text.slice(0, 200)})`).toBe(200);
    expect(JSON.parse(opened.text)).toEqual({ state: 'open' });
    expect(await state()).toBe('open');
    expect((await post(PERSONAL_KEY_SELFTEST_API)).status, 'после ввода кода пробное шифрование не проходит').toBe(200);

    // Выкатка: пересоздаётся только system, хранилище остаётся открытым.
    compose(H, ['up', '-d', '--no-build', '--no-deps', '--force-recreate', '--wait', '--wait-timeout', '120', 'system']);
    await page.goto('/');
    if ((await browserFetch(page, '/api/me')).status !== 200) {
      await submitLogin(page, master.email, master.password);
      await expectSignedIn(page);
    }
    await waitState('open', 'пересоздание сервиса system закрыло личное');
    expect((await post(PERSONAL_KEY_SELFTEST_API)).status, 'после пересоздания system пробное шифрование не проходит').toBe(200);

    // Журнал: создание, неудачный и удачный ввод; самого кода нет.
    const journal = await browserFetch(page, `${JOURNAL_API}?pageSize=100`);
    expect(journal.status, 'Мастер на H не читает журнал').toBe(200);
    const body = JSON.parse(journal.text) as { entries?: { action?: string }[] } | { action?: string }[];
    const actions = (Array.isArray(body) ? body : (body.entries ?? [])).map((e) => e.action ?? '');
    for (const a of ['personal-key.created', 'personal-key.open-failed', 'personal-key.opened']) {
      expect(actions, `в журнале нет записи ${a}`).toContain(a);
    }
    expect(journal.text.includes(code), 'код личного попал в журнал').toBe(false);
  } finally {
    await ctx.close();
  }
});

// Карточка 2.0, блок 3в (#74, задание тимлида 7702382892): экран «Код личного» на «Система → Данные» — карточка 2.4э
// (#137, метки там; договор сервера #133 с комментариями 7701738744 и 7701829379). Строка ТЗ: Т08.29.
// На своей установке I, в браузере: состояние absent → «Создать код» → код показан один раз; после флажка и «Готово»
// кода на странице нет, состояние open. `docker compose restart keys` → после обновления страницы closed (опрос
// до 60 с, как в 3б — #74 7701938033); неверный код → personal-key-error, состояние прежнее; верный (тест сохранил
// его при создании) → open, ошибки нет. Права не-Мастера на экран покрыты в блоке 3а. Пометка «ждём падения» — «2.4э».
test('Т08.29: экран «Код личного» — Мастер создаёт код и видит его один раз; после перезапуска хранилища экран показывает «закрыто», неверный код даёт ошибку, верный открывает', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(I);
  const master = await runInstaller(browser, I.base);
  const ctx = await context(browser, I);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);
    const stateBox = page.getByTestId('personal-key-state');
    const screenState = async (): Promise<string> => {
      await page.goto(SYSTEM_DATA);
      await stateBox.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
      return (await stateBox.getAttribute('data-state').catch(() => null)) ?? '';
    };

    await page.goto(SYSTEM_DATA);
    await expect(stateBox, 'на «Система → Данные» нет блока «Код личного»').toBeVisible({ timeout: 10_000 });
    await expect(stateBox, 'до создания кода состояние на экране не absent').toHaveAttribute('data-state', 'absent');

    // Создание: код показан один раз, после «Готово» его на странице нет.
    await page.getByTestId('personal-key-create').click();
    const codeBox = page.getByTestId('personal-key-code');
    await expect(codeBox, 'после «Создать код» код не показан').toBeVisible({ timeout: 30_000 });
    const tag = await codeBox.evaluate((el) => el.tagName.toLowerCase());
    const code = (tag === 'input' || tag === 'textarea' ? await codeBox.inputValue() : await codeBox.innerText()).trim();
    expect(code.length, 'показанный код пуст').toBeGreaterThan(0);
    await page.getByTestId('personal-key-saved').check();
    await page.getByTestId('personal-key-done').click();
    await expect(codeBox, 'после «Готово» код ещё на экране').toHaveCount(0);
    expect(await page.content(), 'после «Готово» код остался в странице').not.toContain(code);
    await expect(stateBox, 'после создания кода состояние на экране не open').toHaveAttribute('data-state', 'open');
    await page.reload();
    await expect(stateBox).toHaveAttribute('data-state', 'open');
    expect(await page.content(), 'после обновления страницы код снова показан').not.toContain(code);
    await expect(page.getByTestId('personal-key-create'), 'после создания кнопка «Создать код» осталась').toHaveCount(0);

    // Перезапуск хранилища: экран показывает «закрыто».
    compose(I, ['restart', 'keys']);
    await expect.poll(screenState, { message: 'после перезапуска хранилища экран не показал closed за 60 с', timeout: 60_000, intervals: [1_000, 2_000] }).toBe('closed');

    // Неверный код: ошибка у поля, состояние прежнее.
    const input = page.getByTestId('personal-key-input');
    await expect(input, 'в состоянии closed нет поля кода').toBeVisible();
    await expect(input, 'поле кода не скрывает ввод').toHaveAttribute('type', 'password');
    await expect(page.getByTestId('personal-key-error'), 'ошибка видна до ввода кода').toHaveCount(0);
    await input.fill(`${code}x`);
    await page.getByTestId('personal-key-open').click();
    await expect(page.getByTestId('personal-key-error'), 'неверный код не дал ошибки').toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('personal-key-error')).toHaveAttribute('role', 'alert');
    await expect(stateBox, 'после неверного кода состояние изменилось').toHaveAttribute('data-state', 'closed');
    const api = await browserFetch(page, PERSONAL_KEY_API);
    expect((JSON.parse(api.text) as { state?: string }).state, 'после неверного кода сервер не closed').toBe('closed');

    // Верный код открывает личное.
    await input.fill(code);
    await page.getByTestId('personal-key-open').click();
    await expect(stateBox, 'верный код не открыл личное').toHaveAttribute('data-state', 'open', { timeout: 60_000 });
    await expect(page.getByTestId('personal-key-error'), 'после верного кода осталась ошибка').toHaveCount(0);
    await expect.poll(screenState, { message: 'после обновления страницы личное не open', timeout: 60_000 }).toBe('open');
  } finally {
    await ctx.close();
  }
});

// Карточка 3.0 (#182): чат при запертом хранилище ключей. План этапа 3 (#181): личный чат и ключ модели шифруются
// через хранилище ключей (карточка 2.4), поэтому после перезапуска хранилища модели отвечают только после ввода кода
// Мастером. Строки ТЗ: Т05.05 (история на месте), Т08.22 (личный чат зашифрован). Договоры: сервер чата #186
// (7904831906: 423 personal-closed), подключения #184. На своей установке J, по образцу Т08.29 (установка H):
// чат с ответом заглушки модели → `docker compose restart keys` → отправка и чтение истории дают 423 personal-closed,
// экран чата показывает причину (chat-closed) → Мастер вводит код → тот же чат снова отвечает, история на месте.
// Пометка «ждём падения» — «3.5» (экран; адреса сервера — 3.4, она сливается раньше).
test('Т05.05, Т08.22: после перезапуска хранилища ключей личный чат закрыт и человек видит причину; после ввода кода Мастером чат снова отвечает, история на месте', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(J);
  const master = await runInstaller(browser, J.base);
  const stub = await startLlmStub();
  const ctx = await context(browser, J);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);
    const created = await browserFetch(page, PERSONAL_KEY_API, { method: 'POST', ...json({}) });
    expect(created.status, `код личного не создан (${created.text.slice(0, 200)})`).toBe(201);
    const code = parse<{ code: string }>(created).code;

    await connectStub(page, stub, FAST_MODEL);
    const chatId = await createChatApi(page);
    const before = 'до перезапуска хранилища';
    expect((await sendAndWait(page, chatId, before)).text, 'до перезапуска чат не ответил').toBe(fastAnswer(before));

    compose(J, ['restart', 'keys']);
    const state = async (): Promise<string> => parse<{ state?: string }>(await browserFetch(page, PERSONAL_KEY_API)).state ?? '';
    await expect.poll(state, { message: 'после перезапуска хранилища ключей личное не закрылось за 60 с', timeout: 60_000, intervals: [500, 1_000] }).toBe('closed');

    const calls = stub.completions().length;
    const send = await sendApi(page, chatId, 'при запертом хранилище');
    expect(send.status, `отправка при запертом хранилище не 423 (${send.text.slice(0, 200)})`).toBe(423);
    expect(parse<{ error?: string }>(send).error, 'причина не «личное закрыто»').toBe('personal-closed');
    expect(stub.completions().length, 'при запертом хранилище запрос ушёл к поставщику').toBe(calls);
    const read = await browserFetch(page, chatMessagesApi(chatId));
    expect(read.status, `чтение истории при запертом хранилище не 423 (${read.text.slice(0, 200)})`).toBe(423);
    expect(read.text.includes(before), 'при запертом хранилище история личного чата отдана открытым текстом').toBe(false);

    await page.goto(chatPage(chatId));
    await expect(page.getByTestId('chat-closed'), 'на экране чата нет причины «хранилище заперто»').toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('chat-message'), 'при запертом хранилище на экране видны сообщения').toHaveCount(0);

    const opened = await browserFetch(page, PERSONAL_KEY_OPEN_API, { method: 'POST', ...json({ code }) });
    expect(opened.status, `код Мастера не открыл хранилище (${opened.text.slice(0, 200)})`).toBe(200);
    const after = 'после ввода кода';
    expect((await sendAndWait(page, chatId, after)).text, 'после ввода кода чат не ответил').toBe(fastAnswer(after));

    await page.goto(chatPage(chatId));
    await expect(page.getByTestId('chat-closed'), 'после ввода кода причина «заперто» осталась').toHaveCount(0);
    await expect(messages(page, 'person').filter({ hasText: before }), 'после ввода кода нет сообщения до перезапуска').toHaveCount(1);
    await expect(messages(page, 'agent').last().getByTestId('chat-message-text'), 'после ввода кода нет нового ответа').toHaveText(fastAnswer(after));
  } finally {
    await ctx.close();
    await stub.close();
  }
});

// Карточка 3.23 (#238), экран агентов: метки — комментарий 7938002822, решение тимлида 7938010821, объём #197 7938011101.
// Тест (в) перечня: при запертом хранилище ключей список агентов в «Комп» виден (подсказку он не читает, договор 3.14,
// #227 7927789034), а на странице агента вместо подсказки — agent-prompt-locked с data-state="closed", без текста подсказки
// и без поля для неё; имя видно. На своей установке K, по образцу Т08.29 (установка H). Пометка «ждём падения» — «3.23».
test('Т05.04: при запертом хранилище ключей список агентов в «Комп» виден, а на странице агента вместо подсказки «закрыто» — без текста подсказки и без поля', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(K);
  const master = await runInstaller(browser, K.base);
  const ctx = await context(browser, K);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);
    const created = await browserFetch(page, PERSONAL_KEY_API, { method: 'POST', ...json({}) });
    expect(created.status, `код личного не создан (${created.text.slice(0, 200)})`).toBe(201);
    const name = `Юрист ${randomBytes(4).toString('hex')}`;
    const prompt = `Тайная подсказка ${randomBytes(4).toString('hex')}`;
    const made = await browserFetch(page, AGENTS_API, { method: 'POST', ...json({ name, prompt }) });
    expect(made.status, `агент не создан (${made.text.slice(0, 200)})`).toBe(201);
    const agentId = parse<{ agent: { id: string } }>(made).agent.id;

    compose(K, ['restart', 'keys']);
    const state = async (): Promise<string> => parse<{ state?: string }>(await browserFetch(page, PERSONAL_KEY_API)).state ?? '';
    await expect.poll(state, { message: 'после перезапуска хранилища ключей личное не закрылось за 60 с', timeout: 60_000, intervals: [500, 1_000] }).toBe('closed');

    await page.goto(CABINET_COMP);
    const row = page.locator(`[data-testid="comp-agent"][data-id="${agentId}"]`);
    await expect(row, 'при запертом хранилище агента нет в списке «Комп»').toContainText(name, { timeout: 15_000 });
    await expect(page.getByTestId('comp-agents-error'), 'при запертом хранилище список агентов с ошибкой').toHaveCount(0);

    await page.goto(agentPage(agentId));
    await expect(page.getByTestId('agent-page'), 'при запертом хранилище страница агента не открылась').toBeVisible({ timeout: 15_000 });
    const locked = page.getByTestId('agent-prompt-locked');
    await expect(locked, 'нет состояния «подсказка закрыта»').toBeVisible();
    await expect(locked, 'причина не «хранилище заперто»').toHaveAttribute('data-state', 'closed');
    await expect(page.getByTestId('agent-prompt'), 'при запертом хранилище есть поле подсказки').toHaveCount(0);
    await expect(page.getByTestId('agent-prompt-save'), 'при запертом хранилище подсказку можно сохранить').toHaveCount(0);
    expect(await page.locator('body').innerText(), 'при запертом хранилище на странице текст подсказки').not.toContain(prompt);
    await expect(page.getByTestId('agent-name'), 'при запертом хранилище не видно имени агента').toHaveValue(name);
  } finally {
    await ctx.close();
  }
});

// Карточка 3.30 (#296): пока ключ модели сохранить некуда, на вкладке «Модели» нет неработающей формы, вместо неё один
// понятный шаг. На своей установке L: до кода личного и при запертом хранилище — Мастеру кнопка в «Система → Данные»,
// приглашённому — слова без кнопки; после кода Мастер возвращается кнопкой, и форма рабочая без обновления страницы,
// у приглашённого с открытой вкладкой она появляется сама. Метки — #296, 7963007105. Состав формы не проверяется: его решает владелец. Пометка «ждём падения» — «3.30».
test('Т02.01, Т08.29: пока код личного не создан или хранилище заперто, на вкладке «Модели» вместо формы один шаг — Мастеру с переходом в «Данные», остальным без него; после кода форма сразу рабочая', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(L);
  const master = await runInstaller(browser, L.base);
  const ctx = await context(browser, L);
  let guest: BrowserContext | undefined;
  try {
    const page = await ctx.newPage();
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);

    /** Вместо формы — шаг state; у кого есть доступ в «Система → Данные», тот переходит туда прямо из шага. */
    const expectStep = async (who: string, p: Page, state: 'absent' | 'closed', canFix: boolean): Promise<void> => {
      await p.goto(SETTINGS_MODELS);
      const step = p.getByTestId(`llm-store-${state}`);
      await expect(step, `${who}: на вкладке «Модели» не сказано, что ключ сохранить некуда`).toBeVisible({ timeout: 15_000 });
      for (const field of ['provider', 'name', 'key', 'save']) {
        await expect(p.getByTestId(`llm-add-${field}`), `${who}: видна неработающая форма подключения`).toHaveCount(0);
      }
      const link = p.getByTestId(`llm-store-${state}-link`);
      if (!canFix) {
        await expect(link, `${who}: предложен переход туда, куда человека не пустят`).toHaveCount(0);
        return;
      }
      await link.click();
      await expect(p, `${who}: шаг не ведёт в «Система → Данные»`).toHaveURL(new RegExp(`${SYSTEM_DATA}(?:[?#].*)?$`));
      await expect(p.getByTestId('personal-key-state'), `${who}: в «Данных» другое состояние`).toHaveAttribute('data-state', state, { timeout: 15_000 });
    };
    /** Вкладка уже открыта и не обновляется: форма должна ожить сама. */
    const expectForm = async (when: string, p: Page): Promise<void> => {
      await expect(p.getByTestId('llm-add-key'), `${when}: форма подключения не работает, ключ ввести нельзя`).toBeEditable({ timeout: 30_000 });
      for (const state of ['absent', 'closed', 'unavailable']) {
        await expect(p.getByTestId(`llm-store-${state}`), `${when}: сказано, что ключ сохранить некуда`).toHaveCount(0);
      }
    };
    /** Из «Данных», куда привёл шаг, обратно на «Модели» — кнопкой, а не адресом. */
    const backToModels = async (): Promise<void> => {
      await page.getByTestId('personal-key-to-models').click();
      await expect(page, 'из «Данных» не вернуться на «Модели»').toHaveURL(new RegExp(`${SETTINGS_MODELS}$`));
    };

    const email = `guest-${suffix}@example.com`;
    await invite(page, email);
    const link = await shownInviteLink(page);
    expect(link, 'без почты Мастеру не показана ссылка приглашения').toBeTruthy();
    const { pathname, search, hash } = new URL(link ?? '', L.base);
    const invited = await acceptInvitation(browser, new URL(pathname + search + hash, L.base).toString());
    await invited.context.close();
    guest = await context(browser, L);
    const guestPage = await guest.newPage();
    await submitLogin(guestPage, email, invited.password);
    await expectSignedIn(guestPage);

    await expectStep('приглашённый до кода', guestPage, 'absent', false);
    await expectStep('Мастер до кода', page, 'absent', true);

    // Телефон 390 px по-украински: язык подменяем в ответе только этой странице.
    const phone = await ctx.newPage();
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.route('**/api/me', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...((await res.json()) as object), language: 'uk' } });
    });
    await phone.goto(SETTINGS_MODELS);
    await expect(phone.getByTestId('llm-store-absent-link'), 'на телефоне нет перехода в «Данные»').toBeInViewport({ timeout: 15_000 });
    const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, 'на телефоне у шага боковая прокрутка').toBeLessThanOrEqual(1);
    await phone.close();

    await page.getByTestId('personal-key-create').click();
    const codeBox = page.getByTestId('personal-key-code');
    await expect(codeBox, 'код личного не показан').toBeVisible({ timeout: 30_000 });
    const code = (await codeBox.evaluate((el) => (el instanceof HTMLInputElement ? el.value : (el.textContent ?? '')))).trim();
    await page.getByTestId('personal-key-saved').check();
    await page.getByTestId('personal-key-done').click();
    await backToModels();
    await expectForm('сразу после создания кода', page);

    compose(L, ['restart', 'keys']);
    const state = async (): Promise<string> => parse<{ state?: string }>(await browserFetch(page, PERSONAL_KEY_API)).state ?? '';
    await expect.poll(state, { message: 'после перезапуска хранилища ключей личное не закрылось за 60 с', timeout: 60_000, intervals: [500, 1_000] }).toBe('closed');
    await expectStep('приглашённый при запертом хранилище', guestPage, 'closed', false);
    await expectStep('Мастер при запертом хранилище', page, 'closed', true);
    await page.getByTestId('personal-key-input').fill(code);
    await page.getByTestId('personal-key-open').click();
    await expect(page.getByTestId('personal-key-state'), 'верный код не открыл хранилище').toHaveAttribute('data-state', 'open', { timeout: 60_000 });
    await backToModels();
    await expectForm('сразу после ввода кода', page);
    await expectForm('приглашённый с открытой вкладкой после ввода кода', guestPage);
  } finally {
    await guest?.close();
    await ctx.close();
  }
});

// Карточка 6.43 (#316): узел задачи хранит Система (Т07.29). Остальные тесты узла — stage3/chat.spec.ts; здесь только
// перезапуск, на своей установке N. Хранилище ключей не перезапускается: личное остаётся открытым.
test('Т07.29: после перезапуска Системы задача чата с планом и текущим пунктом целиком идёт в следующий запрос к модели', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(N);
  const master = await runInstaller(browser, N.base);
  const stub = await startLlmStub();
  const ctx = await context(browser, N);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);
    const created = await browserFetch(page, PERSONAL_KEY_API, { method: 'POST', ...json({}) });
    expect(created.status, `код личного не создан (${created.text.slice(0, 200)})`).toBe(201);
    const model = 'gpt-stub'; // инструменты Система даёт только известным семействам
    stub.addModel(model);
    await connectStub(page, stub, model);
    const chatId = await createChatApi(page);

    const words = 'Собери справку: найди числа, потом напиши выводы.';
    const node = (change: Record<string, unknown>) => ({ name: 'task', args: { changes: [change] } });
    stub.queueToolCalls([
      node({ op: 'open', aim: 'для встречи', deliverable: 'справка на страницу' }),
      node({ op: 'plan', node: 'T1', items: [{ deliverable: 'найденные числа' }, { deliverable: 'написанные выводы' }] }),
      node({ op: 'status', node: 'T1', status: 'awaiting-ok' }),
    ]);
    expect((await sendAndWait(page, chatId, words)).status, 'ответ с задачей не завершён').toBe('done');
    stub.queueToolCalls([
      node({ op: 'status', node: 'T1', status: 'working' }),
      node({ op: 'status', node: 'T1.1', status: 'awaiting-ok' }),
      node({ op: 'status', node: 'T1.1', status: 'working' }),
      node({ op: 'status', node: 'T1.1', status: 'done' }),
    ]);
    expect((await sendAndWait(page, chatId, 'ок')).status, 'ответ после «ок» не завершён').toBe('done');

    compose(N, ['restart', 'system']);
    compose(N, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120']);
    await page.goto('/');
    if ((await browserFetch(page, '/api/me')).status !== 200) {
      await submitLogin(page, master.email, master.password);
      await expectSignedIn(page);
    }

    const since = stub.completions().length;
    expect((await sendAndWait(page, chatId, 'продолжай')).status, 'после перезапуска чат не ответил').toBe('done');
    const said = messageText(stub.completions()[since]?.messages.filter((m) => m.role === 'user').at(-1)?.content);
    expect(said, 'после перезапуска задачи нет в запросе').toContain('Task T1 [working]');
    for (const part of [words, 'Aim: для встречи', 'Deliverable: справка на страницу']) expect(said, 'после перезапуска узел не целиком').toContain(part);
    expect(said, 'готовый пункт после перезапуска не готов').toMatch(/T1\.1 \[done\].*найденные числа/);
    expect(said, 'текущий пункт после перезапуска не второй').toMatch(/T1\.2 \[filling\] \(current\).*написанные выводы/);
  } finally {
    await ctx.close();
    await stub.close();
  }
});

// Карточка 5.11 (#274), договор 7949833051, объём #252 7950040892: личные сообщения лежат шифротекстом, при запертом хранилище
// поиск по ним не идёт и говорит об этом. На своей установке M. Остальное — stage3/chat.spec.ts. Пометка «5.11».
test('Т05.25, Т08.22: при запертом хранилище поиск говорит, что личное заперто, и сообщений не отдаёт; после ввода кода сообщение находится', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(M);
  const master = await runInstaller(browser, M.base);
  const stub = await startLlmStub();
  const ctx = await context(browser, M);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, master.email, master.password);
    await expectSignedIn(page);
    const created = await browserFetch(page, PERSONAL_KEY_API, { method: 'POST', ...json({}) });
    expect(created.status, `код личного не создан (${created.text.slice(0, 200)})`).toBe(201);
    const code = parse<{ code: string }>(created).code;
    await connectStub(page, stub, FAST_MODEL);
    const word = `zq${randomBytes(5).toString('hex')}`;
    expect((await sendAndWait(page, await createChatApi(page), `Договор с ${word}`)).status, 'чат не ответил').toBe('done');
    const find = async () => {
      const res = await browserFetch(page, `/api/base?q=${word}`);
      expect(res.status, `поиск не ответил (${res.text.slice(0, 200)})`).toBe(200);
      const found = parse<{ personal: string; items: Array<{ kind: string; role?: string }> }>(res);
      return { personal: found.personal, found: found.items.map((i) => `${i.kind}:${i.role}`).sort() };
    };
    const both = { personal: 'ok', found: ['message:agent', 'message:person'] };
    expect(await find(), 'до перезапуска сообщения не находятся').toEqual(both);

    compose(M, ['restart', 'keys']);
    const state = async (): Promise<string> => parse<{ state?: string }>(await browserFetch(page, PERSONAL_KEY_API)).state ?? '';
    await expect.poll(state, { message: 'после перезапуска хранилища ключей личное не закрылось за 60 с', timeout: 60_000, intervals: [500, 1_000] }).toBe('closed');
    expect(await find(), 'при запертом хранилище поиск не сказал «заперто» или отдал личное').toEqual({ personal: 'locked', found: [] });

    const opened = await browserFetch(page, PERSONAL_KEY_OPEN_API, { method: 'POST', ...json({ code }) });
    expect(opened.status, `код Мастера не открыл хранилище (${opened.text.slice(0, 200)})`).toBe(200);
    expect(await find(), 'после ввода кода сообщения не находятся').toEqual(both);
  } finally {
    await ctx.close();
    await stub.close();
  }
});

// Карточка 3.36 (#415), договор 8014104263, Т02.50 — 8014709633. На своей установке O: сервер убивают посреди ответа (SIGKILL).
// Пометка «оценка» лежит только в базе, наружу её сервер не отдаёт: здесь проверяется израсходованное в лимите подключения.
test('Т02.50: сервер убит посреди ответа — после подъёма расход оборванного ответа учтён, второй перезапуск ничего не добавляет, лимит его видит и следующий запрос не уходит; обычный ответ посчитан один раз', async ({ browser }) => {
  test.setTimeout(400_000);
  expect(SHA, 'EXPECTED_SHA должен быть полным хешем образа system:<хеш>').toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
  up(O);
  const master = await runInstaller(browser, O.base);
  const stub = await startLlmStub();
  const ctx = await context(browser, O);
  try {
    const page = await ctx.newPage();
    const signIn = async () => {
      await submitLogin(page, master.email, master.password);
      await expectSignedIn(page);
    };
    const upAgain = async () => {
      compose(O, ['up', '-d', '--no-build', '--wait', '--wait-timeout', '120']);
      await page.goto('/');
      if ((await browserFetch(page, '/api/me')).status !== 200) await signIn();
    };
    await signIn();
    const created = await browserFetch(page, PERSONAL_KEY_API, { method: 'POST', ...json({}) });
    expect(created.status, `код личного не создан (${created.text.slice(0, 200)})`).toBe(201);
    const conn = await connectStub(page, stub, FAST_MODEL);
    const put = async (path: string, body: unknown, what: string) => {
      const res = await browserFetch(page, path, { method: 'PUT', ...json(body) });
      expect(res.status, `${what} (${res.text.slice(0, 200)})`).toBe(200);
    };
    // 1 µUSD за единицу: ответ заглушки стоит 10 единиц входа и по единице на кусок текста в 8 знаков.
    for (const model of [FAST_MODEL, SLOW_MODEL]) {
      await put(LLM_PRICES_API, { provider: 'openai-compatible', model, input: 1_000_000, output: 1_000_000 }, `цена ${model} не поставлена`);
    }
    await put(llmLimitApi(conn.id), { amount: 1_000_000_000 }, 'лимит не поставлен');
    const limit = async () => {
      const found = (await listConnections(page)).find((c) => c.id === conn.id) as { limit?: { spent?: number; reached?: boolean } | null } | undefined;
      expect(found?.limit, 'у подключения нет лимита').toBeTruthy();
      return found!.limit!;
    };
    const agentMessage = async (chatId: string, id: string) => {
      const res = await browserFetch(page, chatMessagesApi(chatId));
      expect(res.status, `сообщения чата не читаются (${res.text.slice(0, 200)})`).toBe(200);
      return parse<{ messages: Array<{ id: string; status?: string; text?: string; errorReason?: string }> }>(res).messages.find((m) => m.id === id);
    };

    // Чат один на весь тест: новый чат поставил бы пересказ прежнего, а это свой расход.
    const chatId = await createChatApi(page);
    const words = `обычный ${randomBytes(4).toString('hex')}`;
    expect((await sendAndWait(page, chatId, words)).status, 'обычный ответ не завершён').toBe('done');
    const usual = 10 + Math.ceil([...fastAnswer(words)].length / 8);
    await expect.poll(async () => (await limit()).spent, { message: 'обычный ответ посчитан не один раз или не той суммой', timeout: 10_000 }).toBe(usual);

    await put(llmDefaultModelApi(conn.id), { model: SLOW_MODEL }, 'медленная модель не стала умолчанием');
    const sent = await sendApi(page, chatId, 'долгий ответ');
    expect(sent.status, `сообщение не отправлено (${sent.text.slice(0, 200)})`).toBe(202);
    const agentId = parse<Sent>(sent).agent.id;
    await page.waitForTimeout(6_000); // ответ идёт 30 с; ход пишется раз в 2 с
    const cut = await agentMessage(chatId, agentId);
    expect(cut?.status, 'к остановке сервера ответ уже не идёт — обрывать нечего').toBe('streaming');
    expect((await limit()).spent, 'до конца ответа его расход уже в учёте').toBe(usual);

    compose(O, ['kill', '-s', 'SIGKILL', 'system']);
    await upAgain();
    const after = await agentMessage(chatId, agentId);
    expect(after, 'оборванного ответа нет в чате').toBeTruthy();
    expect(after!.status, 'после подъёма оборванный ответ всё ещё «идёт» или назван готовым').not.toMatch(/^(streaming|done)$/);
    await expect.poll(async () => (await limit()).spent ?? 0, { message: 'расход ответа, оборванного падением сервера, не учтён', timeout: 15_000 }).toBeGreaterThan(usual);
    const counted = (await limit()).spent!;

    compose(O, ['restart', 'system']);
    await upAgain();
    await page.waitForTimeout(3_000);
    expect((await limit()).spent, 'второй перезапуск изменил учтённый расход').toBe(counted);

    await put(llmDefaultModelApi(conn.id), { model: FAST_MODEL }, 'быстрая модель не стала умолчанием');
    await put(llmLimitApi(conn.id), { amount: counted }, 'лимит, равный израсходованному, не поставлен');
    expect((await limit()).reached, 'лимит, равный израсходованному, не достигнут').toBe(true);
    const calls = stub.completions().length;
    const next = await sendApi(page, chatId, 'после подъёма');
    expect(next.status, `сообщение после подъёма не принято (${next.text.slice(0, 200)})`).toBe(202);
    await expect
      .poll(async () => (await agentMessage(chatId, parse<Sent>(next).agent.id))?.errorReason, { message: 'лимит не остановил ответ после подъёма', timeout: 15_000 })
      .toBe('limit-reached');
    expect(stub.completions().length, 'при достигнутом лимите запрос ушёл к поставщику').toBe(calls);
  } finally {
    await ctx.close();
    await stub.close();
  }
});

// Карточка 5.29 (#433), договор 8037128034, решение 8037141353, п. 1: удалённый подтип коробки не вернуть, поэтому тест идёт на своей
// установке и последним. Остальное об удалении — stage5/base.spec.ts. Пометка «5.29».
test('Т16.48: подтип из коробки удаляется, как любой другой, — остальные четыре на месте, после перезапуска он не возвращается', async ({ browser }) => {
  await bothInstalls(browser);
  const ctx = await context(browser, A);
  try {
    const page = await ctx.newPage();
    await submitLogin(page, A.master!.email, A.master!.password);
    await expectSignedIn(page);
    const codes = async () => {
      const res = await browserFetch(page, '/api/types');
      expect(res.status, `список типов не ответил (${res.text.slice(0, 200)})`).toBe(200);
      return parse<{ items: Array<{ code: string; subtypes: Array<{ code: string; builtin?: boolean }> }> }>(res).items.find((t) => t.code === 'document')!.subtypes.filter((s) => s.builtin).map((s) => s.code).sort();
    };
    expect(await codes(), 'в коробке не пять подтипов').toEqual(['article', 'book', 'procedure', 'regulation', 'report']);
    const api = '/api/system/types/document/subtypes/book';
    const info = await browserFetch(page, api);
    expect(info.status, `о подтипе коробки не сказано (${info.text.slice(0, 200)})`).toBe(200);
    expect(parse(info), 'подтип не назван коробочным или у него есть вещи').toMatchObject({ code: 'book', builtin: true, count: 0 });
    expect((await browserFetch(page, api, { method: 'DELETE' })).status, 'подтип коробки не удалён').toBe(204);
    const left = ['article', 'procedure', 'regulation', 'report'];
    expect(await codes(), 'удалён не один подтип').toEqual(left);

    compose(A, ['restart', 'system']);
    await expect.poll(async () => (await browserFetch(page, '/health').catch(() => ({ status: 0 }))).status, { message: 'Система не поднялась', timeout: 60_000, intervals: [500, 1_000] }).toBe(200);
    expect(await codes(), 'после перезапуска подтип коробки вернулся').toEqual(left);
  } finally {
    await ctx.close();
  }
});

/** Порт заглушки GitHub постоянный: адрес в окружении установки R один на все её тесты. */
const GITHUB_PORT = 4119;
const REPOSITORY_API = '/api/system/repository';

/** Установка R поднимается один раз; каждый раз — новый вход Мастера. */
async function repoInstall(browser: Browser): Promise<{ master: MasterState; page: Page }> {
  if (!R.master) {
    R.systemEnv = { REPO_API_URL: `http://${hostForSystem()}:${GITHUB_PORT}` };
    up(R);
    R.master = await runInstaller(browser, R.base);
  }
  const page = await (await context(browser, R)).newPage();
  await submitLogin(page, R.master.email, R.master.password);
  await expectSignedIn(page);
  return { master: R.master, page };
}

/** Новый сотрудник установки R. */
async function repoGuest(browser: Browser, master: Page): Promise<{ email: string; page: Page }> {
  const email = `r-${randomBytes(4).toString('hex')}@example.test`;
  await invite(master, email);
  const link = await shownInviteLink(master);
  expect(link, 'подготовка: ссылки приглашения нет').toBeTruthy();
  const { pathname, search, hash } = new URL(link as string);
  const invited = await acceptInvitation(browser, new URL(pathname + search + hash, R.base).toString());
  await invited.context.close();
  const page = await (await context(browser, R)).newPage();
  await submitLogin(page, email, invited.password);
  await expectSignedIn(page);
  return { email, page };
}

// Карточка 7.1 (#633), PR ключа. Договор — 8145708232 и 8148565344, случаи 15 и 16 — #634, 8145682797; ключ не попадает никуда — решение
// 8145703880, п. 3. GitHub — заглушка; что ключ не уходит в запрос к модели и в ответ инструмента, проверят тесты инструментов чтения.
// Пометка «7.1».
test('Т18.11: репозиторий Системы подключает только Мастер; ключа нет ни в ответах, ни в журнале, ни в логах, ни в базе; отозван, без права или GitHub молчит — сказано, что не так, прежнее подключение цело; отключил — ключ забыт', async ({ browser }) => {
  test.setTimeout(400_000);
  const key = `stubrepokey${randomBytes(20).toString('hex')}`;
  const wrong = `stubrepokey${randomBytes(20).toString('hex')}`;
  const github = await startRepoStub(key, { 'README.md': 'система' }, GITHUB_PORT);
  let ctx: BrowserContext | undefined;
  let guest: BrowserContext | undefined;
  let open = true;
  try {
    const { master, page } = await repoInstall(browser);
    ctx = page.context();
    const seen: string[] = [];
    const call = async (method: string, body?: Record<string, string>, who = page) => {
      const res = await browserFetch(who, REPOSITORY_API, method === 'GET' ? undefined : { method, ...json(body ?? {}) });
      seen.push(res.text);
      return { status: res.status, body: res.text.startsWith('{') ? parse<Record<string, unknown>>(res) : {} };
    };
    const repo = { owner: OWNER, name: STUB_REPO };
    const connected = { state: 'connected', kind: 'key', ...repo, missingRights: [], keyLast4: key.slice(-4), training: true };
    const none = { state: 'none', kind: null, owner: null, name: null, keyLast4: null, training: true };
    const expectView = async (view: Record<string, unknown>, what: string) => expect(await call('GET'), what).toMatchObject({ status: 200, body: view });

    // Не Мастеру адреса нет; ключ, присланный им, никуда не ушёл.
    const guestPage = (await repoGuest(browser, page)).page;
    guest = guestPage.context();
    for (const [method, body] of [['GET', undefined], ['PUT', { ...repo, key }], ['DELETE', {}]] as const) {
      expect(await call(method, body, guestPage), `сотрудник: ${method}`).toEqual({ status: 404, body: { error: 'not-found' } });
    }
    expect(github.calls, 'от сотрудника запрос ушёл в репозиторий').toEqual([]);
    await expectView(none, 'до подключения');

    // Негодный ключ не принят, годный подключён; проверка в репозитории ничего не создала.
    expect(await call('PUT', { ...repo, key: wrong }), 'негодный ключ').toEqual({ status: 409, body: { error: 'bad-key' } });
    await expectView(none, 'после негодного ключа');
    expect(await call('PUT', { ...repo, key }), 'годный ключ').toMatchObject({ status: 200, body: connected });
    await expectView(connected, 'подключён');
    expect(await call('PUT', { ...repo, key: wrong }), 'замена негодным ключом').toEqual({ status: 409, body: { error: 'bad-key' } });
    await expectView(connected, 'негодная замена стёрла прежнее подключение');

    // Проверить ещё раз, без ключа: чего не хватает.
    const recheck = async () => (await call('PUT', repo)).body;
    github.refuse('read-only');
    expect(await recheck(), 'ключ без права на запись').toMatchObject({ state: 'missing-rights', missingRights: ['contents', 'pull-requests', 'issues', 'actions'] });
    github.refuse('revoked');
    expect(await recheck(), 'ключ отозван').toMatchObject({ state: 'expired', keyLast4: key.slice(-4) });
    github.refuse(null);
    compose(R, ['restart', 'system']);
    await expect.poll(async () => (await page.goto('/').catch(() => null))?.status(), { message: 'Система не поднялась', timeout: 60_000 }).toBe(200);
    if ((await browserFetch(page, '/api/me')).status !== 200) {
      await submitLogin(page, master.email, master.password);
      await expectSignedIn(page);
    }
    expect(await recheck(), 'после перезапуска ключ не открылся').toMatchObject(connected);
    expect({ branches: github.branches(), issues: github.issues(), unknown: github.unknown }, 'проверка ключа что-то создала').toEqual({ branches: ['main'], issues: [], unknown: [] });
    expect(await call('PUT', { owner: OWNER, name: 'other' }), 'прежний ключ ушёл к другому репозиторию').toEqual({ status: 409, body: { error: 'key-required' } });

    await github.close();
    open = false;
    expect(await recheck(), 'GitHub не отвечает').toMatchObject({ state: 'unreachable', keyLast4: key.slice(-4) });

    // Ключа нет нигде: пока он подключён, в базе лежит шифротекст.
    const dump = execFileSync('docker', ['exec', compose(R, ['ps', '-q', 'db']).trim(), 'pg_dumpall', '-U', 'postgres', '--inserts'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    expect(dump.includes(STUB_REPO), 'подготовка: в выгрузке базы нет подключения').toBe(true);
    expect(await call('DELETE'), 'отключение').toMatchObject({ status: 200, body: none });
    await expectView(none, 'после отключения');
    expect(await call('PUT', repo), 'после отключения ключ ещё помнят').toEqual({ status: 409, body: { error: 'key-required' } });

    const journal = await browserFetch(page, `${JOURNAL_API}?pageSize=100`);
    expect(journal.status, 'журнал не открылся').toBe(200);
    for (const action of ['repository.connected', 'repository.disconnected']) expect(journal.text.split(`"${action}"`).length - 1, `в журнале не одна запись ${action}`).toBe(1);
    const places = { ответы: seen.join('\n'), журнал: journal.text, логи: compose(R, ['logs', '--no-color']), база: dump };
    for (const [where, text] of Object.entries(places)) {
      for (const k of [key, wrong]) {
        for (const form of [k, Buffer.from(k).toString('hex'), Buffer.from(k).toString('base64').replace(/=+$/, '')]) expect(text.includes(form), `${where}: виден ключ репозитория`).toBe(false);
      }
    }
  } finally {
    await guest?.close();
    await ctx?.close();
    if (open) await github.close();
  }
});
