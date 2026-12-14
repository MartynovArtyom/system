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
