// Э95 «Настройки», вкладка «Модели» (карточка 3.3; Т02.01, Т02.03, Т02.28, Т02.29): свои подключения к моделям
// без чата с агентом. Сервер — карточка 3.2, договор адресов #184 (7904653327, 7904795878, 7904862055).
// Метки data-testid — договор в #185 (7904791672, 7904796095, 7905121606, 7905133700).
// Карточка 3.18 (#203; Т02.21, Т02.30, Т02.31): основная и вторая, поставщик google, публичный «совместимый» у всех.
// Сервер — 3.6 (#194: 7908541601, 7909152402, 7909158070); метки — #203 7913419465, решение 7913428893.
// Карточка 3.20 (#217): лимит трат у строки — llm-limits.tsx.
// Карточка 3.21 (#224 7926599136): блок «Кому дано» у своих — llm-shares.tsx; выданное другим — в том же списке,
// только чтение ключа, модели и лимита человека; право забрали — строка уходит с пояснением llm-connection-gone.
// Карточка 3.32 (#299 7966385383; Т02.45–Т02.48): поставщика узнаёт сервер по ключу или адресу, не узнал — вопрос «чей это
// ключ»; после ключа сервер сам ставит среднюю модель, человек меняет её тут же или вписывает имя.
// Ключ поставщика живёт только в поле формы до отправки: после неё поле пустое, на экране — лишь последние 4 знака.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ApiError,
  autoLlmDefaultModel,
  checkLlmConnection,
  createLlmConnection,
  deleteLlmConnection,
  getLlmConnections,
  getLlmModels,
  NotSignedIn,
  putLlmDefaultModel,
  putLlmRole,
  type KnownProvider,
  type AddedLlmConnection,
  type LlmConnection,
  type LlmModel,
  type LlmRole,
  type LlmStoreState,
} from './api';
import { useApp } from './app-context';
import { LOGIN_PATH } from './auth/screens';
import type { Key } from './i18n';
import { MODEL_NAME_MAX, modelName } from './model-name';
import { Link } from './layout';
import { LimitControls } from './llm-limits';
import { SharesBlock } from './llm-shares';
import { FROM_MODELS } from './models-path';
import { replace } from './router';

/** «Данные» с пометкой, откуда пришли: блок кода покажет обратный переход. */
const DATA_FROM_MODELS = `/system/data?${FROM_MODELS}`;
/** Как часто перечитывать запертое хранилище: первую минуту раз в 3 с, дальше раз в 15 с. */
const STORE_POLL_MS = [3_000, 15_000] as const;
const STORE_POLL_FAST = 20;
const MIN_KEY = 8;

/** Закрытый список причин (договор #184): значение data-error и текст на языке человека. */
export const LLM_ERRORS = [
  'bad-key',
  'no-funds',
  'model-unavailable',
  'rate-limited',
  'provider-unavailable',
  'other',
  'too-many',
  'not-created',
  'personal-closed',
  'keys-unavailable',
  'bad-request',
  'provider-not-supported',
  'forbidden',
  'address-refused',
  'address-unresolved',
  'no-price',
  'provider-unknown',
  'address-needed',
  'failed',
] as const;
export type LlmError = (typeof LLM_ERRORS)[number];
const PROVIDER_REASONS: readonly string[] = ['bad-key', 'no-funds', 'model-unavailable', 'rate-limited', 'provider-unavailable', 'other'];

/** Причина, с которой сохранено подключение без списка моделей (3.31). */
const reasonError = (reason: string): LlmError => (LLM_ERRORS.includes(reason as LlmError) ? (reason as LlmError) : 'failed');

/** Ответ сервера → причина. Всё, чего нет в договоре (сеть, journal-unavailable, 404), — failed. */
export function llmError(err: unknown): LlmError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 502 && (PROVIDER_REASONS.includes(err.code) || err.code === 'address-refused')) return err.code as LlmError;
  if (err.status === 429) return 'too-many';
  if (err.status === 409 && err.code === 'not-created') return 'not-created';
  // Модель без цены на подключении с лимитом (3.9, #214 7919982824 п. 4).
  if (err.status === 409 && err.code === 'no-price') return 'no-price';
  if (err.status === 423) return 'personal-closed';
  if (err.status === 503 && err.code === 'keys-unavailable') return 'keys-unavailable';
  if (err.status === 403) return 'forbidden';
  if (
    err.status === 400 &&
    (err.code === 'bad-request' ||
      err.code === 'provider-not-supported' ||
      err.code === 'address-refused' ||
      err.code === 'address-unresolved' ||
      err.code === 'provider-unknown' ||
      err.code === 'address-needed')
  )
    return err.code;
  return 'failed';
}

/** Причины отказа на смену роли (#203 7913419465): main-required — основную снять нельзя, только назначить другую. */
export const ROLE_ERRORS = ['main-required', 'not-found', 'bad-request', 'not-created', 'personal-closed', 'keys-unavailable', 'too-many', 'failed'] as const;
export type RoleError = (typeof ROLE_ERRORS)[number];
export function roleError(err: unknown): RoleError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 409 && (err.code === 'main-required' || err.code === 'not-created')) return err.code;
  if (err.status === 404) return 'not-found';
  if (err.status === 400) return 'bad-request';
  if (err.status === 423) return 'personal-closed';
  if (err.status === 503 && err.code === 'keys-unavailable') return 'keys-unavailable';
  if (err.status === 429) return 'too-many';
  return 'failed';
}

/** Адрес «совместимого»: http(s) без имени и пароля; без права «Система» — только https (частный адрес сервер отклонит сам). */
function badBaseUrl(raw: string, systemRight: boolean): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return true;
  }
  if (u.username || u.password) return true;
  if (u.protocol === 'https:') return false;
  return !(systemRight && u.protocol === 'http:');
}

/** Поле формы, которое не принято: то, что видно без сервера (пустое, короткий ключ), сервер проверяет так же сам. */
export type AddField = 'key' | 'baseUrl';
export function localAddError(input: { key: string; baseUrl: string }, systemRight = true): AddField | null {
  const address = input.baseUrl.trim() !== '';
  if (address && badBaseUrl(input.baseUrl, systemRight)) return 'baseUrl';
  // Модель по своему адресу может работать без ключа (Т02.45).
  if (input.key === '' && address) return null;
  if (input.key.length < MIN_KEY || /\s/.test(input.key)) return 'key';
  return null;
}

/** Хранилище после отказа на действие: 409 — код ещё не создан, 423 — заперто (#185 7904796095). */
const storeAfter = (e: LlmError): LlmStoreState | null => (e === 'not-created' ? 'absent' : e === 'personal-closed' ? 'closed' : null);

/** Сессия кончилась, пока вкладка открыта: на экран входа. */
function signedOut(err: unknown): boolean {
  if (!(err instanceof NotSignedIn)) return false;
  replace(LOGIN_PATH);
  return true;
}

type Status = { state: 'checking' } | { state: 'ok' } | { state: 'error'; error: LlmError };
/** Список моделей строки: подгружается проверкой ключа или при открытии выбора (#203 7913428893 п. 2). */
type Models = { state: 'loading' } | { state: 'ready'; list: LlmModel[] };
const roleOf = (c: LlmConnection): 'main' | 'secondary' | 'none' => c.role ?? 'none';
type Load = { state: 'loading' } | { state: 'error'; error: LlmError } | { state: 'ready'; store: LlmStoreState; list: LlmConnection[] };

export function LlmConnectionsTab(): ReactNode {
  const { tr } = useApp();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [status, setStatus] = useState<Record<string, Status>>({});
  const [saved, setSaved] = useState<string | null>(null);
  const [modelError, setModelError] = useState<{ id: string; error: LlmError; list?: true } | null>(null);
  const [confirm, setConfirm] = useState<LlmConnection | null>(null);
  const [models, setModels] = useState<Record<string, Models>>({});
  const [roleBusy, setRoleBusy] = useState<string | null>(null);
  const [roleErr, setRoleErr] = useState<{ id: string; error: RoleError } | null>(null);
  const [gone, setGone] = useState<string[]>([]);
  /** Модель поставила Система, человек её ещё не менял. */
  const [auto, setAuto] = useState<string | null>(null);

  /**
   * Новый список с сервера. Выданная строка, которой в нём больше нет, — владелец забрал право: пояснение над списком
   * (#224 7926599136 п. 2).
   */
  const shown = useRef<LlmConnection[]>([]);
  shown.current = load.state === 'ready' ? load.list : [];
  const applyList = useCallback((r: { store: LlmStoreState; connections: LlmConnection[] }) => {
    const lost = shown.current.filter((x) => x.shared && !r.connections.some((y) => y.id === x.id)).map((x) => x.name);
    if (lost.length > 0) setGone((g) => [...g, ...lost.filter((n) => !g.includes(n))]);
    shown.current = r.connections;
    setLoad({ state: 'ready', store: r.store, list: r.connections });
  }, []);

  /** Отказ 403/404 на действии с выданной строкой: перечитать список; строка уйдёт, если право забрали. */
  const recheck = useCallback(async (): Promise<void> => {
    try {
      applyList(await getLlmConnections());
    } catch (err) {
      void signedOut(err);
    }
  }, [applyList]);

  useEffect(() => {
    let alive = true;
    getLlmConnections()
      .then((r) => alive && setLoad({ state: 'ready', store: r.store, list: r.connections }))
      .catch((err: unknown) => alive && !signedOut(err) && setLoad({ state: 'error', error: llmError(err) }));
    return () => {
      alive = false;
    };
  }, []);

  /**
   * Хранилище откроют на другом экране или другой человек: форма появляется сама. Без кода — только при возвращении на
   * вкладку: опрос во время создания чаще заставал бы его на полпути (#296).
   */
  const store = load.state === 'ready' ? load.store : 'open';
  useEffect(() => {
    if (store === 'open') return;
    let alive = true;
    let timer = 0;
    let turns = 0;
    const plan = (): void => {
      window.clearTimeout(timer);
      if (alive && store !== 'absent') timer = window.setTimeout(() => void again(), STORE_POLL_MS[turns++ < STORE_POLL_FAST ? 0 : 1]);
    };
    const again = async (): Promise<void> => {
      window.clearTimeout(timer);
      if (document.visibilityState === 'visible') {
        try {
          const r = await getLlmConnections();
          if (alive) applyList(r);
        } catch (err) {
          if (signedOut(err)) return;
        }
      }
      plan();
    };
    const back = (): void => void (document.visibilityState === 'visible' && again());
    document.addEventListener('visibilitychange', back);
    window.addEventListener('focus', back);
    plan();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('focus', back);
    };
  }, [store, applyList]);

  const setStore = useCallback((e: LlmError) => {
    const store = storeAfter(e);
    if (store) setLoad((prev) => (prev.state === 'ready' ? { ...prev, store } : prev));
  }, []);

  const replaceRow = (c: LlmConnection): void =>
    setLoad((prev) => (prev.state === 'ready' ? { ...prev, list: prev.list.map((x) => (x.id === c.id ? c : x)) } : prev));

  /** Список получен, модель поставила Система (Т02.45, Т02.48). */
  const settledModels = (c: LlmConnection, list: LlmModel[]): void => {
    setModels((m) => ({ ...m, [c.id]: { state: 'ready', list } }));
    replaceRow(c);
    setAuto(c.defaultModel === null ? null : c.id);
    setStatus((s) => ({ ...s, [c.id]: { state: 'ok' } }));
  };

  /** «Проверить ключ», пока модели по умолчанию нет: одним запросом проверка, список и средняя модель. */
  const activate = async (id: string): Promise<void> => {
    setStatus((s) => ({ ...s, [id]: { state: 'checking' } }));
    setSaved(null);
    setModelError(null);
    try {
      const r = await autoLlmDefaultModel(id);
      settledModels(r.connection, r.models);
    } catch (err) {
      if (signedOut(err)) return;
      const error = llmError(err);
      setStore(error);
      setStatus((s) => ({ ...s, [id]: { state: 'error', error } }));
    }
  };

  /** Подключение сохранено: строка первой, со списком моделей или с причиной, почему его нет. */
  const added = (r: AddedLlmConnection): void => {
    const c = r.connection;
    setLoad((prev) => (prev.state === 'ready' ? { ...prev, list: [c, ...prev.list.filter((x) => x.id !== c.id)] } : prev));
    setSaved(null);
    setModelError(null);
    if (r.models) settledModels(c, r.models);
    else setStatus((s) => ({ ...s, [c.id]: { state: 'error', error: reasonError(r.reason) } }));
  };

  /** Проверка ключа и список моделей (Т02.29) кнопкой у строки. */
  const check = useCallback(
    async (id: string): Promise<void> => {
      setStatus((s) => ({ ...s, [id]: { state: 'checking' } }));
      setSaved(null);
      setModelError(null);
      try {
        await checkLlmConnection(id);
        const list = await getLlmModels(id);
        setModels((m) => ({ ...m, [id]: { state: 'ready', list } }));
        setStatus((s) => ({ ...s, [id]: { state: 'ok' } }));
      } catch (err) {
        if (signedOut(err)) return;
        const error = llmError(err);
        setStore(error);
        setStatus((s) => ({ ...s, [id]: { state: 'error', error } }));
      }
    },
    [setStore],
  );

  /** Выбор модели открыли, а списка ещё нет: подгрузить без проверки ключа; сбой — в llm-connection-model-error. */
  const asked = useRef(new Set<string>());
  const loadModels = async (id: string): Promise<void> => {
    if (models[id] || asked.current.has(id)) return;
    asked.current.add(id);
    setModels((m) => ({ ...m, [id]: { state: 'loading' } }));
    setModelError(null);
    try {
      const list = await getLlmModels(id);
      setModels((m) => ({ ...m, [id]: { state: 'ready', list } }));
    } catch (err) {
      setModels((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== id)));
      asked.current.delete(id);
      if (signedOut(err)) return;
      const error = llmError(err);
      setStore(error);
      setModelError({ id, error, list: true });
    }
  };

  /** Роли берутся из ответа сервера целиком (при обмене меняются две строки); при отказе всё остаётся как было. */
  const chooseRole = async (id: string, role: LlmRole): Promise<void> => {
    setRoleBusy(id);
    setRoleErr(null);
    try {
      applyList(await putLlmRole(id, role));
    } catch (err) {
      if (signedOut(err)) return;
      const shared = shown.current.some((x) => x.id === id && x.shared);
      if (shared && err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        await recheck();
        return;
      }
      const error = roleError(err);
      const store = error === 'not-created' ? 'absent' : error === 'personal-closed' ? 'closed' : null;
      if (store) setLoad((prev) => (prev.state === 'ready' ? { ...prev, store } : prev));
      setRoleErr({ id, error });
    } finally {
      setRoleBusy(null);
    }
  };

  const chooseModel = async (id: string, model: string | null): Promise<void> => {
    setSaved(null);
    setModelError(null);
    try {
      replaceRow(await putLlmDefaultModel(id, model));
      setAuto((a) => (a === id ? null : a));
      setSaved(id);
      // Имя вписано: «списка нет» больше не мешает.
      setStatus((s) => (s[id]?.state === 'error' && s[id].error === 'model-unavailable' ? Object.fromEntries(Object.entries(s).filter(([k]) => k !== id)) : s));
    } catch (err) {
      if (signedOut(err)) return;
      const error = llmError(err);
      setStore(error);
      setModelError({ id, error });
    }
  };

  if (load.state === 'loading') {
    return (
      <section className="block llm" data-testid="llm-connections">
        <p className="status">{tr('loading')}</p>
      </section>
    );
  }
  if (load.state === 'error') {
    return (
      <section className="block llm" data-testid="llm-connections">
        <p role="alert" className="save-error" data-testid="llm-load-error" data-error={load.error}>
          {tr(`llmError_${load.error}`)}
        </p>
      </section>
    );
  }

  const { list } = load;
  return (
    <section className="block llm" data-testid="llm-connections">
      <h2>{tr('llmTitle')}</h2>
      {gone.map((name) => (
        <p key={name} className="notice" role="status" data-testid="llm-connection-gone">
          {tr('llmGoneBefore')} «{name}» {tr('llmGoneAfter')}
        </p>
      ))}
      {store !== 'open' && <StoreStep store={store} />}
      {list.length === 0 && store === 'open' && (
        <p className="empty" data-testid="llm-empty">
          {tr('llmEmpty')}
        </p>
      )}
      {list.length > 0 && (
        <ul className="list llm-list">
          {list.map((c) => (
            <ConnectionRow
              key={c.id}
              c={c}
              status={status[c.id]}
              models={models[c.id]}
              roleBusy={roleBusy === c.id}
              roleError={roleErr?.id === c.id ? roleErr.error : null}
              onRole={(r) => void chooseRole(c.id, r)}
              onOpenModels={() => void loadModels(c.id)}
              saved={saved === c.id}
              modelError={modelError?.id === c.id ? modelError : null}
              auto={auto === c.id}
              onCheck={() => void (c.defaultModel === null ? activate(c.id) : check(c.id))}
              onModel={(m) => void chooseModel(c.id, m)}
              onDelete={() => setConfirm(c)}
              onList={applyList}
            />
          ))}
        </ul>
      )}
      {store === 'open' && (
        <AddForm
          onAdded={added}
          onStore={setStore}
        />
      )}
      {confirm && (
        <DeleteConfirm
          c={confirm}
          onClose={() => setConfirm(null)}
          onDeleted={(id) => {
            setConfirm(null);
            setRoleErr(null);
            setLoad((prev) => (prev.state === 'ready' ? { ...prev, list: prev.list.filter((x) => x.id !== id) } : prev));
            // Удалили основную — новую назначил сервер: перечитать список, чтобы роль была видна сразу.
            void recheck();
          }}
          onStore={setStore}
        />
      )}
    </section>
  );
}

/** Ключи сохранять некуда (карточка 3.30): вместо формы один шаг. Мастеру — что сделать и переход, остальным — кого ждать. */
function StoreStep({ store }: { store: Exclude<LlmStoreState, 'open'> }): ReactNode {
  const { tr, me } = useApp();
  const who = me.canOpenSystem ? 'Master' : 'Other';
  return (
    <div className="llm-step" role="status" data-testid={`llm-store-${store}`}>
      <h2>{tr(store === 'unavailable' ? 'llmStepUnavailable' : `llmStep_${store}${who}`)}</h2>
      <p>{tr(store === 'unavailable' ? 'llmStepUnavailableText' : `llmStep_${store}${who}Text`)}</p>
      {store !== 'unavailable' && me.canOpenSystem && (
        <Link to={DATA_FROM_MODELS} className="button primary" testId={`llm-store-${store}-link`}>
          {tr(store === 'absent' ? 'llmStepCreate' : 'llmStepEnter')}
        </Link>
      )}
    </div>
  );
}

/** Поставщики на языке OpenAI, которых сервер узнаёт сам (#298 7963403819): в базе у них только адрес. */
const COMPATIBLE_NAMES: Readonly<Record<string, string>> = {
  'openrouter.ai': 'OpenRouter',
  'api.groq.com': 'Groq',
  'api.deepseek.com': 'DeepSeek',
  'api.mistral.ai': 'Mistral',
};

/** Кого узнала Система: имя поставщика; у своего адреса — его хост. У выданного другим адреса нет — общее слово. */
export function vendorText(c: Pick<LlmConnection, 'provider' | 'baseUrl'>, tr: (k: Key) => string): string {
  if (c.provider !== 'openai-compatible' || c.baseUrl === null) return tr(`llmProvider_${c.provider}`);
  try {
    const { host, hostname } = new URL(c.baseUrl);
    return COMPATIBLE_NAMES[hostname] ?? host;
  } catch {
    return tr('llmProvider_openai-compatible');
  }
}

interface RowProps {
  c: LlmConnection;
  status: Status | undefined;
  models: Models | undefined;
  roleBusy: boolean;
  roleError: RoleError | null;
  onRole: (role: LlmRole) => void;
  onOpenModels: () => void;
  saved: boolean;
  modelError: { error: LlmError; list?: true } | null;
  auto: boolean;
  onCheck: () => void;
  onModel: (model: string | null) => void;
  onDelete: () => void;
  onList: (r: { store: LlmStoreState; connections: LlmConnection[] }) => void;
}

function ConnectionRow({ c, status, models: loaded, roleBusy, roleError, onRole, onOpenModels, saved, modelError, auto, onCheck, onModel, onDelete, onList }: RowProps): ReactNode {
  const { tr } = useApp();
  const models = loaded?.state === 'ready' ? loaded.list : null;
  // Выбор виден сразу: до подгрузки в нём одна текущая модель. Модель, которой нет в списке поставщика,
  // остаётся видна как выбранная, а не теряется молча.
  const current = c.defaultModel ? [{ id: c.defaultModel, name: c.defaultModel }] : [];
  const options = models ? (c.defaultModel && !models.some((m) => m.id === c.defaultModel) ? [...current, ...models] : models) : current;
  const modelText = c.defaultModel ? (models?.find((m) => m.id === c.defaultModel)?.name ?? c.defaultModel) : tr('llmModelNone');
  const role = roleOf(c);
  const shared = Boolean(c.shared);
  const keyless = c.keyLast4 === null && !shared;
  const [typing, setTyping] = useState(false);
  // Списка нет, а модель ещё не выбрана: имя можно вписать сразу (Т02.47).
  const noList = !c.defaultModel && ((status?.state === 'error' && PROVIDER_REASONS.includes(status.error)) || models?.length === 0);
  return (
    <li className="llm-row" data-testid="llm-connection" data-id={c.id} data-provider={c.provider} data-role={role} data-shared={shared ? 'true' : 'false'}>
      <div className="llm-head">
        <strong data-testid="llm-connection-name">{c.name}</strong>
        <span data-testid="llm-connection-provider">{vendorText(c, tr)}</span>
        {role !== 'none' && (
          <span className={`llm-role ${role}`} data-testid="llm-connection-role" data-role={role}>
            {tr(role === 'main' ? 'llmRoleMain' : 'llmRoleSecondary')}
          </span>
        )}
      </div>
      {c.shared && (
        <p className="hint" data-testid="llm-connection-shared-from">
          {tr('llmSharedFrom')} {c.shared.from.email}
        </p>
      )}
      {role === 'main' && (
        <p className="hint" data-testid="llm-connection-main-hint">
          {tr('llmRoleMainHint')}
        </p>
      )}
      <dl className="llm-facts">
        {!shared && (
          <div>
            <dt>{tr('llmKeyLabel')}</dt>
            <dd data-testid="llm-connection-key">{keyText(c, tr)}</dd>
          </div>
        )}
        <div>
          <dt>{tr('llmModelLabel')}</dt>
          <dd data-testid="llm-connection-model">{modelText}</dd>
        </div>
      </dl>
      {c.defaultModelTools === false && (
        <p className="hint" data-testid="llm-connection-no-tools">
          {tr('llmNoTools')}
        </p>
      )}
      {status && (
        <p
          className={status.state === 'error' ? 'save-error' : 'hint'}
          role={status.state === 'error' ? 'alert' : 'status'}
          data-testid="llm-connection-status"
          data-state={status.state}
          data-error={status.state === 'error' ? status.error : undefined}
        >
          {status.state === 'checking' ? tr(keyless ? 'llmCheckingNoKey' : 'llmChecking') : status.state === 'ok' ? tr(keyless ? 'llmOkNoKey' : 'llmOk') : tr(listErrorKey(status.error, keyless))}
        </p>
      )}
      {/* Модель выданного меняет владелец: у получателя только текст выше. */}
      {!shared && (
      <label className="field">
          {tr('llmModelLabel')}
          <select
            data-testid="llm-connection-model-select"
            value={c.defaultModel ?? ''}
            onFocus={onOpenModels}
            onMouseDown={onOpenModels}
            onChange={(e) => onModel(e.target.value === '' ? null : e.target.value)}
          >
            <option value="">{tr('llmModelNone')}</option>
            {options.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name === m.id ? m.id : `${m.name} (${m.id})`}
              </option>
            ))}
          </select>
          {loaded?.state === 'loading' && <span className="hint">{tr('llmModelsLoading')}</span>}
        </label>
      )}
      {!shared && auto && (
        <p className="hint" role="status" data-testid="llm-connection-model-auto">
          {tr('llmModelAuto')}
        </p>
      )}
      {!shared &&
        (typing || noList ? (
          <ModelNameForm
            onSave={(name) => {
              setTyping(false);
              onModel(name);
            }}
          />
        ) : (
          <button type="button" data-testid="llm-connection-model-manual" onClick={() => setTyping(true)}>
            {tr('modelManual')}
          </button>
        ))}
      {saved && (
        <p role="status" className="hint" data-testid="llm-connection-model-saved">
          {tr('llmModelSaved')}
        </p>
      )}
      {modelError && (
        <p role="alert" className="save-error" data-testid="llm-connection-model-error" data-error={modelError.error}>
          {tr(modelError.list ? listErrorKey(modelError.error, keyless) : `llmError_${modelError.error}`)}
        </p>
      )}
      {roleError && (
        <p role="alert" className="save-error" data-testid="llm-connection-role-error" data-error={roleError}>
          {tr(`llmRoleError_${roleError}`)}
        </p>
      )}
      <LimitControls c={c} onList={onList} />
      {!shared && <SharesBlock c={c} />}
      <div className="actions llm-actions">
        {role !== 'main' && (
          <button type="button" data-testid="llm-connection-make-main" disabled={roleBusy} onClick={() => onRole('main')}>
            {tr('llmMakeMain')}
          </button>
        )}
        {role === 'none' && (
          <button type="button" data-testid="llm-connection-make-secondary" disabled={roleBusy} onClick={() => onRole('secondary')}>
            {tr('llmMakeSecondary')}
          </button>
        )}
        {role === 'secondary' && (
          <button type="button" data-testid="llm-connection-clear-secondary" disabled={roleBusy} onClick={() => onRole(null)}>
            {tr('llmClearSecondary')}
          </button>
        )}
        {!shared && (
          <>
            <button type="button" data-testid="llm-connection-check" disabled={status?.state === 'checking'} onClick={onCheck}>
              {tr(keyless ? 'llmCheckNoKey' : 'llmCheck')}
            </button>
            <button type="button" data-testid="llm-connection-delete" onClick={onDelete}>
              {tr('llmDelete')}
            </button>
          </>
        )}
      </div>
    </li>
  );
}

/** Последние знаки ключа; подключение по одному адресу — без ключа (Т02.45). */
const keyText = (c: LlmConnection, tr: (k: Key) => string): string => (c.keyLast4 === null ? tr('llmKeyNone') : `••••${c.keyLast4}`);

/** Отказ на запросе списка моделей: о модели говорить рано, её ещё не выбирали; без ключа и винить нечего, кроме его отсутствия. */
const listErrorKey = (error: LlmError, keyless: boolean): Key =>
  error === 'model-unavailable' ? 'llmNoList' : error === 'bad-key' && keyless ? 'llmNeedsKey' : `llmError_${error}`;

/** Имя модели руками (Т02.47): есть она у поставщика или нет, скажет первый ответ в чате. */
function ModelNameForm({ onSave }: { onSave: (name: string) => void }): ReactNode {
  const { tr } = useApp();
  const [value, setValue] = useState('');
  const [bad, setBad] = useState(false);
  const save = (e: FormEvent): void => {
    e.preventDefault();
    const name = modelName(value);
    setBad(name === null);
    if (name !== null) onSave(name);
  };
  return (
    <form noValidate className="llm-model-name" onSubmit={save}>
      <label className="field">
        {tr('modelName')}
        <input
          data-testid="llm-connection-model-name"
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={MODEL_NAME_MAX}
          aria-invalid={bad}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <span className={bad ? 'save-error' : 'hint'}>{tr(bad ? 'modelNameBad' : 'modelNameHint')}</span>
      </label>
      <button type="submit" data-testid="llm-connection-model-name-save">
        {tr('llmModelNameSave')}
      </button>
    </form>
  );
}

function AddForm({ onAdded, onStore }: { onAdded: (r: AddedLlmConnection) => void; onStore: (e: LlmError) => void }): ReactNode {
  const { tr, me } = useApp();
  const [baseUrl, setBaseUrl] = useState('');
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ error: LlmError; field?: string; text?: Key } | null>(null);
  /** Вопрос «чей это ключ»: ключ ещё никуда не ушёл и остаётся в поле. */
  const [whose, setWhose] = useState<readonly KnownProvider[] | null>(null);
  const address = useRef<HTMLInputElement>(null);

  const send = async (provider?: string): Promise<void> => {
    const field = localAddError({ key, baseUrl }, me.canOpenSystem);
    setWhose(null);
    if (field) {
      setError({ error: 'bad-request', field });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const made = await createLlmConnection({
        ...(key !== '' ? { key } : {}),
        ...(baseUrl.trim() !== '' ? { baseUrl: baseUrl.trim() } : {}),
        ...(name.trim() !== '' ? { name: name.trim() } : {}),
        ...(provider !== undefined ? { provider } : {}),
      });
      setKey('');
      setName('');
      setBaseUrl('');
      onAdded(made);
    } catch (err) {
      if (signedOut(err)) return;
      const code = llmError(err);
      if (code === 'provider-unknown') {
        setWhose((err as ApiError).providers ?? []);
        return;
      }
      onStore(code);
      if (code === 'bad-key') {
        // Ничего не сохранено (3.31): ключ вводят заново, адрес и название на месте.
        setKey('');
        setError({ error: code, field: 'key', text: listErrorKey(code, key === '') });
        return;
      }
      const refusedField = err instanceof ApiError && err.field ? err.field : code.startsWith('address-') ? 'baseUrl' : undefined;
      setError(refusedField && (code === 'bad-request' || code.startsWith('address-')) ? { error: code, field: refusedField } : { error: code });
    } finally {
      setBusy(false);
    }
  };

  /** «Другой»: ключ без адреса отправлять некуда, просим адрес. */
  const other = (): void => {
    setWhose(null);
    setError({ error: 'address-needed', field: 'baseUrl' });
    address.current?.focus();
  };

  const fieldText = (f: string | undefined): Key | null =>
    f === 'baseUrl' ? (me.canOpenSystem ? 'llmField_baseUrl' : 'llmField_baseUrlPublic') : f === 'name' || f === 'key' ? `llmField_${f}` : null;
  const errorKey: Key | null = error ? (error.text ?? (error.error === 'bad-request' ? (fieldText(error.field) ?? 'llmError_bad-request') : `llmError_${error.error}`)) : null;

  return (
    <section className="block llm-add" data-testid="llm-add">
      <h2>{tr('llmAddTitle')}</h2>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <fieldset disabled={busy}>
          <label className="field">
            {tr('llmKey')}
            <input
              data-testid="llm-add-key"
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setWhose(null);
              }}
            />
            <span className="hint">{tr('llmKeyHint')}</span>
          </label>
          <label className="field">
            {tr('llmBaseUrlOptional')}
            <input
              ref={address}
              data-testid="llm-add-base-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setWhose(null);
              }}
            />
            <span className="hint">
              {tr('llmBaseUrlWhen')} {tr(me.canOpenSystem ? 'llmBaseUrlHint' : 'llmBaseUrlHintPublic')}
            </span>
          </label>
          <label className="field">
            {tr('llmNameOptional')}
            <input data-testid="llm-add-name" type="text" autoComplete="off" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <button type="submit" className="primary" data-testid="llm-add-save">
            {tr('llmAdd')}
          </button>
        </fieldset>
      </form>
      {busy && (
        <p className="hint" role="status" data-testid="llm-add-checking">
          {tr(key === '' ? 'llmCheckingNoKey' : 'llmChecking')}
        </p>
      )}
      {whose && (
        <div className="llm-whose" role="group" aria-labelledby="llm-whose-title" data-testid="llm-add-whose">
          <h3 id="llm-whose-title">{tr('llmWhose')}</h3>
          <p className="hint">{tr('llmWhoseText')}</p>
          <div className="actions">
            {whose.map((p) => (
              <button key={p.id} type="button" data-testid={`llm-add-whose-${p.id}`} onClick={() => void send(p.id)}>
                {p.name}
              </button>
            ))}
            <button type="button" data-testid="llm-add-whose-other" onClick={other}>
              {tr('llmWhoseOther')}
            </button>
          </div>
        </div>
      )}
      {error && errorKey && (
        <p role="alert" className="save-error" data-testid="llm-add-error" data-error={error.error} data-field={error.field}>
          {tr(errorKey)}
        </p>
      )}
    </section>
  );
}

/** Удаление необратимо (ключ стирается), поэтому окно подтверждения, а не «Отменить» в подсказке (#185 7904791672). */
function DeleteConfirm({
  c,
  onClose,
  onDeleted,
  onStore,
}: {
  c: LlmConnection;
  onClose: () => void;
  onDeleted: (id: string) => void;
  onStore: (e: LlmError) => void;
}): ReactNode {
  const { tr } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<LlmError | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const yes = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await deleteLlmConnection(c.id);
      onDeleted(c.id);
    } catch (err) {
      if (signedOut(err)) return;
      const code = llmError(err);
      onStore(code);
      setError(code);
      setBusy(false);
    }
  };
  return (
    <div className="dialog-backdrop">
      <section className="dialog" role="dialog" aria-modal="true" aria-labelledby="llm-delete-title" data-testid="llm-delete-confirm">
        <h2 id="llm-delete-title">{tr('llmDeleteTitle')}</h2>
        <p>
          <strong>{c.name}</strong> · {vendorText(c, tr)} · {keyText(c, tr)}
        </p>
        <p className="hint">{tr('llmDeleteText')}</p>
        {error && (
          <p role="alert" className="save-error" data-testid="llm-delete-error" data-error={error}>
            {tr(`llmError_${error}`)}
          </p>
        )}
        <div className="actions">
          <button type="button" className="danger" data-testid="llm-delete-confirm-yes" disabled={busy} onClick={() => void yes()}>
            {tr('llmDeleteYes')}
          </button>
          <button type="button" data-testid="llm-delete-confirm-no" onClick={onClose}>
            {tr('llmDeleteNo')}
          </button>
        </div>
      </section>
    </div>
  );
}
