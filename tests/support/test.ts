// Помощник приёмочных тестов (карточка 0.1, уточнение техлида).
// Экспортирует test и expect из Playwright. Тест, чьё название перечислено в
// tests/expected-fail.json, получает test.fail(): он обязан падать, пока его карточка не сделана.
// Формат файла: { "<номер карточки>": ["<полное название теста>", ...] }.
// Полное название — заголовок теста; для тестов внутри describe — titlePath без имени файла через « › ».
// Файл tests/expected-fail.json ведёт тестировщик; помощник только читает его.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type TestInfo } from '@playwright/test';

const EXPECTED_FAIL_FILE = fileURLToPath(new URL('../expected-fail.json', import.meta.url));

type ExpectedFail = Record<string, string[]>;

function loadExpectedFail(): Map<string, string> {
  const byTitle = new Map<string, string>();
  if (!existsSync(EXPECTED_FAIL_FILE)) return byTitle;
  const data = JSON.parse(readFileSync(EXPECTED_FAIL_FILE, 'utf8')) as ExpectedFail;
  for (const [card, titles] of Object.entries(data)) {
    if (!Array.isArray(titles)) throw new Error(`tests/expected-fail.json: у карточки ${card} не список названий`);
    for (const title of titles) byTitle.set(title, card);
  }
  return byTitle;
}

const expectedFail = loadExpectedFail();

export function fullTitle(info: Pick<TestInfo, 'titlePath'>): string {
  // titlePath[0] — путь файла, дальше describe-блоки и заголовок теста.
  return info.titlePath.slice(1).join(' › ');
}

export const test = base.extend<{ expectedFailMark: string | undefined }>({
  expectedFailMark: [
    // eslint-disable-next-line no-empty-pattern -- Playwright требует деструктуризацию первым аргументом фикстуры
    async ({}, use, info) => {
      const card = expectedFail.get(fullTitle(info)) ?? expectedFail.get(info.title);
      if (card !== undefined) info.fail(true, `ждём падения: карточка ${card}`);
      await use(card);
    },
    { auto: true },
  ],
});

export { expect };
