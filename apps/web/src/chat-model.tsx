// Выбор модели чата (карточка 3.19, #211; Т02.08, Т02.09, Т02.23, Т02.24, Т02.25, Т02.12, Т02.39).
// Сервер — 3.7 (#204: договор 7913431269, решение 7913444006) и 3.8 (#206: 7914465941, 7914475632).
// Метки data-testid — #211 7918635107, принято 7918643466. Список моделей подключения — обращение к поставщику,
// поэтому он грузится только когда человек выбрал подключение (как на вкладке «Модели», 3.18).
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ApiError,
  getLlmConnections,
  getLlmModels,
  NotSignedIn,
  type ChatModelChoice,
  type LlmConnection,
  type LlmModel,
} from "./api";
import { useApp } from "./app-context";
import type { Key } from "./i18n";
import { MODEL_NAME_MAX, modelName } from "./model-name";

/** Отказы на выбор модели: создание чата, смена, возврат и список моделей (договор 3.7, п. 3). */
export const CHOICE_ERRORS = [
  "unknown-connection",
  "unknown-model",
  "bad-key",
  "no-funds",
  "model-unavailable",
  "rate-limited",
  "provider-unavailable",
  "address-refused",
  "other",
  "too-many",
  "personal-closed",
  "not-created",
  "keys-unavailable",
  "not-found",
  "bad-request",
  "pick-model",
  "no-price",
  "failed",
] as const;
export type ChoiceError = (typeof CHOICE_ERRORS)[number];

/** Причины поставщика (3.2/3.6/3.8), которые сервер отдаёт кодом 502, когда список моделей не получен. */
export const PROVIDER_REASONS = [
  "bad-key",
  "no-funds",
  "model-unavailable",
  "rate-limited",
  "provider-unavailable",
  "address-refused",
  "other",
] as const;
const isProviderReason = (code: string): boolean =>
  (PROVIDER_REASONS as readonly string[]).includes(code);

/** Ответ сервера → причина на экране. Всё, чего нет в договоре (сеть, journal-unavailable), — failed. */
export function choiceError(err: unknown): ChoiceError {
  if (!(err instanceof ApiError)) return "failed";
  if (err.status === 400) {
    if (err.code === "unknown-connection" || err.code === "unknown-model")
      return err.code;
    // Модель без цены на подключении с лимитом (3.9, #214 7919982824 п. 4; экран — 3.20).
    if (err.code === "no-price") return "no-price";
    return "bad-request";
  }
  if (err.status === 502 && isProviderReason(err.code))
    return err.code as ChoiceError;
  if (err.status === 429) return "too-many";
  if (err.status === 423) return "personal-closed";
  if (err.status === 409 && err.code === "not-created") return "not-created";
  if (err.status === 503 && err.code === "keys-unavailable")
    return "keys-unavailable";
  if (err.status === 404) return "not-found";
  return "failed";
}

/** Текст причины: у причин поставщика и хранилища — те же слова, что в чате; остальное — свои. */
export function choiceText(code: ChoiceError): Key {
  switch (code) {
    case "bad-key":
    case "no-funds":
    case "model-unavailable":
    case "rate-limited":
    case "provider-unavailable":
    case "address-refused":
    case "other":
    case "personal-closed":
    case "not-created":
    case "failed":
      return `chatError_${code}`;
    default:
      return `chatModelError_${code}`;
  }
}

/** Что сейчас умолчание (Т02.23, 3.6): основное подключение и его модель по умолчанию. */
export type DefaultState =
  | { state: "ok"; connection: LlmConnection; model: string }
  | { state: "no-connection" }
  | { state: "no-model"; connection: LlmConnection }
  | { state: "unknown" };

export function defaultOf(conns: LlmConnection[] | null): DefaultState {
  if (conns === null) return { state: "unknown" };
  const main = conns.find((c) => c.role === "main");
  if (!main) return { state: "no-connection" };
  if (!main.defaultModel) return { state: "no-model", connection: main };
  return { state: "ok", connection: main, model: main.defaultModel };
}

/** Свои подключения человека; null — пока не пришли или не получены (тогда умолчание «неизвестно»). */
export function useConnections(): {
  conns: LlmConnection[] | null;
  reload: () => void;
} {
  const [conns, setConns] = useState<LlmConnection[] | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let on = true;
    getLlmConnections().then(
      (r) => {
        if (on) setConns(r.connections);
      },
      (err: unknown) => {
        if (err instanceof NotSignedIn) return;
        if (on) setConns(null);
      },
    );
    return () => {
      on = false;
    };
  }, [version]);
  return { conns, reload: () => setVersion((v) => v + 1) };
}

/** «Модель · подключение» одной строкой. */
export const modelLabel = (model: string, connection?: LlmConnection | null): string =>
  connection ? `${model} · ${connection.name}` : model;

/** Строка «По умолчанию: …» в окне создания чата. */
export function DefaultLine({
  conns,
  testId,
}: {
  conns: LlmConnection[] | null;
  testId: string;
}): ReactNode {
  const { tr } = useApp();
  const d = defaultOf(conns);
  return (
    <p className="hint chat-default" data-testid={testId} data-state={d.state}>
      {d.state === "ok"
        ? `${tr("chatModelDefault")}: ${modelLabel(d.model, d.connection)}`
        : d.state === "no-connection"
          ? tr("chatModelDefaultNoConnection")
          : d.state === "no-model"
            ? tr("chatModelDefaultNoModel")
            : tr("chatModelDefaultUnknown")}
    </p>
  );
}

/** Выбор: null — «По умолчанию»; иначе подключение и (когда список пришёл) модель. */
export interface PickerValue {
  connectionId: string | null;
  model: string | null;
  /** Имя вписано руками (3.32, Т02.47). */
  manual?: boolean;
}
export const EMPTY_PICK: PickerValue = { connectionId: null, model: null };

/** Готовый выбор для сервера: null — умолчание; "incomplete" — подключение есть, модели ещё нет. */
export function choiceOf(v: PickerValue): ChatModelChoice | null | "incomplete" {
  if (v.connectionId === null) return null;
  if (v.manual) {
    const model = modelName(v.model ?? "");
    return model === null ? "incomplete" : { connectionId: v.connectionId, model, manual: true };
  }
  if (v.model === null) return "incomplete";
  return { connectionId: v.connectionId, model: v.model };
}

interface PickerIds {
  connection: string;
  model: string;
  loading: string;
  error: string;
}

type Models =
  | { state: "loading" }
  | { state: "ready"; list: LlmModel[] }
  | { state: "error"; error: ChoiceError };

/** Списки моделей по подключениям, пока открыт экран: выбор закрыли и открыли снова — к поставщику не идём. */
type ModelMap = Record<string, Models>;
export interface ModelCache {
  models: ModelMap;
  setModels: (f: (m: ModelMap) => ModelMap) => void;
  asked: { current: Set<string> };
}
export function useModelCache(): ModelCache {
  const [models, setModels] = useState<ModelMap>({});
  const asked = useRef(new Set<string>());
  return { models, setModels, asked };
}

/** Два списка на месте: подключение («По умолчанию» первым) и модели выбранного подключения. */
export function ModelPicker({
  ids,
  conns,
  value,
  onChange,
  cache,
}: {
  ids: PickerIds;
  conns: LlmConnection[] | null;
  value: PickerValue;
  onChange: (v: PickerValue) => void;
  cache: ModelCache;
}): ReactNode {
  const { tr } = useApp();
  const { models, setModels, asked } = cache;
  const valueRef = useRef(value);
  valueRef.current = value;

  /** Модель подключения по умолчанию, если она есть в списке, иначе первая. */
  const firstPick = (id: string, list: LlmModel[]): string | null => {
    const conn = conns?.find((c) => c.id === id);
    return list.find((x) => x.id === conn?.defaultModel)?.id ?? list[0]?.id ?? null;
  };

  const load = (id: string): void => {
    if (asked.current.has(id)) return;
    asked.current.add(id);
    setModels((m) => ({ ...m, [id]: { state: "loading" } }));
    getLlmModels(id).then(
      (list) => {
        setModels((m) => ({ ...m, [id]: { state: "ready", list } }));
        const cur = valueRef.current;
        if (cur.connectionId !== id || cur.manual) return;
        if (cur.model === null) onChange({ connectionId: id, model: firstPick(id, list), manual: list.length === 0 });
        // Модели нет в списке: её могли вписать руками. Не подменяем, а показываем именем.
        else if (!list.some((x) => x.id === cur.model)) onChange({ ...cur, manual: true });
      },
      (err: unknown) => {
        if (err instanceof NotSignedIn) return;
        // Ошибку можно повторить: следующий выбор этого подключения спросит снова.
        asked.current.delete(id);
        setModels((m) => ({ ...m, [id]: { state: "error", error: choiceError(err) } }));
        // Списка нет — имя можно вписать сразу.
        if (valueRef.current.connectionId === id && err instanceof ApiError && isProviderReason(err.code)) onChange({ ...valueRef.current, manual: true });
      },
    );
  };

  const chosen = value.connectionId;
  // Выбор открыли с уже выбранным подключением (свой выбор чата): список его моделей нужен сразу,
  // иначе модель внутри того же подключения не сменить. Повтор защищён asked.
  useEffect(() => {
    if (chosen !== null) load(chosen);
    // load держит свежие значения через ref; запускать заново нужно только при смене подключения.
  }, [chosen]);
  const state = chosen !== null ? models[chosen] : undefined;
  const list = state?.state === "ready" ? state.list : [];
  return (
    <div className="model-picker">
      <label className="field">
        {tr("chatModelConnection")}
        <select
          data-testid={ids.connection}
          value={chosen ?? ""}
          onChange={(e) => {
            const id = e.target.value;
            if (id === "") {
              onChange(EMPTY_PICK);
              return;
            }
            // Список уже пришёл раньше (выбор открывали) — модель ставится сразу, без обращения к поставщику.
            const known = models[id];
            onChange({
              connectionId: id,
              model: known?.state === "ready" ? firstPick(id, known.list) : null,
            });
            load(id);
          }}
        >
          <option value="">{tr("chatModelDefaultOption")}</option>
          {(conns ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {/* Выданное другим (3.21): «имя · от почта владельца». */}
              {c.shared ? `${c.name} · ${tr("chatSharedFrom")} ${c.shared.from.email}` : c.name}
            </option>
          ))}
        </select>
      </label>
      {chosen !== null && value.manual && (
        <label className="field">
          {tr("modelName")}
          <input
            data-testid={`${ids.model}-name`}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={MODEL_NAME_MAX}
            value={value.model ?? ""}
            onChange={(e) => onChange({ connectionId: chosen, model: e.target.value, manual: true })}
          />
        </label>
      )}
      {chosen !== null && !value.manual && (
        <label className="field">
          {tr("chatModel")}
          <select
            data-testid={ids.model}
            value={value.model ?? ""}
            onChange={(e) =>
              onChange({ connectionId: chosen, model: e.target.value || null })
            }
          >
            {value.model !== null && !list.some((m) => m.id === value.model) && (
              <option value={value.model}>{value.model}</option>
            )}
            {value.model === null && <option value="">—</option>}
            {list.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
              </option>
            ))}
          </select>
        </label>
      )}
      {chosen !== null && (!value.manual || list.length > 0) && (
        <button
          type="button"
          data-testid={`${ids.model}-manual`}
          onClick={() =>
            onChange(
              value.manual
                ? { connectionId: chosen, model: list.find((m) => m.id === value.model)?.id ?? firstPick(chosen, list) }
                : { connectionId: chosen, model: "", manual: true },
            )
          }
        >
          {tr(value.manual ? "modelFromList" : "modelManual")}
        </button>
      )}
      {state?.state === "loading" && (
        <p className="hint" role="status" data-testid={ids.loading}>
          {tr("llmModelsLoading")}
        </p>
      )}
      {state?.state === "error" && (
        <p
          role="alert"
          className="save-error"
          data-testid={ids.error}
          data-error={state.error}
        >
          {tr(state.error === "model-unavailable" ? "llmNoList" : choiceText(state.error))}
        </p>
      )}
    </div>
  );
}
