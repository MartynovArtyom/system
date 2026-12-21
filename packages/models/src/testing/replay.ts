// Проигрыватель записанных ответов поставщиков для модульных тестов (карточка 3.2): живых запросов и ключей нет.
// Запись — файл recordings/<поставщик>/<имя>.json: какой запрос ожидается и что поставщик на него ответил.
// Потоковый ответ хранится событиями SSE и собирается здесь в тот же текст, что отдаёт поставщик.
import { readFileSync } from 'node:fs';

export const RECORDINGS_DIR = new URL('../../recordings/', import.meta.url);

export interface Recording {
  /** Откуда взят вид ответа (документ поставщика) — для читающего. */
  readonly source: string;
  readonly request: { readonly method: string; readonly path: string };
  readonly response: {
    readonly status: number;
    readonly headers?: Readonly<Record<string, string>>;
    /** Тело JSON. */
    readonly json?: unknown;
    /** Поток SSE: [событие, данные] или ['', '[DONE]'] для строки без имени события. */
    readonly sse?: readonly (readonly [string, unknown])[];
  };
}

export function loadRecording(name: string): Recording {
  return JSON.parse(readFileSync(new URL(`${name}.json`, RECORDINGS_DIR), 'utf8')) as Recording;
}

function sseText(events: readonly (readonly [string, unknown])[]): string[] {
  return events.map(([event, data]) => `${event !== '' ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

export interface SeenRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: unknown;
}

export interface Replay {
  readonly fetch: typeof fetch;
  readonly seen: SeenRequest[];
}

/**
 * fetch, отдающий записи по очереди. Запрос не тот (метод или путь) — исключение теста. hangAfter — поток
 * отдаёт столько событий и ждёт, пока запрос не отменят (проверка остановки человеком).
 */
export function replay(names: readonly string[], options: { readonly hangAfter?: number } = {}): Replay {
  const queue = names.map(loadRecording);
  const seen: SeenRequest[] = [];
  const doFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rec = queue.shift();
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = init?.body;
    seen.push({ method, url, headers: new Headers(init?.headers), body: typeof raw === 'string' ? JSON.parse(raw) : null });
    if (!rec) throw new Error(`лишний запрос ${method} ${url.pathname}`);
    if (rec.request.method !== method || rec.request.path !== url.pathname) {
      throw new Error(`ждали ${rec.request.method} ${rec.request.path}, пришёл ${method} ${url.pathname}`);
    }
    const headers = new Headers(rec.response.headers);
    if (rec.response.sse) {
      headers.set('content-type', 'text/event-stream');
      const chunks = sseText(rec.response.sse);
      const hangAfter = options.hangAfter;
      const signal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          const limit = hangAfter ?? chunks.length;
          for (const c of chunks.slice(0, limit)) controller.enqueue(enc.encode(c));
          if (hangAfter === undefined) {
            controller.close();
            return;
          }
          const stop = (): void => controller.error(new DOMException('This operation was aborted', 'AbortError'));
          if (signal?.aborted) stop();
          else signal?.addEventListener('abort', stop, { once: true });
        },
      });
      return new Response(body, { status: rec.response.status, headers });
    }
    headers.set('content-type', 'application/json');
    return new Response(rec.response.json === undefined ? '' : JSON.stringify(rec.response.json), { status: rec.response.status, headers });
  };
  return { fetch: doFetch as typeof fetch, seen };
}
