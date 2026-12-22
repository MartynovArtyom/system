// Агенты на экране (карточка 3.23, #238; Т05.04 — экранная часть): список агентов в «Комп» (Э23), окно «Новый агент»,
// страница агента — имя, подсказка, модель, новый чат с агентом. Сервер — 3.14 (#227: договор 7927789034,
// решения 7927799579, 7928791536). Метки data-testid — #238 7938002822, принято 7938010821.
// Подсказка — личное: в списке её нет, текст приходит только на странице агента; хранилище заперто — текста нет.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import {
  ApiError,
  createAgent,
  createAgentChat,
  deleteAgentModel,
  getAgent,
  getAgents,
  getNotificationsChatId,
  NotSignedIn,
  patchAgent,
  putAgentModel,
  type Agent,
  type LlmConnection,
} from "./api";
import { useApp } from "./app-context";
import { LOGIN_PATH } from "./auth/screens";
import {
  choiceError,
  choiceOf,
  choiceText,
  DefaultLine,
  defaultOf,
  EMPTY_PICK,
  modelLabel,
  ModelPicker,
  useConnections,
  useModelCache,
  type ChoiceError,
  type PickerValue,
} from "./chat-model";
import type { Key } from "./i18n";
import { Link, Page } from "./layout";
import { navigate, replace } from "./router";

// Пути компа и чата — те же, что в ./chat (здесь свои, чтобы не делать круговой импорт: чат показывает ссылки на агентов).
const COMP_PATH = "/cabinet/comp";
const chatPath = (id: string): string => `/cabinet/comp/chats/${encodeURIComponent(id)}`;
export const AGENT_PREFIX = "/cabinet/comp/agents/";
export const agentPath = (id: string): string => `${AGENT_PREFIX}${encodeURIComponent(id)}`;
const DATA_PATH = "/system/data";

/** Предел подсказки агента (договор 3.14): 20 000 знаков; длиннее — отказ на месте, без запроса. */
export const MAX_PROMPT = 20_000;

/** Отказ с полем: data-error — код, data-field — поле формы, к которому он относится. */
export interface AgentFail {
  code: ChoiceError;
  field?: string;
}

/** Ответ сервера → отказ на экране. Поле берётся из ответа (400 bad-request), у причин модели — model / connectionId. */
export function agentFail(err: unknown): AgentFail {
  const code = choiceError(err);
  const fromServer = err instanceof ApiError ? err.field : undefined;
  if (code === "unknown-connection") return { code, field: "connectionId" };
  if (code === "unknown-model" || code === "no-price" || code === "pick-model") return { code, field: "model" };
  if (code === "bad-request" && fromServer) return { code, field: fromServer };
  return { code };
}

/** Текст отказа: пустое или длинное имя и подсказка — свои слова; прочее — те же, что у выбора модели чата. */
export function agentFailText(f: AgentFail): Key {
  if (f.code === "bad-request" && f.field === "name") return "agentError_name";
  if (f.code === "bad-request" && f.field === "prompt") return "agentError_prompt";
  if (f.code === "not-found") return "agentNotFound";
  if (f.code === "personal-closed") return "chatClosed";
  if (f.code === "not-created") return "chatNotCreated";
  return choiceText(f.code);
}

function signedOut(err: unknown): boolean {
  if (!(err instanceof NotSignedIn)) return false;
  replace(LOGIN_PATH);
  return true;
}

function FailLine({ fail, testId }: { fail: AgentFail; testId: string }): ReactNode {
  const { tr, me } = useApp();
  return (
    <div role="alert" className="save-error" data-testid={testId} data-error={fail.code} data-field={fail.field}>
      <p>{tr(agentFailText(fail))}</p>
      {fail.code === "not-created" && me.canOpenSystem && (
        <Link to={DATA_PATH} testId={`${testId}-link`}>
          {tr("chatNotCreatedLink")}
        </Link>
      )}
    </div>
  );
}

/** Модель агента одной строкой: своя (с подключением), умолчание или «подключение удалено». */
function agentModelText(
  a: Agent,
  conns: LlmConnection[] | null,
  tr: (k: Key) => string,
): string {
  if (a.connectionMissing) return `${a.model ?? ""} — ${tr("agentModelMissingShort")}`;
  if (a.model !== null) return modelLabel(a.model, conns?.find((c) => c.id === a.connectionId) ?? null);
  const d = defaultOf(conns);
  return d.state === "ok" ? `${tr("chatModelDefault")}: ${modelLabel(d.model, d.connection)}` : tr("chatModelDefault");
}

// ——— Список агентов в «Комп» (Э23) ———

type ListState = { state: "loading" } | { state: "ready"; agents: Agent[] } | { state: "error"; error: "failed" | "too-many" };

export function AgentsBlock(): ReactNode {
  const { tr } = useApp();
  const [list, setList] = useState<ListState>({ state: "loading" });
  const [version, setVersion] = useState(0);
  const [creating, setCreating] = useState(false);
  const { conns } = useConnections();

  useEffect(() => {
    let on = true;
    setList({ state: "loading" });
    getAgents().then(
      (agents) => on && setList({ state: "ready", agents }),
      (err: unknown) => {
        if (!on || signedOut(err)) return;
        setList({ state: "error", error: err instanceof ApiError && err.status === 429 ? "too-many" : "failed" });
      },
    );
    return () => {
      on = false;
    };
  }, [version]);

  return (
    <section className="comp-agents" data-testid="comp-agents" aria-label={tr("agentsTitle")}>
      <div className="comp-list-head">
        <h2>{tr("agentsTitle")}</h2>
        <button
          type="button"
          className="primary"
          data-testid="comp-new-agent"
          aria-expanded={creating}
          onClick={() => setCreating((v) => !v)}
        >
          {tr("agentsNew")}
        </button>
      </div>
      {list.state === "loading" && (
        <p className="status" role="status" data-testid="comp-agents-loading">
          {tr("loading")}
        </p>
      )}
      {list.state === "error" && (
        <div role="alert" className="save-error" data-testid="comp-agents-error" data-error={list.error}>
          <p>{tr(list.error === "too-many" ? "chatModelError_too-many" : "agentsError")}</p>
          <button type="button" data-testid="comp-agents-retry" onClick={() => setVersion((v) => v + 1)}>
            {tr("retry")}
          </button>
        </div>
      )}
      {list.state === "ready" && list.agents.length === 0 && (
        <p className="empty" data-testid="comp-agents-empty">
          {tr("agentsEmpty")}
        </p>
      )}
      {list.state === "ready" && list.agents.length > 0 && (
        <ul className="list comp-agents-list">
          {list.agents.map((a) => (
            <li key={a.id}>
              <a
                href={agentPath(a.id)}
                data-testid="comp-agent"
                data-id={a.id}
                data-default={a.isDefault ? "true" : "false"}
                onClick={(e) => {
                  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  navigate(agentPath(a.id));
                }}
              >
                <span className="comp-agent-name">{a.name}</span>
                {a.isDefault && <span className="tag">{tr("agentDefaultTag")}</span>}
                <span className="hint comp-agent-model">{agentModelText(a, conns, tr)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {creating && <CreateAgent conns={conns} onClose={() => setCreating(false)} />}
    </section>
  );
}

/** Счётчик подсказки «N / 20 000» — на языке человека. */
function PromptCount({ length, testId }: { length: number; testId: string }): ReactNode {
  const { lang } = useApp();
  const over = length > MAX_PROMPT;
  return (
    <span className={`hint prompt-count${over ? " over" : ""}`} data-testid={testId} data-over={over ? "true" : "false"}>
      {`${length.toLocaleString(lang)} / ${MAX_PROMPT.toLocaleString(lang)}`}
    </span>
  );
}

/** Окно «Новый агент»: как «Новый чат» (3.5) — без затемнения, над списком; Esc и «Отмена» закрывают. */
function CreateAgent({ conns, onClose }: { conns: LlmConnection[] | null; onClose: () => void }): ReactNode {
  const { tr } = useApp();
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [pick, setPick] = useState<PickerValue>(EMPTY_PICK);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AgentFail | null>(null);
  const modelCache = useModelCache();
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (name.trim() === "") return setFail({ code: "bad-request", field: "name" });
    if (prompt.length > MAX_PROMPT) return setFail({ code: "bad-request", field: "prompt" });
    const choice = choiceOf(pick);
    if (choice === "incomplete") return setFail({ code: "pick-model", field: "model" });
    setBusy(true);
    setFail(null);
    try {
      const agent = await createAgent({
        name: name.trim(),
        ...(prompt.trim() !== "" ? { prompt } : {}),
        ...(choice ?? {}),
      });
      navigate(agentPath(agent.id));
    } catch (err) {
      if (signedOut(err)) return;
      setFail(agentFail(err));
      setBusy(false);
    }
  };

  return (
    <section className="dialog chat-create" role="dialog" aria-labelledby="agent-create-title" data-testid="agent-create">
      <h2 id="agent-create-title">{tr("agentCreateTitle")}</h2>
      <form noValidate onSubmit={(e) => void submit(e)}>
        <label className="field">
          {tr("agentName")}
          <input
            data-testid="agent-create-name"
            type="text"
            maxLength={200}
            autoComplete="off"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setFail(null);
            }}
          />
        </label>
        <label className="field">
          {tr("agentPrompt")}
          <textarea
            data-testid="agent-create-prompt"
            rows={4}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              setFail(null);
            }}
          />
          <PromptCount length={prompt.length} testId="agent-create-prompt-count" />
        </label>
        <p className="hint">{tr("agentPromptHint")}</p>
        <DefaultLine conns={conns} testId="agent-create-default" />
        <ModelPicker
          ids={{
            connection: "agent-create-connection",
            model: "agent-create-model",
            loading: "agent-create-model-loading",
            error: "agent-create-model-error",
          }}
          conns={conns}
          cache={modelCache}
          value={pick}
          onChange={(v) => {
            setPick(v);
            setFail(null);
          }}
        />
        {fail && <FailLine fail={fail} testId="agent-create-error" />}
        <div className="actions">
          <button type="submit" className="primary" data-testid="agent-create-submit" disabled={busy}>
            {tr("agentCreateSubmit")}
          </button>
          <button type="button" data-testid="agent-create-cancel" onClick={onClose}>
            {tr("chatCreateCancel")}
          </button>
        </div>
      </form>
    </section>
  );
}

// ——— Страница агента ———

/** Подсказка: текст (null — нет), или хранилище заперто (closed) / код не создан (absent) — текста нет. */
type PromptState = { state: "ok"; text: string | null } | { state: "closed" } | { state: "absent" };
type View = "loading" | "ready" | "not-found" | "error";

const lockOf = (err: unknown): "closed" | "absent" | null =>
  err instanceof ApiError && err.status === 423
    ? "closed"
    : err instanceof ApiError && err.status === 409 && err.code === "not-created"
      ? "absent"
      : null;

export function AgentScreen({ id }: { id: string }): ReactNode {
  const { tr } = useApp();
  const [view, setView] = useState<View>("loading");
  const [agent, setAgent] = useState<Agent | null>(null);
  const [prompt, setPrompt] = useState<PromptState>({ state: "ok", text: null });
  const [version, setVersion] = useState(0);
  const { conns } = useConnections();

  useEffect(() => {
    let on = true;
    setView("loading");
    (async () => {
      try {
        const a = await getAgent(id);
        if (!on) return;
        setAgent(a);
        setPrompt({ state: "ok", text: a.prompt });
        setView("ready");
      } catch (err) {
        if (!on || signedOut(err)) return;
        const lock = lockOf(err);
        if (err instanceof ApiError && err.status === 404) return setView("not-found");
        if (!lock) return setView("error");
        // Хранилище заперто: подсказки нет, имя и модель — из списка (там подсказки нет, договор 3.14 п. 1).
        try {
          const found = (await getAgents()).find((x) => x.id === id);
          if (!on) return;
          if (!found) return setView("not-found");
          setAgent(found);
          setPrompt({ state: lock });
          setView("ready");
        } catch (e2) {
          if (on && !signedOut(e2)) setView("error");
        }
      }
    })();
    return () => {
      on = false;
    };
  }, [id, version]);

  // Имя агента уведомлений сервер хранит кодом: слово на языке смотрящего даёт экран (карточка 4.2).
  const title = agent?.system ? tr("notifications") : (agent?.name ?? tr("agentCrumb"));
  return (
    <Page
      testId="screen-agent"
      title={title}
      back={{
        fallback: COMP_PATH,
        crumbs: [
          { label: "cabinetTitle", to: "/cabinet" },
          { label: "compTitle", to: COMP_PATH },
          { label: "agentCrumb" },
        ],
      }}
    >
      {view === "loading" && (
        <p className="status" role="status" data-testid="agent-loading">
          {tr("loading")}
        </p>
      )}
      {view === "not-found" && (
        <div className="notice" role="status" data-testid="agent-not-found">
          <p>{tr("agentNotFound")}</p>
          <Link to={COMP_PATH} testId="agent-not-found-back">
            {tr("chatNotFoundBack")}
          </Link>
        </div>
      )}
      {view === "error" && (
        <div role="alert" className="save-error" data-testid="agent-load-error">
          <p>{tr("loadError")}</p>
          <button type="button" data-testid="agent-load-retry" onClick={() => setVersion((v) => v + 1)}>
            {tr("retry")}
          </button>
        </div>
      )}
      {view === "ready" && agent?.system && <SystemAgent />}
      {view === "ready" && agent && !agent.system && (
        <AgentPage agent={agent} setAgent={setAgent} prompt={prompt} setPrompt={setPrompt} conns={conns} />
      )}
    </Page>
  );
}

type Saved = "name" | "prompt" | "model" | null;

/** Агент уведомлений (4.2, Т14.04): его ведёт Система, править нечего — пояснение и ссылка на его чат. */
function SystemAgent(): ReactNode {
  const { tr } = useApp();
  const [chatId, setChatId] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    getNotificationsChatId().then(
      (found) => on && setChatId(found),
      // Не прочиталось — ссылка ведёт в «Комп»: строка чата уведомлений там.
      (err: unknown) => {
        signedOut(err);
      },
    );
    return () => {
      on = false;
    };
  }, []);
  return (
    <div className="notice" data-testid="agent-system">
      <p>{tr("agentSystem")}</p>
      <Link to={chatId ? chatPath(chatId) : COMP_PATH} testId="agent-system-chat">
        {tr("agentSystemOpen")}
      </Link>
    </div>
  );
}

function AgentPage({
  agent,
  setAgent,
  prompt,
  setPrompt,
  conns,
}: {
  agent: Agent;
  setAgent: (a: Agent) => void;
  prompt: PromptState;
  setPrompt: (p: PromptState) => void;
  conns: LlmConnection[] | null;
}): ReactNode {
  const { tr, me } = useApp();
  const [name, setName] = useState(agent.name);
  const [text, setText] = useState(prompt.state === "ok" ? (prompt.text ?? "") : "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<Saved>(null);
  const [fail, setFail] = useState<AgentFail | null>(null);
  const [chatFail, setChatFail] = useState<AgentFail | null>(null);

  const run = useCallback(
    async (what: Exclude<Saved, null>, act: () => Promise<Agent>): Promise<boolean> => {
      setBusy(true);
      setFail(null);
      setSaved(null);
      try {
        setAgent(await act());
        setSaved(what);
        return true;
      } catch (err) {
        if (signedOut(err)) return false;
        const lock = lockOf(err);
        // Хранилище заперли, пока страница открыта: подсказку больше не показываем.
        if (lock && what === "prompt") setPrompt({ state: lock });
        setFail(agentFail(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [setAgent, setPrompt],
  );

  const saveName = (e: FormEvent): void => {
    e.preventDefault();
    if (name.trim() === "") {
      setSaved(null);
      setFail({ code: "bad-request", field: "name" });
      return;
    }
    void run("name", () => patchAgent(agent.id, { name: name.trim() }));
  };

  const savePrompt = (e: FormEvent): void => {
    e.preventDefault();
    if (text.length > MAX_PROMPT) {
      setSaved(null);
      setFail({ code: "bad-request", field: "prompt" });
      return;
    }
    void run("prompt", () => patchAgent(agent.id, { prompt: text })).then((ok) => {
      if (ok) setPrompt({ state: "ok", text: text.trim() === "" ? null : text });
    });
  };

  const clearPrompt = (): void => {
    void run("prompt", () => patchAgent(agent.id, { prompt: "" })).then((ok) => {
      if (!ok) return;
      setText("");
      setPrompt({ state: "ok", text: null });
    });
  };

  const newChat = async (): Promise<void> => {
    setChatFail(null);
    try {
      navigate(chatPath((await createAgentChat(agent.id)).id));
    } catch (err) {
      if (!signedOut(err)) setChatFail(agentFail(err));
    }
  };

  return (
    <div className="agent-page" data-testid="agent-page" data-id={agent.id} data-default={agent.isDefault ? "true" : "false"}>
      <form className="agent-block" noValidate onSubmit={saveName}>
        <label className="field">
          {tr("agentName")}
          <input
            data-testid="agent-name"
            type="text"
            maxLength={200}
            autoComplete="off"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setFail(null);
            }}
          />
        </label>
        <div className="actions">
          <button type="submit" data-testid="agent-name-save" disabled={busy}>
            {tr("agentSave")}
          </button>
        </div>
      </form>

      <section className="agent-block" aria-labelledby="agent-prompt-title">
        <h2 id="agent-prompt-title">{tr("agentPrompt")}</h2>
        {prompt.state === "ok" ? (
          <form noValidate onSubmit={savePrompt}>
            <label className="field">
              <span className="sr-only">{tr("agentPrompt")}</span>
              <textarea
                data-testid="agent-prompt"
                rows={8}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setFail(null);
                }}
              />
              <PromptCount length={text.length} testId="agent-prompt-count" />
            </label>
            <p className="hint">{tr("agentPromptHint")}</p>
            <div className="actions">
              <button type="submit" data-testid="agent-prompt-save" disabled={busy}>
                {tr("agentSave")}
              </button>
              {agent.hasPrompt && (
                <button type="button" data-testid="agent-prompt-clear" disabled={busy} onClick={clearPrompt}>
                  {tr("agentPromptClear")}
                </button>
              )}
            </div>
          </form>
        ) : (
          <div className="notice" role="status" data-testid="agent-prompt-locked" data-state={prompt.state}>
            <p>{tr(prompt.state === "closed" ? "agentPromptClosed" : "agentPromptAbsent")}</p>
            {me.canOpenSystem && (
              <Link to={DATA_PATH} testId="agent-prompt-locked-link">
                {tr(prompt.state === "closed" ? "agentPromptOpenLink" : "chatNotCreatedLink")}
              </Link>
            )}
          </div>
        )}
      </section>

      {saved && (
        <p className="hint saved" role="status" data-testid="agent-saved" data-what={saved}>
          {tr("agentSaved")}
        </p>
      )}
      {fail && <FailLine fail={fail} testId="agent-error" />}

      <AgentModel agent={agent} conns={conns} onAgent={(a) => {
        setAgent(a);
        setSaved("model");
        setFail(null);
      }} />

      <section className="agent-block">
        <button type="button" className="primary" data-testid="agent-new-chat" onClick={() => void newChat()}>
          {tr("agentNewChat")}
        </button>
        {chatFail && <FailLine fail={chatFail} testId="agent-new-chat-error" />}
      </section>
    </div>
  );
}

/** Модель агента: что действует, «Сменить модель ▾» с выбором на месте, «Вернуть к умолчанию» (Т05.04, как у чата 3.19). */
function AgentModel({
  agent,
  conns,
  onAgent,
}: {
  agent: Agent;
  conns: LlmConnection[] | null;
  onAgent: (a: Agent) => void;
}): ReactNode {
  const { tr } = useApp();
  const modelCache = useModelCache();
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState<PickerValue>(EMPTY_PICK);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AgentFail | null>(null);
  const missing = agent.connectionMissing;
  const own = !missing && agent.connectionId !== null && agent.model !== null;
  const source = missing ? "missing" : own ? "own" : "default";
  const shown = open || missing;

  useEffect(() => {
    if (!shown) return;
    setFail(null);
    setPick(own && agent.connectionId && agent.model ? { connectionId: agent.connectionId, model: agent.model } : EMPTY_PICK);
    // Начать с текущего выбора — в момент открытия.
  }, [shown]);

  const apply = async (act: () => Promise<Agent>): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      onAgent(await act());
      setOpen(false);
    } catch (err) {
      if (!signedOut(err)) setFail(agentFail(err));
    } finally {
      setBusy(false);
    }
  };

  const save = (): void => {
    const choice = choiceOf(pick);
    if (choice === "incomplete") return setFail({ code: "pick-model", field: "model" });
    void apply(() => (choice === null ? deleteAgentModel(agent.id) : putAgentModel(agent.id, choice)));
  };

  return (
    <section className="agent-block chat-model-bar" data-testid="agent-model" data-source={source} aria-labelledby="agent-model-title">
      <h2 id="agent-model-title">{tr("chatModel")}</h2>
      <div className="chat-model-row">
        <span className="chat-model-current" data-testid="agent-model-current">
          {agentModelText(agent, conns, tr)}
          {own && ` — ${tr("agentModelOwn")}`}
        </span>
        {!missing && (
          <button type="button" data-testid="agent-model-change" aria-expanded={shown} onClick={() => setOpen(!shown)}>
            {tr("chatModelChange")} ▾
          </button>
        )}
        {(own || missing) && (
          <button type="button" data-testid="agent-model-reset" disabled={busy} onClick={() => void apply(() => deleteAgentModel(agent.id))}>
            {tr("chatModelReset")}
          </button>
        )}
      </div>
      {missing && (
        <p className="notice" role="alert" data-testid="agent-model-missing">
          {tr("agentModelMissing")}
        </p>
      )}
      {shown && (
        <div className="chat-model-pick">
          <ModelPicker
            ids={{
              connection: "agent-model-connection",
              model: "agent-model-select",
              loading: "agent-model-loading",
              error: "agent-model-list-error",
            }}
            conns={conns}
            cache={modelCache}
            value={pick}
            onChange={(v) => {
              setPick(v);
              setFail(null);
            }}
          />
          <div className="actions">
            <button type="button" className="primary" data-testid="agent-model-save" disabled={busy} onClick={save}>
              {tr("chatModelSave")}
            </button>
            {!missing && (
              <button
                type="button"
                data-testid="agent-model-cancel"
                onClick={() => {
                  setOpen(false);
                  setFail(null);
                }}
              >
                {tr("chatCreateCancel")}
              </button>
            )}
          </div>
        </div>
      )}
      {fail && <FailLine fail={fail} testId="agent-model-error" />}
    </section>
  );
}
