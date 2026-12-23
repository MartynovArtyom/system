// Адаптер Google (Gemini API) — свой тонкий клиент на fetch к REST поставщика, без SDK (решение в #194: у SDK есть
// зависимость, владельца которой проверить нельзя). Ключ — только в заголовке x-goog-api-key, адрес — постоянный,
// ни то ни другое не берётся из переменных окружения. Переадресация не выполняется, повторов нет.
import { randomUUID } from 'node:crypto';
import { base64 } from './attachments.js';
import { ModelError, reasonByStatus, type ModelErrorReason } from './errors.js';
import type {
  AdapterOptions,
  FinishReason,
  ModelAdapter,
  ModelInfo,
  ModelMessage,
  ModelRequest,
  Part,
  ReasoningPart,
  StreamEvent,
  ToolCallPart,
  Usage,
} from './types.js';

export const GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MAX_OUTPUT = 8192;
/** Страниц списка моделей не больше — защита от бесконечного списка. */
const MAX_PAGES = 20;
/** id вызова, который придумала Система (поставщик id не дал): поставщику обратно не отправляется. */
const OWN_ID = 'gsys-';

// ── Вид REST Gemini API (только нужные поля) ────────────────────────────────────────────────────────────────────

interface GPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

interface GContent {
  role: 'user' | 'model';
  parts: GPart[];
}

interface GChunk {
  candidates?: { content?: { parts?: GPart[] }; finishReason?: string }[];
  usageMetadata?: Record<string, unknown>;
  promptFeedback?: { blockReason?: string };
  error?: unknown;
}

/** Непрозрачные данные Google в части reasoning: размышление, подпись к следующему вызову или подпись сама по себе. */
type Opaque =
  | { readonly kind: 'thought'; readonly signature?: string }
  | { readonly kind: 'call-signature'; readonly signature: string }
  | { readonly kind: 'signature'; readonly signature: string };

function readOpaque(p: ReasoningPart): Opaque | null {
  if (p.opaque?.provider !== 'google') return null;
  try {
    const v = JSON.parse(p.opaque.data) as Partial<Opaque> & { signature?: unknown };
    if (v.kind === 'thought') return typeof v.signature === 'string' ? { kind: 'thought', signature: v.signature } : { kind: 'thought' };
    if ((v.kind === 'call-signature' || v.kind === 'signature') && typeof v.signature === 'string') return { kind: v.kind, signature: v.signature };
  } catch {
    // чужие или испорченные данные пропускаются
  }
  return null;
}

function opaquePart(text: string, data: Opaque): ReasoningPart {
  return { type: 'reasoning', text, opaque: { provider: 'google', data: JSON.stringify(data) } };
}

// ── Разбор отказов ───────────────────────────────────────────────────────────────────────────────────────────────

/** Причина отказа Google по телу ошибки и HTTP-коду. Текст поставщика не читается. */
export function googleReason(status: number | undefined, body: unknown): ModelErrorReason {
  const err = (body as { error?: { details?: unknown } } | null)?.error;
  const details = Array.isArray(err?.details) ? (err.details as { reason?: unknown }[]) : [];
  const reasons = details.map((d) => d?.reason).filter((r): r is string => typeof r === 'string');
  if (reasons.includes('API_KEY_INVALID') || reasons.includes('API_KEY_SERVICE_BLOCKED')) return 'bad-key';
  // 402 — пустой предоплаченный счёт (no-funds через reasonByStatus). Пустой счёт бывает и 429 RESOURCE_EXHAUSTED без кода:
  // без чтения текста не отличить, значит rate-limited (#194 7909152402, #206 7914465941). 403 — ключ, бесплатный уровень
  // и долг одним кодом: bad-key.
  return reasonByStatus(status);
}

async function failure(res: Response): Promise<ModelError> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // тело не JSON — решает HTTP-код
  }
  return new ModelError(googleReason(res.status, body), res.status);
}

// ── История Системы → contents ───────────────────────────────────────────────────────────────────────────────────

function textOf(parts: readonly Part[]): string {
  return parts
    .filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

/**
 * История Системы → systemInstruction и contents Gemini: человек и результаты инструментов — user, модель — model.
 * Размышления и подписи Google уходят обратно в той же части, где пришли; рассуждения других поставщиков — нет.
 * Имя функции для результата берётся из вызова в истории (Gemini связывает их по имени).
 */
export function toGoogleContents(messages: readonly ModelMessage[]): { system: string; contents: GContent[] } {
  const names = new Map<string, string>();
  for (const m of messages) for (const p of m.parts) if (p.type === 'tool-call') names.set(p.id, p.name);
  const system: string[] = [];
  const contents: GContent[] = [];
  const push = (role: GContent['role'], parts: GPart[]): void => {
    if (parts.length === 0) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === 'system') {
      const t = textOf(m.parts);
      if (t !== '') system.push(t);
      continue;
    }
    if (m.role === 'agent') {
      const out: GPart[] = [];
      let pending: string | null = null;
      for (const p of m.parts) {
        if (p.type === 'reasoning') {
          const o = readOpaque(p);
          if (!o) continue;
          if (o.kind === 'thought') out.push({ text: p.text, thought: true, ...(o.signature ? { thoughtSignature: o.signature } : {}) });
          else if (o.kind === 'call-signature') pending = o.signature;
          else out.push({ text: '', thoughtSignature: o.signature });
          continue;
        }
        if (p.type === 'text') {
          if (p.text !== '') out.push({ text: p.text });
          continue;
        }
        if (p.type === 'tool-call') {
          out.push({
            functionCall: { ...(p.id.startsWith(OWN_ID) ? {} : { id: p.id }), name: p.name, args: { ...p.args } },
            ...(pending ? { thoughtSignature: pending } : {}),
          });
          pending = null;
        }
      }
      push('model', out);
      continue;
    }
    const out: GPart[] = [];
    for (const p of m.parts) {
      if (p.type === 'tool-result') {
        const text = p.parts.map((x) => x.text).join('');
        out.push({
          functionResponse: {
            ...(p.callId.startsWith(OWN_ID) ? {} : { id: p.callId }),
            name: names.get(p.callId) ?? 'unknown',
            response: p.isError ? { error: text } : { output: text },
          },
        });
      }
    }
    if (m.parts.some((p) => p.type === 'file')) {
      // Файл содержимым (5.4): части по порядку, пометка файла стоит прямо перед ним.
      for (const p of m.parts) {
        if (p.type === 'text' && p.text !== '') out.push({ text: p.text });
        else if (p.type === 'file') out.push({ inlineData: { mimeType: p.mime, data: base64(p.data) } });
      }
    } else {
      const t = textOf(m.parts);
      if (t !== '') out.push({ text: t });
    }
    push('user', out);
  }
  return { system: system.join('\n\n'), contents };
}

/** Остановки фильтром Gemini (https://ai.google.dev/api/generate-content, FinishReason); BLOCKED — своё: отказ на сам запрос. */
const FILTERED: ReadonlySet<string> = new Set([
  'BLOCKED',
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'ESCALATION',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

function finishOf(reason: string, calls: number): FinishReason {
  if (reason === 'MAX_TOKENS' || reason === 'CONTINUATION') return 'max-units';
  if (FILTERED.has(reason)) return 'filter';
  if (reason === 'STOP') return calls > 0 ? 'tool-calls' : 'end';
  return 'other';
}

function usageOf(meta: Record<string, unknown> | undefined, prev: Usage): Usage {
  if (!meta) return prev;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const rest = Object.fromEntries(
    Object.entries(meta).filter(([k]) => k !== 'promptTokenCount' && k !== 'candidatesTokenCount' && k !== 'totalTokenCount'),
  );
  return {
    inputUnits: num(meta['promptTokenCount']),
    outputUnits: num(meta['candidatesTokenCount']),
    extra: Object.keys(rest).length > 0 ? rest : null,
  };
}

/** Строки «data: …» потока SSE по одной. */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let data: string[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    buf += done ? dec.decode() : dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line === '') {
        if (data.length > 0) yield data.join('\n');
        data = [];
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (done) break;
  }
  if (data.length > 0) yield data.join('\n');
}

function signal(own: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return own ? AbortSignal.any([own, t]) : t;
}

export function createGoogleAdapter(key: string, options: AdapterOptions = {}): ModelAdapter {
  const doFetch = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 15_000;
  const streamTimeout = options.streamTimeoutMs ?? 600_000;
  const headers = (json: boolean): Record<string, string> => ({
    'x-goog-api-key': key,
    accept: json ? 'application/json' : 'text/event-stream',
    ...(json ? {} : { 'content-type': 'application/json' }),
  });

  async function call(url: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await doFetch(url, { ...init, redirect: 'error' });
    } catch (err) {
      if (err instanceof ModelError) throw err;
      throw new ModelError('provider-unavailable');
    }
    if (!res.ok) throw await failure(res);
    return res;
  }

  async function page(token: string | null, size: number): Promise<{ models: ModelInfo[]; next: string | null }> {
    const q = new URLSearchParams({ pageSize: String(size) });
    if (token) q.set('pageToken', token);
    const res = await call(`${GOOGLE_BASE_URL}/models?${q.toString()}`, { method: 'GET', headers: headers(true), signal: AbortSignal.timeout(timeout) });
    let body: { models?: { name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown }[]; nextPageToken?: unknown };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new ModelError('provider-unavailable');
    }
    const models: ModelInfo[] = [];
    for (const m of body.models ?? []) {
      if (typeof m.name !== 'string') continue;
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (!methods.includes('generateContent')) continue;
      const id = m.name.replace(/^models\//, '');
      models.push({ id, name: typeof m.displayName === 'string' && m.displayName !== '' ? m.displayName : id });
    }
    return { models, next: typeof body.nextPageToken === 'string' && body.nextPageToken !== '' ? body.nextPageToken : null };
  }

  return {
    provider: 'google',

    async check() {
      // Список моделей одной строкой — запрос под ключом, который ничего не тратит.
      await page(null, 1);
    },

    async listModels() {
      const out: ModelInfo[] = [];
      let token: string | null = null;
      for (let i = 0; i < MAX_PAGES; i++) {
        const p = await page(token, 1000);
        out.push(...p.models);
        token = p.next;
        if (!token) break;
      }
      return out;
    },

    async *stream(request: ModelRequest): AsyncGenerator<StreamEvent> {
      const { system, contents } = toGoogleContents(request.messages);
      const body = {
        contents,
        ...(system !== '' ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(request.tools && request.tools.length > 0
          ? {
              tools: [
                {
                  functionDeclarations: request.tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parametersJsonSchema: { type: 'object', ...t.inputSchema },
                  })),
                },
              ],
            }
          : {}),
        generationConfig: { maxOutputTokens: request.maxOutputUnits ?? DEFAULT_MAX_OUTPUT },
      };
      const aborted = (): boolean => request.signal?.aborted === true;
      const parts: Part[] = [];
      let usage: Usage = { inputUnits: 0, outputUnits: 0, extra: null };
      let finish: string | null = null;
      let calls = 0;
      const addText = (text: string): void => {
        const last = parts[parts.length - 1];
        if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: last.text + text };
        else parts.push({ type: 'text', text });
      };
      const addThought = (text: string, sig: string | undefined): void => {
        const last = parts[parts.length - 1];
        const o = last?.type === 'reasoning' ? readOpaque(last) : null;
        if (last?.type === 'reasoning' && o?.kind === 'thought' && !o.signature) {
          parts[parts.length - 1] = opaquePart(last.text + text, sig ? { kind: 'thought', signature: sig } : { kind: 'thought' });
        } else {
          parts.push(opaquePart(text, sig ? { kind: 'thought', signature: sig } : { kind: 'thought' }));
        }
      };

      let res: Response;
      try {
        const url = `${GOOGLE_BASE_URL}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
        res = await call(url, { method: 'POST', headers: headers(false), body: JSON.stringify(body), signal: signal(request.signal, streamTimeout) });
      } catch (err) {
        if (aborted()) {
          yield { type: 'stopped', parts: [], usage };
          return;
        }
        throw err;
      }
      if (!res.body) throw new ModelError('provider-unavailable');

      try {
        for await (const data of sseData(res.body)) {
          let chunk: GChunk;
          try {
            chunk = JSON.parse(data) as GChunk;
          } catch {
            throw new ModelError('provider-unavailable');
          }
          if (chunk.error !== undefined) {
            const status = (chunk.error as { code?: unknown }).code;
            throw new ModelError(googleReason(typeof status === 'number' ? status : undefined, chunk), null);
          }
          usage = usageOf(chunk.usageMetadata, usage);
          if (chunk.promptFeedback?.blockReason) finish = 'BLOCKED';
          const cand = chunk.candidates?.[0];
          for (const p of cand?.content?.parts ?? []) {
            if (p.functionCall) {
              const id = typeof p.functionCall.id === 'string' && p.functionCall.id !== '' ? p.functionCall.id : `${OWN_ID}${randomUUID()}`;
              const call: ToolCallPart = { type: 'tool-call', id, name: p.functionCall.name ?? '', args: { ...(p.functionCall.args ?? {}) } };
              if (p.thoughtSignature) parts.push(opaquePart('', { kind: 'call-signature', signature: p.thoughtSignature }));
              parts.push(call);
              calls++;
              yield { type: 'tool-call', part: call };
              continue;
            }
            if (p.thought) {
              addThought(p.text ?? '', p.thoughtSignature);
              if (p.text) yield { type: 'reasoning-delta', text: p.text };
              continue;
            }
            if (typeof p.text === 'string' && p.text !== '') {
              addText(p.text);
              yield { type: 'text-delta', text: p.text };
            }
            // Подпись на обычной части (или на пустой текстовой) — отдельно: обратно уйдёт пустой частью с подписью.
            if (p.thoughtSignature) parts.push(opaquePart('', { kind: 'signature', signature: p.thoughtSignature }));
          }
          if (cand?.finishReason) finish = cand.finishReason;
        }
      } catch (err) {
        if (aborted()) {
          yield { type: 'stopped', parts, usage };
          return;
        }
        if (err instanceof ModelError) throw err;
        throw new ModelError('provider-unavailable');
      }
      if (aborted()) {
        yield { type: 'stopped', parts, usage };
        return;
      }
      // Поток закрыт без finishReason (и без блокировки запроса) — ответ оборван поставщиком (договор #206 7914465941, п. 1).
      if (finish === null) throw new ModelError('provider-unavailable');
      yield { type: 'done', parts, usage, finish: finishOf(finish, calls) };
    },
  };
}
