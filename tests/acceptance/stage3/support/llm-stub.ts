// Заглушка поставщика модели для приёмочных тестов этапа 3 (карточка 3.0, #182; способ — #181, комментарий 7904676096).
// Отвечает как API OpenAI Chat Completions, Система подключает её как поставщика «совместимый с OpenAI» по адресу
// http://<адрес машины тестов>:<порт>/v1. Живых поставщиков и настоящих ключей в тестах нет. Без зависимостей: node:http.
// Адрес — тот же, что у заглушек почты и S3 (hostForSystem): Система в CI идёт в контейнере и видит машину тестов
// по адресу моста docker.
//
// Договор:
// - ключ, начинающийся с BAD_KEY_PREFIX, — 401 invalid_api_key; любой другой ключ принимается; без ключа — тоже 401,
//   пока тест не вызвал acceptNoKey() (3.31: модель по своему адресу, которой ключ не нужен);
// - GET /v1/models — модели FAST_MODEL, ALT_MODEL и SLOW_MODEL;
// - POST /v1/chat/completions, stream: true:
//     FAST_MODEL и ALT_MODEL — сразу, несколькими кусками: «Ответ заглушки: <текст последнего сообщения человека>»
//       (вторая быстрая модель нужна, чтобы у двух подключений были разные модели по умолчанию, Т02.31);
//     SLOW_MODEL — кусок «слово N » раз в SLOW_STEP_MS, до SLOW_STEPS кусков (успеть нажать «стоп»);
//     модель из addModel(id, { steps }) — как SLOW_MODEL, но steps кусков: ответ известной длины (4.1, #246);
//   stream: false — тот же текст одним ответом;
// - каждый запрос записывается: путь, модель, сообщения, последние 4 знака ключа, оборвал ли клиент поток.
//
// Отказы поставщика (карточка 3.8, #206; таблица причин — договор 7914465941, принят в 7914475632). Тело отказа —
// как у OpenAI: { error: { message, type, code } }. В message всегда RAW_PROVIDER_TEXT: по нему тесты проверяют,
// что сырой текст поставщика никуда не попадает.
// - ключ ERR_KEY_PREFIX + <вид из STUB_FAILURES> + '-…' — этот отказ на любой запрос (список моделей, проверка ключа, ответ);
// - revokeKeys(true) — поставщик отозвал все ключи: каждый запрос получает 401 invalid_api_key, пока не revokeKeys(false);
// - failCompletions(вид) — этот отказ на каждый следующий запрос ответа, пока не снят failCompletions(null);
//   с { afterMs } отказ приходит не сразу, а через столько миллисекунд (4.1: человек успевает уйти);
//   вид 'no-finish' — поток с текстом, который обрывается без finish_reason и без [DONE];
// - failModels(вид) — этот отказ на запрос списка моделей, ответы при этом идут (3.32);
// - модель, в имени которой нет claude, gpt и gemini, инструментов не принимает (3.37, #646): запрос с ними получает 400
//   словами TOOLS_REFUSED, как у Ollama, и в completions() не попадает — он виден в refusedForTools();
//   addModel(id, { tools: true }) — такая же модель, но инструменты принимает; refuseAs(текст) — другие слова отказа;
// - dropModel(id) — модели нет ни в списке, ни в ответе (404 model_not_found), пока не вернули restoreModels().

import { randomUUID } from 'node:crypto';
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
export const ERR_KEY_PREFIX = 'sk-stub-err-';
/** Текст поставщика в каждом отказе заглушки: его не должно быть ни в ответах Системы, ни в сообщениях. */
export const RAW_PROVIDER_TEXT = 'stub-raw-provider-text-9c41';
/** Слова, которыми сервер отказывает из-за инструментов (Ollama). Вид ответа — #646, 8148385252. */
export const TOOLS_REFUSED = 'does not support tools';
/** Имя известного семейства: такая модель в заглушке инструменты принимает. */
const takesTools = (model: string) => /claude|gpt|gemini/i.test(model);
/** Текст, который заглушка успевает отдать в потоке вида 'no-finish' до обрыва. */
export const NO_FINISH_TEXT = 'начало ответа до обрыва ';

/** Отказы заглушки: HTTP-код и тело в виде OpenAI. 'no-finish' — не отказ, а поток без знака конца. */
export const STUB_FAILURES = {
  'invalid-key': { status: 401, type: 'invalid_request_error', code: 'invalid_api_key' },
  'quota-code': { status: 429, type: 'insufficient_quota', code: 'insufficient_quota' },
  'quota-type': { status: 429, type: 'insufficient_quota', code: null },
  'credit-exhausted': { status: 429, type: 'invalid_request_error', code: 'credit_balance_exhausted' },
  'project-spend-limit': { status: 429, type: 'invalid_request_error', code: 'project_spend_limit_exceeded' },
  'rate-limit': { status: 429, type: 'requests', code: 'rate_limit_exceeded' },
  'model-gone': { status: 404, type: 'invalid_request_error', code: 'model_not_found' },
  'server-error': { status: 500, type: 'server_error', code: null },
  'forbidden-no-code': { status: 403, type: 'invalid_request_error', code: null },
  'no-list': { status: 404, type: 'invalid_request_error', code: null },
  'no-finish': { status: 200, type: '', code: null },
} as const;
export type StubFailure = keyof typeof STUB_FAILURES;

export type StubMessage = { role: string; content: unknown; tool_call_id?: string };
export type StubCall = {
  path: string;
  method: string;
  model?: string;
  stream?: boolean;
  messages: StubMessage[];
  keyLast4: string;
  /** В запросе был заголовок с ключом, хотя бы пустым (3.31). */
  hasKeyHeader: boolean;
  /** Тело запроса как пришло (3.12: по нему видно, нет ли меток кэша). */
  raw: string;
  /** Описания инструментов из запроса (поле tools), если есть. */
  tools?: unknown[];
  /** Клиент закрыл соединение раньше, чем заглушка дописала поток. */
  aborted: boolean;
  /** Заглушка дописала поток до конца. */
  finished: boolean;
};

export type StubToolCall = { name: string; args: Record<string, unknown> };

export type LlmStub = {
  /** Адрес для поля «адрес» подключения: http://<адрес машины для Системы>:<порт>/v1. */
  baseUrl: string;
  port: number;
  calls: StubCall[];
  /** Запросы ответа. Запросов пересказа здесь нет: с 3.25 новый чат запускает пересказ прежних (#257, 7945852979),
   *  и он приходит к заглушке в любой момент чужого теста. */
  completions: () => StubCall[];
  /** Запросы пересказа (системная подсказка начинается с SUMMARY_SYSTEM_PREFIX; у известных семейств перед ней заголовок «# Task»). */
  summaries: () => StubCall[];
  /** Запросы ответа и пересказа по порядку прихода. */
  allCompletions: () => StubCall[];
  /** Пауза между кусками пересказа, мс; 0 — без пауз. */
  slowSummaries: (stepMs: number) => void;
  /** Отказ на каждый следующий запрос ответа; null — снять. */
  failCompletions(kind: StubFailure | null, options?: { afterMs?: number }): void;
  /** Убрать модель у поставщика: её нет в списке, запрос к ней — 404 model_not_found. */
  dropModel(id: string): void;
  /** Вернуть все убранные модели. */
  restoreModels(): void;
  /** Добавить модель в список поставщика (3.12: имена вида claude-… и gpt-… для семейств); отвечает как FAST_MODEL,
   *  а со steps — как SLOW_MODEL: steps кусков раз в SLOW_STEP_MS (4.1: ответ, от которого успевают отойти);
   *  unlisted — отвечает, но в списке моделей её нет (3.31: имя, вписанное руками). */
  addModel(id: string, options?: { steps?: number; unlisted?: boolean; tools?: boolean }): void;
  /** Запросы, которые заглушка не приняла из-за инструментов. */
  refusedForTools(): StubCall[];
  /** Слова отказа из-за инструментов вместо TOOLS_REFUSED; null — вернуть. */
  refuseAs(message: string | null): void;
  /** Отказ на каждый следующий запрос списка моделей; null — снять (3.32: поставщик списка не отдаёт). */
  failModels(kind: Exclude<StubFailure, 'no-finish'> | null): void;
  /** Поставщик отозвал ключи, которые раньше принимал; false — снова принимает. */
  revokeKeys(revoked: boolean): void;
  /** Отвечать и без ключа. */
  acceptNoKey(): void;
  /** Чем заканчивается поток ответа: 'length' — предел длины, 'content_filter' — фильтр; null — обычный конец (3.24). */
  finishWith(reason: 'length' | 'content_filter' | null): void;
  /** Следующий запрос ответа, в котором есть tools, получит вызов инструмента name с аргументами args (3.13).
   *  Круг с результатом инструмента (последнее сообщение — role 'tool') заглушка отвечает fastAnswer(текст результата). */
  queueToolCall(name: string, args: Record<string, unknown>): void;
  /** То же, но несколько вызовов в одном ответе модели, по порядку (6.43); say — текст, которым модель ответит на их
   *  результаты вместо обычного (6.59); after — чего модель ждёт, прежде чем ответить вызовами. */
  queueToolCalls(calls: readonly StubToolCall[], say?: string, after?: Promise<void>): void;
  /** Вызов следующего круга того же ответа (6.150): модель получила результат инструмента и вместо слов зовёт ещё раз. */
  queueNextRound(name: string, args: Record<string, unknown>): void;
  /** Убрать вызовы, до которых дело не дошло; сколько их было (6.59). */
  dropQueued(): number;
  /** Действие, которое создаёт, меняет или отправляет (6.43, Т07.28): если в запросе есть инструмент task, перед вызовом
   *  в том же ответе модель открывает задачу в один шаг и доводит её до «в работе»; нет его — вызов идёт один. */
  queueAction(name: string, args: Record<string, unknown>): void;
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

/** Начало системной подсказки запроса пересказа (3.13, #222, 7926630377): на такой запрос заглушка отвечает первыми
 *  SUMMARY_CHARS знаками сообщения человека, то есть началом переписки от старых сообщений к новым. */
export const SUMMARY_SYSTEM_PREFIX = 'You write a summary of an earlier part of a conversation.';
export const SUMMARY_CHARS = 4_000;

/** id вызова инструмента в ответе заглушки (поле tool_calls[].id по виду OpenAI). */
const STUB_TOOL_CALL_ID = 'call_stub_1';
/** Вызов task, который заглушка сама ставит перед действием (queueAction). */
export const STUB_TASK_CALL_ID = `${STUB_TOOL_CALL_ID}-task`;
const TASK_AT_WORK: StubToolCall = {
  name: 'task',
  args: {
    changes: [
      { op: 'open', aim: 'сделать, что просит человек', deliverable: 'то, что назвал человек' },
      { op: 'status', node: 'new', status: 'awaiting-ok' },
      { op: 'status', node: 'new', status: 'working' },
    ],
  },
};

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

const isCompletion = (c: StubCall) => c.path.replace(/\/+$/, '') === '/v1/chat/completions';
const isSummary = (c: StubCall) => messageText(c.messages.find((m) => m.role === 'system')?.content).replace(/^# Task\n/, '').startsWith(SUMMARY_SYSTEM_PREFIX);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sendFailure(res: ServerResponse, kind: Exclude<StubFailure, 'no-finish'>): void {
  const f = STUB_FAILURES[kind];
  sendJson(res, f.status, { error: { message: `${RAW_PROVIDER_TEXT} (${kind})`, type: f.type, param: null, code: f.code } });
}

/** Вид отказа из ключа ERR_KEY_PREFIX<вид>-…; null — ключ обычный. */
function failureOfKey(key: string): Exclude<StubFailure, 'no-finish'> | null {
  if (!key.startsWith(ERR_KEY_PREFIX)) return null;
  const rest = key.slice(ERR_KEY_PREFIX.length);
  const kind = (Object.keys(STUB_FAILURES) as StubFailure[]).find((k) => k !== 'no-finish' && rest.startsWith(`${k}-`));
  return (kind as Exclude<StubFailure, 'no-finish'> | undefined) ?? null;
}

export async function startLlmStub(): Promise<LlmStub> {
  const calls: StubCall[] = [];
  let seq = 0;
  let modelsFailing: Exclude<StubFailure, 'no-finish'> | null = null;
  let failing: StubFailure | null = null;
  let failAfterMs = 0;
  let summaryStepMs = 0;
  let finishReason: 'stop' | 'length' | 'content_filter' = 'stop';
  const dropped = new Set<string>();
  const extra = new Set<string>();
  const unlisted = new Set<string>();
  const withTools = new Set<string>();
  const refused = new Set<StubCall>();
  let refusal: string | null = null;
  let keysRevoked = false;
  let noKeyOk = false;
  const stepsOf = new Map<string, number>([[SLOW_MODEL, SLOW_STEPS]]);
  const toolCalls: Array<{ calls: readonly StubToolCall[]; inTask: boolean; say?: string; after?: Promise<void> }> = [];
  /** Вызовы следующих кругов: их получает запрос, который кончается результатом инструмента. */
  const nextRounds: typeof toolCalls = [];
  let sayNext: string | undefined;
  const known = (m: string) => (m === FAST_MODEL || m === ALT_MODEL || m === SLOW_MODEL || extra.has(m)) && !dropped.has(m);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://stub');
    const auth = String(req.headers.authorization ?? '');
    const key = auth.replace(/^Bearer\s+/i, '');
    const raw = req.method === 'POST' ? await readBody(req) : '';
    let body: { model?: string; stream?: boolean; messages?: StubMessage[]; tools?: unknown[] } = {};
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
      hasKeyHeader: ['authorization', 'x-api-key', 'api-key', 'x-goog-api-key'].some((h) => req.headers[h] !== undefined),
      raw,
      ...(Array.isArray(body.tools) ? { tools: body.tools } : {}),
      aborted: false,
      finished: false,
    };
    calls.push(call);

    if (keysRevoked || (!key && !noKeyOk) || key.startsWith(BAD_KEY_PREFIX)) {
      sendFailure(res, 'invalid-key');
      return;
    }
    const keyFailure = failureOfKey(key);
    if (keyFailure) {
      sendFailure(res, keyFailure);
      return;
    }
    const path = url.pathname.replace(/\/+$/, '');
    if (req.method === 'GET' && path === '/v1/models') {
      if (modelsFailing) {
        sendFailure(res, modelsFailing);
        return;
      }
      const created = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: 'list',
        data: [FAST_MODEL, ALT_MODEL, SLOW_MODEL, ...extra].filter((id) => known(id) && !unlisted.has(id)).map((id) => ({ id, object: 'model', created, owned_by: 'stub' })),
      });
      return;
    }
    if (req.method === 'POST' && path === '/v1/chat/completions') {
      const model = body.model ?? '';
      if (failing && failing !== 'no-finish') {
        const kind = failing;
        if (failAfterMs) await new Promise((resolve) => setTimeout(resolve, failAfterMs));
        sendFailure(res, kind);
        return;
      }
      if (!known(model)) {
        sendFailure(res, 'model-gone');
        return;
      }
      if (call.tools && call.tools.length > 0 && !takesTools(model) && !withTools.has(model)) {
        refused.add(call);
        sendJson(res, 400, { error: { message: refusal ?? `${RAW_PROVIDER_TEXT}: ${model} ${TOOLS_REFUSED}`, type: 'invalid_request_error', param: null, code: null } });
        return;
      }
      const id = `chatcmpl-stub-${++seq}`;
      const created = Math.floor(Date.now() / 1000);
      const last = call.messages.at(-1);
      const next = last?.role === 'tool' ? nextRounds : toolCalls;
      const queued = call.tools && call.tools.length > 0 ? next.shift() : undefined;
      if (queued) {
        await queued.after;
        sayNext = queued.say;
        const callOf = (c: StubToolCall, callId: string) => ({ id: callId, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } });
        const tcs = queued.calls.map((c, i) => callOf(c, next === nextRounds ? `${STUB_TOOL_CALL_ID}-round-${randomUUID()}` : i === 0 ? STUB_TOOL_CALL_ID : `${STUB_TOOL_CALL_ID}-${i + 1}`));
        if (queued.inTask && JSON.stringify(call.tools).includes('"task"')) tcs.unshift(callOf(TASK_AT_WORK, STUB_TASK_CALL_ID));
        const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 };
        call.finished = true;
        if (!body.stream) {
          sendJson(res, 200, {
            id,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: tcs }, finish_reason: 'tool_calls' }],
            usage,
          });
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const chunk = (delta: Record<string, unknown>, finish: string | null) =>
          `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.write(chunk({ role: 'assistant', content: null, tool_calls: tcs.map((tc, index) => ({ index, ...tc })) }, null));
        res.write(chunk({}, 'tool_calls'));
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const lastUser = last?.role === 'tool' ? last : [...call.messages].reverse().find((m) => m.role === 'user');
      const summary = isSummary(call);
      const say = last?.role === 'tool' ? sayNext : undefined;
      if (say !== undefined) sayNext = undefined;
      const cut = failing === 'no-finish';
      const slowSteps = stepsOf.get(model);
      const pieces = cut
        ? NO_FINISH_TEXT.match(/.{1,8}/gsu) ?? ['']
        : summary
          ? messageText(lastUser?.content).slice(0, SUMMARY_CHARS).match(/.{1,8}/gsu) ?? ['']
          : slowSteps === undefined
          ? (say ?? fastAnswer(messageText(lastUser?.content))).match(/.{1,8}/gsu) ?? ['']
          : Array.from({ length: slowSteps }, (_, i) => `слово ${i + 1} `);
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
        if (summary) {
          if (summaryStepMs) await sleep(summaryStepMs);
        } else if (slowSteps !== undefined) await sleep(SLOW_STEP_MS);
      }
      if (call.aborted || res.destroyed) return;
      if (cut) {
        // Поставщик закрыл поток без знака конца: ни finish_reason, ни [DONE].
        res.end();
        return;
      }
      res.write(chunk({}, summary ? 'stop' : finishReason));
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
    completions: () => calls.filter((c) => isCompletion(c) && !isSummary(c) && !refused.has(c)),
    summaries: () => calls.filter((c) => isCompletion(c) && isSummary(c)),
    allCompletions: () => calls.filter(isCompletion),
    slowSummaries: (stepMs) => {
      summaryStepMs = stepMs;
    },
    failCompletions: (kind, options) => {
      failing = kind;
      failAfterMs = options?.afterMs ?? 0;
    },
    failModels: (kind) => {
      modelsFailing = kind;
    },
    refusedForTools: () => calls.filter((c) => refused.has(c)),
    refuseAs: (message) => {
      refusal = message;
    },
    dropModel: (id) => {
      dropped.add(id);
    },
    restoreModels: () => {
      dropped.clear();
    },
    addModel: (id, options) => {
      extra.add(id);
      if (options?.unlisted) unlisted.add(id);
      if (options?.tools) withTools.add(id);
      if (options?.steps !== undefined) stepsOf.set(id, options.steps);
    },
    revokeKeys: (revoked) => {
      keysRevoked = revoked;
    },
    acceptNoKey: () => {
      noKeyOk = true;
    },
    finishWith: (reason) => {
      finishReason = reason ?? 'stop';
    },
    queueToolCall: (name, args) => {
      toolCalls.push({ calls: [{ name, args }], inTask: false });
    },
    queueToolCalls: (list, say, after) => {
      toolCalls.push({ calls: list, inTask: false, ...(say !== undefined ? { say } : {}), ...(after ? { after } : {}) });
    },
    queueNextRound: (name, args) => {
      nextRounds.push({ calls: [{ name, args }], inTask: false });
    },
    dropQueued: () => toolCalls.splice(0).length + nextRounds.splice(0).length,
    queueAction: (name, args) => {
      toolCalls.push({ calls: [{ name, args }], inTask: true });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
