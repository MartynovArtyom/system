import { describe, expect, it } from 'vitest';
import type { Lang } from './i18n';
import { switchLanguage } from './language';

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
