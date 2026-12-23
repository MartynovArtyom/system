// Адаптер OpenAI (Chat Completions) на официальном SDK openai. Chat Completions выбран потому, что его же говорят
// «совместимые с OpenAI» поставщики (карточка 3.6): тот же адаптер с другим адресом.
// Клиент — на каждое подключение, с явными ключом и адресом, без повторов и без журнала SDK: ни ключ, ни адрес,
// ни организация не берутся из переменных окружения сервера.
import OpenAI, { APIConnectionError, APIError, APIUserAbortError } from 'openai';
import type {
  ChatCompletionChunk,
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { base64, isImageMime } from './attachments.js';
import { isModelError, ModelError, parseArgs, reasonByStatus, type ModelErrorReason } from './errors.js';
import type {
  AdapterOptions,
  FinishReason,
  ModelAdapter,
  ModelInfo,
  ModelMessage,
  ModelRequest,
  Part,
  StreamEvent,
  ToolCallPart,
  Usage,
} from './types.js';

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MAX_OUTPUT = 8192;

/**
 * Модели не для разговора, которые OpenAI отдаёт в общем списке: векторы, речь, картинки, модерация.
 * Отбор по началу id — так их называет сам поставщик; новая модель без этих слов остаётся в списке.
 */
const NOT_CHAT = /(^|[-:])(text-embedding|embedding|tts|whisper|dall-e|gpt-image|image|moderation|omni-moderation|transcribe|realtime|audio|davinci|babbage|sora)([-:]|$)/;

/**
 * Коды «нет денег или жёсткий предел трат»: повтор не поможет, нужны деньги или другой предел
 * (https://developers.openai.com/api/docs/guides/error-codes; договор #206 7914465941).
 */
const NO_FUNDS: ReadonlySet<string> = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'billing_not_active',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
]);

/**
 * «Такой модели нет» у совместимых поставщиков приходит кодом 400 и узнаётся только по словам: DeepSeek — «Model Not
 * Exist», OpenRouter — «… is not a valid model ID», Mistral — «Invalid model: …» (3.31, Т02.47). Наружу текст не идёт.
 */
const NO_MODEL = /\b(?:invalid|unknown) model\b|\bnot a valid model\b|\bmodel\s+(?:\S{1,220}\s+)?(?:is |was )?(?:not|does not|doesn't) (?:exist|found)\b/i;

/** Разбор отказа OpenAI: код ошибки из тела, затем HTTP-код. Текст поставщика не читается. */
export function openaiReason(err: unknown): ModelErrorReason {
  if (isModelError(err)) return err.reason;
  // Отказ своего fetch (адрес «совместимого» во внутренней сети, карточка 3.6) SDK заворачивает в ошибку соединения.
  if (err instanceof APIConnectionError) return isModelError(err.cause) ? err.cause.reason : 'provider-unavailable';
  if (!(err instanceof APIError)) return 'other';
  const code = err.code ?? undefined;
  if ((code !== undefined && NO_FUNDS.has(code)) || err.type === 'insufficient_quota') return 'no-funds';
  if (code === 'invalid_api_key' || code === 'account_deactivated') return 'bad-key';
  if (code === 'model_not_found') return 'model-unavailable';
  if (err.status === 400 && NO_MODEL.test(err.message)) return 'model-unavailable';
  if (code === 'rate_limit_exceeded' || code === 'slow_down') return 'rate-limited';
  // 403 у OpenAI — страна или регион не поддерживаются: ключ исправен (решение #206 7914475632).
  if (err.status === 403) return 'other';
  return reasonByStatus(err.status);
}

function toModelError(err: unknown): ModelError {
  return new ModelError(openaiReason(err), err instanceof APIError && typeof err.status === 'number' ? err.status : null);
}

function text(parts: readonly Part[]): string {
  return parts
    .filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

/** Сообщение человека с файлами (5.4): части по порядку, картинка — image_url, PDF — file, байты — data URL. */
function userContent(parts: readonly Part[]): ChatCompletionContentPart[] {
  const out: ChatCompletionContentPart[] = [];
  for (const p of parts) {
    if (p.type === 'text' && p.text !== '') out.push({ type: 'text', text: p.text });
    else if (p.type === 'file') {
      const url = `data:${p.mime};base64,${base64(p.data)}`;
      out.push(isImageMime(p.mime) ? { type: 'image_url', image_url: { url } } : { type: 'file', file: { filename: p.name, file_data: url } });
    }
  }
  return out;
}

/**
 * История Системы → сообщения Chat Completions: указания — system, человек — user, модель — assistant с вызовами
 * инструментов, каждый результат инструмента — отдельное сообщение tool. Рассуждения в этом API не передаются.
 */
export function toOpenAIMessages(messages: readonly ModelMessage[]): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      const t = text(m.parts);
      if (t !== '') out.push({ role: 'system', content: t });
      continue;
    }
    if (m.role === 'agent') {
      const t = text(m.parts);
      const calls = m.parts
        .filter((p): p is ToolCallPart => p.type === 'tool-call')
        .map((p) => ({ id: p.id, type: 'function' as const, function: { name: p.name, arguments: JSON.stringify(p.args) } }));
      if (t === '' && calls.length === 0) continue;
      out.push({ role: 'assistant', content: t === '' ? null : t, ...(calls.length > 0 ? { tool_calls: calls } : {}) });
      continue;
    }
    for (const p of m.parts) {
      if (p.type === 'tool-result') {
        out.push({ role: 'tool', tool_call_id: p.callId, content: (p.isError ? 'error: ' : '') + p.parts.map((x) => x.text).join('') });
      }
    }
    if (m.parts.some((p) => p.type === 'file')) {
      out.push({ role: 'user', content: userContent(m.parts) });
      continue;
    }
    const t = text(m.parts);
    if (t !== '') out.push({ role: 'user', content: t });
  }
  return out;
}

function finishOf(reason: ChatCompletionChunk.Choice['finish_reason'] | null): FinishReason {
  if (reason === 'stop') return 'end';
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool-calls';
  if (reason === 'length') return 'max-units';
  if (reason === 'content_filter') return 'filter';
  return 'other';
}

/**
 * Mistral отдаёт ошибку без обёртки error, и SDK теряет её текст: 400 такого вида заворачиваем сами
 * (https://docs.mistral.ai/resources/error-glossary.md).
 */
function wrapFlatError(base: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await base(input, init);
    if (res.status !== 400) return res;
    const raw = await res.text();
    let body = raw;
    try {
      const v = JSON.parse(raw) as { error?: unknown; message?: unknown } | null;
      if (v !== null && typeof v === 'object' && v.error === undefined && typeof v.message === 'string') body = JSON.stringify({ error: v });
    } catch {
      // не JSON — как есть
    }
    return new Response(body, { status: 400, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

/** Поставщики, которым предел ответа нужен старым именем; Mistral к тому же отвергает незнакомые поля запроса. */
function dialectOf(baseUrl: string | undefined): { readonly oldLimit: boolean; readonly usageOption: boolean } {
  const host = baseUrl === undefined ? '' : new URL(baseUrl).hostname;
  return { oldLimit: host === 'api.mistral.ai' || host === 'api.deepseek.com', usageOption: host !== 'api.mistral.ai' };
}

/** Адаптер OpenAI; с baseUrl — «совместимый с OpenAI» поставщик (адрес проверяет вызывающий). */
export function createOpenAIAdapter(
  key: string,
  options: AdapterOptions & { readonly baseUrl?: string; readonly provider?: 'openai' | 'openai-compatible' } = {},
): ModelAdapter {
  const compatible = options.provider === 'openai-compatible';
  const dialect = dialectOf(options.baseUrl);
  const doFetch = compatible ? wrapFlatError(options.fetch ?? fetch) : options.fetch;
  const client = new OpenAI({
    // Без ключа (3.31): SDK требует непустую строку, а сам заголовок снимается ниже — она никуда не уходит.
    apiKey: key === '' ? 'none' : key,
    ...(key === '' ? { defaultHeaders: { Authorization: null } } : {}),
    adminAPIKey: null,
    organization: null,
    project: null,
    webhookSecret: null,
    baseURL: options.baseUrl ?? OPENAI_BASE_URL,
    maxRetries: 0,
    timeout: options.timeoutMs ?? 15_000,
    logLevel: 'off',
    // Переадресацию не выполняем: ключ уходит только по адресу подключения.
    fetchOptions: { redirect: 'error' },
    ...(doFetch ? { fetch: doFetch } : {}),
  });
  const streamTimeout = options.streamTimeoutMs ?? 600_000;

  async function models(): Promise<ModelInfo[]> {
    try {
      const out: ModelInfo[] = [];
      for await (const m of client.models.list()) out.push({ id: m.id, name: m.id });
      return out;
    } catch (err) {
      throw toModelError(err);
    }
  }

  return {
    provider: options.provider ?? 'openai',

    async check() {
      // Список моделей — запрос под ключом, который ничего не тратит.
      await models();
    },

    async listModels() {
      return (await models()).filter((m) => !NOT_CHAT.test(m.id));
    },

    async *stream(request: ModelRequest): AsyncGenerator<StreamEvent> {
      const tools: ChatCompletionTool[] | undefined = request.tools?.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: { type: 'object', ...t.inputSchema } },
      }));
      let content = '';
      const calls = new Map<number, { id: string; name: string; json: string }>();
      let finish: ChatCompletionChunk.Choice['finish_reason'] | null = null;
      let usage: Usage = { inputUnits: 0, outputUnits: 0, extra: null };
      const aborted = (): boolean => request.signal?.aborted === true;
      const callPart = (c: { id: string; name: string; json: string }): ToolCallPart => ({
        type: 'tool-call',
        id: c.id,
        name: c.name,
        args: parseArgs(c.json),
      });
      const parts = (complete: boolean): Part[] => {
        const out: Part[] = content === '' ? [] : [{ type: 'text', text: content }];
        for (const [, c] of [...calls.entries()].sort(([a], [b]) => a - b)) {
          try {
            out.push(callPart(c));
          } catch (err) {
            if (complete) throw err;
            // при остановке недописанные аргументы вызова отбрасываются
          }
        }
        return out;
      };

      let chunks: AsyncIterable<ChatCompletionChunk>;
      try {
        chunks = await client.chat.completions.create(
          {
            model: request.model,
            messages: toOpenAIMessages(request.messages),
            [dialect.oldLimit ? 'max_tokens' : 'max_completion_tokens']: request.maxOutputUnits ?? DEFAULT_MAX_OUTPUT,
            ...(tools && tools.length > 0 ? { tools } : {}),
            stream: true,
            ...(dialect.usageOption ? { stream_options: { include_usage: true } } : {}),
          },
          { timeout: streamTimeout, ...(request.signal ? { signal: request.signal } : {}) },
        );
      } catch (err) {
        if (aborted() || err instanceof APIUserAbortError) {
          yield { type: 'stopped', parts: [], usage };
          return;
        }
        throw toModelError(err);
      }

      try {
        for await (const chunk of chunks) {
          if (chunk.usage) {
            // Вход и выход — в свои поля; total_tokens — их сумма; остальное (кеш, рассуждения) — как есть.
            const rest = Object.fromEntries(
              Object.entries(chunk.usage).filter(([k]) => k !== 'prompt_tokens' && k !== 'completion_tokens' && k !== 'total_tokens'),
            );
            usage = { inputUnits: chunk.usage.prompt_tokens, outputUnits: chunk.usage.completion_tokens, extra: Object.keys(rest).length > 0 ? rest : null };
          }
          const choice = chunk.choices[0];
          if (!choice) continue;
          const d = choice.delta;
          if (typeof d.content === 'string' && d.content !== '') {
            content += d.content;
            yield { type: 'text-delta', text: d.content };
          }
          for (const tc of d.tool_calls ?? []) {
            const c = calls.get(tc.index) ?? { id: '', name: '', json: '' };
            if (tc.id) c.id = tc.id;
            if (tc.function?.name) c.name += tc.function.name;
            if (tc.function?.arguments) c.json += tc.function.arguments;
            calls.set(tc.index, c);
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
      } catch (err) {
        if (aborted() || err instanceof APIUserAbortError) {
          yield { type: 'stopped', parts: parts(false), usage };
          return;
        }
        if (err instanceof ModelError) throw err;
        throw toModelError(err);
      }
      if (aborted()) {
        yield { type: 'stopped', parts: parts(false), usage };
        return;
      }
      // Поток закрыт без finish_reason — ответ оборван поставщиком (договор #206 7914465941, п. 1).
      if (finish === null) throw new ModelError('provider-unavailable');
      const done = parts(true);
      for (const p of done) if (p.type === 'tool-call') yield { type: 'tool-call', part: p };
      yield { type: 'done', parts: done, usage, finish: finishOf(finish) };
    },
  };
}
