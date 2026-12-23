// Файлы по адресу сервера (карточка 5.0, #252). Договор 5.2 — #250, комментарий 7944301976; решение тимлида — 7944321067.
// Байты идут запросом из страницы вошедшего человека, как в browserFetch: cookie сессии с признаком Secure клиент
// запросов Playwright по http не шлёт. browserFetch отдаёт только текст, поэтому здесь свой запрос — байты и заголовки.

// Код внутри page.evaluate исполняется в браузере: для его типов подключена библиотека DOM.
/// <reference lib="dom" />
import type { Page } from '@playwright/test';
import { expect } from '../../../support/test';
import type { BrowserResponse } from '../../stage1/support/browser-api';
import { parse } from '../../stage3/support/llm';
import { CHATS_API } from '../../stage3/support/paths';

/** Карточка файла (GET), удаление (DELETE). */
export const fileApi = (id: string): string => `/api/files/${id}`;
/** Содержимое: скачать; view — показать в браузере. */
export const fileContentApi = (id: string, view = false): string => `${fileApi(id)}/content${view ? '?view=1' : ''}`;
/** Загрузка файла в чат (POST, тело — байты). */
export const chatFilesApi = (chatId: string, name: string): string => `${CHATS_API}/${chatId}/files?name=${encodeURIComponent(name)}`;

/** Страница вещи (5.7, #271, 7948843863, решение п. 1). */
export const thingPage = (id: string): string => `/home/things/${id}`;

/** Слова, по которым рядовой человек узнал бы о проверке загрузок (Т17.08, Т17.24). */
export const TELLS = /virus|вірус|вирус|malware|threat|загроз|угроз|macro|макрос|quarantin|карантин|checking|scan|security|безпек|безопасн|blocked|заблок|перевірк|проверк/i;

/** Ответ на загрузку. */
export type Uploaded = { id: string; name: string; sizeBytes: number; mime: string; state: string; createdAt: string };
/** Карточка файла: ещё автор, источник и чат рождения. */
export type FileCard = Uploaded & { authorId?: string; source?: string; chatId?: string | null };

/** Загрузить байты в чат; ответ как есть. Заявленный тип всегда application/octet-stream: тип определяет сервер. */
export const uploadFile = (page: Page, chatId: string, name: string, bytes: Buffer): Promise<BrowserResponse> => postBytes(page, chatFilesApi(chatId, name), bytes);

/** Загрузить байты прямо в базу (5.6: #268, 7947819782, решение 7947833253, п. 1); ответ как есть. */
export const uploadToBase = (page: Page, name: string, bytes: Buffer): Promise<BrowserResponse> => postBytes(page, `/api/files?name=${encodeURIComponent(name)}`, bytes);

function postBytes(page: Page, path: string, bytes: Buffer): Promise<BrowserResponse> {
  return page.evaluate(
    async ({ path, base64 }) => {
      const body = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const res = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body });
      return { status: res.status, text: await res.text() };
    },
    { path, base64: bytes.toString('base64') },
  );
}

/** Загрузить файл в чат и вернуть его: загрузка обязана пройти. */
export async function uploadOk(page: Page, chatId: string, name: string, bytes: Buffer): Promise<Uploaded> {
  const res = await uploadFile(page, chatId, name, bytes);
  expect(res.status, `файл «${name}» не загружен в чат (${res.text.slice(0, 200)})`).toBe(201);
  return parse<Uploaded>(res);
}

export type Content = { status: number; headers: Record<string, string>; bytes: Buffer };

/** Прочитать содержимое файла: код, заголовки, байты. */
export async function readContent(page: Page, id: string, view = false): Promise<Content> {
  const got = await page.evaluate(async (path) => {
    const res = await fetch(path, { credentials: 'same-origin', redirect: 'manual' });
    const bytes = new Uint8Array(await res.arrayBuffer());
    let raw = '';
    for (const b of bytes) raw += String.fromCharCode(b);
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), base64: btoa(raw) };
  }, fileContentApi(id, view));
  return { status: got.status, headers: got.headers, bytes: Buffer.from(got.base64, 'base64') };
}
