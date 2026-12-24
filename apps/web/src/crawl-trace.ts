// Что видно при падении ожидания в обходе экранов (карточка 0.16). Только для crawl.test.ts: интерфейс этот файл не берёт.
import type { Page, Request } from '@playwright/test';

/** Сколько последних ошибок консоли печатать. */
const LAST_ERRORS = 10;

/** След страницы: запросы в пути с временем начала и последние ошибки. */
export interface Trace {
  readonly inFlight: ReadonlyMap<Request, number>;
  readonly errors: readonly string[];
}

/** Начинает следить за страницей. Вызывать до первого перехода. */
export function trace(page: Page): Trace {
  const inFlight = new Map<Request, number>();
  const errors: string[] = [];
  const failed = (text: string): void => {
    errors.push(text);
    if (errors.length > LAST_ERRORS) errors.shift();
  };
  page.on('request', (r) => inFlight.set(r, Date.now()));
  page.on('requestfinished', (r) => inFlight.delete(r));
  page.on('requestfailed', (r) => inFlight.delete(r));
  // О запросах, оборванных переходом на другой адрес, Playwright не сообщает: без очистки один такой «в пути» навсегда.
  let leaving = false;
  page.on('request', (r) => (leaving ||= r.isNavigationRequest() && r.frame() === page.mainFrame()));
  page.on('framenavigated', (f) => {
    if (f !== page.mainFrame() || !leaving) return;
    leaving = false;
    inFlight.clear();
  });
  page.on('console', (m) => {
    if (m.type() === 'error') failed(m.text());
  });
  page.on('pageerror', (e) => failed(e.message));
  return { inFlight, errors };
}

/** Ждёт `run`. Не дождался — та же ошибка, а к её тексту добавлены страница, шаг, запросы в пути и ошибки консоли. */
export async function explained<T>(page: Page, traced: Trace, url: string, step: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const now = Date.now();
    const requests = [...traced.inFlight].map(([r, from]) => `${r.method()} ${r.url()} — ${((now - from) / 1000).toFixed(1)} с`);
    const list = (items: readonly string[]): string => (items.length === 0 ? ' нет' : items.map((i) => `\n    ${i}`).join(''));
    const error = err instanceof Error ? err : new Error(String(err));
    error.message += [
      '',
      `[обход] открывали: ${url}`,
      `  адрес сейчас: ${page.url()}`,
      `  шаг: ${step}`,
      `  незавершённые запросы:${list(requests)}`,
      `  последние ошибки консоли:${list(traced.errors)}`,
    ].join('\n');
    throw error;
  }
}
