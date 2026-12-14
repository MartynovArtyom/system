// Код внутри page.evaluate исполняется в браузере: для его типов подключена библиотека DOM.
/// <reference lib="dom" />
import { expect, request as playwrightRequest, type Page, type Response } from '@playwright/test';
import { INSTALL, LOGIN, RECOVER } from './paths';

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

/** Пути /api/, открытые без входа (вход, установка, восстановление, данные экрана входа): их не берём для проверки сессии. */
export const OPEN_API_PREFIXES = ['/api/auth/', '/api/install', '/api/recover', '/api/login/'];

/**
 * Убедиться, что сессия страницы доходит до сервера через browserFetch, перед ожиданием отказа, чтобы
 * отказ значил «нет права», а не «не вошёл». Три опоры:
 * 1) после action страница не на входе, установке или восстановлении;
 * 2) из успешных запросов чтения интерфейса к /api/ во время action (fetch/xhr, тот же адрес) берутся
 *    только закрытые: не из OPEN_API_PREFIXES и такие, что без cookie сервер отвечает 401/403
 *    (так отсеиваются открытые пути вроде оформления экрана входа); /api/me — первым, если он есть;
 * 3) этот запрос из страницы (browserFetch) обязан пройти (2xx).
 */
export async function expectSessionCarried(page: Page, who: string, action: () => Promise<void>): Promise<void> {
  const seen: string[] = [];
  const onResponse = (r: Response) => {
    const req = r.request();
    const u = new URL(r.url());
    if (!['fetch', 'xhr'].includes(req.resourceType()) || req.method() !== 'GET' || !r.ok()) return;
    if (!u.pathname.startsWith('/api/') || OPEN_API_PREFIXES.some((p) => u.pathname.startsWith(p))) return;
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
  const at = new URL(page.url());
  expect([LOGIN, INSTALL, RECOVER], `${who}: после перехода страница на ${at.pathname} — вход не сохранился`).not.toContain(at.pathname);

  const candidates = [...new Set(seen)].sort((a, b) => Number(b.startsWith('/api/me')) - Number(a.startsWith('/api/me')));
  const anon = await playwrightRequest.newContext({ baseURL: at.origin });
  let closed: string | undefined;
  try {
    for (const path of candidates) {
      const res = await anon.get(path, { maxRedirects: 0, failOnStatusCode: false });
      if ([401, 403].includes(res.status())) {
        closed = path;
        break;
      }
    }
  } finally {
    await anon.dispose();
  }
  expect(closed, `${who}: среди запросов чтения интерфейса к /api/ (${candidates.join(', ') || 'нет'}) нет закрытого без входа — не на чем проверить, что сессия доходит`).toBeTruthy();
  const check = await browserFetch(page, closed!);
  expect(check.status, `${who}: свой разрешённый запрос ${closed} из страницы не прошёл — сессия не дошла до сервера`).toBeGreaterThanOrEqual(200);
  expect(check.status, `${who}: свой разрешённый запрос ${closed} из страницы не прошёл — сессия не дошла до сервера`).toBeLessThan(300);
}
