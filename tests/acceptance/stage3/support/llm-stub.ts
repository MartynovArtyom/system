// Заглушка поставщика модели для приёмочных тестов этапа 3 (карточка 3.0, #182; способ — #181, комментарий 7904676096).
// Отвечает как API OpenAI Chat Completions, Система подключает её как поставщика «совместимый с OpenAI» по адресу
// http://<адрес машины тестов>:<порт>/v1. Живых поставщиков и настоящих ключей в тестах нет. Без зависимостей: node:http.
// Адрес — тот же, что у заглушек почты и S3 (hostForSystem): Система в CI идёт в контейнере и видит машину тестов
// по адресу моста docker.
//
// Договор:
// - ключ, начинающийся с BAD_KEY_PREFIX, — 401 invalid_api_key; любой другой ключ принимается;
// - GET /v1/models — модели FAST_MODEL, ALT_MODEL и SLOW_MODEL;
// - POST /v1/chat/completions, stream: true:
//     FAST_MODEL и ALT_MODEL — сразу, несколькими кусками: «Ответ заглушки: <текст последнего сообщения человека>»
//       (вторая быстрая модель нужна, чтобы у двух подключений были разные модели по умолчанию, Т02.31);
//     SLOW_MODEL — кусок «слово N » раз в SLOW_STEP_MS, до SLOW_STEPS кусков (успеть нажать «стоп»);
//   stream: false — тот же текст одним ответом;
// - каждый запрос записывается: путь, модель, сообщения, последние 4 знака ключа, оборвал ли клиент поток.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostForSystem } from '../../stage1/support/smtp';

export const BAD_KEY_PREFIX = 'sk-stub-bad';
export const FAST_MODEL = 'stub-fast';
export const SLOW_MODEL = 'stub-slow';
export const ALT_MODEL = 'stub-fast-alt';
export const SLOW_STEP_MS = 250;
export const SLOW_STEPS = 120;
export const ANSWER_PREFIX = 'Ответ заглушки: ';

export type StubMessage = { role: string; content: unknown };
export type StubCall = {
  path: string;
  method: string;
  model?: string;
  stream?: boolean;
  messages: StubMessage[];
  keyLast4: string;
  /** Клиент закрыл соединение раньше, чем заглушка дописала поток. */
  aborted: boolean;
  /** Заглушка дописала поток до конца. */
  finished: boolean;
};

export type LlmStub = {
  /** Адрес для поля «адрес» подключения: http://<адрес машины для Системы>:<порт>/v1. */
  baseUrl: string;
  port: number;
  calls: StubCall[];
  /** Запросы ответа (chat/completions). */
  completions(): StubCall[];
  close(): Promise<void>;
};

/** Текст сообщения в виде OpenAI: строка или массив частей { type: 'text', text }. */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('');
  }
  return '';
}

/** Что ответит FAST_MODEL на последнее сообщение человека. */
export function fastAnswer(lastUserText: string): string {
  return `${ANSWER_PREFIX}${lastUserText}`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startLlmStub(): Promise<LlmStub> {
  const calls: StubCall[] = [];
  let seq = 0;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://stub');
    const auth = String(req.headers.authorization ?? '');
    const key = auth.replace(/^Bearer\s+/i, '');
    const raw = req.method === 'POST' ? await readBody(req) : '';
    let body: { model?: string; stream?: boolean; messages?: StubMessage[] } = {};
    try {
      body = raw ? (JSON.parse(raw) as typeof body) : {};
    } catch {
      sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'bad json' } });
      return;
    }
    const call: StubCall = {
      path: url.pathname,
      method: req.method ?? 'GET',
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.stream !== undefined ? { stream: body.stream } : {}),
      messages: Array.isArray(body.messages) ? body.messages : [],
      keyLast4: key.slice(-4),
      aborted: false,
      finished: false,
    };
    calls.push(call);

    if (!key || key.startsWith(BAD_KEY_PREFIX)) {
      sendJson(res, 401, { error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'Incorrect API key provided.' } });
      return;
    }
    const path = url.pathname.replace(/\/+$/, '');
    if (req.method === 'GET' && path === '/v1/models') {
      const created = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: 'list',
        data: [FAST_MODEL, ALT_MODEL, SLOW_MODEL].map((id) => ({ id, object: 'model', created, owned_by: 'stub' })),
      });
      return;
    }
    if (req.method === 'POST' && path === '/v1/chat/completions') {
      const model = body.model ?? '';
      if (model !== FAST_MODEL && model !== ALT_MODEL && model !== SLOW_MODEL) {
        sendJson(res, 404, { error: { type: 'invalid_request_error', code: 'model_not_found', message: `The model ${model} does not exist.` } });
        return;
      }
      const lastUser = [...call.messages].reverse().find((m) => m.role === 'user');
      const pieces =
        model !== SLOW_MODEL
          ? fastAnswer(messageText(lastUser?.content)).match(/.{1,8}/gsu) ?? ['']
          : Array.from({ length: SLOW_STEPS }, (_, i) => `слово ${i + 1} `);
      const id = `chatcmpl-stub-${++seq}`;
      const created = Math.floor(Date.now() / 1000);
      const usage = { prompt_tokens: 10, completion_tokens: pieces.length, total_tokens: 10 + pieces.length };
      if (!body.stream) {
        call.finished = true;
        sendJson(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: pieces.join('') }, finish_reason: 'stop' }],
          usage,
        });
        return;
      }
      res.on('close', () => {
        if (!call.finished) call.aborted = true;
      });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      const chunk = (delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
        `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      res.write(chunk({ role: 'assistant', content: '' }, null));
      for (const piece of pieces) {
        if (call.aborted || res.destroyed) return;
        res.write(chunk({ content: piece }, null));
        if (model === SLOW_MODEL) await sleep(SLOW_STEP_MS);
      }
      if (call.aborted || res.destroyed) return;
      res.write(chunk({}, 'stop'));
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      call.finished = true;
      res.end();
      return;
    }
    sendJson(res, 404, { error: { type: 'invalid_request_error', message: `unknown path ${url.pathname}` } });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: { type: 'server_error', message: 'stub failed' } });
      else res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://${hostForSystem()}:${port}/v1`,
    port,
    calls,
    completions: () => calls.filter((c) => c.path.replace(/\/+$/, '') === '/v1/chat/completions'),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
