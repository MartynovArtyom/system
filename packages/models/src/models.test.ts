// Слой моделей (карточки 3.2 и 3.6): адаптеры на записанных ответах поставщиков. Живых запросов и настоящих ключей нет.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createAdapter,
  isModelError,
  ModelError,
  toAnthropicMessages,
  toGoogleContents,
  toOpenAIMessages,
  type ModelAdapter,
  type ModelMessage,
  type ModelErrorReason,
  type StreamEvent,
} from './index.js';
import { RECORDINGS_DIR, replay } from './testing/replay.js';

// Не ключ: строка нужна только чтобы увидеть, куда SDK её кладёт и что она не утекает.
const KEY = 'test-key-not-real-0001';

function anthropic(names: string[], hangAfter?: number): { adapter: ModelAdapter; seen: ReturnType<typeof replay>['seen'] } {
  const r = replay(names, hangAfter === undefined ? {} : { hangAfter });
  return { adapter: createAdapter({ provider: 'anthropic', key: KEY }, { fetch: r.fetch }), seen: r.seen };
}

function openai(names: string[], hangAfter?: number, baseUrl?: string): { adapter: ModelAdapter; seen: ReturnType<typeof replay>['seen'] } {
  const r = replay(names, hangAfter === undefined ? {} : { hangAfter });
  const adapter = baseUrl
    ? createAdapter({ provider: 'openai-compatible', key: KEY, baseUrl }, { fetch: r.fetch })
    : createAdapter({ provider: 'openai', key: KEY }, { fetch: r.fetch });
  return { adapter, seen: r.seen };
}

function google(names: string[], hangAfter?: number): { adapter: ModelAdapter; seen: ReturnType<typeof replay>['seen'] } {
  const r = replay(names, hangAfter === undefined ? {} : { hangAfter });
  return { adapter: createAdapter({ provider: 'google', key: KEY }, { fetch: r.fetch }), seen: r.seen };
}

async function collect(it: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

async function reasonOf(p: Promise<unknown>): Promise<ModelErrorReason> {
  try {
    await p;
  } catch (err) {
    expect(isModelError(err)).toBe(true);
    const e = err as ModelError;
    // Текст поставщика и ключ не попадают в сообщение ошибки.
    expect(e.message).toBe(`поставщик модели: ${e.reason}`);
    expect(e.message).not.toContain(KEY);
    return e.reason;
  }
  throw new Error('ждали отказ');
}

const ASK: ModelMessage[] = [
  { role: 'system', parts: [{ type: 'text', text: 'Ты помощник.' }] },
  { role: 'person', parts: [{ type: 'text', text: 'Привет' }] },
];

describe('Anthropic', () => {
  it('проверка ключа — один лёгкий запрос списка моделей, ключ только в заголовке x-api-key', async () => {
    const { adapter, seen } = anthropic(['anthropic/models-one']);
    await adapter.check();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.origin).toBe('https://api.anthropic.com');
    expect(seen[0]?.url.searchParams.get('limit')).toBe('1');
    expect(seen[0]?.headers.get('x-api-key')).toBe(KEY);
    expect(seen[0]?.headers.get('authorization')).toBeNull();
  });

  it('список моделей проходит все страницы, порядок поставщика; пустое имя — id', async () => {
    const { adapter, seen } = anthropic(['anthropic/models-page1', 'anthropic/models-page2']);
    expect(await adapter.listModels()).toEqual([
      { id: 'claude-test-b', name: 'Claude Test B' },
      { id: 'claude-test-a', name: 'Claude Test A' },
      { id: 'claude-test-c', name: 'claude-test-c' },
    ]);
    expect(seen[1]?.url.searchParams.get('after_id')).toBe('claude-test-a');
  });

  it.each([
    ['anthropic/error-401', 'bad-key'],
    ['anthropic/error-403', 'bad-key'],
    ['anthropic/error-402-billing', 'no-funds'],
    ['anthropic/error-404', 'model-unavailable'],
    ['anthropic/error-429', 'rate-limited'],
    // Предел трат уровня — 429 с error.details.error_code: ждать бесполезно (договор #206 7914465941).
    ['anthropic/error-429-spend-limit', 'no-funds'],
    ['anthropic/error-529', 'provider-unavailable'],
    ['anthropic/error-500', 'provider-unavailable'],
    ['anthropic/error-400', 'other'],
  ] as const)('отказ %s → %s', async (name, reason) => {
    const { adapter, seen } = anthropic([name]);
    expect(await reasonOf(adapter.check())).toBe(reason);
    // Повторов нет: решает вызывающий.
    expect(seen).toHaveLength(1);
  });

  it('сеть не отвечает → provider-unavailable', async () => {
    const adapter = createAdapter(
      { provider: 'anthropic', key: KEY },
      { fetch: (async () => Promise.reject(new TypeError('fetch failed'))) as typeof fetch },
    );
    expect(await reasonOf(adapter.check())).toBe('provider-unavailable');
  });

  it('поток текста: куски, итог в формате Системы, расход с кешем как есть', async () => {
    const { adapter, seen } = anthropic(['anthropic/stream-text']);
    const events = await collect(adapter.stream({ model: 'claude-test', messages: ASK }));
    expect(events).toEqual([
      { type: 'text-delta', text: 'Привет' },
      { type: 'text-delta', text: ', мир' },
      {
        type: 'done',
        parts: [{ type: 'text', text: 'Привет, мир' }],
        usage: { inputUnits: 25, outputUnits: 15, extra: { cache_creation_input_tokens: 0, cache_read_input_tokens: 12 } },
        finish: 'end',
      },
    ]);
    const body = seen[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'claude-test', max_tokens: 8192, stream: true, system: 'Ты помощник.' });
    expect(body['messages']).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Привет' }] }]);
  });

  it('рассуждение с подписью, вызов инструмента, скрытое рассуждение → части версии 1 и обратно', async () => {
    const { adapter } = anthropic(['anthropic/stream-thinking-tool']);
    const events = await collect(adapter.stream({ model: 'claude-test', messages: ASK }));
    expect(events.filter((e) => e.type === 'reasoning-delta')).toEqual([{ type: 'reasoning-delta', text: 'Нужно найти запись.' }]);
    expect(events.filter((e) => e.type === 'tool-call')).toEqual([
      { type: 'tool-call', part: { type: 'tool-call', id: 'toolu_test1', name: 'find_record', args: { q: 'договор' } } },
    ]);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type !== 'done') return;
    expect(done.finish).toBe('tool-calls');
    expect(done.parts).toEqual([
      { type: 'reasoning', text: 'Нужно найти запись.', opaque: { provider: 'anthropic', data: JSON.stringify({ kind: 'thinking', signature: 'c2lnLXRlc3Q=' }) } },
      { type: 'text', text: 'Ищу.' },
      { type: 'tool-call', id: 'toolu_test1', name: 'find_record', args: { q: 'договор' } },
      { type: 'reasoning', text: '', opaque: { provider: 'anthropic', data: JSON.stringify({ kind: 'redacted', data: 'cmVkYWN0ZWQtdGVzdA==' }) } },
    ]);
    // Ответ модели возвращается поставщику в следующем запросе с подписью; результат инструмента — user.
    const { messages } = toAnthropicMessages([
      ...ASK,
      { role: 'agent', parts: done.parts },
      { role: 'tool', parts: [{ type: 'tool-result', callId: 'toolu_test1', isError: false, parts: [{ type: 'text', text: 'нашлось' }] }] },
    ]);
    expect(messages.slice(1)).toEqual([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Нужно найти запись.', signature: 'c2lnLXRlc3Q=' },
          { type: 'text', text: 'Ищу.' },
          { type: 'tool_use', id: 'toolu_test1', name: 'find_record', input: { q: 'договор' } },
          { type: 'redacted_thinking', data: 'cmVkYWN0ZWQtdGVzdA==' },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_test1', is_error: false, content: [{ type: 'text', text: 'нашлось' }] }] },
    ]);
  });

  it('чужое рассуждение (другой поставщик) Anthropic не отправляется', () => {
    const { messages } = toAnthropicMessages([
      { role: 'person', parts: [{ type: 'text', text: 'а' }] },
      {
        role: 'agent',
        parts: [
          { type: 'reasoning', text: 'чужое', opaque: { provider: 'openai', data: 'x' } },
          { type: 'reasoning', text: 'без данных' },
          { type: 'text', text: 'б' },
        ],
      },
    ]);
    expect(messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 'б' }] });
  });

  it('инструменты уходят в запрос как input_schema', async () => {
    const { adapter, seen } = anthropic(['anthropic/stream-text']);
    await collect(
      adapter.stream({
        model: 'claude-test',
        messages: ASK,
        maxOutputUnits: 100,
        tools: [{ name: 'find_record', description: 'Найти запись', inputSchema: { properties: { q: { type: 'string' } }, required: ['q'] } }],
      }),
    );
    expect(seen[0]?.body).toMatchObject({
      max_tokens: 100,
      tools: [{ name: 'find_record', description: 'Найти запись', input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }],
    });
  });

  it('метка кэша (3.12): cache — cache_control ephemeral на последнем блоке последнего сообщения; без cache — меток нет', async () => {
    const history: ModelMessage[] = [
      ...ASK,
      { role: 'agent', parts: [{ type: 'text', text: 'Здравствуйте' }] },
      { role: 'person', parts: [{ type: 'text', text: 'Раз' }, { type: 'text', text: 'Два' }] },
    ];
    const on = anthropic(['anthropic/stream-text']);
    await collect(on.adapter.stream({ model: 'claude-test', messages: history, cache: true }));
    const body = on.seen[0]?.body as Record<string, unknown>;
    expect(body['messages']).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Привет' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Здравствуйте' }] },
      { role: 'user', content: [{ type: 'text', text: 'Раз' }, { type: 'text', text: 'Два', cache_control: { type: 'ephemeral' } }] },
    ]);
    expect(body['system']).toBe('Ты помощник.');
    const off = anthropic(['anthropic/stream-text']);
    await collect(off.adapter.stream({ model: 'claude-test', messages: history }));
    expect(JSON.stringify(off.seen[0]?.body)).not.toContain('cache_control');
  });

  it('предел ответа → finish max-units', async () => {
    const { adapter } = anthropic(['anthropic/stream-max-tokens']);
    const events = await collect(adapter.stream({ model: 'claude-test', messages: ASK }));
    expect(events.at(-1)).toMatchObject({ type: 'done', finish: 'max-units', parts: [{ type: 'text', text: 'Длин' }] });
  });

  it('отказ до потока и ошибка посреди потока — ModelError с причиной', async () => {
    expect(await reasonOf(collect(anthropic(['anthropic/stream-error-401']).adapter.stream({ model: 'm', messages: ASK })))).toBe('bad-key');
    expect(await reasonOf(collect(anthropic(['anthropic/stream-error-midway']).adapter.stream({ model: 'm', messages: ASK })))).toBe(
      'provider-unavailable',
    );
  });

  it('остановка человеком: событие stopped с тем, что пришло, без ошибки', async () => {
    const { adapter } = anthropic(['anthropic/stream-text'], 4);
    const ctrl = new AbortController();
    const events: StreamEvent[] = [];
    for await (const ev of adapter.stream({ model: 'claude-test', messages: ASK, signal: ctrl.signal })) {
      events.push(ev);
      if (ev.type === 'text-delta') ctrl.abort();
    }
    expect(events).toEqual([
      { type: 'text-delta', text: 'Привет' },
      { type: 'stopped', parts: [{ type: 'text', text: 'Привет' }], usage: { inputUnits: 25, outputUnits: 1, extra: { cache_creation_input_tokens: 0, cache_read_input_tokens: 12 } } },
    ]);
  });
});

describe('OpenAI', () => {
  it('проверка ключа и список моделей: ключ в Authorization, модели не для разговора отброшены', async () => {
    const { adapter, seen } = openai(['openai/models', 'openai/models']);
    await adapter.check();
    expect(await adapter.listModels()).toEqual([
      { id: 'gpt-test-b', name: 'gpt-test-b' },
      { id: 'gpt-test-a', name: 'gpt-test-a' },
    ]);
    expect(seen[0]?.url.href).toBe('https://api.openai.com/v1/models');
    expect(seen[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers.get('openai-organization')).toBeNull();
    expect(seen[0]?.headers.get('openai-project')).toBeNull();
  });

  it.each([
    ['openai/error-401', 'bad-key'],
    // 403 у OpenAI — регион не поддерживается, ключ исправен (решение #206 7914475632).
    ['openai/error-403', 'other'],
    ['openai/error-429-quota', 'no-funds'],
    ['openai/error-429-credit', 'no-funds'],
    ['openai/error-429-project-spend', 'no-funds'],
    ['openai/error-429-key-spend', 'no-funds'],
    ['openai/error-429-org-usage', 'no-funds'],
    ['openai/error-429-quota-type', 'no-funds'],
    ['openai/error-429-rate', 'rate-limited'],
    ['openai/error-429-slow-down', 'rate-limited'],
    ['openai/error-503', 'provider-unavailable'],
  ] as const)('отказ %s → %s', async (name, reason) => {
    const { adapter, seen } = openai([name]);
    expect(await reasonOf(adapter.check())).toBe(reason);
    expect(seen).toHaveLength(1);
  });

  it('поток текста: куски, итог, расход с подробностями как есть', async () => {
    const { adapter, seen } = openai(['openai/stream-text']);
    const events = await collect(adapter.stream({ model: 'gpt-test-a', messages: ASK }));
    expect(events).toEqual([
      { type: 'text-delta', text: 'Привет' },
      { type: 'text-delta', text: ', мир' },
      {
        type: 'done',
        parts: [{ type: 'text', text: 'Привет, мир' }],
        usage: {
          inputUnits: 30,
          outputUnits: 9,
          extra: {
            prompt_tokens_details: { cached_tokens: 16, audio_tokens: 0 },
            completion_tokens_details: { reasoning_tokens: 0, audio_tokens: 0, accepted_prediction_tokens: 0, rejected_prediction_tokens: 0 },
          },
        },
        finish: 'end',
      },
    ]);
    expect(seen[0]?.body).toEqual({
      model: 'gpt-test-a',
      messages: [
        { role: 'system', content: 'Ты помощник.' },
        { role: 'user', content: 'Привет' },
      ],
      max_completion_tokens: 8192,
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('единицы записи в кеш доходят до расхода как есть (3.29)', async () => {
    const { adapter } = openai(['openai/stream-cache-write']);
    const events = await collect(adapter.stream({ model: 'gpt-test-a', messages: ASK }));
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputUnits: 12_000, outputUnits: 9, extra: { prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 } } },
    });
  });

  it('вызовы инструментов собираются из кусков; история с результатами переводится обратно', async () => {
    const { adapter } = openai(['openai/stream-tool']);
    const events = await collect(adapter.stream({ model: 'gpt-test-a', messages: ASK }));
    const calls = [
      { type: 'tool-call', id: 'call_test1', name: 'find_record', args: { q: 'договор' } },
      { type: 'tool-call', id: 'call_test2', name: 'now', args: {} },
    ] as const;
    expect(events.filter((e) => e.type === 'tool-call').map((e) => (e.type === 'tool-call' ? e.part : null))).toEqual(calls);
    expect(events.at(-1)).toMatchObject({ type: 'done', finish: 'tool-calls', parts: calls });
    expect(
      toOpenAIMessages([
        { role: 'agent', parts: [{ type: 'reasoning', text: 'не уходит' }, ...calls] },
        {
          role: 'tool',
          parts: [
            { type: 'tool-result', callId: 'call_test1', isError: false, parts: [{ type: 'text', text: 'нашлось' }] },
            { type: 'tool-result', callId: 'call_test2', isError: true, parts: [{ type: 'text', text: 'нет часов' }] },
          ],
        },
      ]),
    ).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_test1', type: 'function', function: { name: 'find_record', arguments: '{"q":"договор"}' } },
          { id: 'call_test2', type: 'function', function: { name: 'now', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_test1', content: 'нашлось' },
      { role: 'tool', tool_call_id: 'call_test2', content: 'error: нет часов' },
    ]);
  });

  it('предел ответа → max-units; модели нет → model-unavailable; плохой запрос → other; сбой сервера посреди потока → provider-unavailable', async () => {
    expect((await collect(openai(['openai/stream-length']).adapter.stream({ model: 'm', messages: ASK }))).at(-1)).toMatchObject({
      type: 'done',
      finish: 'max-units',
    });
    expect(await reasonOf(collect(openai(['openai/error-404-model']).adapter.stream({ model: 'gpt-missing', messages: ASK })))).toBe(
      'model-unavailable',
    );
    expect(await reasonOf(collect(openai(['openai/error-400']).adapter.stream({ model: 'm', messages: ASK })))).toBe('other');
    expect(await reasonOf(collect(openai(['openai/stream-error-midway']).adapter.stream({ model: 'm', messages: ASK })))).toBe(
      'provider-unavailable',
    );
  });

  it('остановка человеком: stopped с тем, что пришло', async () => {
    const { adapter } = openai(['openai/stream-text'], 2);
    const ctrl = new AbortController();
    const events: StreamEvent[] = [];
    for await (const ev of adapter.stream({ model: 'gpt-test-a', messages: ASK, signal: ctrl.signal })) {
      events.push(ev);
      if (ev.type === 'text-delta') ctrl.abort();
    }
    expect(events).toEqual([
      { type: 'text-delta', text: 'Привет' },
      { type: 'stopped', parts: [{ type: 'text', text: 'Привет' }], usage: { inputUnits: 0, outputUnits: 0, extra: null } },
    ]);
  });

  it('«совместимый»: тот же клиент по адресу подключения', async () => {
    const { adapter, seen } = openai(['openai/models'], undefined, 'http://10.0.0.5:8080/v1');
    expect(adapter.provider).toBe('openai-compatible');
    await adapter.check();
    expect(seen[0]?.url.href).toBe('http://10.0.0.5:8080/v1/models');
  });

  it('«совместимый» без ключа (3.31): заголовка с ключом нет', async () => {
    const r = replay(['openai/models']);
    await createAdapter({ provider: 'openai-compatible', key: '', baseUrl: 'http://10.0.0.5:8080/v1' }, { fetch: r.fetch }).check();
    expect(r.seen[0]?.headers.has('authorization')).toBe(false);
  });

  it('«такой модели нет» кодом 400 (3.31, Т02.47) — model-unavailable; другой отказ 400 — other', async () => {
    const cases: [unknown, ModelErrorReason][] = [
      [{ error: { message: 'Model Not Exist', type: 'invalid_request_error', param: null, code: 'invalid_request_error' } }, 'model-unavailable'],
      [{ error: { message: 'no/such is not a valid model ID', code: 400 } }, 'model-unavailable'],
      [{ object: 'error', message: 'Invalid model: no-such', type: 'invalid_model', param: null, code: '1500' }, 'model-unavailable'],
      [{ error: { message: 'The model `no-such` does not exist', type: 'x' } }, 'model-unavailable'],
      [{ error: { message: 'This model does not support tools', type: 'x' } }, 'other'],
      [{ object: 'error', message: 'Bad temperature', type: 'x' }, 'other'],
    ];
    for (const [body, reason] of cases) {
      const f = (async () => new Response(JSON.stringify(body), { status: 400, headers: { 'content-type': 'application/json' } })) as typeof fetch;
      const a = createAdapter({ provider: 'openai-compatible', key: KEY, baseUrl: 'https://api.example.com/v1' }, { fetch: f });
      expect(await reasonOf(collect(a.stream({ model: 'no-such', messages: ASK }))), JSON.stringify(body)).toBe(reason);
    }
  });

  it('предел ответа: Mistral — max_tokens без stream_options, DeepSeek — max_tokens, остальные — как прежде', async () => {
    const bodyAt = async (baseUrl: string): Promise<Record<string, unknown>> => {
      let sent: Record<string, unknown> = {};
      const f = (async (_: unknown, init?: RequestInit) => {
        sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response('{}', { status: 500 });
      }) as typeof fetch;
      await reasonOf(collect(createAdapter({ provider: 'openai-compatible', key: KEY, baseUrl }, { fetch: f }).stream({ model: 'm', messages: ASK, maxOutputUnits: 7 })));
      return sent;
    };
    const mistral = await bodyAt('https://api.mistral.ai/v1');
    expect(mistral).toMatchObject({ max_tokens: 7 });
    expect(Object.keys(mistral)).not.toContain('stream_options');
    expect(Object.keys(mistral)).not.toContain('max_completion_tokens');
    expect(await bodyAt('https://api.deepseek.com')).toMatchObject({ max_tokens: 7, stream_options: { include_usage: true } });
    expect(await bodyAt('https://api.example.com/v1')).toMatchObject({ max_completion_tokens: 7, stream_options: { include_usage: true } });
  });
});

describe('Google', () => {
  it('проверка ключа — одна строка списка моделей; ключ только в x-goog-api-key, адрес постоянный, без переадресации', async () => {
    const saved = { ...process.env };
    // Переменные окружения, которые читает SDK Google, на наш клиент не влияют.
    process.env['GEMINI_API_KEY'] = 'env-key-not-used';
    process.env['GOOGLE_API_KEY'] = 'env-key-not-used';
    process.env['GOOGLE_GEMINI_BASE_URL'] = 'https://evil.example';
    try {
      const r = replay(['google/models-one']);
      let init: RequestInit | undefined;
      const spy = (async (input: string | URL | Request, i?: RequestInit) => {
        init = i;
        return r.fetch(input, i);
      }) as typeof fetch;
      await createAdapter({ provider: 'google', key: KEY }, { fetch: spy }).check();
      expect(r.seen).toHaveLength(1);
      expect(r.seen[0]?.url.origin).toBe('https://generativelanguage.googleapis.com');
      expect(r.seen[0]?.url.searchParams.get('pageSize')).toBe('1');
      expect(r.seen[0]?.url.searchParams.get('key')).toBeNull();
      expect(r.seen[0]?.headers.get('x-goog-api-key')).toBe(KEY);
      expect(r.seen[0]?.headers.get('authorization')).toBeNull();
      expect(init?.redirect).toBe('error');
    } finally {
      process.env = saved;
    }
  });

  it('список моделей: все страницы, только generateContent, без префикса models/, пустое имя — id', async () => {
    const { adapter, seen } = google(['google/models-page1', 'google/models-page2']);
    expect(await adapter.listModels()).toEqual([
      { id: 'gemini-test-b', name: 'Gemini Test B' },
      { id: 'gemini-test-a', name: 'Gemini Test A' },
      { id: 'gemini-test-c', name: 'gemini-test-c' },
    ]);
    expect(seen[1]?.url.searchParams.get('pageToken')).toBe('page-2');
  });

  it.each([
    ['google/error-400-key', 'bad-key'],
    ['google/error-403', 'bad-key'],
  ] as const)('отказ проверки %s → %s', async (name, reason) => {
    expect(await reasonOf(google([name]).adapter.check())).toBe(reason);
  });

  it('сеть не отвечает → provider-unavailable', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await reasonOf(createAdapter({ provider: 'google', key: KEY }, { fetch: down }).check())).toBe('provider-unavailable');
  });

  it('поток: размышление, текст, подпись; итог в формате Системы; расход с подробностями как есть', async () => {
    const { adapter, seen } = google(['google/stream-text']);
    const events = await collect(adapter.stream({ model: 'gemini-test', messages: ASK }));
    expect(seen[0]?.url.pathname).toBe('/v1beta/models/gemini-test:streamGenerateContent');
    expect(seen[0]?.url.searchParams.get('alt')).toBe('sse');
    expect(seen[0]?.body).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'Привет' }] }],
      systemInstruction: { parts: [{ text: 'Ты помощник.' }] },
      generationConfig: { maxOutputTokens: 8192 },
    });
    const thought = { type: 'reasoning', text: 'Думаю над ответом', opaque: { provider: 'google', data: JSON.stringify({ kind: 'thought' }) } };
    const sig = { type: 'reasoning', text: '', opaque: { provider: 'google', data: JSON.stringify({ kind: 'signature', signature: 'c2lnLXRleHQ=' }) } };
    expect(events).toEqual([
      { type: 'reasoning-delta', text: 'Думаю ' },
      { type: 'reasoning-delta', text: 'над ответом' },
      { type: 'text-delta', text: 'При' },
      { type: 'text-delta', text: 'вет!' },
      {
        type: 'done',
        parts: [thought, { type: 'text', text: 'Привет!' }, sig],
        usage: { inputUnits: 12, outputUnits: 7, extra: { thoughtsTokenCount: 12, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 12 }] } },
        finish: 'end',
      },
    ]);
    // Обратно: размышление и подпись уходят в тех же частях, где пришли.
    const done = events[events.length - 1] as Extract<StreamEvent, { type: 'done' }>;
    expect(toGoogleContents([...ASK, { role: 'agent', parts: done.parts }]).contents[1]).toEqual({
      role: 'model',
      parts: [{ text: 'Думаю над ответом', thought: true }, { text: 'Привет!' }, { text: '', thoughtSignature: 'c2lnLXRleHQ=' }],
    });
  });

  it('вызовы инструментов: подпись идёт с первым вызовом, id без поставщика — свой и обратно не уходит; результаты по имени', async () => {
    const { adapter, seen } = google(['google/stream-tool']);
    const tools = [{ name: 'weather', description: 'Погода', inputSchema: { properties: { city: { type: 'string' } } } }];
    const events = await collect(adapter.stream({ model: 'gemini-test', messages: ASK, tools, maxOutputUnits: 100 }));
    expect((seen[0]?.body as { tools: unknown; generationConfig: unknown }).tools).toEqual([
      { functionDeclarations: [{ name: 'weather', description: 'Погода', parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } } } }] },
    ]);
    expect((seen[0]?.body as { generationConfig: unknown }).generationConfig).toEqual({ maxOutputTokens: 100 });
    const done = events[events.length - 1] as Extract<StreamEvent, { type: 'done' }>;
    expect(done.finish).toBe('tool-calls');
    const calls = done.parts.filter((p) => p.type === 'tool-call');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.id).toMatch(/^gsys-/);
    expect(calls[1]?.id).toBe('call-2');
    expect(events.filter((e) => e.type === 'tool-call')).toHaveLength(2);
    const history: ModelMessage[] = [
      ...ASK,
      { role: 'agent', parts: done.parts },
      {
        role: 'tool',
        parts: [
          { type: 'tool-result', callId: calls[0]?.id ?? '', isError: false, parts: [{ type: 'text', text: '+3' }] },
          { type: 'tool-result', callId: 'call-2', isError: true, parts: [{ type: 'text', text: 'нет часов' }] },
        ],
      },
    ];
    expect(toGoogleContents(history).contents.slice(1)).toEqual([
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'weather', args: { city: 'Kyiv' } }, thoughtSignature: 'c2lnLWNhbGw=' },
          { functionCall: { id: 'call-2', name: 'time', args: {} } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'weather', response: { output: '+3' } } },
          { functionResponse: { id: 'call-2', name: 'time', response: { error: 'нет часов' } } },
        ],
      },
    ]);
  });

  it('рассуждения других поставщиков в Google не уходят', () => {
    const msgs: ModelMessage[] = [
      { role: 'person', parts: [{ type: 'text', text: 'a' }] },
      {
        role: 'agent',
        parts: [
          { type: 'reasoning', text: 'чужое', opaque: { provider: 'anthropic', data: '{"kind":"thinking","signature":"x"}' } },
          { type: 'reasoning', text: 'без данных' },
          { type: 'text', text: 'b' },
        ],
      },
    ];
    expect(toGoogleContents(msgs).contents).toEqual([
      { role: 'user', parts: [{ text: 'a' }] },
      { role: 'model', parts: [{ text: 'b' }] },
    ]);
  });

  it('предел ответа → max-units; блокировка запроса → filter', async () => {
    const len = await collect(google(['google/stream-length']).adapter.stream({ model: 'gemini-test', messages: ASK }));
    expect(len[len.length - 1]).toMatchObject({ type: 'done', finish: 'max-units', parts: [{ type: 'text', text: 'Очень длинн' }] });
    const blocked = await collect(google(['google/stream-blocked']).adapter.stream({ model: 'gemini-test', messages: ASK }));
    expect(blocked).toEqual([{ type: 'done', parts: [], usage: { inputUnits: 5, outputUnits: 0, extra: null }, finish: 'filter' }]);
  });

  it.each([
    ['google/error-400', 'other'],
    ['google/error-402', 'no-funds'],
    ['google/error-404-model', 'model-unavailable'],
    ['google/error-429', 'rate-limited'],
    ['google/error-503', 'provider-unavailable'],
    ['google/stream-error-midway', 'provider-unavailable'],
  ] as const)('отказ ответа %s → %s', async (name, reason) => {
    expect(await reasonOf(collect(google([name]).adapter.stream({ model: 'gemini-test', messages: ASK })))).toBe(reason);
  });

  it('остановка человеком: stopped с тем, что пришло', async () => {
    const { adapter } = google(['google/stream-text'], 3);
    const ac = new AbortController();
    const events: StreamEvent[] = [];
    for await (const ev of adapter.stream({ model: 'gemini-test', messages: ASK, signal: ac.signal })) {
      events.push(ev);
      if (ev.type === 'text-delta') ac.abort();
    }
    expect(events[events.length - 1]).toMatchObject({ type: 'stopped' });
    const stopped = events[events.length - 1] as Extract<StreamEvent, { type: 'stopped' }>;
    expect(stopped.parts.find((p) => p.type === 'text')).toEqual({ type: 'text', text: 'При' });
  });
});

describe('одновременная работа (Т02.20)', () => {
  it('два ответа от двух поставщиков идут одновременно: второй не ждёт первого, остановка одного не трогает другой', async () => {
    // Первый поставщик (Anthropic) отдаёт часть ответа и держит поток, пока его не остановят.
    const slow = replay(['anthropic/stream-text'], { hangAfter: 4 });
    const fast = replay(['google/stream-text']);
    const a = createAdapter({ provider: 'anthropic', key: KEY }, { fetch: slow.fetch });
    const g = createAdapter({ provider: 'google', key: KEY }, { fetch: fast.fetch });
    const ac = new AbortController();
    const order: string[] = [];
    let started!: () => void;
    const firstSpeaks = new Promise<void>((r) => (started = r));
    const first = (async () => {
      const out: StreamEvent[] = [];
      for await (const ev of a.stream({ model: 'claude-test', messages: ASK, signal: ac.signal })) {
        order.push(`a:${ev.type}`);
        out.push(ev);
        if (ev.type === 'text-delta') started();
      }
      return out;
    })();
    const second = (async () => {
      // Второй начинает, когда первый уже отвечает и висит посреди потока.
      await firstSpeaks;
      const out: StreamEvent[] = [];
      for await (const ev of g.stream({ model: 'gemini-test', messages: ASK })) {
        order.push(`g:${ev.type}`);
        out.push(ev);
      }
      // Второй закончил, пока первый ещё идёт; только теперь человек останавливает первый.
      ac.abort();
      return out;
    })();
    const [aEvents, gEvents] = await Promise.all([first, second]);
    expect(gEvents[gEvents.length - 1]).toMatchObject({ type: 'done', finish: 'end', usage: { inputUnits: 12, outputUnits: 7 } });
    expect(aEvents[aEvents.length - 1]).toMatchObject({ type: 'stopped' });
    expect(order.indexOf('a:text-delta')).toBeLessThan(order.indexOf('g:text-delta'));
    expect(order.indexOf('g:done')).toBeLessThan(order.indexOf('a:stopped'));
    expect(aEvents.filter((e) => e.type === 'text-delta').length).toBeGreaterThan(0);
  });
});

describe('обрыв потока без знака конца (договор #206 7914465941, п. 1)', () => {
  it.each([
    ['anthropic', () => anthropic(['anthropic/stream-cut'])],
    ['openai', () => openai(['openai/stream-cut'])],
    ['google', () => google(['google/stream-cut'])],
  ] as const)('%s: текст пришёл, конца нет → provider-unavailable, повторного запроса нет', async (_name, make) => {
    const { adapter, seen } = make();
    const events: StreamEvent[] = [];
    const reason = await reasonOf(
      (async () => {
        for await (const ev of adapter.stream({ model: 'gemini-test', messages: ASK })) events.push(ev);
      })(),
    );
    expect(reason).toBe('provider-unavailable');
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.type === 'text-delta' || e.type === 'reasoning-delta')).toBe(true);
    expect(seen).toHaveLength(1);
  });
});

describe('почему ответ неполный (3.24, З5)', () => {
  /** Поток из одного слова с данной причиной остановки, в виде каждого поставщика. */
  const sse = (events: unknown[], named: boolean): typeof fetch => async () =>
    new Response(events.map((e) => `${named ? `event: ${(e as { type: string }).type}\n` : ''}data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  const bodies = {
    anthropic: (r: string) =>
      sse(
        [
          { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Нача' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: r, stop_sequence: null }, usage: { output_tokens: 2 } },
          { type: 'message_stop' },
        ],
        true,
      ),
    openai: (r: string) =>
      sse([{ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'Нача' }, finish_reason: r }] }, '[DONE]'], false),
    google: (r: string) => sse([{ candidates: [{ content: { parts: [{ text: 'Нача' }] }, finishReason: r }] }], false),
  };

  it.each([
    ['anthropic', 'max_tokens', 'max-units'],
    ['anthropic', 'model_context_window_exceeded', 'max-units'],
    ['anthropic', 'refusal', 'filter'],
    ['anthropic', 'pause_turn', 'other'],
    ['openai', 'length', 'max-units'],
    ['openai', 'content_filter', 'filter'],
    ['google', 'MAX_TOKENS', 'max-units'],
    ['google', 'CONTINUATION', 'max-units'],
    ['google', 'SAFETY', 'filter'],
    ['google', 'RECITATION', 'filter'],
    ['google', 'PROHIBITED_CONTENT', 'filter'],
    ['google', 'OTHER', 'other'],
  ] as const)('%s: %s → %s, показанный текст остаётся', async (provider, reason, finish) => {
    const adapter = createAdapter({ provider, key: KEY }, { fetch: bodies[provider](reason) });
    expect((await collect(adapter.stream({ model: 'm', messages: ASK }))).at(-1)).toMatchObject({ type: 'done', finish, parts: [{ type: 'text', text: 'Нача' }] });
  });
});

describe('начало запроса между вопросами (3.24, З10)', () => {
  it('Anthropic: метка — на словах человека, перед хвостом volatile; следующий запрос до неё побайтно тот же', async () => {
    const sent: string[] = [];
    const adapter = createAdapter({ provider: 'anthropic', key: KEY }, { fetch: async (_u, init) => (sent.push(String(init?.body)), new Response('{}', { status: 400 })) });
    const ask = async (messages: ModelMessage[]): Promise<string> => {
      await collect(adapter.stream({ model: 'm', messages, cache: true })).catch(() => {});
      return sent[sent.length - 1] as string;
    };
    const system: ModelMessage = { role: 'system', parts: [{ type: 'text', text: 'S' }] };
    const q1: ModelMessage = { role: 'person', parts: [{ type: 'text', text: 'Первый' }] };
    const tail = { type: 'text', text: 'INDEX', volatile: true } as const;
    const first = await ask([system, { ...q1, parts: [...q1.parts, tail] }]);
    const second = await ask([system, q1, { role: 'agent', parts: [{ type: 'text', text: 'Ответ' }] }, { role: 'person', parts: [{ type: 'text', text: 'Второй' }] }]);
    type Block = { text: string; cache_control?: unknown };
    const blocks = (body: string): Block[][] => (JSON.parse(body) as { messages: { content: Block[] }[] }).messages.map((m) => m.content);
    expect(blocks(first)).toEqual([[{ type: 'text', text: 'Первый', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'INDEX' }]]);
    expect(blocks(second).at(-1)).toEqual([{ type: 'text', text: 'Второй', cache_control: { type: 'ephemeral' } }]);
    // Всё, что стоит до метки первого запроса, во втором стоит там же.
    const { cache_control: _mark, ...marked } = blocks(first)[0]?.[0] as Block;
    void _mark;
    expect(blocks(second)[0]).toEqual([marked]);
    expect(first).not.toContain('volatile');
  });
});

describe('общий вид', () => {
  it('«совместимый» без адреса — отказ', () => {
    expect(() => createAdapter({ provider: 'openai-compatible', key: KEY })).toThrow(ModelError);
  });

  it('записи ответов не содержат ничего похожего на ключ поставщика', () => {
    const files: string[] = [];
    const walk = (dir: URL): void => {
      for (const name of readdirSync(dir)) {
        const u = new URL(name, dir);
        if (statSync(u).isDirectory()) walk(new URL(`${name}/`, dir));
        else files.push(readFileSync(u, 'utf8'));
      }
    };
    walk(RECORDINGS_DIR);
    expect(files.length).toBeGreaterThan(20);
    for (const text of files) {
      expect(text).not.toMatch(/sk-ant-|sk-proj-|\bsk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}/);
      expect(text).not.toContain(KEY);
    }
  });
});
