import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { baseUrl } from './support/install';
import { CABINET, HOME, LOGIN, SYSTEM } from './support/paths';
import { signInAsMaster } from './support/session';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 1.0: строка Т04.18 карточки 1.6 «Язык и оформление» (#40, п. 5). Поручение тимлида — #28, комментарий 7657472834.
// Готово, когда (ТЗ): «В описании стиля записана общая нить, которую держат все разделы, и чем каждый раздел
// от неё отличается; разделы следуют этой записи». Описание стиля — docs/style.md (карточка 1.6, п. 5).
// «Разделы следуют записи» проверяется в браузере: все токены (CSS-переменные), записанные в общей нити,
// определены на каждом экране этапа 1, включая вход.
// Пометка «ждём падения» — в tests/expected-fail.json под карточкой 1.6.

const STYLE = join(fileURLToPath(new URL('../../../', import.meta.url)), 'docs', 'style.md');
const SECTIONS: [string, RegExp][] = [
  ['главный экран', /главн|home/i],
  ['Мой кабинет', /кабинет|cabinet/i],
  ['Система', /систем|system/i],
  ['вход', /вход|login|sign.?in/i],
];

async function undefinedTokens(page: Page, tokens: string[]): Promise<string[]> {
  return page.evaluate((names) => {
    const style = getComputedStyle(document.documentElement);
    return names.filter((n) => style.getPropertyValue(n).trim() === '');
  }, tokens);
}

test('Т04.18: в описании стиля записаны общая нить и отличия разделов, и разделы ей следуют', async ({ browser, page }) => {
  expect(existsSync(STYLE), 'нет docs/style.md — описания общего стиля (карточка 1.6, п. 5)').toBe(true);
  const text = readFileSync(STYLE, 'utf8');
  const headings = text.split('\n').filter((l) => /^#{1,6}\s/.test(l));
  expect(
    headings.some((h) => /общ\S* нит|common thread/i.test(h)),
    'в docs/style.md нет раздела «Общая нить»',
  ).toBe(true);
  for (const [name, re] of SECTIONS) {
    expect(
      headings.some((h) => re.test(h)),
      `в docs/style.md нет раздела о том, чем отличается «${name}»`,
    ).toBe(true);
  }
  // Токены берём только из раздела «Общая нить» (до следующего заголовка того же или верхнего уровня),
  // чтобы случайный текст вроде `--workers` в других разделах не считался переменной.
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && /общ\S* нит|common thread/i.test(l));
  expect(start, 'в docs/style.md нет заголовка раздела «Общая нить»').toBeGreaterThanOrEqual(0);
  const level = (lines[start]?.match(/^#+/)?.[0].length) ?? 1;
  const rest = lines.slice(start + 1);
  const endRel = rest.findIndex((l) => {
    const m = l.match(/^(#+)\s/);
    return m !== null && m[1]!.length <= level;
  });
  const thread = (endRel === -1 ? rest : rest.slice(0, endRel)).join('\n');
  const tokens = [...new Set(thread.match(/--[a-z][a-z0-9-]*/g) ?? [])];
  expect(tokens.length, 'в разделе «Общая нить» docs/style.md не записаны её токены (CSS-переменные вида --brand-primary)').toBeGreaterThanOrEqual(3);

  // Вход — без сессии.
  const anon = await browser.newContext({ baseURL: baseUrl() });
  try {
    const p = await anon.newPage();
    await p.goto(LOGIN);
    expect(await undefinedTokens(p, tokens), 'экран входа: токены общей нити не определены').toEqual([]);
  } finally {
    await anon.close();
  }
  await signInAsMaster(page, browser);
  for (const screen of [HOME, CABINET, SYSTEM]) {
    await page.goto(screen);
    await page.waitForLoadState('networkidle');
    expect(await undefinedTokens(page, tokens), `${screen}: токены общей нити не определены`).toEqual([]);
  }
});
