import { describe, expect, it } from 'vitest';
import { isLang, type Lang } from './i18n';
import { applyLoginChoice, LOGIN_CHOICE_KEY, rememberLoginChoice, switchLanguage, type ChoiceStorage } from './language';

describe('смена языка вошедшего человека', () => {
  it('сервер принял — на экране новый язык, сбоя нет', async () => {
    const shown: Lang[] = [];
    const saved: Lang[] = [];
    const ok = await switchLanguage('en', 'uk', async (l) => void saved.push(l), (l) => shown.push(l));
    expect(ok).toBe(true);
    expect(saved).toEqual(['uk']);
    expect(shown).toEqual(['uk']);
  });

  it('сервер не принял — на экране снова прежний язык и сообщается сбой', async () => {
    const shown: Lang[] = [];
    const ok = await switchLanguage('en', 'uk', () => Promise.reject(new Error('503')), (l) => shown.push(l));
    expect(ok).toBe(false);
    expect(shown).toEqual(['uk', 'en']);
  });
});

function memoryStore(): ChoiceStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

class SignedOut extends Error {}
const signedOut = (err: unknown): boolean => err instanceof SignedOut;

describe('язык, выбранный на входе (Т04.32, карточка 1.14)', () => {
  it('выбора на входе не было — запроса нет', async () => {
    const sent: Lang[] = [];
    const r = await applyLoginChoice(async (l) => (sent.push(l), l), isLang, signedOut, memoryStore());
    expect(r).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('выбор передаётся серверу после входа, возвращается действующий язык, выбор забывается', async () => {
    const store = memoryStore();
    rememberLoginChoice('uk', store);
    expect(store.data.get(LOGIN_CHOICE_KEY)).toBe('uk');
    const sent: Lang[] = [];
    // Сервер ответил сохранённым раньше языком: действует он (Т04.32, второй случай).
    expect(await applyLoginChoice(async (l) => (sent.push(l), 'en'), isLang, signedOut, store)).toBe('en');
    expect(sent).toEqual(['uk']);
    expect(store.data.has(LOGIN_CHOICE_KEY)).toBe(false);
    expect(await applyLoginChoice(async (l) => (sent.push(l), l), isLang, signedOut, store)).toBeUndefined();
    expect(sent).toEqual(['uk']);
  });

  it('последний выбор на входе побеждает', async () => {
    const store = memoryStore();
    rememberLoginChoice('uk', store);
    rememberLoginChoice('en', store);
    const sent: Lang[] = [];
    await applyLoginChoice(async (l) => (sent.push(l), l), isLang, signedOut, store);
    expect(sent).toEqual(['en']);
  });

  it('ещё не вошёл — выбор остаётся до входа; сбой сервера — выбор забывается', async () => {
    const store = memoryStore();
    rememberLoginChoice('uk', store);
    expect(await applyLoginChoice(() => Promise.reject(new SignedOut()), isLang, signedOut, store)).toBeUndefined();
    expect(store.data.get(LOGIN_CHOICE_KEY)).toBe('uk');
    expect(await applyLoginChoice(() => Promise.reject(new Error('503')), isLang, signedOut, store)).toBeUndefined();
    expect(store.data.has(LOGIN_CHOICE_KEY)).toBe(false);
  });

  it('в хранилище чужое значение — не отправляется и стирается; хранилище недоступно — вход не ломается', async () => {
    const store = memoryStore();
    store.data.set(LOGIN_CHOICE_KEY, 'ru');
    const sent: Lang[] = [];
    expect(await applyLoginChoice(async (l) => (sent.push(l), l), isLang, signedOut, store)).toBeUndefined();
    expect(sent).toEqual([]);
    expect(store.data.has(LOGIN_CHOICE_KEY)).toBe(false);
    const broken: ChoiceStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(() => rememberLoginChoice('uk', broken)).not.toThrow();
    expect(await applyLoginChoice(async (l) => l, isLang, signedOut, broken)).toBeUndefined();
  });
});
