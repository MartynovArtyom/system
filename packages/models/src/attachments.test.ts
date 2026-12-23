// Картинки и PDF содержимым запроса (карточка 5.4; Т16.12): форма частей у трёх поставщиков и разбор отказа из-за файла.
import { describe, expect, it } from 'vitest';
import { attachable, attachmentsRefused, createAdapter, ModelError, toAnthropicMessages, toGoogleContents, toOpenAIMessages, type ModelMessage, type Provider } from './index.js';

// Часть большего буфера: base64 обязан взять только свои байты, а не весь буфер под ними.
const whole = new Uint8Array([0xff, 1, 2, 3, 4, 0xff]);
const DATA = whole.subarray(1, 5);
const B64 = 'AQIDBA==';

const ASK: ModelMessage[] = [
  {
    role: 'person',
    parts: [
      { type: 'text', text: 'mark one' },
      { type: 'file', mime: 'image/png', name: 'image.png', data: DATA },
      { type: 'text', text: 'mark two' },
      { type: 'file', mime: 'application/pdf', name: 'file.pdf', data: DATA },
      { type: 'text', text: 'What is here?' },
    ],
  },
];

/** Поставщик, который отвечает одним и тем же отказом и запоминает тело запроса. */
function refusing(status: number, body: unknown): { fetch: typeof fetch; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  return {
    bodies,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    },
  };
}

async function failureOf(provider: Provider, status: number, body: unknown): Promise<{ err: unknown; sent: Record<string, unknown>[] }> {
  const r = refusing(status, body);
  const adapter = createAdapter({ provider, key: 'test-key-not-real-0001' }, { fetch: r.fetch });
  try {
    for await (const ev of adapter.stream({ model: 'm', messages: ASK, cache: true })) void ev;
  } catch (err) {
    return { err, sent: r.bodies };
  }
  throw new Error('ждали отказ');
}

describe('файл содержимым', () => {
  it('Anthropic: image и document с base64, порядок частей сохранён', () => {
    expect(toAnthropicMessages(ASK).messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'mark one' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: B64 } },
          { type: 'text', text: 'mark two' },
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: B64 } },
          { type: 'text', text: 'What is here?' },
        ],
      },
    ]);
  });

  it('OpenAI: image_url и file с data URL; сообщение без файлов остаётся строкой', () => {
    expect(toOpenAIMessages([...ASK, { role: 'person', parts: [{ type: 'text', text: 'plain' }] }])).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'mark one' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${B64}` } },
          { type: 'text', text: 'mark two' },
          { type: 'file', file: { filename: 'file.pdf', file_data: `data:application/pdf;base64,${B64}` } },
          { type: 'text', text: 'What is here?' },
        ],
      },
      { role: 'user', content: 'plain' },
    ]);
  });

  it('Google: inlineData, порядок частей сохранён', () => {
    expect(toGoogleContents(ASK).contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'mark one' },
          { inlineData: { mimeType: 'image/png', data: B64 } },
          { text: 'mark two' },
          { inlineData: { mimeType: 'application/pdf', data: B64 } },
          { text: 'What is here?' },
        ],
      },
    ]);
  });

  it('Anthropic: метка кэша на последнем блоке закрывает и вложения; одно вложение без слов — метка на нём', async () => {
    const { sent } = await failureOf('anthropic', 400, { type: 'error', error: { type: 'invalid_request_error', message: 'x' } });
    const content = (sent[0]?.['messages'] as { content: Record<string, unknown>[] }[])[0]?.content ?? [];
    expect(content.map((b) => 'cache_control' in b)).toEqual([false, false, false, false, true]);

    const r = refusing(400, {});
    const only: ModelMessage[] = [{ role: 'person', parts: [{ type: 'file', mime: 'image/png', name: 'image.png', data: DATA }] }];
    await expect(
      (async () => {
        for await (const ev of createAdapter({ provider: 'anthropic', key: 'test-key-not-real-0001' }, { fetch: r.fetch }).stream({ model: 'm', messages: only, cache: true })) void ev;
      })(),
    ).rejects.toBeInstanceOf(ModelError);
    expect((r.bodies[0]?.['messages'] as { content: unknown[] }[])[0]?.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: B64 }, cache_control: { type: 'ephemeral' } },
    ]);
  });
});

describe('что можно отправить', () => {
  it('«совместимому» — ничего, Google — без GIF, прочие типы — никому', () => {
    for (const p of ['anthropic', 'openai', 'google'] as const) {
      for (const m of ['image/png', 'image/jpeg', 'image/webp', 'application/pdf']) expect(attachable(p, m), `${p} ${m}`).toBe(true);
      for (const m of ['text/html', 'image/svg+xml', 'application/octet-stream']) expect(attachable(p, m), `${p} ${m}`).toBe(false);
    }
    expect(attachable('anthropic', 'image/gif')).toBe(true);
    expect(attachable('openai', 'image/gif')).toBe(true);
    expect(attachable('google', 'image/gif')).toBe(false);
    for (const m of ['image/png', 'application/pdf']) expect(attachable('openai-compatible', m)).toBe(false);
  });
});

describe('отказ из-за файла', () => {
  it('400, 413 и 422 каждого поставщика — да', async () => {
    for (const p of ['anthropic', 'openai', 'google'] as const) {
      for (const status of [400, 413, 422]) {
        const { err } = await failureOf(p, status, { error: { message: 'x' } });
        expect(attachmentsRefused(err), `${p} ${status}`).toBe(true);
      }
    }
  });

  it('ключ, деньги, модель, частота, сбой поставщика и не наша ошибка — нет', async () => {
    for (const p of ['anthropic', 'openai', 'google'] as const) {
      for (const status of [401, 402, 404, 429, 500]) {
        const { err } = await failureOf(p, status, { error: { message: 'x' } });
        expect(attachmentsRefused(err), `${p} ${status}`).toBe(false);
      }
    }
    // Google отвечает на неверный ключ кодом 400: это ключ, а не файл.
    const { err } = await failureOf('google', 400, { error: { details: [{ reason: 'API_KEY_INVALID' }] } });
    expect(attachmentsRefused(err)).toBe(false);
    expect(attachmentsRefused(new Error('400'))).toBe(false);
    expect(attachmentsRefused(new ModelError('other'))).toBe(false);
  });
});
