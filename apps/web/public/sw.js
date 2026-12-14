// Service worker Системы (карточка 1.7, Н.02): только чтобы Систему можно было поставить как приложение.
// Без офлайн-режима. Кэшируются только файлы сборки из /assets/ (имена с хешем, не меняются);
// ответы /api/ и страницы с данными человека не кэшируются никогда — они всегда идут в сеть.
// Версию работающей сборки сервер подставляет при отдаче файла: новая версия — новый файл,
// браузер ставит новый service worker, и старый кэш удаляется.
const VERSION = '__SYSTEM_VERSION__';
const CACHE = `system-assets-${VERSION}`;
const sw = globalThis;

sw.addEventListener('install', () => {
  // Новая версия вступает в силу сразу, а не после закрытия всех вкладок.
  void sw.skipWaiting();
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    sw.caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => sw.caches.delete(k))))
      .then(() => sw.clients.claim()),
  );
});

sw.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin || !url.pathname.startsWith('/assets/')) return;
  event.respondWith(
    sw.caches.open(CACHE).then((cache) =>
      cache.match(request).then(
        (hit) =>
          hit ??
          fetch(request).then((response) => {
            if (response.ok) void cache.put(request, response.clone());
            return response;
          }),
      ),
    ),
  );
});
