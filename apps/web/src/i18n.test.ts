// Единый словарь интерфейса: у каждой строки оба языка, и нигде нет слов регистрации (Т03.07).
import { describe, expect, it } from 'vitest';
import { entry, KEYS, LANGS } from './i18n';

describe('словарь интерфейса', () => {
  it('у каждой строки есть EN и UK', () => {
    for (const key of KEYS) for (const lang of LANGS) expect(entry(key)[lang].trim(), `${key}.${lang}`).not.toBe('');
  });

  it('нет слов регистрации', () => {
    const all = KEYS.flatMap((key) => LANGS.map((lang) => entry(key)[lang])).join('\n');
    expect(all).not.toMatch(/sign\s*-?\s*up|register|create (an )?account|зареєстр|реєстрац/i);
  });
});
