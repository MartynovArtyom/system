// Адаптер Anthropic (Messages API) на официальном SDK @anthropic-ai/sdk.
// Клиент создаётся на каждое подключение с явными ключом, адресом и без повторов: SDK не берёт ключ, адрес и
// журнал из переменных окружения сервера, а повтор запроса решает вызывающий.
import Anthropic, { APIConnectionError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import type {
  ContentBlockParam,
  MessageParam,
  RawMessageStreamEvent,
  StopReason,
  Tool,
} from '@anthropic-ai/sdk/resources/messages/messages';
import { base64, isImageMime } from './attachments.js';
import { ModelError, parseArgs, reasonByStatus, type ModelErrorReason } from './errors.js';
import type {
  AdapterOptions,
  FilePart,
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

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_MAX_OUTPUT = 8192;
/** Страниц списка моделей не больше этого: список конечен, но ответ поставщика — не повод для бесконечного цикла. */
const MAX_MODEL_PAGES = 20;

/** Разбор отказа Anthropic: сначала тип ошибки из тела, затем HTTP-код. Текст поставщика не читается. */
export function anthropicReason(err: unknown): ModelErrorReason {
  if (err instanceof APIConnectionError) return 'provider-unavailable';
  if (!(err instanceof APIError)) return 'other';
  // Предел трат уровня приходит как 429, но ждать бесполезно: это «нет денег» (договор #206 7914465941, п. 1).
  if (spendCode(err.error) === 'enforced_spend_limit_reached') return 'no-funds';
  switch (err.type) {
    case 'authentication_error':
    case 'permission_error':
      return 'bad-key';
    case 'billing_error':
      return 'no-funds';
    case 'not_found_error':
      return 'model-unavailable';
    case 'rate_limit_error':
      return 'rate-limited';
    case 'api_error':
    case 'overloaded_error':
    case 'timeout_error':
      return 'provider-unavailable';
    default:
      return reasonByStatus(err.status);
  }
}

/** error.details.error_code из тела ошибки Anthropic — код, не текст. */
function spendCode(body: unknown): string | undefined {
  const code = (body as { error?: { details?: { error_code?: unknown } } } | null | undefined)?.error?.details?.error_code;
  return typeof code === 'string' ? code : undefined;
}

function toModelError(err: unknown): ModelError {
  return new ModelError(anthropicReason(err), err instanceof APIError && typeof err.status === 'number' ? err.status : null);
}

/** Непрозрачные данные рассуждения Anthropic: подпись обычного или содержимое скрытого рассуждения. */
type AnthropicOpaque = { readonly kind: 'thinking'; readonly signature: string } | { readonly kind: 'redacted'; readonly data: string };

function readOpaque(data: string): AnthropicOpaque | null {
  try {
    const v = JSON.parse(data) as Partial<Record<string, unknown>>;
    if (v['kind'] === 'thinking' && typeof v['signature'] === 'string') return { kind: 'thinking', signature: v['signature'] };
    if (v['kind'] === 'redacted' && typeof v['data'] === 'string') return { kind: 'redacted', data: v['data'] };
  } catch {
    // не наш формат — часть пропускается
  }
  return null;
}

function agentBlocks(parts: readonly Part[]): ContentBlockParam[] {
  const out: ContentBlockParam[] = [];
  for (const p of parts) {
    if (p.type === 'text' && p.text !== '') out.push({ type: 'text', text: p.text });
    else if (p.type === 'tool-call') out.push({ type: 'tool_use', id: p.id, name: p.name, input: p.args });
    else if (p.type === 'reasoning' && p.opaque?.provider === 'anthropic') {
      const o = readOpaque(p.opaque.data);
      if (o?.kind === 'thinking') out.push({ type: 'thinking', thinking: p.text, signature: o.signature });
      else if (o?.kind === 'redacted') out.push({ type: 'redacted_thinking', data: o.data });
    }
  }
  return out;
}

/** Файл содержимым (5.4): картинка — блок image, PDF — document. */
function fileBlock(p: FilePart): ContentBlockParam {
  const data = base64(p.data);
  return isImageMime(p.mime)
    ? { type: 'image', source: { type: 'base64', media_type: p.mime, data } }
    : { type: 'document', source: { type: 'base64', media_type: p.mime, data } };
}

function personBlocks(parts: readonly Part[]): ContentBlockParam[] {
  const out: ContentBlockParam[] = [];
  for (const p of parts) {
    if (p.type === 'text' && p.text !== '') out.push({ type: 'text', text: p.text });
    else if (p.type === 'file') out.push(fileBlock(p));
    else if (p.type === 'tool-result') {
      out.push({
        type: 'tool_result',
        tool_use_id: p.callId,
        is_error: p.isError,
        content: p.parts.filter((t) => t.text !== '').map((t) => ({ type: 'text' as const, text: t.text })),
      });
    }
  }
  return out;
}

/** История Системы → запрос Anthropic: указания — в system, человек и результаты инструментов — user, модель — assistant. */
export function toAnthropicMessages(messages: readonly ModelMessage[]): { system: string | undefined; messages: MessageParam[] } {
  const system: string[] = [];
  const out: MessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      for (const p of m.parts) if (p.type === 'text' && p.text !== '') system.push(p.text);
      continue;
    }
    const role = m.role === 'agent' ? 'assistant' : 'user';
    const content = m.role === 'agent' ? agentBlocks(m.parts) : personBlocks(m.parts);
    if (content.length === 0) continue;
    // Подряд два сообщения одной роли (человек и результаты инструментов) — одно сообщение API.
    const last = out[out.length - 1];
    if (last && last.role === role && Array.isArray(last.content)) last.content.push(...content);
    else out.push({ role, content });
  }
  return { system: system.length > 0 ? system.join('\n\n') : undefined, messages: out };
}

/**
 * Метка кэша (3.12, #221 решение 7926519272, п. 4): cache_control ephemeral на последнем блоке последнего сообщения —
 * поставщик кэширует весь префикс (system и историю) на 5 минут. Подсказка короче минимума модели не кэшируется, ошибки
 * нет. Хвост volatile (3.24) — последние skip блоков: они в следующем запросе не повторятся, метка встаёт перед ними.
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 */
export function markCache(messages: MessageParam[], skip = 0): void {
  const last = messages[messages.length - 1];
  if (!last) return;
  if (typeof last.content === 'string') {
    last.content = [{ type: 'text', text: last.content, cache_control: { type: 'ephemeral' } }];
    return;
  }
  const block = last.content[last.content.length - 1 - skip];
  if (!block) return;
  // У блоков рассуждения метки нет в API; здесь последний блок — всегда сообщение человека или результат инструмента.
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return;
  (block as { cache_control?: { type: 'ephemeral' } }).cache_control = { type: 'ephemeral' };
}

/** Блоков volatile в конце последнего сообщения (3.24). */
function volatileTail(messages: readonly ModelMessage[]): number {
  const parts = messages[messages.length - 1]?.parts ?? [];
  let n = 0;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i] as Part;
    if (p.type !== 'text' || p.volatile !== true) break;
    if (p.text !== '') n += 1;
  }
  return n;
}

/** Причины остановки; model_context_window_exceeded есть в документации, но ещё не в типах SDK. */
function finishOf(reason: StopReason | 'model_context_window_exceeded' | null): FinishReason {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'end';
  if (reason === 'tool_use') return 'tool-calls';
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max-units';
  if (reason === 'refusal') return 'filter';
  return 'other';
}

type Block =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string; signature: string }
  | { kind: 'redacted'; data: string }
  | { kind: 'tool'; id: string; name: string; json: string };

function blockPart(b: Block): Part | null {
  switch (b.kind) {
    case 'text':
      return b.text === '' ? null : { type: 'text', text: b.text };
    case 'thinking':
      return { type: 'reasoning', text: b.text, opaque: { provider: 'anthropic', data: JSON.stringify({ kind: 'thinking', signature: b.signature }) } };
    case 'redacted':
      return { type: 'reasoning', text: '', opaque: { provider: 'anthropic', data: JSON.stringify({ kind: 'redacted', data: b.data }) } };
    case 'tool':
      return { type: 'tool-call', id: b.id, name: b.name, args: parseArgs(b.json) };
  }
}

export function createAnthropicAdapter(key: string, options: AdapterOptions = {}): ModelAdapter {
  const client = new Anthropic({
    apiKey: key,
    authToken: null,
    baseURL: ANTHROPIC_BASE_URL,
    maxRetries: 0,
    timeout: options.timeoutMs ?? 15_000,
    logLevel: 'off',
    // Переадресацию не выполняем: ключ уходит только по адресу подключения.
    fetchOptions: { redirect: 'error' },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const streamTimeout = options.streamTimeoutMs ?? 600_000;

  async function listModels(limitPages: number): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    try {
      let page = await client.models.list({ limit: 1000 });
      for (let n = 1; ; n += 1) {
        for (const m of page.data) out.push({ id: m.id, name: m.display_name || m.id });
        if (n >= limitPages || !page.hasNextPage()) break;
        page = await page.getNextPage();
      }
    } catch (err) {
      throw toModelError(err);
    }
    return out;
  }

  return {
    provider: 'anthropic',

    async check() {
      // Самый лёгкий запрос под ключом: одна модель из списка. Ничего не тратит.
      try {
        await client.models.list({ limit: 1 });
      } catch (err) {
        throw toModelError(err);
      }
    },

    async listModels() {
      return listModels(MAX_MODEL_PAGES);
    },

    async *stream(request: ModelRequest): AsyncGenerator<StreamEvent> {
      const { system, messages } = toAnthropicMessages(request.messages);
      if (request.cache === true) markCache(messages, volatileTail(request.messages));
      const tools: Tool[] | undefined = request.tools?.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: { type: 'object', ...t.inputSchema } as Tool['input_schema'],
      }));
      const blocks = new Map<number, Block>();
      let inputUnits = 0;
      let outputUnits = 0;
      let extra: Record<string, unknown> | null = null;
      let stop: StopReason | null = null;
      let ended = false;
      const usage = (): Usage => ({ inputUnits, outputUnits, extra });
      const parts = (): Part[] =>
        [...blocks.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, b]) => {
            try {
              return blockPart(b);
            } catch {
              return null; // при остановке недописанные аргументы вызова отбрасываются
            }
          })
          .filter((p): p is Part => p !== null);
      const aborted = (): boolean => request.signal?.aborted === true;

      let events: AsyncIterable<RawMessageStreamEvent>;
      try {
        events = await client.messages.create(
          {
            model: request.model,
            max_tokens: request.maxOutputUnits ?? DEFAULT_MAX_OUTPUT,
            messages,
            ...(system !== undefined ? { system } : {}),
            ...(tools && tools.length > 0 ? { tools } : {}),
            stream: true,
          },
          { timeout: streamTimeout, ...(request.signal ? { signal: request.signal } : {}) },
        );
      } catch (err) {
        if (aborted() || err instanceof APIUserAbortError) {
          yield { type: 'stopped', parts: [], usage: usage() };
          return;
        }
        throw toModelError(err);
      }

      try {
        for await (const ev of events) {
          switch (ev.type) {
            case 'message_start': {
              const u = ev.message.usage;
              inputUnits = u.input_tokens;
              outputUnits = u.output_tokens;
              const e: Record<string, unknown> = {};
              if (u.cache_creation_input_tokens != null) e['cache_creation_input_tokens'] = u.cache_creation_input_tokens;
              if (u.cache_read_input_tokens != null) e['cache_read_input_tokens'] = u.cache_read_input_tokens;
              extra = Object.keys(e).length > 0 ? e : null;
              break;
            }
            case 'content_block_start': {
              const b = ev.content_block;
              if (b.type === 'text') blocks.set(ev.index, { kind: 'text', text: b.text });
              else if (b.type === 'thinking') blocks.set(ev.index, { kind: 'thinking', text: b.thinking ?? '', signature: b.signature ?? '' });
              else if (b.type === 'redacted_thinking') blocks.set(ev.index, { kind: 'redacted', data: b.data });
              else if (b.type === 'tool_use') blocks.set(ev.index, { kind: 'tool', id: b.id, name: b.name, json: '' });
              break;
            }
            case 'content_block_delta': {
              const b = blocks.get(ev.index);
              const d = ev.delta;
              if (d.type === 'text_delta' && b?.kind === 'text') {
                b.text += d.text;
                yield { type: 'text-delta', text: d.text };
              } else if (d.type === 'thinking_delta' && b?.kind === 'thinking') {
                b.text += d.thinking;
                yield { type: 'reasoning-delta', text: d.thinking };
              } else if (d.type === 'signature_delta' && b?.kind === 'thinking') {
                b.signature += d.signature;
              } else if (d.type === 'input_json_delta' && b?.kind === 'tool') {
                b.json += d.partial_json;
              }
              break;
            }
            case 'content_block_stop': {
              const b = blocks.get(ev.index);
              if (b?.kind === 'tool') {
                const part = blockPart(b) as ToolCallPart;
                yield { type: 'tool-call', part };
              }
              break;
            }
            case 'message_delta': {
              stop = ev.delta.stop_reason;
              outputUnits = ev.usage.output_tokens;
              if (ev.usage.input_tokens != null) inputUnits = ev.usage.input_tokens;
              break;
            }
            case 'message_stop':
              ended = true;
              break;
          }
        }
      } catch (err) {
        if (aborted() || err instanceof APIUserAbortError) {
          yield { type: 'stopped', parts: parts(), usage: usage() };
          return;
        }
        if (err instanceof ModelError) throw err;
        throw toModelError(err);
      }
      if (aborted()) {
        yield { type: 'stopped', parts: parts(), usage: usage() };
        return;
      }
      // Поток закрыт без message_stop — ответ оборван поставщиком, не закончен (договор #206 7914465941, п. 1).
      if (!ended) throw new ModelError('provider-unavailable');
      yield { type: 'done', parts: parts(), usage: usage(), finish: finishOf(stop) };
    },
  };
}
