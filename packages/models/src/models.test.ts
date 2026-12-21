// Слой моделей (карточка 3.2): адаптеры на записанных ответах поставщиков. Живых запросов и настоящих ключей нет.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createAdapter,
  isModelError,
  ModelError,
  toAnthropicMessages,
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

  it('список моделей проходит все страницы и сортируется; пустое имя — id', async () => {
    const { adapter, seen } = anthropic(['anthropic/models-page1', 'anthropic/models-page2']);
    expect(await adapter.listModels()).toEqual([
      { id: 'claude-test-a', name: 'Claude Test A' },
      { id: 'claude-test-b', name: 'Claude Test B' },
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
      { id: 'gpt-test-a', name: 'gpt-test-a' },
      { id: 'gpt-test-b', name: 'gpt-test-b' },
    ]);
    expect(seen[0]?.url.href).toBe('https://api.openai.com/v1/models');
    expect(seen[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers.get('openai-organization')).toBeNull();
    expect(seen[0]?.headers.get('openai-project')).toBeNull();
  });

  it.each([
    ['openai/error-401', 'bad-key'],
    ['openai/error-403', 'bad-key'],
    ['openai/error-429-quota', 'no-funds'],
    ['openai/error-429-rate', 'rate-limited'],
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
});

describe('общий вид', () => {
  it('google — не здесь (карточка 3.6); «совместимый» без адреса — отказ', () => {
    expect(() => createAdapter({ provider: 'google', key: KEY })).toThrow(ModelError);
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
      expect(text).not.toMatch(/sk-ant-|sk-proj-|\bsk-[A-Za-z0-9_-]{20,}/);
      expect(text).not.toContain(KEY);
    }
  });
});
