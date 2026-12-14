// Только для тестов: журнал в памяти (карточка 2.2). Имя *.test.ts — файл не входит в сборку; свой тест здесь же,
// другие файлы, импортируя журнал, прогоняют его ещё раз — это безвредно (как whoami-stub в apps/server).
import { describe, expect, it } from 'vitest';
import type { Journal, JournalRecord } from './journal.js';

/** Что записали; down = true — журнал недоступен, запись бросает JOURNAL_UNAVAILABLE. */
export function memoryJournal(): Journal & { records: JournalRecord[]; down: boolean } {
  const records: JournalRecord[] = [];
  const j = {
    records,
    down: false,
    async record(entry: JournalRecord) {
      if (j.down) throw Object.assign(new Error('журнал недоступен'), { code: 'JOURNAL_UNAVAILABLE' });
      records.push(entry);
      return { id: crypto.randomUUID() };
    },
    list: () => Promise.reject(new Error('не нужен')),
    get: () => Promise.reject(new Error('не нужен')),
    isReady: async () => !j.down,
    close: async () => undefined,
  };
  return j;
}

describe('журнал в памяти для тестов', () => {
  it('пишет, а выключенный — бросает', async () => {
    const j = memoryJournal();
    await j.record({ action: 'auth.sign-in', person: { id: null, label: 'a@b.c' }, summary: 's' });
    expect(j.records).toHaveLength(1);
    j.down = true;
    await expect(j.record({ action: 'auth.sign-in', person: { id: null, label: 'a@b.c' }, summary: 's' })).rejects.toMatchObject({
      code: 'JOURNAL_UNAVAILABLE',
    });
  });
});
