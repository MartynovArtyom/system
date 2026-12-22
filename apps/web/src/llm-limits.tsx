// Карточка 3.20 (#217; Т02.32–Т02.38, Т02.40): лимит трат на подключение во вкладке «Модели», справка цен у лимита,
// вкладка «Цены моделей» в Э84 и причина limit-reached в чате. Сервер — карточка 3.9, договор #214 (7919982824,
// решение 7919994229). Метки data-testid — #217 7923476060, решение 7923488898.
// Суммы на проводе — целые µUSD (лимит и расход) и µUSD за миллион токенов (цены); на экране — доллары.
// Перевод строки в µUSD — разбором на целую и дробную часть, без плавающей точки.
import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ApiError,
  deleteLlmLimit,
  deleteLlmPrice,
  getLlmPrices,
  NotSignedIn,
  putLlmLimit,
  putLlmPrice,
  type ChatLimit,
  type LimitPeriod,
  type LimitScope,
  type LlmConnection,
  type LlmLimit,
  type LlmPrice,
  type LlmPriceInput,
  type LlmProvider,
  type LlmStoreState,
} from './api';
import { useApp } from './app-context';
import { LOGIN_PATH } from './auth/screens';
import type { Key, Lang } from './i18n';
import { Link } from './layout';
import { replace } from './router';

export const PRICES_PATH = '/system/services/prices';
const MICRO = 1_000_000;

/** «5», «5.5», «$5.25» → µUSD; больше maxDecimals знаков после точки, ноль или мусор — null. */
export function parseDollars(raw: string, maxDecimals: number): number | null {
  const m = /^\$?\s*(\d{1,9})(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > maxDecimals) return null;
  return Number(m[1]) * MICRO + Number(frac.padEnd(6, '0'));
}

/** Целое число токенов (порог длинного запроса). */
export function parseCount(raw: string): number | null {
  const t = raw.trim();
  return /^\d{1,12}$/.test(t) ? Number(t) : null;
}

/** µUSD → «$1.23» (до цента, округление). */
export function usd(micro: number): string {
  const cents = Math.round(micro / 10_000);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/** µUSD → доллары с нужными знаками (до шести), без хвостовых нулей: 3000000 → «3», 75000 → «0.075». */
export function dollarsText(micro: number): string {
  const whole = Math.floor(micro / MICRO);
  const frac = String(micro % MICRO)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

export const perMillion = (micro: number | null): string | null => (micro === null ? null : `$${dollarsText(micro)}`);

export function dateTime(iso: string, lang: Lang): string {
  return new Date(iso).toLocaleString(lang === 'uk' ? 'uk-UA' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
}

function signedOut(err: unknown): boolean {
  if (!(err instanceof NotSignedIn)) return false;
  replace(LOGIN_PATH);
  return true;
}

// ---- Лимит у подключения ----

/** Причины отказа на лимит (#217 7923476060 п. 1). */
export const LIMIT_ERRORS = ['bad-request', 'no-price', 'not-found', 'personal-closed', 'not-created', 'keys-unavailable', 'too-many', 'failed'] as const;
export type LimitError = (typeof LIMIT_ERRORS)[number];
export function limitError(err: unknown): LimitError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 409 && (err.code === 'no-price' || err.code === 'not-created')) return err.code;
  if (err.status === 404) return 'not-found';
  if (err.status === 400) return 'bad-request';
  if (err.status === 423) return 'personal-closed';
  if (err.status === 503 && err.code === 'keys-unavailable') return 'keys-unavailable';
  if (err.status === 429) return 'too-many';
  return 'failed';
}

const periodKey = (p: LimitPeriod): Key => (p === 'day' ? 'llmLimitPerDay' : 'llmLimitPerMonth');

/** Метки одного места с лимитом: подключение (3.20) или человек на выданном (3.21, #224 7926599136 п. 1). */
export interface LimitIds {
  line: string;
  edit: string;
  clear: string;
  form: string;
  amount: string;
  period: string;
  hint: string;
  error: string;
  save: string;
  cancel: string;
}
export const CONNECTION_LIMIT_IDS: LimitIds = {
  line: 'llm-connection-limit',
  edit: 'llm-connection-limit-edit',
  clear: 'llm-connection-limit-clear',
  form: 'llm-limit-form',
  amount: 'llm-limit-amount',
  period: 'llm-limit-period',
  hint: 'llm-limit-hint',
  error: 'llm-limit-error',
  save: 'llm-limit-save',
  cancel: 'llm-limit-cancel',
};
export const SHARE_LIMIT_IDS: LimitIds = {
  line: 'llm-share-limit',
  edit: 'llm-share-limit-edit',
  clear: 'llm-share-limit-clear',
  form: 'llm-share-limit-form',
  amount: 'llm-share-limit-amount',
  period: 'llm-share-limit-period',
  hint: 'llm-share-limit-hint',
  error: 'llm-share-limit-error',
  save: 'llm-share-limit-save',
  cancel: 'llm-share-limit-cancel',
};

/**
 * Строка лимита: «Лимита нет» или «Потрачено $X из $Y за месяц. Новый период — …». scope (3.21): connection — лимит
 * своего подключения, person — лимит человеку на выданном («Ваш лимит: …» у получателя); у строки выдачи — без scope.
 */
export function LimitLine({ limit, testId = 'llm-connection-limit', scope }: { limit: LlmLimit | null | undefined; testId?: string; scope?: LimitScope }): ReactNode {
  const { tr, lang } = useApp();
  if (!limit) {
    return (
      <p className="hint llm-limit" data-testid={testId} data-state="none" data-scope={scope}>
        {tr('llmLimitNone')}
      </p>
    );
  }
  return (
    <p className={`llm-limit${limit.reached ? ' reached' : ''}`} data-testid={testId} data-state={limit.reached ? 'reached' : 'set'} data-scope={scope}>
      {scope === 'person' && <span>{tr('llmLimitYours')} </span>}
      {limit.reached && <strong>{tr('llmLimitReached')} </strong>}
      {tr('llmLimitSpent')} {usd(limit.spent)} {tr('llmLimitOf')} {usd(limit.amount)} {tr(periodKey(limit.period))}. {tr('llmLimitResets')}{' '}
      {dateTime(limit.resetsAt, lang)} <span className="hint">{tr('llmLimitUtc')}</span>
    </p>
  );
}

type Prices = { state: 'loading' } | { state: 'error' } | { state: 'ready'; list: LlmPrice[] };

/** Свёрнутая справка цен поставщика подключения (вариант п. 5): только чтение, список при открытии формы. */
function LimitPrices({ c, reveal }: { c: LlmConnection; reveal: boolean }): ReactNode {
  const { tr, me } = useApp();
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (reveal && ref.current) ref.current.open = true;
  }, [reveal]);
  const [prices, setPrices] = useState<Prices>({ state: 'loading' });
  useEffect(() => {
    let alive = true;
    getLlmPrices()
      .then((list) => alive && setPrices({ state: 'ready', list }))
      .catch((err: unknown) => alive && !signedOut(err) && setPrices({ state: 'error' }));
    return () => {
      alive = false;
    };
  }, []);
  const rows = prices.state === 'ready' ? prices.list.filter((p) => p.provider === c.provider) : [];
  const defaultPriced = c.defaultModel !== null && rows.some((p) => p.model === c.defaultModel);
  return (
    <details ref={ref} className="llm-limit-prices" data-testid="llm-limit-prices">
      <summary>{tr('llmLimitPricesTitle')}</summary>
      {prices.state === 'loading' && <p className="status">{tr('loading')}</p>}
      {prices.state === 'error' && <p className="save-error">{tr('loadError')}</p>}
      {prices.state === 'ready' && c.provider === 'openai-compatible' && rows.length === 0 && <p className="hint">{tr('llmLimitPricesCompatible')}</p>}
      {prices.state === 'ready' && rows.length > 0 && (
        <ul className="list price-mini">
          {rows.map((p) => (
            <li key={p.model} data-testid="llm-limit-price" data-model={p.model} data-default={p.model === c.defaultModel ? 'true' : undefined}>
              <strong>{p.model}</strong>
              {p.model === c.defaultModel && <span className="llm-role main">{tr('llmLimitPriceDefault')}</span>}
              <span>
                {tr('llmPriceInput')} {perMillion(p.input)}
              </span>
              <span>
                {tr('llmPriceOutput')} {perMillion(p.output)}
              </span>
              {p.cachedInput !== null && (
                <span>
                  {tr('llmPriceCachedInput')} {perMillion(p.cachedInput)}
                </span>
              )}
              {p.tierThreshold !== null && (
                <span>
                  {tr('llmPriceTierThreshold')} {p.tierThreshold}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {prices.state === 'ready' && c.defaultModel !== null && !defaultPriced && (
        <p className="hint" data-testid="llm-limit-price-missing" data-model={c.defaultModel}>
          {c.defaultModel}: {tr('llmLimitPriceNone')}
        </p>
      )}
      {me.canOpenSystem && (
        <Link to={PRICES_PATH} testId="llm-limit-prices-link">
          {tr('llmLimitPricesLink')}
        </Link>
      )}
    </details>
  );
}

type ListResult = { store: LlmStoreState; connections: LlmConnection[] };

/** Действия лимита строки: поставить или изменить (форма на месте), снять. Список — из ответа сервера целиком. */
export function LimitControls({ c, onList }: { c: LlmConnection; onList: (r: ListResult) => void }): ReactNode {
  // Выданное другим (3.21): свой лимит человека — только чтение и только если поставлен; меняет владелец.
  if (c.shared) {
    return c.limit ? (
      <div className="llm-limit-block">
        <LimitLine limit={c.limit} scope="person" />
      </div>
    ) : null;
  }
  return (
    <LimitEditor
      c={c}
      limit={c.limit ?? null}
      ids={CONNECTION_LIMIT_IDS}
      scope="connection"
      onSave={async (micro, period) => onList(await putLlmLimit(c.id, micro, period))}
      onClear={async () => onList(await deleteLlmLimit(c.id))}
    />
  );
}

/** Лимит с формой на месте: общий для подключения (3.20) и для человека на выданном (3.21). */
export function LimitEditor({
  c,
  limit,
  ids,
  scope,
  onSave,
  onClear,
}: {
  c: LlmConnection;
  limit: LlmLimit | null;
  ids: LimitIds;
  scope?: LimitScope;
  onSave: (micro: number, period: LimitPeriod) => Promise<void>;
  onClear: () => Promise<void>;
}): ReactNode {
  const { tr } = useApp();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [period, setPeriod] = useState<LimitPeriod>('month');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ error: LimitError; field?: string } | null>(null);

  const start = (): void => {
    setAmount(limit ? dollarsText(limit.amount) : '');
    setPeriod(limit?.period ?? 'month');
    setError(null);
    setOpen(true);
  };

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const micro = parseDollars(amount, 2);
    if (micro === null || micro < 1) {
      setError({ error: 'bad-request', field: 'amount' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave(micro, period);
      setOpen(false);
    } catch (err) {
      if (signedOut(err)) return;
      setError({ error: limitError(err), ...(err instanceof ApiError && err.field ? { field: err.field } : {}) });
    } finally {
      setBusy(false);
    }
  };

  const clear = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await onClear();
      setOpen(false);
    } catch (err) {
      if (signedOut(err)) return;
      setError({ error: limitError(err) });
    } finally {
      setBusy(false);
    }
  };

  const errorLine = error && (
    <div role="alert" className="save-error" data-testid={ids.error} data-error={error.error} data-field={error.field}>
      <p>{tr(`llmLimitError_${error.error}`)}</p>
    </div>
  );

  return (
    <div className="llm-limit-block">
      <LimitLine limit={limit} testId={ids.line} {...(scope ? { scope } : {})} />
      {open ? (
        <form className="form llm-limit-form" data-testid={ids.form} noValidate onSubmit={(e) => void save(e)}>
          <label className="field">
            {tr('llmLimitAmount')}
            <input data-testid={ids.amount} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="field">
            {tr('llmLimitPeriod')}
            <select data-testid={ids.period} value={period} onChange={(e) => setPeriod(e.target.value === 'day' ? 'day' : 'month')}>
              <option value="month">{tr('llmLimitMonth')}</option>
              <option value="day">{tr('llmLimitDay')}</option>
            </select>
          </label>
          <p className="hint" data-testid={ids.hint}>
            {tr('llmLimitHint')}
          </p>
          {/* Отказ «нет цены» раскрывает справку: Мастеру ссылка на правку цен сразу видна (#217 7923476060 п. 1). */}
          <LimitPrices c={c} reveal={error?.error === 'no-price'} />
          {errorLine}
          <div className="actions">
            <button type="submit" data-testid={ids.save} disabled={busy}>
              {tr('llmLimitSave')}
            </button>
            <button type="button" data-testid={ids.cancel} disabled={busy} onClick={() => setOpen(false)}>
              {tr('llmLimitCancel')}
            </button>
          </div>
        </form>
      ) : (
        <>
          {errorLine}
          <div className="actions">
            <button type="button" data-testid={ids.edit} disabled={busy} onClick={start}>
              {tr(limit ? 'llmLimitChange' : 'llmLimitSet')}
            </button>
            {limit && (
              <button type="button" data-testid={ids.clear} disabled={busy} onClick={() => void clear()}>
                {tr('llmLimitClear')}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ---- Вкладка «Цены моделей» (Э84) ----

const PROVIDERS: LlmProvider[] = ['anthropic', 'openai', 'google', 'openai-compatible'];
type PriceField = Exclude<keyof LlmPriceInput, 'provider' | 'model'>;
const FIELD_ORDER: readonly PriceField[] = ['input', 'output', 'cachedInput', 'cacheWrite', 'tierThreshold', 'tierInput', 'tierOutput', 'tierCachedInput', 'tierCacheWrite'];
const FIELD_TESTID: Record<PriceField, string> = {
  input: 'llm-price-input',
  output: 'llm-price-output',
  cachedInput: 'llm-price-cached-input',
  cacheWrite: 'llm-price-cache-write',
  tierThreshold: 'llm-price-tier-threshold',
  tierInput: 'llm-price-tier-input',
  tierOutput: 'llm-price-tier-output',
  tierCachedInput: 'llm-price-tier-cached-input',
  tierCacheWrite: 'llm-price-tier-cache-write',
};
const FIELD_LABEL: Record<PriceField, Key> = {
  input: 'llmPriceInput',
  output: 'llmPriceOutput',
  cachedInput: 'llmPriceCachedInput',
  cacheWrite: 'llmPriceCacheWrite',
  tierThreshold: 'llmPriceTierThreshold',
  tierInput: 'llmPriceTierInput',
  tierOutput: 'llmPriceTierOutput',
  tierCachedInput: 'llmPriceTierCachedInput',
  tierCacheWrite: 'llmPriceTierCacheWrite',
};

export type PriceDraft = { provider: LlmProvider; model: string } & Record<PriceField, string>;

/** Черновик формы → строка цены или поле с ошибкой (местная проверка; сервер проверяет так же сам). */
export function priceFromDraft(d: PriceDraft): { ok: true; price: LlmPriceInput } | { ok: false; field: string } {
  if (d.model.trim() === '') return { ok: false, field: 'model' };
  const out: Record<PriceField, number | null> = {} as Record<PriceField, number | null>;
  for (const f of FIELD_ORDER) {
    const raw = d[f].trim();
    if (raw === '') {
      if (f === 'input' || f === 'output') return { ok: false, field: f };
      out[f] = null;
      continue;
    }
    const v = f === 'tierThreshold' ? parseCount(raw) : parseDollars(raw, 6);
    if (v === null || (f === 'tierThreshold' && v < 1)) return { ok: false, field: f };
    out[f] = v;
  }
  const tier = out.tierThreshold !== null;
  if (tier !== (out.tierInput !== null)) return { ok: false, field: tier ? 'tierInput' : 'tierThreshold' };
  if (tier !== (out.tierOutput !== null)) return { ok: false, field: tier ? 'tierOutput' : 'tierThreshold' };
  if (!tier && (out.tierCachedInput !== null || out.tierCacheWrite !== null)) return { ok: false, field: 'tierThreshold' };
  return {
    ok: true,
    price: {
      provider: d.provider,
      model: d.model.trim(),
      input: out.input as number,
      output: out.output as number,
      cachedInput: out.cachedInput,
      cacheWrite: out.cacheWrite,
      tierThreshold: out.tierThreshold,
      tierInput: out.tierInput,
      tierOutput: out.tierOutput,
      tierCachedInput: out.tierCachedInput,
      tierCacheWrite: out.tierCacheWrite,
    },
  };
}

const emptyDraft = (): PriceDraft => ({
  provider: 'anthropic',
  model: '',
  input: '',
  output: '',
  cachedInput: '',
  cacheWrite: '',
  tierThreshold: '',
  tierInput: '',
  tierOutput: '',
  tierCachedInput: '',
  tierCacheWrite: '',
});

const draftOf = (p: LlmPrice): PriceDraft => {
  const d = { ...emptyDraft(), provider: p.provider, model: p.model };
  for (const f of FIELD_ORDER) {
    const v = p[f];
    d[f] = v === null ? '' : f === 'tierThreshold' ? String(v) : dollarsText(v);
  }
  return d;
};

export const PRICE_ERRORS = ['bad-request', 'forbidden', 'failed'] as const;
export type PriceError = (typeof PRICE_ERRORS)[number];
export function priceError(err: unknown): PriceError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 400) return 'bad-request';
  if (err.status === 403) return 'forbidden';
  return 'failed';
}

type PriceLoad = { state: 'loading' } | { state: 'error' } | { state: 'ready'; list: LlmPrice[] };
type Editing = { mode: 'add' | 'edit'; draft: PriceDraft } | null;

/** Таблица цен: группы по поставщику, правка на месте одной формой, удаление с подтверждением на месте. */
export function PricesTab(): ReactNode {
  const { tr, lang } = useApp();
  const [load, setLoad] = useState<PriceLoad>({ state: 'loading' });
  const [editing, setEditing] = useState<Editing>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ error: PriceError; field?: string } | null>(null);
  const [deleting, setDeleting] = useState<LlmPrice | null>(null);

  useEffect(() => {
    let alive = true;
    getLlmPrices()
      .then((list) => alive && setLoad({ state: 'ready', list }))
      .catch((err: unknown) => alive && !signedOut(err) && setLoad({ state: 'error' }));
    return () => {
      alive = false;
    };
  }, []);

  const upsert = (p: LlmPrice): void =>
    setLoad((prev) =>
      prev.state === 'ready'
        ? { ...prev, list: [...prev.list.filter((x) => !(x.provider === p.provider && x.model === p.model)), p] }
        : prev,
    );

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!editing) return;
    const r = priceFromDraft(editing.draft);
    if (!r.ok) {
      setError({ error: 'bad-request', field: r.field });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      upsert(await putLlmPrice(r.price));
      setEditing(null);
    } catch (err) {
      if (signedOut(err)) return;
      setError({ error: priceError(err), ...(err instanceof ApiError && err.field ? { field: err.field } : {}) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: LlmPrice): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await deleteLlmPrice(p.provider, p.model);
      setLoad((prev) => (prev.state === 'ready' ? { ...prev, list: prev.list.filter((x) => !(x.provider === p.provider && x.model === p.model)) } : prev));
      setDeleting(null);
    } catch (err) {
      if (signedOut(err)) return;
      setError({ error: priceError(err) });
    } finally {
      setBusy(false);
    }
  };

  const open = (next: Editing): void => {
    setError(null);
    setDeleting(null);
    setEditing(next);
  };

  if (load.state === 'loading') return <p className="status">{tr('loading')}</p>;
  if (load.state === 'error') {
    return (
      <p role="alert" className="save-error" data-testid="llm-prices-error">
        {tr('loadError')}
      </p>
    );
  }

  const set = (f: keyof PriceDraft, v: string): void =>
    setEditing((prev) => (prev ? { ...prev, draft: { ...prev.draft, [f]: v } as PriceDraft } : prev));

  const form = editing && (
    <form className="form llm-price-form" data-testid="llm-price-form" noValidate onSubmit={(e) => void save(e)}>
      <label className="field">
        {tr('llmPriceProvider')}
        <select
          data-testid="llm-price-provider"
          value={editing.draft.provider}
          disabled={editing.mode === 'edit'}
          onChange={(e) => set('provider', e.target.value)}
        >
          {PROVIDERS.map((p) => (
            <option key={p} value={p}>
              {tr(`llmProvider_${p}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        {tr('llmPriceModel')}
        <input data-testid="llm-price-model" value={editing.draft.model} readOnly={editing.mode === 'edit'} onChange={(e) => set('model', e.target.value)} />
      </label>
      <p className="hint">{tr('llmPriceUnitHint')}</p>
      <div className="price-fields">
        {FIELD_ORDER.map((f) => (
          <label className="field" key={f}>
            {tr(FIELD_LABEL[f])}
            <input data-testid={FIELD_TESTID[f]} inputMode={f === 'tierThreshold' ? 'numeric' : 'decimal'} value={editing.draft[f]} onChange={(e) => set(f, e.target.value)} />
          </label>
        ))}
      </div>
      {error && (
        <p role="alert" className="save-error" data-testid="llm-price-error" data-error={error.error} data-field={error.field}>
          {tr(`llmPriceError_${error.error}`)}
        </p>
      )}
      <div className="actions">
        <button type="submit" data-testid="llm-price-save" disabled={busy}>
          {tr('llmPriceSave')}
        </button>
        <button type="button" data-testid="llm-price-cancel" disabled={busy} onClick={() => setEditing(null)}>
          {tr('llmPriceCancel')}
        </button>
      </div>
    </form>
  );

  const list = [...load.list].sort((a, b) => (a.provider === b.provider ? a.model.localeCompare(b.model) : PROVIDERS.indexOf(a.provider) - PROVIDERS.indexOf(b.provider)));
  const cell = (v: number | null): string => perMillion(v) ?? '—';

  return (
    <section className="block llm-prices-block">
      <h2>{tr('llmPricesTitle')}</h2>
      <p className="hint">{tr('llmPricesHint')}</p>
      <div className="actions">
        <button type="button" data-testid="llm-price-add" disabled={busy} onClick={() => open({ mode: 'add', draft: emptyDraft() })}>
          {tr('llmPriceAdd')}
        </button>
      </div>
      {editing?.mode === 'add' && form}
      {!editing && error && (
        <p role="alert" className="save-error" data-testid="llm-price-error" data-error={error.error}>
          {tr(`llmPriceError_${error.error}`)}
        </p>
      )}
      {list.length === 0 ? (
        <p className="empty" data-testid="llm-prices-empty">
          {tr('llmPricesEmpty')}
        </p>
      ) : (
        <div className="table-wrap">
          <table className="llm-prices" data-testid="llm-prices">
            <thead>
              <tr>
                <th>{tr('llmPriceProvider')}</th>
                <th>{tr('llmPriceModel')}</th>
                <th>{tr('llmPriceInput')}</th>
                <th>{tr('llmPriceOutput')}</th>
                <th>{tr('llmPriceCachedInput')}</th>
                <th>{tr('llmPriceCacheWrite')}</th>
                <th>{tr('llmPriceTierThreshold')}</th>
                <th>{tr('llmPriceTier')}</th>
                <th>{tr('llmPriceUpdated')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((p) => {
                const key = `${p.provider}/${p.model}`;
                const isEdit = editing?.mode === 'edit' && editing.draft.provider === p.provider && editing.draft.model === p.model;
                const deleteAsk = deleting === p;
                return (
                  <Fragment key={key}>
                    <tr data-testid="llm-price" data-provider={p.provider} data-model={p.model}>
                      <td data-label={tr('llmPriceProvider')}>{tr(`llmProvider_${p.provider}`)}</td>
                      <td data-label={tr('llmPriceModel')}>
                        <strong>{p.model}</strong>
                      </td>
                      <td data-label={tr('llmPriceInput')}>{cell(p.input)}</td>
                      <td data-label={tr('llmPriceOutput')}>{cell(p.output)}</td>
                      <td data-label={tr('llmPriceCachedInput')}>{p.cachedInput === null ? tr('llmPriceAsInput') : cell(p.cachedInput)}</td>
                      <td data-label={tr('llmPriceCacheWrite')}>{p.cacheWrite === null ? tr('llmPriceAsInput') : cell(p.cacheWrite)}</td>
                      <td data-label={tr('llmPriceTierThreshold')}>{p.tierThreshold ?? '—'}</td>
                      <td data-label={tr('llmPriceTier')}>{p.tierThreshold === null ? '—' : `${cell(p.tierInput)} / ${cell(p.tierOutput)}`}</td>
                      <td data-label={tr('llmPriceUpdated')}>{dateTime(p.updatedAt, lang)}</td>
                      <td>
                        {deleteAsk ? (
                          <div className="inline-confirm" role="group">
                            <p className="hint">{tr('llmPriceDeleteWarn')}</p>
                            <div className="actions">
                              <button type="button" className="danger" data-testid="llm-price-delete-confirm" disabled={busy} onClick={() => void remove(p)}>
                                {tr('llmPriceDeleteConfirm')}
                              </button>
                              <button type="button" data-testid="llm-price-delete-cancel" disabled={busy} onClick={() => setDeleting(null)}>
                                {tr('llmPriceCancel')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="actions">
                            <button type="button" data-testid="llm-price-edit" disabled={busy || isEdit} onClick={() => open({ mode: 'edit', draft: draftOf(p) })}>
                              {tr('llmPriceEdit')}
                            </button>
                            <button
                              type="button"
                              data-testid="llm-price-delete"
                              disabled={busy}
                              onClick={() => {
                                setEditing(null);
                                setError(null);
                                setDeleting(p);
                              }}
                            >
                              {tr('llmPriceDelete')}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                    {isEdit && (
                      <tr className="price-edit-row">
                        <td colSpan={10}>{form}</td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ---- Чат: лимит исчерпан ----

/**
 * «Лимит $5.00 за месяц исчерпан: потрачено $5.12. Новый период — …»; в истории — «сейчас потрачено» (7923488898).
 * 3.21 (#224 7926599136 п. 3): scope person — «Ваш лимит на этом подключении: …»; общий лимит владельца у получателя
 * приходит без сумм — «Общий лимит подключения исчерпан. Новый период — …».
 */
export function ChatLimitLine({ limit, history }: { limit: ChatLimit; history: boolean }): ReactNode {
  const { tr, lang } = useApp();
  const scope: LimitScope = limit.scope ?? 'connection';
  const resets = (
    <>
      {tr('llmLimitResets')} {dateTime(limit.resetsAt, lang)} <span>{tr('llmLimitUtc')}</span>
    </>
  );
  if (limit.amount === null || limit.spent === null) {
    return (
      <p className="hint chat-limit" data-testid="chat-message-limit" data-scope={scope} data-history={history ? 'true' : undefined}>
        {tr('chatLimitCommon')} {resets}
      </p>
    );
  }
  return (
    <p className="hint chat-limit" data-testid="chat-message-limit" data-scope={scope} data-history={history ? 'true' : undefined}>
      {tr(scope === 'person' ? 'chatLimitPerson' : 'chatLimitOf')} {usd(limit.amount)} {tr(periodKey(limit.period))} {tr('chatLimitUsed')}{' '}
      {tr(history ? 'chatLimitSpentNow' : 'chatLimitSpent')} {usd(limit.spent)}. {resets}
    </p>
  );
}
