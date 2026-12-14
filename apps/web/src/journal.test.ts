// Э87 Журнал (карточка 2.2): запись хранит коды, строку на языке человека собирает экран (решение тимлида по #76).
import { describe, expect, it } from 'vitest';
import { entry, isKey, LANGS, t, type Key } from './i18n';
import {
  JOURNAL_ACTIONS,
  JOURNAL_FIELDS,
  JOURNAL_HIDDEN,
  JOURNAL_OBJECTS,
  JOURNAL_SETTINGS,
  JOURNAL_VALUES,
  JOURNAL_VIA,
  label,
  showValue,
  toFilters,
  toIso,
} from './journal';

const lists: [string, readonly string[]][] = [
  ['action', JOURNAL_ACTIONS],
  ['field', JOURNAL_FIELDS],
  ['value', JOURNAL_VALUES],
  ['object', JOURNAL_OBJECTS],
  ['via', JOURNAL_VIA],
  ['setting', JOURNAL_SETTINGS],
];

describe('журнал: перевод кодов', () => {
  it('у каждого кода закрытых списков этапа 2 есть строка в обоих словарях', () => {
    for (const [kind, codes] of lists) {
      for (const code of codes) {
        const key = `${kind}.${code}`;
        expect(isKey(key), `нет строки ${key}`).toBe(true);
        for (const lang of LANGS) expect(entry(key as Key)[lang].trim(), `${key}.${lang}`).not.toBe('');
      }
    }
  });

  it('код переводится на язык человека, введённое человеком и неизвестный код — как есть', () => {
    const uk = (k: Key): string => t('uk', k);
    expect(label(uk, 'action', 'auth.sign-in')).toBe('Вхід');
    expect(label(uk, 'field', 'session')).toBe('Сеанс');
    expect(showValue(uk, 'open')).toBe('відкрито');
    expect(showValue(uk, 'master@example.com')).toBe('master@example.com');
    expect(label(uk, 'action', 'future.action')).toBe('future.action');
    expect(showValue(uk, JOURNAL_HIDDEN)).toBe(t('uk', 'journalHidden'));
    expect(showValue(uk, null)).toBe(t('uk', 'journalNothing'));
    // Названия категорий вещи (карточка 2.1) — через запятую, как ввёл человек.
    expect(showValue(uk, ['Продажі', 'public'])).toBe('Продажі, public');
    expect(showValue(uk, [])).toBe(t('uk', 'journalNothing'));
  });
});

describe('журнал: фильтры', () => {
  it('пустое поле времени не фильтрует, «по» — до конца минуты или дня включительно', () => {
    expect(toIso('', false)).toBeUndefined();
    expect(toIso('not a date', false)).toBeUndefined();
    const from = toIso('2026-12-14', false);
    const to = toIso('2026-12-14', true);
    expect(from).toBeDefined();
    expect(Date.parse(to ?? '') - Date.parse(from ?? '')).toBe(86_400_000 - 1);
    const m0 = toIso('2026-12-14T10:30', false);
    const m1 = toIso('2026-12-14T10:30', true);
    expect(Date.parse(m1 ?? '') - Date.parse(m0 ?? '')).toBe(60_000 - 1);
  });

  it('в запрос идут только заполненные поля, без пробелов по краям', () => {
    expect(toFilters({ search: '  ', who: '', action: '', from: '', to: '' })).toEqual({});
    const f = toFilters({ search: ' x ', who: ' a@b.c ', action: 'auth.sign-in', from: '', to: '' });
    expect(f).toEqual({ search: 'x', who: 'a@b.c', action: 'auth.sign-in' });
  });
});

describe('журнал: списки экрана и хранилища совпадают', () => {
  it('виды действий фильтра «что» — те же, что JOURNAL_ACTIONS в @system/db', async () => {
    // Экран не зависит от пакета базы, поэтому список продублирован; тест ловит расхождение по исходнику хранилища.
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../../../packages/db/src/journal.ts', import.meta.url), 'utf8');
    const block = /export const JOURNAL_ACTIONS = \[([\s\S]*?)\] as const;/.exec(source)?.[1] ?? '';
    const db = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(db.length).toBeGreaterThan(0);
    expect([...JOURNAL_ACTIONS]).toEqual(db);
  });
});
