// Код внутри page.evaluate исполняется в браузере: для его типов подключена библиотека DOM.
/// <reference lib="dom" />
import { expect, type Page, type Response } from '@playwright/test';

// Запрос к серверу Системы из самой страницы (fetch в браузере), а не клиентом запросов Playwright.
// Почему: cookie сессии ставится с признаком Secure (решение 1.3), и клиент запросов Playwright по http
// (http://127.0.0.1 в CI) его не отправляет — запрос уходит без входа и получает 401 при любых правах,
// так что проверка «отказ без права» проходила бы впустую. Браузер считает 127.0.0.1 и localhost надёжными
// и cookie с Secure шлёт, как это делает интерфейс. Один способ для всех тестов этапов 1 и 2.
// Переходы не выполняются (redirect: 'manual'): ответ-переход приходит со статусом 0 и не считается ни
// успехом, ни отказом 4xx. Заголовки, которые браузер задать не даёт (origin, cookie, host и т. п.),
// он молча отбрасывает и ставит сам.

export type BrowserResponse = { status: number; text: string };

export async function browserFetch(
  page: Page,
  path: string,
  init: { method?: string; contentType?: string | undefined; headers?: Record<string, string>; body?: string | null } = {},
): Promise<BrowserResponse> {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.contentType) headers['content-type'] = init.contentType;
  return page.evaluate(
    async ({ path, method, headers, body }) => {
      const res = await fetch(path, {
        method,
        credentials: 'same-origin',
        redirect: 'manual',
        headers,
        ...(body !== null && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
      });
      return { status: res.status, text: res.type === 'opaqueredirect' ? '' : await res.text() };
    },
    { path, method: init.method ?? 'GET', headers, body: init.body ?? null },
  );
}

/**
 * Убедиться, что сессия страницы доходит до сервера через browserFetch: записать успешные запросы чтения
 * интерфейса к /api/ (fetch/xhr, тот же адрес) во время action и повторить первый — он обязан пройти (2xx).
 * Вызывается перед ожиданием отказа, чтобы отказ значил «нет права», а не «не вошёл».
 */
export async function expectSessionCarried(page: Page, who: string, action: () => Promise<void>): Promise<void> {
  const seen: string[] = [];
  const onResponse = (r: Response) => {
    const req = r.request();
    const u = new URL(r.url());
    if (!['fetch', 'xhr'].includes(req.resourceType()) || req.method() !== 'GET' || !r.ok()) return;
    if (!u.pathname.startsWith('/api/') || u.pathname.startsWith('/api/auth/')) return;
    if (page.url() && u.origin !== new URL(page.url()).origin) return;
    seen.push(u.pathname + u.search);
  };
  page.on('response', onResponse);
  try {
    await action();
    await page.waitForLoadState('networkidle').catch(() => undefined);
  } finally {
    page.off('response', onResponse);
  }
  expect(seen.length, `${who}: интерфейс не сделал ни одного успешного запроса чтения к /api/ — не на чем проверить, что сессия доходит`).toBeGreaterThan(0);
  const check = await browserFetch(page, seen[0]!);
  expect(check.status, `${who}: свой разрешённый запрос ${seen[0]} из страницы не прошёл — сессия не дошла до сервера`).toBeGreaterThanOrEqual(200);
  expect(check.status, `${who}: свой разрешённый запрос ${seen[0]} из страницы не прошёл — сессия не дошла до сервера`).toBeLessThan(300);
}
