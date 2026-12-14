import type { Lang } from './i18n';

/**
 * Смена языка вошедшего человека (Т04.23): язык на экране меняется сразу, выбор пишется на сервер.
 * Сервер не принял — на экране возвращается прежний язык; false сообщает о сбое, чтобы показать сообщение.
 */
export async function switchLanguage(
  prev: Lang,
  next: Lang,
  save: (lang: Lang) => Promise<unknown>,
  apply: (lang: Lang) => void,
): Promise<boolean> {
  apply(next);
  try {
    await save(next);
    return true;
  } catch {
    apply(prev);
    return false;
  }
}

/** Где до входа лежит язык, выбранный на экране входа (Т04.32): одна вкладка, переживает переход на вход Google и обратно. */
export const LOGIN_CHOICE_KEY = 'system.login-language';

/** Место хранения выбора со входа; в тестах — подмена. */
export interface ChoiceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function sessionStore(): ChoiceStorage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    // Браузер запретил хранилище — выбор со входа просто не переносится.
    return undefined;
  }
}

/** Человек сам выбрал язык на экране входа: запомнить до входа. */
export function rememberLoginChoice(lang: Lang, store: ChoiceStorage | undefined = sessionStore()): void {
  try {
    store?.setItem(LOGIN_CHOICE_KEY, lang);
  } catch {
    // нет места или запрет — не мешает входу
  }
}

function readChoice(store: ChoiceStorage | undefined): string | null {
  try {
    return store?.getItem(LOGIN_CHOICE_KEY) ?? null;
  } catch {
    return null;
  }
}

function forgetChoice(store: ChoiceStorage | undefined): void {
  try {
    store?.removeItem(LOGIN_CHOICE_KEY);
  } catch {
    // нечего делать
  }
}

/**
 * После входа (любым способом: пароль, код из приложения, Google или Microsoft, приглашение) — передать выбор со входа серверу.
 * Сервер записывает его, только если своего языка у человека ещё нет, и возвращает действующий язык (Т04.32).
 * Выбор забывается после ответа сервера; «не вошёл» — остаётся до входа. Нет выбора — undefined, запроса нет.
 */
export async function applyLoginChoice(
  send: (lang: Lang) => Promise<Lang>,
  isLang: (v: unknown) => v is Lang,
  isSignedOut: (err: unknown) => boolean,
  store: ChoiceStorage | undefined = sessionStore(),
): Promise<Lang | undefined> {
  const chosen = readChoice(store);
  if (chosen === null) return undefined;
  if (!isLang(chosen)) {
    forgetChoice(store);
    return undefined;
  }
  try {
    const effective = await send(chosen);
    forgetChoice(store);
    return effective;
  } catch (err) {
    // Сбой сервера — выбор не повторяем бесконечно; «не вошёл» — ждём входа.
    if (!isSignedOut(err)) forgetChoice(store);
    return undefined;
  }
}
