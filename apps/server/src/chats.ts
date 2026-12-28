// Сервер чата с агентом (карточка 3.4; Т01.06, Т05.05, Т05.24, Т07.05, Т07.06, Т11.04).
// Договор адресов — комментарий 7904831906 в #186 (принят тимлидом, 7904836603). Доставка ответа — короткими
// запросами с ожиданием (решение #181, 7904769386). Хранение и право — шов 3.1 (ChatStore), модель — слой 3.2
// (ModelGateway); здесь только HTTP, ход ответа в памяти сервера и пределы.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  PERSON_SKILL_LIMITS,
  OPEN_SCOPES,
  KEYS_UNAVAILABLE,
  PERSONAL_ABSENT,
  PERSONAL_CLOSED,
  KEY_TROUBLES,
  acceptClosed,
  type ChatTask,
  FILE_LIMITS,
  MAX_AGENT_PROMPT,
  cleanModelId,
  type Agent,
  type AgentBase,
  type AnswerError,
  type Chat,
  type ChatError,
  type ChatMessage,
  type ChatResult,
  type FilePart,
  type FileUnread,
  type Forbidden,
  type Chats,
  type ClosedView,
  type CodeRunStatus,
  type CopyBytes,
  type JournalActor,
  type JobQueue,
  type KeyTrouble,
  type LlmConnections,
  type Memory,
  type MessageCut,
  type MessageLimit,
  type MessageOutcome,
  type NotAccepted,
  type MessagePart,
  type MessagePatch,
  type MessageRef,
  type MessageStatus,
  type NewMessage,
  WAITING_LIMITS,
  type WaitingMessage,
  type ModelProvider,
  type SourceVia,
  mergeRead,
  withRead,
  writingsOf,
  type FileRead,
  type ShownSkill,
  type PersonSkills,
  type SkillLens,
  type SkillMark,
  type SkillPart,
  type SkillStop,
  type SkillUse,
  type Tasks,
  type TaskWriting,
  type Notifications,
  type Proposal,
  type ProviderUsage,
  type SpendGate,
  type Usage,
} from '@system/db';
import { attachable, attachmentsRefused, isModelError, type FinishReason, type ModelMessage, type ToolSpec, type Usage as ModelUsage } from '@system/models';
import type { WhoAmI } from './auth.js';
import { ChatNews, parseMark, shutPrint } from './chat-news.js';
import { UPLOAD_LIMITS, type ChatFiles, type OutwardState } from './files.js';
import { checkMaterial, retoldRanges, taskRanges, usedIn, withTasks, type CheckMaterial } from './closed-check.js';
import { quotesSkill } from './closed-text.js';
import { HttpError, readJson, seamThrown, sendJson } from './http.js';
import { limitJson, type LlmService } from './llm-connections.js';
import {
  clipSummary,
  COMPRESS,
  GET_RECORD,
  GET_RECORD_TOOL,
  historyAfter,
  historyFrom,
  overThreshold,
  PREVIOUS_CHATS,
  RECORD_NOT_FOUND,
  recordResult,
  refreshUpto,
  renderIndex,
  selectIndex,
  TOOL_ROUNDS,
  usedRecord,
  windowStart,
  type HistoryItem,
} from './memory.js';
import { agentsCreatedOf, CREATE_AGENT, CREATE_AGENT_TOOL, ONE_PER_ANSWER, runCreateAgent, toolsText } from './agents.js';
import { BASE_TOOLS, BASE_UNAVAILABLE, baseNotes, CHANGE_THING, GET_THING, isBaseTool, LIST_CATEGORIES, PUT_IN_BASE, runBaseTool } from './base-tools.js';
import { takeNotificationsLimit } from './notifications.js';
import { attachedFile, FILE_ATTACHED, FILE_NOT_INCLUDED, FILE_NOT_UPLOADED, FILE_READABLE, buildRequest, buildSummaryRequest, escapeSlot, modelFamily, modelHasTools, type PromptSlots, type RequestPart } from './prompt.js';
import { attachedIds, attachmentChars, fitsAlone, isAttachment, partsWithFiles, unreadFiles, withoutAttachments, type AttachmentPart, type PlacedFile } from './attachments.js';
import { runTakeSkill, renderSkills, SKILL_LIMITS, skillSight, TAKE_SKILL, TAKE_SKILL_TOOL, namedSkills, nodeSkills, workSkills, ownSkills, STOPPED_CALL, WITHOUT_SKILLS_NOTE, WORK_STOPPED, type SkillSight } from './skill-use.js';
import { actionAllowed, closedItemsIn, endsWithQuestion, NO_TASK_AT_WORK, editedByPerson, goOnNote, look, nextItemRef, renderTask, renderTasks, runTask, sightOf, TASK, taskAtWork, TASK_CALLS_PER_ANSWER, TASK_TOOL, TOO_MANY_TASK_CALLS, shownWritings, taskForSkill, unseenEdit, type TaskSight } from './task.js';
import { CLOSED_NOTE, closedFileLine, closedAnswerLine, closedParts, hasClosedLine, heldRanges, hidePlace, parseRecall, RECALL, RECALL_CLOSED, RECALL_CLOSED_TOOL, RECALL_REFUSED, recalledAnswer, summaryHoldsClosed, TOO_MANY_RECALLS, type ClosedParts } from './closed-recall.js';
import { ownSkillsJson, sendOwnSkills } from './skills.js';
import { badFileCall, FILE_TOOLS, NOT_TEXT, parseFileCall, readSpan, READ_FILE, READ_FILE_TOOL, SEARCH_FILE, SEARCH_FILE_TOOL } from './file-tools.js';
import { TEXTUAL } from './file-type.js';
import { CODE_TOOL, CODE_UNAVAILABLE, FILE_IN_CODE, NO_MORE_RUNS, ONE_RUN_PER_TURN, RUN_CODE, RUN_CODE_TOOL, runCode, type CodeToolDeps } from './code-tool.js';
import { ALREADY_DONE, alreadyDone, readingCheck, brokenRules, closedUnread, retryable, retryNote, retryTarget, reviewAnswer, SHOW_DRAFTS, shownRules, toBeChecked, callsIn, type AnswerCheck, type Attempt, type MadeCall } from './redo.js';
import { RateLimiter, RULES, type RateRule } from './rate-limit.js';

export const AGENTS_API = '/api/agents';
export const CHATS_API = '/api/chats';

export function isChatsPath(path: string): boolean {
  return path === AGENTS_API || path.startsWith(`${AGENTS_API}/`) || path === CHATS_API || path.startsWith(`${CHATS_API}/`);
}

// ---- Шов 3.1 (Chats из @system/db) и слой моделей 3.2 ----

export type ChatActor = JournalActor;

/** Причины ошибки ответа, которые ставит сервер чата (список шва 3.1). */
export const ERROR_REASONS = [
  'provider-unavailable',
  'bad-key',
  'no-funds',
  'model-unavailable',
  'rate-limited',
  // Адрес «совместимого» ведёт во внутреннюю сеть (карточка 3.6, решение #194 7909152402, п. 4).
  'address-refused',
  // Лимит трат подключения достигнут: к поставщику запрос не ушёл (карточка 3.9, договор #214 7919982824, п. 5).
  'limit-reached',
  'interrupted',
  'other',
] as const;
export type ErrorReason = (typeof ERROR_REASONS)[number];

export interface ModelTarget {
  readonly connectionId: string;
  readonly provider: ModelProvider;
  readonly model: string;
}

/** Расход в виде шва 3.1 (input/output). */
export type ModelEvent =
  | { readonly type: 'text'; readonly text: string }
  /** finish — почему модель закончила (3.13: tool-calls — ждёт результатов инструментов). */
  | { readonly type: 'done'; readonly parts?: readonly MessagePart[]; readonly usage?: Usage; readonly finish?: FinishReason }
  | { readonly type: 'stopped'; readonly parts?: readonly MessagePart[]; readonly usage?: Usage }
  /** filesRefused — отказ мог вызвать сам файл (5.4): один повтор без вложений. */
  | { readonly type: 'error'; readonly reason: ErrorReason; readonly usage?: Usage; readonly filesRefused?: boolean };

/** Запрос к модели — собирает сборщик 3.12 (prompt.ts, Т07.05). */
export interface ModelRequest {
  readonly system: string;
  /** tool — результаты инструментов круга (3.13). */
  readonly messages: readonly { readonly role: 'person' | 'agent' | 'tool'; readonly parts: readonly RequestPart[] }[];
  /** Метка кэша подсказки (3.12: только anthropic). */
  readonly cache: boolean;
  /** Инструменты модели (3.13: get_record); нет — модель инструментов не получает (Т07.06). */
  readonly tools?: readonly ToolSpec[];
  /** Предел ответа в единицах поставщика (3.13: пересказ). */
  readonly maxOutputUnits?: number;
}

export type PickResult = { ok: true; target: ModelTarget } | { ok: false; error: 'no-connection' | 'no-model' };

/**
 * Проверка выбора модели (карточка 3.7): своё подключение и модель из его списка у поставщика; на подключении с
 * лимитом трат — ещё и цена модели в таблице (3.9, договор #214 7919982824, п. 4).
 */
export type ChoiceCheck = 'ok' | 'unknown-connection' | 'unknown-model' | 'no-price';

/** Учёт расхода закончившегося ответа (3.9): что знает сервер чата; цену и сумму считает шов. */
export interface SpendEntry {
  /** Номер из start (3.36); нет — запрос к модели не начинался. */
  readonly id?: string;
  readonly target: ModelTarget;
  readonly messageId: string;
  /** Расход от поставщика; null — не вернул. */
  readonly usage: Usage | null;
  readonly inputChars: number;
  readonly outputChars: number;
  /** Поставщик отказал сразу, ничего не начав: сумма 0. */
  readonly refusedBeforeStream: boolean;
  readonly at: Date;
}

/** Запрос к модели, который сейчас начнётся (3.36). */
export interface SpendStart {
  readonly target: ModelTarget;
  readonly messageId: string;
  readonly inputChars: number;
  readonly at: Date;
  /** Тот же запрос заново (без вложений, 5.4): номер прежний. */
  readonly id?: string;
}

/** Что серверу чата нужно от слоя моделей 3.2; настоящий — createModelGateway, в модульных тестах — сценарий. */
export interface ModelGateway {
  /**
   * Модель ответа (Т02.23, решение #204 7913444006, п. 3), по порядку: свой выбор чата → модель агента → умолчание
   * проекта → основное подключение и его модель по умолчанию (defaultFor 3.6), взятые в момент ответа. Выбор чата или
   * агента с удалённым подключением — no-connection: к умолчанию Система сама не уходит (Т02.09).
   */
  pick(actor: ChatActor, chat: Chat, agent: Agent | undefined): Promise<PickResult>;
  /**
   * Получит ли модель чата, которая ответит сейчас, память и инструменты (3.24); порядок выбора — как в pick. null —
   * отвечать некому. Подключения читаются один раз на вызов, поставщик и хранилище ключей не нужны.
   */
  tools(actor: ChatActor): Promise<(chat: Chat, agent: Agent | undefined) => boolean | null>;
  /**
   * Выбор при создании и смене: подключение своё и модель есть в его списке у поставщика. Обращение к поставщику идёт
   * под общим пределом 3.2 (429 too-many); отказ поставщика — 502 с причиной; хранилище ключей — ошибки шва 2.4.
   * manual — имя вписал человек (3.31, Т02.47): список поставщика не спрашивается, цена при лимите нужна как всегда.
   */
  check(actor: ChatActor, connectionId: string, model: string, manual?: boolean): Promise<ChoiceCheck>;
  /**
   * Готовый к потоку вызов: ключ расшифрован (заперто — ошибки шва 2.4, до сохранения сообщений). Обрыв signal
   * обрывает запрос к поставщику. Текст поставщика об ошибке наружу не отдаётся.
   */
  open(actor: ChatActor, target: ModelTarget): Promise<(request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>>;
  /** Лимит трат подключения в периоде момента at и есть ли цена модели (3.9) — перед каждым запросом к модели. */
  spend(actor: ChatActor, target: ModelTarget, at: Date): Promise<SpendGate>;
  /**
   * Запрос сейчас уйдёт к модели (3.36): отметка в базе, по которой расход посчитается, если сервер упадёт. Возвращает номер для
   * record. Не записалась — причина в логе, а запрос всё равно идёт.
   */
  start(actor: ChatActor, entry: SpendStart): Promise<string>;
  /** Записать расход закончившегося ответа (3.9). */
  record(actor: ChatActor, entry: SpendEntry): Promise<void>;
}

const usageOf = (u: ModelUsage): Usage => ({ input: u.inputUnits, output: u.outputUnits, extra: (u.extra as Usage['extra']) ?? null });

/** Умолчание человека из 3.6 (#194, договор 7908541601): основное подключение и его модель; нет — ModelError. */
export interface DefaultModelSource {
  defaultFor(actor: ChatActor): Promise<{ readonly connectionId: string; readonly provider: ModelProvider; readonly model: string }>;
}

export interface ModelGatewayOptions {
  /** Общий с адресами подключений предел обращений к поставщику (20 в минуту на человека, 3.2). */
  readonly providerLimit?: RateLimiter;
}

type OwnChoice = { readonly connectionId: string | null; readonly model: string | null };
const hasChoice = (own: OwnChoice | undefined): boolean => own !== undefined && (own.connectionId !== null || own.model !== null);

/** Свой выбор чата, затем агента; null — своего выбора нет, решает умолчание. */
function ownChoice(
  chat: OwnChoice,
  agent: OwnChoice | undefined,
  list: readonly { readonly id: string; readonly provider: ModelProvider }[],
): PickResult | null {
  for (const own of [chat, agent]) {
    if (own === undefined || !hasChoice(own)) continue;
    if (own.model === null) return { ok: false, error: 'no-model' };
    // Подключение удалено (SET NULL) или его уже нет в списке человека.
    const c = own.connectionId === null ? undefined : list.find((x) => x.id === own.connectionId);
    if (!c) return { ok: false, error: 'no-connection' };
    return { ok: true, target: { connectionId: c.id, provider: c.provider, model: own.model } };
  }
  return null;
}

/** Настоящий слой моделей: подключения человека (шов 3.2), умолчание 3.6 и адаптер поставщика (#184, 7904945003). */
export function createModelGateway(
  connections: Pick<LlmConnections, 'list' | 'spendStatus' | 'recordSpend' | 'openSpend'>,
  llm: Pick<LlmService, 'adapterFor'> & DefaultModelSource,
  options: ModelGatewayOptions = {},
): ModelGateway {
  const providerLimit = options.providerLimit ?? new RateLimiter(RULES.modelProvider);
  return {
    async pick(actor, chat, agent) {
      // 1. Свой выбор чата; 2. модель агента (ставится с 3.14, до этого — только напрямую в базе).
      if (hasChoice(chat) || hasChoice(agent)) {
        const own = ownChoice(chat, agent, await connections.list(actor));
        if (own !== null) return own;
      }
      // 3. Умолчание проекта (Т02.23): проектов в Системе ещё нет; ветка встанет здесь вместе с ними.
      // 4. Основное подключение человека и его модель по умолчанию — в момент этого ответа, в чате не запоминается.
      try {
        const d = await llm.defaultFor(actor);
        return { ok: true, target: { connectionId: d.connectionId, provider: d.provider, model: d.model } };
      } catch (err) {
        if (isModelError(err) && (err.reason === 'no-connection' || err.reason === 'no-model')) return { ok: false, error: err.reason };
        throw err;
      }
    },
    async tools(actor) {
      const list = await connections.list(actor);
      const main = list.find((c) => c.role === 'main');
      return (chat, agent) => {
        const own = ownChoice(chat, agent, list);
        if (own !== null) return own.ok ? modelHasTools(own.target.provider, own.target.model) : null;
        return main === undefined || main.defaultModel === null ? null : modelHasTools(main.provider, main.defaultModel);
      };
    },
    async check(actor, connectionId, model, manual = false) {
      // Своё ли подключение — до обращения к поставщику: чужое и несуществующее предел не тратят и отвечают одинаково.
      if (!(await connections.list(actor)).some((c) => c.id === connectionId)) return 'unknown-connection';
      // На подключении с лимитом модель без цены не выбрать (3.9) — тоже до обращения к поставщику.
      const gate = await connections.spendStatus(actor, connectionId, model, new Date());
      if (!gate.ok) return 'unknown-connection';
      if (gate.value.limit !== null && !gate.value.priced) return 'no-price';
      if (manual) return 'ok';
      if (!providerLimit.take(actor.id)) {
        throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(providerLimit.retryAfterSeconds(actor.id)) });
      }
      let adapter;
      try {
        adapter = await llm.adapterFor(actor, connectionId);
      } catch (err) {
        // Подключение удалили между проверками.
        if (err instanceof HttpError && err.status === 404) return 'unknown-connection';
        // Адрес «совместимого» отклонён до запроса (3.6: address-refused) — как отказ поставщика.
        if (isModelError(err)) throw new HttpError(502, { error: err.reason });
        throw err;
      }
      try {
        const models = await adapter.listModels();
        return models.some((m) => m.id === model) ? 'ok' : 'unknown-model';
      } catch (err) {
        if (isModelError(err)) throw new HttpError(502, { error: err.reason });
        throw err;
      }
    },
    async open(actor, target) {
      const adapter = await llm.adapterFor(actor, target.connectionId);
      return async function* (request, signal) {
        const messages: ModelMessage[] = [
          { role: 'system', parts: [{ type: 'text', text: request.system }] },
          ...request.messages.map((m) => ({ role: m.role, parts: m.parts as ModelMessage['parts'] })),
        ];
        try {
          for await (const ev of adapter.stream({
            model: target.model,
            messages,
            signal,
            ...(request.cache ? { cache: true } : {}),
            ...(request.tools && request.tools.length > 0 ? { tools: request.tools } : {}),
            ...(request.maxOutputUnits !== undefined ? { maxOutputUnits: request.maxOutputUnits } : {}),
          })) {
            if (ev.type === 'text-delta') yield { type: 'text', text: ev.text };
            else if (ev.type === 'done') yield { type: 'done', parts: ev.parts as readonly MessagePart[], usage: usageOf(ev.usage), finish: ev.finish };
            else if (ev.type === 'stopped') yield { type: 'stopped', parts: ev.parts as readonly MessagePart[], usage: usageOf(ev.usage) };
            // reasoning-delta не показывается в этапе 3; вызовы инструментов приходят частями tool-call в done (3.13).
          }
        } catch (err) {
          if (isModelError(err)) {
            yield {
              type: 'error',
              reason: (ERROR_REASONS as readonly string[]).includes(err.reason) ? (err.reason as ErrorReason) : 'other',
              ...(attachmentsRefused(err) ? { filesRefused: true } : {}),
            };
            return;
          }
          throw err;
        }
      };
    },
    async spend(actor, target, at) {
      const r = await connections.spendStatus(actor, target.connectionId, target.model, at);
      // Подключение удалили между выбором и проверкой — как удалённое подключение выбора (3.4).
      if (!r.ok) throw new HttpError(409, { error: 'no-connection' });
      return r.value;
    },
    async start(actor, { target, id = randomUUID(), ...entry }) {
      try {
        await connections.openSpend(actor, { id, ...target, ...entry });
      } catch (err) {
        console.error(`чат: начало запроса к модели не отмечено (${String(codeOf(err) ?? 'ошибка')})`);
      }
      return id;
    },
    async record(actor, entry) {
      // Частичный расход (есть вход без выхода или наоборот) идёт в шов как есть, недостающее — 0: шов оценит
      // только недостающую сторону (договор #214 7919982824, п. 3). Нет ни входа, ни выхода — null, оценка целиком.
      const usage: ProviderUsage | null =
        entry.usage !== null && (entry.usage.input !== null || entry.usage.output !== null)
          ? { input: entry.usage.input ?? 0, output: entry.usage.output ?? 0, extra: entry.usage.extra }
          : null;
      await connections.recordSpend(actor, {
        ...(entry.id === undefined ? {} : { id: entry.id }),
        connectionId: entry.target.connectionId,
        messageId: entry.messageId,
        provider: entry.target.provider,
        model: entry.target.model,
        usage,
        inputChars: entry.inputChars,
        outputChars: entry.outputChars,
        refusedBeforeStream: entry.refusedBeforeStream,
        at: entry.at,
      });
    },
  };
}

// ---- Пределы (выбор разработчика, названы в договоре) ----

export const CHAT_LIMITS = {
  /** Идущих ответов у одного человека. */
  runningPerPerson: 4,
  /** Отправок сообщений на человека. */
  send: { max: 30, windowMs: 60_000 },
  /** Запросов «что нового» на человека. */
  updates: { max: 600, windowMs: 60_000 },
  /** Одновременно ждущих запросов «что нового» на человека. */
  waitingPerPerson: 8,
  /** «Что нового» открытого чата (5.35): открытых страниц на человека (ход своего ответа считается отдельно), на чат и запросов. */
  newsPerPerson: 8,
  newsPerChat: 200,
  news: { max: 600, windowMs: 60_000 },
  /** Знаков в сообщении человека. */
  textMax: 100_000,
  /** Тело отправки: 100 000 знаков даже экранированными \uXXXX помещаются. */
  sendBodyMax: 1024 * 1024,
  /** Сообщений истории в запросе к модели (одна страница шва). */
  historyMax: 200,
  titleMax: 200,
} as const satisfies Record<string, number | RateRule>;

/** Сколько ждёт пустой запрос «что нового». */
export const POLL_WAIT_MS = 20_000;
/** Как часто идущий ответ пишется в базу (решение 7904637004, п. 4). */
export const FLUSH_MS = 2_000;
/**
 * Человек «смотрит в чат», если его запрос «что нового» открыт сейчас или закончился не раньше этого срока назад
 * (карточка 4.1, предел исполнителя): между двумя запросами экрана всегда есть зазор.
 */
export const WATCH_GRACE_MS = 5_000;
/** Сколько закончившийся ответ ещё держится в памяти для запросов «что нового». */
export const KEEP_FINISHED_MS = 60_000;
/** Сколько отправка ждёт записи прошлого ответа чата (3.24); из них SAVE_GRACE_MS — пока он сам дойдёт до записи. */
export const SAVE_WAIT_MS = 10_000;
const SAVE_GRACE_MS = 1_000;

// ---- Ход ответа в памяти ----

interface Run {
  readonly messageId: string;
  readonly chatId: string;
  readonly owner: ChatActor;
  readonly target: ModelTarget;
  readonly abort: AbortController;
  readonly waiters: Set<() => void>;
  /** Сколько запросов «что нового» от видимого экрана ждут сейчас (4.1). */
  watching: number;
  /** Когда экран человека последний раз был здесь; 0 — ушёл (4.1). */
  seenAt: number;
  /** Закончился на глазах у человека (4.1); решается в settle. */
  watched: boolean;
  text: string;
  /** Итоговые части от поставщика (done/stopped); без них — текст. */
  finalParts: readonly MessagePart[] | undefined;
  status: MessageStatus;
  errorReason: ErrorReason | null;
  /** Законченный ответ неполный (3.24): предел длины или фильтр поставщика. */
  cut: MessageCut | null;
  /** Лимит трат остановил ответ между кругами инструмента (3.24): снимок на этот момент. */
  limit: MessageLimit | null;
  usage: Usage | undefined;
  /** Знаков запроса текущего круга (подсказка и история) — для оценки расхода, если поставщик его не вернул (3.9). */
  inputChars: number;
  /** Вызов модели этого ответа: круги инструмента и пересказ после ответа (3.13). */
  readonly call: (request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>;
  /** Запрос текущего круга (до первого круга — пустой). */
  request: ModelRequest;
  /** Части прошлых кругов: текст, tool-call, tool-result — транскрипт ответа (Р7, Т07.03). */
  transcript: MessagePart[];
  /** С какого знака run.text начался текущий круг. */
  roundStart: number;
  /** Показывать ли черновик до проверки (6.44). */
  readonly showDrafts: boolean;
  /** Номер круга «модель → инструмент → модель», с 1. */
  round: number;
  /**
   * Расход последнего круга уже записан (круг инструмента закончился, а следующего запроса не было: стоп, лимит
   * трат). Итог ответа тогда не пишет вторую строку за тот же круг (3.9; возврат робота, решение тимлида 7935940226).
   */
  spentRecorded: boolean;
  /** Номер идущего запроса к модели (3.36); нет — запрос ещё не ушёл или его расход уже записан. */
  spendId: string | undefined;
  /** Агент чата: от его имени модель обращается к инструменту (журнал memory.read). */
  readonly agentId: string;
  /** Подсказка агента чата (3.14): прочитана до сохранения сообщений; null — нет. */
  readonly agentPrompt: string | null;
  /** Сообщение человека, на которое идёт ответ: из него слова в узле задачи (6.43). */
  readonly personMessageId: string;
  /** Ждавшие сообщения, ушедшие вместе с ним (6.63): ответ один на все. */
  readonly earlier: readonly string[];
  /** Ждавшие сообщения уходят вслед за этим ответом: кончилось — известно, есть ли следующий (6.63). */
  leaving: Promise<void> | null;
  /** Слова человека, на которые дан ответ: по ним подбирается память (6.59). */
  readonly asked: string;
  /** Ответ на сообщение, отправленное взамен прежнего (6.48). */
  readonly again: boolean;
  /** Сделанное прежними попытками (6.48): ответы, продолжающие план, это тоже не повторяют. */
  readonly made: readonly MadeCall[];
  /** План в начале ответа и пункт, который агент возьмёт следующим сам (6.59, Т07.49). */
  planned: readonly ChatTask[];
  nextItem: string | null;
  /** Ответ, который агент начал вслед за этим. */
  nextId: string | null;
  /** Человек пробовал отправить сообщение, пока агент отвечал: дальше этого ответа агент сам не идёт. */
  yields: boolean;
  /** Задачи чата, какими их видела модель в этом ответе (6.43). */
  tasks: TaskSight;
  /** Вызовов task в этом ответе (6.43): у них свой предел. */
  taskCalls: number;
  /** Скиллы ответа (6.51): версии на его начало, что взято и сколько вызовов. */
  skills: SkillSight;
  /** Включённые человеком скиллы, которых нет в этом ответе (6.61): работа стоит. */
  skillStop: readonly SkillStop[];
  /** Спрашивает Мастер (Т07.61): правила плана предупреждают, а не останавливают. */
  master: boolean;
  warnings: readonly NotAccepted[];
  /** Мастер велел продолжить без скиллов, которые не поставить (Т07.42), и какие это. */
  readonly withoutStops: boolean;
  skillsSkipped: readonly SkillStop[];
  /** Названные у сообщений, на которые этот ответ (6.78): действуют и когда агент идёт по плану дальше сам. */
  readonly named: readonly SkillPart[];
  /** Запросов к поставщику в этом ответе: круги, где был только task, номер круга не двигают (6.43). */
  requests: number;
  /** Прочитанное из файлов (6.44, Т07.28): в прежних ответах, содержимым в этом запросе и инструментом. */
  readonly reading: { readonly read: Map<string, FileRead>; readonly unreadable: Set<string> };
  /** Инструменты ответа: в последнем круге их нет, при переделке они нужны снова (6.44). */
  tools: readonly ToolSpec[] | undefined;
  /** Вызовы инструментов за весь ответ (6.44): для проверок и чтобы переделка не повторила сделанное. */
  readonly calls: MadeCall[];
  /** Сколько раз ответ вернулся на переделку и что так и не выполнено (6.44). */
  redone: number;
  notAccepted: readonly NotAccepted[];
  /** Последний возвращённый черновик: переделка сорвалась — ответом остаётся он. */
  draft: { readonly text: string; readonly rules: readonly NotAccepted[] } | null;
  /** Экран с позицией меньше этой видел заменённый черновик: ему весь текст заново. */
  resetBelow: number;
  /** На сколько позиция ответа для экрана впереди длины текста: черновик заменён, прежние позиции больше не годятся. */
  shift: number;
  /** Сколько агентов создано в этом ответе (3.14: не больше одного). */
  agentsMade: number;
  /** Знаков из файлов, отданных инструментами в этом ответе (5.4). */
  fileChars: number;
  /** Код сейчас считает или ждёт очереди (6.67, Т16.67); null — нет. */
  code: 'queued' | 'running' | null;
  /** Запусков кода в этом ответе. */
  codeRuns: number;
  /** Файлы, которые поставщик не принял: запрос повторён без них (5.4). */
  filesNotSent: readonly string[];
  /** Файлы сообщения, содержимого которых модель не получила (5.18). */
  filesUnread: readonly FileUnread[];
  lastWrite: number;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  writing: Promise<unknown>;
  /** Поток закрыт, дальше — запись итога. */
  readonly ended: Promise<void>;
  readonly markEnded: () => void;
  /** Итог записан и расход ответа учтён (3.33): этого ждут проверка лимита и следующий пункт плана (6.59). */
  readonly spent: Promise<void>;
  readonly markSpent: () => void;
  /** Сверка с закрытым закончена или не вышла (5.34): до этого ответ для читателей ещё идёт. */
  readonly checked: Promise<void>;
  readonly markChecked: () => void;
  /** Итог готов для читателей (5.35): до этого ответ у них «Пишет…». */
  over: boolean;
  /** Итог для базы и его запись: идёт или прошла. */
  finalPatch: Parameters<Chats['updateMessage']>[2] | undefined;
  saving: Promise<boolean> | undefined;
  /** Закрытое, которое было в запросе (5.25): с ним сверяется готовый ответ. */
  closedCheck?: CheckMaterial | undefined;
  /** Закрытое части читателей, которое в запрос телом не ушло (5.27); null — такого нет или у модели нет инструментов. */
  closed: ClosedParts | null;
  /** Картинки и PDF среди него: их открывает recall_closed. */
  readonly closedFiles: Map<string, FilePart>;
  /** Номера ответов, которые модель открыла в этом ответе, и сколько раз она звала recall_closed. */
  readonly recalled: Set<number>;
  recalls: number;
  /** Последний номер в чате до этого ответа. */
  lastSeq: number;
}

const toolResult = (callId: string, isError: boolean, text: string): MessagePart => ({ type: 'tool-result', callId, isError, parts: [{ type: 'text', text }] });

/** Инструменты, которые только читают. Любой другой считается меняющим: новый инструмент без отметки до «в работе» закрыт (6.43, Т07.28). */
const READING_TOOLS: ReadonlySet<string> = new Set([GET_RECORD, RECALL_CLOSED, READ_FILE, SEARCH_FILE, LIST_CATEGORIES, GET_THING, TAKE_SKILL]);
/** Только показывают предложение, меняет кнопка человека: до «в работе» можно (решение #272 8000768805). Второй раз за ответ то же не предлагают. */
const PROPOSING_TOOLS: ReadonlySet<string> = new Set([PUT_IN_BASE, CHANGE_THING]);
const changesThings = (name: string): boolean => !READING_TOOLS.has(name);

const cutOf = (finish: FinishReason | undefined): MessageCut | null => (finish === 'max-units' ? 'length' : finish === 'filter' ? 'filter' : null);

/** Снимок лимита для сообщения; суммы — по тому же правилу, что в ответе 202 (limitJson). */
function limitSnapshot(gate: SpendGate): MessageLimit | null {
  if (gate.limit === null || !gate.limit.reached) return null;
  const { amount, period, spent, resetsAt } = limitJson(gate.limit, gate.hidden);
  return { scope: gate.scope, amount, period, spent, resetsAt };
}

/** Ответ идёт и ещё будет проверен либо уже переделывается (6.44, Т07.44). */
const beingChecked = (run: Run): boolean => run.status === 'streaming' && !run.master && (run.redone > 0 || toBeChecked(run.tasks, run.messageId));

/** Что видно о коде (Т16.67); пока ответ переделывается, — ничего. */
const codeNow = (run: Run): Run['code'] => (run.status === 'streaming' && run.redone === 0 ? run.code : null);
/** Пометка «проверяется»: пока считает код, на её месте строка о нём. */
const checkingNow = (run: Run): boolean => beingChecked(run) && codeNow(run) === null;

/** Итог ответа для базы; сказать нечего — поля нет. */
function outcomeOf(run: Run): { outcome?: MessageOutcome } {
  const outcome: MessageOutcome = {
    ...(run.cut !== null ? { cut: run.cut } : {}),
    ...(run.limit !== null ? { limit: run.limit } : {}),
    ...(run.filesNotSent.length > 0 ? { filesNotSent: run.filesNotSent } : {}),
    ...(run.filesUnread.length > 0 ? { filesUnread: run.filesUnread } : {}),
    ...(run.redone > 0 ? { redone: run.redone } : {}),
    ...(run.notAccepted.length > 0 ? { notAccepted: run.notAccepted } : {}),
    ...(run.skillStop.length > 0 ? { skillStop: run.skillStop } : {}),
    ...(run.warnings.length > 0 ? { warnings: run.warnings } : {}),
    ...(run.skillsSkipped.length > 0 ? { skillsSkipped: run.skillsSkipped } : {}),
  };
  return Object.keys(outcome).length > 0 ? { outcome } : {};
}

const partsOf = (text: string): MessagePart[] => (text === '' ? [] : [{ type: 'text', text }]);

/** Текст сообщения: все части text по порядку. */
export function textOf(parts: readonly RequestPart[]): string {
  let out = '';
  for (const p of parts) if (p.type === 'text') out += p.text;
  return out;
}

type AboutThing = NonNullable<Awaited<ReturnType<AgentBase['about']>>>;

/** Тело сообщения в запросе: текст и вложения на своих местах. */
type MessageBody = Pick<HistoryItem, 'text' | 'files' | 'filesChars' | 'wholeFiles' | 'closedFiles'>;

const skillsOf = (parts: readonly MessagePart[]): SkillPart[] => parts.filter((p): p is SkillPart => p.type === 'skill');
/** Скиллы нескольких сообщений, на которые один ответ: каждый один раз, имя — из последнего. */
const uniqueSkills = (parts: readonly SkillPart[]): SkillPart[] => [...new Map(parts.map((p) => [p.skillId, p])).values()];
const titlesOf = (parts: readonly SkillPart[]): Map<string, string> => new Map(parts.map((p) => [p.skillId, p.title]));
const filesOf = (parts: readonly MessagePart[]): FilePart[] => parts.filter((p): p is FilePart => p.type === 'file');

/** Экранирование содержимого файлов под семейство модели (правило мест сборщика 3.12). */
const escaperOf = (target: ModelTarget): ((text: string) => string) => {
  const family = modelFamily(target.provider, target.model);
  return (text) => escapeSlot(family, text);
};

/** Скиллы, названные у сообщения (6.78, Т07.34): по порядку выбора, повтор — один раз. */
function skillsField(body: Record<string, unknown>): string[] {
  const v = body['skills'];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 100) badRequest('skills');
  const ids = [...new Set(v.map((x: unknown) => (typeof x === 'string' && /^[0-9A-Za-z-]{1,64}$/.test(x) ? x.toLowerCase() : badRequest('skills'))))];
  if (ids.length > PERSON_SKILL_LIMITS.named) throw new HttpError(409, { error: 'too-many-skills', limit: PERSON_SKILL_LIMITS.named });
  return ids;
}

/** Поле files сообщения: нет — пусто; не список id, повтор или больше предела — 400. */
function filesField(body: Record<string, unknown>): string[] {
  const v = body['files'];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > FILE_LIMITS.perMessage) badRequest('files');
  const ids = v.map((x: unknown) => (typeof x === 'string' && /^[0-9A-Za-z-]{1,64}$/.test(x) ? x.toLowerCase() : badRequest('files')));
  if (new Set(ids).size !== ids.length) badRequest('files');
  return ids;
}

/** Что из ответа видно, пока он идёт: непроверенный текст последнего круга — по SHOW_DRAFTS (6.44). */
const shownText = (run: Run): string => (run.showDrafts || run.status !== 'streaming' ? run.text : run.text.slice(0, run.roundStart));
/** Части идущего ответа: транскрипт прошлых кругов инструмента и текст текущего круга (3.13). */
const liveParts = (run: Run): MessagePart[] => [...run.transcript, ...partsOf(shownText(run).slice(run.roundStart))];
/** Позиция ответа для экрана. */
const positionOf = (run: Run): number => shownText(run).length + run.shift;

/** Куски файлов, прочитанные в прежнем ответе: только результаты read_file, чужой текст за чтение не выдать. */
const spansIn = (parts: readonly MessagePart[]): { id: string; read: FileRead }[] => {
  const reads = new Set(parts.flatMap((p) => (p.type === 'tool-call' && p.name === READ_FILE ? [p.id] : [])));
  return parts.flatMap((p) => {
    const s = p.type === 'tool-result' && !p.isError && reads.has(p.callId) ? readSpan(p.parts.map((x) => x.text).join('')) : null;
    return s === null ? [] : [{ id: s.id, read: { spans: [[s.from, s.to]], total: s.total } }];
  });
};

function noteRead(run: Run, id: string, read: FileRead): void {
  const all = mergeRead(run.reading.read.get(id), read);
  if (all !== undefined) run.reading.read.set(id, all);
}

/** Записи памяти, которые модель достала для ответа: удачные результаты get_record, без повторов (3.13). */
export function memoryUsedOf(parts: readonly MessagePart[]): { ref: string; title: string }[] {
  const out: { ref: string; title: string }[] = [];
  for (const p of parts) {
    if (p.type !== 'tool-result' || p.isError) continue;
    const used = usedRecord(p.parts.map((x) => x.text).join(''));
    if (used !== null && !out.some((u) => u.ref === used.ref)) out.push(used);
  }
  return out;
}

/** Знаков запроса: подсказка и текст сообщений, включая результаты инструментов (оценка расхода 3.9). */
function charsOf(request: ModelRequest): number {
  let n = request.system.length;
  for (const m of request.messages) {
    for (const p of m.parts) {
      if (p.type === 'text') n += p.text.length;
      else if (p.type === 'tool-result') for (const x of p.parts) n += x.text.length;
      else if (p.type === 'tool-call') n += JSON.stringify(p.args).length;
      else if (isAttachment(p)) n += attachmentChars(p);
    }
  }
  return n;
}

export interface ChatRoutesOptions {
  readonly whoAmI: WhoAmI;
  /** Без шва или слоя моделей адреса отвечают 503. */
  readonly store?: Chats | undefined;
  readonly models?: ModelGateway | undefined;
  /** Мастер ли это сейчас: его работу правила предупреждают, а не останавливают (7.5, Т07.55). Нет — правила общие. */
  readonly isMaster?: ((personId: string) => Promise<boolean>) | undefined;
  /** Проверки ответа сверх чтения материалов (6.44): сюда встанут признаки скиллов (6.8, Т07.18). */
  readonly answerChecks?: readonly AnswerCheck[] | undefined;
  /** Показывать ли черновик до проверки; нет — SHOW_DRAFTS. */
  readonly showDrafts?: boolean | undefined;
  /** Память чата (3.13): индекс, get_record, пересказ. Нет — запрос без памяти, как в 3.12. */
  readonly memory?: Memory | undefined;
  /** Уведомления и непрочитанное (4.1). Нет — чат работает без них. */
  readonly notifications?: Notifications | undefined;
  /** Предел «прочитать чат», общий с адресами уведомлений. */
  readonly notificationsLimit?: RateLimiter;
  /** Файлы чата (5.2). Нет — сообщение с файлами не принимается, приложенные раньше уходят ссылкой. */
  readonly files?: ChatFiles | undefined;
  /** Узлы задач (6.43). Нет — агент задач не ведёт. */
  readonly tasks?: Tasks | undefined;
  /** Скиллы в ответах агента (6.51); нет — инструмента take_skill нет. */
  readonly skills?: SkillUse | undefined;
  /** Скиллы, которые человек включил и отключил себе (6.61); нет — адресов нет и кнопок под ответом нет. */
  readonly personSkills?: PersonSkills | undefined;
  /** Поставить задание «пересказать прежние чаты человека» (3.25). Нет — прежние чаты не пересказываются. */
  readonly queuePrevious?: (actor: ChatActor, since: Date) => Promise<void>;
  /** Агент и база (5.10): инструменты, предложения и ответ на них. Нет — агент базы не касается. */
  readonly agentBase?: AgentBase | undefined;
  /** Байты рабочей копии личного файла (5.10). */
  readonly copies?: CopyBytes | undefined;
  /** Выполнить код (6.67). Нет или песочницы на установке нет — агент кодом не считает и не обещает. */
  readonly code?: CodeToolDeps | undefined;
  /** Рабочая копия появилась в базе: разобрать её текст. */
  readonly onCopied?: () => void;
  readonly now?: () => number;
  /** Подмена времён ожидания — только модульные тесты. */
  readonly pollWaitMs?: number;
  readonly flushMs?: number;
  readonly saveWaitMs?: number;
}

export interface ChatRoutes {
  (req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void>;
  /** Для тестов и остановки сервера: дождаться окончания всех идущих ответов. */
  idle(): Promise<void>;
  /** После старта: отправить сообщения, которые ждали, когда сервер остановился (6.63). */
  resumeWaiting(): Promise<void>;
  /** Задание очереди (3.25): пересказать прежние чаты человека — те, где после since никто не писал (3.29). */
  summarizePrevious(actor: ChatActor, since: Date, signal: AbortSignal): Promise<void>;
  /** У людей изменились права (5.35): страницы, где из-за этого что-то закрылось, перечитают ленту. ids — у каких вещей; null — неизвестно. */
  rightsChanged(ids: readonly string[] | null): Promise<void>;
  /** Под ответом появился готовый файл: его проверили (6.67). Открытые страницы участников получат ответ заново. */
  answerChanged(chatId: string, messageId: string): void;
  /** Дождаться записи ответов человека, уже показанных законченными (5.11): до неё поиск по базе их не видит. */
  answersSaved(personId: string): Promise<void>;
}

/** Вид задания очереди: пересказ прежних чатов человека (3.25). */
export const PREVIOUS_CHATS_JOB = 'chats.summaries';

const latest = (a: Date, b: Date | undefined): Date => (b !== undefined && b > a ? b : a);

/** since — когда создан новый чат (часы базы). */
export type PreviousChatsData = { readonly since?: string };

/** Задание — до start() очереди; сам чат собирается позже, поэтому routes — функция. */
export function definePreviousChatsJob(queue: JobQueue, routes: () => Promise<ChatRoutes>): void {
  queue.define<PreviousChatsData>({
    name: PREVIOUS_CHATS_JOB,
    handler: async (run) => {
      if (run.actor.kind !== 'person') return;
      // Задание от версии без since (3.29): какой чат тогда был новым, не узнать — прежние возьмёт следующий новый чат.
      const since = new Date(run.data.since ?? NaN);
      if (Number.isNaN(since.getTime())) return;
      await (await routes()).summarizePrevious({ id: run.actor.id, email: run.actor.email }, since, run.signal);
    },
    // Отказ модели заданием не считается (не повторяется до следующего нового чата); повтор — только после сбоя сервера.
    retryLimit: 1,
    heartbeatSeconds: 30,
  });
}

const ID = '([0-9A-Za-z-]{1,64})';
const CHAT_RE = new RegExp(`^${CHATS_API}/${ID}$`);
const MESSAGES_RE = new RegExp(`^${CHATS_API}/${ID}/messages$`);
const UPDATES_RE = new RegExp(`^${CHATS_API}/${ID}/messages/${ID}/updates$`);
const NEWS_RE = new RegExp(`^${CHATS_API}/${ID}/news$`);
const OPEN_RE = new RegExp(`^${CHATS_API}/${ID}/messages/${ID}/open$`);
/** Код и вывод под ответом (6.67). */
const CODE_RE = new RegExp(`^${CHATS_API}/${ID}/messages/${ID}/code$`);
const STOP_RE = new RegExp(`^${CHATS_API}/${ID}/stop$`);
/** Мастер продолжает этот ответ без скилла, который остановил его (7.5, Т07.55). */
const WITHOUT_SKILLS_RE = new RegExp(`^${CHATS_API}/${ID}/messages/${ID}/continue-without-skill$`);
const WAITING_SEND_RE = new RegExp(`^${CHATS_API}/${ID}/waiting/send$`);
const WAITING_RE = new RegExp(`^${CHATS_API}/${ID}/waiting/${ID}$`);
const MODEL_RE = new RegExp(`^${CHATS_API}/${ID}/model$`);
const ARCHIVE_RE = new RegExp(`^${CHATS_API}/${ID}/archive$`);
const TASKS_RE = new RegExp(`^${CHATS_API}/${ID}/tasks$`);
const TASK_RE = new RegExp(`^${CHATS_API}/${ID}/tasks/([1-9]\\d{0,8})$`);
const READ_RE = new RegExp(`^${CHATS_API}/${ID}/read$`);
const PROPOSAL_RE = new RegExp(`^${CHATS_API}/${ID}/proposals/${ID}$`);
const SKILLS_RE = new RegExp(`^${CHATS_API}/${ID}/skills$`);
const SKILL_RE = new RegExp(`^${CHATS_API}/${ID}/skills/${ID}(/off)?$`);
const AGENT_RE = new RegExp(`^${AGENTS_API}/${ID}$`);
const AGENT_MODEL_RE = new RegExp(`^${AGENTS_API}/${ID}/model$`);

const NOT_FOUND = { error: 'not-found' } as const;
/** Чат уведомлений не принимает ни файлов (решение #250 7947105688), ни названных скиллов (6.78). */
const SKILLS_NOT_HERE = { error: 'skills-not-here' } as const;
const FILES_NOT_HERE = { error: 'files-not-here' } as const;
/** Заменить нечего (6.48): ответ принят, ещё идёт, уже заменён или после него в чате писали. */
const NOT_RETRYABLE = { error: 'not-retryable' } as const;
/** Столько последних сообщений просматривается, чтобы найти слова человека, на которые дан последний ответ (6.48). */
const RETRY_TAIL = 50;

/** На что отвечает агент. page — сообщения чата до слов человека, от новых к старым. */
interface AnswerInput {
  readonly chat: Chat;
  readonly text: string;
  readonly files: readonly FilePart[];
  readonly page: readonly ChatMessage[];
  readonly more: boolean;
  /** Ответы на прежнее сообщение, вместо которого пришло это (6.48), от старых к новым. */
  readonly attempts?: readonly ChatMessage[];
  /** Вещь, о которой пишет человек (5.10). */
  readonly about: AboutThing | null;
  /** Скиллы, названные у сообщений, на которые этот ответ (6.78). */
  readonly named: readonly SkillPart[];
  /** Ждавшие сообщения (6.63), на которые этот же ответ: их слова уже в text. */
  readonly earlier?: readonly string[];
  /** Агент продолжает сам: слова Системы вместо нового сообщения; after — ответ, вслед за которым он идёт по плану (6.59). */
  readonly goOn?: { readonly after?: Run; readonly note: string };
  /** Без скиллов, которые не поставить (Т07.42). */
  readonly withoutStops?: boolean;
}

/** Что пересказать: сообщения чата до upto; inputChars и maxChunks — пределы, если они меньше обычных COMPRESS. */
interface SummaryWork {
  readonly actor: ChatActor;
  readonly chatId: string;
  readonly target: ModelTarget;
  readonly call: Run['call'];
  /** Сообщение, на которое пишется расход. */
  readonly messageId: string;
  readonly upto: number;
  readonly inputChars?: number;
  readonly maxChunks?: number;
}

/** Пересказ чата в работе: чем оборвать и чем кончится. */
interface Summarizing {
  readonly abort: AbortController;
  readonly done: Promise<SummaryText | null>;
}
interface SummaryText {
  readonly text: string;
  readonly uptoSeq: number;
  /** Номера сообщений до uptoSeq, которых в пересказе нет (5.25). */
  readonly omitted: readonly number[];
}

/** Поле запроса, к которому относится отказ шва. */
const FIELD: Partial<Record<ChatError, string>> = {
  'bad-title': 'title',
  'bad-cursor': 'cursor',
  'bad-parts': 'text',
  'too-large': 'text',
  'bad-model': 'model',
  'bad-name': 'name',
  'bad-prompt': 'prompt',
};

/** Отказ шва → HTTP. Чужое (forbidden, чужой агент) отвечает как несуществующее (Т11.04). */
function storeFail(error: ChatError): never {
  if (error === 'not-found' || error === 'forbidden' || error === 'bad-agent') throw new HttpError(404, NOT_FOUND);
  if (error === 'system-agent' || error === 'archived') throw new HttpError(409, { error });
  if (error === 'hidden-source' || error === 'closed-to-you') throw new HttpError(409, { error });
  if (error === 'unknown-connection') throw new HttpError(400, { error: 'unknown-connection', field: 'connectionId' });
  throw new HttpError(400, { error: 'bad-request', field: FIELD[error] ?? 'body' });
}

function ok<T>(r: ChatResult<T>): T {
  if (!r.ok) storeFail(r.error);
  return r.value;
}

const ANSWER_STATUS: Record<AnswerError, number> = {
  'bad-kind': 400,
  'bad-title': 400,
  'bad-person': 400,
  'bad-visibility': 400,
  'bad-category': 400,
  forbidden: 403,
  'upload-forbidden': 403,
  'widens-access': 403,
  'not-found': 404,
  'name-taken': 409,
  answered: 409,
  changed: 409,
  expired: 410,
  missing: 503,
  'no-space': 507,
};

/** Предложение под ответом агента (5.10): слова карточки собирает экран из этих полей, а не модель. */
const proposalJson = (p: Proposal) => ({
  id: p.id,
  kind: p.kind,
  state: p.state,
  thing: p.thing,
  categories: p.categories,
  categoriesNow: p.categoriesNow,
  visibility: p.visibility,
  seenNow: p.seenNow,
  seenAfter: p.seenAfter,
  expiresAt: p.expiresAt.toISOString(),
  resultId: p.resultId,
});

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** Почему ждущее сообщение не ушло (6.63): слова отказа обычной отправки, договор #367; прочее — unavailable. */
const WAITING_PROBLEMS: ReadonlySet<unknown> = new Set(['no-model', 'no-connection', 'no-price', 'limit-reached', 'personal-closed', 'keys-unavailable', 'archived']);

function waitingProblem(err: unknown): string {
  let known: unknown = err;
  try {
    seamThrown(err);
  } catch (e) {
    known = e;
  }
  const code = known instanceof HttpError ? known.body['error'] : undefined;
  return WAITING_PROBLEMS.has(code) ? String(code) : 'unavailable';
}

/** Личное сейчас не открыть: заперто, не создано или хранилище не отвечает. */
const VAULT_CODES: ReadonlySet<unknown> = new Set([PERSONAL_CLOSED, PERSONAL_ABSENT, KEYS_UNAVAILABLE]);

function allow(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
}

/** Дождаться, но не дольше ms. */
async function within(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

function notFound(): never {
  throw new HttpError(404, NOT_FOUND);
}

function badRequest(field: string): never {
  throw new HttpError(400, { error: 'bad-request', field });
}

/** Целое из строки запроса: нет — undefined; не целое или вне [min, max] — 400. */
function intParam(params: URLSearchParams, name: string, min: number, max: number): number | undefined {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  if (!/^\d{1,16}$/.test(raw)) badRequest(name);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) badRequest(name);
  return n;
}

/** Чтение чужого чата одним человеком в пределах этого срока — одно открытие в журнале. */
const OPENED_ONCE_MS = 15 * 60_000;

/** removed — только когда отключён: у остальных поля нет. */
const skillMark = (m: SkillMark) => ({ remove: m.remove, ...(m.removed ? { removed: true } : {}) });

/** Писать в чат и получать ответы может только его владелец; одно правило для отправки и признака canSend. */
const mayWrite = (actor: ChatActor, chat: Chat): boolean => chat.ownerId === actor.id;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

const agentJson = (a: Agent) => ({
  id: a.id,
  name: a.name,
  isDefault: a.isDefault,
  // Модель агента (3.14); null — умолчание. connectionMissing — подключение модели удалено.
  connectionId: a.connectionId,
  model: a.model,
  connectionMissing: a.model !== null && a.connectionId === null,
  hasPrompt: a.hasPrompt,
  system: a.system,
});

/** Чья модель действует в чате сейчас (3.14): свой выбор чата, модель агента или умолчание; без обращения к поставщику. */
export function modelSourceOf(chat: Chat, agent: Agent | undefined): 'chat' | 'agent' | 'default' {
  if (chat.model !== null) return 'chat';
  if (agent !== undefined && agent.model !== null) return 'agent';
  return 'default';
}

/** Тело адресов агента: подсказка до 20 000 знаков (в UTF-8 до 4 байт на знак) и прочие поля. */
const AGENT_BODY_MAX = 100_000;

/** Поле prompt в теле: нет — undefined; null или пустое — снять (null); не строка или длиннее предела — 400. */
function promptField(body: Record<string, unknown>): string | null | undefined {
  const v = body['prompt'];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string' || v.length > MAX_AGENT_PROMPT) badRequest('prompt');
  return v.trim() === '' ? null : v;
}

interface Choice {
  connectionId: string;
  model: string;
}

/** Имя модели вписано руками (3.31, Т02.47): manual — true, false или нет. */
function manualOf(body: Record<string, unknown>): boolean {
  const v = body['manual'];
  if (v !== undefined && v !== null && typeof v !== 'boolean') badRequest('manual');
  if (v === true && typeof cleanModelId(body['model']) !== 'string') badRequest('model');
  return v === true;
}

/** Выбор модели в теле: оба поля или ни одного (null — ни одного); одно без другого или не строка — 400 с полем. */
function choiceOf(body: Record<string, unknown>, required: boolean): Choice | null {
  const conn = body['connectionId'];
  const model = body['model'];
  const noConn = conn === undefined || conn === null;
  const noModel = model === undefined || model === null;
  if (noConn && noModel && !required) return null;
  if (noConn || typeof conn !== 'string' || !/^[0-9A-Za-z-]{1,64}$/.test(conn)) badRequest('connectionId');
  if (noModel || typeof model !== 'string' || model.trim() === '' || model.length > 200) badRequest('model');
  return { connectionId: conn, model: model.trim() };
}

export function createChatRoutes(options: ChatRoutesOptions): ChatRoutes {
  const { whoAmI } = options;
  const now = options.now ?? Date.now;
  const pollWaitMs = options.pollWaitMs ?? POLL_WAIT_MS;
  const flushMs = options.flushMs ?? FLUSH_MS;
  const saveWaitMs = options.saveWaitMs ?? SAVE_WAIT_MS;
  const sendLimit = new RateLimiter(CHAT_LIMITS.send, now);
  // Новые агенты (3.14): 10 в час на человека — и инструментом в чате, и адресом.
  const agentCreateLimit = new RateLimiter(RULES.agentCreate, now);
  // Правка плана задачи человеком (6.45).
  const taskEditLimit = new RateLimiter(RULES.taskEdit, now);
  const setTypeLimit = new RateLimiter(RULES.setType, now);
  const updatesLimit = new RateLimiter(CHAT_LIMITS.updates, now);
  const newsLimit = new RateLimiter(CHAT_LIMITS.news, now);
  const news = new ChatNews(now);
  const readLimit = options.notificationsLimit ?? new RateLimiter(RULES.notifications, now);

  /** Идущие ответы по id сообщения агента; закончившиеся держатся KEEP_FINISHED_MS. */
  const runs = new Map<string, Run>();
  /** Чат → id идущего ответа (или 'reserved' на время проверок отправки). */
  const busyChats = new Map<string, string>();
  /** Когда человек последний раз открыл чужой чат (ключ — человек и чат): чтобы не писать в журнал каждую страницу. */
  const openedAt = new Map<string, number>();
  /** Человек → число идущих ответов (с учётом резерва). */
  const runningOf = new Map<string, number>();
  /** Закончившийся ответ чата, которого ещё нет в базе: следующая отправка его ждёт (3.24). */
  const unsaved = new Map<string, Run>();
  /** Закончившиеся ответы, расход которых ещё не учтён: проверка лимита их ждёт (3.33). */
  const unspent = new Set<Run>();
  /** Ответы, которые ещё сверяются с закрытым или будут (5.34), по id: читатель законченными их не видит. */
  const unchecked = new Map<string, Run>();
  const waitingOf = new Map<string, number>();
  /** Человек → сколько его страниц ждут нового (5.35). */
  const newsOf = new Map<string, number>();
  /** Чаты, где есть кому уйти, когда агент закончит (6.63); стоящие с причиной сюда не входят. */
  const waitingChats = new Set<string>();
  /** Сколько раз менялась очередь: чата — для ухода, человека в чате (ключ — чат и человек) — для его экрана. */
  const waitingChanges = new Map<string, number>();
  const active = new Set<Promise<void>>();
  /** Чат → идущий пересказ (3.25, Т05.24): на чат один за раз. Сервер у установки один, после перезапуска запросов нет. */
  const summarizing = new Map<string, Summarizing>();
  /** Люди, у которых задание «пересказать прежние чаты» поставлено или идёт: второго не ставим. Значение — когда создан последний новый чат (3.29). */
  const previousQueued = new Map<string, Date>();

  const inc = (m: Map<string, number>, k: string, d: number): void => {
    const v = (m.get(k) ?? 0) + d;
    if (v <= 0) m.delete(k);
    else m.set(k, v);
  };

  async function signedIn(req: IncomingMessage): Promise<ChatActor> {
    const user = await whoAmI(req);
    if (!user) throw new HttpError(401, { error: 'not-signed-in' });
    return { id: user.id, email: user.email ?? user.id };
  }

  /** Мастер ли человек сейчас (Т07.61). Не прочиталось — нет: останавливают его тогда те же правила, что всех. */
  async function isMaster(actor: ChatActor): Promise<boolean> {
    try {
      return (await options.isMaster?.(actor.id)) === true;
    } catch (err) {
      console.error(`чат: Мастер ли человек, не прочиталось (${String(codeOf(err) ?? 'ошибка')})`);
      return false;
    }
  }

  function store(): Chats {
    if (!options.store) throw new HttpError(503, { error: 'unavailable' });
    return options.store;
  }

  function models(): ModelGateway {
    if (!options.models) throw new HttpError(503, { error: 'unavailable' });
    return options.models;
  }

  const codeReady = (): boolean => options.code?.sandbox.available() === true;

  const runningIdOf = (chatId: string): string | null => {
    const id = busyChats.get(chatId);
    return id !== undefined && runs.has(id) ? id : null;
  };

  /** Чат для ответа: агенты и признак tools человека читаются один раз на запрос. */
  async function chatView(actor: ChatActor): Promise<(c: Chat) => ReturnType<typeof chatJson>> {
    const agents = await store().listAgents(actor);
    const tools = options.models ? await options.models.tools(actor) : () => null;
    // Чат агента уведомлений и чужой чат: модель отсюда не отвечает и не показывается.
    return (c) => chatJson(actor, c, agents, c.system !== null || !mayWrite(actor, c) ? null : tools(c, agents.find((a) => a.id === c.agentId)));
  }

  const chatJson = (actor: ChatActor, c: Chat, agents: readonly Agent[], tools: boolean | null) => ({
    id: c.id,
    agentId: c.agentId,
    title: c.title,
    personal: c.personal,
    // Своя модель чата (3.7); null — отвечает умолчание. connectionMissing — выбранное подключение удалено.
    // Подключение и непрочитанное — дело владельца: читающему по доступу их не показываем.
    connectionId: mayWrite(actor, c) ? c.connectionId : null,
    model: c.model,
    connectionMissing: mayWrite(actor, c) && c.model !== null && c.connectionId === null,
    modelSource: modelSourceOf(c, agents.find((a) => a.id === c.agentId)),
    // Даст ли Система память и инструменты модели, которая ответит сейчас (3.24); null — отвечать некому.
    tools,
    // Ведёт ли эта модель план задачи (Т07.43): план она пишет инструментом. Начатый прежней моделью остаётся виден и стоит.
    plan: tools === null ? null : tools ? ('on' as const) : ('no-tools' as const),
    createdAt: c.createdAt.toISOString(),
    lastMessageAt: iso(c.lastMessageAt),
    // Следить за ходом ответа может владелец; читающий узнаёт о начале и итоге из news (5.35).
    runningMessageId: mayWrite(actor, c) ? runningIdOf(c.id) : null,
    // Непрочитанное (4.1): 100 — «100 и больше». system — чат агента уведомлений.
    unread: mayWrite(actor, c) ? c.unread : 0,
    system: c.system,
    // Вправе ли человек писать сюда (5.5): тем же правилом, что отправка. Чужой чат, открытый по доступу, — только чтение.
    canSend: mayWrite(actor, c) && !c.archived,
    // В архиве (6.118): читать можно, писать нельзя никому.
    archived: c.archived === true,
    // С какого сообщения чат открыт остальным (Т05.34); null — с начала. Прежнее закрыто — автор может открыть и его (Т05.36).
    openFrom: mayWrite(actor, c) ? c.openFrom : null,
    // Какие ответы закрыты остальным: выбор автора при открытии (Т05.43); null — чат личный или никогда им не был.
    hide: mayWrite(actor, c) ? c.hide : null,
  });

  /** Сообщение для истории: у идущего ответа — свежий текст из памяти, а не из базы. */
  function messageJson(stored: ChatMessage, writing: ReadonlySet<string>, states: ReadonlyMap<string, OutwardState>, proposals: ReadonlyMap<string, readonly Proposal[]>, own: boolean, retryId: string | null, skipId: string | null, asks: ReadonlySet<string>, personal: ReadonlySet<string>, codeRuns: ReadonlyMap<string, CodeRunStatus>, skillsUsed: readonly ShownSkill[], lens: SkillLens | undefined, names: ReadonlyMap<string, string>, going: ReadonlySet<string>) {
    // Пока ответ идёт, читатель видит только «Пишет…»: ни текста, ни заглушки — открыт ли ему этот ответ, ещё не известно (Т05.53).
    const still = !own && (writing.has(stored.id) || (runs.get(stored.id)?.status ?? stored.status) === 'streaming');
    const m: ChatMessage = still ? { ...stored, status: 'streaming', errorReason: null, parts: [], outcome: null } : stored;
    const closed = !still && stored.closed === true;
    // Закрытый ответ (Т05.33, Т05.39) приходит из шва пустым; живой текст его тоже не показывает.
    const run = closed || still ? undefined : runs.get(m.id);
    // Шёл, когда список начали читать, и закончился, пока читали: следующего ответа в этом списке ещё нет. Отдаётся как идущий: итог и
    // номер следующего страница тут же получит ходом ответа, а «готово» здесь оставило бы её ни за кем не следить (6.158, Т07.49).
    const ended = run !== undefined && run.status !== 'streaming' && going.has(m.id);
    const status = ended ? 'streaming' : run ? run.status : m.status;
    const streaming = status === 'streaming';
    // Готовый файл агента (6.67) показывается вместе с законченным ответом.
    const all = (run ? (run.finalParts ?? liveParts(run)) : m.parts).filter((p) => !(streaming && m.role === 'agent' && p.type === 'file'));
    const codeRun = closed || streaming ? undefined : codeRuns.get(m.id);
    // Читающий по доступу видит сказанное и файлы, открытые ему самому. Работа инструментов и рассуждения могут нести
    // память и вещи владельца, которые ему не выданы (Т11.32: доступ — к одной вещи), поэтому дальше сервера не идут.
    // На месте личного файла — только то, что он здесь был: ни имени, ни id (Т05.32).
    // Названные скиллы (6.78) отдаются отдельно и только автору сообщения: здесь их нет ни для кого.
    const parts = own ? all.filter((p) => p.type !== 'skill') : all.filter((p) => p.type === 'text' || (p.type === 'file' && (states.has(p.fileId) || personal.has(p.fileId))));
    return {
      id: m.id,
      seq: m.seq,
      role: m.role,
      status,
      errorReason: ended ? null : run ? run.errorReason : m.errorReason,
      // Законченный ответ неполный (3.24): length — предел длины, filter — фильтр поставщика; иначе null.
      cut: ended ? null : run ? run.cut : (m.outcome?.cut ?? null),
      // Лимит трат на момент отказа (3.24, Т02.38): снимок, а не нынешние числа. Деньги владельца читающему не показываем.
      limit: !own || ended ? null : run ? run.limit : (m.outcome?.limit ?? null),
      // Файлы, которые модель не приняла: ответ дан без них (5.4). Файлы владельца читающему не показываем.
      filesNotSent: !own ? [] : run ? run.filesNotSent : (m.outcome?.filesNotSent ?? []),
      // Ответ не принят (6.44, 6.48): что не выполнено и можно ли изменить запрос и попробовать ещё раз.
      notAccepted: shownRules(run ? run.notAccepted : (m.outcome?.notAccepted ?? []), own),
      canRetry: own && !ended && m.id === retryId,
      // Мастеру вместо остановки (Т07.61): что из плана нарушено.
      warnings: !own ? [] : shownRules(run ? run.warnings : (m.outcome?.warnings ?? []), true),
      // Файлы сообщения, содержимого которых модель не получила, и почему (5.18).
      filesUnread: !own ? [] : run ? run.filesUnread : (m.outcome?.filesUnread ?? []),
      // Пометка «проверяется» и сколько раз ответ переделан (Т07.44).
      checking: own && run !== undefined && checkingNow(run),
      redone: !own ? 0 : run ? run.redone : (m.outcome?.redone ?? 0),
      // Агент считает кодом или ждёт очереди (Т16.67) — только спросившему, как и сам идущий ответ.
      code: own && run !== undefined ? codeNow(run) : null,
      // Чем кончился последний запуск кода (Т16.61, Т16.67). Человек остановил ответ сам — о неудаче не говорим.
      ...(codeRun === undefined || (codeRun !== 'ok' && (run ? run.status : m.status) === 'stopped') ? {} : { codeRun: { status: codeRun } }),
      // У файла — состояние для смотрящего (5.8); null — файл ему не открыт или удалён. ask — спросить автора, личный он или рабочий (5.15).
      parts: closed ? [{ type: 'closed-answer' }] : parts.map((p) => (p.type === 'file' && !own && !states.has(p.fileId) ? { type: 'personal-file' } : p.type === 'file' ? { ...p, state: states.get(p.fileId) ?? null, ...(asks.has(p.fileId) ? { ask: true } : {}), ...(m.role === 'agent' ? { source: 'agent' } : {}), ...(own && personal.has(p.fileId) ? { personal: true } : {}) } : p)),
      position: run ? positionOf(run) : textOf(parts).length,
      provider: m.responder.provider,
      model: m.responder.model,
      // Записи памяти, которые модель достала инструментом для этого ответа (3.13; экран — отдельной карточкой).
      memoryUsed: memoryUsedOf(parts),
      // Скиллы, взятые в этом ответе (6.51, Т07.35), — глазами читателя: скрытого нет вовсе, закрытый и удалённый без названия.
      // remove — можно отключить в этом чате; removed — отключён, можно включить обратно (6.61).
      skillsUsed: skillsUsed.map((k) => ('id' in k && lens ? { ...k, ...skillMark(lens.mark(m.id, k)) } : k)),
      // Включённые скиллы, без которых дан ответ (6.61, Т07.38): имя — только тому, кто включил.
      skillStop: lens?.stops(m.id, run ? run.skillStop : (m.outcome?.skillStop ?? []), run ? titlesOf(run.named) : names) ?? [],
      // Мастер может продолжить без них (Т07.42); skillsSkipped — уже продолжил.
      canSkip: own && !ended && m.id === skipId,
      skillsSkipped: !own ? [] : (lens?.stops(m.id, run ? run.skillsSkipped : (m.outcome?.skillsSkipped ?? []), run ? titlesOf(run.named) : names) ?? []),
      // Агенты, созданные в этом ответе по просьбе человека (3.14): экран показывает ссылку.
      agentsCreated: agentsCreatedOf(parts),
      // Сообщение отправлено взамен прежнего и отличается от него (6.48, Т07.50).
      edited: m.edited === true,
      // Предложения агента (5.10): видит только тот, кому на них отвечать.
      proposals: (proposals.get(m.id) ?? []).map(proposalJson),
      // Агент продолжил план сам, без нового сообщения человека (6.59, Т07.49).
      continued: m.continued,
      // Событие (4.1): код и данные, фразу собирает экран.
      event: m.event,
      createdAt: m.createdAt.toISOString(),
      // Только спросившему: закрыт кому-то из читателей, раскрыт или раскрыть нельзя (Т05.47).
      ...(m.forOthers !== undefined ? { forOthers: m.forOthers } : {}),
    };
  }

  // ---- Уведомления (4.1) ----

  /** Запись уведомления после действия: не прошла — ответ человеку тот же, в лог только код события. */
  async function tell(what: string, write: (n: Notifications) => Promise<unknown>): Promise<void> {
    if (!options.notifications) return;
    try {
      await write(options.notifications);
    } catch (err) {
      console.error(`уведомления: ${what} не записано (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /** Агент и чат уведомлений человека; не создались — список чатов и агентов всё равно отдаётся. */
  async function notificationsHome(actor: ChatActor): Promise<{ agentId: string; chatId: string } | null> {
    let home: { agentId: string; chatId: string } | null = null;
    await tell('создание агента', async (n) => {
      home = await n.ensure(actor);
    });
    return home;
  }

  const tellLimit = (actor: ChatActor, target: ModelTarget, gate: SpendGate): Promise<void> => {
    const { limit, scope } = gate;
    if (limit === null || !limit.reached) return Promise.resolve();
    return tell('llm-limit.reached', (n) => n.limitReached(actor, target.connectionId, scope, limit));
  };

  /** Сбой выданного ключа — его владельцу. Уведомление о самом ответе пишется вместе с ним, в save (4.4). */
  async function tellKeyTrouble(run: Run): Promise<void> {
    const reason = run.errorReason;
    if (reason !== null && (KEY_TROUBLES as readonly string[]).includes(reason)) {
      await tell('llm-key.unavailable', (n) => n.keyTrouble(run.owner, run.target.connectionId, reason as KeyTrouble));
    }
  }

  // ---- Запись идущего ответа в базу: не чаще раза в flushMs и один раз в конце ----

  /** true — записано (или правки больше некому ждать: сообщение уже закончено либо чат удалён). */
  function write(run: Run, patch: Parameters<Chats['updateMessage']>[2]): Promise<boolean> {
    run.lastWrite = now();
    const done = run.writing
      .then(async () => {
        const r = await store().updateMessage(run.owner, run.messageId, patch);
        // Не записалось (например, хранилище заперли на ходу): в памяти ответ цел, после перезапуска сообщение
        // получит interrupted. Текст ответа в лог не пишется.
        if (!r.ok) console.error(`чат: запись ответа не прошла (${r.error})`);
        return r.ok || r.error === 'finished' || r.error === 'not-found';
      })
      .catch((err: unknown) => {
        console.error(`чат: запись ответа оборвалась (${String(codeOf(err) ?? 'ошибка')})`);
        return false;
      });
    run.writing = done;
    return done;
  }

  /** Сколько знаков дал идущий запрос (3.36) — для той же записи, что и текст ответа. */
  const spendSoFar = (run: Run): Pick<MessagePatch, 'spend'> =>
    run.spendId === undefined ? {} : { spend: { id: run.spendId, outputChars: run.text.length - run.roundStart } };

  function scheduleFlush(run: Run): void {
    if (run.flushTimer !== undefined || run.status !== 'streaming') return;
    const wait = Math.max(0, run.lastWrite + flushMs - now());
    run.flushTimer = setTimeout(() => {
      run.flushTimer = undefined;
      if (run.status === 'streaming') void write(run, { parts: liveParts(run), ...spendSoFar(run) });
    }, wait);
  }

  function notify(run: Run): void {
    for (const w of [...run.waiters]) w();
  }

  /** Конец ответа: состояние в памяти, разбудить ждущих, освободить чат. Запись в базу — save(). */
  function settle(run: Run, status: Exclude<MessageStatus, 'streaming'>, reason: ErrorReason | null): void {
    if (run.status !== 'streaming') return;
    run.status = status;
    run.errorReason = reason;
    run.watched = run.watching > 0 || now() - run.seenAt <= WATCH_GRACE_MS;
    unsaved.set(run.chatId, run);
    unspent.add(run);
    void run.spent.then(() => unspent.delete(run));
    if (busyChats.get(run.chatId) === run.messageId) busyChats.delete(run.chatId);
    inc(runningOf, run.owner.id, -1);
    // Без await после освобождения: между ответом и ждущими не вклиниться (6.63).
    leave(run.chatId);
    notify(run);
  }

  /** Итог ответа в базу. Повторный вызов ждёт ту же запись; не прошла — следующий вызов пишет то же ещё раз. */
  function save(run: Run): Promise<boolean> {
    if (run.saving !== undefined) return run.saving;
    if (run.flushTimer !== undefined) {
      clearTimeout(run.flushTimer);
      run.flushTimer = undefined;
    }
    if (run.finalPatch === undefined) {
      // Итоговые части поставщика берутся, только если их текст совпадает с показанным в последнем круге (иначе —
      // показанный текст); впереди — транскрипт прошлых кругов инструмента (3.13).
      const shown = run.text.slice(run.roundStart);
      const tail = run.finalParts !== undefined && textOf(run.finalParts) === shown ? run.finalParts : partsOf(shown);
      const parts = [...run.transcript, ...tail];
      run.finalParts = parts;
      run.finalPatch = {
        parts,
        status: run.status,
        seen: run.watched,
        // Не на глазах — уведомление той же записью (4.4). Агент идёт по пунктам дальше (6.59) — оно одно, о последнем ответе.
        notify: !run.watched && run.nextId === null,
        ...(run.errorReason !== null ? { errorReason: run.errorReason } : {}),
        ...(run.usage !== undefined ? { usage: run.usage } : {}),
        ...outcomeOf(run),
        ...spendSoFar(run),
      };
    }
    run.saving = write(run, run.finalPatch).then((saved) => {
      if (!saved) run.saving = undefined;
      else if (unsaved.get(run.chatId) === run) unsaved.delete(run.chatId);
      return saved;
    });
    return run.saving;
  }

  /**
   * Дождаться, пока прошлый ответ чата окажется в базе (3.24, #256 7976557609): чат освобождается раньше записи, и
   * отправка сразу после конца ответа прочитала бы историю без него. Остановленный ответ мог ещё не дойти до записи (его
   * поток закрывается) — тогда пишем сами. Не записался за saveWaitMs и со второй попытки — 503: запрос к модели с дырой
   * в истории хуже отказа.
   */
  async function previousSaved(chatId: string): Promise<void> {
    const run = unsaved.get(chatId);
    if (run === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((r) => {
      timer = setTimeout(() => r(false), saveWaitMs);
    });
    let grace: ReturnType<typeof setTimeout> | undefined;
    const started = new Promise<void>((r) => {
      grace = setTimeout(r, Math.min(SAVE_GRACE_MS, saveWaitMs / 2));
    });
    try {
      if (run.saving === undefined) await Promise.race([run.ended, started]);
      const saved = await Promise.race([save(run).then((first) => first || save(run)), late]);
      if (!saved) throw new HttpError(503, { error: 'unavailable' });
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
    }
  }

  /**
   * Дождаться расхода законченных ответов человека на этом подключении, во всех его чатах (3.33): чат освобождается раньше учёта, и
   * отправка сразу после ответа прошла бы лимит со старой суммой. Не записался за saveWaitMs — 503: мимо лимита не пропускаем.
   * false — ждать было нечего.
   */
  async function previousSpent(actor: ChatActor, target: ModelTarget): Promise<boolean> {
    const pending = [...unspent].filter((run) => run.owner.id === actor.id && run.target.connectionId === target.connectionId);
    if (pending.length === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((r) => {
      timer = setTimeout(() => r(false), saveWaitMs);
    });
    try {
      if ((await Promise.race([Promise.all(pending.map((run) => run.spent)), late])) === false) throw new HttpError(503, { error: 'unavailable' });
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  async function finish(run: Run): Promise<boolean> {
    run.markEnded();
    const saved = await save(run);
    await checkClosed(run).finally(() => checkOver(run));
    // Порознь: следующая отправка ждёт расход (3.33), а уведомление может писаться дольше.
    await Promise.all([tellKeyTrouble(run), recordSpend(run).finally(run.markSpent)]);
    setTimeout(() => {
      if (runs.get(run.messageId) === run) runs.delete(run.messageId);
    }, KEEP_FINISHED_MS).unref();
    return saved;
  }

  function checkOver(run: Run): void {
    unchecked.delete(run.messageId);
    run.markChecked();
    if (run.over) return;
    run.over = true;
    news.note(run.chatId, [run.messageId]);
  }

  /**
   * Читатель открывает чат в первый миг после ответа (5.34): ответ уже показан законченным спросившему, а сверка идёт, и до её конца
   * он закрыт и тому, кому открыт. Ждём её. Не успела за saveWaitMs — ответ для читателя ещё идёт: возвращаются id таких.
   */
  async function beingWritten(chatId: string): Promise<ReadonlySet<string>> {
    const inChat = (): Run[] => [...unchecked.values()].filter((run) => run.chatId === chatId);
    const over = inChat().filter((run) => run.status !== 'streaming');
    if (over.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<void>((r) => {
        timer = setTimeout(r, saveWaitMs);
      });
      await Promise.race([Promise.all(over.map((run) => run.checked)), late]);
      clearTimeout(timer);
    }
    return new Set(inChat().map((run) => run.messageId));
  }

  /** Сверить законченный ответ с закрытым (Т05.46) и с текстом скиллов: полученных моделью сейчас и процитированных раньше (Т05.41). Не вышло — отметка «сверяется» остаётся, и читателям без прав ответ закрыт. */
  async function checkClosed(run: Run): Promise<void> {
    const material = run.closedCheck;
    if (!options.memory) return;
    try {
      // Текст, который модель получила: поставленный Системой (6.53, 6.61, 6.78) и взятый. Спросившему он был открыт. Кому он открыт сейчас, не важно: доступ могут забрать и потом, а сверка одна.
      const given = new Map([...run.skills.put, ...run.skills.taken]);
      const quoted = new Set([...given].filter(([, text]) => quotesSkill(run.text, text)).map(([id]) => id));
      // Скилл в этот раз не брали, а кусок мог прийти из прежнего ответа («повтори»). Нет доступа сейчас — ответ закрыт и спросившему.
      const lost = new Set<string>();
      for (const s of (await options.skills?.quotedBefore(run.owner, run.chatId)) ?? []) {
        if (given.has(s.id) || !quotesSkill(run.text, s.text)) continue;
        quoted.add(s.id);
        if (!s.open) lost.add(s.id);
      }
      if (material === undefined && given.size === 0 && quoted.size === 0) return;
      // Скилл до этого опорой не был: сначала он становится ею, и у ответа, и у чата, потом снимается отметка.
      if (quoted.size > 0) await noteSources(run, 'read', [...quoted].map((id) => `thing:${id}`));
      if (!(await options.memory.endCheck(run.owner, run.messageId, material === undefined ? [] : usedIn(run.text, material), [...lost]))) throw new Error('ответ не найден');
      run.closedCheck = undefined;
    } catch (err) {
      console.error(`чат: ответ не сверен с закрытым (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /**
   * Расход ответа в учёт подключения (3.9): каждый закончившийся ответ, и сверх лимита — целиком. Без расхода от
   * поставщика шов считает оценку по знакам; отказ поставщика сразу, без текста и расхода, стоит 0. Учёт не
   * записался — ответ цел, в лог только причина.
   */
  async function recordSpend(run: Run): Promise<void> {
    if (run.spentRecorded) return;
    const usage = run.usage !== undefined && (run.usage.input !== null || run.usage.output !== null) ? run.usage : null;
    const reported = usage !== null && ((usage.input ?? 0) > 0 || (usage.output ?? 0) > 0);
    try {
      await models().record(run.owner, {
        ...(run.spendId === undefined ? {} : { id: run.spendId }),
        target: run.target,
        messageId: run.messageId,
        usage,
        inputChars: run.inputChars,
        outputChars: run.text.length - run.roundStart,
        refusedBeforeStream: run.status === 'error' && run.text.length === run.roundStart && run.requests === 1 && !reported,
        at: new Date(now()),
      });
    } catch (err) {
      console.error(`чат: учёт расхода не записался (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /** Пределы памяти чата, которые знает только сервер (договор #222, пп. 2 и 4). */
  const MAX_CALLS_PER_ROUND = 8;
  const SUMMARY_TIMEOUT_MS = 5 * 60_000;

  /** Учёт расхода одного запроса к модели вне итога ответа: круг инструмента или пересказ (3.9: строк на сообщение может быть несколько). */
  async function recordExtra(id: string | undefined, actor: ChatActor, target: ModelTarget, messageId: string, usage: Usage | undefined, inputChars: number, outputChars: number): Promise<void> {
    const u = usage !== undefined && (usage.input !== null || usage.output !== null) ? usage : null;
    try {
      await models().record(actor, { ...(id === undefined ? {} : { id }), target, messageId, usage: u, inputChars, outputChars, refusedBeforeStream: false, at: new Date(now()) });
    } catch (err) {
      console.error(`чат: учёт расхода не записался (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /** Расход идущего запроса записан: до следующего запроса итог ответа его не повторяет. */
  async function recordRound(run: Run, usage: Usage | undefined): Promise<void> {
    if (run.spentRecorded) return;
    await recordExtra(run.spendId, run.owner, run.target, run.messageId, usage, run.inputChars, run.text.length - run.roundStart);
    run.spentRecorded = true;
    run.spendId = undefined;
  }

  /** Отправить run.request модели; начало запроса сначала отмечается в базе (3.36). null — за это время ответ остановили. */
  async function ask(run: Run): Promise<AsyncIterable<ModelEvent> | null> {
    const inputChars = charsOf(run.request);
    run.spendId = await models().start(run.owner, { ...(run.spendId === undefined ? {} : { id: run.spendId }), target: run.target, messageId: run.messageId, inputChars, at: new Date(now()) });
    run.spentRecorded = false;
    // К модели запрос не ушёл — считать за него нечего (3.25).
    run.inputChars = run.status === 'streaming' ? inputChars : 0;
    return run.status === 'streaming' ? run.call(run.request, run.abort.signal) : null;
  }

  const gateOpen = (gate: SpendGate): boolean => gate.limit === null || (gate.priced && !gate.limit.reached);

  /** Лимит трат и цена перед запросом к модели (3.9): можно ли идти к поставщику. */
  async function spendAllows(actor: ChatActor, target: ModelTarget): Promise<boolean> {
    return gateOpen(await models().spend(actor, target, new Date(now())));
  }

  /**
   * Круг инструмента (3.13, Т07.03): модель вызвала инструменты — Система отвечает от имени человека чата (права на
   * каждом вызове в шве памяти, журнал memory.read) и даёт модели продолжить. null — продолжения нет (стоп, лимит).
   */
  async function toolRound(run: Run, parts: readonly MessagePart[], usage: Usage | undefined): Promise<AsyncIterable<ModelEvent> | null> {
    const roundText = run.text.slice(run.roundStart);
    await recordRound(run, usage);
    const calls = parts.filter((p): p is Extract<MessagePart, { type: 'tool-call' }> => p.type === 'tool-call');
    const reader = { actor: run.owner, agentId: run.agentId, chatId: run.chatId, messageId: run.messageId };
    const results: MessagePart[] = [];
    /** То же для сообщения чата: у инструментов чтения файла — без текста файла (5.4, договор #255, п. 5). */
    const kept: MessagePart[] = [];
    /** Круг, где модель только вела задачу (решение #315 7980895738, п. 5) или брала скиллы (6.51) в своём пределе, общий предел кругов не тратит. */
    let free = calls.length > 0;
    let others = 0;
    /** Картинки и PDF, которые модель открыла: результат инструмента несёт только текст, файл идёт следом. */
    const opened: AttachmentPart[] = [];
    /** Готовые файлы кода (6.67): в сообщение — после результатов круга. */
    const made: FilePart[] = [];
    let ranCode = false;
    for (const call of calls) {
      let text = RECORD_NOT_FOUND;
      let keptText: string | undefined;
      let isError = true;
      const offered = run.request.tools?.some((t) => t.name === call.name) === true;
      if (call.name === TASK && options.tasks && offered) {
        run.taskCalls += 1;
        if (run.taskCalls > TASK_CALLS_PER_ANSWER) {
          text = TOO_MANY_TASK_CALLS;
          free = false;
        } else {
          try {
            const r = await runTask(
              { tasks: options.tasks, actor: run.owner, chatId: run.chatId, answerId: run.messageId, messageId: run.personMessageId, earlier: run.earlier, sight: run.tasks, reading: run.reading, warnOnly: run.master, escape: escaperOf(run.target), hide: hidePlace(run.closed, run.recalled) },
              call.args,
            );
            // Записанное в задаче прежними ответами (Т05.50) — до того, как оно уйдёт модели; не записалось — модель его не получит.
            const written = r.written ?? [];
            if (written.length > 0 && options.memory && !(await options.memory.noteRequest(run.owner, run.messageId, { held: taskRanges(written) }))) throw new Error('опора ответа не записана');
            if (run.closedCheck !== undefined) run.closedCheck = withTasks(run.closedCheck, written);
            text = r.text;
            notify(run);
            keptText = r.kept;
            isError = r.isError;
            if (!isError) await keepSkills(run);
          } catch (err) {
            console.error(`чат: инструмент ${TASK} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
            text = 'cannot save the task now';
          }
        }
        run.calls.push({ name: call.name, args: call.args, ok: !isError });
        results.push(toolResult(call.id, isError, text));
        kept.push(toolResult(call.id, isError, keptText ?? text));
        continue;
      }
      if (call.name === RECALL_CLOSED && offered && run.recalls < RECALL.callsPerAnswer) {
        run.recalls += 1;
        try {
          const r = await recall(run, call.args);
          if (r === null) text = keptText = RECALL_REFUSED;
          else {
            text = r.text;
            keptText = r.kept;
            isError = false;
            if (r.file !== undefined) opened.push(r.file);
          }
        } catch (err) {
          // Опора не записалась или база недоступна: закрытое модели не отдаётся.
          console.error(`чат: инструмент ${RECALL_CLOSED} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
          text = keptText = RECALL_REFUSED;
        }
        run.calls.push({ name: call.name, args: call.args, ok: !isError });
        results.push(toolResult(call.id, isError, text));
        kept.push(toolResult(call.id, isError, keptText));
        continue;
      }
      if (call.name === TAKE_SKILL && options.skills && offered) {
        try {
          const r = await runTakeSkill({ skills: options.skills, ...reader, sight: run.skills, task: taskAtWork(run.tasks) }, call.args);
          text = r.text;
          keptText = r.kept;
          isError = r.isError;
          if (!isError) await keepSkills(run);
        } catch (err) {
          // Не записалось у ответа или в журнал: текста скилла модель не получает.
          console.error(`чат: инструмент ${TAKE_SKILL} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
          text = 'cannot take the skill now';
        }
        if (run.skills.calls > SKILL_LIMITS.calls) free = false;
        run.calls.push({ name: call.name, args: call.args, ok: !isError });
        results.push(toolResult(call.id, isError, text));
        kept.push(toolResult(call.id, isError, keptText ?? text));
        continue;
      }
      free = false;
      others += 1;
      // Создаёт, меняет или отправляет — только когда задача «в работе» (Т07.28); Мастеру — предупреждение (Т07.61), если он сам только что не сменил план.
      const planless = options.tasks !== undefined && offered && changesThings(call.name) && !PROPOSING_TOOLS.has(call.name) && !actionAllowed(run.tasks);
      if (others > MAX_CALLS_PER_ROUND) text = 'too many tool calls in one turn';
      else if (call.name === RECALL_CLOSED && offered) text = TOO_MANY_RECALLS;
      // Включённый человеком скилл не поставлен — работа стоит, что бы ни было с задачей (6.61, Т07.14).
      else if (run.skillStop.length > 0 && offered && changesThings(call.name)) text = STOPPED_CALL;
      else if (planless && (!run.master || unseenEdit(run.tasks))) text = NO_TASK_AT_WORK;
      // Переделка (6.44) и ответ на отправленное взамен (6.48) видят сделанное, но могут попросить то же ещё раз.
      else if ((run.redone > 0 || run.again) && offered && changesThings(call.name) && alreadyDone(run.calls, call.name, call.args)) text = ALREADY_DONE;
      else if (call.name === CREATE_AGENT && run.request.tools?.some((t) => t.name === CREATE_AGENT)) {
        if (run.agentsMade >= 1) text = ONE_PER_ANSWER;
        else {
          try {
            const r = await runCreateAgent(
              {
                store: store(),
                actor: run.owner,
                agentId: run.agentId,
                place: { chatId: run.chatId, messageId: run.messageId },
                takeLimit: () => agentCreateLimit.take(run.owner.id),
              },
              call.args,
            );
            text = r.text;
            isError = r.isError;
            if (!r.isError) run.agentsMade += 1;
          } catch (err) {
            console.error(`чат: инструмент ${CREATE_AGENT} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
            text = 'cannot create the agent now';
          }
        }
      } else if ((call.name === READ_FILE || call.name === SEARCH_FILE) && options.files && run.request.tools?.some((t) => t.name === call.name)) {
        const asked = parseFileCall(call.name, call.args);
        try {
          const r = asked === null ? badFileCall() : await options.files.run(reader, asked, FILE_TOOLS.answerMax - run.fileChars);
          // Опора ответа (5.16) — до того, как текст файла уйдёт модели; не записалась — текста модель не получит.
          if (asked !== null && !r.isError) await noteSources(run, 'read', [`file:${asked.id}`]);
          text = r.text;
          keptText = r.kept;
          isError = r.isError;
          run.fileChars += r.chars;
          const span = asked !== null && !r.isError ? readSpan(r.kept) : null;
          if (span !== null) noteRead(run, span.id, { spans: [[span.from, span.to]], total: span.total });
          // Не текст или файла больше нет: модели его не открыть, ждать его чтения нельзя.
          if (asked !== null && (r.text === NOT_TEXT || r.text === RECORD_NOT_FOUND)) run.reading.unreadable.add(asked.id.toLowerCase());
        } catch (err) {
          // Журнал, хранилище или диск недоступны: содержимое не отдаётся.
          console.error(`чат: инструмент ${call.name} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
        }
      } else if (call.name === RUN_CODE && options.code && offered) {
        if (ranCode) text = ONE_RUN_PER_TURN;
        else if (run.codeRuns >= CODE_TOOL.runsPerAnswer) text = NO_MORE_RUNS;
        else {
          ranCode = true;
          run.codeRuns += 1;
          try {
            const r = await runCode(
              options.code,
              {
                reader,
                signal: run.abort.signal,
                allowed: FILE_TOOLS.answerMax - run.fileChars,
                escape: escaperOf(run.target),
                noteSources: (ids) => noteSources(run, 'read', ids.map((id) => `file:${id}`)),
                show: (state) => {
                  run.code = state;
                  notify(run);
                },
              },
              call.args,
            );
            text = r.text;
            keptText = r.kept;
            isError = r.isError;
            run.fileChars += r.chars;
            made.push(...r.made);
            if (!r.isError) codeRead(run, call.args['file_ids']);
          } catch (err) {
            // Журнал, хранилище, база или диск недоступны: итога нет.
            console.error(`чат: инструмент ${RUN_CODE} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
            text = CODE_UNAVAILABLE;
          } finally {
            run.code = null;
            notify(run);
          }
        }
      } else if (isBaseTool(call.name) && options.agentBase && run.request.tools?.some((t) => t.name === call.name)) {
        try {
          const r = await runBaseTool({ base: options.agentBase, reader, takeTypeLimit: () => setTypeLimit.take(run.owner.id) }, call.name, call.args);
          // Опора ответа (5.16) — до того, как название или текст уйдут модели; не записалась — модель их не получит.
          if (r.source) await noteSources(run, r.source.via, [r.source.ref]);
          text = r.text;
          keptText = r.kept;
          isError = r.isError;
        } catch (err) {
          // Журнал или база недоступны: ничего не предложено и не изменено.
          console.error(`чат: инструмент ${call.name} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
          text = BASE_UNAVAILABLE;
        }
      } else if (call.name !== GET_RECORD || !options.memory) text = 'unknown tool';
      else {
        try {
          const record = await options.memory.readRecord(reader, String(call.args['id'] ?? ''));
          if (record) {
            // О вещи запись несёт только название и вид: содержимого модель не получила (Т05.43).
            await noteSources(run, record.ref.startsWith('chat:') ? 'read' : 'line', [record.ref]);
            // Свой же чат источником себе не бывает, а запись о нём несёт и закрытое части читателей (5.27): в опоре — вся переписка.
            if (record.ref === `chat:${run.chatId}` && run.lastSeq > 0 && !(await options.memory.noteRequest(run.owner, run.messageId, { held: [[1, run.lastSeq]] }))) throw new Error('опора ответа не записана');
            text = recordResult(record);
            isError = false;
          }
        } catch (err) {
          // Журнал или хранилище недоступны: запись не выдаётся (не записалось в журнал — действия нет).
          console.error(`чат: инструмент ${GET_RECORD} не выполнен (${String(codeOf(err) ?? 'ошибка')})`);
        }
      }
      if (planless && !isError) run.warnings = brokenRules([...run.warnings, { rule: 'no-task' }]);
      run.calls.push({ name: call.name, args: call.args, ok: !isError });
      results.push(toolResult(call.id, isError, text));
      kept.push(toolResult(call.id, isError, keptText ?? text));
    }
    const asked: MessagePart[] = [...partsOf(roundText), ...calls];
    run.transcript.push(...asked, ...kept, ...made);
    run.roundStart = run.text.length;
    run.usage = undefined;
    if (run.status !== 'streaming') return null;
    const gate = await models().spend(run.owner, run.target, new Date(now()));
    if (!gateOpen(gate)) {
      if (run.status === 'streaming') run.limit = limitSnapshot(gate);
      settle(run, 'error', 'limit-reached');
      await tellLimit(run.owner, run.target, gate);
      return null;
    }
    if (run.status !== 'streaming') return null;
    if (!free) run.round += 1;
    run.requests += 1;
    const last = run.round >= TOOL_ROUNDS;
    const { tools: _offered, ...rest } = run.request;
    void _offered;
    run.request = {
      ...rest,
      messages: [...run.request.messages, { role: 'agent', parts: asked }, { role: 'tool', parts: results }, ...(opened.length > 0 ? [{ role: 'person' as const, parts: opened }] : [])],
      // В последнем круге инструментов нет: модель должна ответить.
      ...(!last && run.request.tools ? { tools: run.request.tools } : {}),
    };
    return ask(run);
  }

  /**
   * Открыть закрытое части читателей (5.27, Т05.46): права — спросившего, сейчас. Сначала запись, что ответ опирается на него, — по ней он
   * закроется тем же читателям, — потом текст модели. null — нет прав, нет такого или чужой чат: различать нельзя.
   */
  async function recall(run: Run, args: Readonly<Record<string, unknown>>): Promise<{ text: string; kept: string; file?: AttachmentPart } | null> {
    const asked = parseRecall(args);
    if (asked === null || !options.memory) return null;
    const named = run.closedFiles.get(asked.id);
    if (named !== undefined) {
      const file = (await options.files?.attachments(run.owner, run.chatId, run.target.provider, [named]))?.get(asked.id);
      if (file === undefined) return null;
      await noteSources(run, 'read', [`file:${asked.id}`]);
      noteRead(run, asked.id, { whole: true });
      const text = `File ${asked.id}\n${FILE_ATTACHED}`;
      return { text, kept: text, file };
    }
    const found = await store().getMessage(run.owner, run.chatId, asked.id);
    if (!found.ok || found.value.role !== 'agent' || found.value.closed || found.value.status === 'streaming') return null;
    const { seq, parts } = found.value;
    if (!(await options.memory.noteRequest(run.owner, run.messageId, { held: [[seq, seq]] }))) return null;
    run.recalled.add(seq);
    const answer = recalledAnswer(asked.id, textOf(parts), asked.from);
    // Что этот ответ записал в задачи, в запросе тоже стояло строкой.
    const wrote = asked.from > 0 ? [] : [...run.tasks.tasks.values()].filter((t) => writingsOf(t.doc).some((w) => w.seq === seq));
    const escape = escaperOf(run.target);
    const record = wrote.map((t) => `\n\nThe task it wrote to:\n${renderTask(t, escape, hidePlace(run.closed, run.recalled))}`).join('');
    return { text: answer.text + record, kept: answer.kept };
  }

  /**
   * Поставщик отказал до начала ответа, и причиной мог быть файл (5.4): тот же запрос той же модели один раз повторяется
   * без вложений (Т02.39 не нарушен). null — повторять нечего: вложений нет, повтор уже был или ответ начался. Отказ
   * поставщика расхода не даёт, в учёт идёт только повтор.
   */
  async function withoutFiles(run: Run): Promise<AsyncIterable<ModelEvent> | null> {
    const ids = attachedIds(run.request.messages);
    if (run.status !== 'streaming' || run.requests > 1 || run.text !== '' || ids.length === 0) return null;
    run.filesNotSent = ids;
    // Поставщик их не принял — модель их не видела (6.44).
    for (const id of ids) {
      run.reading.read.delete(id);
      run.reading.unreadable.add(id);
    }
    run.request = { ...run.request, messages: withoutAttachments(run.request.messages) };
    return ask(run);
  }

  /** Код отработал по этим файлам целиком (Т16.58): они прочитаны, и под ответом о них не сказано «не прочитан». */
  function codeRead(run: Run, ids: unknown): void {
    const read = new Set((Array.isArray(ids) ? ids : []).map((id) => String(id).toLowerCase()));
    for (const id of read) {
      noteRead(run, id, { whole: true });
      run.reading.unreadable.delete(id);
    }
    run.filesUnread = run.filesUnread.filter((f) => !read.has(f.fileId));
  }

  /** Прочитанное — в незаконченные задачи (Т07.28). Не записалось — ответ цел: кусок останется в переписке, в лог причина. */
  async function keepRead(run: Run): Promise<void> {
    if (!options.tasks || run.tasks.tasks.size === 0) return;
    const fresh = [...run.tasks.tasks.values()].some((t) => t.status !== 'done' && withRead(t.doc.given.materials, run.reading).some((m, i) => m !== t.doc.given.materials[i]));
    if (!fresh) return;
    try {
      for (const t of await options.tasks.markRead(run.owner, run.chatId, run.messageId, run.tasks.seen, run.reading)) look(run.tasks, t);
      notify(run);
    } catch (err) {
      console.error(`чат: прочитанное не записано в задачу (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /**
   * Взятые скиллы — в узел задачи (6.53): со следующего ответа их ставит Система. Задачи ещё нет — ждут её до конца
   * ответа. Не записалось — ответ цел: агент возьмёт скилл снова, в лог причина.
   */
  async function keepSkills(run: Run): Promise<void> {
    if (!options.tasks) return;
    try {
      for (;;) {
        const [skill] = run.skills.unbound;
        const task = taskForSkill(run.tasks);
        if (skill === undefined || task === null) return;
        const bound = await options.tasks.bindSkill(run.owner, run.chatId, run.messageId, run.tasks.seen, task.number, skill);
        // Задачу изменили в другом месте: агент перечитает её, и запись пройдёт после этого.
        if (bound === null) return;
        run.skills.unbound.shift();
        for (const t of bound) look(run.tasks, t);
      }
    } catch (err) {
      console.error(`чат: скилл не записан в задачу (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /** Ответ принят: закрытое в нём — «готово» (Т07.26). Не записалось — задача останется «в работе», в лог причина. */
  async function keepClosed(run: Run): Promise<void> {
    if (!options.tasks || ![...run.tasks.tasks.values()].some((t) => acceptClosed(t.doc, run.messageId) !== null)) return;
    const closed = closedItemsIn(run.tasks, run.messageId);
    try {
      for (const t of await options.tasks.accept(run.owner, run.chatId, run.messageId)) look(run.tasks, t);
      run.nextItem = nextItemRef(run.planned, run.tasks, closed);
      notify(run);
    } catch (err) {
      console.error(`чат: «готово» не записано в задачу (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /**
   * Проверить законченный ответ и вернуть его на переделку (6.44; Т07.28, Т07.20). null — ответ принят, либо переделок больше нет:
   * тогда notAccepted называет невыполненное. Черновик в сообщение чата не идёт, его расход — в учёте.
   */
  async function redo(run: Run, usage: Usage | undefined, cut: MessageCut | null): Promise<AsyncIterable<ModelEvent> | null> {
    await keepRead(run);
    const draft = run.text.slice(run.roundStart);
    let closed: SpendGate | null = null;
    const answer = { text: draft, tasks: run.tasks, reading: run.reading, fileChars: run.fileChars, calls: run.calls };
    const checks = [readingCheck, ...(options.answerChecks ?? [])];
    if (run.master) {
      // Мастера нарушение не останавливает (Т07.61): ответ принят, закрытое в нём — «готово», а он видит предупреждение.
      const broken = await Promise.all(checks.map((check) => check(answer)));
      run.warnings = brokenRules([...run.warnings, ...broken.flat(), ...closedUnread(run.tasks, run.reading, run.messageId)]);
      await keepClosed(run);
      return null;
    }
    const review = await reviewAnswer({
      answer,
      checks,
      request: run.request,
      tools: run.tools,
      redone: run.redone,
      cutByLength: cut === 'length',
      mayRedo: async () => {
        if (run.status !== 'streaming') return false;
        await recordRound(run, usage);
        const gate = await models().spend(run.owner, run.target, new Date(now()));
        if (!gateOpen(gate)) closed = gate;
        return closed === null;
      },
    });
    if (run.status !== 'streaming') return null;
    if (review.verdict === 'accepted') {
      await keepClosed(run);
      return null;
    }
    if (review.verdict === 'not-accepted') {
      run.notAccepted = review.rules;
      // Денег на переделку нет: ответ остаётся, но не принят.
      if (closed !== null) await tellLimit(run.owner, run.target, closed);
      return null;
    }
    run.redone += 1;
    run.requests += 1;
    run.round = 1;
    run.draft = { text: draft, rules: review.rules };
    replaceText(run, '');
    run.usage = undefined;
    run.cut = null;
    run.finalParts = undefined;
    run.tasks.unread.clear();
    run.tasks.unopened = null;
    run.request = review.request;
    return ask(run);
  }

  /** Заменить текст последнего круга. Экран узнаёт об этом по позиции: все прежние меньше новой точки отсчёта. */
  function replaceText(run: Run, text: string): void {
    const before = positionOf(run);
    run.text = run.text.slice(0, run.roundStart) + text;
    if (run.showDrafts) {
      run.resetBelow = before + 1;
      run.shift = before + 1 - run.text.length;
    }
    notify(run);
    scheduleFlush(run);
  }

  /** Переделка сорвалась отказом поставщика: ответом остаётся последний черновик, не принятый. */
  async function backToDraft(run: Run, usage: Usage | undefined): Promise<boolean> {
    if (run.draft === null || run.status !== 'streaming') return false;
    await recordRound(run, usage);
    if (run.status !== 'streaming') return false;
    replaceText(run, run.draft.text);
    run.usage = undefined;
    run.notAccepted = run.draft.rules;
    settle(run, 'done', null);
    return true;
  }

  async function drive(run: Run, first: () => Promise<AsyncIterable<ModelEvent> | null>): Promise<void> {
    try {
      let stream: AsyncIterable<ModelEvent> | null = await first();
      while (stream !== null) {
        let next: AsyncIterable<ModelEvent> | null = null;
        for await (const event of stream) {
          if (event.type === 'text') {
            if (run.status !== 'streaming') break;
            if (event.text === '') continue;
            run.text += event.text;
            notify(run);
            scheduleFlush(run);
          } else if (event.type === 'done') {
            if (run.status !== 'streaming') break;
            run.usage = event.usage;
            const calls = (event.parts ?? []).some((p) => p.type === 'tool-call');
            if (event.finish === 'tool-calls' && calls && run.request.tools !== undefined) {
              next = await toolRound(run, event.parts ?? [], event.usage);
              break;
            }
            // Ответ оборвал фильтр поставщика: повтор оборвётся так же.
            next = event.finish === 'filter' ? null : await redo(run, event.usage, cutOf(event.finish));
            if (next !== null || run.status !== 'streaming') break;
            run.finalParts = event.parts;
            run.cut = cutOf(event.finish);
            await goOn(run);
            settle(run, 'done', null);
          } else if (event.type === 'stopped') {
            // Стоп уже отмечен в stop(); здесь — расход того, что успело прийти.
            run.usage = event.usage;
            settle(run, 'stopped', null);
          } else {
            next = event.filesRefused === true ? await withoutFiles(run) : null;
            if (next !== null || (await backToDraft(run, event.usage))) break;
            run.usage = event.usage;
            settle(run, 'error', (ERROR_REASONS as readonly string[]).includes(event.reason) ? event.reason : 'other');
          }
        }
        stream = next;
      }
      // Поток кончился без итога: стоп уже отмечен, иначе — оборван.
      if (run.abort.signal.aborted) settle(run, 'stopped', null);
      else if (!(await backToDraft(run, undefined))) settle(run, 'error', 'other');
    } catch {
      if (run.abort.signal.aborted) settle(run, 'stopped', null);
      else if (!(await backToDraft(run, undefined))) settle(run, 'error', 'other');
    }
    await keepRead(run);
    const saved = await finish(run);
    // Ответ не записан — пересказ по базе вышел бы без него.
    if (saved && run.status === 'done') await summarizeAfter(run);
  }

  /**
   * Ответ принят и закрыл пункт — агент берёт следующий сам (6.59, Т07.49): новый ответ на то же сообщение человека, модель и ключ
   * выбираются заново. Место в чате переходит к нему до конца этого ответа: между пунктами чат не освобождается. Не вышло — ход
   * встаёт, а этот ответ цел.
   */
  async function goOn(run: Run): Promise<void> {
    if (run.nextItem === null || run.cut !== null || run.skillStop.length > 0 || run.yields || waitingChats.has(run.chatId) || endsWithQuestion(run.text) || run.status !== 'streaming') return;
    const s = store();
    try {
      const chat = ok(await s.getChat(run.owner, run.chatId));
      const agent = (await s.listAgents(run.owner)).find((a) => a.id === chat.agentId);
      const picked = await models().pick(run.owner, chat, agent);
      // Модели нет или план ей не вести (Т07.43) — ждём человека.
      if (chat.archived || !picked.ok || !modelHasTools(picked.target.provider, picked.target.model)) return;
      const agentPrompt = agent?.hasPrompt ? ok(await s.agentPrompt(run.owner, agent.id)) : null;
      const call = await models().open(run.owner, picked.target);
      if (run.yields || waitingChats.has(run.chatId) || (run.status as MessageStatus) !== 'streaming') return;
      const { connectionId, provider, model } = picked.target;
      const next = ok(await s.appendMessage(run.owner, run.chatId, { role: 'agent', status: 'streaming', parts: [], responder: { connectionId, provider, model }, continued: true }));
      if ((run.status as MessageStatus) !== 'streaming') {
        // «Стоп» нажат, пока записывалось начало: следующий ответ остановлен вместе с этим.
        await s.updateMessage(run.owner, next.id, { status: 'stopped', seen: true });
        news.note(run.chatId, [next.id]);
        return;
      }
      run.nextId = next.id;
      inc(runningOf, run.owner.id, 1);
      startAnswer(run.owner, picked.target, call, agentPrompt, next.id, run.personMessageId, { chat, text: run.asked, files: [], page: [], more: false, about: null, named: run.named, earlier: run.earlier, goOn: { after: run, note: goOnNote(run.nextItem) }, withoutStops: run.withoutStops });
      news.note(run.chatId, [next.id]);
    } catch (err) {
      console.error(`чат: следующий пункт плана не начат (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /** Дождаться записи и расхода прошлого пункта, проверить лимит и прочитать чат уже с ним (6.59). */
  async function afterPrevious(run: Run, input: AnswerInput, after: Run): Promise<AnswerInput> {
    await after.spent;
    await previousSaved(run.chatId);
    const gate = await models().spend(run.owner, run.target, new Date(now()));
    if (run.status === 'streaming' && !gateOpen(gate)) {
      run.limit = limitSnapshot(gate);
      settle(run, 'error', 'limit-reached');
      await tellLimit(run.owner, run.target, gate);
    }
    if (run.status !== 'streaming') throw new Error('stopped');
    const page = ok(await store().readMessages(run.owner, run.chatId, { limit: CHAT_LIMITS.historyMax }));
    return { ...input, page: page.messages, more: page.nextBefore !== null };
  }

  // ---- Пересказ длинного чата (3.13, Т05.06; правка 1 решения 7926566815: после ответа, запасной путь — перед) ----

  /** Номер самого старого сообщения страницы (от новых к старым); пустая — 0. */
  const oldestSeq = (newestFirst: readonly ChatMessage[]): number => newestFirst[newestFirst.length - 1]?.seq ?? 0;

  /**
   * История для модели: от старых к новым, только законченные сообщения человека и агента с текстом или файлом. Файлы
   * (5.2, Т16.12) — часть текста сообщения, поэтому входят в порог сжатия, окно и расход: малый текстовый уходит
   * содержимым, остальные — ссылкой. latest — файлы нового сообщения: они занимают общий предел первыми. target — модель
   * ответа (5.4): картинки и PDF, которые берёт её поставщик, идут содержимым; нет — запрос пересказа, вложений в нём нет. closed —
   * закрытое части читателей (5.27): на его месте строка, а в пересказе — ничего; файлы нового сообщения идут всегда.
   */
  async function historyItems(
    actor: ChatActor,
    chatId: string,
    newestFirst: readonly ChatMessage[],
    target: ModelTarget | null,
    latest: readonly FilePart[] = [],
    latestText = '',
    closed: ClosedParts | null = null,
  ): Promise<{ items: HistoryItem[]; latest: MessageBody; unread: FileUnread[] }> {
    // Запрос пересказа экранирует сам (buildSummaryRequest): здесь текст как есть, иначе знаки удвоились бы.
    const escape = target === null ? (t: string): string => t : escaperOf(target);
    const readable = target !== null && modelHasTools(target.provider, target.model);
    const isShut = (m: ChatMessage): boolean => m.role === 'agent' && closed?.answers.has(m.seq) === true;
    const shutFile = (f: FilePart): boolean => closed?.files.has(f.fileId) === true;
    const inCode = readable && codeReady();
    const used = newestFirst.filter(
      (m): m is ChatMessage & { role: 'person' | 'agent' } =>
        (m.role === 'person' || m.role === 'agent') &&
        m.status !== 'streaming' &&
        (isShut(m) ? target !== null && (m.closed === true || textOf(m.parts).trim() !== '') : textOf(m.parts).trim() !== '' || filesOf(m.parts).some((f) => target !== null || !shutFile(f))),
    );
    // Готовые файлы агента (6.67) идут только ссылкой: содержимое в его собственных словах поставщики не принимают, да и сделал их он сам.
    const openFilesOf = (role: 'person' | 'agent'): FilePart[] => used.filter((m) => m.role === role).flatMap((m) => filesOf(m.parts).filter((f) => !shutFile(f)));
    const said = [...latest, ...openFilesOf('person')];
    const named = [...said, ...openFilesOf('agent')];
    // Пойманный проверкой в запрос не попадает ничем (5.8, #265): на его месте — только что файл не загрузился.
    const caught = options.files && named.length > 0 ? await options.files.caught(named) : new Set<string>();
    const all = said.filter((f) => !caught.has(f.fileId));
    const texts = options.files && all.length > 0 ? await options.files.texts(actor, chatId, all) : new Map<string, string>();
    const attached = options.files && target !== null && all.length > 0 ? await options.files.attachments(actor, chatId, target.provider, all) : new Map<string, AttachmentPart>();
    const shown = new Set<string>();
    /** Файлы сообщения, затем слова; один и тот же файл содержимым уходит один раз — в самом новом сообщении. */
    const bodyOf = (files: readonly FilePart[], words: string, earlier = true, own = false): MessageBody => {
      let text = '';
      const placed: PlacedFile[] = [];
      const whole: string[] = [];
      const unreadable: string[] = [];
      for (const f of files) {
        if (earlier && shutFile(f)) {
          if (target === null) continue;
          const how = readable && TEXTUAL.has(f.mime) ? 'read' : readable && attachable(target.provider, f.mime) && fitsAlone(f.mime, f.sizeBytes) ? 'recall' : null;
          text += (text === '' ? '' : '\n\n') + closedFileLine(f.fileId, how);
          if (how === null) unreadable.push(f.fileId);
          continue;
        }
        if (caught.has(f.fileId)) {
          text += (text === '' ? '' : '\n\n') + FILE_NOT_UPLOADED;
          // Модели его не открыть: ждать, что она его прочтёт, нельзя (6.44).
          unreadable.push(f.fileId);
          continue;
        }
        const first = !own && !shown.has(f.fileId);
        if (!own) shown.add(f.fileId);
        const part = first ? attached.get(f.fileId) : undefined;
        const note = part ? FILE_ATTACHED : (readable && TEXTUAL.has(f.mime) ? FILE_READABLE : FILE_NOT_INCLUDED) + (inCode ? `\n${FILE_IN_CODE}` : '');
        text += (text === '' ? '' : '\n\n') + attachedFile(f, (first ? texts.get(f.fileId) : undefined) ?? null, escape, note);
        if (part) placed.push({ at: text.length, part });
        if (part || (first && texts.has(f.fileId))) whole.push(f.fileId);
        else if (first && !TEXTUAL.has(f.mime)) unreadable.push(f.fileId);
      }
      if (words.trim() !== '' || files.length === 0) text += (text === '' ? '' : '\n\n') + words;
      return { text, ...(placed.length > 0 ? { files: placed, filesChars: placed.reduce((n, p) => n + attachmentChars(p.part), 0) } : {}), ...(whole.length > 0 ? { wholeFiles: whole } : {}), ...(unreadable.length > 0 ? { closedFiles: unreadable } : {}) };
    };
    const head = bodyOf(latest, latestText, false);
    const items = used.map((m) => ({ seq: m.seq, role: m.role, ...(isShut(m) ? { text: closedAnswerLine(m.id) } : bodyOf(filesOf(m.parts), textOf(m.parts), true, m.role === 'agent')) })).reverse();
    // О пойманном файле загрузивший знает только «не загрузился» (Т17.24): причины под ответом у него нет.
    const unread = target === null || !options.files ? [] : unreadFiles(latest.filter((f) => !caught.has(f.fileId)), target.provider, readable, { texts, attached }, { file: UPLOAD_LIMITS.modelFileChars, total: UPLOAD_LIMITS.modelTotalChars });
    return { items, latest: head, unread };
  }

  /**
   * Сообщения для пересказа (вид запроса 7926630377, возврат робота по #236): сообщения человека и только законченные
   * (done) ответы агента с непустым текстом — оборванный или ошибочный ответ в пересказ не идёт. Закрытое части читателей — тоже
   * (5.27): из готового пересказа его не вынуть.
   */
  async function summaryItems(actor: ChatActor, chatId: string, newestFirst: readonly ChatMessage[], closed: ClosedParts | null): Promise<HistoryItem[]> {
    return (await historyItems(actor, chatId, newestFirst.filter((m) => m.role === 'person' || m.status === 'done'), null, [], '', closed)).items;
  }

  /** Сообщения чата с seq в (after, before), от новых к старым; страницами назад, не больше 20 страниц. */
  async function messagesBetween(actor: ChatActor, chatId: string, after: number, before: number): Promise<ChatMessage[]> {
    const out: ChatMessage[] = [];
    let cursor: number | null = before;
    for (let page = 0; page < 20 && cursor !== null && cursor > after + 1; page += 1) {
      const r: { messages: readonly ChatMessage[]; nextBefore: number | null } = ok(
        await store().readMessages(actor, chatId, { before: cursor, limit: CHAT_LIMITS.historyMax }),
      );
      for (const m of r.messages) if (m.seq > after) out.push(m);
      const oldest = r.messages[r.messages.length - 1];
      cursor = r.nextBefore !== null && oldest !== undefined && oldest.seq > after + 1 ? r.nextBefore : null;
    }
    return out;
  }

  /**
   * Все сообщения после пересказа, от старых к новым. page — последняя страница чата, items — она же для модели; если
   * пересказ кончается раньше неё, недостающее дочитывается: между пересказом и окном ничего не выпадает (3.24, З13).
   * Тогда история собирается одним разом: общий предел файлов и «содержимое один раз» (5.2) — на всю историю.
   */
  async function sinceSummary(
    actor: ChatActor,
    chatId: string,
    uptoSeq: number,
    page: readonly ChatMessage[],
    items: readonly HistoryItem[],
    target: ModelTarget,
    latest: readonly FilePart[],
    view: (messages: readonly ChatMessage[]) => ClosedParts | null,
  ): Promise<readonly HistoryItem[]> {
    const oldest = oldestSeq(page);
    if (oldest <= uptoSeq + 1) return items.filter((m) => m.seq > uptoSeq);
    const all = [...page, ...(await messagesBetween(actor, chatId, uptoSeq, oldest))];
    return (await historyItems(actor, chatId, all, target, latest, '', view(all))).items;
  }

  /**
   * Начать пересказ чата, если он ещё не идёт (3.25); идёт — null, второго запроса нет. Кто начал, тот и ждёт done.
   */
  function startSummary(work: SummaryWork): Summarizing | null {
    if (summarizing.has(work.chatId)) return null;
    const abort = new AbortController();
    const job: Summarizing = { abort, done: summarize(work, abort.signal).finally(() => summarizing.delete(work.chatId)) };
    summarizing.set(work.chatId, job);
    return job;
  }

  /** Записать, на что может опираться ответ (5.16); не вышло — ошибка: содержимое модели не отдаётся. */
  async function noteSources(run: Run, via: SourceVia, refs: readonly string[]): Promise<void> {
    if (options.memory && !(await options.memory.noteSources(run.owner, run.chatId, run.messageId, via, refs))) throw new Error('опора ответа не записана');
  }

  /** Дождаться пересказа; signal («Стоп» ответа, остановка сервера) обрывает его. */
  async function awaitSummary(job: Summarizing, signal: AbortSignal): Promise<SummaryText | null> {
    const cut = (): void => job.abort.abort();
    if (signal.aborted) cut();
    signal.addEventListener('abort', cut, { once: true });
    try {
      return await job.done;
    } finally {
      signal.removeEventListener('abort', cut);
    }
  }

  /**
   * Пересказать старую часть чата до сообщения upto (включительно): прежний пересказ и сообщения после него — модели
   * чата, кусками по COMPRESS.inputChars. Расход — на сообщение messageId. Отказ модели или лимит — что успели, без
   * ошибки человеку. Оборван (signal) — недоделанный кусок не сохраняется, израсходованное — в учёте (3.25).
   * Возвращает пересказ после работы (или прежний, или null).
   */
  async function summarize(work: SummaryWork, signal: AbortSignal): Promise<SummaryText | null> {
    const { actor, chatId, target, call, messageId, upto } = work;
    const inputChars = work.inputChars ?? COMPRESS.inputChars;
    const memory = options.memory;
    if (!memory) return null;
    const prev = await memory.getSummary(actor, chatId);
    const forbidden = await memory.forbidden(actor, chatId);
    let current: SummaryText | null = prev.ok ? prev.value : null;
    // Вошло то, что закрылось позже (5.27): из готового не вынуть, пересказывается заново.
    if (current !== null && summaryHoldsClosed(current, closedParts(forbidden, []))) current = null;
    const messages = await messagesBetween(actor, chatId, current?.uptoSeq ?? 0, upto + 1);
    const closed = closedParts(forbidden, messages);
    const items = await summaryItems(actor, chatId, messages, closed);
    // Номера, которых в пересказе нет (5.25): закрытые, в том числе самому человеку, и не отданные вовсе. Сорванный ответ — не в их числе:
    // файл, который он прочитал, мог войти со словами человека, и если его закроют, пересказ надо строить заново.
    const told = new Set([...items, ...messages.filter((m) => m.role === 'agent')].map((m) => m.seq).filter((n) => closed?.answers.has(n) !== true));
    const omitted = [...(current?.omitted ?? [])];
    let next = (current?.uptoSeq ?? 0) + 1;
    let i = 0;
    for (let chunk = 0; chunk < (work.maxChunks ?? COMPRESS.maxChunks) && i < items.length; chunk += 1) {
      const part: HistoryItem[] = [];
      let chars = 0;
      while (i < items.length && (part.length === 0 || chars + (items[i] as HistoryItem).text.length <= inputChars)) {
        const m = items[i] as HistoryItem;
        part.push(m);
        chars += m.text.length;
        i += 1;
      }
      if (!(await spendAllows(actor, target)) || signal.aborted) break;
      const built = buildSummaryRequest({ target, ...(current ? { previous: current.text } : {}), messages: part });
      const request: ModelRequest = { system: built.system, messages: built.messages, cache: false, maxOutputUnits: built.maxOutputUnits };
      const id = await models().start(actor, { target, messageId, inputChars: charsOf(request), at: new Date(now()) });
      if (signal.aborted) {
        // Оборвали раньше, чем запрос ушёл: считать нечего.
        await recordExtra(id, actor, target, messageId, undefined, 0, 0);
        break;
      }
      let text = '';
      let usage: Usage | undefined;
      let done = false;
      try {
        for await (const ev of call(request, AbortSignal.any([signal, AbortSignal.timeout(SUMMARY_TIMEOUT_MS)]))) {
          if (ev.type === 'text') text += ev.text;
          else if (ev.type === 'done') {
            usage = ev.usage;
            // Пересказ, оборванный фильтром, — не пересказ (3.24).
            done = ev.finish !== 'filter';
          } else {
            usage = ev.usage;
            break;
          }
        }
      } catch {
        done = false;
      }
      await recordExtra(id, actor, target, messageId, usage, charsOf(request), text.length);
      const summary = clipSummary(text);
      if (!done || summary === '') {
        if (!signal.aborted) console.error('чат: пересказ не получен, ответ идёт без него');
        break;
      }
      const last = part[part.length - 1] as HistoryItem;
      for (; next <= last.seq; next += 1) if (!told.has(next)) omitted.push(next);
      const put = await memory.putSummary(actor, chatId, {
        uptoSeq: last.seq,
        text: summary,
        omitted,
        responder: { connectionId: target.connectionId, provider: target.provider, model: target.model },
      });
      if (!put.ok) break;
      current = put.value;
    }
    return current;
  }

  /**
   * Пересказать прежние чаты человека (3.25, #257; Т07.01): те, где после пересказа накопилось minMessages сообщений,
   * последние первыми, не больше perRun запросов. Модель — та, что ответила бы в этом чате; расход — на последний его
   * ответ. Лимит трат достигнут — конец. Личное заперто, модели или подключения нет, в чате идёт ответ — чат пропущен.
   */
  async function summarizePrevious(actor: ChatActor, since: Date, signal: AbortSignal): Promise<void> {
    const memory = options.memory;
    if (!memory) return;
    try {
      const ids = await memory.chatsToSummarize(actor, { minMessages: PREVIOUS_CHATS.minMessages, limit: PREVIOUS_CHATS.look });
      const agents = await store().listAgents(actor);
      let asked = 0;
      for (const chatId of ids) {
        if (signal.aborted || asked >= PREVIOUS_CHATS.perRun) return;
        // Последний ответ ещё не записан (3.24) — пересказ по базе вышел бы без него.
        if (busyChats.has(chatId) || unsaved.has(chatId) || summarizing.has(chatId)) continue;
        try {
          const chat = ok(await store().getChat(actor, chatId));
          const picked = await models().pick(actor, chat, agents.find((a) => a.id === chat.agentId));
          if (!picked.ok) continue;
          const gate = await models().spend(actor, picked.target, new Date(now()));
          if (gate.limit?.reached) return;
          if (!gateOpen(gate)) continue;
          const page = ok(await store().readMessages(actor, chatId, { limit: CHAT_LIMITS.historyMax }));
          const answered = page.messages.find((m) => m.role === 'agent' && m.status === 'done');
          const newest = page.messages[0];
          if (!answered || !newest) continue;
          // В чате пишут сейчас (3.29): это сам новый чат или прежний, который продолжили. Его пересказ — дело порога после ответа.
          // Пока задание ждало, человек мог создать ещё чат: считается от последнего.
          if (newest.createdAt >= latest(since, previousQueued.get(actor.id))) continue;
          const call = await models().open(actor, picked.target);
          const job = startSummary({
            actor,
            chatId,
            target: picked.target,
            call,
            messageId: answered.id,
            upto: newest.seq,
            inputChars: PREVIOUS_CHATS.inputChars,
            maxChunks: 1,
          });
          if (!job) continue;
          asked += 1;
          await awaitSummary(job, signal);
        } catch (err) {
          // Запертое личное — не сбой: чат возьмётся при следующем новом чате. Остальное — в лог, другие чаты идут дальше.
          if (!VAULT_CODES.has(codeOf(err))) console.error(`чат: прежний чат не пересказан (${String(codeOf(err) ?? 'ошибка')})`);
        }
      }
    } finally {
      previousQueued.delete(actor.id);
    }
  }

  /**
   * Ответы человека, уже показанные законченными, могли ещё не дойти до базы (3.33). Не записались в срок — дальше идёт
   * то, что есть.
   */
  async function answersSaved(personId: string): Promise<void> {
    await Promise.allSettled([...unsaved.values()].filter((run) => run.owner.id === personId).map((run) => previousSaved(run.chatId)));
  }

  /** Человек создал чат: есть что пересказать — задание в очередь, одно на человека. Ответ чата этого не ждёт. */
  async function queuePrevious(actor: ChatActor, chat: Chat): Promise<void> {
    if (!options.memory || !options.queuePrevious) return;
    const waiting = previousQueued.get(actor.id);
    previousQueued.set(actor.id, latest(chat.createdAt, waiting));
    if (waiting !== undefined) return;
    try {
      // Без незаписанных ответов чат на пороге не посчитается.
      await answersSaved(actor.id);
      const ids = await options.memory.chatsToSummarize(actor, { exceptChatId: chat.id, minMessages: PREVIOUS_CHATS.minMessages, limit: 1 });
      if (ids.length === 0) previousQueued.delete(actor.id);
      else await options.queuePrevious(actor, chat.createdAt);
    } catch (err) {
      previousQueued.delete(actor.id);
      console.error(`чат: пересказ прежних чатов не поставлен (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /** После ответа: порог превышен (с готовым пересказом — сообщениями после него, 3.24) — пересказать к следующему запросу. */
  async function summarizeAfter(run: Run): Promise<void> {
    const memory = options.memory;
    if (!memory) return;
    try {
      const page = ok(await store().readMessages(run.owner, run.chatId, { limit: CHAT_LIMITS.historyMax }));
      const forbidden = await memory.forbidden(run.owner, run.chatId);
      const view = (messages: readonly ChatMessage[]): ClosedParts | null => (modelHasTools(run.target.provider, run.target.model) ? closedParts(forbidden, messages) : null);
      const { items } = await historyItems(run.owner, run.chatId, page.messages, run.target, [], '', view(page.messages));
      if (!overThreshold(items, page.nextBefore !== null)) return;
      const prev = await memory.getSummary(run.owner, run.chatId);
      const upto =
        prev.ok && prev.value !== null && !summaryHoldsClosed(prev.value, closedParts(forbidden, []))
          ? refreshUpto(await sinceSummary(run.owner, run.chatId, prev.value.uptoSeq, page.messages, items, run.target, [], view))
          : windowStart(items) - 1;
      if (upto === null) return;
      await startSummary({ actor: run.owner, chatId: run.chatId, target: run.target, call: run.call, messageId: run.messageId, upto })?.done;
    } catch (err) {
      console.error(`чат: пересказ после ответа не сделан (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /**
   * Запрос ответа (3.12 + 3.13): пересказ старой части (запасной путь — сделать сейчас, если его нет вовсе), окно
   * истории, индекс памяти и инструмент get_record (кроме семейства generic).
   */
  async function prepare(
    run: Run,
    input: AnswerInput,
  ): Promise<ModelRequest> {
    const memory = options.memory;
    // Только что приложенный файл ещё проверяется (5.8): ответ ждёт его, но недолго — потом файл идёт ссылкой.
    if (input.files.length > 0) await options.files?.checked(input.files, run.abort.signal);
    const slots: { -readonly [K in keyof PromptSlots]: PromptSlots[K] } = {};
    const generic = !modelHasTools(run.target.provider, run.target.model);
    // Закрытое хоть одному читателю телом не уходит (5.27, Т05.46). Модели без инструментов открыть его нечем: у неё оно остаётся, и ответ закроет
    // запись. Не прочиталось — запрос не уходит: «закрытого нет» угадывать нельзя.
    const forbidden = memory ? await memory.forbidden(run.owner, input.chat.id) : null;
    const view = (messages: readonly ChatMessage[]): ClosedParts | null => {
      const parts = generic ? null : closedParts(forbidden, messages);
      if (parts !== null) for (const f of messages.flatMap((m) => filesOf(m.parts))) if (parts.files.has(f.fileId) && !TEXTUAL.has(f.mime)) run.closedFiles.set(f.fileId, f);
      return parts;
    };
    const closed = view(input.page);
    run.closed = closed;
    run.lastSeq = input.page[0]?.seq ?? 0;
    const spoiled = (s: SummaryText): boolean => !generic && summaryHoldsClosed(s, closedParts(forbidden, []));
    const expanded = await historyItems(run.owner, input.chat.id, input.page, run.target, input.files, input.text, closed);
    run.filesUnread = expanded.unread;
    const full = expanded.items;
    let history: readonly HistoryItem[] = full;
    let tools: readonly ToolSpec[] | undefined;
    let shown: readonly string[] = [];
    let retold: SummaryText | null = null;
    if (memory && overThreshold(full, input.more)) {
      const start = windowStart(full);
      const got = await memory.getSummary(run.owner, input.chat.id);
      let summary: SummaryText | null = got.ok && got.value !== null && !spoiled(got.value) ? got.value : null;
      if (summary === null) {
        // Пересказ уже идёт (после прошлого ответа или из прежних чатов) — ждём его, второго не начинаем (3.25).
        const job =
          summarizing.get(input.chat.id) ??
          startSummary({ actor: run.owner, chatId: input.chat.id, target: run.target, call: run.call, messageId: run.messageId, upto: start - 1 });
        summary = job && (await awaitSummary(job, run.abort.signal));
        // Дождались пересказа, начатого раньше, чем это закрылось.
        if (summary !== null && spoiled(summary)) summary = null;
      }
      if (summary === null) history = full.filter((m) => m.seq >= start);
      else {
        // Все сообщения после пересказа, пока новый не готов; совсем много — только окно.
        // Пересказ захватил и окно (прежний чат, 3.25) — последние сообщения всё равно идут слово в слово.
        const from = historyFrom(full, summary.uptoSeq);
        history = historyAfter(await sinceSummary(run.owner, input.chat.id, from - 1, input.page, full, run.target, input.files, view));
        slots.historySummary = summary.text;
        retold = summary;
      }
    }
    if (memory && !generic) {
      const shut = new Set((forbidden?.sources ?? []).map((s) => s.id));
      const candidates = await memory.indexCandidates(run.owner, { exceptChatId: input.chat.id });
      const entries = selectIndex(input.text, shut.size === 0 ? candidates : candidates.filter((c) => !shut.has(c.ref.slice(c.ref.indexOf(':') + 1))));
      const index = renderIndex(entries);
      // «Чат был» и дата — не опора (5.37, Т05.44): открыл агент чат — его запишет инструмент.
      shown = entries.filter((e) => e.fact !== true).map((e) => e.ref);
      if (index !== '') slots.memoryIndex = index;
      // Инструмент есть всегда, а не только когда записи нашлись: набор инструментов — начало запроса (3.24, З10).
      slots.memoryTool = true;
      tools = [GET_RECORD_TOOL];
    }
    // Инструмент создания агента (3.14, Т05.04) — всем семействам, кроме generic (как 3.13). Место tools описывает
    // данные модели инструменты: тогда harness не говорит «инструментов нет».
    if (!generic) tools = [...(tools ?? []), CREATE_AGENT_TOOL];
    // Чтение больших файлов (5.4) — тоже всегда, а не только когда файл есть: набор инструментов — начало запроса (З10).
    if (!generic && options.files) tools = [...(tools ?? []), READ_FILE_TOOL, SEARCH_FILE_TOOL];
    // Открыть закрытое части читателей (5.27) — тоже всегда.
    if (!generic && memory) tools = [...(tools ?? []), RECALL_CLOSED_TOOL];
    // Код (6.67) — тем же моделям, что чтение файла, и только если на установке есть песочница.
    if (!generic && codeReady()) tools = [...(tools ?? []), RUN_CODE_TOOL];
    // Задачи чата (6.43, Т07.29) — целиком в каждый запрос; пересказ идёт в дополнение. Инструмент — всегда, как и остальные.
    let written: readonly TaskWriting[] = [];
    if (!generic && options.tasks) {
      const current = await options.tasks.current(run.owner, input.chat.id);
      if (current.ok) {
        run.tasks = sightOf(current.value);
        run.planned = current.value;
        // Прочитанное (6.44): куски из прежних ответов и то, что уходит содержимым сейчас. Сам узел помнит и более старое.
        for (const m of [...input.page, ...(input.attempts ?? [])]) for (const s of m.role === 'agent' ? spansIn(m.parts) : []) noteRead(run, s.id, s.read);
        for (const m of [...history, expanded.latest]) {
          for (const id of m.wholeFiles ?? []) noteRead(run, id, { whole: true });
          for (const id of m.closedFiles ?? []) run.reading.unreadable.add(id);
        }
        const hide = hidePlace(closed, run.recalled);
        slots.tasks = renderTasks(current.value, escaperOf(run.target), hide);
        written = shownWritings(current.value).filter((w) => hide(w.seq) === null);
        tools = [...(tools ?? []), TASK_TOOL];
      }
    }
    // База (5.10): инструменты и правила постоянны, меняющееся — заметками в конце запроса.
    if (options.agentBase && !generic) tools = [...(tools ?? []), ...BASE_TOOLS];
    const notes = options.agentBase
      ? baseNotes(generic ? { proposals: [], untyped: [] } : openNotes(await options.agentBase.context(run.owner, input.chat.id), forbidden, closed), input.about)
      : '';
    if (notes !== '') slots.baseNotes = notes;
    // Скиллы, открытые человеку (6.51, Т07.12). Инструмент — всегда, как и остальные; нет скиллов — нет и списка.
    if (options.skills) {
      // Названные у сообщения (6.78) и включённые человеком (6.61, Т07.14) — любому семейству, скиллы идущей работы (6.53) — где есть инструменты. Ставит сама Система; записано до запроса.
      const placed = await options.skills.place({ actor: run.owner, agentId: run.agentId, chatId: input.chat.id, messageId: run.messageId }, generic ? [] : nodeSkills(run.tasks.tasks.values()), run.named.map((s) => s.skillId));
      if (run.withoutStops) run.skillsSkipped = placed.stops;
      else run.skillStop = placed.stops;
      slots.namedSkills = namedSkills(placed.named);
      slots.ownSkills = ownSkills(placed);
      slots.taskSkills = workSkills(placed.node);
      run.skills = skillSight([], placed);
      if (!generic) {
        const offers = await options.skills.offers(run.owner, input.chat.id);
        run.skills = skillSight(offers, placed);
        const listed = renderSkills(input.text, offers.filter((o) => !run.skills.put.has(o.id)));
        slots.skills = [run.skillStop.length > 0 ? WORK_STOPPED : '', listed].filter((x) => x !== '').join('\n\n');
        slots.skillTool = true;
        tools = [...(tools ?? []), TAKE_SKILL_TOOL];
      }
    }
    if (tools) slots.tools = toolsText(tools.map((t) => t.name));
    // Подсказка агента — место agent сборщика, как данные человека (экранирование 3.12).
    if (run.agentPrompt !== null) slots.agent = run.agentPrompt;
    // Опора ответа (5.16, Т05.33) — до запроса: не записалась — запрос не уходит.
    await noteSources(run, 'line', input.about === null ? shown : [...shown, `thing:${input.about.id}`]);
    // Файлы сообщения, на которое ответ, он прочитал сам: их текст ставит Система (5.25).
    const given = input.files.map((f) => `file:${f.fileId}`);
    if (given.length > 0) await noteSources(run, 'read', given);
    // Прежние сообщения запроса, сами, в пересказе и в задачах (Т05.50); заменённые ответы — если модели названо сделанное ими (6.48).
    const held = [
      ...(retold !== null ? retoldRanges(retold) : []),
      ...heldRanges(history[0]?.seq, input.page[0]?.seq ?? 0, generic ? closedParts(null, input.page) : closed),
      ...taskRanges(written),
      ...(input.attempts ?? []).filter((m) => doneCalls([m]).length > 0).map((m) => [m.seq, m.seq] as const),
    ];
    if (hasClosedLine(slots.tasks) || history.some((m) => hasClosedLine(m.text))) slots.closedNote = CLOSED_NOTE;
    // Есть закрытое кому-то из читателей — готовый ответ сверяется с ним, до того читателям он закрыт (Т05.46).
    if (forbidden !== null) run.closedCheck = withTasks(checkMaterial({ forbidden, history, page: input.page, asked: input.text, summary: retold }), written);
    // Скилл мог прийти и из переписки («повтори»), это видно только по готовому тексту: читатель ждёт сверку у любого ответа.
    if (forbidden !== null || options.skills) unchecked.set(run.messageId, run);
    if (memory && !(await memory.noteRequest(run.owner, run.messageId, { held, check: forbidden !== null }))) throw new Error('опора ответа не записана');
    const built = buildRequest({
      target: { provider: run.target.provider, model: run.target.model },
      history: history.map((m) => ({ role: m.role, parts: partsWithFiles(m.text, m.files ?? []) })),
      // Файлы нового сообщения, затем слова человека (если они есть).
      // Агент продолжает план сам (6.59): слова человека уже в истории, вместо них — слова Системы.
      message: input.goOn === undefined ? partsWithFiles(expanded.latest.text, expanded.latest.files ?? []) : partsOf(input.goOn.note),
      slots,
    });
    run.tools = tools;
    return { system: built.system, messages: input.attempts === undefined ? built.messages : withNote(built.messages, input.attempts), cache: built.cache, ...(tools ? { tools } : {}) };
  }

  /** Заметки о базе без закрытого части читателей (5.27): предложения закрытых ответов и вещи, по которым ответы закрыты. */
  function openNotes(context: Awaited<ReturnType<AgentBase['context']>>, forbidden: Forbidden | null, closed: ClosedParts | null): Awaited<ReturnType<AgentBase['context']>> {
    if (closed === null) return context;
    const answers = new Set(closed.answers.values());
    const things = new Set([...closed.files, ...(forbidden?.sources ?? []).map((s) => s.id)]);
    return { proposals: context.proposals.filter((p) => !answers.has(p.messageId) && !things.has(p.thing?.id ?? '')), untyped: context.untyped.filter((f) => !things.has(f.id)) };
  }

  /** Слова Системы о прежних попытках — в конец сообщения человека (6.48). Прежний запрос и непринятый текст не идут: тянули бы к старому. */
  function withNote(messages: ModelRequest['messages'], attempts: readonly ChatMessage[]): ModelRequest['messages'] {
    const last = messages[messages.length - 1];
    if (last === undefined) return messages;
    const done = doneCalls(attempts);
    // Последняя попытка могла сорваться: что было не так, говорит последний непринятый ответ.
    const refused = [...attempts].reverse().find((m) => m.outcome?.notAccepted !== undefined);
    const note = retryNote(refused?.outcome?.notAccepted ?? [], done);
    return [...messages.slice(0, -1), { ...last, parts: [...last.parts, ...partsOf(note)] }];
  }

  /** Сделанное всеми попытками, по порядку. Предложение (5.10) не в счёт: его карточка ушла вместе с прежним ответом, и новому можно предложить снова. Код (6.67) — тоже: вывода прежнего ответа модель не видит. */
  const attemptCalls = (attempts: readonly ChatMessage[]): MadeCall[] => attempts.flatMap((m) => callsIn(m.parts)).filter((c) => !PROPOSING_TOOLS.has(c.name) && c.name !== RUN_CODE);

  /** Сделанное, которое названо модели: повторять нельзя. */
  const doneCalls = (attempts: readonly ChatMessage[]): MadeCall[] => attemptCalls(attempts).filter((c) => c.ok && c.name !== TASK && changesThings(c.name));

  // ---- Обработчики ----

  async function sendMessage(req: IncomingMessage, res: ServerResponse, actor: ChatActor, chatId: string): Promise<void> {
    if (!sendLimit.take(actor.id)) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(sendLimit.retryAfterSeconds(actor.id)) });
    }
    const body = await readJson(req, CHAT_LIMITS.sendBodyMax);
    const fileIds = filesField(body);
    const skillIds = skillsField(body);
    // Файл можно послать без слов (5.2); без файлов текст обязателен, как раньше.
    const text = body['text'] === undefined && fileIds.length > 0 ? '' : body['text'];
    if (typeof text !== 'string' || (text.trim() === '' && fileIds.length === 0) || text.length > CHAT_LIMITS.textMax) badRequest('text');

    const replaces = body['replaces'];
    if (replaces !== undefined && (typeof replaces !== 'string' || replaces === '')) badRequest('replaces');
    // Вещь, о которой пишет человек (5.10): уходит модели в конце запроса и в сообщении не хранится.
    const aboutId = body['about'] ?? undefined;
    if (aboutId !== undefined && typeof aboutId !== 'string') badRequest('about');

    // Агент отвечает — сообщение подождёт на сервере (6.63, Т05.45). Без wait — busy, как раньше.
    const wait = body['wait'] ?? false;
    if (typeof wait !== 'boolean') badRequest('wait');

    const s = store();
    const chat = ok(await s.getChat(actor, chatId));
    // Чат открывает не только владелец (вещь с доступом), но писать и получать ответы — только владелец (карточка, п. 7).
    if (!mayWrite(actor, chat)) throw new HttpError(404, NOT_FOUND);
    if (chat.system !== null) {
      if (replaces !== undefined) throw new HttpError(409, NOT_RETRYABLE);
      // Чат уведомлений (4.1): модель не отвечает, готовый ответ — кодом. Файлов он не принимает (5.2): иначе файл молча терялся бы.
      if (fileIds.length > 0) throw new HttpError(409, FILES_NOT_HERE);
      if (skillIds.length > 0) throw new HttpError(409, SKILLS_NOT_HERE);
      if (!options.notifications) throw new HttpError(503, { error: 'unavailable' });
      const said = await options.notifications.explain(actor, chat.id, text);
      if (!said.ok) throw new HttpError(404, NOT_FOUND);
      const { person, agent, event } = said.value;
      sendJson(res, 202, { person, agent: { ...agent, status: 'done', errorReason: null, provider: null, model: null, event } });
      return;
    }
    if (chat.archived) storeFail('archived');
    // Файлы — до всего: чужой, удалённый, из другого чата и несуществующий отвечают одинаково, ничего не сохранено.
    const attached = fileIds.length === 0 ? [] : ((await options.files?.attach(actor, chat.id, fileIds)) ?? null);
    if (attached === null) badRequest('files');
    const about = aboutId === undefined ? null : ((await options.agentBase?.about(actor, chat.id, aboutId)) ?? badRequest('about'));
    const named = await nameSkills(actor, skillIds);
    const personParts: MessagePart[] = [...attached, ...named, ...(text.trim() === '' ? [] : partsOf(text))];
    // Взамен идущего ответа ничего не отправить: он не последний законченный (договор #323 7989436725).
    if (replaces !== undefined && busyChats.has(chat.id)) throw new HttpError(409, NOT_RETRYABLE);
    // Человек хочет сказать своё: агент закончит этот пункт и дальше сам не пойдёт (6.59); экран отправит, когда ответ закончится.
    const going = runs.get(busyChats.get(chat.id) ?? '');
    if (going !== undefined) going.yields = true;
    // Отправка взамен не ждёт: её отказ — выше.
    if (wait && busyChats.has(chat.id)) {
      sendJson(res, 202, { waiting: await keepWaiting(actor, chat.id, personParts, about) });
      return;
    }
    await reserved(actor, chat.id, async (started) => {
      const old = replaces === undefined ? null : await replacing(actor, chat.id, replaces as string);
      sendJson(res, 202, (await begin(actor, chat, { text, files: attached, parts: personParts, about, named }, old, started)) ?? notFound());
    });
  }

  /** Названные скиллы (6.78): хоть один закрыт, удалён или пуст — отказ со всеми такими; причина одна, чтобы по ней не узнать, есть ли скилл. */
  async function nameSkills(actor: ChatActor, ids: readonly string[]): Promise<SkillPart[]> {
    if (ids.length === 0) return [];
    const seen = await options.skills?.named(actor, ids);
    const parts = ids.flatMap((skillId): SkillPart[] => {
      const s = seen?.get(skillId);
      return s?.usable === true && s.title !== null ? [{ type: 'skill', skillId, title: s.title }] : [];
    });
    const good = new Set(parts.map((p) => p.skillId));
    if (parts.length < ids.length) throw new HttpError(409, { error: 'skill-unavailable', skills: ids.filter((id) => !good.has(id)) });
    return parts;
  }

  /** Названные у сообщения скиллы, без которых дан этот ответ (6.78): у идущего — из памяти. */
  const namedStops = (m: ChatMessage): SkillStop[] => skillStopOf(m).filter((x) => x.source === 'named');
  const skillStopOf = (m: ChatMessage): readonly SkillStop[] => runs.get(m.id)?.skillStop ?? m.outcome?.skillStop ?? [];
  /** Названные, чьи имена нужны у этого ответа: и те, без которых он продолжен. */
  const namedAside = (m: ChatMessage): SkillStop[] => [...namedStops(m), ...(runs.get(m.id)?.skillsSkipped ?? m.outcome?.skillsSkipped ?? []).filter((x) => x.source === 'named')];

  /** Отметки названных скиллов — их автору (6.78, Т07.39): открытый — с нынешним именем и id, остальные — с именем, каким он его видел. */
  async function namedJson(actor: ChatActor, lists: readonly (readonly SkillPart[])[]) {
    const ids = [...new Set(lists.flatMap((l) => l.map((p) => p.skillId)))];
    const seen = ids.length === 0 ? undefined : await options.skills?.named(actor, ids);
    return lists.map((l) =>
      l.map((p) => {
        const s = seen?.get(p.skillId);
        return s?.state === 'on' ? { id: p.skillId, title: s.title ?? p.title, state: s.state } : { title: p.title, state: s?.state ?? 'closed' };
      }),
    );
  }

  /** Модель следующего ответа и её лимит трат; ответить нечем — отказ, в чат ничего не пишется. */
  async function modelFor(actor: ChatActor, chat: Chat) {
    const agents = await store().listAgents(actor);
    const agent = agents.find((a) => a.id === chat.agentId);
    const picked = await models().pick(actor, chat, agent);
    if (!picked.ok) throw new HttpError(409, { error: picked.error });
    // Лимит трат подключения и цена модели — перед каждым запросом к модели (3.9, договор #214 7919982824, пп. 4–6).
    let gate = await models().spend(actor, picked.target, new Date(now()));
    if (gate.limit !== null && !gate.limit.reached && (await previousSpent(actor, picked.target))) {
      gate = await models().spend(actor, picked.target, new Date(now()));
    }
    // Модель без цены на подключении с лимитом: ничего не сохраняется, как no-model (3.4).
    if (gate.limit !== null && !gate.priced) throw new HttpError(409, { error: 'no-price' });
    return { agent, picked, gate };
  }

  async function refuseLimit(actor: ChatActor, target: ModelTarget, gate: SpendGate, limit: NonNullable<SpendGate['limit']>): Promise<never> {
    await tellLimit(actor, target, gate);
    throw new HttpError(409, { error: 'limit-reached', limit: { ...limitJson(limit, gate.hidden), scope: gate.scope } });
  }

  /** Последний ответ чата, если работа в нём стоит из-за скилла, и сообщения, на которые он дан, от старых к новым; нет — null. */
  async function stoppedLast(actor: ChatActor, chatId: string): Promise<{ answer: ChatMessage; asked: ChatMessage; earlier: readonly ChatMessage[]; page: readonly ChatMessage[]; more: boolean } | null> {
    const page = ok(await store().readMessages(actor, chatId, { limit: CHAT_LIMITS.historyMax }));
    const answer = page.messages[0];
    const at = page.messages.findIndex((m) => m.role !== 'agent');
    const asked = page.messages[at];
    if (answer?.role !== 'agent' || asked?.role !== 'person' || skillStopOf(answer).length === 0) return null;
    // Ждавшие (6.63) стоят перед ним, и ответ был на все вместе.
    const before = page.messages.slice(at + 1);
    const end = before.findIndex((m) => m.role !== 'person');
    return { answer, asked, earlier: before.slice(0, end === -1 ? undefined : end).reverse(), page: page.messages, more: page.nextBefore !== null };
  }

  /** Мастер велел продолжить без скиллов, которые не поставить (Т07.42): новый ответ на то же его сообщение, с того же места. */
  async function continueWithoutSkills(actor: ChatActor, chat: Chat, answerId: string, started: () => void) {
    await previousSaved(chat.id);
    const last = await stoppedLast(actor, chat.id);
    if (last?.answer.id !== answerId) throw new HttpError(409, { error: 'not-stopped' });
    const { agent, picked, gate } = await modelFor(actor, chat);
    if (gate.limit?.reached) return refuseLimit(actor, picked.target, gate, gate.limit);
    const agentPrompt = agent?.hasPrompt ? ok(await store().agentPrompt(actor, agent.id)) : null;
    const call = await models().open(actor, picked.target);
    const { connectionId, provider, model } = picked.target;
    const next = ok(await store().appendMessage(actor, chat.id, { role: 'agent', status: 'streaming', parts: [], responder: { connectionId, provider, model }, continued: true }));
    const { asked, earlier, page, more } = last;
    const said = [...earlier, asked];
    startAnswer(actor, picked.target, call, agentPrompt, next.id, asked.id, { chat, text: said.map((m) => textOf(m.parts)).join('\n\n'), files: [], page, more, about: null, named: uniqueSkills(said.flatMap((m) => skillsOf(m.parts))), earlier: earlier.map((m) => m.id), goOn: { note: WITHOUT_SKILLS_NOTE }, withoutStops: true });
    news.note(chat.id, [next.id]);
    started();
    // Как у отправки; сообщение человека — то же самое, нового в чате нет.
    return { person: refJson(asked), agent: { ...refJson(next), status: 'streaming', provider, model } };
  }

  /**
   * Сообщения человека — в чат, ответ на них — начать; место в чате уже занято. Ждавшие (6.63) уходят перед новым, все вместе: в чате
   * они отдельные, модель читает их одним. said нет — уходят только ждавшие (уже некому — null); тогда отказ, и лимит тоже, оставляет их ждать.
   */
  async function begin(
    actor: ChatActor,
    chat: Chat,
    said: { readonly text: string; readonly files: readonly FilePart[]; readonly parts: MessagePart[]; readonly about: AboutThing | null; readonly named: readonly SkillPart[] } | null,
    old: Awaited<ReturnType<typeof replacing>> | null,
    started: () => void,
  ) {
    const s = store();
    const { agent, picked, gate } = await modelFor(actor, chat);
    const responder = { connectionId: picked.target.connectionId, provider: picked.target.provider, model: picked.target.model };
    const person: NewMessage | null = said === null ? null : { role: 'person', status: 'done', parts: said.parts };
    if (gate.limit !== null && gate.limit.reached && (old !== null || person === null)) {
      // Слов человека терять нечего (6.48, 6.63): прежняя пара и ждущие остаются на месте, в чат ничего не пишется.
      return refuseLimit(actor, picked.target, gate, gate.limit);
    }
    if (gate.limit !== null && gate.limit.reached) {
      // Лимит достигнут: оба сообщения сохраняются, у ответа — limit-reached; к поставщику ни одного запроса и к
      // другому подключению Система сама не уходит (3.8). Продолжение — сама, когда лимит подняли, сняли или
      // начался новый период.
      const limit = limitSnapshot(gate);
      // Человек получает отказ сразу в ответе — он прочитан; владельцу выданного ключа — событие (4.1).
      const put = await putInChat(actor, chat.id, person, { role: 'agent', status: 'error', errorReason: 'limit-reached', parts: [], responder, seen: true, ...(limit ? { outcome: { limit } } : {}) });
      if (put === null) return null;
      news.note(chat.id, put.ids);
      await tellLimit(actor, picked.target, gate);
      return {
        person: refJson(put.person),
        agent: { ...refJson(put.agent), status: 'error', errorReason: 'limit-reached', provider: responder.provider, model: responder.model },
        // Чей лимит — scope (3.10, договор #220, п. 5); общий лимит владельца у получателя — без сумм.
        limit: { ...limitJson(gate.limit, gate.hidden), scope: gate.scope },
      };
    }
    // Подсказка агента и ключ расшифровываются до сохранения: при запертом хранилище ничего не пишется (423).
    const agentPrompt = agent?.hasPrompt ? ok(await s.agentPrompt(actor, agent.id)) : null;
    const call = await models().open(actor, picked.target);
    await previousSaved(chat.id);
    // Что закрыто читателям, сейчас не узнать — ответ не начинается, и в чат ничего не пишется (5.27).
    await options.memory?.forbidden(actor, chat.id).catch((err: unknown) => {
      console.error(`чат: закрытое читателям не прочиталось (${String(codeOf(err) ?? 'ошибка')})`);
      throw new HttpError(503, { error: 'unavailable' });
    });
    const page = ok(await s.readMessages(actor, chat.id, { limit: CHAT_LIMITS.historyMax }));
    const reply: NewMessage = { role: 'agent', status: 'streaming', parts: [], responder };
    let sent: { readonly person: MessageRef; readonly agent: MessageRef };
    let input: AnswerInput;
    let ids: (string | null)[];
    if (old !== null && person !== null && said !== null) {
      const { asked, from } = old;
      const files = (list: readonly FilePart[]): string => JSON.stringify([...new Set(list.map((f) => f.fileId))].sort());
      const edited = textOf(asked.parts).trim() !== said.text.trim() || files(filesOf(asked.parts)) !== files(said.files);
      const put = await s.replaceLast(actor, chat.id, { answerId: old.answer.id, edited, person, agent: reply });
      if (!put.ok && put.error === 'not-last') throw new HttpError(409, NOT_RETRYABLE);
      sent = ok(put);
      ids = [null, sent.person.id, sent.agent.id];
      input = { chat, text: said.text, files: said.files, page: page.messages.filter((m) => m.seq < from), more: page.nextBefore !== null, about: said.about, named: said.named, attempts: old.attempts };
    } else {
      const put = await putInChat(actor, chat.id, person, reply);
      if (put === null) return null;
      sent = put;
      ids = put.ids;
      const texts = [...put.waited.map((m) => textOf(m.parts)), said?.text ?? ''].filter((t) => t.trim() !== '');
      // Один файл в двух сообщениях модели нужен один раз.
      const files = [...new Map([...put.waited.flatMap((m) => filesOf(m.parts)), ...(said?.files ?? [])].map((f) => [f.fileId, f])).values()];
      input = { chat, text: texts.join('\n\n'), files, page: page.messages, more: page.nextBefore !== null, about: said?.about ?? (await waitedAbout(actor, chat.id, put.waited)), named: uniqueSkills([...put.waited.flatMap((m) => skillsOf(m.parts)), ...(said?.named ?? [])]), earlier: put.waited.map((m) => m.id).filter((id) => id !== put.person.id) };
    }
    startAnswer(actor, picked.target, call, agentPrompt, sent.agent.id, sent.person.id, input);
    news.note(chat.id, ids);
    started();
    return { person: refJson(sent.person), agent: { ...refJson(sent.agent), status: 'streaming', provider: picked.target.provider, model: picked.target.model } };
  }

  const refJson = (m: MessageRef) => ({ id: m.id, seq: m.seq });

  /** Записать в чат ждавшие сообщения человека, новое (если есть) и ответ; person — последнее из сообщений. Писать нечего — null. */
  async function putInChat(actor: ChatActor, chatId: string, person: NewMessage | null, agent: NewMessage): Promise<{ person: MessageRef; agent: MessageRef; waited: readonly WaitingMessage[]; ids: string[] } | null> {
    const s = store();
    for (;;) {
      const waited = ok(await s.listWaiting(actor, chatId));
      if (waited.length === 0) {
        // «Не отправлять» успели нажать на всех.
        if (person === null) return null;
        const [said, answer] = [ok(await s.appendMessage(actor, chatId, person)), ok(await s.appendMessage(actor, chatId, agent))];
        return { person: said, agent: answer, waited, ids: [said.id, answer.id] };
      }
      const put = await s.sendWaiting(actor, chatId, { ids: waited.map((m) => m.id), ...(person === null ? {} : { person }), agent });
      // Пока собирали, одно сняли: взять оставшиеся.
      if (!put.ok && put.error === 'waiting-changed') continue;
      const value = ok(put);
      waitingChanged(chatId, actor.id);
      return { ...value, waited, ids: [...new Set([...waited.map((m) => m.id), value.person.id, value.agent.id])] };
    }
  }

  // ---- Сообщения, написанные, пока агент отвечает (6.63, Т05.45) ----

  const changesOf = (key: string): number => waitingChanges.get(key) ?? 0;

  /** Очередь человека изменилась: его экран узнаёт из «что нового». Другим участникам не сообщается ничего. */
  function waitingChanged(chatId: string, personId: string): void {
    inc(waitingChanges, chatId, 1);
    inc(waitingChanges, `${chatId} ${personId}`, 1);
    const run = runs.get(busyChats.get(chatId) ?? '');
    if (run?.owner.id === personId) notify(run);
  }

  async function keepWaiting(actor: ChatActor, chatId: string, parts: MessagePart[], about: AboutThing | null): Promise<{ id: string; createdAt: string }> {
    // До записи: ответ, который закончится сейчас, уже будет знать, что его ждут.
    waitingChats.add(chatId);
    const kept = await store().addWaiting(actor, chatId, parts, about?.id ?? null);
    if (!kept.ok && kept.error === 'too-many-waiting') throw new HttpError(409, { error: 'too-many-waiting', limit: WAITING_LIMITS });
    const { id, createdAt } = ok(kept);
    waitingChats.add(chatId);
    waitingChanged(chatId, actor.id);
    // Ответ закончился, пока писали.
    leave(chatId);
    return { id, createdAt: createdAt.toISOString() };
  }

  /** Чат свободен, и в нём ждут — занять его и отправить. */
  function leave(chatId: string): void {
    if (busyChats.has(chatId) || !waitingChats.has(chatId)) return;
    busyChats.set(chatId, 'reserved');
    const after = [...runs.values()].filter((r) => r.chatId === chatId).pop();
    const p = depart(chatId, after).finally(() => active.delete(p));
    active.add(p);
    if (after) after.leaving = p;
  }

  /**
   * Отправить ждущих одного человека; остальные — после ответа ему: у каждого свои права, память и скиллы. Не вышло — остаются с причиной
   * и сами больше не пробуют. Держатся те, чей последний ответ не принят.
   */
  async function depart(chatId: string, after: Run | undefined): Promise<void> {
    let started = false;
    try {
      const s = store();
      // Итог и расход прошлого ответа — раньше проверки лимита; поток, который не закрывается, ждём не дольше записи.
      if (after) await within(after.spent, saveWaitMs);
      for (;;) {
        const seen = changesOf(chatId);
        let held = false;
        const people = await s.waitingPeople(chatId);
        for (const { person } of people) {
          try {
            await previousSaved(chatId);
            if (await refusedLast(person, chatId)) {
              held = true;
              continue;
            }
            const chat = ok(await s.getChat(person, chatId));
            // Пока ждали, право писать могли забрать.
            if (!mayWrite(person, chat)) notFound();
            if (chat.archived) storeFail('archived');
            const sent = await begin(person, chat, null, null, () => {
              started = true;
              inc(runningOf, person.id, 1);
            });
            // «Не отправлять» успели раньше.
            if (sent === null) continue;
            // Больше никто не ждёт (с начала очередь менял только этот уход) — после следующего ответа чат сразу свободен.
            if (people.length === 1 && changesOf(chatId) === seen + 1) waitingChats.delete(chatId);
            if (after?.owner.id === person.id) after.nextId = sent.agent.id;
            return;
          } catch (err) {
            const problem = waitingProblem(err);
            if (problem === 'unavailable') console.error(`чат: ждущие сообщения не ушли (${String(codeOf(err) ?? (err instanceof Error ? err.message : 'ошибка'))})`);
            await s.setWaitingProblem(person, chatId, problem);
            waitingChanged(chatId, person.id);
          }
        }
        // Пока решали, написали ещё.
        if (changesOf(chatId) !== seen) continue;
        if (!held) waitingChats.delete(chatId);
        return;
      }
    } catch (err) {
      console.error(`чат: ждущие сообщения не прочитаны (${String(codeOf(err) ?? 'ошибка')})`);
    } finally {
      if (!started && busyChats.get(chatId) === 'reserved') busyChats.delete(chatId);
    }
  }

  /** Последний ответ этому человеку не принят (решение координатора, #367 7994930511): его ждущие держатся, решает он. */
  async function refusedLast(actor: ChatActor, chatId: string): Promise<boolean> {
    const { messages } = ok(await store().readMessages(actor, chatId, { limit: RETRY_TAIL }));
    const mine = messages.findIndex((m) => m.role === 'person' && m.authorId === actor.id);
    // Агент шёл по пунктам сам (6.59) — ответов несколько, решает последний; дальше слов другого человека ответ уже не этому.
    let answer: ChatMessage | undefined;
    for (const m of messages.slice(0, Math.max(mine, 0)).reverse()) {
      if (m.role === 'person') break;
      if (m.role === 'agent') answer = m;
    }
    if (answer === undefined) return false;
    const run = runs.get(answer.id);
    return run ? run.status === 'done' && run.notAccepted.length > 0 : answer.status === 'done' && (answer.outcome?.notAccepted ?? []).length > 0;
  }

  /** Вещь, о которой писали ждавшие (5.10): у запроса она одна — из последнего, где названа. Удалили или закрыли, пока ждали, — нет. */
  async function waitedAbout(actor: ChatActor, chatId: string, waited: readonly WaitingMessage[]): Promise<AboutThing | null> {
    const id = [...waited].reverse().find((m) => m.aboutId !== null)?.aboutId ?? null;
    return id === null ? null : ((await options.agentBase?.about(actor, chatId, id)) ?? null);
  }

  const bodyJson = (m: WaitingMessage, skills: readonly unknown[]) => ({ text: textOf(m.parts), files: filesOf(m.parts), ...(skills.length === 0 ? {} : { skills }), ...(m.aboutId === null ? {} : { about: m.aboutId }) });

  /** Свои ждущие — для ленты. */
  async function waitingJson(actor: ChatActor, chatId: string) {
    const list = ok(await store().listWaiting(actor, chatId));
    if (list.length === 0) return [];
    const held = await refusedLast(actor, chatId);
    const skills = await namedJson(actor, list.map((m) => skillsOf(m.parts)));
    return list.map((m, i) => ({ id: m.id, ...bodyJson(m, skills[i] ?? []), createdAt: m.createdAt.toISOString(), ...(held ? { held: true } : {}), ...(m.problem === null ? {} : { problem: m.problem }) }));
  }

  /** Перезапуск: ждущие без причины уходят, как после обычного ответа. */
  async function resumeWaiting(): Promise<void> {
    try {
      for (const { chatId, person } of await store().waitingPeople()) {
        while ((runningOf.get(person.id) ?? 0) >= CHAT_LIMITS.runningPerPerson) await new Promise<void>((r) => setTimeout(r, 1_000).unref());
        waitingChats.add(chatId);
        leave(chatId);
      }
    } catch (err) {
      console.error(`чат: ждущие сообщения после перезапуска не отправлены (${String(codeOf(err) ?? 'ошибка')})`);
    }
  }

  /**
   * Что заменяет эта отправка (6.48): последний ответ, сообщение человека перед ним и ответы всех прежних попыток, от старых к новым.
   * from — с какого сообщения начинается заменяемое: агент шёл по пунктам сам (6.59) — только последний ответ, принятые остаются.
   */
  async function replacing(actor: ChatActor, chatId: string, answerId: string): Promise<{ answer: ChatMessage; asked: ChatMessage; from: number; attempts: ChatMessage[] }> {
    const s = store();
    ok(await s.getMessage(actor, chatId, answerId));
    await previousSaved(chatId);
    const { messages } = ok(await s.readMessages(actor, chatId, { limit: RETRY_TAIL }));
    const target = retryTarget(messages);
    if (target?.answer.id !== answerId) throw new HttpError(409, NOT_RETRYABLE);
    const alone = messages.indexOf(target.asked) === 1;
    return { ...target, from: alone ? target.asked.seq : target.answer.seq, attempts: [...ok(await s.replacedAnswers(actor, chatId, target.asked.id)), target.answer] };
  }

  /** Место в чате и в счёте ответов человека на время подготовки. started — ответ пошёл, и место за ним до его конца. */
  async function reserved(actor: ChatActor, chatId: string, work: (started: () => void) => Promise<void>): Promise<void> {
    // Проверка занятости и резерв — без await между ними: две отправки подряд не пройдут обе.
    if (busyChats.has(chatId)) throw new HttpError(409, { error: 'busy' });
    if ((runningOf.get(actor.id) ?? 0) >= CHAT_LIMITS.runningPerPerson) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': '5' });
    }
    busyChats.set(chatId, 'reserved');
    inc(runningOf, actor.id, 1);
    let started = false;
    try {
      await work(() => {
        started = true;
      });
    } catch (err) {
      seamThrown(err);
    } finally {
      if (!started) {
        if (busyChats.get(chatId) === 'reserved') busyChats.delete(chatId);
        inc(runningOf, actor.id, -1);
        // Пока отправка проверялась, сюда могли написать «подождёт» (6.63).
        leave(chatId);
      }
    }
  }

  /** Начать ответ: сообщение агента уже в базе, место занято. */
  function startAnswer(
    actor: ChatActor,
    target: ModelTarget,
    call: Run['call'],
    agentPrompt: string | null,
    messageId: string,
    personMessageId: string,
    input: AnswerInput,
  ): void {
    let markEnded = (): void => undefined;
    const ended = new Promise<void>((r) => {
      markEnded = r;
    });
    let markSpent = (): void => undefined;
    const spent = new Promise<void>((r) => {
      markSpent = r;
    });
    let markChecked = (): void => undefined;
    const checked = new Promise<void>((r) => {
      markChecked = r;
    });
    const after = input.goOn?.after;
    const made = after?.made ?? attemptCalls(input.attempts ?? []);
    const run: Run = {
      messageId,
      chatId: input.chat.id,
      owner: actor,
      target,
      abort: new AbortController(),
      waiters: new Set(),
      watching: 0,
      // Отправил — значит, здесь: короткий ответ успевает закончиться до первого запроса «что нового».
      seenAt: after === undefined || after.watching > 0 ? now() : after.seenAt,
      watched: false,
      text: '',
      finalParts: undefined,
      status: 'streaming',
      errorReason: null,
      cut: null,
      limit: null,
      usage: undefined,
      inputChars: 0,
      call,
      request: { system: '', messages: [], cache: false },
      transcript: [],
      roundStart: 0,
      round: 1,
      spentRecorded: false,
      spendId: undefined,
      agentId: input.chat.agentId,
      agentPrompt,
      personMessageId,
      earlier: input.earlier ?? [],
      leaving: null,
      asked: input.text,
      again: after?.again ?? input.attempts !== undefined,
      made,
      planned: [],
      nextItem: null,
      nextId: null,
      yields: false,
      tasks: sightOf([]),
      taskCalls: 0,
      closed: null,
      closedFiles: new Map(),
      recalled: new Set(),
      recalls: 0,
      lastSeq: 0,
      skills: skillSight([]),
      skillStop: [],
      master: false,
      warnings: [],
      withoutStops: input.withoutStops === true,
      skillsSkipped: [],
      named: input.named,
      requests: 1,
      reading: { read: new Map(), unreadable: new Set() },
      tools: undefined,
      calls: [...made],
      redone: 0,
      notAccepted: [],
      draft: null,
      resetBelow: 0,
      shift: 0,
      showDrafts: options.showDrafts ?? SHOW_DRAFTS,
      agentsMade: 0,
      fileChars: 0,
      code: null,
      codeRuns: 0,
      filesNotSent: [],
      filesUnread: [],
      lastWrite: now(),
      flushTimer: undefined,
      writing: Promise.resolve(),
      ended,
      markEnded: () => markEnded(),
      spent,
      markSpent: () => markSpent(),
      checked,
      markChecked: () => markChecked(),
      over: false,
      finalPatch: undefined,
      saving: undefined,
    };
    runs.set(run.messageId, run);
    busyChats.set(run.chatId, run.messageId);

    // Запрос собирается уже в ходе ответа (пересказ по запасному пути может занять время): сборщик 3.12 (Т07.05) с
    // памятью 3.13 — пересказ старой части, окно истории, индекс памяти и инструмент.
    const p = drive(run, async () => {
      run.master = await isMaster(run.owner);
      run.request = await prepare(run, after === undefined ? input : await afterPrevious(run, input, after));
      // «Стоп» нажат, пока собирали запрос (ждали пересказ): к модели он не идёт и в учёт не попадает (3.25).
      if (run.abort.signal.aborted) throw new Error('stopped');
      return ask(run);
    }).finally(() => {
      active.delete(p);
      run.markSpent();
      checkOver(run);
    });
    active.add(p);
  }

  /** Какой ответ чата можно повторить сейчас (6.48); никакой — null. */
  async function retryIdOf(actor: ChatActor, chatId: string): Promise<string | null> {
    if (busyChats.has(chatId)) return null;
    const tail = ok(await store().readMessages(actor, chatId, { limit: RETRY_TAIL })).messages.map((m): Attempt => {
      // Ответ закончился, а его запись ещё идёт.
      const run = runs.get(m.id);
      return run === undefined ? m : { id: m.id, role: m.role, status: run.status, outcome: outcomeOf(run).outcome ?? null, edited: null };
    });
    return retryTarget(tail)?.answer.id ?? null;
  }

  /** Какой ответ чата Мастер может продолжить без скиллов (Т07.42); никакой — null. */
  async function skipIdOf(actor: ChatActor, chatId: string): Promise<string | null> {
    if (busyChats.has(chatId) || !(await isMaster(actor))) return null;
    return (await stoppedLast(actor, chatId))?.answer.id ?? null;
  }

  interface View {
    text: string;
    status: MessageStatus;
    errorReason: string | null;
    cut: MessageCut | null;
    limit: MessageLimit | null;
    filesNotSent: readonly string[];
    notAccepted: readonly NotAccepted[];
    checking: boolean;
    code?: Run['code'];
    redone: number;
    canRetry: boolean;
    warnings: readonly NotAccepted[];
    canSkip: boolean;
    /** Ответ, который агент начал вслед за этим сам (6.59). */
    nextId?: string | null;
    /** Растёт, когда план задачи изменился (6.45); ответ уже не идёт — 0. */
    tasksRevision?: number;
    /** Растёт, когда меняется очередь ждущих этого человека (6.63). */
    waitingRevision: number;
    /** Сдвиг позиции и граница «начать заново» после замены черновика (6.44). */
    shift?: number;
    resetBelow?: number;
    filesUnread: readonly FileUnread[];
    provider: string | null;
    model: string | null;
  }

  function updateJson(v: View, after: number) {
    const { shift = 0, resetBelow = 0 } = v;
    const position = v.text.length + shift;
    const reset = after > position || (after > 0 && after < resetBelow);
    return {
      position,
      text: reset || after === 0 ? v.text : v.text.slice(after - shift),
      status: v.status,
      errorReason: v.errorReason,
      cut: v.cut,
      limit: v.limit,
      filesNotSent: v.filesNotSent,
      notAccepted: shownRules(v.notAccepted, true),
      canRetry: v.canRetry,
      warnings: shownRules(v.warnings, true),
      canSkip: v.canSkip,
      checking: v.checking,
      code: v.code ?? null,
      redone: v.redone,
      tasksRevision: v.tasksRevision ?? 0,
      waitingRevision: v.waitingRevision,
      nextMessageId: v.nextId ?? null,
      filesUnread: v.filesUnread,
      provider: v.provider,
      model: v.model,
      reset,
    };
  }

  async function updates(req: IncomingMessage, res: ServerResponse, actor: ChatActor, chatId: string, messageId: string): Promise<void> {
    if (!updatesLimit.take(actor.id)) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(updatesLimit.retryAfterSeconds(actor.id)) });
    }
    const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const after = intParam(params, 'after', 0, Number.MAX_SAFE_INTEGER) ?? 0;

    // away=1 — вкладка скрыта (4.1): ждёт текст, но в чат человек не смотрит.
    const away = params.get('away') === '1';
    // tasks — какой план экран уже видел: изменился — ответ сразу.
    const plan = intParam(params, 'tasks', 0, Number.MAX_SAFE_INTEGER);

    // waiting — какую очередь ждущих экран уже видел (6.63); next=1 — ответ закончен, ждём, пойдёт ли за ним следующий.
    const queue = intParam(params, 'waiting', 0, Number.MAX_SAFE_INTEGER);
    const next = params.get('next') === '1';
    const queueNow = (): number => changesOf(`${chatId} ${actor.id}`);
    // code — что экран уже показывает о коде (6.67; пусто — ничего): изменилось — ответ сразу.
    const code = params.get('code');

    const run = runs.get(messageId);
    if (!run || run.owner.id !== actor.id || run.chatId !== chatId) {
      // Не в памяти (или чужое — тогда шов ответит not-found так же, как на несуществующее).
      const m = ok(await store().getMessage(actor, chatId, messageId));
      const chat = ok(await store().getChat(actor, chatId));
      if (chat.ownerId !== actor.id) throw new HttpError(404, NOT_FOUND);
      const notAccepted = m.outcome?.notAccepted ?? [];
      sendJson(res, 200, updateJson({ text: textOf(m.parts), waitingRevision: queueNow(), status: m.status, errorReason: m.errorReason, cut: m.outcome?.cut ?? null, limit: m.outcome?.limit ?? null, filesNotSent: m.outcome?.filesNotSent ?? [], filesUnread: m.outcome?.filesUnread ?? [], notAccepted, canRetry: retryable(m, true) && (await retryIdOf(actor, chatId)) === m.id, warnings: m.outcome?.warnings ?? [], canSkip: skillStopOf(m).length > 0 && (await skipIdOf(actor, chatId)) === m.id, checking: false, redone: m.outcome?.redone ?? 0, resetBelow: m.outcome?.redone ? Number.MAX_SAFE_INTEGER : 0, provider: m.responder.provider, model: m.responder.model }, after));
      return;
    }
    const view = () => updateJson({ text: shownText(run), waitingRevision: queueNow(), shift: run.shift, resetBelow: run.resetBelow, tasksRevision: run.tasks.revision, nextId: run.nextId, notAccepted: run.notAccepted, canRetry: retryable({ status: run.status, outcome: { notAccepted: run.notAccepted } }, run.again) && !busyChats.has(chatId), warnings: run.warnings, canSkip: run.master && run.skillStop.length > 0 && run.status !== 'streaming' && !busyChats.has(chatId), checking: checkingNow(run), code: codeNow(run), redone: run.redone, status: run.status, errorReason: run.errorReason, cut: run.cut, limit: run.limit, filesNotSent: run.filesNotSent, filesUnread: run.filesUnread, provider: run.target.provider, model: run.target.model }, after);
    if (!away) run.seenAt = now();
    else if (run.watching === 0) run.seenAt = 0;
    if (next && run.status !== 'streaming' && run.leaving !== null) await within(run.leaving, pollWaitMs);
    if (positionOf(run) !== after || (queue !== undefined && queue !== queueNow()) || (plan !== undefined && plan !== run.tasks.revision) || (code !== null && code !== (codeNow(run) ?? '')) || run.status !== 'streaming') {
      sendJson(res, 200, view());
      return;
    }
    if ((waitingOf.get(actor.id) ?? 0) >= CHAT_LIMITS.waitingPerPerson) {
      throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': '1' });
    }
    inc(waitingOf, actor.id, 1);
    if (!away) run.watching += 1;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        run.waiters.delete(done);
        if (!away) {
          run.watching -= 1;
          // Соединение закрыл экран — человек ушёл; дождался ответа — был здесь только что.
          if (!res.destroyed) run.seenAt = now();
          else if (run.watching === 0) run.seenAt = 0;
        }
        res.off('close', done);
        resolve();
      };
      const timer = setTimeout(done, pollWaitMs);
      run.waiters.add(done);
      res.once('close', done);
    });
    inc(waitingOf, actor.id, -1);
    if (!res.writableEnded && !res.destroyed) sendJson(res, 200, view());
  }

  /** Имена названных скиллов из своих сообщений: из этих и, если ответу нужны более ранние, из предыдущих. */
  async function namesBefore(actor: ChatActor, chatId: string, messages: readonly ChatMessage[]): Promise<Map<string, string>> {
    const mine = (list: readonly ChatMessage[]): SkillPart[] => list.filter((m) => m.role === 'person' && m.authorId === actor.id).sort((a, b) => a.seq - b.seq).flatMap((m) => skillsOf(m.parts));
    const names = titlesOf(mine(messages));
    if (messages.every((m) => namedAside(m).every((x) => names.has(x.skillId)))) return names;
    const earlier = ok(await store().readMessages(actor, chatId, { before: Math.min(...messages.map((m) => m.seq)), limit: RETRY_TAIL })).messages;
    return new Map([...titlesOf(mine(earlier)), ...names]);
  }

  /** Названный скилл не поставить — причина и над полем ввода (Т07.38), пока человек не отправил следующее сообщение. Снимать нечего. */
  async function lastNamedStops(actor: ChatActor, chatId: string): Promise<{ title: string; state: SkillStop['state']; source: 'named' }[]> {
    const [last] = ok(await store().readMessages(actor, chatId, { limit: 1 })).messages;
    const stops = last === undefined ? [] : namedStops(last);
    if (last === undefined || stops.length === 0) return [];
    const names = runs.get(last.id) ? titlesOf(runs.get(last.id)?.named ?? []) : await namesBefore(actor, chatId, [last]);
    // Имя есть только в своём сообщении: спросил другой — ему и причина.
    return stops.flatMap((x) => (names.has(x.skillId) ? [{ title: names.get(x.skillId) ?? '', state: x.state, source: 'named' as const }] : []));
  }

  /** Сообщения для ответа человеку: лента и «что нового» собираются одинаково. */
  async function outward(actor: ChatActor, chatId: string, messages: readonly ChatMessage[], canSend: boolean, writing: ReadonlySet<string>, archived = false, going: ReadonlySet<string> = new Set()) {
    // У ответа, который ещё пишется в базу, части — из памяти: там уже есть готовые файлы (6.67).
    const attachedIds = messages.flatMap((m) => filesOf(m.closed ? [] : (runs.get(m.id)?.transcript ?? m.parts)).map((p) => p.fileId));
    const states = attachedIds.length === 0 ? new Map<string, OutwardState>() : ((await options.files?.states(actor, attachedIds)) ?? new Map<string, OutwardState>());
    const maybe = canSend && !archived && messages.some((m) => m.role === 'agent' && retryable({ status: runs.get(m.id)?.status ?? m.status, outcome: m.outcome }, true));
    const retryId = maybe ? await retryIdOf(actor, chatId) : null;
    const skipId = canSend && !archived && messages.some((m) => skillStopOf(m).length > 0) ? await skipIdOf(actor, chatId) : null;
    const asks = attachedIds.length === 0 ? new Set<string>() : ((await options.files?.asks(actor, attachedIds)) ?? new Set<string>());
    // Владельцу — его личные файлы (5.26, Т16.64), остальным — все личные: на их месте отметка (Т05.32).
    const personal = attachedIds.length === 0 ? new Set<string>() : ((await (canSend ? options.files?.ownPersonal(actor, attachedIds) : options.files?.personalOf(attachedIds))) ?? new Set<string>());
    const answers = messages.filter((m) => m.role === 'agent').map((m) => m.id);
    const proposals = (await options.agentBase?.ofMessages(actor, answers)) ?? new Map<string, Proposal[]>();
    const codeRuns = (await options.code?.runs.statuses(actor.id, answers)) ?? new Map<string, CodeRunStatus>();
    const skills = await options.skills?.shown(actor, answers);
    const lens = await options.personSkills?.lens(actor, chatId, answers);
    const names = messages.some((m) => namedAside(m).length > 0) ? await namesBefore(actor, chatId, messages) : new Map<string, string>();
    const marks = await namedJson(actor, messages.map((m) => (m.role === 'person' && m.authorId === actor.id ? skillsOf(m.parts) : [])));
    return messages.map((m, i) => ({ ...messageJson(m, writing, states, proposals, canSend, retryId, skipId, asks, personal, codeRuns, skills?.get(m.id) ?? [], lens, names, going), ...(marks[i]?.length ? { skills: marks[i] } : {}) }));
  }

  // ---- «Что нового» открытого чата (5.35, Т05.53) ----

  /** Этот миг в чате: место в изменениях и ответы, итог которых ещё не готов. Снимается до чтения базы. */
  function newsAt(chatId: string) {
    const writing = new Set([...runs.values()].filter((run) => run.chatId === chatId && !run.over).map((run) => run.messageId));
    const tick = news.position();
    // Идущий ответ закрыт, пока не сверен: в закрытое он войдёт, когда закончится, и сам придёт новым.
    const print = (view: ClosedView, except: ReadonlySet<string> = new Set()): string =>
      shutPrint([String(view.from), ...(view.archived ? ['archived'] : []), ...[...view.answers].filter(([id]) => !writing.has(id) && !except.has(id)).map(([id, a]) => `${id}${a.absent ? '-' : ''}`).sort()]);
    return { writing, print, mark: (view: ClosedView): string => news.mark(tick, print(view)) };
  }

  /**
   * Долгий запрос открытой страницы. Участнику — изменившиеся сообщения, как в ленте, и кто пишет; владельцу — только «перечитай»: ход
   * своих ответов он получает отдельно. Доступ и закрытое читаются заново на каждом круге, уже после ожидания, поэтому отнятое не отдаётся.
   * Закрытое изменилось с отметки — «перечитай», чем бы ни было вызвано; событие о правах только будит раньше срока.
   */
  async function whatsNew(req: IncomingMessage, res: ServerResponse, actor: ChatActor, rawId: string): Promise<void> {
    if (!newsLimit.take(actor.id)) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(newsLimit.retryAfterSeconds(actor.id)) });
    const mark = parseMark(new URL(req.url ?? '/', 'http://localhost').searchParams.get('after')) ?? badRequest('after');
    const chatId = rawId.toLowerCase();
    let woken: boolean;
    let late = false;
    let resume = (): void => undefined;
    const wake = (): void => {
      woken = true;
      resume();
    };
    let unwatch: (() => void) | null = null;
    const timer = setTimeout(() => {
      late = true;
      wake();
    }, pollWaitMs);
    res.once('close', wake);
    try {
      for (;;) {
        woken = false;
        const over = late;
        const at = newsAt(chatId);
        const since = news.since(chatId, mark);
        const view = await store().closedView(actor, chatId);
        if (view === null) throw new HttpError(404, NOT_FOUND);
        // Новый ответ участник получает здесь же, по правам этого мига. Владельцу он пришёл ходом ответа, ещё открытым, — закрылся, значит, перечитать.
        const reload = since === null || (!view.own && since.reload) || at.print(view, view.own ? undefined : since.ids) !== mark.shut;
        const ids = view.own || since === null ? [] : [...since.ids];
        if (reload || over || ids.length > 0) {
          const page = ids.length === 0 ? [] : ok(await store().readMessages(actor, chatId, { only: ids, limit: CHAT_LIMITS.historyMax })).messages;
          const messages = await outward(actor, chatId, page, view.own, at.writing);
          if (messages.length > 0) await noteOpened(actor, chatId);
          if (res.destroyed) return;
          const writing = view.own ? [] : [...at.writing].filter((id) => view.answers.get(id)?.absent !== true);
          sendJson(res, 200, { mark: at.mark(view), reload, messages, writing });
          return;
        }
        if (unwatch === null) {
          if ((newsOf.get(actor.id) ?? 0) >= CHAT_LIMITS.newsPerPerson || news.watchers(chatId) >= CHAT_LIMITS.newsPerChat) {
            throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': '1' });
          }
          inc(newsOf, actor.id, 1);
          unwatch = news.watch(chatId, wake);
          // Пока читали базу, никто не будил: ждать — только после ещё одной проверки.
          continue;
        }
        if (!woken) await new Promise<void>((resolve) => { resume = resolve; });
        if (res.destroyed) return;
        // Вышел или отключён, пока ждал.
        if ((await signedIn(req)).id !== actor.id) throw new HttpError(401, { error: 'not-signed-in' });
      }
    } finally {
      clearTimeout(timer);
      res.off('close', wake);
      if (unwatch !== null) {
        unwatch();
        inc(newsOf, actor.id, -1);
      }
    }
  }

  async function rightsChanged(ids: readonly string[] | null): Promise<void> {
    const waiting = news.watched();
    if (waiting.length === 0 || !options.store) return;
    if (ids === null) return news.wake(waiting);
    news.wake(ids.map((id) => id.toLowerCase()));
    news.wake(await options.store.relyingOn(ids, waiting));
  }

  function taskStore(): Tasks {
    if (!options.tasks) throw new HttpError(503, { error: 'unavailable' });
    return options.tasks;
  }

  /** Человек правит план (6.45; Т07.27, Т07.31). Правит тот, кто пишет в чат; прочим чат отвечает как несуществующий. */
  async function editTask(req: IncomingMessage, res: ServerResponse, actor: ChatActor, chatId: string, number: number): Promise<void> {
    const body = await readJson(req);
    const version = body['version'];
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return badRequest('version');
    for (const k of Object.keys(body)) if (k !== 'version' && k !== 'changes') badRequest(k);
    if (!mayWrite(actor, ok(await store().getChat(actor, chatId)))) throw new HttpError(404, NOT_FOUND);
    await writable(actor, chatId);
    if (!taskEditLimit.take(actor.id)) throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(taskEditLimit.retryAfterSeconds(actor.id)) });
    const r = await taskStore().edit(actor, chatId, number, version, body['changes']);
    if (r.ok) {
      const id = busyChats.get(chatId);
      const run = id === undefined ? undefined : runs.get(id);
      // Версия прежняя — правка ничего не изменила.
      if (run && r.value.version !== version) {
        editedByPerson(run.tasks, r.task, run.messageId);
        notify(run);
      }
      // Сам агент после правки не продолжает: ждёт следующего сообщения и увидит правку в нём (Т07.48; #320 7987693143).
      sendJson(res, 200, { task: r.value });
      return;
    }
    if (r.error === 'not-found') throw new HttpError(404, NOT_FOUND);
    if (r.error === 'changed') throw new HttpError(409, { error: 'task-changed', task: r.value });
    throw new HttpError(400, { error: 'bad-change', change: r.at, reason: r.reason, field: r.field, ...(r.item === undefined ? {} : { item: r.item }) });
  }

  async function stop(res: ServerResponse, actor: ChatActor, chatId: string): Promise<void> {
    const id = busyChats.get(chatId);
    const run = id !== undefined ? runs.get(id) : undefined;
    if (!run || run.owner.id !== actor.id) {
      // Ничего не идёт (или чужой чат): чужой и несуществующий — 404.
      const chat = ok(await store().getChat(actor, chatId));
      if (chat.ownerId !== actor.id) throw new HttpError(404, NOT_FOUND);
      sendJson(res, 200, { stopped: false, messageId: null });
      return;
    }
    settle(run, 'stopped', null);
    run.abort.abort();
    sendJson(res, 200, { stopped: true, messageId: run.messageId });
  }

  /** Чат, переписку которого человек читает: свой или выданный ему поимённо (5.5, Т11.32); прочие — как несуществующий. */
  async function readableChat(actor: ChatActor, chatId: string): Promise<Chat> {
    if (!(await store().transcriptOpen(actor, [chatId])).has(chatId)) throw new HttpError(404, NOT_FOUND);
    const chat = ok(await store().getChat(actor, chatId));
    if (chat.ownerId !== actor.id) await noteOpened(actor, chatId);
    return chat;
  }

  /** Открыт чужой чат — запись в журнал до ответа. Карточка, лента и её страницы за 15 минут — одно открытие. */
  async function noteOpened(actor: ChatActor, chatId: string): Promise<void> {
    const key = `${actor.id} ${chatId}`;
    const at = now();
    if (at - (openedAt.get(key) ?? -Infinity) < OPENED_ONCE_MS) return;
    await store().recordOpened(actor, chatId);
    for (const [k, t] of openedAt) if (at - t >= OPENED_ONCE_MS) openedAt.delete(k);
    openedAt.set(key, at);
  }

  /** В архивный чат не пишут (6.118); не открыт человеку — решит сам адрес. */
  async function writable(actor: ChatActor, chatId: string): Promise<void> {
    if (await store().isArchived(actor, chatId)) storeFail('archived');
  }

  /** Свой чат (владелец); чужой, даже открытый как вещь, отвечает как несуществующий. */
  async function ownChat(actor: ChatActor, chatId: string): Promise<Chat> {
    const chat = ok(await store().getChat(actor, chatId));
    if (chat.ownerId !== actor.id) throw new HttpError(404, NOT_FOUND);
    return chat;
  }

  /** Выбор модели годится: своё подключение и модель из его списка (вписанная руками — любая); иначе 400 с полем. */
  async function checkChoice(actor: ChatActor, choice: Choice, manual: boolean): Promise<void> {
    const verdict = await models().check(actor, choice.connectionId, choice.model, manual);
    if (verdict === 'unknown-connection') throw new HttpError(400, { error: 'unknown-connection', field: 'connectionId' });
    if (verdict === 'unknown-model') throw new HttpError(400, { error: 'unknown-model', field: 'model' });
    if (verdict === 'no-price') throw new HttpError(400, { error: 'no-price', field: 'model' });
  }

  /**
   * Ответ человека на предложение агента (5.10): только кнопкой, его сессией. Права, срок и круг видящих проверяет шов в
   * момент ответа; 409 и 410 несут карточку такой, какая она сейчас.
   */
  async function answerProposal(req: IncomingMessage, res: ServerResponse, actor: ChatActor, chatId: string, id: string): Promise<void> {
    const { agentBase, copies } = options;
    if (!agentBase || !copies) throw new HttpError(503, { error: 'unavailable' });
    const { answer, categoryIds, visibility } = await readJson(req);
    if (answer !== 'yes' && answer !== 'no') badRequest('answer');
    await writable(actor, chatId);
    const r = await agentBase.answer(actor, chatId, id, { answer, categoryIds: categoryIds ?? undefined, visibility: visibility ?? undefined }, copies);
    if (!r.ok) throw new HttpError(ANSWER_STATUS[r.error], { error: r.error, ...(r.proposal ? { proposal: proposalJson(r.proposal) } : {}) });
    if (r.value.resultId !== null && r.value.resultId !== r.value.thing?.id) options.onCopied?.();
    sendJson(res, 200, { proposal: proposalJson(r.value) });
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<void> {
    if (path === AGENTS_API) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      const s = store();
      if (method === 'POST') {
        const body = await readJson(req, AGENT_BODY_MAX);
        const name = body['name'];
        if (typeof name !== 'string' || name.trim() === '' || name.length > 200) badRequest('name');
        const prompt = promptField(body);
        const choice = choiceOf(body, false);
        if (choice !== null) await checkChoice(actor, choice, manualOf(body));
        if (!agentCreateLimit.take(actor.id)) {
          throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(agentCreateLimit.retryAfterSeconds(actor.id)) });
        }
        const agent = ok(await s.createAgent(actor, { name, ...(prompt !== undefined ? { prompt } : {}), ...(choice ?? {}) }));
        sendJson(res, 201, { agent: agentJson(agent) });
        return;
      }
      const def = await s.defaultAgent(actor);
      const all = await s.listAgents(actor);
      const agents = all.some((a) => a.id === def.id) ? all : [def, ...all];
      const home = await notificationsHome(actor);
      // Агент уведомлений — рядом со списком, не в нём (4.1, договор #245, п. 7).
      const own = home === null ? null : ok(await s.getAgent(actor, home.agentId));
      sendJson(res, 200, { agents: agents.map(agentJson), notifications: home && own ? { agent: agentJson(own), chatId: home.chatId } : null });
      return;
    }

    const ag = AGENT_RE.exec(path);
    if (ag) {
      allow(method, ['GET', 'PATCH']);
      const actor = await signedIn(req);
      const s = store();
      const agentId = ag[1] ?? '';
      if (method === 'GET') {
        const agent = ok(await s.getAgent(actor, agentId));
        // Текст подсказки — только здесь, не в списке; при запертом хранилище — 423.
        const prompt = agent.hasPrompt ? ok(await s.agentPrompt(actor, agentId)) : null;
        sendJson(res, 200, { agent: { ...agentJson(agent), prompt } });
        return;
      }
      const body = await readJson(req, AGENT_BODY_MAX);
      const patch: { name?: string; prompt?: string | null } = {};
      if (body['name'] !== undefined) {
        const name = body['name'];
        if (typeof name !== 'string' || name.trim() === '' || name.length > 200) badRequest('name');
        patch.name = name;
      }
      const prompt = promptField(body);
      if (prompt !== undefined) patch.prompt = prompt;
      sendJson(res, 200, { agent: agentJson(ok(await s.updateAgent(actor, agentId, patch))) });
      return;
    }

    const agm = AGENT_MODEL_RE.exec(path);
    if (agm) {
      allow(method, ['PUT', 'DELETE']);
      const actor = await signedIn(req);
      const s = store();
      const agentId = agm[1] ?? '';
      if (method === 'DELETE') {
        sendJson(res, 200, { agent: agentJson(ok(await s.setAgentModel(actor, agentId, null))) });
        return;
      }
      const body = await readJson(req);
      const choice = choiceOf(body, true) as Choice;
      const manual = manualOf(body);
      // Чужой агент — 404 до обращения к поставщику.
      ok(await s.getAgent(actor, agentId));
      await checkChoice(actor, choice, manual);
      sendJson(res, 200, { agent: agentJson(ok(await s.setAgentModel(actor, agentId, choice))) });
      return;
    }

    if (path === CHATS_API) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      if (method === 'GET') {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const limit = intParam(params, 'limit', 1, 100) ?? 50;
        const cursor = params.get('cursor') ?? undefined;
        if (cursor !== undefined && (cursor === '' || cursor.length > 200)) badRequest('cursor');
        const archived = params.get('archived');
        if (archived !== null && archived !== '1') badRequest('archived');
        const page = ok(await store().listChats(actor, { limit, ...(cursor !== undefined ? { cursor } : {}), ...(archived !== null ? { archived: true } : {}) }));
        // Только свои чаты: чужие, открытые как вещь, здесь не показываются (карточка, п. 7).
        const mine = page.chats.filter((c) => c.ownerId === actor.id);
        const view = await chatView(actor);
        // Чат уведомлений — рядом с первой страницей, не среди рабочих чатов (4.1, договор #245, п. 7).
        const home = cursor === undefined && archived === null ? await notificationsHome(actor) : null;
        const special = home === null ? null : ok(await store().getChat(actor, home.chatId));
        sendJson(res, 200, {
          chats: mine.map(view),
          nextCursor: page.nextCursor,
          titlesLocked: mine.some((c) => c.titleHidden),
          ...(cursor === undefined && archived === null ? { notifications: special ? { chat: view(special) } : null } : {}),
        });
        return;
      }
      const body = await readJson(req);
      const input: { agentId?: string; title?: string; connectionId?: string; model?: string } = {};
      if (body['agentId'] !== undefined && body['agentId'] !== null) {
        if (typeof body['agentId'] !== 'string' || !/^[0-9A-Za-z-]{1,64}$/.test(body['agentId'])) badRequest('agentId');
        input.agentId = body['agentId'];
      }
      if (body['title'] !== undefined && body['title'] !== null) {
        if (typeof body['title'] !== 'string' || body['title'].trim() === '' || body['title'].length > CHAT_LIMITS.titleMax) badRequest('title');
        input.title = body['title'].trim();
      }
      const choice = choiceOf(body, false);
      if (choice !== null) {
        store();
        await checkChoice(actor, choice, manualOf(body));
        input.connectionId = choice.connectionId;
        input.model = choice.model;
      }
      const chat = ok(await store().createChat(actor, input));
      const queued = queuePrevious(actor, chat).finally(() => active.delete(queued));
      active.add(queued);
      sendJson(res, 201, { chat: (await chatView(actor))(chat) });
      return;
    }

    const one = CHAT_RE.exec(path);
    if (one) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      const chat = await readableChat(actor, one[1] ?? '');
      // Причины над полем ввода (6.61, Т07.38) — про того, кто смотрит; кто не пишет сюда, тому нечего и показывать.
      const own = chat.system === null && mayWrite(actor, chat) ? options.personSkills : undefined;
      sendJson(res, 200, { chat: { ...(await chatView(actor))(chat), skillStops: own === undefined ? [] : [...(await lastNamedStops(actor, chat.id)), ...(await own.stops(actor, chat.id))] } });
      return;
    }

    // Свои скиллы в этом чате (6.61, Т10.06, Т07.35, Т07.39): права на настройки чата не нужны, нужен открытый чат.
    const skills = SKILLS_RE.exec(path);
    const skill = SKILL_RE.exec(path);
    if (skills || skill) {
      allow(method, skills ? ['GET'] : ['PUT', 'DELETE']);
      const actor = await signedIn(req);
      const own = options.personSkills;
      if (!own) throw new HttpError(503, { error: 'unavailable' });
      if (skills) {
        const list = await own.inChat(actor, skills[1] ?? '');
        if (list === null) throw new HttpError(404, NOT_FOUND);
        sendJson(res, 200, ownSkillsJson(list));
        return;
      }
      const [chatId, ref, off] = [skill?.[1] ?? '', skill?.[2] ?? '', skill?.[3] !== undefined];
      await writable(actor, chatId);
      if (method === 'PUT') sendOwnSkills(res, await (off ? own.skip(actor, chatId, ref) : own.turnOn(actor, chatId, ref)));
      else sendOwnSkills(res, await (off ? own.restore(actor, chatId, ref) : own.turnOff(actor, chatId, ref)));
      return;
    }

    const mod = MODEL_RE.exec(path);
    if (mod) {
      allow(method, ['PUT', 'DELETE']);
      const actor = await signedIn(req);
      const chatId = mod[1] ?? '';
      if (method === 'DELETE') {
        // Вернуть к умолчанию; повтор — без ошибки и без записи в журнал.
        await ownChat(actor, chatId);
        const reset = ok(await store().setChatModel(actor, chatId, null));
        sendJson(res, 200, { chat: (await chatView(actor))(reset) });
        return;
      }
      const body = await readJson(req);
      const choice = choiceOf(body, true) as Choice;
      const manual = manualOf(body);
      // Чужой чат — 404 до обращения к поставщику. Идущий ответ не мешает: новая модель — со следующего ответа.
      if ((await ownChat(actor, chatId)).archived) storeFail('archived');
      await checkChoice(actor, choice, manual);
      const changed = ok(await store().setChatModel(actor, chatId, choice));
      sendJson(res, 200, { chat: (await chatView(actor))(changed) });
      return;
    }

    // Архив чатов (6.118, Т05.03): убирает и возвращает владелец, для всех сразу.
    const arch = ARCHIVE_RE.exec(path);
    if (arch) {
      allow(method, ['PUT']);
      const actor = await signedIn(req);
      const { archived } = await readJson(req);
      if (typeof archived !== 'boolean') badRequest('archived');
      const done = await store().setArchived(actor, arch[1] ?? '', archived);
      if (!done.ok && done.error === 'forbidden') throw new HttpError(403, { error: 'forbidden' });
      sendJson(res, 200, ok(done));
      return;
    }

    const list = TASKS_RE.exec(path);
    if (list) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      const before = intParam(new URL(req.url ?? '/', 'http://localhost').searchParams, 'before', 1, 999_999_999);
      const chatId = list[1] ?? '';
      const chat = await readableChat(actor, chatId);
      // Число снимается до чтения: план изменился между ними — экран перечитает его лишний раз, но не пропустит.
      const running = mayWrite(actor, chat) ? runningIdOf(chatId) : null;
      const tasksRevision = running === null ? 0 : (runs.get(running)?.tasks.revision ?? 0);
      const r = await taskStore().view(actor, chatId, before);
      if (!r.ok) throw new HttpError(404, NOT_FOUND);
      sendJson(res, 200, { ...r.value, tasksRevision });
      return;
    }

    const single = TASK_RE.exec(path);
    if (single) {
      allow(method, ['GET', 'PATCH']);
      const actor = await signedIn(req);
      const chatId = single[1] ?? '';
      const number = Number(single[2]);
      if (method === 'PATCH') return editTask(req, res, actor, chatId, number);
      await readableChat(actor, chatId);
      const r = await taskStore().viewOne(actor, chatId, number);
      if (!r.ok || r.value === null) throw new HttpError(404, NOT_FOUND);
      sendJson(res, 200, { task: r.value, canEdit: r.canEdit });
      return;
    }

    const rd = READ_RE.exec(path);
    if (rd) {
      allow(method, ['PUT']);
      const actor = await signedIn(req);
      if (!options.notifications) throw new HttpError(503, { error: 'unavailable' });
      takeNotificationsLimit(readLimit, actor.id);
      const messageId = (await readJson(req))['messageId'] ?? undefined;
      if (messageId !== undefined && (typeof messageId !== 'string' || !/^[0-9A-Za-z-]{1,64}$/.test(messageId))) badRequest('messageId');
      const r = await options.notifications.readChat(actor, rd[1] ?? '', messageId);
      if (!r.ok) throw new HttpError(404, NOT_FOUND);
      sendJson(res, 200, { unread: r.value, counters: await options.notifications.counters(actor) });
      return;
    }

    const msgs = MESSAGES_RE.exec(path);
    if (msgs) {
      allow(method, ['GET', 'POST']);
      const actor = await signedIn(req);
      const chatId = msgs[1] ?? '';
      if (method === 'POST') return sendMessage(req, res, actor, chatId);
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const limit = intParam(params, 'limit', 1, 200) ?? 50;
      const before = intParam(params, 'before', 1, Number.MAX_SAFE_INTEGER);
      // Переход из журнала (3.16, договор #229, п. 4): around — окно вокруг сообщения, after — страница новее.
      const after = intParam(params, 'after', 0, Number.MAX_SAFE_INTEGER);
      const around = params.get('around') ?? undefined;
      if ([before, after, around].filter((x) => x !== undefined).length > 1) badRequest('cursor');
      // Чтение переписки — по одному правилу с местом записи журнала (3.16): чужое и несуществующее — 404.
      const chat = await readableChat(actor, chatId);
      const own = mayWrite(actor, chat);
      const writing = own ? new Set<string>() : await beingWritten(chat.id);
      const at = newsAt(chat.id);
      const going = new Set([...runs.values()].filter((run) => run.chatId === chat.id && run.owner.id === actor.id && run.status === 'streaming').map((run) => run.messageId));
      const view = before === undefined ? await store().closedView(actor, chat.id) : null;
      const page = ok(
        await store().readMessages(actor, chatId, {
          limit,
          ...(before !== undefined ? { before } : {}),
          ...(after !== undefined ? { after } : {}),
          ...(around !== undefined ? { around } : {}),
        }),
      );
      // Отметка для «что нового» — там, где переписка показана до конца: закрытое снято раньше чтения ленты, перемена между ними заметна.
      const latest = before === undefined && (page.nextAfter ?? null) === null;
      sendJson(res, 200, {
        waiting: await waitingJson(actor, chatId),
        messages: await outward(actor, chatId, page.messages, own, writing, chat.archived === true, going),
        ...(latest && view !== null ? { mark: at.mark(view) } : {}),
        canSend: own && !chat.archived,
        nextBefore: page.nextBefore,
        ...(page.nextAfter !== undefined ? { nextAfter: page.nextAfter } : {}),
        ...(page.focus !== undefined ? { focus: page.focus } : {}),
      });
      return;
    }

    const nw = NEWS_RE.exec(path);
    if (nw) {
      allow(method, ['GET']);
      return whatsNew(req, res, await signedIn(req), nw[1] ?? '');
    }

    const wSend = WAITING_SEND_RE.exec(path);
    if (wSend) {
      allow(method, ['POST']);
      const actor = await signedIn(req);
      await readJson(req);
      const chat = await ownChat(actor, wSend[1] ?? '');
      if (chat.archived) storeFail('archived');
      if (ok(await store().listWaiting(actor, chat.id)).length === 0) notFound();
      await reserved(actor, chat.id, async (started) => sendJson(res, 202, (await begin(actor, chat, null, null, started)) ?? notFound()));
      return;
    }

    const without = WITHOUT_SKILLS_RE.exec(path);
    if (without) {
      allow(method, ['POST']);
      const actor = await signedIn(req);
      await readJson(req);
      const chat = await ownChat(actor, without[1] ?? '');
      if (!(await isMaster(actor))) notFound();
      if (chat.archived) storeFail('archived');
      await reserved(actor, chat.id, async (started) => sendJson(res, 202, await continueWithoutSkills(actor, chat, without[2] ?? '', started)));
      return;
    }

    const wOne = WAITING_RE.exec(path);
    if (wOne) {
      allow(method, ['DELETE']);
      const actor = await signedIn(req);
      const chatId = wOne[1] ?? '';
      const gone = ok(await store().removeWaiting(actor, chatId, wOne[2] ?? ''));
      waitingChanged(chatId, actor.id);
      sendJson(res, 200, bodyJson(gone, (await namedJson(actor, [skillsOf(gone.parts)]))[0] ?? []));
      return;
    }

    const upd = UPDATES_RE.exec(path);
    if (upd) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      return updates(req, res, actor, upd[1] ?? '', upd[2] ?? '');
    }

    // Код последнего удавшегося запуска и его вывод (6.67, Т16.61). Ответ закрыт, запусков не было, последний не удался — как нет ответа.
    const cr = CODE_RE.exec(path);
    if (cr) {
      allow(method, ['GET']);
      const actor = await signedIn(req);
      const [chatId, messageId] = [cr[1] ?? '', cr[2] ?? ''];
      await readableChat(actor, chatId);
      const m = ok(await store().getMessage(actor, chatId, messageId));
      const run = m.closed ? null : await options.code?.runs.get(actor.id, m.id);
      if (!run) throw new HttpError(404, NOT_FOUND);
      sendJson(res, 200, { code: run.code, output: run.output, outputCut: run.outputCut });
      return;
    }

    const st = STOP_RE.exec(path);
    if (st) {
      allow(method, ['POST']);
      const actor = await signedIn(req);
      // Тело не нужно, но изменяющий запрос принимается только как JSON со своего Origin.
      await readJson(req);
      return stop(res, actor, st[1] ?? '');
    }

    // Раскрыть свой закрытый ответ и закрыть обратно (Т05.15, Т05.47).
    const op = OPEN_RE.exec(path);
    if (op) {
      allow(method, ['POST', 'DELETE']);
      const actor = await signedIn(req);
      const open = method === 'POST';
      const asked = open ? (await readJson(req))['scope'] : (new URL(req.url ?? '', 'http://x').searchParams.get('scope') ?? undefined);
      const scope = OPEN_SCOPES.find((v) => v === (asked ?? 'one')) ?? badRequest('scope');
      const [chatId, messageId] = [op[1] ?? '', op[2] ?? ''];
      // Ответ показан законченным раньше, чем записан (5.33): ждём его запись, иначе шов видит «ещё идёт» — «не найдено». Чужой не ждёт.
      const run = unsaved.get(chatId);
      if (run?.messageId === messageId && run.owner.id === actor.id) await previousSaved(chatId);
      const done = ok(await (open ? store().openAnswer(actor, chatId, messageId, scope) : store().closeAnswer(actor, chatId, messageId, scope)));
      if (done.answers > 0) news.note(chatId.toLowerCase(), [null]);
      return sendJson(res, 200, done);
    }

    const pr = PROPOSAL_RE.exec(path);
    if (pr) {
      allow(method, ['POST']);
      return answerProposal(req, res, await signedIn(req), pr[1] ?? '', pr[2] ?? '');
    }

    // Прочие адреса под /api/chats — как несуществующий чат (после входа).
    await signedIn(req);
    throw new HttpError(404, NOT_FOUND);
  }

  const handler = (async (req, res, path, method) => {
    try {
      await route(req, res, path, method);
    } catch (err) {
      seamThrown(err);
    }
  }) as ChatRoutes;

  handler.summarizePrevious = summarizePrevious;
  handler.answersSaved = answersSaved;
  handler.rightsChanged = rightsChanged;
  handler.answerChanged = (chatId, messageId) => news.note(chatId, [messageId]);
  handler.resumeWaiting = resumeWaiting;
  handler.idle = async () => {
    while (active.size > 0) await Promise.all([...active]);
  };
  return handler;
}

/** Старт сервера: оборванные перезапуском ответы — «ошибка»/interrupted. Не бросает: чат не держит старт. */
export async function interruptLeftovers(store: Pick<Chats, 'interruptStreaming'>): Promise<void> {
  try {
    const n = await store.interruptStreaming();
    if (n > 0) console.error(`чат: ${n} ответ(ов) оборвано перезапуском, отмечены interrupted`);
  } catch {
    console.error('чат: отметка оборванных ответов не прошла');
  }
}
