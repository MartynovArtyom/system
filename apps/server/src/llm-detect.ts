// Чей ключ (карточка 3.31; Т02.45, Т02.46; договор — #298 7963403819, п. 1): поставщик определяется по названному,
// по адресу или по виду ключа. Запросов «на пробу» нет: ключ никуда не уходит, пока поставщик не ясен. Не узнали —
// Система спрашивает человека.
import type { LlmPrice, LlmProvider } from '@system/db';
import type { ModelInfo } from '@system/models';

/** Поставщики, говорящие на языке OpenAI: в базе — openai-compatible с этим адресом. */
const COMPATIBLE = {
  openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  groq: { name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1' },
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com' },
  mistral: { name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1' },
} as const;
type CompatibleId = keyof typeof COMPATIBLE;

const NATIVE_NAMES = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google Gemini' } as const;
type NativeId = keyof typeof NATIVE_NAMES;

/** Подсказка к вопросу «чей ключ»; «другой» (provider: other, нужен адрес) экран добавляет сам. */
export const KNOWN_PROVIDERS: readonly { readonly id: string; readonly name: string }[] = [
  ...Object.entries(NATIVE_NAMES).map(([id, name]) => ({ id, name })),
  ...Object.entries(COMPATIBLE).map(([id, p]) => ({ id, name: p.name })),
];

/** Точные имена хостов, где у поставщика свой формат обращения. */
const NATIVE_HOSTS: Readonly<Record<string, NativeId>> = {
  'api.anthropic.com': 'anthropic',
  'api.openai.com': 'openai',
  'generativelanguage.googleapis.com': 'google',
};

/**
 * Виды ключей; не пересекаются. Просто «sk-…» без метки OpenAI здесь нет намеренно: так выглядят и ключи DeepSeek,
 * и старые ключи OpenAI, а чужой секрет не отправляется наугад.
 */
const KEY_KINDS: readonly (readonly [RegExp, NativeId | CompatibleId])[] = [
  [/^sk-ant-/, 'anthropic'],
  [/^sk-or-v1-/, 'openrouter'],
  [/^sk-(?:proj|svcacct)-/, 'openai'],
  [/^sk-.*T3BlbkFJ/, 'openai'],
  [/^(?:AIza|AQ\.)/, 'google'],
  [/^gsk_/, 'groq'],
];

export interface Destination {
  readonly provider: LlmProvider;
  /** Адрес для openai-compatible; у остальных — null. */
  readonly baseUrl: string | null;
  /** Адрес из списка Системы, а не от человека: проверять его при сохранении незачем. */
  readonly known: boolean;
  /** Имя подключения, если человек своего не дал. */
  readonly label: string;
}

export type Detected =
  | { readonly ok: true; readonly value: Destination }
  | { readonly ok: false; readonly error: 'bad-provider' | 'bad-url' | 'provider-unknown' | 'address-needed' };

const isNativeId = (v: string): v is NativeId => Object.prototype.hasOwnProperty.call(NATIVE_NAMES, v);
const isCompatibleId = (v: string): v is CompatibleId => Object.prototype.hasOwnProperty.call(COMPATIBLE, v);

const known = (id: NativeId | CompatibleId): Detected =>
  isCompatibleId(id)
    ? { ok: true, value: { provider: 'openai-compatible', baseUrl: COMPATIBLE[id].baseUrl, known: true, label: COMPATIBLE[id].name } }
    : { ok: true, value: { provider: id, baseUrl: null, known: true, label: NATIVE_NAMES[id] } };

function parse(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Адрес указан — ключ уходит только туда, на что бы он ни был похож. */
function byAddress(raw: string, named: boolean): Detected {
  const url = parse(raw);
  if (url === null) return { ok: false, error: 'bad-url' };
  const native = NATIVE_HOSTS[url.hostname];
  const plain = url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && url.search === '' && url.hash === '';
  if (!named && native !== undefined && plain) return known(native);
  return { ok: true, value: { provider: 'openai-compatible', baseUrl: raw, known: false, label: url.hostname } };
}

/** Куда подключать: названный поставщик → адрес → вид ключа → вопрос человеку. */
export function detectDestination(input: { readonly provider?: unknown; readonly baseUrl: string | null; readonly key: string | null }): Detected {
  const { provider, baseUrl, key } = input;
  if (provider !== undefined && provider !== null && provider !== 'other') {
    if (typeof provider !== 'string') return { ok: false, error: 'bad-provider' };
    if (provider === 'openai-compatible') return baseUrl === null ? { ok: false, error: 'bad-url' } : byAddress(baseUrl, true);
    if (isCompatibleId(provider)) return baseUrl === null ? known(provider) : byAddress(baseUrl, true);
    if (!isNativeId(provider)) return { ok: false, error: 'bad-provider' };
    return baseUrl === null ? known(provider) : { ok: false, error: 'bad-url' };
  }
  if (baseUrl !== null) return byAddress(baseUrl, false);
  if (provider === 'other') return { ok: false, error: 'address-needed' };
  const kind = key === null ? undefined : KEY_KINDS.find(([re]) => re.test(key));
  return kind ? known(kind[1]) : { ok: false, error: 'provider-unknown' };
}

/** Имя подключения, которого у человека ещё нет: «Anthropic», «Anthropic 2», … */
export function freeName(label: string, taken: readonly string[]): string {
  const base = [...label].slice(0, 90).join('');
  const used = new Set(taken);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

/**
 * Средняя модель (Т02.48; слова владельца 22.12: «ставит средний вариант»): средняя по цене «вход + выход» среди
 * моделей ключа с ценой в таблице цен; из двух средних — дешёвая; среди одинаковых по цене — самая новая по номеру в
 * имени. Цен нет ни у одной — первая в списке поставщика. pricedOnly — только модели с ценой (подключение с лимитом).
 * Выбирать не из чего — null.
 */
export function middleModel(models: readonly ModelInfo[], prices: readonly Pick<LlmPrice, 'model' | 'input' | 'output'>[], pricedOnly = false): string | null {
  const table = new Map(prices.map((p) => [p.model, p.input + p.output]));
  const costOf = (m: ModelInfo): number => table.get(m.id) as number;
  const priced = models.filter((m) => table.has(m.id)).sort((a, b) => costOf(a) - costOf(b));
  const middle = priced[Math.floor((priced.length - 1) / 2)];
  if (middle === undefined) return pricedOnly ? null : (models[0]?.id ?? null);
  return priced
    .filter((m) => costOf(m) === costOf(middle))
    .reduce((a, b) => (a.id.localeCompare(b.id, 'en', { numeric: true }) < 0 ? b : a)).id;
}
