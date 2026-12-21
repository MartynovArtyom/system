// Свежая установка и вход Мастера для приёмочных тестов этапа 1 (карточка 1.0).
//
// Правило карточки: общих «живых» учёток нет; Система поднимается с нуля (пустая база),
// первого Мастера создаёт установщик (Э04) прямо в тесте.
// База одна на весь прогон, а файлы тестов идут в нескольких процессах параллельно, поэтому
// установщик проходит ровно один раз за прогон: первый, кому он нужен, берёт замок (каталог),
// проходит Э04 в браузере и записывает почту, пароль и показанный код в файл состояния;
// остальные ждут этот файл. Если установка упала, причина пишется в файл отказа, и все
// зависящие тесты падают сразу с ней, а не по тайм-ауту.
// Состояние живёт только в пределах одного прогона (ключ — адрес и процесс-раннер Playwright):
// повторный прогон на той же, уже установленной Системе честно падает «установка не свежая».

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../../../support/test';
import { INSTALL, LOGIN, RECOVER } from './paths';

export type MasterState = {
  email: string;
  password: string;
  /** Код, который установщик показал при установке (Т03.05, Т03.08). */
  installCode: string;
  /** Действующий запасной код (после восстановления — новый, Э03). */
  currentCode: string;
  /**
   * Пароль, который тест восстановления (Э03) вот-вот поставит: пишется ДО нажатия «Задать новый пароль»,
   * чтобы вход в соседнем процессе в этот промежуток мог попробовать и его.
   */
  pendingPassword?: string | undefined;
  /** Что было видно на свежей установке до создания Мастера (Т01.01). */
  fresh: { installerOpen: boolean; emailPrefill: string; passwordPrefill: string; rootPath: string };
};

export function baseUrl(): string {
  const url = process.env.BASE_URL;
  expect(url, 'переменная BASE_URL не задана').toBeTruthy();
  return url as string;
}

export function stateDir(): string {
  const key = createHash('sha256').update(`${baseUrl()}|${process.ppid}`).digest('hex').slice(0, 16);
  const dir = join(tmpdir(), `system-acceptance-${key}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700); // mode в mkdirSync не меняет права уже существующего каталога
  return dir;
}

const STATE = () => join(stateDir(), 'master.json');
const FAILED = () => join(stateDir(), 'failed.txt');
const LOCK = () => join(stateDir(), 'install.lock');

export function readState(): MasterState {
  return JSON.parse(readFileSync(STATE(), 'utf8')) as MasterState;
}

export function writeState(state: MasterState): void {
  const tmp = `${STATE()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, STATE());
}

/**
 * Замок между процессами прогона по имени: выполняет fn, пока никто другой не держит замок с тем же именем.
 * Замок — каталог; если держатель умер (замок старше 3 минут), замок снимается.
 */
export async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const lock = join(stateDir(), `${name}.lock`);
  const deadline = Date.now() + 180_000;
  for (;;) {
    let taken = false;
    try {
      mkdirSync(lock);
      taken = true;
    } catch {
      // замок занят — ниже
    }
    if (taken) {
      try {
        writeFileSync(join(lock, 'owner'), String(process.pid));
      } catch (error) {
        rmSync(lock, { recursive: true, force: true }); // без записанного держателя замок не оставляем
        throw error;
      }
      break;
    }
    {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 180_000) rmSync(lock, { recursive: true, force: true });
      } catch {
        // замок уже сняли — пробуем снова
      }
      if (Date.now() > deadline) throw new Error(`замок «${name}» не освободился за 3 минуты`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

const MASTER_CREDENTIALS = 'master-credentials';
const READERS = () => join(stateDir(), 'master-readers');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Кто держит замок: pid живого держателя; -1 — замок только что взят, держатель ещё не записан;
 * undefined — замка нет или он брошен (держатель умер, либо держатель не записан дольше 3 минут —
 * такой замок withLock снимает как брошенный).
 */
function lockOwner(name: string): number | undefined {
  const lock = join(stateDir(), `${name}.lock`);
  let pid: number;
  try {
    pid = Number(readFileSync(join(lock, 'owner'), 'utf8'));
  } catch {
    try {
      return Date.now() - statSync(lock).mtimeMs > 180_000 ? undefined : -1;
    } catch {
      return undefined; // замка нет
    }
  }
  return pid > 0 && alive(pid) ? pid : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Сессии Мастера, открытые в этом процессе (по контексту браузера). Восстановление запасным кодом
// гасит ВСЕ сессии Мастера (revokeSessionsOnPasswordReset), и в соседних процессах тоже, поэтому
// сессия Мастера и восстановление — замок «читатели/писатель»: см. holdMasterSession и withMasterCredentials.
const heldContexts = new WeakSet<BrowserContext>();
let openReaders = 0;
let readerSeq = 0;

/** Сколько читатель ждёт чужое восстановление. */
const READER_WAIT_MS = 150_000;

/** Внутри теста или хука — даёт тесту время на ожидание; вне их test.info() бросает, тогда без продления. */
function extendTestTimeout(ms: number): void {
  let info: ReturnType<typeof test.info> | undefined;
  try {
    info = test.info();
  } catch {
    info = undefined;
  }
  info?.setTimeout(info.timeout + ms);
}

/**
 * Доля читателя: пока контекст открыт, восстановление в другом процессе ждёт. Новая доля ждёт,
 * пока идёт чужое восстановление (если у процесса уже есть открытая доля — не ждёт, иначе взаимная блокировка).
 * Порядок: сначала файл доли, потом проверка замка — писатель берёт замок, потом смотрит доли.
 */
export async function holdMasterSession(context: BrowserContext): Promise<void> {
  if (heldContexts.has(context)) return;
  heldContexts.add(context);
  mkdirSync(READERS(), { recursive: true });
  const file = join(READERS(), `${process.pid}-${++readerSeq}`);
  let closed = false;
  context.once('close', () => {
    closed = true;
    rmSync(file, { force: true });
    openReaders -= 1;
  });
  openReaders += 1;
  // Писатель держит замок до 60 с на ожидание чужих сессий и до 65 с на окно предела восстановления
  // (support/recover-budget.ts), поэтому читатель ждёт до 150 с и на это время продлевает тест (#28, 7697601273, «а»).
  const deadline = Date.now() + READER_WAIT_MS;
  let extended = false;
  for (;;) {
    writeFileSync(file, '');
    const owner = lockOwner(MASTER_CREDENTIALS);
    if (closed) rmSync(file, { force: true });
    if (closed || owner === undefined || owner === process.pid || openReaders > 1) return;
    rmSync(file, { force: true });
    if (Date.now() > deadline) throw new Error(`восстановление Мастера в другом процессе не закончилось за ${READER_WAIT_MS / 1000} с`);
    if (!extended) {
      extended = true;
      extendTestTimeout(READER_WAIT_MS);
    }
    await sleep(200);
  }
}

/**
 * Писатель: меняет пароль и запасной код Мастера (восстановление гасит все его сессии).
 * Берёт замок «master-credentials», затем ждёт, пока закроются сессии Мастера в других процессах.
 */
export async function withMasterCredentials<T>(fn: () => Promise<T>): Promise<T> {
  extendTestTimeout(60_000);
  return withLock(MASTER_CREDENTIALS, async () => {
    const lock = join(stateDir(), `${MASTER_CREDENTIALS}.lock`);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const foreign: string[] = [];
      for (const f of existsSync(READERS()) ? readdirSync(READERS()) : []) {
        const pid = Number(f.split('-')[0]);
        if (pid === process.pid) continue;
        // Доля упавшего процесса: удаляем. Процессы прогона живут весь прогон, а каталог состояния —
        // свой у каждого прогона, так что чужой процесс с тем же pid сюда долю не пишет.
        if (!alive(pid)) rmSync(join(READERS(), f), { force: true });
        else foreign.push(f);
      }
      if (foreign.length === 0) break;
      if (Date.now() > deadline) throw new Error(`сессии Мастера в других процессах не закрылись за 60 с: ${foreign.length}`);
      const now = new Date();
      utimesSync(lock, now, now); // замок жив: не даём считать его брошенным
      await sleep(200);
    }
    return fn();
  });
}

/** Пароль по правилу карточки 1.3: не короче 12 знаков, без правил состава. */
export function newPassword(): string {
  return randomBytes(18).toString('base64url');
}

/** Свежая установка с Мастером: проходит Э04 один раз за прогон, остальным отдаёт результат. */
export async function ensureInstalled(browser: Browser): Promise<MasterState> {
  if (existsSync(STATE())) return readState();
  if (existsSync(FAILED())) throw new Error(readFileSync(FAILED(), 'utf8'));

  let owner: boolean;
  try {
    mkdirSync(LOCK());
    owner = true;
  } catch {
    owner = false;
  }

  if (owner) {
    try {
      const state = await runInstaller(browser);
      writeState(state);
      return state;
    } catch (error) {
      writeFileSync(FAILED(), `установка через Э04 не прошла: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (existsSync(STATE())) return readState();
    if (existsSync(FAILED())) throw new Error(readFileSync(FAILED(), 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('установщик в другом процессе не закончил за 90 с');
}

/** Проходит установщик Э04 на адресе base (по умолчанию BASE_URL); используется и тестом двух установок (1.9). */
export async function runInstaller(browser: Browser, base: string = baseUrl()): Promise<MasterState> {
  const context = await browser.newContext({ baseURL: base });
  const page = await context.newPage();
  try {
    // Куда ведёт адрес «/» на свежей установке (карточка 1.11: на установщик). Записывается до установки.
    let rootPath = '';
    try {
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      rootPath = new URL(page.url()).pathname;
    } catch {
      rootPath = '';
    }

    await page.goto(INSTALL);
    const create = page.getByTestId('installer-create');
    const closed = page.getByTestId('installer-closed');
    await expect(create.or(closed), 'на адресе установщика нет ни формы создания Мастера, ни отказа').toBeVisible();
    if (await closed.isVisible()) {
      throw new Error('установка не свежая: установщик отвечает отказом, Мастер уже есть, а этот прогон его не создавал');
    }

    const emailField = page.getByTestId('installer-email');
    const passwordField = page.getByTestId('installer-password');
    const fresh = {
      installerOpen: true,
      emailPrefill: await emailField.inputValue(),
      passwordPrefill: await passwordField.inputValue(),
      rootPath,
    };

    // Шаг 1 Э04: «Создать Мастера» (почта, пароль).
    const email = `master-${randomBytes(4).toString('hex')}@example.com`;
    const password = newPassword();
    await emailField.fill(email);
    await passwordField.fill(password);
    await create.click();

    // Шаг 2 Э04: запасной код показан один раз, с отметкой «я сохранил код».
    const codeBox = page.getByTestId('recovery-code');
    await expect(codeBox, 'после «Создать Мастера» установщик не показал запасной код').toBeVisible();
    const installCode = (await codeBox.innerText()).trim();
    expect(installCode, 'запасной код пустой').not.toBe('');
    await page.getByTestId('recovery-code-saved').check();
    await page.getByTestId('installer-next').click();

    // Шаг 3 Э04: готово → «Перейти ко входу» → Э01.
    await expect(page.getByTestId('installer-done'), 'нет шага «готово»').toBeVisible();
    await page.getByTestId('installer-go-login').click();
    await expect(page.getByTestId('login-form'), '«Перейти ко входу» не открыл вход').toBeVisible();

    return { email, password, installCode, currentCode: installCode, fresh };
  } finally {
    await context.close();
  }
}

/** Шаг между действиями помощников входа: тест может дочитать то, что пришло на текущий документ, до перехода. */
type BetweenSteps = () => Promise<void>;

/**
 * Человек вошёл: формы входа нет, адрес ушёл со входа, и после перезагрузки вход не возвращается.
 * beforeReload — шаг перед перезагрузкой (Т01.04 дочитывает тела ответов документа до его замены).
 */
export async function expectSignedIn(page: Page, steps: { beforeReload?: BetweenSteps } = {}): Promise<void> {
  // Карточка 2.17 (#167): при видимой форме сбой называет сообщение экрана входа (неверные данные, «слишком часто»,
  // ошибка), иначе по падению в CI без артефактов причину не установить. Условие проверки то же.
  const form = page.getByTestId('login-form');
  try {
    await expect(form, 'после входа всё ещё видна форма входа').toBeHidden();
  } catch (e) {
    const shown = await page
      .getByTestId('login-error')
      .innerText({ timeout: 1_000 })
      .catch(() => null);
    throw new Error(`после входа всё ещё видна форма входа; сообщение на экране входа: ${shown === null ? 'нет' : `«${shown.trim()}»`}`, { cause: e });
  }
  await expect
    .poll(() => [LOGIN, RECOVER].includes(new URL(page.url()).pathname), { message: 'после входа адрес остался на странице входа или восстановления' })
    .toBe(false);
  await steps.beforeReload?.();
  await page.reload();
  await expect(page.getByTestId('login-form'), 'после перезагрузки снова форма входа: сессия не держится').toBeHidden();
}

/**
 * Заполняет Э01 и жмёт «Войти».
 * beforeSubmit — шаг перед «Войти»: после входа интерфейс сам делает полный переход, и документ входа заменяется.
 */
export async function submitLogin(page: Page, email: string, password: string, steps: { beforeSubmit?: BetweenSteps } = {}): Promise<void> {
  await page.goto(LOGIN);
  await expect(page.getByTestId('login-form'), 'нет формы входа').toBeVisible();
  await steps.beforeSubmit?.();
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').click();
}

/** Ждёт исхода «Войти»: сообщение о неверных данных или исчезнувшая форма входа. */
async function loginOutcome(page: Page): Promise<'error' | 'ok' | 'none'> {
  // У проигравшего ожидания ошибка гасится, чтобы она не всплыла после теста.
  return Promise.race([
    page.getByTestId('login-error').waitFor({ state: 'visible', timeout: 10_000 }).then(() => 'error' as const, () => 'none' as const),
    page.getByTestId('login-form').waitFor({ state: 'hidden', timeout: 10_000 }).then(() => 'ok' as const, () => 'none' as const),
  ]);
}

/**
 * Вход Мастера по почте и паролю (Э01). Тест восстановления (Э03) в соседнем процессе может сменить
 * пароль в любой момент: он записывает новый пароль в состояние как ожидаемый (pendingPassword) до того,
 * как отправить его на сервер, и как действующий — после. Поэтому при отказе вход перебирает действующий
 * и ожидаемый пароли из свежепрочитанного состояния, пока не войдёт или не выйдут 20 с.
 */
export async function loginAsMaster(page: Page, browser: Browser): Promise<MasterState> {
  let state = await ensureInstalled(browser);
  await holdMasterSession(page.context());
  await submitLogin(page, state.email, state.password);
  const deadline = Date.now() + 20_000;
  while ((await loginOutcome(page)) !== 'ok' && Date.now() < deadline) {
    state = readState();
    for (const password of [state.password, state.pendingPassword]) {
      if (password === undefined) continue;
      await submitLogin(page, state.email, password);
      if ((await loginOutcome(page)) === 'ok') break;
    }
    if (await page.getByTestId('login-form').isHidden()) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await expectSignedIn(page);
  return state;
}
