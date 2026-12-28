// Комп (Э23) и чат с агентом (Э24), окно «Новый чат» (Э28) — карточка 3.5; Т01.06, Т05.01, Т05.03, Т05.05, Т05.24.
// Сервер — карточка 3.4, договор адресов #186 (7904831906; поправка 7904836603: позиция «что нового» непрозрачна —
// экран только возвращает серверу полученное значение). Метки data-testid — договор в #187 (7905121806, 7905133988,
// 7909151702). Ответ модели — недоверенные данные: выводится через ./markdown, без HTML из текста.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  ApiError,
  createChat,
  deleteChatModel,
  getAgents,
  getChat,
  getChatNews,
  getChats,
  getMessages,
  getMessageUpdates,
  openThing,
  putChatModel,
  putArchived,
  putChatRead,
  acceptMessage,
  cancelWaiting,
  FILES_PER_MESSAGE,
  sendMessage,
  sendWaiting,
  stopChat,
  type Agent,
  type AnswerCut,
  type AnswerScope,
  type Chat,
  type ChatMessage,
  type ChatNews,
  type CodeWork,
  type FileUnread,
  type ForOthers,
  type MessageSkill,
  type Proposal,
  type Refusal,
  type ClosedThing,
  type FilePart,
  type ModelSource,
  type Skill,
  type SkillStop,
  type SkillUsed,
  type LlmConnection,
  type ChatLimit,
  type MessageStatus,
  type MessagesCursor,
  type MessagesPage,
  type SystemEvent,
  type WaitingMessage,
} from "./api";
import { AccessRequestCard, isAccessEvent, NoAccess } from "./access-request";
import { ChatAccess } from "./chat-access";
import { ArchivedLine, ChatMenu, isMine } from "./chat-archive";
import { AgentsBlock, agentPath } from "./agents";
import { AnswerForOthers, ClosedAnswer } from "./answer-access";
import { useApp } from "./app-context";
import { FilesUnread, helpsAnotherModel } from "./files-unread";
import { askedFiles, FileOrigin } from "./file-origin";
import { AttachButton, AttachmentList, FilesNotSent, MessageFile, useAttachments } from "./attachments";
import type { Key } from "./i18n";
import { Link, Page } from "./layout";
import { MODELS_PATH } from "./models-path";
import { ChatLimitLine, dateTime } from "./llm-limits";
import { Markdown } from "./markdown";
import {
  choiceError,
  choiceOf,
  choiceText,
  DefaultLine,
  defaultOf,
  EMPTY_PICK,
  modelLabel,
  ModelPicker,
  PROVIDER_REASONS,
  useConnections,
  useModelCache,
  type ChoiceError,
  type PickerValue,
} from "./chat-model";
import { CodeLine, workKey } from "./code-run";
import { AnswerMark, EditBar, NotAccepted, RetryButton, requestOf, withoutRefused } from "./not-accepted";
import { capped, eventLink, eventText, fill } from "./notification-text";
import { CHAT_ARCHIVED, signedOut, useNotifications, useVisible } from "./notifications-context";
import { ProposalCard } from "./proposal";
import { navigate, replace, useSearch } from "./router";
import { TaskPlan } from "./task-plan";
import { leavesItself, returned, typedAfter, Waiting } from "./waiting";
import { ChatSkillsButton, CreateSkills, MissedSkills, turnOnChosen } from "./chat-skills";
import { SkillStops, usedAfter, withoutKey, type SkillCtx } from "./skill-always";
import { SkillsUsed } from "./skills-used";
import { addNamed, namedAfter, namedFail, NamedInField, NamedOf, namedStop, useSlashMenu, type NamedFail, type NamedSkill } from "./named-skills";

export const COMP_PATH = "/cabinet/comp";
export const CHAT_PREFIX = "/cabinet/comp/chats/";
export const chatPath = (id: string): string =>
  `${CHAT_PREFIX}${encodeURIComponent(id)}`;
/** Архив чатов (6.132). Чат, открытый оттуда, помнит это в адресе: слева остаётся архив, туда же ведёт «назад». */
export const ARCHIVE_PATH = "/cabinet/comp/archive";
const fromArchive = (search: string): boolean => new URLSearchParams(search).get("from") === "archive";
const DATA_PATH = "/system/data";
const CABINET: Key = "cabinetTitle";

/** Причины ошибки ответа и отправки (договор #187 7905121806 + interrupted 7905133988 + no-model 7909151702;
 * address-refused — 3.6, #194 7909152402 п. 4; экран — 3.18, #203 7913428893 п. 3). */
export const CHAT_ERRORS = [
  "bad-key",
  "no-funds",
  "model-unavailable",
  "rate-limited",
  "provider-unavailable",
  "other",
  "interrupted",
  "no-connection",
  "no-model",
  "personal-closed",
  "not-created",
  "too-many",
  "address-refused",
  "limit-reached",
  "no-price",
  "failed",
] as const;
export type ChatError = (typeof CHAT_ERRORS)[number] | "busy" | "bad-request" | "not-retryable";

/** Причина из сообщения или ответа сервера → код на экране; всё, чего нет в списке, — failed.
 * limit-reached и no-price — 3.9 (#214 7919982824 пп. 4–5), экран — 3.20 (#217 7923476060 п. 4). */
export function chatReason(code: string | null | undefined): ChatError {
  return (CHAT_ERRORS as readonly string[]).includes(code ?? "")
    ? (code as ChatError)
    : "failed";
}

/** Отказ на создание чата или смену модели: сначала коды чата (#186), затем отказы выбора модели (3.7). */
export function createError(err: unknown): ChoiceError {
  const c = chatRequestError(err);
  if (c === "too-many" || c === "personal-closed" || c === "not-created" || c === "bad-request")
    return c;
  return choiceError(err);
}

/** Отказ на запрос → код. 409/423/429/400 — по договору #186; прочее, включая сеть, — failed. */
export function chatRequestError(err: unknown): ChatError {
  if (!(err instanceof ApiError)) return "failed";
  if (err.status === 429) return "too-many";
  if (err.status === 423) return "personal-closed";
  if (
    err.status === 409 &&
    (err.code === "busy" ||
      err.code === "no-connection" ||
      err.code === "no-model" ||
      err.code === "not-created" ||
      err.code === "no-price" ||
      err.code === "not-retryable")
  )
    return err.code;
  if (err.status === 400 && err.code === "bad-request") return "bad-request";
  return "failed";
}

const textOf = (m: ChatMessage): string =>
  m.parts
    .map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : ""))
    .join("");
/** Личный файл в открытом чате (5.15, Т05.32): другим приходит только отметка, без имени. */
const personalFilesOf = (m: ChatMessage): number => m.parts.filter((p) => p.type === "personal-file").length;
const filesOf = (m: ChatMessage): FilePart[] => m.parts.filter((p): p is FilePart => p.type === "file" && "fileId" in p);

interface Msg {
  id: string;
  seq: number;
  role: ChatMessage["role"];
  status: MessageStatus;
  error: string | null;
  text: string;
  /** Непрозрачная позиция для «что нового» (поправка 7904836603). */
  position: number;
  model: string | null;
  provider: string | null;
  /** Лимит на момент отказа: из ответа отправки (3.20) или из истории (3.24); scope — чей (3.21). */
  limit?: ChatLimit;
  /** Записи памяти, использованные в ответе (3.13), и созданные в нём агенты (3.14) — экран 3.23. */
  memoryUsed?: { ref: string; title: string }[];
  skillsUsed?: SkillUsed[];
  /** Скиллы, названные у этого сообщения (6.79). */
  skills?: MessageSkill[];
  /** Предписанные скиллы, без которых дан ответ (6.57): приходят только в истории. */
  skillStop?: SkillStop[];
  agentsCreated?: { id: string; name: string }[];
  /** Ответ оборван у поставщика (3.27). */
  cut?: AnswerCut;
  /** Событие Системы вместо текста (4.2) и когда оно случилось. */
  event?: SystemEvent;
  createdAt?: string;
  filesUnread?: FileUnread[];
  /** Файлы сообщения и те, что поставщик не принял (5.7). */
  files?: FilePart[];
  personalFiles?: number;
  filesNotSent?: string[];
  /** Предложения агента под ответом (5.13): приходят, как и созданные агенты, только в истории. */
  proposals?: Proposal[];
  /** Ответ закрыт от смотрящего (5.32): пришло только место, без текста и причины. */
  closed?: boolean;
  /** Спросившему: закрыт ли ответ от читателей чата (5.32); приходит только в истории. */
  forOthers?: ForOthers;
  /** Ответ не принят (6.48): почему, можно ли изменить запрос; edited — запрос отправлен в новом виде. */
  notAccepted?: Refusal[];
  canRetry?: boolean;
  edited?: boolean;
  checking?: boolean;
  redone?: number;
  canAccept?: boolean;
  acceptedByPerson?: boolean;
  /** Агент считает кодом (6.68). */
  code?: CodeWork | null;
  codeRun?: { status: string } | null;
}

/** Сколько раз и с какой паузой спросить, ушли ли ждущие: между концом ответа и их уходом сервер занят (6.63). */
const LEAVE_TRIES = 20;
const LEAVE_PAUSE_MS = 700;

const openMsg = (m: ChatMessage): Msg => ({
  id: m.id,
  seq: m.seq,
  role: m.role,
  status: m.status,
  error: m.errorReason,
  text: textOf(m),
  files: filesOf(m),
  personalFiles: personalFilesOf(m),
  position: m.position,
  model: m.model,
  provider: m.provider,
  ...(m.memoryUsed ? { memoryUsed: m.memoryUsed } : {}),
  ...(m.skillsUsed ? { skillsUsed: m.skillsUsed } : {}),
  ...(m.skills ? { skills: m.skills } : {}),
  ...(m.skillStop ? { skillStop: m.skillStop } : {}),
  ...(m.agentsCreated ? { agentsCreated: m.agentsCreated } : {}),
  ...(m.event ? { event: m.event } : {}),
  ...(m.limit ? { limit: m.limit } : {}),
  ...(m.cut ? { cut: m.cut } : {}),
  ...(m.filesUnread ? { filesUnread: m.filesUnread } : {}),
  ...(m.filesNotSent ? { filesNotSent: m.filesNotSent } : {}),
  ...(m.proposals ? { proposals: m.proposals } : {}),
  ...(m.forOthers ? { forOthers: m.forOthers } : {}),
  ...(m.notAccepted ? { notAccepted: m.notAccepted } : {}),
  ...(m.canRetry === undefined ? {} : { canRetry: m.canRetry }),
  ...(m.edited ? { edited: true } : {}),
  ...(m.checking ? { checking: true } : {}),
  ...(m.redone ? { redone: m.redone } : {}),
  ...(m.canAccept === undefined ? {} : { canAccept: m.canAccept }),
  ...(m.acceptedByPerson ? { acceptedByPerson: true } : {}),
  ...(m.code ? { code: m.code } : {}),
  ...(m.codeRun ? { codeRun: m.codeRun } : {}),
  createdAt: m.createdAt,
});

/** У закрытого ответа остаётся только место: что бы ни пришло рядом, на экран оно не попадёт. */
const closedMsg = ({ id, seq, role, status, position, createdAt }: ChatMessage): Msg => ({ id, seq, role, status, position, createdAt, error: null, text: "", model: null, provider: null, closed: true });

const toMsg = (m: ChatMessage): Msg => (m.parts.some((p) => p.type === "closed-answer") ? closedMsg(m) : openMsg(m));

/** Изменить запрос можно только у последнего ответа чата (Т07.20). */
const noRetry = (m: Msg): Msg => (m.canRetry ? { ...m, canRetry: false } : m);
/** Правка прежнего запроса (Т07.50): своё поле, набранное раньше ждёт отмены или отправки. */
interface Edit {
  answer: Msg;
  asked: Msg;
  text: string;
  skills: NamedSkill[];
}

/** Отправлено то же самое — пометки «изменено» нет, как и на сервере (#323 7989436725). Поменялись только скиллы — тоже нет: о них другим знать нельзя. */
const changed = (e: Edit, files: readonly string[]): boolean => {
  const before = (e.asked.files ?? []).map((f) => f.fileId);
  return e.text !== e.asked.text || before.length !== files.length || before.some((f) => !files.includes(f));
};

/** Добавить сообщения, которых ещё нет: одно и то же может прийти и ответом на отправку, и догрузкой. */
const addNew = (prev: Msg[], more: Msg[]): Msg[] =>
  [...prev, ...more.filter((m) => !prev.some((x) => x.id === m.id))].sort((a, b) => a.seq - b.seq);

/**
 * Новое в чужом чате (5.36): изменившиеся сообщения встают на место или в конец; «Пишет…», которого нет ни среди них, ни
 * среди идущих, уходит — ответ этому читателю не показывается совсем (Т05.28). Раньше показанного — не добавляется.
 */
export function withNews(prev: Msg[], news: Pick<ChatNews, "messages" | "writing">): Msg[] {
  const fresh = new Map(news.messages.map((m) => [m.id, toMsg(m)]));
  const first = prev[0]?.seq ?? 0;
  const kept = prev.filter((m) => m.status !== "streaming" || fresh.has(m.id) || news.writing.includes(m.id));
  return addNew(kept.map((m) => fresh.get(m.id) ?? m), [...fresh.values()].filter((m) => m.seq > first));
}

/** Название чата: у чата уведомлений сервер хранит код, слово на языке смотрящего даёт экран (4.1, решение 7944334934). */
const titleOf = (c: Chat, tr: (k: Key) => string): string =>
  c.system ? tr("notifications") : (c.title ?? tr("chatUntitled"));

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

/** Узкий экран (телефон, ≤640 px): список и чат — отдельные виды (#187 7905121806). */
function useNarrow(): boolean {
  const query = "(max-width: 640px)";
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = (): void => setNarrow(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

// ——— Список чатов (Э23) ———

function ChatList({
  activeId,
  version,
  archive,
}: {
  activeId: string | null;
  version: number;
  /** Архив на месте обычного списка: без «Новый чат» и чата уведомлений. */
  archive: boolean;
}): ReactNode {
  const { tr } = useApp();
  const { version: unreadVersion } = useNotifications();
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [system, setSystem] = useState<Chat | null>(null);
  // Сколько страниц показано: перечитывая список, вернуть столько же, иначе «Ещё» сворачивалось бы само.
  const pages = useRef(1);
  const [cursor, setCursor] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const first = await getChats(undefined, archive);
        const all = [...first.chats];
        let next = first.nextCursor;
        for (let got = 1; next !== null && got < pages.current && alive; got++) {
          const r = await getChats(next, archive);
          all.push(...r.chats.filter((c) => !all.some((x) => x.id === c.id)));
          next = r.nextCursor;
        }
        if (!alive) return;
        setChats(all);
        setSystem(first.notifications?.chat ?? null);
        setCursor(next);
        setLocked(first.titlesLocked);
        setFailed(false);
      } catch (err) {
        if (alive && !signedOut(err)) setFailed(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [version, unreadVersion, archive]);

  const more = async (): Promise<void> => {
    if (!cursor) return;
    try {
      const r = await getChats(cursor, archive);
      setChats((prev) => [
        ...(prev ?? []),
        ...r.chats.filter((c) => !(prev ?? []).some((x) => x.id === c.id)),
      ]);
      setCursor(r.nextCursor);
      pages.current++;
    } catch (err) {
      if (!signedOut(err)) setFailed(true);
    }
  };

  return (
    <aside
      className="comp-list"
      data-testid={archive ? "comp-archive-list" : "comp-chat-list"}
      aria-label={tr(archive ? "compArchive" : "compMyChats")}
    >
      {system && (
        <p className="comp-chats">
          <ChatLink chat={system} active={system.id === activeId} testId="comp-notifications" unreadId="comp-notifications-unread" />
        </p>
      )}
      <div className="comp-list-head">
        <h2>{tr(archive ? "compArchive" : "compMyChats")}</h2>
        {archive ? (
          <Link to={COMP_PATH} testId="comp-archive-back">
            {tr("compMyChats")}
          </Link>
        ) : (
          <button
            type="button"
            className="primary"
            data-testid="comp-new-chat"
            aria-expanded={creating}
            onClick={() => setCreating((v) => !v)}
          >
            {tr("compNewChat")}
          </button>
        )}
      </div>
      {failed && (
        <p role="alert" className="save-error" data-testid="comp-chats-error">
          {tr("compChatsError")}
        </p>
      )}
      {locked && (
        <p className="hint" data-testid="comp-chats-locked">
          {tr("compChatsLocked")}
        </p>
      )}
      {chats !== null && chats.length === 0 && !failed && (
        <p className="empty" data-testid={archive ? "comp-archive-empty" : "comp-chats-empty"}>
          {tr(archive ? "compArchiveEmpty" : "compChatsEmpty")}
        </p>
      )}
      {chats !== null && chats.length > 0 && (
        <ul className="list comp-chats">
          {chats.map((c) => (
            <li key={c.id}>
              <ChatLink
                chat={c}
                archive={archive}
                active={c.id === activeId}
                testId={archive ? "comp-archived-chat" : "comp-chat"}
                unreadId={archive ? "comp-archived-chat-unread" : "comp-chat-unread"}
              />
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <button
          type="button"
          data-testid={archive ? "comp-archive-more" : "comp-chats-more"}
          onClick={() => void more()}
        >
          {tr("compChatsMore")}
        </button>
      )}
      {!archive && (
        <p>
          <Link to={ARCHIVE_PATH} testId="comp-archive-open">
            {tr("compArchive")}
          </Link>
        </p>
      )}
      {creating && <CreateChat onClose={() => setCreating(false)} />}
    </aside>
  );
}

/** Строка списка: название, «Пишет…» и отметка непрочитанного (Т14.01). */
function ChatLink({
  chat: c,
  archive = false,
  active,
  testId,
  unreadId,
}: {
  chat: Chat;
  archive?: boolean;
  active: boolean;
  testId: string;
  unreadId: string;
}): ReactNode {
  const { tr } = useApp();
  const unread = c.unread ?? 0;
  const to = `${chatPath(c.id)}${archive ? "?from=archive" : ""}`;
  return (
    <a
      href={to}
      data-testid={testId}
      data-id={c.id}
      data-unread={unread}
      aria-current={active ? "page" : undefined}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(to);
      }}
    >
      <span className="comp-chat-title">{titleOf(c, tr)}</span>
      {c.runningMessageId && <span className="hint"> · {tr("chatTyping")}</span>}
      {unread > 0 && (
        <>
          <span className="sr-only"> {tr("unreadLabel")}: </span>
          <span className="unread" data-testid={unreadId}>
            {capped(unread)}
          </span>
        </>
      )}
    </a>
  );
}

/** Э28 «Новый чат» (окно над списком): на этапе 3 — название (по желанию); модель берётся из настроек «Модели» (карточка 3.4). */
function CreateChat({ onClose }: { onClose: () => void }): ReactNode {
  const { tr, me } = useApp();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChoiceError | null>(null);
  const [pick, setPick] = useState<PickerValue>(EMPTY_PICK);
  const [skills, setSkills] = useState<Skill[]>([]);
  const { conns } = useConnections();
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
    const choice = choiceOf(pick);
    if (choice === "incomplete") {
      setError("pick-model");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const chat = await createChat(title.trim() || undefined, choice ?? undefined);
      await turnOnChosen(chat.id, skills);
      navigate(chatPath(chat.id));
    } catch (err) {
      if (signedOut(err)) return;
      setError(createError(err));
      setBusy(false);
    }
  };
  return (
    // Окно без затемнения: лежит над списком, остальной экран доступен; Esc и «Отмена» закрывают.
    <section
      className="dialog chat-create"
      role="dialog"
      aria-labelledby="chat-create-title"
      data-testid="chat-create"
    >
      <h2 id="chat-create-title">{tr("chatCreateTitle")}</h2>
      <form noValidate onSubmit={(e) => void submit(e)}>
        <label className="field">
          {tr("chatCreateName")}
          <input
            data-testid="chat-create-name"
            type="text"
            maxLength={200}
            autoComplete="off"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <DefaultLine conns={conns} testId="chat-create-default" />
        <ModelPicker
          ids={{
            connection: "chat-create-connection",
            model: "chat-create-model",
            loading: "chat-create-model-loading",
            error: "chat-create-model-error",
          }}
          conns={conns}
          cache={modelCache}
          value={pick}
          onChange={(v) => {
            setPick(v);
            setError(null);
          }}
        />
        <p className="hint">{tr("chatCreateHint")}</p>
        <CreateSkills chosen={skills} onChange={setSkills} />
        {error && (
          <div
            role="alert"
            className="save-error"
            data-testid="chat-create-error"
            data-error={error}
            {...(error === "unknown-connection"
              ? { "data-field": "connectionId" }
              : error === "unknown-model" ||
                  error === "pick-model" ||
                  error === "no-price"
                ? { "data-field": "model" }
                : {})}
          >
            <p>
              {tr(
                error === "personal-closed"
                  ? "chatClosed"
                  : error === "not-created"
                    ? "chatNotCreated"
                    : choiceText(error),
              )}
            </p>
            {error === "not-created" && me.canOpenSystem && (
              <Link to={DATA_PATH} testId="chat-create-not-created-link">
                {tr("chatNotCreatedLink")}
              </Link>
            )}
          </div>
        )}
        <div className="actions">
          <button
            type="submit"
            className="primary"
            data-testid="chat-create-submit"
            disabled={busy}
          >
            {tr("chatCreateSubmit")}
          </button>
          <button
            type="button"
            data-testid="chat-create-cancel"
            onClick={onClose}
          >
            {tr("chatCreateCancel")}
          </button>
        </div>
      </form>
    </section>
  );
}

/** Прочие входы компа — общие чаты, проекты, создание процессов: свои экраны в других этапах (Т04.24). */
function CompOther(): ReactNode {
  const { tr } = useApp();
  return (
    <nav className="comp-other" aria-label={tr("compOther")}>
      <h2>{tr("compOther")}</h2>
      <ul className="list">
        <li>
          <Link to="/stub/chats" testId="comp-shared-chats">
            {tr("compChats")}
          </Link>
        </li>
        <li>
          <Link to="/stub/projects" testId="comp-projects">
            {tr("compProjects")}
          </Link>
        </li>
        <li>
          <Link to="/stub/processes" testId="comp-create-process">
            {tr("compProcesses")}
          </Link>
        </li>
      </ul>
    </nav>
  );
}

/** Э23 Комп: слева список своих чатов и «Новый чат» или архив (6.132); на широком экране справа — подсказка, на телефоне только список. */
export function CompScreen({ archive = false }: { archive?: boolean }): ReactNode {
  const { tr } = useApp();
  const narrow = useNarrow();
  return (
    <Page
      testId="screen-comp"
      title={tr("compTitle")}
      back={{
        fallback: "/cabinet",
        crumbs: [{ label: CABINET, to: "/cabinet" }, { label: "compTitle" }],
      }}
    >
      <div className="comp">
        <div className="comp-side">
          <ChatList key={String(archive)} activeId={null} version={0} archive={archive} />
          <AgentsBlock />
          <CompOther />
        </div>
        {!narrow && (
          <section className="comp-main comp-pick">
            <p className="empty">{tr("compPick")}</p>
          </section>
        )}
      </div>
    </Page>
  );
}

// ——— Чат (Э24) ———

type View =
  | "loading"
  | "ready"
  | "not-found"
  | "no-access"
  | "closed"
  | "not-created"
  | "error";
type Banner = "no-model" | "closed" | "not-created" | null;

/** Сообщение из адреса «?message=» (переход из журнала, 3.16/3.23): окно переписки вокруг него. */
const focusFrom = (search: string): string | null => new URLSearchParams(search).get("message");

export function ChatScreen({ id }: { id: string }): ReactNode {
  const { tr } = useApp();
  const narrow = useNarrow();
  const [chat, setChat] = useState<Chat | null>(null);
  const [view, setView] = useState<View>("loading");
  const [listVersion, setListVersion] = useState(0);
  const onActivity = useCallback(() => setListVersion((v) => v + 1), []);
  // Переход к другому сообщению того же чата (из центра уведомлений) открывает переписку заново вокруг него.
  // Адрес без ?message= переписку не трогает: его ставит сама отправка сообщения.
  const search = useSearch();
  const asked = focusFrom(search);
  const archive = fromArchive(search);
  const [pane, setPane] = useState({ id, focus: asked, n: 0 });
  if (pane.id !== id || (asked !== null && asked !== pane.focus)) {
    if (pane.id !== id) setChat(null);
    setView("loading");
    setPane({ id, focus: asked, n: pane.n + 1 });
  } else if (asked === null && pane.focus !== null) setPane({ ...pane, focus: null });
  const reopen = useCallback(() => {
    setView("loading");
    setPane((p) => ({ ...p, n: p.n + 1 }));
  }, []);
  const title = chat ? titleOf(chat, tr) : tr("chatCrumb");
  return (
    <Page
      testId="screen-chat"
      title={title}
      back={{
        fallback: COMP_PATH,
        crumbs: [
          { label: CABINET, to: "/cabinet" },
          { label: "compTitle", to: COMP_PATH },
          { label: "chatCrumb" },
        ],
      }}
    >
      <div className="comp">
        {!narrow && (
          <div className="comp-side">
            <ChatList key={String(archive)} activeId={id} version={listVersion} archive={archive} />
          </div>
        )}
        <ChatPane
          key={pane.n}
          id={id}
          focus={asked}
          narrow={narrow}
          fromArchive={archive}
          view={view}
          setView={setView}
          setChat={setChat}
          onActivity={onActivity}
          onOpened={reopen}
        />
      </div>
    </Page>
  );
}

interface PaneProps {
  id: string;
  /** Сообщение, к которому перешли; берётся один раз при открытии чата. */
  focus: string | null;
  narrow: boolean;
  /** Чат открыли из архива: туда и «назад». */
  fromArchive: boolean;
  view: View;
  setView: (v: View) => void;
  setChat: (c: Chat) => void;
  onActivity: () => void;
  /** Закрытый чат открыли, пока он был на экране: начать заново. */
  onOpened: () => void;
}

function ChatPane({
  id,
  focus: focusAsked,
  narrow,
  fromArchive: cameFromArchive,
  view,
  setView,
  setChat,
  onActivity,
  onOpened,
}: PaneProps): ReactNode {
  const { tr, lang, me } = useApp();
  const { version: unreadVersion, setCounters } = useNotifications();
  const visible = useVisible();
  const { conns, reload: reloadConns } = useConnections();
  const [chat, setChatLocal] = useState<Chat | null>(null);
  const chatNow = useRef(chat);
  const chatTurn = useRef({ asked: 0, applied: 0 });
  /** Показать чат. Спрошенный раньше последней перемены (сменили модель, перечитали позже) устарел: false. */
  const applyChat = useCallback(
    (c: Chat, turn = ++chatTurn.current.asked): boolean => {
      if (turn < chatTurn.current.applied) return false;
      chatTurn.current.applied = turn;
      chatNow.current = c;
      setChatLocal(c);
      setChat(c);
      return true;
    },
    [setChat],
  );
  // Писать и менять модель нельзя: чат чужой, открытый по доступу (5.5), или в архиве (6.132) — тогда и автору.
  const readOnly = chat?.canSend === false;
  const archived = chat?.archived === true;
  const foreign = chat !== null && !isMine(chat);
  /** В архив убрали только что, с этой страницы. */
  const [justArchived, setJustArchived] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveFailed, setArchiveFailed] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // Окно вокруг сообщения из журнала (3.16): nextAfter — курсор страницы новее; null — показан конец переписки.
  const [initialFocus] = useState(focusAsked);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [focusMissing, setFocusMissing] = useState(false);
  const [nextAfter, setNextAfter] = useState<number | null>(null);
  // Откуда спрашивать новое в чате (5.36); null — конец переписки ещё не показан.
  const [mark, setMark] = useState<string | null>(null);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const focusScrolled = useRef(false);
  const [banner, setBanner] = useState<Banner>(null);
  const [sendError, setSendError] = useState<ChatError | null>(null);
  /** Лимит, из-за которого изменённый запрос не ушёл. */
  const [sendLimit, setSendLimit] = useState<ChatLimit | null>(null);
  const [draft, setDraft] = useState("");
  const [edit, setEdit] = useState<Edit | null>(null);
  const input = edit ? edit.text : draft;
  /** Скиллы, названные у сообщения в поле (6.79). */
  const [draftSkills, setDraftSkills] = useState<NamedSkill[]>([]);
  const named = edit ? edit.skills : draftSkills;
  const [namedError, setNamedError] = useState<NamedFail | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [sending, setSending] = useState(false);
  /** Свои сообщения, которые ждут на сервере (6.63). */
  const [waiting, setWaiting] = useState<WaitingMessage[]>([]);
  const waitingNow = useRef<WaitingMessage[]>([]);
  const waitingRevision = useRef(0);
  const waitingTurn = useRef({ asked: 0, applied: 0 });
  const applyWaiting = useCallback((list: WaitingMessage[], turn = ++waitingTurn.current.asked): void => {
    // Ответ, спрошенный раньше последней перемены, устарел.
    if (turn < waitingTurn.current.applied) return;
    waitingTurn.current.applied = turn;
    waitingNow.current = list;
    setWaiting(list);
  }, []);
  /** Страница переписки; ждущие приходят с любой. */
  const readPage = useCallback(
    async (...args: [cursor?: number | MessagesCursor, limit?: number]): Promise<MessagesPage> => {
      const turn = ++waitingTurn.current.asked;
      const page = await getMessages(id, ...args);
      applyWaiting(page.waiting ?? [], turn);
      return page;
    },
    [id, applyWaiting],
  );
  /** Вещь, о которой возвращённое в поле сообщение (6.63): уходит с ним же; поле очистили — не о ней. */
  const about = useRef<string | undefined>(undefined);
  /** Отказ, у которого в тексте числа или своё слово: предел ждущих, файлы не помещаются в поле. */
  const [waitingError, setWaitingError] = useState<string | null>(null);
  // План задачи (6.46): перечитать, когда сервер назвал другое число tasksRevision и когда ответ закончен.
  const [planTick, setPlanTick] = useState(0);
  const planRevision = useRef<number | undefined>(undefined);
  const onPlanRevision = useCallback((n: number) => {
    planRevision.current = n === 0 ? undefined : n;
  }, []);
  const draftFiles = useAttachments(id);
  const editFiles = useAttachments(id);
  const files = edit ? editFiles : draftFiles;
  const [closedThing, setClosedThing] = useState<ClosedThing | null>(null);
  const shown = useRef(msgs);
  shown.current = msgs;
  const historyRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const prependRef = useRef<number | null>(null);
  const followers = useRef(new Map<string, AbortController>());
  const alive = useRef(new AbortController());

  useEffect(() => {
    const ctl = new AbortController();
    alive.current = ctl;
    const map = followers.current;
    return () => {
      ctl.abort();
      for (const f of map.values()) f.abort();
      map.clear();
    };
  }, []);

  const patch = useCallback(
    (msgId: string, f: (m: Msg) => Msg) =>
      setMsgs((prev) => prev.map((m) => (m.id === msgId ? f(m) : m))),
    [],
  );

  /** Взять сообщение из истории (after = seq − 1): записи памяти и созданные агенты приходят только там. */
  const reread = useCallback(
    async (msgId: string, seq?: number): Promise<void> => {
      try {
        const page = await readPage(seq === undefined ? { around: msgId } : { after: seq - 1 }, 1);
        const fresh = page.messages.find((x) => x.id === msgId);
        if (fresh)
          patch(msgId, (m) => ({
            ...m,
            ...(fresh.memoryUsed ? { memoryUsed: fresh.memoryUsed } : {}),
            ...(fresh.skillsUsed ? { skillsUsed: fresh.skillsUsed } : {}),
            ...(fresh.skillStop ? { skillStop: fresh.skillStop } : {}),
            ...(fresh.agentsCreated ? { agentsCreated: fresh.agentsCreated } : {}),
            ...(fresh.proposals ? { proposals: fresh.proposals } : {}),
            ...(fresh.forOthers ? { forOthers: fresh.forOthers } : {}),
            ...(fresh.notAccepted ? { notAccepted: fresh.notAccepted } : {}),
            ...(fresh.canRetry === undefined ? {} : { canRetry: fresh.canRetry }),
            ...(fresh.canAccept === undefined ? {} : { canAccept: fresh.canAccept }),
            ...(fresh.redone ? { redone: fresh.redone } : {}),
            ...(fresh.acceptedByPerson ? { acceptedByPerson: true } : {}),
            ...(fresh.codeRun ? { codeRun: fresh.codeRun } : {}),
            // Файл, который сделал код агента (6.68), приходит только в истории.
            files: filesOf(fresh),
            personalFiles: personalFilesOf(fresh),
          }));
      } catch (err) {
        signedOut(err);
      }
    },
    [readPage, patch],
  );

  /** Ответ раскрыли или закрыли обратно: перечитать его, а при «и следующие» — всё показанное после него. */
  const rereadAccess = useCallback(
    async ({ id: msgId, seq, forOthers }: Msg, scope: AnswerScope): Promise<void> => {
      const last = scope === "one" ? seq : Math.max(seq, ...msgs.map((m) => m.seq));
      let after: number | null = seq - 1;
      try {
        while (after !== null && after < last && !alive.current.signal.aborted) {
          const page: MessagesPage = await getMessages(id, { after }, scope === "one" ? 1 : undefined);
          const fresh = new Map(page.messages.map((m) => [m.id, toMsg(m)]));
          // Идущий ответ ведёт follow: его текст и позиция новее страницы.
          setMsgs((prev) => prev.map((m) => (m.status === "streaming" ? m : (fresh.get(m.id) ?? m))));
          after = page.nextAfter ?? null;
        }
      } catch (err) {
        // Действие уже записано, не дошло только перечитывание: показать хотя бы этот ответ по-новому.
        if (!signedOut(err)) patch(msgId, (m) => ({ ...m, forOthers: forOthers === "closed" ? "opened" : "closed" }));
      }
    },
    [id, msgs, patch],
  );
  /** Файлы сообщения — как их сейчас видит сервер. Не прочиталось — остаётся показанное: оно не хуже прежнего. */
  const rereadFiles = useCallback(
    async (msgId: string, seq: number): Promise<void> => {
      try {
        const fresh = (await getMessages(id, { after: seq - 1 }, 1)).messages.find((x) => x.id === msgId);
        if (fresh) patch(msgId, (m) => ({ ...m, files: filesOf(fresh) }));
      } catch (err) {
        signedOut(err);
      }
    },
    [id, patch],
  );

  const rereadChat = useCallback(async (): Promise<void> => {
    const { signal } = alive.current;
    try {
      // Пока читали, чат сменили на экране: прочитанное устарело, читаем ещё раз.
      for (let done = false; !done && !signal.aborted; ) {
        const turn = ++chatTurn.current.asked;
        const fresh = await getChat(id);
        done = signal.aborted || applyChat(fresh, turn);
      }
    } catch (err) {
      signedOut(err);
    }
  }, [id, applyChat]);
  /** Скилл могли закрыть, пока писался ответ: причина над полем берётся у сервера заново. */
  const [skillTurn, setSkillTurn] = useState(0);
  const stopsKnown = useRef(false);
  stopsKnown.current = chat?.skillStops !== undefined;
  const refreshStops = useCallback(async (): Promise<void> => {
    if (stopsKnown.current) await rereadChat();
  }, [rereadChat]);

  /** Догрузить ответы после этого сообщения: их начинает не отправка, а сам агент. */
  const goOn = useRef<(seq: number) => Promise<void>>(() => Promise.resolve());
  /** Ход ответа: «что нового» после позиции, пока ответ идёт (#186). Позицию берём только из ответов сервера. */
  const follow = useCallback(
    (msgId: string, after: number, seq: number) => {
      // Из чата ушли, пока догружалась лента: за ответом следить некому, иначе сервер счёл бы его увиденным.
      if (alive.current.signal.aborted || followers.current.has(msgId)) return;
      const ctl = new AbortController();
      followers.current.set(msgId, ctl);
      const signal = ctl.signal;
      const parent = alive.current.signal;
      parent.addEventListener("abort", () => ctl.abort());
      // Вкладку скрыли или вернули: текущий запрос оборвать и спросить с того же места, сказав серверу, смотрит ли
      // человек (4.1, п. 4). Иначе ответ, законченный при скрытой вкладке, остался бы без уведомления.
      let request = new AbortController();
      const onVisibility = (): void => request.abort();
      signal.addEventListener("abort", onVisibility);
      document.addEventListener("visibilitychange", onVisibility);
      void (async () => {
        let pos = after;
        let failures = 0;
        let next: string | null = null;
        // Что о подсчёте уже показано: изменилось — сервер отвечает сразу, а не ждёт текста (6.68).
        let code: CodeWork | null | undefined;
        let moved = false;
        while (!signal.aborted) {
          try {
            request = new AbortController();
            const u = await getMessageUpdates(id, msgId, pos, document.visibilityState === "hidden", request.signal, { tasks: planRevision.current, waiting: waitingRevision.current, code });
            if (u.tasksRevision !== undefined && u.tasksRevision !== planRevision.current) {
              planRevision.current = u.tasksRevision;
              setPlanTick((n) => n + 1);
            }
            if (u.waitingRevision !== undefined && u.waitingRevision !== waitingRevision.current) {
              waitingRevision.current = u.waitingRevision;
              // Очередь изменили здесь или в другой вкладке; закончился ответ — она читается ниже.
              if (u.status === "streaming") await readPage(undefined, 1).catch(signedOut);
              else moved = true;
            }
            failures = 0;
            pos = u.position;
            code = u.code;
            patch(msgId, (m) => ({
              ...m,
              text: u.reset ? u.text : m.text + u.text,
              position: u.position,
              status: u.status,
              error: u.errorReason,
              model: u.model ?? m.model,
              ...(u.cut ? { cut: u.cut } : {}),
              ...(u.limit ? { limit: u.limit } : {}),
              ...(u.filesUnread ? { filesUnread: u.filesUnread } : {}),
              ...(u.filesNotSent ? { filesNotSent: u.filesNotSent } : {}),
              ...(u.notAccepted ? { notAccepted: u.notAccepted } : {}),
              ...(u.canRetry === undefined ? {} : { canRetry: u.canRetry }),
              checking: u.checking === true,
              code: u.code ?? null,
              ...(u.codeRun === undefined ? {} : { codeRun: u.codeRun }),
            }));
            next = u.nextMessageId ?? null;
            if (u.status !== "streaming") break;
          } catch (err) {
            if (signal.aborted) break;
            if (request.signal.aborted) continue;
            if (signedOut(err)) break;
            if (err instanceof ApiError && err.status === 404) break;
            if (err instanceof ApiError && err.status === 423) {
              setBanner("closed");
              break;
            }
            failures++;
            // Предел частоты или сбой сети: подождать и спросить снова с той же позиции.
            await sleep(
              err instanceof ApiError && err.status === 429
                ? 5_000
                : Math.min(10_000, 1_000 * failures),
              signal,
            );
          }
        }
        followers.current.delete(msgId);
        document.removeEventListener("visibilitychange", onVisibility);
        if (signal.aborted) return;
        onActivity();
        // Число считается, пока идёт ответ: у следующего ответа оно своё.
        planRevision.current = undefined;
        setPlanTick((n) => n + 1);
        // «Готово» приходит раньше, чем ушли ждущие: спросить ещё раз, когда уйдут.
        const waited = moved || waitingNow.current.some((w) => w.problem === undefined);
        if (waited)
          await getMessageUpdates(id, msgId, pos, document.visibilityState === "hidden", signal, { next: true }).catch(signedOut);
        if (signal.aborted) return;
        await reread(msgId, seq);
        await refreshStops();
        // Агент пошёл к следующему пункту плана сам (6.62, Т07.49): его ответ встаёт ниже и показывается дальше.
        if (next !== null || waited) await goOn.current(seq);
      })();
    },
    [id, patch, onActivity, reread, readPage, refreshStops],
  );

  // Загрузка чата и последней страницы истории; идущий ответ продолжает показываться (Т05.05).
  useEffect(() => {
    let on = true;
    (async () => {
      let mine: boolean;
      try {
        const loaded = await getChat(id);
        if (!on) return;
        applyChat(loaded);
        mine = isMine(loaded);
      } catch (err) {
        if (!on || signedOut(err)) return;
        const e = err instanceof ApiError ? err : null;
        if (e?.status === 404) {
          // Чат закрыт для роли, но виден названием: вместо «не найдено» — «нет доступа» и запрос (Т11.24, Т11.27).
          const r = await openThing(id).catch(() => null);
          if (!on) return;
          if (r && "closed" in r && r.closed) {
            setClosedThing(r.closed);
            setView("no-access");
            return;
          }
        }
        setView(
          e?.status === 404
            ? "not-found"
            : e?.status === 423
              ? "closed"
              : e?.status === 409 && e.code === "not-created"
                ? "not-created"
                : "error",
        );
        return;
      }
      try {
        let page: MessagesPage | null = null;
        if (initialFocus) {
          try {
            page = await readPage({ around: initialFocus });
          } catch (err) {
            // Сообщения нет (удалено или не этого чата): открыть чат как обычно и сказать об этом (#238 7938010821).
            if (!(err instanceof ApiError && err.status === 404)) throw err;
            if (on) setFocusMissing(true);
          }
        }
        if (page === null) page = await readPage();
        if (!on) return;
        const list = page.messages.map(toMsg).reverse();
        setMsgs(list);
        setNextBefore(page.nextBefore);
        setNextAfter(page.nextAfter ?? null);
        setMark(page.mark ?? null);
        if (page.focus) {
          setFocusId(page.focus);
          stickRef.current = false;
        }
        setView("ready");
        // В чужом чате ход ответа не отдаётся (5.5): его начало и конец приходят новостями.
        const going = list.filter((m) => m.role === "agent" && m.status === "streaming" && mine);
        for (const m of going) follow(m.id, m.position, m.seq);
        // Открыли между концом ответа и уходом ждущих.
        if (going.length === 0 && (page.nextAfter ?? null) === null && waitingNow.current.some(leavesItself)) void goOn.current(list.at(-1)?.seq ?? 0);
      } catch (err) {
        if (!on || signedOut(err)) return;
        const e = err instanceof ApiError ? err : null;
        setView(
          e?.status === 423
            ? "closed"
            : e?.status === 409 && e.code === "not-created"
              ? "not-created"
              : e?.status === 404
                ? "not-found"
                : "error",
        );
      }
    })();
    return () => {
      on = false;
    };
  }, [id, follow, applyChat, setView, initialFocus, readPage]);

  /** Т05.03: страница истории раньше самой ранней показанной. */
  const loadOlder = useCallback(async () => {
    if (nextBefore === null || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await readPage(nextBefore);
      const older = page.messages.map(toMsg).reverse();
      prependRef.current = historyRef.current?.scrollHeight ?? null;
      setMsgs((prev) => [
        ...older.filter((m) => !prev.some((x) => x.id === m.id)),
        ...prev,
      ]);
      setNextBefore(page.nextBefore);
    } catch (err) {
      if (!signedOut(err)) setSendError(chatRequestError(err));
    } finally {
      setLoadingOlder(false);
    }
  }, [readPage, nextBefore, loadingOlder]);

  /** Окно из журнала: страница новее показанной (after). Возвращает курсор следующей; null — дошли до конца. */
  const loadNewer = useCallback(
    async (from: number | null = nextAfter): Promise<number | null> => {
      if (from === null) return null;
      const page = await readPage({ after: from });
      const newer = page.messages.map(toMsg).reverse();
      setMsgs((prev) => addNew(prev, newer));
      const next = page.nextAfter ?? null;
      setNextAfter(next);
      if (page.mark !== undefined) setMark(page.mark);
      for (const m of newer)
        if (m.role === "agent" && m.status === "streaming" && !foreign) follow(m.id, m.position, m.seq);
      return next;
    },
    [readPage, nextAfter, follow, foreign],
  );
  /** Показанная переписка заново, до самого конца: закрытое становится прямоугольником, заменённое уходит. */
  const rereadShown = useCallback(async (): Promise<void> => {
    const known = new Set(shown.current.map((m) => m.id));
    const first = shown.current[0]?.seq ?? null;
    const fresh: ChatMessage[] = [];
    let after = first === null ? null : first - 1;
    do {
      const page: MessagesPage = await getMessages(id, after === null ? undefined : { after });
      fresh.push(...page.messages.toReversed());
      if (after === null) setNextBefore(page.nextBefore);
      after = page.nextAfter ?? null;
    } while (after !== null);
    if (alive.current.signal.aborted) return;
    setMsgs((prev) => {
      const now = new Map(prev.map((m) => [m.id, m]));
      // Идущий ответ ведёт follow: его текст новее ленты. Законченный, пока читали, снова идущим не становится.
      const list = fresh.map((m) => {
        const was = now.get(m.id);
        return was && (m.status === "streaming" || followers.current.has(m.id)) ? was : toMsg(m);
      });
      // Пришедшее, пока читали ленту, остаётся: в ней его ещё могло не быть.
      return addNew(list, prev.filter((m) => !known.has(m.id)));
    });
    for (const m of fresh)
      if (m.role === "agent" && m.status === "streaming" && !foreign && !known.has(m.id)) follow(m.id, m.position, m.seq);
  }, [id, foreign, follow]);
  /** Чат убрали в архив или вернули, здесь или в другой вкладке: меняются и он сам, и ждущие, и что можно с ответами. */
  const rereadAll = useCallback(async (): Promise<void> => {
    await rereadChat();
    await readPage(undefined, 1);
    await rereadShown();
  }, [rereadChat, readPage, rereadShown]);
  // Действие отказано: чат уже в архиве (409 archived). Причиной служит сам архивный вид, красной строки нет.
  useEffect(() => {
    const on = (e: Event): void => {
      e.preventDefault();
      // Отказ уже сказал главное: архив виден сразу, даже если перечитать чат не выйдет.
      const known = chatNow.current;
      if (known) applyChat({ ...known, archived: true, canSend: false });
      rereadAll().catch(signedOut);
    };
    window.addEventListener(CHAT_ARCHIVED, on);
    return () => window.removeEventListener(CHAT_ARCHIVED, on);
  }, [rereadAll, applyChat]);
  // Сказанное над полем ввода относилось к отправке, а её больше нет.
  useEffect(() => {
    if (!archived) return;
    setSendError(null);
    setWaitingError(null);
    setPickerOpen(false);
    setBanner((b) => (b === "no-model" ? null : b));
  }, [archived]);

  // Новое в чате (5.36, Т05.53). Чужой открытый: сообщение, «Пишет…» и готовый ответ приходят сами. Свой: только
  // «перечитай» — закрылся показанный ответ; ход своего ответа ведёт follow. Скрытая вкладка не ждёт.
  const listening = view === "ready" && visible && mark !== null;
  const markRef = useRef(mark);
  markRef.current = mark;
  useEffect(() => {
    if (!listening) return;
    const ctl = new AbortController();
    const { signal } = ctl;
    void (async () => {
      let failures = 0;
      while (!signal.aborted && markRef.current !== null) {
        try {
          const news = await getChatNews(id, markRef.current, signal);
          if (news.reload) await rereadAll();
          if (signal.aborted) return;
          if (!news.reload && foreign) setMsgs((prev) => withNews(prev, news));
          failures = 0;
          setMark(news.mark);
          markRef.current = news.mark;
        } catch (err) {
          if (signal.aborted || signedOut(err)) return;
          const e = err instanceof ApiError ? err : null;
          // Доступ забрали: дальше то же, что при открытии такого чата, — «нет чата» или запрос доступа.
          if (e?.status === 404) return onOpened();
          if (e?.status === 423) return setBanner("closed");
          failures++;
          await sleep(e?.retryAfter !== undefined ? e.retryAfter * 1_000 : Math.min(10_000, 1_000 * failures), signal);
        }
      }
    })();
    return () => ctl.abort();
  }, [id, listening, foreign, rereadAll, onOpened]);

  const showNewer = useCallback(async () => {
    if (nextAfter === null || loadingNewer) return;
    setLoadingNewer(true);
    try {
      await loadNewer();
    } catch (err) {
      if (!signedOut(err)) setSendError(chatRequestError(err));
    } finally {
      setLoadingNewer(false);
    }
  }, [nextAfter, loadingNewer, loadNewer]);

  // Сообщение из журнала: один раз — в середину видимой части истории.
  useLayoutEffect(() => {
    if (focusId === null || focusScrolled.current) return;
    const el = historyRef.current?.querySelector<HTMLElement>(
      `[data-testid="chat-message"][data-id="${CSS.escape(focusId)}"]`,
    );
    if (!el) return;
    focusScrolled.current = true;
    el.scrollIntoView({ block: "center" });
  }, [focusId, msgs]);

  // Прокрутка: после подгрузки старых — на прежнем месте; новый текст внизу — следом, если человек был внизу.
  useLayoutEffect(() => {
    const el = historyRef.current;
    if (!el) return;
    if (focusId !== null && !focusScrolled.current) return;
    if (prependRef.current !== null) {
      el.scrollTop += el.scrollHeight - prependRef.current;
      prependRef.current = null;
    } else if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [msgs, waiting]);

  // Поворот телефона или смена размера окна: кто был внизу, остаётся внизу (иначе идущий ответ уходит под поле ввода).
  useEffect(() => {
    const el = historyRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (stickRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [view]);

  const onScroll = (): void => {
    const el = historyRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    // Пока конец переписки не показан, «следовать вниз» не за чем: внизу — догрузка новее.
    stickRef.current = bottom && nextAfter === null;
    if (el.scrollTop <= 0 && nextBefore !== null) void loadOlder();
    if (bottom && nextAfter !== null && focusScrolled.current) void showNewer();
  };

  const running = msgs.some(
    (m) => m.role === "agent" && m.status === "streaming",
  );
  // «Последний ответ» — только когда показан конец переписки (в окне из журнала последний показанный — не последний).
  const lastAgentId =
    nextAfter === null ? (msgs.findLast((m) => m.role === "agent")?.id ?? null) : null;

  // Чат на экране и вкладка видна — прочитано всё до последнего законченного сообщения (#247 7944376979 п. 6).
  // Не записалось — чат работает, повтор при следующем поводе: новое сообщение, перемена счётчиков, возвращение на вкладку.
  const lastDone = msgs.findLast((m) => m.role !== "person" && m.status !== "streaming")?.id ?? null;
  const readUpTo = useRef<string | null>(null);
  useEffect(() => {
    if (view !== "ready" || !visible || lastDone === null || readUpTo.current === lastDone) return;
    putChatRead(id, lastDone).then(
      (counters) => {
        readUpTo.current = lastDone;
        setCounters(counters);
        onActivity();
      },
      (err: unknown) => {
        signedOut(err);
      },
    );
  }, [id, view, visible, lastDone, unreadVersion, setCounters, onActivity]);

  // Новое после этого сообщения. Ждущие уходят не в тот же миг: спрашивать, пока не ушли или не названа причина.
  useEffect(() => {
    goOn.current = async (seq) => {
      const signal = alive.current.signal;
      for (let i = 0; i < LEAVE_TRIES && !signal.aborted; i++) {
        if (i > 0) await sleep(LEAVE_PAUSE_MS, signal);
        try {
          await loadNewer(seq);
        } catch (err) {
          if (signedOut(err)) return;
        }
        // Начался следующий ответ — дальше следит он.
        if (followers.current.size > 0 || !waitingNow.current.some(leavesItself)) return;
      }
    };
  }, [loadNewer]);
  /** Конец переписки, как он есть на сервере: после правки запроса прежней пары в нём нет. */
  const refresh = useCallback(async (): Promise<void> => {
    const page = await readPage();
    const fresh = page.messages.map(toMsg).reverse();
    // Страница одна — переписка вся на ней; иначе показанное раньше неё остаётся.
    const first = page.nextBefore === null ? 0 : (fresh[0]?.seq ?? 0);
    setMsgs((prev) => [...prev.filter((m) => first > m.seq), ...fresh]);
    for (const m of fresh) if (m.role === "agent" && m.status === "streaming") follow(m.id, m.position, m.seq);
  }, [readPage, follow]);

  // Счётчики изменились, пока чат открыт: в нём могло появиться новое (событие Системы, ответ на вопрос из другой вкладки).
  const lastSeq = msgs.at(-1)?.seq ?? 0;
  const quiet = view === "ready" && nextAfter === null && !running && !sending;
  const retryable = msgs.some((m) => m.canRetry);
  const caughtUp = useRef(unreadVersion);
  useEffect(() => {
    if (!quiet || caughtUp.current === unreadVersion) return;
    caughtUp.current = unreadVersion;
    // Запрос непринятого ответа могли изменить в другой вкладке: тогда прежняя пара уходит.
    (retryable ? refresh() : loadNewer(lastSeq)).catch((err: unknown) => {
      signedOut(err);
    });
  }, [quiet, unreadVersion, lastSeq, loadNewer, retryable, refresh]);

  // Запрос вернулся в поле: курсор в конце текста.
  const editing = edit?.answer.id;
  useEffect(() => {
    const el = inputRef.current;
    if (editing === undefined || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  /** Окно из журнала: догрузить конец переписки, чтобы новое сообщение встало после всего; адрес — без ?message=. */
  const toEnd = async (): Promise<void> => {
    let cursor = nextAfter;
    while (cursor !== null) cursor = await loadNewer(cursor);
    if (window.location.search) replace(chatPath(id));
  };
  /** Отказ, о котором говорит полоса над полем ввода; false — о нём говорят в другом месте. */
  const bannerFor = (code: ChatError): boolean => {
    // Выбранное подключение удалено (3.7): не «модель не подключена», а «выберите модель» — выбор открыт рядом.
    if (code === "no-connection" && chat?.connectionMissing) {
      setSendError("no-connection");
      setPickerOpen(true);
    } else if (code === "no-connection" || code === "no-model") setBanner("no-model");
    else if (code === "personal-closed") setBanner("closed");
    else if (code === "not-created") setBanner("not-created");
    else return false;
    return true;
  };

  /** Т07.50: запрос человека — в поле ввода, с файлами; сервер об этом не знает, пока не отправлено. */
  const startEdit = async (m: Msg): Promise<void> => {
    setSendError(null);
    let asked = requestOf(msgs, m.id);
    if (!asked) {
      // Ответ стоит первым в показанной части переписки: его запрос — на странице раньше.
      const page = await readPage(m.seq).catch((err: unknown) => {
        if (!signedOut(err)) setSendError(chatRequestError(err));
        return null;
      });
      asked = page?.messages.map(toMsg).find((x) => x.role === "person");
      if (!asked) return;
    }
    editFiles.put(asked.files ?? []);
    setNamedError(null);
    setEdit({ answer: m, asked, text: asked.text, skills: asked.skills ?? [] });
  };
  const cancelEdit = (): void => {
    editFiles.clear();
    setEdit(null);
    setSendError(null);
    setNamedError(null);
    inputRef.current?.focus();
  };

  const accept = async (m: Msg): Promise<void> => {
    setSending(true);
    setSendError(null);
    try {
      await acceptMessage(id, m.id);
      patch(m.id, (x) => ({ ...x, canAccept: false, canRetry: false, acceptedByPerson: true }));
      // Ответ принят — придержанные уходят сами.
      if (waitingNow.current.length > 0) {
        applyWaiting(waitingNow.current.map((w) => ({ ...w, held: false })));
        void goOn.current(m.seq);
      }
    } catch (err) {
      if (signedOut(err)) return;
      if (err instanceof ApiError && err.status === 409) await reread(m.id, m.seq);
      setSendError(chatRequestError(err));
    } finally {
      setSending(false);
    }
  };

  /** Ждавшие ушли вместе с ответом на них: показать их так, как их записал сервер. */
  const wentTogether = async (): Promise<void> => {
    setMsgs((prev) => prev.map(noRetry));
    applyWaiting([]);
    setPlanTick((n) => n + 1);
    await loadNewer(lastSeq).catch(signedOut);
    reloadConns();
    onActivity();
  };

  /** Отправить придержанные непринятым ответом. */
  const sendHeld = async (): Promise<void> => {
    setSending(true);
    setSendError(null);
    setWaitingError(null);
    try {
      await toEnd();
      await sendWaiting(id);
      setBanner(null);
      stickRef.current = true;
      await wentTogether();
    } catch (err) {
      if (signedOut(err)) return;
      // Уже ушли или сняты в другой вкладке: показать, как есть.
      const gone = err instanceof ApiError && err.status === 404;
      await loadNewer(lastSeq).catch(signedOut);
      if (gone) return;
      const code = err instanceof ApiError && err.code === "limit-reached" ? "limit-reached" : chatRequestError(err);
      if (!bannerFor(code)) setSendError(code);
    } finally {
      setSending(false);
    }
  };

  /** «Не отправлять»: содержимое возвращается в поле, перед набранным. */
  const cancelWaited = async (m: WaitingMessage): Promise<void> => {
    setWaitingError(null);
    if (m.files.length > 0 && draftFiles.list.length + m.files.length > FILES_PER_MESSAGE) {
      setWaitingError(tr("chatWaitingFiles"));
      return;
    }
    setSending(true);
    setSendError(null);
    try {
      const back = await cancelWaiting(id, m.id);
      applyWaiting(waitingNow.current.filter((w) => w.id !== m.id));
      setDraft((prev) => returned(back.text, prev));
      about.current = back.about ?? about.current;
      setDraftSkills((now) => addNamed(back.skills ?? [], now));
      draftFiles.put(back.files, false);
      inputRef.current?.focus();
    } catch (err) {
      if (signedOut(err)) return;
      if (err instanceof ApiError && err.status === 404) await loadNewer(lastSeq).catch(signedOut);
      else setSendError(chatRequestError(err));
    } finally {
      setSending(false);
    }
  };

  const setNamed = (f: (list: NamedSkill[]) => NamedSkill[]): void => {
    setNamedError(null);
    if (edit) setEdit({ ...edit, skills: f(edit.skills) });
    else setDraftSkills(f);
  };
  /** Куда поставить курсор, когда выбранное ушло из текста. */
  const caretTo = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caretTo.current === null) return;
    inputRef.current?.setSelectionRange(caretTo.current, caretTo.current);
    caretTo.current = null;
  }, [input]);
  const slash = useSlashMenu({
    chatId: id,
    // Сервер старше 6.61 своих скиллов в чате не знает; в чате уведомлений их нет.
    on: !readOnly && !chat?.system && chat?.skillStops !== undefined,
    text: input,
    input: inputRef,
    onPick: (s, text, caret) => {
      caretTo.current = caret;
      if (edit) setEdit({ ...edit, text, skills: addNamed(edit.skills, [s]) });
      else {
        setDraft(text);
        setDraftSkills((now) => addNamed(now, [s]));
      }
      setNamedError(null);
    },
  });

  const send = async (): Promise<void> => {
    const text = input;
    const attached = files.ready;
    if (files.uploading) return;
    if (text.trim() === "" && attached.length === 0) {
      setSendError("bad-request");
      return;
    }
    const stop = namedStop(named, lang);
    setNamedError(stop);
    if (stop) return;
    setSending(true);
    setSendError(null);
    setWaitingError(null);
    const ids = attached.map((f) => f.fileId);
    const marks = named.length === 0 ? {} : { skills: named };
    try {
      await toEnd();
      const queue = waitingNow.current.length > 0;
      const r = await sendMessage(id, text, ids, edit ? undefined : about.current, edit?.answer.id, !edit, named.flatMap((s) => s.id ?? []));
      if (!edit) about.current = undefined;
      setBanner(null);
      if ("waiting" in r) {
        // Агент отвечает: сообщение принято и ждёт. Ответ мог начаться в другой вкладке — показать его.
        applyWaiting([...waitingNow.current, { ...r.waiting, text, files: attached, ...marks }]);
        setDraft((now) => typedAfter(text, now));
        setDraftSkills((now) => namedAfter(named, now));
        files.sent(ids);
        stickRef.current = true;
        if (!running) void goOn.current(lastSeq);
        return;
      }
      if (edit) {
        setEdit(null);
        files.clear(ids);
        // Новый ответ взамен: до его конца ждущие не придержаны.
        if (queue) void readPage(undefined, 1).catch(signedOut);
      } else {
        setDraft((now) => typedAfter(text, now));
        setDraftSkills((now) => namedAfter(named, now));
        files.sent(ids);
      }
      stickRef.current = true;
      if (queue && !edit) {
        // Ждавшие ушли перед ним: порядок и номера — у сервера.
        await wentTogether();
        return;
      }
      setMsgs((prev) => addNew((edit ? withoutRefused(prev, edit.answer.id) : prev).map(noRetry), [
        {
          id: r.person.id,
          seq: r.person.seq,
          role: "person",
          status: "done",
          error: null,
          text,
          files: attached,
          ...marks,
          position: text.length,
          model: null,
          provider: null,
          ...(edit && changed(edit, ids) ? { edited: true } : {}),
        },
        {
          id: r.agent.id,
          seq: r.agent.seq,
          role: "agent",
          status: r.agent.status,
          error: r.agent.errorReason ?? null,
          text: "",
          position: 0,
          model: r.agent.model,
          provider: r.agent.provider,
          ...(r.limit ? { limit: r.limit } : {}),
          ...(r.agent.event ? { event: r.agent.event } : {}),
        },
      ]));
      // Сообщение пришло: «агент ждёт вас» у плана больше не верно (Т07.48).
      setPlanTick((n) => n + 1);
      if (attached.length > 0) void rereadFiles(r.person.id, r.person.seq);
      // Лимит достигнут (3.9: ответ 202): к поставщику запроса не было — следить не за чем.
      if (r.agent.status === "error") reloadConns();
      // Чат уведомлений: ответ готов сразу (событием), модель не зовут.
      else if (r.agent.status === "streaming") follow(r.agent.id, 0, r.agent.seq);
      onActivity();
    } catch (err) {
      if (signedOut(err)) return;
      // Файл не загрузился, пока сообщение отправлялось: не ушло ничего, какой именно — видно в поле.
      if (err instanceof ApiError && err.status === 400 && err.field === "files") {
        await files.recheck();
        return;
      }
      // Изменённый запрос при исчерпанном лимите в переписке ничего не меняет (Т07.20): причина — над полем.
      if (err instanceof ApiError && err.code === "limit-reached") {
        setSendLimit((err.body as { limit?: ChatLimit | null } | undefined)?.limit ?? null);
        setSendError("limit-reached");
        reloadConns();
        return;
      }
      if (err instanceof ApiError && err.code === "too-many-waiting") {
        const { count, chars } = (err.body as { limit: { count: number; chars: number } }).limit;
        setWaitingError(fill(lang, "chatWaitingFull", { count: String(count), chars: String(chars) }));
        return;
      }
      const refusedSkills = namedFail(err, named, lang);
      if (refusedSkills) {
        setNamedError(refusedSkills);
        return;
      }
      const code = chatRequestError(err);
      if (code === "not-retryable") await refresh().catch(signedOut);
      if (!bannerFor(code)) setSendError(code);
    } finally {
      setSending(false);
    }
  };

  const stop = async (): Promise<void> => {
    try {
      await stopChat(id);
    } catch (err) {
      if (!signedOut(err)) setSendError(chatRequestError(err));
    }
  };

  const archive = async (on: boolean): Promise<void> => {
    setArchiving(true);
    setArchiveFailed(false);
    try {
      await putArchived(id, on);
      setJustArchived(on);
      // Возвращённого в архиве больше нет: слева снова обычный список.
      if (!on && cameFromArchive) replace(chatPath(id));
      onActivity();
      await rereadAll();
    } catch (err) {
      if (signedOut(err)) return;
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 404) onOpened();
      else if (status === 403) await rereadAll().catch(signedOut);
      else setArchiveFailed(true);
    } finally {
      setArchiving(false);
    }
  };

  /** Есть что отправить: тогда «Отправить» стоит рядом со «Стоп» и пока агент отвечает. */
  const filled = input.trim() !== "" || files.ready.length > 0;
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (slash.onKey(e)) return;
    // Enter — отправить, Shift+Enter — новая строка; набор через IME не отправляет.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!sending && (!running || filled)) void send();
    }
  };

  const fileNames = new Map(msgs.flatMap((m) => (m.files ?? []).map((f) => [f.fileId, f.name] as const)));

  const back = narrow && (
    <Link to={cameFromArchive ? ARCHIVE_PATH : COMP_PATH} className="chat-back" testId="chat-back-to-list">
      {tr("chatBackToList")}
    </Link>
  );

  if (view === "loading") {
    return (
      <section className="comp-main">
        {back}
        <p className="status">{tr("loading")}</p>
      </section>
    );
  }
  if (view !== "ready") {
    return (
      <section className="comp-main">
        {back}
        {view === "not-found" && (
          <div className="notice" role="status" data-testid="chat-not-found">
            <p>{tr("chatNotFound")}</p>
            <Link to={COMP_PATH} testId="chat-not-found-back">
              {tr("chatNotFoundBack")}
            </Link>
          </div>
        )}
        {view === "no-access" && <NoAccess id={id} closed={closedThing} onOpened={onOpened} />}
        {view === "closed" && <ClosedNotice />}
        {view === "not-created" && (
          <NotCreatedNotice master={me.canOpenSystem} />
        )}
        {view === "error" && (
          <p role="alert" className="save-error" data-testid="chat-load-error">
            {tr("chatLoadError")}
          </p>
        )}
      </section>
    );
  }

  const skillCtx: SkillCtx | null = readOnly
    ? null
    : {
        chatId: id,
        onChange: (change, ref) => {
          // Под ответом известен id, у причины остановки — key: второй кнопки у того же скилла не остаётся.
          setMsgs((prev) =>
            prev.map((m) => ({
              ...m,
              ...(m.skillsUsed ? { skillsUsed: usedAfter(m.skillsUsed, change, ref.id) } : {}),
              ...(m.skillStop && ref.key !== undefined ? { skillStop: m.skillStop.map((s) => (s.key === ref.key ? withoutKey(s) : s)) } : {}),
            })),
          );
          setSkillTurn((n) => n + 1);
          void refreshStops();
        },
      };
  return (
    <section
      className="comp-main chat"
      data-testid="chat-page"
      data-chat-id={id}
      data-system={chat?.system ?? undefined}
      data-archived={archived ? "true" : undefined}
    >
      {back}
      {chat && !chat.system && (
        <ChatAccess
          key={chat.id}
          chat={chat}
          onChanged={() => {
            void rereadChat();
            // Сменился круг читателей: пометки «закрыт части читателей» под прежними ответами — тоже.
            rereadShown().catch((err: unknown) => void signedOut(err));
          }}
        >
          <ChatMenu archived={archived} busy={archiving} failed={archiveFailed} onArchive={(on) => void archive(on)} />
        </ChatAccess>
      )}
      {!chat?.system && !readOnly && (
        <ChatModelBar
          chat={chat}
          conns={conns}
          running={running}
          open={pickerOpen}
          setOpen={setPickerOpen}
          onChat={(c) => {
            // В ответе на смену модели причин остановки нет: прежние остаются.
            applyChat({ ...chatNow.current, ...c });
            setSendError(null);
            setBanner(null);
          }}
        />
      )}
      {!chat?.system && <TaskPlan chatId={id} tick={planTick} noTools={!archived && chat?.plan === "no-tools"} locked={archived} onRevision={onPlanRevision} />}
      {focusMissing && (
        <p className="notice" role="status" data-testid="chat-focus-missing">
          {tr("chatFocusMissing")}
        </p>
      )}
      <div
        className="chat-history"
        data-testid="chat-history"
        ref={historyRef}
        onScroll={onScroll}
      >
        {nextBefore !== null ? (
          <button
            type="button"
            className="chat-more"
            data-testid="chat-history-more"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {tr("chatHistoryMore")}
          </button>
        ) : (
          msgs.length > 0 && (
            <p className="hint chat-start" data-testid="chat-history-start">
              {tr("chatHistoryStart")}
            </p>
          )
        )}
        {msgs.length === 0 && waiting.length === 0 && !archived && (
          <p className="empty" data-testid={chat?.system ? "chat-notifications-empty" : "chat-empty"}>
            {tr(chat?.system ? "notificationsChatEmpty" : "chatEmpty")}
          </p>
        )}
        {msgs.map((m) => (
          <MessageView
            key={m.id}
            m={m}
            chatId={id}
            onSwitch={
              m.id === lastAgentId && !readOnly ? () => setPickerOpen(true) : undefined
            }
            canRaise={m.id === lastAgentId && !readOnly && canRaiseLimit(m, chat, conns)}
            onRetry={m.canRetry && !running && !readOnly && edit === null ? () => void startEdit(m) : undefined}
            onAccept={m.canAccept && !running && !readOnly && edit === null ? () => void accept(m) : undefined}
            busy={sending}
            fileNames={fileNames}
            onFiles={rereadFiles}
            foreign={foreign}
            archived={archived}
            onAccessChanged={(scope) => rereadAccess(m, scope)}
            skills={skillCtx}
            focus={m.id === focusId}
          />
        ))}
        {nextAfter === null && !foreign && waiting.length > 0 && (
          <Waiting list={waiting} archived={archived} busy={sending || edit !== null} onCancel={(m) => void cancelWaited(m)} onSend={() => void sendHeld()} />
        )}
        {nextAfter !== null && (
          <button
            type="button"
            className="chat-more"
            data-testid="chat-history-newer"
            disabled={loadingNewer}
            onClick={() => void showNewer()}
          >
            {tr("chatHistoryNewer")}
          </button>
        )}
      </div>
      {banner === "no-model" && (
        <div className="notice" role="alert" data-testid="chat-no-model">
          <p>{tr("chatNoModel")}</p>
          <Link to={MODELS_PATH} testId="chat-no-model-setup">
            {tr("chatNoModelSetup")}
          </Link>
        </div>
      )}
      {banner === "closed" && <ClosedNotice />}
      {banner === "not-created" && (
        <NotCreatedNotice master={me.canOpenSystem} />
      )}
      {!readOnly && <MissedSkills key={`missed-${id}`} chatId={id} />}
      {!readOnly && chat?.skillStops && <SkillStops stops={chat.skillStops} ctx={skillCtx} now />}
      {sendError && (
        <p
          role="alert"
          className="save-error"
          data-testid="chat-send-error"
          data-error={sendError}
        >
          {tr(
            sendError === "no-connection" && chat?.connectionMissing
              ? "chatModelMissing"
              : `chatError_${sendError}`,
          )}
        </p>
      )}
      {waitingError && (
        <p role="alert" className="save-error" data-testid="chat-waiting-error">
          {waitingError}
        </p>
      )}
      {!readOnly && edit && sendError === "limit-reached" && (
        <>
          {sendLimit && <ChatLimitLine limit={sendLimit} />}
          <div className="chat-message-actions">
            {canRaiseLimit({ provider: edit.answer.provider, limit: sendLimit }, chat, conns) && (
              <Link to={MODELS_PATH} testId="chat-message-raise-limit">
                {tr("chatRaiseLimit")}
              </Link>
            )}
            <button type="button" className="chat-switch" data-testid="chat-message-switch" onClick={() => setPickerOpen(true)}>
              {tr("chatModelSwitch")}
            </button>
          </div>
        </>
      )}
      {archived ? (
        <ArchivedLine mine={!foreign} just={justArchived} busy={archiving} onReturn={() => void archive(false)}>
          {/* Начатый ответ дописывается и в архиве; остановить его может автор. */}
          {!foreign && running && (
            <button type="button" className="chat-stop" data-testid="chat-stop" onClick={() => void stop()}>
              {tr("chatStop")}
            </button>
          )}
        </ArchivedLine>
      ) : readOnly ? (
        <p className="notice" role="status" data-testid="chat-read-only">
          {tr("chatReadOnly")}
        </p>
      ) : (
        <>
          {edit && <EditBar busy={sending} onCancel={cancelEdit} />}
          {!chat?.system && <AttachmentList files={files} />}
          <NamedInField chatId={id} named={named} fail={namedError} onRemove={(s) => setNamed((list) => list.filter((x) => x !== s))} />
          <form
            className={`chat-compose${chat?.system ? "" : " with-files"}`}
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (!sending && (!running || filled)) void send();
            }}
          >
            {slash.view}
            {!chat?.system && (
              <div className="chat-tools">
                <AttachButton files={files} />
                {/* Сервер старше 6.61 своих скиллов в чате не знает — кнопки нет. */}
                {skillCtx !== null && chat?.skillStops && (
                  <ChatSkillsButton key={id} ctx={skillCtx} watch={`${skillTurn} ${chat.skillStops.map((s) => `${s.key ?? ""}:${s.state}`).join()}`} />
                )}
              </div>
            )}
            <label className="chat-input">
              <span className="sr-only">{tr("chatInput")}</span>
              <textarea
                data-testid="chat-input"
                ref={inputRef}
                rows={3}
                value={input}
                aria-describedby="chat-input-hint"
                onChange={(e) => {
                  const text = e.target.value;
                  slash.field.onSelect();
                  if (edit) setEdit({ ...edit, text });
                  else {
                    if (text === "") about.current = undefined;
                    setDraft(text);
                  }
                  setSendError(null);
                  setWaitingError(null);
                }}
                onKeyDown={onKey}
                {...slash.field}
              />
            </label>
            <div className="chat-compose-buttons">
              {running && (
                <button
                  type="button"
                  className="chat-stop"
                  data-testid="chat-stop"
                  onClick={() => void stop()}
                >
                  {tr("chatStop")}
                </button>
              )}
              {(!running || filled) && (
                <button
                  type="submit"
                  className="primary"
                  data-testid="chat-send"
                  disabled={sending || files.uploading}
                >
                  {tr("chatSend")}
                </button>
              )}
            </div>
            <span className="hint" id="chat-input-hint">
              {tr("chatInputHint")}
            </span>
          </form>
        </>
      )}
    </section>
  );
}

function ClosedNotice(): ReactNode {
  const { tr } = useApp();
  return (
    <p className="notice" role="alert" data-testid="chat-closed">
      {tr("chatClosed")}
    </p>
  );
}

function NotCreatedNotice({ master }: { master: boolean }): ReactNode {
  const { tr } = useApp();
  return (
    <div className="notice" role="alert" data-testid="chat-not-created">
      <p>{tr("chatNotCreated")}</p>
      {master && (
        <Link to={DATA_PATH} testId="chat-not-created-link">
          {tr("chatNotCreatedLink")}
        </Link>
      )}
    </div>
  );
}

/** Причины, при которых рядом предлагается сменить модель (#211 7918635107 п. 4; при interrupted — нет). */
const SWITCH_REASONS: readonly string[] = [...PROVIDER_REASONS, "limit-reached"];

/** Подключение, которым чат отвечает сейчас: своё у чата или основное. Удалено — null (не подставлять основное). */
function chatConn(chat: Chat, conns: LlmConnection[]): LlmConnection | null {
  if (chat.connectionMissing) return null;
  if (chat.connectionId) return conns.find((c) => c.id === chat.connectionId) ?? null;
  return conns.find((c) => c.role === "main") ?? null;
}

/**
 * «Поднять лимит» у ответа, остановленного лимитом (3.27, решение 7945878196 п. 2): только пока лимит исчерпан и
 * сейчас, и только у своего подключения — лимит выданного меняет владелец (3.21). Лимит подняли или начался новый
 * период — кнопки нет. Отвечает модель агента — её подключение в чате не приходит: берутся свои того же поставщика.
 */
export function canRaiseLimit(
  m: { provider: string | null; limit?: ChatLimit | null },
  chat: Chat | null,
  conns: LlmConnection[] | null,
): boolean {
  if (!chat || !conns) return false;
  if (m.limit && ((m.limit.scope ?? "connection") !== "connection" || m.limit.amount === null)) return false;
  const answering =
    chat.modelSource === "agent" ? conns.filter((c) => c.provider === m.provider) : [chatConn(chat, conns)];
  return answering.some((c) => c !== null && !c.shared && c.limit?.reached === true);
}

function MessageView({
  m,
  chatId,
  onSwitch,
  canRaise,
  onRetry,
  onAccept,
  busy,
  foreign,
  archived,
  onAccessChanged,
  focus = false,
  fileNames,
  onFiles,
  skills,
}: {
  m: Msg;
  chatId: string;
  /** Только у последнего ответа агента: открыть выбор модели. */
  onSwitch?: (() => void) | undefined;
  /** Последний ответ, и лимит, который его остановил, исчерпан до сих пор: рядом «Поднять лимит». */
  canRaise: boolean;
  /** Вернуть запрос непринятого ответа в поле ввода (6.48). */
  onRetry: (() => void) | undefined;
  /** Принять непринятый ответ как есть (Т07.45). */
  onAccept: (() => void) | undefined;
  busy: boolean;
  /** Чат другого человека: его слова подписаны автором, а не «Вы». */
  foreign: boolean;
  /** Чат в архиве: на предложения агента не ответить. */
  archived: boolean;
  /** Свой ответ раскрыт читателям или закрыт обратно (5.32). */
  onAccessChanged: (scope: AnswerScope) => Promise<void>;
  /** Сообщение, к которому перешли из журнала (3.16): подсвечено. */
  focus?: boolean;
  /** Имена файлов показанной переписки: сервер называет непринятые файлы по id. */
  fileNames: ReadonlyMap<string, string>;
  /** Перечитать файлы сообщения: спрашивать ли о них «личное или рабочее», знает сервер (5.24). */
  onFiles: (msgId: string, seq: number) => Promise<void>;
  /** Где снимать скиллы (6.57); null — чужой чат. */
  skills: SkillCtx | null;
}): ReactNode {
  const { tr, lang, me } = useApp();
  const eventLine = m.event && (
    <p className="chat-event" data-testid="chat-event" data-code={m.event.code}>
      {eventText(m.event, lang)}
    </p>
  );
  const agent = m.role === "agent";
  const system = m.role === "system";
  const link = m.event ? eventLink(m.event.code, me.canOpenSystem) : null;
  const reason = m.status === "error" ? chatReason(m.error) : null;
  // Другая модель поможет и при её отказе, и когда нынешняя не читает приложенный файл (5.17).
  const canSwitch =
    onSwitch !== undefined &&
    m.status !== "streaming" &&
    ((reason !== null && SWITCH_REASONS.includes(reason)) || helpsAnotherModel(m.filesUnread ?? []));
  const refused = agent && m.status === "done" && m.notAccepted && m.notAccepted.length > 0 ? m.notAccepted : null;
  return (
    <article
      className={`chat-message ${m.role}${focus ? " focus" : ""}`}
      data-testid="chat-message"
      data-id={m.id}
      data-role={m.role}
      data-status={m.status}
      data-focus={focus ? "true" : undefined}
      aria-current={focus ? "true" : undefined}
    >
      <div className="chat-who">{tr(system ? "chatSystem" : agent ? "chatAgent" : foreign ? "chatAuthor" : "chatYou")}
        <AnswerMark m={m} refused={refused !== null} />
      </div>
      {m.event ? (
        <div className="chat-text" data-testid="chat-message-text">
          {isAccessEvent(m.event.code) ? <AccessRequestCard event={m.event}>{eventLine}</AccessRequestCard> : eventLine}
          {link && (
            <Link to={link.to} testId="chat-event-link">
              {tr(link.label)}
            </Link>
          )}
          {system && m.createdAt && <p className="hint chat-event-time">{dateTime(m.createdAt, lang)}</p>}
        </div>
      ) : m.closed ? (
        // Пока ответ идёт, он закрыт до сверки (Т05.46) и может открыться: видно только «Пишет…».
        m.status !== "streaming" && <ClosedAnswer own={!foreign} />
      ) : agent ? (
        <div className="chat-text md" data-testid="chat-message-text">
          <Markdown text={m.text} />
        </div>
      ) : (
        (m.text !== "" || (!m.files?.length && !m.personalFiles)) && (
          <div className="chat-text plain" data-testid="chat-message-text">
            {m.text}
          </div>
        )
      )}
      {m.files && m.files.length > 0 && (
        <ul className="chat-files">
          {m.files.map((f) => (
            <MessageFile key={f.fileId} file={f} />
          ))}
        </ul>
      )}
      {m.skills && <NamedOf skills={m.skills} />}
      {m.files && m.files.length > 0 && <FileOrigin ids={askedFiles(m.files)} reread={() => onFiles(m.id, m.seq)} />}
      {m.personalFiles !== undefined && m.personalFiles > 0 && (
        <p className="hint" data-testid="chat-message-personal-file" data-count={m.personalFiles}>
          {tr("chatPersonalFile")}
          {m.personalFiles > 1 && ` × ${m.personalFiles}`}
        </p>
      )}
      {agent && m.status === "streaming" && !m.checking && (
        <p className="hint chat-typing" role="status" data-testid="chat-message-work" data-code={m.code ?? undefined}>
          {tr(workKey(m.code))}
        </p>
      )}
      {agent && m.status !== "streaming" && m.status !== "stopped" && <CodeLine chatId={chatId} messageId={m.id} run={m.codeRun} />}
      {agent && m.cut && m.status !== "streaming" && (
        <p className="hint" data-testid="chat-message-cut" data-cut={m.cut}>
          {tr(m.cut === "filter" ? "chatCutFilter" : "chatCutLength")}
        </p>
      )}
      {agent && m.filesNotSent && m.filesNotSent.length > 0 && (
        <FilesNotSent ids={m.filesNotSent} names={fileNames} answered={m.status === "done"} />
      )}
      {agent && m.filesUnread && <FilesUnread files={m.filesUnread} names={fileNames} />}
      {agent && m.status === "stopped" && !m.closed && (
        <p className="hint">{tr("chatStopped")}</p>
      )}
      {refused && <NotAccepted given={refused} onRetry={onRetry} onAccept={onAccept} busy={busy} />}
      {reason && (
        <p
          role="alert"
          className="save-error"
          data-testid="chat-message-error"
          data-error={reason}
        >
          {tr(`chatError_${reason}`)}
        </p>
      )}
      {reason === "limit-reached" && m.limit && <ChatLimitLine limit={m.limit} />}
      {((reason === "limit-reached" && canRaise) || canSwitch) && (
        <div className="chat-message-actions">
          {reason === "limit-reached" && canRaise && (
            <Link to={MODELS_PATH} testId="chat-message-raise-limit">
              {tr("chatRaiseLimit")}
            </Link>
          )}
          {canSwitch && (
            <button
              type="button"
              className="chat-switch"
              data-testid="chat-message-switch"
              onClick={onSwitch}
            >
              {tr("chatModelSwitch")}
            </button>
          )}
        </div>
      )}
      {/* Новая попытка сорвалась или остановлена: запрос возвращается той же кнопкой. */}
      {!refused && onRetry && <RetryButton onRetry={onRetry} busy={busy} />}
      {agent && m.proposals?.map((p) => <ProposalCard key={p.id} chatId={chatId} given={p} locked={archived} />)}
      {agent && m.agentsCreated && m.agentsCreated.length > 0 && (
        <p className="chat-agents-created" data-testid="chat-message-agents-created">
          {tr("chatAgentsCreated")}{" "}
          {m.agentsCreated.map((a, i) => (
            <span key={a.id}>
              {i > 0 && ", "}
              <a
                href={agentPath(a.id)}
                data-testid="chat-message-agent-created"
                data-id={a.id}
                onClick={(e) => {
                  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  navigate(agentPath(a.id));
                }}
              >
                {a.name}
              </a>
            </span>
          ))}
        </p>
      )}
      {agent && m.skillStop && <SkillStops stops={m.skillStop} ctx={skills} now={false} />}
      {agent && m.skillsUsed && <SkillsUsed used={m.skillsUsed} ctx={skills} />}
      {agent && m.memoryUsed && m.memoryUsed.length > 0 && (
        <p className="hint chat-memory" data-testid="chat-message-memory">
          {tr("chatMemoryUsed")}{" "}
          {m.memoryUsed.map((r, i) => (
            <span key={r.ref}>
              {i > 0 && ", "}
              <span className="chat-memory-item" data-testid="chat-message-memory-item" data-ref={r.ref}>
                {r.title}
              </span>
            </span>
          ))}
        </p>
      )}
      {agent && m.status !== "streaming" && m.model && (
        <p className="hint chat-model" data-testid="chat-message-model">
          {tr("chatModel")}: {m.model}
        </p>
      )}
      {agent && m.forOthers && (
        <AnswerForOthers chatId={chatId} messageId={m.id} state={m.forOthers} onChanged={onAccessChanged} />
      )}
    </article>
  );
}

/**
 * Строка модели над историей (Т02.08, Т02.09, Т02.24): чем чат отвечает сейчас, «Сменить модель ▾» с выбором на месте,
 * «Вернуть к умолчанию». Смена во время идущего ответа действует со следующего ответа — одна строка об этом.
 * Модель агента (решение 7913444006 п. 3) в объекте чата не приходит и до 3.14 не ставится — показывается умолчание.
 */
function ChatModelBar({
  chat,
  conns,
  running,
  open,
  setOpen,
  onChat,
}: {
  chat: Chat | null;
  conns: LlmConnection[] | null;
  running: boolean;
  open: boolean;
  setOpen: (v: boolean) => void;
  onChat: (c: Chat) => void;
}): ReactNode {
  const { tr } = useApp();
  const modelCache = useModelCache();
  const [pick, setPick] = useState<PickerValue>(EMPTY_PICK);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChoiceError | null>(null);
  const [next, setNext] = useState(false);
  const missing = chat?.connectionMissing === true;
  const own = !missing && Boolean(chat?.connectionId && chat.model);
  const source = missing ? "missing" : own ? "own" : "default";
  const shown = open || missing;
  // Чья модель отвечает (3.14): сервер говорит сам; до 3.14 поля нет — по своему выбору чата.
  const modelSource: ModelSource = chat?.modelSource ?? (own || missing ? "chat" : "default");
  const agentId = chat?.agentId ?? null;
  const [agent, setAgent] = useState<Agent | null>(null);
  // Модель агента в объекте чата не приходит — взять агента из списка (без подсказки), когда отвечает его модель.
  useEffect(() => {
    if (modelSource !== "agent" || agentId === null) return;
    let on = true;
    getAgents().then(
      (list) => on && setAgent(list.find((a) => a.id === agentId) ?? null),
      (err: unknown) => {
        signedOut(err);
      },
    );
    return () => {
      on = false;
    };
  }, [modelSource, agentId]);

  // Строка «со следующего ответа» живёт, пока идёт ответ, при котором сменили модель.
  useEffect(() => {
    if (!running) setNext(false);
  }, [running]);

  const startPick = (): void => {
    setError(null);
    setPick(
      own && chat?.connectionId && chat.model
        ? { connectionId: chat.connectionId, model: chat.model }
        : EMPTY_PICK,
    );
  };
  // Открыли выбор извне («Выбрать другую модель» у ответа или отказ отправки) — начать с текущего выбора.
  const wasShown = useRef(false);
  useEffect(() => {
    if (shown && !wasShown.current) startPick();
    wasShown.current = shown;
    // startPick читает chat — достаточно момента открытия.
  }, [shown]);

  if (!chat) return null;

  const apply = async (
    act: () => Promise<Chat>,
  ): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const c = await act();
      onChat(c);
      setOpen(false);
      if (running) setNext(true);
    } catch (err) {
      if (signedOut(err)) return;
      setError(createError(err));
    } finally {
      setBusy(false);
    }
  };

  const save = (): void => {
    const choice = choiceOf(pick);
    if (choice === "incomplete") {
      setError("pick-model");
      return;
    }
    void apply(() =>
      choice === null ? deleteChatModel(chat.id) : putChatModel(chat.id, choice),
    );
  };

  const conn = (cid: string | null | undefined): LlmConnection | null =>
    conns?.find((c) => c.id === cid) ?? null;
  const d = defaultOf(conns);
  const current =
    source === "own" && chat.model
      ? `${modelLabel(chat.model, conn(chat.connectionId))} — ${tr("chatModelOwn")}`
      : source === "missing"
        ? `${chat.model ?? ""}`
        : modelSource === "agent"
          ? agent?.model
            ? modelLabel(agent.model, conn(agent.connectionId))
            : tr("chatModelSourceAgent")
          : d.state === "ok"
          ? `${tr("chatModelDefault")}: ${modelLabel(d.model, d.connection)}`
          : d.state === "unknown"
            ? tr("chatModelDefault")
            : tr("chatModelDefaultNone");

  return (
    <div
      className="chat-model-bar"
      data-testid="chat-model"
      data-source={source}
      data-model-source={modelSource}
    >
      <div className="chat-model-row">
        <span className="chat-model-current" data-testid="chat-model-current">
          {current}
        </span>
        <span className="tag chat-model-source" data-testid="chat-model-source">
          {modelSource === "agent" && agent ? (
            <a
              href={agentPath(agent.id)}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                navigate(agentPath(agent.id));
              }}
            >
              {`${tr("chatModelSourceAgent")}: ${agent.name}`}
            </a>
          ) : (
            tr(
              modelSource === "chat"
                ? "chatModelSourceChat"
                : modelSource === "agent"
                  ? "chatModelSourceAgent"
                  : "chatModelSourceDefault",
            )
          )}
        </span>
        {!missing && (
          <button
            type="button"
            data-testid="chat-model-change"
            aria-expanded={shown}
            onClick={() => setOpen(!shown)}
          >
            {tr("chatModelChange")} ▾
          </button>
        )}
        {(own || missing) && (
          <button
            type="button"
            data-testid="chat-model-reset"
            disabled={busy}
            onClick={() => void apply(() => deleteChatModel(chat.id))}
          >
            {tr("chatModelReset")}
          </button>
        )}
      </div>
      {chat.tools === false && (
        <p className="hint" data-testid="chat-model-no-tools">
          {tr("chatNoTools")}
        </p>
      )}
      {missing && (
        <p className="notice" role="alert" data-testid="chat-model-missing">
          {tr("chatModelMissing")}
        </p>
      )}
      {shown && (
        <div className="chat-model-pick">
          <ModelPicker
            ids={{
              connection: "chat-model-connection",
              model: "chat-model-select",
              loading: "chat-model-loading",
              error: "chat-model-list-error",
            }}
            conns={conns}
            cache={modelCache}
            value={pick}
            onChange={(v) => {
              setPick(v);
              setError(null);
            }}
          />
          <div className="actions">
            <button
              type="button"
              className="primary"
              data-testid="chat-model-save"
              disabled={busy}
              onClick={save}
            >
              {tr("chatModelSave")}
            </button>
            {!missing && (
              <button
                type="button"
                data-testid="chat-model-cancel"
                onClick={() => {
                  setOpen(false);
                  setError(null);
                }}
              >
                {tr("chatCreateCancel")}
              </button>
            )}
          </div>
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="save-error"
          data-testid="chat-model-error"
          data-error={error}
          data-field={error === "no-price" ? "model" : undefined}
        >
          {tr(choiceText(error))}
        </p>
      )}
      {next && (
        <p className="hint" role="status" data-testid="chat-model-next">
          {tr("chatModelNext")}
        </p>
      )}
    </div>
  );
}
