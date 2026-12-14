// Сервер журнала (карточка 2.2; Т13.03, Т13.07, Т13.10, Т11.03): GET /api/journal (лента: поиск, фильтры
// «кто», «что», «когда», постранично) и GET /api/journal/:id (одна запись). Операций изменения нет: любой
// другой метод — 405. Право читать проверяет ядро (@system/db, Journal.list/get); здесь — только HTTP.
import type { IncomingMessage, ServerResponse } from 'node:http';
// Только типы: журнал и его хранилище живут в @system/db (шов).
import type { JournalEntry, JournalPage, JournalQuery, JournalViewer } from '@system/db';
import type { WhoAmI } from './auth.js';

export const JOURNAL_API = '/api/journal';

/** Чтение журнала, как его отдаёт шов. */
export interface JournalReader {
  list(viewer: JournalViewer, query?: JournalQuery): Promise<JournalPage>;
  get(viewer: JournalViewer, id: string): Promise<JournalEntry | null>;
}

export function isJournalPath(path: string): boolean {
  return path === JOURNAL_API || path.startsWith(`${JOURNAL_API}/`);
}

function send(res: ServerResponse, status: number, body: unknown, head: boolean, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(head ? undefined : JSON.stringify(body));
}

function date(value: string | null): Date | undefined {
  if (value === null || value.trim() === '') return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function int(value: string | null): number | undefined {
  if (value === null || !/^\d{1,6}$/.test(value)) return undefined;
  return Number(value);
}

/** Строка запроса → фильтры ленты. Неизвестное и кривое — без фильтра. */
export function parseJournalQuery(params: URLSearchParams): JournalQuery {
  const text = (name: string): string | undefined => {
    const v = params.get(name)?.trim();
    return v ? v.slice(0, 320) : undefined;
  };
  const q: { -readonly [K in keyof JournalQuery]: JournalQuery[K] } = {};
  const search = text('search');
  const who = text('who');
  const action = text('action');
  const from = date(params.get('from'));
  const to = date(params.get('to'));
  const page = int(params.get('page'));
  const pageSize = int(params.get('pageSize'));
  if (search !== undefined) q.search = search;
  if (who !== undefined) q.who = who;
  if (action !== undefined) q.action = action;
  if (from !== undefined) q.from = from;
  if (to !== undefined) q.to = to;
  if (page !== undefined) q.page = page;
  if (pageSize !== undefined) q.pageSize = pageSize;
  return q;
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

export async function handleJournal(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  whoAmI: WhoAmI,
  journal: JournalReader | undefined,
): Promise<void> {
  const head = method === 'HEAD';
  const user = await whoAmI(req);
  if (!user) {
    send(res, 401, { error: 'not-signed-in' }, head);
    return;
  }
  // Журнал только читается (Т13.07, Т13.10): правки и удаления нет ни у кого.
  if (method !== 'GET' && !head) {
    send(res, 405, { error: 'read-only' }, false, { Allow: 'GET, HEAD' });
    return;
  }
  if (!journal) {
    send(res, 503, { error: 'journal-unavailable' }, head);
    return;
  }
  const viewer = { id: user.id };
  try {
    if (path === JOURNAL_API) {
      const query = parseJournalQuery(new URL(req.url ?? '/', 'http://localhost').searchParams);
      send(res, 200, await journal.list(viewer, query), head);
      return;
    }
    let id = '';
    try {
      id = decodeURIComponent(path.slice(JOURNAL_API.length + 1));
    } catch {
      id = '';
    }
    if (id === '' || id.includes('/')) {
      send(res, 404, { error: 'not-found' }, head);
      return;
    }
    const entry = await journal.get(viewer, id);
    if (!entry) {
      send(res, 404, { error: 'not-found' }, head);
      return;
    }
    send(res, 200, entry, head);
  } catch (err) {
    if (codeOf(err) === 'JOURNAL_FORBIDDEN') {
      send(res, 403, { error: 'forbidden' }, head);
      return;
    }
    console.error('журнал: ошибка чтения', err instanceof Error ? err.message : err);
    send(res, 503, { error: 'journal-unavailable' }, head);
  }
}
