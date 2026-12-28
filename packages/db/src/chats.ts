// Агенты, чаты и сообщения (карточка 3.1; Т05.03, Т05.05, Т08.22, Т11.04; ADR Р1, Р6, Р7). Схема подтверждена
// тимлидом в #183 (комментарии 7904630049 и 7904637004).
// Агент и чат — вещи (thing): «кто открывает» решает то же условие opens, что у вещей (Т11.03). Личный чат —
// «личное по происхождению»: его открывает только владелец, ни Мастер, ни роль (Т08.22).
// Сообщение хранится в формате Системы, не поставщика: роль, упорядоченные части, кто ответил, расход, состояние.
// Содержимое личного чата (части сообщений и название) шифруется ключом личного владельца (карточка 2.4) и
// открытым текстом в базе не лежит. Хранилище заперто — PersonalClosedError, ключа нет — PersonalAbsentError,
// хранилище не отвечает — KeysUnavailableError (те же ошибки шва, что у 2.4).
import type pg from 'pg';
import { closedToReader, DEFAULT_HIDE, noteAgentSources, shutToOthers, type HideAnswers, type ShutAnswer } from './answer-sources.js';
import { isUuid, type JsonValue, type Journal, type JournalAction, type JournalActor, type FieldChange } from './journal.js';
import { KeysUnavailableError, type PersonalKeys } from './personal-key.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { LIMIT_PERIODS, type LimitPeriod } from './llm-spend.js';
import { OWN_SKILL_STATES, PERSON_SKILL_LIMITS, type SkillStop } from './person-skills.js';
import { advanceRead, NOTIFICATIONS_SYSTEM, UNREAD_SQL, type MessageEvent } from './notifications.js';
import { historyFrom, isMasterSql, MAX_TITLE, opens, readsTranscript } from './things.js';


/** Версия формата содержимого сообщения. Новая часть или поле — новая версия миграцией в два шага (решение этапа 3). */
export const MESSAGE_FORMAT_VERSION = 1;
/**
 * Версия 2 = версия 1 и часть file (карточка 5.2). Пишется только у сообщений с файлом: прочие остаются версией 1, и
 * прежняя версия Системы после отката читает их как раньше.
 */
export const MESSAGE_FORMAT_FILES = 2;
/** Версия 3 = версия 2 и часть skill (карточка 6.78). Пишется только у сообщений с названным скиллом: чат с ними прежняя версия Системы не прочитает. */
export const MESSAGE_FORMAT_SKILLS = 3;

export const MESSAGE_ROLES = ['person', 'agent', 'system', 'tool'] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

/** streaming — ответ ещё идёт; done — завершено; stopped — остановлено человеком; error — ошибка с причиной. */
export const MESSAGE_STATUSES = ['streaming', 'done', 'stopped', 'error'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Причины ошибки ответа — закрытый список (карточка 3.8 может расширить). */
export const MESSAGE_ERROR_REASONS = [
  'provider-unavailable',
  'model-unavailable',
  'rate-limited',
  'bad-key',
  'no-funds',
  // Адрес «совместимого» поставщика ведёт во внутреннюю сеть (карточка 3.6, решение в #194).
  'address-refused',
  // Только предел трат Системы (карточка 3.9); предел запросов поставщика — rate-limited (решение #183, 7904661608).
  'limit-reached',
  'interrupted',
  'other',
] as const;
export type MessageErrorReason = (typeof MESSAGE_ERROR_REASONS)[number];

export const MODEL_PROVIDERS = ['anthropic', 'openai', 'google', 'openai-compatible'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** Пределы шва (не строки ТЗ; названы в #183). */
export const MAX_PART_TEXT = 1024 * 1024;
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_PARTS = 1000;
export const MAX_NAME = 200;
export const MAX_CHAT_TITLE = 300;
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

/** Часть результата инструмента; в версии 1 — только текст. */
export interface ToolResultTextPart {
  readonly type: 'text';
  readonly text: string;
}

export type MessagePart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-call'; readonly id: string; readonly name: string; readonly args: { readonly [key: string]: JsonValue } }
  | { readonly type: 'tool-result'; readonly callId: string; readonly isError: boolean; readonly parts: readonly ToolResultTextPart[] }
  /**
   * Рассуждение модели. opaque — непрозрачные данные одного поставщика (подпись, скрытое рассуждение); адаптер
   * другого поставщика часть пропускает. Есть хотя бы одно из text и opaque.
   */
  | {
      readonly type: 'reasoning';
      readonly text?: string;
      readonly opaque?: { readonly provider: ModelProvider; readonly data: string };
    }
  /** Файл, приложенный человеком (карточка 5.2). Право на файл проверяется при каждом обращении к нему, не здесь. */
  | FilePart
  /** Скилл, названный человеком у сообщения (карточка 6.78). */
  | SkillPart;

/** title — имя, каким человек его видел при отправке. Показывается только автору сообщения; право на скилл проверяется при каждом обращении. */
export interface SkillPart {
  readonly type: 'skill';
  readonly skillId: string;
  readonly title: string;
}

export interface FilePart {
  readonly type: 'file';
  readonly fileId: string;
  readonly name: string;
  readonly mime: string;
  readonly sizeBytes: number;
}

/** Кто ответил (у сообщений агента). */
export interface Responder {
  readonly connectionId: string | null;
  readonly provider: ModelProvider | null;
  readonly model: string | null;
}

/** Расход, как его отдал поставщик. extra — то, что сверх входных и выходных единиц (кеш и т. п.), как есть. */
export interface Usage {
  readonly input: number | null;
  readonly output: number | null;
  readonly extra: { readonly [key: string]: JsonValue } | null;
}

export interface Agent {
  readonly id: string;
  readonly ownerId: string;
  /** Имя; у агента по умолчанию — код DEFAULT_AGENT_NAME (экран показывает его на языке человека). */
  readonly name: string;
  readonly connectionId: string | null;
  readonly model: string | null;
  readonly isDefault: boolean;
  /** Есть ли у агента подсказка (3.14); сам текст — agentPrompt, он зашифрован ключом личного владельца. */
  readonly hasPrompt: boolean;
  /** Системный агент (4.1): уведомления; не меняется и в обычных чатах не участвует. */
  readonly system: 'notifications' | null;
  readonly createdAt: Date;
}

/** Предел подсказки агента, знаков (договор #227 7927789034, п. 1). */
export const MAX_AGENT_PROMPT = 20_000;

/** Создание агента (3.14): имя, необязательные подсказка и модель; via — создан агентом в чате, source — откуда перенесено. */
export interface NewAgent {
  readonly name: unknown;
  readonly prompt?: unknown;
  readonly connectionId?: unknown;
  readonly model?: unknown;
  /** Создан через чат: агент, который вызвал инструмент (журнал: via kind agent). */
  readonly viaAgentId?: string;
  /** Где в переписке попросили (3.16, Т13.05): чат и сообщение агента, в ответе которого вызван инструмент. */
  readonly viaPlace?: { readonly chatId: string; readonly messageId: string };
  /** Агент-источник переноса (журнал: поле source). */
  readonly sourceAgentId?: string;
}

/** Правка агента (3.14): что не передано — не меняется; prompt null или пустой — подсказку снять. */
export interface AgentPatch {
  readonly name?: unknown;
  readonly prompt?: unknown;
}

/** Имя агента по умолчанию — код, а не фраза: язык выбирает экран. */
export const DEFAULT_AGENT_NAME = 'agent';
/** thing.title личного чата: настоящее название зашифровано (chat.titleSealed). */
export const SEALED_CHAT_TITLE = 'chat';

export interface Chat {
  readonly id: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly personal: boolean;
  /** Название; null — не задано или личное закрыто (titleHidden). */
  readonly title: string | null;
  /** true — название есть, но не расшифровано: хранилище заперто или недоступно (только в списке). */
  readonly titleHidden: boolean;
  readonly connectionId: string | null;
  readonly model: string | null;
  readonly createdAt: Date;
  readonly lastMessageAt: Date | null;
  /** Чат агента уведомлений (4.1). */
  readonly system: 'notifications' | null;
  /** Непрочитанное владельца чата, не больше UNREAD_MAX (4.1). */
  readonly unread: number;
  /** С какого сообщения чат открыт остальным (Т05.34); null — с начала. Прежнее автор может открыть и позже. */
  readonly openFrom: number | null;
  /** Какие ответы закрыты остальным (Т05.43); null — чат личный или никогда им не был. */
  readonly hide: HideAnswers | null;
  /** Чат в архиве (6.118, Т05.03): читать можно, писать нельзя — никому. */
  readonly archived?: true;
}

export interface ChatMessage {
  readonly id: string;
  readonly chatId: string;
  readonly seq: number;
  readonly role: MessageRole;
  readonly authorId: string | null;
  readonly status: MessageStatus;
  readonly errorReason: MessageErrorReason | null;
  readonly responder: Responder;
  readonly usage: Usage;
  readonly formatVersion: number;
  readonly parts: MessagePart[];
  /** Событие (4.1): код и данные вместо текста; у обычных сообщений — null. */
  readonly event: MessageEvent | null;
  /** Чем закончился ответ, кроме статуса (3.24); null — сказать нечего (и у всех сообщений до 3.24). */
  readonly outcome: MessageOutcome | null;
  /** Сообщение человека взамен прежнего (6.48, Т07.50): изменены ли текст или файлы; у прочих — null. */
  readonly edited: boolean | null;
  /** Ответ, который агент начал сам, продолжая план (6.59, Т07.49). */
  readonly continued: boolean;
  /** Ответ закрыт тому, кто читает (Т05.33, Т05.39): ни частей, ни модели, ни итога. */
  readonly closed?: true;
  /** Только спросившему (Т05.15, Т05.47): ответ закрыт кому-то из читателей, раскрыт им или по скрытой вещи (раскрыть нельзя). */
  readonly forOthers?: 'closed' | 'opened' | 'hidden';
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Почему законченный ответ неполный (3.24): length — предел длины, filter — фильтр поставщика. */
export const MESSAGE_CUTS = ['length', 'filter'] as const;
export type MessageCut = (typeof MESSAGE_CUTS)[number];

/** Лимит трат на момент отказа (3.24, Т02.38): снимок, позже не пересчитывается. Суммы — целые µUSD. */
export interface MessageLimit {
  readonly scope: 'person' | 'connection';
  /** null — суммы человеку не видны (общий лимит владельца у получателя, 3.10). */
  readonly amount: number | null;
  readonly period: LimitPeriod;
  readonly spent: number | null;
  readonly resetsAt: string;
}

/**
 * Почему модель не получила содержимое файла (5.18, Т16.53, договор #326 7983768417): kind — тип не берёт её поставщик; kind-any — никакой;
 * too-large — больше предела; no-room — не вошёл вместе с другими; no-tools — большой текст, а инструментов чтения у модели нет;
 * unavailable — Система не прочитала файл.
 */
export const FILE_UNREAD_REASONS = ['kind', 'kind-any', 'too-large', 'no-room', 'no-tools', 'unavailable'] as const;
export type FileUnreadReason = (typeof FILE_UNREAD_REASONS)[number];

export interface FileUnread {
  readonly fileId: string;
  readonly reason: FileUnreadReason;
}

/**
 * Что в ответе не выполнено и после переделок (6.44). rule — код правила; у правила скилла (6.8) ещё скилл, его версия и номер
 * признака в ней. Слов признака здесь нет: итог лежит открыто, а название видно не всем, кто читает ответ.
 */
export interface NotAccepted {
  readonly rule: string;
  readonly skillId?: string;
  readonly version?: number;
  readonly sign?: number;
}

/** Итог ответа сверх статуса (3.24): cut — у законченного, limit — у отказа limit-reached, filesNotSent и filesUnread — у любого закончившегося. */
export interface MessageOutcome {
  readonly cut?: MessageCut;
  readonly limit?: MessageLimit;
  /** Файлы, которые поставщик не принял: ответ получен без них (5.4). */
  readonly filesNotSent?: readonly string[];
  /** Файлы сообщения человека, содержимого которых модель не получила (5.18). */
  readonly filesUnread?: readonly FileUnread[];
  /** Сколько раз Система вернула ответ на переделку (6.44, Т07.28, Т07.20). */
  readonly redone?: number;
  /** Что не выполнено: ответ не принят. */
  readonly notAccepted?: readonly NotAccepted[];
  /** Включённые спросившим скиллы, без которых дан ответ (6.61, Т07.38). */
  readonly skillStop?: readonly SkillStop[];
  /** Что Мастер видит вместо остановки (Т07.61): ответ принят, работа идёт дальше. */
  readonly warnings?: readonly NotAccepted[];
  /** Скиллы, без которых Мастер велел продолжить (Т07.42). */
  readonly skillsSkipped?: readonly SkillStop[];
}

export interface NewMessage {
  readonly role: unknown;
  readonly parts: unknown;
  /** По умолчанию done; ответ агента в потоке — streaming. */
  readonly status?: unknown;
  readonly errorReason?: unknown;
  readonly responder?: unknown;
  readonly usage?: unknown;
  /** Итог ответа (3.24), как в правке. */
  readonly outcome?: unknown;
  /** Законченный ответ (done или error) человек видит сразу: «прочитано» — той же транзакцией (4.1). */
  readonly seen?: boolean;
  /** Агент продолжает план сам (6.59); только у ответа агента. */
  readonly continued?: boolean;
}

/** Отправка взамен непринятого (6.48): последний ответ чата, новое сообщение человека и начатый ответ на него. */
export interface Replacement {
  readonly answerId: string;
  readonly edited: boolean;
  readonly person: NewMessage;
  readonly agent: NewMessage;
}

export interface MessageRef {
  readonly id: string;
  readonly seq: number;
}

/** Пределы ждущих сообщений одного человека в одном чате (6.63, предел исполнителя). */
export const WAITING_LIMITS = { count: 10, chars: 100_000 } as const;

/** Сообщение, которое ждёт, пока агент закончит (6.63, Т05.45). Видит его только автор. */
export interface WaitingMessage {
  readonly id: string;
  readonly parts: readonly MessagePart[];
  readonly createdAt: Date;
  /** Почему уйти не вышло; null — уйдёт само. */
  readonly problem: string | null;
  /** Вещь, о которой пишет человек (5.10); удалена — null. */
  readonly aboutId: string | null;
}

/** Правка сообщения, пока оно идёт (поток, «стоп», ошибка). Что не передано — не меняется. */
export interface MessagePatch {
  readonly parts?: unknown;
  readonly status?: unknown;
  readonly errorReason?: unknown;
  readonly responder?: unknown;
  readonly usage?: unknown;
  /** Итог ответа (3.24): cut — только со статусом done, limit — только с причиной limit-reached. */
  readonly outcome?: unknown;
  /** Ответ закончился (done или error) на глазах: «прочитано» — той же транзакцией, иначе список чатов мигнёт непрочитанным (4.1). */
  readonly seen?: boolean;
  /** Идущий запрос к модели и сколько знаков он уже дал (3.36): пишется той же командой, что и сообщение. */
  readonly spend?: { readonly id: string; readonly outputChars: number };
  /**
   * Ответ закончился (done или error) не на глазах: уведомление — той же транзакцией (4.4), иначе остановка сервера между двумя
   * записями оставит непрочитанный ответ без уведомления. С остановленным и идущим не делает ничего.
   */
  readonly notify?: boolean;
}

/**
 * not-found — нет такого или человек не видит (ответ одинаковый: кто не видит, не узнаёт, что есть);
 * system-agent — агент или чат уведомлений (4.1): не меняется, новых чатов с ним нет;
 * forbidden — видит, но писать не может; finished — сообщение уже не «идёт», правка не принимается.
 */
export type ChatError =
  | 'not-found'
  | 'forbidden'
  | 'finished'
  | 'not-last'
  | 'too-many-waiting'
  | 'waiting-changed'
  | 'bad-name'
  | 'bad-title'
  | 'bad-personal'
  | 'bad-agent'
  | 'bad-role'
  | 'bad-parts'
  | 'bad-status'
  | 'bad-reason'
  | 'bad-responder'
  | 'bad-usage'
  | 'bad-outcome'
  | 'bad-cursor'
  | 'too-large'
  | 'bad-model'
  | 'bad-prompt'
  | 'unknown-connection'
  | 'system-agent'
  | 'archived'
  | OpenRefusal;

/** Почему ответ не раскрыть: источник — скрытая вещь (Т05.28); он закрыт и самому спросившему. */
export type OpenRefusal = 'hidden-source' | 'closed-to-you';

/** Раскрыть один ответ или его и следующие, закрытые по той же причине (Т05.47). */
export const OPEN_SCOPES = ['one', 'following'] as const;
export type OpenScope = (typeof OPEN_SCOPES)[number];

/** Выбор модели чата на входе шва (проверяется здесь же). */
export interface ModelChoiceInput {
  readonly connectionId: unknown;
  readonly model: unknown;
}

export type ChatResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ChatError };

export interface MessagePage {
  /** От новых к старым. */
  readonly messages: ChatMessage[];
  /** Курсор следующей (более старой) страницы: передать как before; null — дальше нет. */
  readonly nextBefore: number | null;
  /** Курсор более новой страницы (только для after и around, 3.16): передать как after; null — это последние. */
  readonly nextAfter?: number | null;
  /** Сообщение, вокруг которого окно (around). */
  readonly focus?: string;
}

/** Что в чате закрыто смотрящему (5.35): по перемене открытая страница узнаёт, что ленту пора перечитать. */
export interface ClosedView {
  readonly own: boolean;
  /** С какого сообщения чат ему открыт. */
  readonly from: number;
  /** Закрытые ему ответы; absent — ответа для него нет вовсе (Т05.28). */
  readonly answers: ReadonlyMap<string, { readonly absent: boolean }>;
  /** Чат в архиве (6.118): убрали или вернули — открытая страница перечитывает. */
  readonly archived?: true;
}

export interface ChatPage {
  readonly chats: Chat[];
  readonly nextCursor: string | null;
}

export interface Chats {
  /** Агент по умолчанию человека; при первом обращении создаётся (пишется в журнал). */
  defaultAgent(actor: JournalActor): Promise<Agent>;
  /**
   * Новый агент человека (3.14): подсказка шифруется ключом личного (заперто — ошибки шва 2.4, ничего не пишется),
   * подключение модели — только своё (unknown-connection), via и source — только свои агенты (not-found). Журнал thing.created; через чат — с via агента и source.
   */
  createAgent(actor: JournalActor, input: NewAgent): Promise<ChatResult<Agent>>;
  /** Свои агенты человека; агент уведомлений (4.1) сюда не входит. */
  listAgents(actor: JournalActor): Promise<Agent[]>;
  /** Свой агент; чужой и несуществующий — not-found одинаково. */
  getAgent(actor: JournalActor, agentId: string): Promise<ChatResult<Agent>>;
  /** Текст подсказки своего агента (null — нет); расшифровка ключом личного — при запертом хранилище ошибки шва 2.4. */
  agentPrompt(actor: JournalActor, agentId: string): Promise<ChatResult<string | null>>;
  /** Имя и подсказка своего агента (3.14). Журнал agent.changed: имя before/after, у подсказки только отметка смены. */
  updateAgent(actor: JournalActor, agentId: string, patch: AgentPatch): Promise<ChatResult<Agent>>;
  /** Модель своего агента (3.14), как setChatModel; null — умолчание. Журнал agent.changed. */
  setAgentModel(actor: JournalActor, agentId: string, choice: ModelChoiceInput | null): Promise<ChatResult<Agent>>;
  /** Чат с агентом человека (без agentId — агент по умолчанию); личный по умолчанию. Пишется в журнал без названия личного. */
  createChat(
    actor: JournalActor,
    input?: {
      readonly agentId?: unknown;
      readonly title?: unknown;
      readonly personal?: unknown;
      /** Своя модель чата (карточка 3.7): оба поля или ни одного; подключение — только своё. */
      readonly connectionId?: unknown;
      readonly model?: unknown;
    },
  ): Promise<ChatResult<Chat>>;
  /**
   * Своя модель чата (карточка 3.7, Т02.08): подключение человека и модель; null — вернуть к умолчанию. Менять может
   * только владелец чата (открывший как вещь — forbidden). Подключение чужое или его нет — unknown-connection.
   * Пишется в журнал (chat.model-changed); тот же выбор повторно — без записи.
   */
  setChatModel(actor: JournalActor, chatId: string, choice: ModelChoiceInput | null): Promise<ChatResult<Chat>>;
  /**
   * Убрать чат в архив и вернуть (6.118, Т05.03): только владелец (чужой открытый — forbidden), для всех сразу. Чат уведомлений — system-agent.
   * Начатый ответ допишется, нового не начать: запись отвечает archived. Повтор — успех без записи в журнал.
   */
  setArchived(actor: JournalActor, chatId: string, archived: boolean): Promise<ChatResult<{ readonly archived: boolean }>>;
  /** В архиве ли чат; переписка человеку не открыта или нет такого — false: об этом скажет сам адрес. Название не расшифровывается. */
  isArchived(actor: { readonly id: string; readonly email: string }, chatId: string): Promise<boolean>;
  /** Чаты, которые человек открывает (без чата уведомлений, 4.1), от последнего сообщения к первому. Название личного — если хранилище открыто. */
  listChats(actor: JournalActor, options?: { readonly cursor?: string; readonly limit?: number; readonly archived?: boolean }): Promise<ChatResult<ChatPage>>;
  getChat(actor: JournalActor, chatId: string): Promise<ChatResult<Chat>>;
  /** Добавить сообщение (пишет владелец чата). */
  appendMessage(actor: JournalActor, chatId: string, message: NewMessage): Promise<ChatResult<MessageRef>>;
  /**
   * Заменить последнее сообщение человека и ответ на него новой парой, одной транзакцией (6.48); ответов несколько (6.59) — только последний. Прежние больше не читаются страницами;
   * пересказ, который их захватил, удаляется. answerId — не последний ответ чата — not-last.
   */
  replaceLast(actor: JournalActor, chatId: string, input: Replacement): Promise<ChatResult<{ readonly person: MessageRef; readonly agent: MessageRef }>>;
  /** Принять сообщение ждать (6.63): в чат оно не попадает. Не помещается в WAITING_LIMITS — too-many-waiting. */
  addWaiting(actor: JournalActor, chatId: string, parts: unknown, aboutId?: string | null): Promise<ChatResult<{ readonly id: string; readonly createdAt: Date }>>;
  /** Свои ждущие сообщения в порядке, в котором написаны. */
  listWaiting(actor: JournalActor, chatId: string): Promise<ChatResult<WaitingMessage[]>>;
  /** «Не отправлять»: убрать своё и вернуть содержимое; уже ушло — not-found. */
  removeWaiting(actor: JournalActor, chatId: string, id: string): Promise<ChatResult<WaitingMessage>>;
  /**
   * Ждущие сообщения уходят в чат, за ними новое сообщение человека (если есть) и начатый ответ — одной транзакцией. ids — те, на
   * которые собран ответ: убрали хоть одно — waiting-changed, ничего не записано. person — последнее из ушедших.
   */
  sendWaiting(
    actor: JournalActor,
    chatId: string,
    input: { readonly ids: readonly string[]; readonly person?: NewMessage; readonly agent: NewMessage },
  ): Promise<ChatResult<{ readonly person: MessageRef; readonly agent: MessageRef }>>;
  /** Свои ждущие уйти не смогли: причина — словом, которое покажет экран. */
  setWaitingProblem(actor: JournalActor, chatId: string, problem: string): Promise<void>;
  /** Служебное: чьи сообщения без причины ждут и где; кто раньше написал — первым. Содержимое не читается. */
  waitingPeople(chatId?: string): Promise<{ readonly chatId: string; readonly person: { readonly id: string; readonly email: string } }[]>;
  /** Ответы агента, вместо которых пришло это сообщение человека, от старых к новым. */
  replacedAnswers(actor: { readonly id: string; readonly email: string }, chatId: string, personMessageId: string): Promise<ChatResult<ChatMessage[]>>;
  /** Поправить сообщение, пока оно «идёт»; после завершения — finished. */
  updateMessage(actor: JournalActor, messageId: string, patch: MessagePatch): Promise<ChatResult<ChatMessage>>;
  /** Одно сообщение чата по id; права те же, что у чтения страницы (решение #183, 7904848034). */
  getMessage(actor: JournalActor, chatId: string, messageId: string): Promise<ChatResult<ChatMessage>>;
  /**
   * Служебное, без человека, для старта сервера: все сообщения «идёт» → «ошибка» с причиной interrupted; возвращает
   * их число. Каждый такой ответ — уведомление answer.failed владельцу чата (4.1). Содержимое не читает и не расшифровывает (работает при запертом хранилище), в журнал не пишет.
   */
  interruptStreaming(): Promise<number>;
  /**
   * Открыть свой ответ всем читателям чата («анблюр», Т05.15, Т05.17): только спросивший, а это владелец чата. Запись в журнал — в
   * той же транзакции: не записалось — не открыто. Повтор ничего не меняет. Чужой чат, не ответ агента, ответ ещё пишется — not-found;
   * источник — скрытая вещь — hidden-source (Т05.28); доступ к источнику забрали у самого спросившего — closed-to-you. answers — сколько ответов изменилось; следующие — уже написанные.
   */
  openAnswer(actor: JournalActor, chatId: string, messageId: string, scope: OpenScope): Promise<ChatResult<{ readonly answers: number }>>;
  /** Закрыть раскрытое обратно; following — и всё раскрытое после него. */
  closeAnswer(actor: JournalActor, chatId: string, messageId: string, scope: OpenScope): Promise<ChatResult<{ readonly answers: number }>>;
  /**
   * История страницами от новых к старым: before — seq, раньше которого брать; after — seq, позже которого (страница
   * сразу после него, 3.16); around — id сообщения этого чата, окно вокруг него (3.16, переход из журнала). Сообщения
   * нет в этом чате — not-found, как нет чата. Вместе before, after и around не задаются — bad-cursor. only — только эти сообщения (5.35).
   */
  readMessages(
    actor: JournalActor,
    chatId: string,
    options?: { readonly before?: number; readonly after?: number; readonly around?: string; readonly limit?: number; readonly only?: readonly string[] },
  ): Promise<ChatResult<MessagePage>>;
  /** Что в чате закрыто смотрящему; переписку он не читает — null, как у чата, которого нет. */
  closedView(actor: { readonly id: string; readonly email: string }, chatId: string): Promise<ClosedView | null>;
  /** Какие из чатов among опирались на вещи и чаты ids: им закрытое могло поменяться (5.35). */
  relyingOn(ids: readonly string[], among: readonly string[]): Promise<string[]>;
  /**
   * Каким из чатов человек читает переписку (3.16, договор #229): то же правило, что у адреса сообщений — владелец и
   * тот, кому чат выдан поимённо (5.5, Т11.32). По нему же журнал решает, открыто ли место записи.
   */
  transcriptOpen(actor: { readonly id: string }, chatIds: readonly string[]): Promise<ReadonlySet<string>>;
  /**
   * Человек открыл чужой чат, выданный ему поимённо (5.5): запись в журнал — кто, чей чат, когда; ни названия, ни текста.
   * Свой чат не пишется. Журнал недоступен — исключение: переписку без записи не отдают.
   */
  recordOpened(actor: JournalActor, chatId: string): Promise<void>;
}

/**
 * Правило чтения переписки (3.16) — одно для карточки чата, адреса сообщений и места записи журнала: владелец и тот,
 * кому этот чат выдан поимённо (Т11.27, Т11.32). Роль с категорией, Мастер и прочие читают только чат, который был личным и
 * открыт автором с подтверждением (Т05.27, 5.15). Личный чат не читает никто, кроме владельца, даже если строка доступа
 * откуда-то взялась (Т08.22). Само условие — readsTranscript в things.ts.
 */
export async function openTranscripts(q: pg.Pool | pg.PoolClient, viewerId: string, chatIds: readonly string[]): Promise<ReadonlySet<string>> {
  const ids = chatIds.filter(isUuid);
  if (!isUuid(viewerId) || ids.length === 0) return new Set();
  const r = await q.query<{ id: string }>(
    `SELECT c."id" FROM "chat" c JOIN "thing" t ON t."id" = c."id"
     WHERE c."id" = ANY($1::uuid[]) AND ${readsTranscript('c', 't', '$2::uuid', isMasterSql('$2::uuid'))}`,
    [ids, viewerId],
  );
  return new Set(r.rows.map((x) => x.id));
}

/** Место в переписке: чат или сообщение в нём. */
export interface TranscriptPlace {
  readonly chatId: string;
  readonly messageId: string | null;
}

/** Какие из мест человек откроет: чат он читает, и сообщение не в закрытой прежней части (Т05.34). Ключ — id сообщения, без него — чата. */
export async function openPlaces(q: pg.Pool | pg.PoolClient, viewerId: string, places: readonly TranscriptPlace[]): Promise<ReadonlySet<string>> {
  const chats = await openTranscripts(q, viewerId, places.map((p) => p.chatId));
  const messages = places.flatMap((p) => (p.messageId !== null && chats.has(p.chatId) ? [p.messageId] : []));
  const shut = messages.length === 0 ? [] : (
    await q.query<{ id: string }>(
      `SELECT m."id" FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId" WHERE m."id" = ANY($1::uuid[]) AND m."seq" < ${historyFrom('c', '$2::uuid')}`,
      [messages, viewerId],
    )
  ).rows.map((x) => x.id);
  return new Set(places.filter((p) => chats.has(p.chatId) && !(p.messageId !== null && shut.includes(p.messageId))).map((p) => p.messageId ?? p.chatId));
}

// ---------- Проверка формата ----------

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = <T extends readonly string[]>(list: T, v: unknown): v is T[number] => typeof v === 'string' && (list as readonly string[]).includes(v);

function shortText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length >= 1 && v.length <= max;
}

function isJson(v: unknown, depth = 0): v is JsonValue {
  if (depth > 32) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJson(x, depth + 1));
  if (isObject(v)) return Object.values(v).every((x) => isJson(x, depth + 1));
  return false;
}

function textPart(v: unknown): ToolResultTextPart | null {
  if (!isObject(v) || v['type'] !== 'text' || typeof v['text'] !== 'string' || v['text'].length > MAX_PART_TEXT) return null;
  if (Object.keys(v).some((k) => k !== 'type' && k !== 'text')) return null;
  return { type: 'text', text: v['text'] };
}

function onlyKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(v).every((k) => keys.includes(k));
}

/** Одна часть версии 1 или 2; неизвестный вид или лишнее поле — null. */
function part(v: unknown): MessagePart | null {
  if (!isObject(v)) return null;
  switch (v['type']) {
    case 'text':
      return textPart(v);
    case 'tool-call': {
      if (!onlyKeys(v, ['type', 'id', 'name', 'args'])) return null;
      const { id, name, args } = v;
      if (!shortText(id, MAX_NAME) || !shortText(name, MAX_NAME) || !isObject(args) || !isJson(args)) return null;
      return { type: 'tool-call', id, name, args: args as { [key: string]: JsonValue } };
    }
    case 'tool-result': {
      if (!onlyKeys(v, ['type', 'callId', 'isError', 'parts'])) return null;
      const { callId, isError, parts } = v;
      if (!shortText(callId, MAX_NAME) || typeof isError !== 'boolean' || !Array.isArray(parts) || parts.length > MAX_PARTS) return null;
      const inner = parts.map(textPart);
      if (inner.some((p) => p === null)) return null;
      return { type: 'tool-result', callId, isError, parts: inner as ToolResultTextPart[] };
    }
    case 'reasoning': {
      if (!onlyKeys(v, ['type', 'text', 'opaque'])) return null;
      const { text, opaque } = v;
      if (text !== undefined && (typeof text !== 'string' || text.length > MAX_PART_TEXT)) return null;
      let sealed: { provider: ModelProvider; data: string } | undefined;
      if (opaque !== undefined) {
        if (!isObject(opaque) || !onlyKeys(opaque, ['provider', 'data'])) return null;
        const { provider, data } = opaque;
        if (!has(MODEL_PROVIDERS, provider) || typeof data !== 'string' || data.length > MAX_PART_TEXT) return null;
        sealed = { provider, data };
      }
      if (text === undefined && sealed === undefined) return null;
      return { type: 'reasoning', ...(text !== undefined ? { text } : {}), ...(sealed ? { opaque: sealed } : {}) };
    }
    case 'file': {
      if (!onlyKeys(v, ['type', 'fileId', 'name', 'mime', 'sizeBytes'])) return null;
      const { fileId, name, mime, sizeBytes } = v;
      if (typeof fileId !== 'string' || !isUuid(fileId) || !shortText(name, MAX_TITLE) || !shortText(mime, MAX_NAME)) return null;
      if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) return null;
      return { type: 'file', fileId, name, mime, sizeBytes };
    }
    case 'skill': {
      if (!onlyKeys(v, ['type', 'skillId', 'title'])) return null;
      const { skillId, title } = v;
      return typeof skillId === 'string' && isUuid(skillId) && shortText(title, MAX_TITLE) ? { type: 'skill', skillId, title } : null;
    }
    default:
      return null;
  }
}

/** Версия формата для записи этих частей. */
const versionOf = (parts: readonly MessagePart[]): number => {
  const has = (type: MessagePart['type']): boolean => parts.some((p) => p.type === type);
  return has('skill') ? MESSAGE_FORMAT_SKILLS : has('file') ? MESSAGE_FORMAT_FILES : MESSAGE_FORMAT_VERSION;
};

/** Части сообщения; что-то не так — null. Пустой список допустим (ответ, который ещё не начался). */
export function parseParts(v: unknown): MessagePart[] | null {
  if (!Array.isArray(v) || v.length > MAX_PARTS) return null;
  const out = v.map(part);
  return out.some((p) => p === null) ? null : (out as MessagePart[]);
}

/** Содержимое сообщения в базе: { parts } в формате версии formatVersion. Неизвестная версия — ошибка шва. */
export function decodeContent(version: number, content: unknown): MessagePart[] {
  if (version !== MESSAGE_FORMAT_VERSION && version !== MESSAGE_FORMAT_FILES && version !== MESSAGE_FORMAT_SKILLS) throw new Error(`чат: неизвестная версия формата сообщения ${version}`);
  const parts = isObject(content) ? parseParts(content['parts']) : null;
  if (parts === null) throw new Error(`чат: содержимое сообщения не в формате версии ${version}`);
  return parts;
}

/** Слова сообщения для поиска (5.11): только текст, без рассуждений, инструментов и файлов. */
export function messageText(version: number, content: unknown): string {
  return decodeContent(version, content)
    .flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join('\n');
}

function parseResponder(v: unknown): Responder | null {
  if (v === undefined || v === null) return { connectionId: null, provider: null, model: null };
  if (!isObject(v) || !onlyKeys(v, ['connectionId', 'provider', 'model'])) return null;
  const connectionId = v['connectionId'] ?? null;
  const provider = v['provider'] ?? null;
  const model = v['model'] ?? null;
  if (connectionId !== null && !(typeof connectionId === 'string' && isUuid(connectionId))) return null;
  if (provider !== null && !has(MODEL_PROVIDERS, provider)) return null;
  if (model !== null && !shortText(model, MAX_NAME)) return null;
  return { connectionId: connectionId as string | null, provider: provider as ModelProvider | null, model: model as string | null };
}

function units(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
}

function parseUsage(v: unknown): Usage | null {
  if (v === undefined || v === null) return { input: null, output: null, extra: null };
  if (!isObject(v) || !onlyKeys(v, ['input', 'output', 'extra'])) return null;
  const input = v['input'] ?? null;
  const output = v['output'] ?? null;
  const extra = v['extra'] ?? null;
  if (!units(input) || !units(output)) return null;
  if (extra !== null && !(isObject(extra) && isJson(extra) && JSON.stringify(extra).length <= 16 * 1024)) return null;
  return { input, output, extra: extra as { [key: string]: JsonValue } | null };
}

/** Файлов в filesNotSent и в filesUnread: с запасом к пределу вложений одного запроса. */
const NOT_SENT_MAX = 50;

const whole = (v: unknown, min: number): boolean => Number.isSafeInteger(v) && (v as number) >= min;

/** Версия — только у скилла, признак — только у версии. */
const isNotAccepted = (v: unknown): v is NotAccepted =>
  isObject(v) &&
  onlyKeys(v, ['rule', 'skillId', 'version', 'sign']) &&
  typeof v['rule'] === 'string' &&
  /^[a-z][a-z0-9-]{0,63}$/.test(v['rule']) &&
  (v['skillId'] === undefined ? v['version'] === undefined : typeof v['skillId'] === 'string' && isUuid(v['skillId']) && whole(v['version'], 1)) &&
  (v['sign'] === undefined || (v['version'] !== undefined && whole(v['sign'], 0)));

/** Итог ответа: только известные поля; пустой — null в значении, негодный — undefined. */
function parseOutcome(v: unknown): MessageOutcome | null | undefined {
  if (!isObject(v) || !onlyKeys(v, ['cut', 'limit', 'filesNotSent', 'filesUnread', 'redone', 'notAccepted', 'skillStop', 'warnings', 'skillsSkipped'])) return undefined;
  const { cut, limit, filesNotSent, filesUnread, redone, notAccepted, skillStop, warnings, skillsSkipped } = v;
  if (cut !== undefined && !has(MESSAGE_CUTS, cut)) return undefined;
  if (limit !== undefined && !isLimit(limit)) return undefined;
  if (filesNotSent !== undefined && !(Array.isArray(filesNotSent) && filesNotSent.length >= 1 && filesNotSent.length <= NOT_SENT_MAX && filesNotSent.every((x) => typeof x === 'string' && isUuid(x)))) return undefined;
  if (filesUnread !== undefined && !(Array.isArray(filesUnread) && filesUnread.length >= 1 && filesUnread.length <= NOT_SENT_MAX && filesUnread.every(isFileUnread))) return undefined;
  if (redone !== undefined && !(Number.isSafeInteger(redone) && (redone as number) >= 1 && (redone as number) <= 10)) return undefined;
  if (![notAccepted, warnings].every((x) => x === undefined || (Array.isArray(x) && x.length >= 1 && x.length <= 50 && x.every(isNotAccepted)))) return undefined;
  if (![skillStop, skillsSkipped].every((x) => x === undefined || (Array.isArray(x) && x.length >= 1 && x.length <= skillStopsMax() && x.every(isSkillStop)))) return undefined;
  if ([cut, limit, filesNotSent, filesUnread, redone, notAccepted, skillStop, warnings, skillsSkipped].every((x) => x === undefined)) return null;
  return { ...(cut !== undefined ? { cut } : {}), ...(limit !== undefined ? { limit } : {}), ...(filesNotSent !== undefined ? { filesNotSent: filesNotSent as string[] } : {}), ...(filesUnread !== undefined ? { filesUnread: filesUnread as FileUnread[] } : {}), ...(redone !== undefined ? { redone: redone as number } : {}), ...(notAccepted !== undefined ? { notAccepted: notAccepted as NotAccepted[] } : {}), ...(skillStop !== undefined ? { skillStop: skillStop as SkillStop[] } : {}), ...(warnings !== undefined ? { warnings: warnings as NotAccepted[] } : {}), ...(skillsSkipped !== undefined ? { skillsSkipped: skillsSkipped as SkillStop[] } : {}) };
}

/** Включённые человеком и названные у его сообщений: нового и всех ждавших, на которые этот же ответ (6.63). Функцией: при загрузке модулей по кругу PERSON_SKILL_LIMITS ещё может не быть. */
const skillStopsMax = (): number => PERSON_SKILL_LIMITS.always + PERSON_SKILL_LIMITS.here + PERSON_SKILL_LIMITS.named * (WAITING_LIMITS.count + 1);

const isSkillStop = (v: unknown): v is SkillStop => isObject(v) && onlyKeys(v, ['skillId', 'state', 'source']) && typeof v['skillId'] === 'string' && isUuid(v['skillId']) && has(OWN_SKILL_STATES, v['state']) && v['state'] !== 'on' && v['state'] !== 'off' && has(['named', 'here', 'always'], v['source']);

const isFileUnread = (v: unknown): v is FileUnread => isObject(v) && onlyKeys(v, ['fileId', 'reason']) && typeof v['fileId'] === 'string' && isUuid(v['fileId']) && has(FILE_UNREAD_REASONS, v['reason']);

const isSum = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

function isLimit(v: unknown): v is MessageLimit {
  return (
    isObject(v) &&
    onlyKeys(v, ['scope', 'amount', 'period', 'spent', 'resetsAt']) &&
    has(['person', 'connection'] as const, v['scope']) &&
    has(LIMIT_PERIODS, v['period']) &&
    isSum(v['amount']) &&
    isSum(v['spent']) &&
    typeof v['resetsAt'] === 'string' &&
    !Number.isNaN(Date.parse(v['resetsAt']))
  );
}

/** Подходит ли итог к окончанию ответа. */
const outcomeFits = (o: MessageOutcome | null, role: MessageRole, status: MessageStatus, reason: MessageErrorReason | null): boolean =>
  o === null || (role === 'agent' && status !== 'streaming' && (o.cut === undefined || status === 'done') && (o.limit === undefined || reason === 'limit-reached') && (o.notAccepted === undefined || status === 'done'));

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= max ? t : null;
}

// ---------- Строки базы ----------

interface AgentRow {
  id: string;
  ownerId: string;
  name: string;
  connectionId: string | null;
  model: string | null;
  isDefault: boolean;
  hasPrompt: boolean;
  system: 'notifications' | null;
  createdAt: Date;
}

const AGENT_COLUMNS = `a."id", a."ownerId", t."title" AS "name", a."connectionId", a."model", a."isDefault",
  (a."promptSealed" IS NOT NULL) AS "hasPrompt", a."system", a."createdAt"`;
const toAgent = (r: AgentRow): Agent => ({ ...r });

interface ChatRow {
  id: string;
  ownerId: string;
  agentId: string;
  /** Содержимое и название зашифрованы ключом владельца: чат рождён личным. */
  personal: boolean;
  /** Закрыт от всех, кроме владельца; у открытого с подтверждением (5.15) — false при personal = true. */
  closed: boolean;
  plainTitle: string;
  titleSealed: Buffer | null;
  connectionId: string | null;
  model: string | null;
  createdAt: Date;
  lastMessageAt: Date | null;
  system: boolean;
  unread: number;
  openFrom: string | null;
  hideAnswers: HideAnswers | null;
  archived: boolean;
  /** С какого сообщения читает смотрящий; есть только у чата, найденного для него (lookupChat). */
  readsFrom?: string;
}

const readsFrom = (r: ChatRow): number => {
  if (r.readsFrom === undefined) throw new Error('чат: граница истории для смотрящего не прочитана');
  return Number(r.readsFrom);
};

const CHAT_COLUMNS = `c."id", c."ownerId", c."agentId", c."personal", t."personalOrigin" AS "closed", t."title" AS "plainTitle", c."titleSealed",
  c."connectionId", c."model", c."createdAt", c."lastMessageAt", t."system", c."openFrom", c."hideAnswers", c."archivedAt" IS NOT NULL AS "archived", ${UNREAD_SQL} AS "unread"`;

const hideOf = (r: ChatRow): HideAnswers | null => (r.personal && !r.closed ? (r.hideAnswers ?? DEFAULT_HIDE) : null);

const systemOf = (r: ChatRow): 'notifications' | null => (r.system ? NOTIFICATIONS_SYSTEM : null);

interface MessageRow {
  id: string;
  chatId: string;
  seq: string;
  role: MessageRole;
  authorId: string | null;
  status: MessageStatus;
  errorReason: MessageErrorReason | null;
  connectionId: string | null;
  provider: ModelProvider | null;
  model: string | null;
  inputUnits: string | null;
  outputUnits: string | null;
  usageExtra: { [key: string]: JsonValue } | null;
  formatVersion: number;
  sealed: Buffer | null;
  parts: unknown;
  event: MessageEvent | null;
  outcome: MessageOutcome | null;
  edited: boolean | null;
  continued: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Не заменённое новой отправкой (6.48): остальное ни в ленту, ни в разговор с моделью не идёт. */
const SHOWN = 'm."replacedBy" IS NULL';

const MESSAGE_COLUMNS = `m."id", m."chatId", m."seq", m."role", m."authorId", m."status", m."errorReason", m."connectionId",
  m."provider", m."model", m."inputUnits", m."outputUnits", m."usageExtra", m."formatVersion", m."sealed", m."parts", m."event",
  m."outcome", m."edited", m."continued", m."createdAt", m."updatedAt"`;

function toMessage(r: MessageRow, parts: MessagePart[]): ChatMessage {
  return {
    id: r.id,
    chatId: r.chatId,
    seq: Number(r.seq),
    role: r.role,
    authorId: r.authorId,
    status: r.status,
    errorReason: r.errorReason,
    responder: { connectionId: r.connectionId, provider: r.provider, model: r.model },
    usage: {
      input: r.inputUnits === null ? null : Number(r.inputUnits),
      output: r.outputUnits === null ? null : Number(r.outputUnits),
      extra: r.usageExtra,
    },
    formatVersion: r.formatVersion,
    parts,
    event: r.event,
    outcome: r.outcome,
    edited: r.edited,
    continued: r.continued,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

/** Закрытый ответ: что он здесь был и чей номер занимает. */
function toClosedMessage(r: MessageRow): ChatMessage {
  const nothing = { errorReason: null, connectionId: null, provider: null, model: null, inputUnits: null, outputUnits: null, usageExtra: null, event: null, outcome: null };
  return { ...toMessage({ ...r, ...nothing }, []), closed: true };
}

/** Время сортировки списка чатов строкой с микросекундами в UTC — для курсора. */
const SORT_AT = `coalesce(c."lastMessageAt", c."createdAt")`;
const SORT_AT_TEXT = `to_char(${SORT_AT} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Размер страницы: не число, не конечное или вне 1…MAX_PAGE — по умолчанию или до границы (решение #183, 7906266942). */
export function pageLimit(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEFAULT_PAGE;
  return Math.min(Math.max(Math.trunc(v), 1), MAX_PAGE);
}

/** Подсказка агента на входе: undefined/null/пустая (после пробелов) — нет (null); не строка или длиннее предела — undefined (отказ). */
function promptOf(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > MAX_AGENT_PROMPT) return undefined;
  const t = v.trim();
  return t === '' ? null : t;
}

const isUniqueViolation = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === '23505';

export function createChats(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Chats {
  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  function vault(): PersonalKeys {
    if (!keys) throw new KeysUnavailableError('не подключено');
    return keys;
  }

  async function seal(ownerId: string, value: unknown): Promise<Buffer> {
    return Buffer.from(await vault().encryptPersonal(ownerId, new Uint8Array(Buffer.from(JSON.stringify(value), 'utf8'))));
  }

  async function unsealMany(ownerId: string, items: readonly Buffer[]): Promise<unknown[]> {
    if (items.length === 0) return [];
    const plain = await vault().decryptPersonalMany(ownerId, items.map((b) => new Uint8Array(b)));
    return plain.map((p) => JSON.parse(Buffer.from(p).toString('utf8')) as unknown);
  }

  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Мастер — тот, кого записал установщик (как в things.ts); решает ядро. */
  async function isMaster(q: pg.Pool | pg.PoolClient, personId: string): Promise<boolean> {
    const r = await q.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

  /** Чат, если человек его открывает (правило вещей); иначе null. */
  async function lookupChat(q: pg.Pool | pg.PoolClient, actor: JournalActor, chatId: string, lock = false): Promise<ChatRow | null> {
    if (!isUuid(chatId) || !isUuid(actor.id)) return null;
    const master = await isMaster(q, actor.id);
    const r = await q.query<ChatRow>(
      `SELECT ${CHAT_COLUMNS}, ${historyFrom('c', '$2')} AS "readsFrom" FROM "chat" c JOIN "thing" t ON t."id" = c."id"
       WHERE c."id" = $1 AND ${opens('t', '$2', '$3')}${lock ? ' FOR UPDATE OF c' : ''}`,
      [chatId, actor.id, master],
    );
    return r.rows[0] ?? null;
  }

  async function chatOf(r: ChatRow): Promise<Chat> {
    let title: string | null = r.personal ? null : r.plainTitle;
    if (r.personal && r.titleSealed !== null) {
      const [v] = await unsealMany(r.ownerId, [r.titleSealed]);
      title = typeof v === 'string' ? v : null;
    }
    return {
      id: r.id,
      ownerId: r.ownerId,
      agentId: r.agentId,
      personal: r.closed,
      title,
      titleHidden: false,
      connectionId: r.connectionId,
      model: r.model,
      createdAt: r.createdAt,
      lastMessageAt: r.lastMessageAt,
      system: systemOf(r),
      unread: r.unread,
      openFrom: r.openFrom === null ? null : Number(r.openFrom),
      hide: hideOf(r),
      ...(r.archived ? { archived: true as const } : {}),
    };
  }

  async function insertAgent(
    client: pg.PoolClient,
    actor: JournalActor,
    name: string,
    isDefault: boolean,
    extra: {
      promptSealed?: Buffer | null;
      choice?: { connectionId: string; model: string; provider: ModelProvider } | null;
      viaAgentId?: string;
      viaPlace?: { chatId: string; messageId: string };
      sourceAgentId?: string;
    } = {},
  ): Promise<Agent> {
    const t = await client.query<{ id: string }>(
      `INSERT INTO "thing" ("kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin")
       VALUES ('agent', $1, $2, 'agent', NULL, 'hidden', TRUE) RETURNING "id"`,
      [name, actor.id],
    );
    const id = t.rows[0]?.id;
    if (id === undefined) throw new Error('агент: база не вернула id');
    await client.query('INSERT INTO "agent" ("id", "ownerId", "isDefault", "promptSealed", "connectionId", "model", "sourcesKnown") VALUES ($1, $2, $3, $4, $5, $6, true)', [
      id,
      actor.id,
      isDefault,
      extra.promptSealed ?? null,
      extra.choice?.connectionId ?? null,
      extra.choice?.model ?? null,
    ]);
    // Подсказку написала модель в чате: её опора — опора этого чата (5.16, Т05.33).
    if (extra.promptSealed && extra.viaPlace) await noteAgentSources(client, id, extra.viaPlace.chatId, extra.sourceAgentId);
    // Текста подсказки в журнале нет (личное): только отметка, что она есть.
    const change: Record<string, FieldChange> = { kind: { after: 'agent' }, title: { after: name } };
    if (extra.promptSealed) change['prompt'] = { after: 'set' };
    if (extra.choice) {
      change['connection'] = { after: extra.choice.connectionId };
      change['provider'] = { after: extra.choice.provider };
      change['model'] = { after: extra.choice.model };
    }
    if (extra.sourceAgentId !== undefined) change['source'] = { after: extra.sourceAgentId };
    await journal.record({
      action: 'thing.created',
      person: person(actor),
      object: { type: 'thing', id },
      change,
      // Создан агентом по просьбе в чате (Т05.04): отметка «через чат» — штатное поле via.
      ...(extra.viaAgentId !== undefined ? { via: { kind: 'agent' as const, id: extra.viaAgentId } } : {}),
      // Место в переписке, где попросили (3.16).
      ...(extra.viaPlace !== undefined ? { place: extra.viaPlace } : {}),
    });
    const r = await client.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM "agent" a JOIN "thing" t ON t."id" = a."id" WHERE a."id" = $1`, [id]);
    return toAgent(r.rows[0] as AgentRow);
  }

  /** Свой агент человека (агенты видит только владелец); иначе null. */
  async function ownAgent(q: pg.Pool | pg.PoolClient, actor: JournalActor, agentId: string, lock = false): Promise<AgentRow | null> {
    if (!isUuid(agentId) || !isUuid(actor.id)) return null;
    const r = await q.query<AgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM "agent" a JOIN "thing" t ON t."id" = a."id" WHERE a."id" = $1 AND a."ownerId" = $2${lock ? ' FOR UPDATE OF a' : ''}`,
      [agentId, actor.id],
    );
    return r.rows[0] ?? null;
  }

  async function findDefault(q: pg.Pool | pg.PoolClient, ownerId: string): Promise<Agent | null> {
    const r = await q.query<AgentRow>(
      `SELECT ${AGENT_COLUMNS} FROM "agent" a JOIN "thing" t ON t."id" = a."id" WHERE a."ownerId" = $1 AND a."isDefault"`,
      [ownerId],
    );
    return r.rows[0] ? toAgent(r.rows[0]) : null;
  }

  async function defaultAgent(actor: JournalActor): Promise<Agent> {
    if (!isUuid(actor.id)) throw new Error('агент: неверный человек');
    const existing = await findDefault(pool, actor.id);
    if (existing) return existing;
    try {
      return await inTransaction((client) => insertAgent(client, actor, DEFAULT_AGENT_NAME, true));
    } catch (err) {
      // Два первых обращения разом: второй упирается в уникальный индекс и берёт созданного первым.
      if (!isUniqueViolation(err)) throw err;
      const again = await findDefault(pool, actor.id);
      if (!again) throw err;
      return again;
    }
  }

  /** Законченный ответ, который считается непрочитанным, пока его не увидели; остановленный человек видел сам. */
  const ended = (status: MessageStatus): boolean => status === 'done' || status === 'error';

  /** Проверка сообщения до записи: части, роль, состояние, причина, кто ответил, расход. */
  function checkNew(message: NewMessage):
    | { ok: true; role: MessageRole; parts: MessagePart[]; status: MessageStatus; reason: MessageErrorReason | null; responder: Responder; usage: Usage; outcome: MessageOutcome | null }
    | { ok: false; error: ChatError } {
    if (!has(MESSAGE_ROLES, message.role)) return { ok: false, error: 'bad-role' };
    const parts = parseParts(message.parts);
    if (parts === null) return { ok: false, error: 'bad-parts' };
    const status = message.status === undefined ? 'done' : message.status;
    if (!has(MESSAGE_STATUSES, status)) return { ok: false, error: 'bad-status' };
    const reason = message.errorReason === undefined || message.errorReason === null ? null : message.errorReason;
    if (reason !== null && !has(MESSAGE_ERROR_REASONS, reason)) return { ok: false, error: 'bad-reason' };
    if ((status === 'error') !== (reason !== null)) return { ok: false, error: 'bad-reason' };
    const responder = parseResponder(message.responder);
    if (responder === null) return { ok: false, error: 'bad-responder' };
    const usage = parseUsage(message.usage);
    if (usage === null) return { ok: false, error: 'bad-usage' };
    const outcome = message.outcome === undefined ? null : parseOutcome(message.outcome);
    if (outcome === undefined || !outcomeFits(outcome, message.role, status, reason)) return { ok: false, error: 'bad-outcome' };
    return { ok: true, role: message.role, parts, status, reason, responder, usage, outcome };
  }

  /** Записать сообщение в чат, замок которого уже взят. edited — только у отправленного взамен (6.48). */
  async function insertNew(
    client: pg.PoolClient,
    actor: JournalActor,
    chatId: string,
    message: NewMessage,
    checked: Extract<ReturnType<typeof checkNew>, { ok: true }>,
    body: NonNullable<Awaited<ReturnType<typeof content>>>,
    edited: boolean | null = null,
  ): Promise<MessageRef> {
    const r = await client.query<{ id: string; seq: string }>(
      `INSERT INTO "chat_message" ("chatId", "seq", "role", "authorId", "status", "errorReason", "connectionId", "provider", "model",
         "inputUnits", "outputUnits", "usageExtra", "formatVersion", "sealed", "parts", "outcome", "edited", "continued")
       SELECT $1, coalesce(max("seq"), 0) + 1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16::boolean, $17::boolean
       FROM "chat_message" WHERE "chatId" = $1
       RETURNING "id", "seq"`,
      [
        chatId,
        checked.role,
        checked.role === 'person' ? actor.id : null,
        checked.status,
        checked.reason,
        checked.responder.connectionId,
        checked.responder.provider,
        checked.responder.model,
        checked.usage.input,
        checked.usage.output,
        checked.usage.extra === null ? null : JSON.stringify(checked.usage.extra),
        versionOf(checked.parts),
        body.sealed,
        body.parts,
        checked.outcome === null ? null : JSON.stringify(checked.outcome),
        edited,
        checked.role === 'agent' && message.continued === true,
      ],
    );
    await client.query('UPDATE "chat" SET "lastMessageAt" = now() WHERE "id" = $1', [chatId]);
    const row = r.rows[0];
    if (!row) throw new Error('чат: база не вернула сообщение');
    // Своё сообщение или ответ на глазах — человек в чате: всё до него прочитано (4.1).
    if (checked.role === 'person' || (message.seen === true && ended(checked.status))) await advanceRead(client, chatId, actor.id, Number(row.seq));
    return { id: row.id, seq: Number(row.seq) };
  }

  /** Содержимое для записи: у личного — шифротекст, у неличного — JSON. Больше предела — null. */
  async function content(chat: ChatRow, parts: MessagePart[]): Promise<{ sealed: Buffer | null; parts: string | null } | null> {
    const json = JSON.stringify({ parts });
    if (Buffer.byteLength(json, 'utf8') > MAX_MESSAGE_BYTES) return null;
    if (!chat.personal) return { sealed: null, parts: json };
    const sealed = await seal(chat.ownerId, { parts });
    if (sealed.length > MAX_MESSAGE_BYTES) return null;
    return { sealed, parts: null };
  }

  /** closed — закрытые читающему ответы: они не расшифровываются. */
  async function messagesOf(chat: ChatRow, rows: MessageRow[], closed?: ReadonlyMap<string, ShutAnswer>): Promise<ChatMessage[]> {
    const shut = (r: MessageRow): boolean => closed?.has(r.id) === true;
    const sealedRows = rows.filter((r) => r.sealed !== null && !shut(r));
    const opened = await unsealMany(chat.ownerId, sealedRows.map((r) => r.sealed as Buffer));
    const byId = new Map(sealedRows.map((r, i) => [r.id, opened[i]]));
    return rows.map((r) => shut(r) ? toClosedMessage(r) : toMessage(r, decodeContent(r.formatVersion, r.sealed !== null ? byId.get(r.id) : r.parts)));
  }

  interface WaitingRow {
    id: string;
    formatVersion: number;
    sealed: Buffer | null;
    parts: unknown;
    problem: string | null;
    aboutId: string | null;
    createdAt: Date;
  }

  async function waitingOf(chat: ChatRow, rows: readonly WaitingRow[]): Promise<WaitingMessage[]> {
    const opened = await unsealMany(chat.ownerId, rows.flatMap((r) => (r.sealed === null ? [] : [r.sealed])));
    return rows.map((r) => ({ id: r.id, createdAt: r.createdAt, problem: r.problem, aboutId: r.aboutId, parts: decodeContent(r.formatVersion, r.sealed === null ? r.parts : opened.shift()) }));
  }

  /** Выбор модели на входе: оба поля или ни одного (undefined); иначе — отказ. */
  function checkChoice(input: { readonly connectionId?: unknown; readonly model?: unknown }):
    | { ok: true; choice: { connectionId: string; model: string } | null }
    | { ok: false; error: ChatError } {
    const noConn = input.connectionId === undefined || input.connectionId === null;
    const noModel = input.model === undefined || input.model === null;
    if (noConn && noModel) return { ok: true, choice: null };
    if (noConn || typeof input.connectionId !== 'string' || !isUuid(input.connectionId)) return { ok: false, error: 'unknown-connection' };
    const model = noModel ? null : cleanText(input.model, MAX_NAME);
    if (model === null) return { ok: false, error: 'bad-model' };
    return { ok: true, choice: { connectionId: input.connectionId, model } };
  }

  /** Поставщик своего или выданного человеку подключения (3.10); чужое или нет такого — null. */
  async function ownProvider(q: pg.Pool | pg.PoolClient, ownerId: string, connectionId: string): Promise<ModelProvider | null> {
    const r = await q.query<{ provider: ModelProvider }>(
      `SELECT c."provider" FROM "llm_connection" c WHERE c."id" = $1 AND (c."ownerId" = $2
         OR EXISTS (SELECT 1 FROM "llm_share" s WHERE s."connectionId" = c."id" AND s."granteeId" = $2))`,
      [connectionId, ownerId],
    );
    return r.rows[0]?.provider ?? null;
  }

  /** Раскрыть или закрыть обратно свой ответ. Чужому и о ещё личном чате — как о несуществующем: не говорится и того, что ответ закрыт. */
  function changeOpened(
    actor: JournalActor,
    chatId: string,
    messageId: string,
    change: (client: pg.PoolClient, chat: ChatRow, answer: { id: string; seq: string }) => Promise<OpenRefusal | { action: JournalAction; answers: number }>,
  ): Promise<ChatResult<{ answers: number }>> {
    return inTransaction(async (client): Promise<ChatResult<{ answers: number }>> => {
      const chat = isUuid(messageId) ? await lookupChat(client, actor, chatId, true) : null;
      if (!chat || chat.ownerId !== actor.id || chat.closed) return { ok: false, error: 'not-found' };
      const r = await client.query<{ id: string; seq: string }>(`SELECT m."id", m."seq" FROM "chat_message" m WHERE m."id" = $1 AND m."chatId" = $2 AND m."role" = 'agent' AND m."status" <> 'streaming'`, [messageId, chat.id]);
      const answer = r.rows[0];
      if (!answer) return { ok: false, error: 'not-found' };
      const done = await change(client, chat, answer);
      if (typeof done === 'string') return { ok: false, error: done };
      // Без текста и без источника: журнал читает и Мастер.
      if (done.answers > 0) await journal.record({ action: done.action, person: person(actor), object: { type: 'thing', id: chat.id }, place: { chatId: chat.id, messageId: answer.id }, change: { answers: { after: done.answers } } });
      return { ok: true, value: { answers: done.answers } };
    });
  }

  /** Свой ответ, закрытый кому-то из читателей, или уже раскрытый: пометка спросившему. */
  async function markedForOwner(actor: JournalActor, chat: ChatRow, messages: ChatMessage[]): Promise<ChatMessage[]> {
    if (chat.ownerId !== actor.id || chat.closed) return messages;
    const shut = await shutToOthers(pool, chat.id);
    return messages.map((m) => {
      const a = shut.get(m.id);
      return a === undefined ? m : { ...m, forOthers: a.absent ? 'hidden' : a.opened ? 'opened' : 'closed' };
    });
  }

  return {
    defaultAgent,

    async createAgent(actor, input) {
      const name = cleanText(input.name, MAX_NAME);
      if (name === null) return { ok: false, error: 'bad-name' };
      const prompt = promptOf(input.prompt);
      if (prompt === undefined) return { ok: false, error: 'bad-prompt' };
      const checked = checkChoice(input);
      if (!checked.ok) return checked;
      if (!isUuid(actor.id)) return { ok: false, error: 'not-found' };
      // Шифрование — до транзакции: при запертом хранилище ничего не пишется.
      const promptSealed = prompt === null ? null : await seal(actor.id, prompt);
      return inTransaction(async (client): Promise<ChatResult<Agent>> => {
        // Чьи агенты названы в журнале, решает шов, а не вызывающий (3.24, З11): чужой и несуществующий — одинаково.
        for (const id of [input.viaAgentId, input.sourceAgentId]) {
          if (id !== undefined && !(await ownAgent(client, actor, id))) return { ok: false, error: 'not-found' };
        }
        let choice: { connectionId: string; model: string; provider: ModelProvider } | null = null;
        if (checked.choice !== null) {
          const provider = await ownProvider(client, actor.id, checked.choice.connectionId);
          if (provider === null) return { ok: false, error: 'unknown-connection' };
          choice = { ...checked.choice, provider };
        }
        const agent = await insertAgent(client, actor, name, false, {
          promptSealed,
          choice,
          ...(input.viaAgentId !== undefined ? { viaAgentId: input.viaAgentId } : {}),
          ...(input.viaPlace !== undefined ? { viaPlace: { chatId: input.viaPlace.chatId, messageId: input.viaPlace.messageId } } : {}),
          ...(input.sourceAgentId !== undefined ? { sourceAgentId: input.sourceAgentId } : {}),
        });
        return { ok: true, value: agent };
      });
    },

    async getAgent(actor, agentId) {
      const row = await ownAgent(pool, actor, agentId);
      return row ? { ok: true, value: toAgent(row) } : { ok: false, error: 'not-found' };
    },

    async agentPrompt(actor, agentId) {
      if (!isUuid(agentId) || !isUuid(actor.id)) return { ok: false, error: 'not-found' };
      const r = await pool.query<{ promptSealed: Buffer | null }>('SELECT "promptSealed" FROM "agent" WHERE "id" = $1 AND "ownerId" = $2', [
        agentId,
        actor.id,
      ]);
      const row = r.rows[0];
      if (!row) return { ok: false, error: 'not-found' };
      if (row.promptSealed === null) return { ok: true, value: null };
      const [v] = await unsealMany(actor.id, [row.promptSealed]);
      return { ok: true, value: typeof v === 'string' ? v : null };
    },

    async updateAgent(actor, agentId, patch) {
      const name = patch.name === undefined ? undefined : cleanText(patch.name, MAX_NAME);
      if (name === null) return { ok: false, error: 'bad-name' };
      const prompt = patch.prompt === undefined ? undefined : promptOf(patch.prompt);
      if (patch.prompt !== undefined && prompt === undefined) return { ok: false, error: 'bad-prompt' };
      const known = await ownAgent(pool, actor, agentId);
      if (!known) return { ok: false, error: 'not-found' };
      if (known.system !== null) return { ok: false, error: 'system-agent' };
      const promptSealed = prompt === undefined || prompt === null ? null : await seal(actor.id, prompt);
      return inTransaction(async (client): Promise<ChatResult<Agent>> => {
        const row = await ownAgent(client, actor, agentId, true);
        if (!row) return { ok: false, error: 'not-found' };
        if (row.system !== null) return { ok: false, error: 'system-agent' };
        const change: Record<string, FieldChange> = {};
        if (name !== undefined && name !== row.name) {
          await client.query('UPDATE "thing" SET "title" = $2 WHERE "id" = $1', [row.id, name]);
          change['name'] = { before: row.name, after: name };
        }
        // Подсказка: в журнал только отметка смены, без текста; снять уже пустую — не смена.
        if (prompt !== undefined && !(prompt === null && !row.hasPrompt)) {
          await client.query('UPDATE "agent" SET "promptSealed" = $2 WHERE "id" = $1', [row.id, promptSealed]);
          change['prompt'] = { before: row.hasPrompt ? 'set' : 'none', after: prompt !== null ? 'set' : 'none' };
        }
        if (Object.keys(change).length > 0) {
          await journal.record({ action: 'agent.changed', person: person(actor), object: { type: 'thing', id: row.id }, change });
        }
        const after = await ownAgent(client, actor, agentId);
        return { ok: true, value: toAgent(after as AgentRow) };
      });
    },

    async setAgentModel(actor, agentId, input) {
      const checked = input === null ? { ok: true as const, choice: null } : checkChoice(input);
      if (!checked.ok) return checked;
      const choice = checked.choice;
      if (input !== null && choice === null) return { ok: false, error: 'unknown-connection' };
      return inTransaction(async (client): Promise<ChatResult<Agent>> => {
        const row = await ownAgent(client, actor, agentId, true);
        if (!row) return { ok: false, error: 'not-found' };
        if (row.system !== null) return { ok: false, error: 'system-agent' };
        const provider = choice === null ? null : await ownProvider(client, actor.id, choice.connectionId);
        if (choice !== null && provider === null) return { ok: false, error: 'unknown-connection' };
        const next = { connectionId: choice?.connectionId ?? null, model: choice?.model ?? null };
        if (row.connectionId === next.connectionId && row.model === next.model) return { ok: true, value: toAgent(row) };
        const wasProvider = row.connectionId === null ? null : await ownProvider(client, actor.id, row.connectionId);
        await client.query('UPDATE "agent" SET "connectionId" = $2, "model" = $3 WHERE "id" = $1', [row.id, next.connectionId, next.model]);
        await journal.record({
          action: 'agent.changed',
          person: person(actor),
          object: { type: 'thing', id: row.id },
          change: {
            connection: { before: row.connectionId, after: next.connectionId },
            provider: { before: wasProvider, after: provider },
            model: { before: row.model, after: next.model },
          },
        });
        return { ok: true, value: { ...toAgent(row), connectionId: next.connectionId, model: next.model } };
      });
    },

    async listAgents(actor) {
      if (!isUuid(actor.id)) return [];
      const r = await pool.query<AgentRow>(
        `SELECT ${AGENT_COLUMNS} FROM "agent" a JOIN "thing" t ON t."id" = a."id"
         WHERE a."ownerId" = $1 AND a."system" IS NULL ORDER BY a."isDefault" DESC, a."createdAt", a."id"`,
        [actor.id],
      );
      return r.rows.map(toAgent);
    },

    async createChat(actor, input = {}) {
      if (!isUuid(actor.id)) return { ok: false, error: 'not-found' };
      const personal = input.personal === undefined ? true : input.personal;
      if (typeof personal !== 'boolean') return { ok: false, error: 'bad-personal' };
      let title: string | null = null;
      if (input.title !== undefined && input.title !== null) {
        title = cleanText(input.title, MAX_CHAT_TITLE);
        if (title === null) return { ok: false, error: 'bad-title' };
      }
      // У неличного чата название открыто и лежит в thing.title: без него чат не создаётся.
      if (!personal && title === null) return { ok: false, error: 'bad-title' };
      const checked = checkChoice(input);
      if (!checked.ok) return checked;
      const choice = checked.choice;
      let agentId: string;
      if (input.agentId === undefined || input.agentId === null) {
        agentId = (await defaultAgent(actor)).id;
      } else {
        if (typeof input.agentId !== 'string' || !isUuid(input.agentId)) return { ok: false, error: 'bad-agent' };
        agentId = input.agentId;
      }
      // Шифротекст названия — до транзакции: запертое хранилище не держит соединение базы.
      const titleSealed = personal && title !== null ? await seal(actor.id, title) : null;
      return inTransaction(async (client): Promise<ChatResult<Chat>> => {
        // Агент — только свой (агент действует с правами человека, Т11.04).
        const a = await client.query<{ system: string | null }>('SELECT "system" FROM "agent" WHERE "id" = $1 AND "ownerId" = $2', [agentId, actor.id]);
        if (!a.rows[0]) return { ok: false, error: 'bad-agent' };
        if (a.rows[0].system !== null) return { ok: false, error: 'system-agent' };
        const provider = choice === null ? null : await ownProvider(client, actor.id, choice.connectionId);
        if (choice !== null && provider === null) return { ok: false, error: 'unknown-connection' };
        const t = await client.query<{ id: string }>(
          `INSERT INTO "thing" ("kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin")
           VALUES ('chat', $1, $2, 'chat', NULL, 'hidden', $3) RETURNING "id"`,
          [personal ? SEALED_CHAT_TITLE : title, actor.id, personal],
        );
        const id = t.rows[0]?.id;
        if (id === undefined) throw new Error('чат: база не вернула id');
        await client.query(
          'INSERT INTO "chat" ("id", "ownerId", "agentId", "personal", "titleSealed", "connectionId", "model") VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [id, actor.id, agentId, personal, titleSealed, choice?.connectionId ?? null, choice?.model ?? null],
        );
        // Журнал без содержимого: название личного чата не пишется (Т08.22, решение #183).
        const change: Record<string, FieldChange> = { kind: { after: 'chat' }, visibility: { after: personal ? 'personal' : 'hidden' } };
        if (!personal && title !== null) change['title'] = { after: title };
        // Свой выбор модели при создании — полями этой же записи (решение #204 7913444006, п. 5).
        if (choice !== null) {
          change['connection'] = { after: choice.connectionId };
          change['provider'] = { after: provider };
          change['model'] = { after: choice.model };
        }
        // Место записи — сам чат (3.16).
        await journal.record({ action: 'thing.created', person: person(actor), object: { type: 'thing', id }, change, place: { chatId: id } });
        const row = await client.query<ChatRow>(`SELECT ${CHAT_COLUMNS} FROM "chat" c JOIN "thing" t ON t."id" = c."id" WHERE c."id" = $1`, [id]);
        const r = row.rows[0] as ChatRow;
        return {
          ok: true,
          value: {
            id: r.id,
            ownerId: r.ownerId,
            agentId: r.agentId,
            personal: r.personal,
            title,
            titleHidden: false,
            connectionId: r.connectionId,
            model: r.model,
            createdAt: r.createdAt,
            lastMessageAt: r.lastMessageAt,
            system: systemOf(r),
            unread: r.unread,
            openFrom: null,
            hide: null,
          },
        };
      });
    },

    async listChats(actor, options = {}) {
      if (!isUuid(actor.id)) return { ok: true, value: { chats: [], nextCursor: null } };
      const limit = pageLimit(options.limit);
      const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
      if (options.cursor !== undefined && cursor === null) return { ok: false, error: 'bad-cursor' };
      const master = await isMaster(pool, actor.id);
      const r = await pool.query<ChatRow & { sortAt: string }>(
        `SELECT ${CHAT_COLUMNS}, ${SORT_AT_TEXT} AS "sortAt"
         FROM "chat" c JOIN "thing" t ON t."id" = c."id"
         WHERE ${opens('t', '$1', '$2')} AND NOT t."system" AND (c."archivedAt" IS NOT NULL) = $6
           AND ($3::timestamptz IS NULL OR (${SORT_AT}, c."id") < ($3::timestamptz, $4::uuid))
         ORDER BY ${SORT_AT} DESC, c."id" DESC
         LIMIT $5`,
        [actor.id, master, cursor?.at ?? null, cursor?.id ?? null, limit + 1, options.archived === true],
      );
      const rows = r.rows.slice(0, limit);
      const chats: Chat[] = rows.map((row) => ({
        id: row.id,
        ownerId: row.ownerId,
        agentId: row.agentId,
        personal: row.closed,
        title: row.personal ? null : row.plainTitle,
        titleHidden: false,
        connectionId: row.connectionId,
        model: row.model,
        createdAt: row.createdAt,
        lastMessageAt: row.lastMessageAt,
        system: systemOf(row),
        unread: row.unread,
        openFrom: row.openFrom === null ? null : Number(row.openFrom),
        hide: hideOf(row),
        ...(row.archived ? { archived: true as const } : {}),
      }));
      // Названия личных чатов — одним запросом к хранилищу на владельца; заперто или недоступно — список без них.
      const owners = new Map<string, number[]>();
      rows.forEach((row, i) => {
        if (row.personal && row.titleSealed !== null) owners.set(row.ownerId, [...(owners.get(row.ownerId) ?? []), i]);
      });
      for (const [ownerId, idx] of owners) {
        try {
          const titles = await unsealMany(ownerId, idx.map((i) => rows[i]?.titleSealed as Buffer));
          idx.forEach((i, k) => {
            const v = titles[k];
            chats[i] = { ...(chats[i] as Chat), title: typeof v === 'string' ? v : null };
          });
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (code !== 'PERSONAL_CLOSED' && code !== 'PERSONAL_ABSENT' && code !== 'KEYS_UNAVAILABLE') throw err;
          idx.forEach((i) => {
            chats[i] = { ...(chats[i] as Chat), titleHidden: true };
          });
        }
      }
      const last = r.rows.length > limit ? rows[rows.length - 1] : undefined;
      return { ok: true, value: { chats, nextCursor: last ? encodeCursor(last.sortAt, last.id) : null } };
    },

    async getChat(actor, chatId) {
      const row = await lookupChat(pool, actor, chatId);
      if (!row) return { ok: false, error: 'not-found' };
      return { ok: true, value: await chatOf(row) };
    },

    async setChatModel(actor, chatId, input) {
      const checked = input === null ? { ok: true as const, choice: null } : checkChoice(input);
      if (!checked.ok) return checked;
      const choice = checked.choice;
      if (input !== null && choice === null) return { ok: false, error: 'unknown-connection' };
      // Название личного — до транзакции: при запертом хранилище ничего не меняется (как createChat).
      const before = await lookupChat(pool, actor, chatId);
      if (!before) return { ok: false, error: 'not-found' };
      if (before.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
      if (before.system) return { ok: false, error: 'system-agent' };
      const shown = await chatOf(before);
      return inTransaction(async (client): Promise<ChatResult<Chat>> => {
        const row = await lookupChat(client, actor, chatId, true);
        if (!row) return { ok: false, error: 'not-found' };
        if (row.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
        if (row.archived) return { ok: false, error: 'archived' };
        const provider = choice === null ? null : await ownProvider(client, actor.id, choice.connectionId);
        if (choice !== null && provider === null) return { ok: false, error: 'unknown-connection' };
        const next = { connectionId: choice?.connectionId ?? null, model: choice?.model ?? null };
        const value: Chat = { ...shown, connectionId: next.connectionId, model: next.model };
        // Тот же выбор повторно — без записи и без журнала.
        if (row.connectionId === next.connectionId && row.model === next.model) return { ok: true, value };
        const wasProvider = row.connectionId === null ? null : await ownProvider(client, actor.id, row.connectionId);
        await client.query('UPDATE "chat" SET "connectionId" = $2, "model" = $3 WHERE "id" = $1', [row.id, next.connectionId, next.model]);
        // Без названия чата (ни личного, ни открытого) и без ключа: только подключение, поставщик, модель.
        await journal.record({
          action: 'chat.model-changed',
          person: person(actor),
          object: { type: 'thing', id: row.id },
          place: { chatId: row.id },
          change: {
            connection: { before: row.connectionId, after: next.connectionId },
            provider: { before: wasProvider, after: provider },
            model: { before: row.model, after: next.model },
          },
        });
        return { ok: true, value };
      });
    },

    async setArchived(actor, chatId, archived) {
      return inTransaction(async (client): Promise<ChatResult<{ archived: boolean }>> => {
        const row = await lookupChat(client, actor, chatId, true);
        if (!row) return { ok: false, error: 'not-found' };
        if (row.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
        if (row.system) return { ok: false, error: 'system-agent' };
        // Повтор — без записи и без журнала.
        if (row.archived === archived) return { ok: true, value: { archived } };
        await client.query('UPDATE "chat" SET "archivedAt" = CASE WHEN $2 THEN now() END WHERE "id" = $1', [row.id, archived]);
        // Ждущие получают причину и сами больше не уходят, в том числе после возврата: уйдут со следующим сообщением человека (Т05.45).
        if (archived) await client.query(`UPDATE "chat_waiting" SET "problem" = 'archived' WHERE "chatId" = $1 AND "problem" IS NULL`, [row.id]);
        await journal.record({ action: archived ? 'chat.archived' : 'chat.unarchived', person: person(actor), object: { type: 'thing', id: row.id }, place: { chatId: row.id } });
        return { ok: true, value: { archived } };
      });
    },

    async isArchived(actor, chatId) {
      const row = await lookupChat(pool, actor, chatId);
      return row?.archived === true && (await openTranscripts(pool, actor.id, [row.id])).has(row.id);
    },

    async appendMessage(actor, chatId, message) {
      const checked = checkNew(message);
      if (!checked.ok) return checked;
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      // Писать в чат может его владелец (общие чаты — этап 9).
      if (chat.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
      // Шифрование — до транзакции (запертое хранилище — ошибка до записи, соединение базы не держится).
      const body = await content(chat, checked.parts);
      if (body === null) return { ok: false, error: 'too-large' };
      return inTransaction(async (client): Promise<ChatResult<MessageRef>> => {
        const locked = await lookupChat(client, actor, chatId, true);
        if (!locked || locked.ownerId !== actor.id) return { ok: false, error: 'not-found' };
        // Архив (6.118): нового не начать; ответ на уже записанное сообщение человека — начатый, он допишется.
        if (locked.archived && (checked.role === 'person' || message.continued === true)) return { ok: false, error: 'archived' };
        return { ok: true, value: await insertNew(client, actor, chatId, message, checked, body) };
      });
    },

    async replaceLast(actor, chatId, input) {
      const [person, agent] = [checkNew(input.person), checkNew(input.agent)];
      if (!person.ok) return person;
      if (!agent.ok) return agent;
      if (person.role !== 'person' || agent.role !== 'agent') return { ok: false, error: 'bad-role' };
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      if (chat.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
      const [said, answer] = [await content(chat, person.parts), await content(chat, agent.parts)];
      if (said === null || answer === null) return { ok: false, error: 'too-large' };
      return inTransaction(async (client): Promise<ChatResult<{ person: MessageRef; agent: MessageRef }>> => {
        const locked = await lookupChat(client, actor, chatId, true);
        if (!locked || locked.ownerId !== actor.id) return { ok: false, error: 'not-found' };
        if (locked.archived) return { ok: false, error: 'archived' };
        // Последний ответ чата и сообщение человека, на которое он дан: между ними только ответы агента.
        const tail = await client.query<{ id: string; seq: string; role: string }>(
          `SELECT m."id", m."seq", m."role" FROM "chat_message" m WHERE m."chatId" = $1 AND ${SHOWN}
             AND m."seq" >= coalesce((SELECT max(q."seq") FROM "chat_message" q WHERE q."chatId" = $1 AND q."replacedBy" IS NULL AND q."role" <> 'agent'), 0)
           ORDER BY m."seq" DESC`,
          [chatId],
        );
        const [last, asked] = [tail.rows[0], tail.rows[tail.rows.length - 1]];
        if (!last || last.id !== input.answerId || last.role !== 'agent' || asked?.role !== 'person') return { ok: false, error: 'not-last' };
        // Агент шёл по пунктам сам (6.59): сообщение человека и принятые ответы остаются, заменяется только последний.
        const old = tail.rows.length > 2 ? [last] : tail.rows;
        const from = old[old.length - 1] as { id: string; seq: string };
        const next = await insertNew(client, actor, chatId, input.person, person, said, input.edited);
        // Уже заменённое этим сообщением теперь указывает на новое: от прежнего до нынешнего всегда один шаг.
        await client.query('UPDATE "chat_message" SET "replacedBy" = $1 WHERE "chatId" = $2 AND ("id" = ANY($3::uuid[]) OR "replacedBy" = $4)', [next.id, chatId, old.map((x) => x.id), from.id]);
        await client.query('DELETE FROM "chat_summary" WHERE "chatId" = $1 AND "uptoSeq" >= $2', [chatId, from.seq]);
        // Карточки прежнего ответа человеку больше не видны: неотвеченное предложение (5.10) закрывается, принятое остаётся принятым.
        await client.query(`UPDATE "agent_proposal" SET "expiresAt" = now() WHERE "messageId" = ANY($1::uuid[]) AND "state" = 'open' AND "expiresAt" > now()`, [old.map((x) => x.id)]);
        return { ok: true, value: { person: next, agent: await insertNew(client, actor, chatId, input.agent, agent, answer) } };
      });
    },

    async addWaiting(actor, chatId, input, aboutId = null) {
      const parts = parseParts(input);
      if (parts === null || parts.length === 0) return { ok: false, error: 'bad-parts' };
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      if (chat.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
      const body = await content(chat, parts);
      if (body === null) return { ok: false, error: 'too-large' };
      const chars = parts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 0), 0);
      return inTransaction(async (client): Promise<ChatResult<{ id: string; createdAt: Date }>> => {
        // Замок чата: предел не обойти двумя запросами сразу.
        const locked = await lookupChat(client, actor, chatId, true);
        if (!locked || locked.ownerId !== actor.id) return { ok: false, error: 'not-found' };
        if (locked.archived) return { ok: false, error: 'archived' };
        const have = await client.query<{ n: number; chars: number }>('SELECT count(*)::int AS "n", coalesce(sum("chars"), 0)::int AS "chars" FROM "chat_waiting" WHERE "chatId" = $1 AND "personId" = $2', [chatId, actor.id]);
        const { n = 0, chars: used = 0 } = have.rows[0] ?? {};
        if (n >= WAITING_LIMITS.count || used + chars > WAITING_LIMITS.chars) return { ok: false, error: 'too-many-waiting' };
        const r = await client.query<{ id: string; createdAt: Date }>(
          'INSERT INTO "chat_waiting" ("chatId", "personId", "chars", "formatVersion", "sealed", "parts", "aboutId") VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING "id", "createdAt"',
          [chatId, actor.id, chars, versionOf(parts), body.sealed, body.parts, aboutId],
        );
        return { ok: true, value: r.rows[0] as { id: string; createdAt: Date } };
      });
    },

    async listWaiting(actor, chatId) {
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const r = await pool.query<WaitingRow>('SELECT * FROM "chat_waiting" WHERE "chatId" = $1 AND "personId" = $2 ORDER BY "seq"', [chatId, actor.id]);
      return { ok: true, value: await waitingOf(chat, r.rows) };
    },

    async removeWaiting(actor, chatId, id) {
      const chat = isUuid(id) ? await lookupChat(pool, actor, chatId) : null;
      if (!chat) return { ok: false, error: 'not-found' };
      const mine = '"id" = $1 AND "chatId" = $2 AND "personId" = $3';
      // Прочитать раньше, чем убрать: личное закрыто — сообщение остаётся ждать, а не пропадает.
      const [found] = await waitingOf(chat, (await pool.query<WaitingRow>(`SELECT * FROM "chat_waiting" WHERE ${mine}`, [id, chatId, actor.id])).rows);
      const gone = await pool.query(`DELETE FROM "chat_waiting" WHERE ${mine}`, [id, chatId, actor.id]);
      return found !== undefined && gone.rowCount === 1 ? { ok: true, value: found } : { ok: false, error: 'not-found' };
    },

    async sendWaiting(actor, chatId, input) {
      const person = input.person === undefined ? null : checkNew(input.person);
      const agent = checkNew(input.agent);
      if (person !== null && !person.ok) return person;
      if (!agent.ok) return agent;
      if ((person !== null && person.role !== 'person') || agent.role !== 'agent') return { ok: false, error: 'bad-role' };
      if (input.ids.length === 0 || !input.ids.every(isUuid)) return { ok: false, error: 'waiting-changed' };
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      if (chat.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
      const [said, answer] = [person === null ? null : await content(chat, person.parts), await content(chat, agent.parts)];
      if ((person !== null && said === null) || answer === null) return { ok: false, error: 'too-large' };
      return inTransaction(async (client): Promise<ChatResult<{ person: MessageRef; agent: MessageRef }>> => {
        const locked = await lookupChat(client, actor, chatId, true);
        if (!locked || locked.ownerId !== actor.id) return { ok: false, error: 'not-found' };
        if (locked.archived) return { ok: false, error: 'archived' };
        const ours = '"chatId" = $1 AND "personId" = $2 AND "id" = ANY($3::uuid[])';
        const args = [chatId, actor.id, input.ids];
        const still = await client.query(`SELECT 1 FROM "chat_waiting" WHERE ${ours} FOR UPDATE`, args);
        if (still.rowCount !== input.ids.length) return { ok: false, error: 'waiting-changed' };
        const moved = await client.query<{ id: string; seq: string }>(
          `INSERT INTO "chat_message" ("id", "chatId", "seq", "role", "authorId", "status", "formatVersion", "sealed", "parts")
           SELECT w."id", w."chatId", (SELECT coalesce(max("seq"), 0) FROM "chat_message" WHERE "chatId" = $1) + row_number() OVER (ORDER BY w."seq"), 'person', w."personId", 'done', w."formatVersion", w."sealed", w."parts"
             FROM "chat_waiting" w WHERE ${ours} ORDER BY w."seq" RETURNING "id", "seq"`,
          args,
        );
        await client.query(`DELETE FROM "chat_waiting" WHERE ${ours}`, args);
        const top = moved.rows.reduce((a, b) => (Number(b.seq) > Number(a.seq) ? b : a));
        let last: MessageRef = { id: top.id, seq: Number(top.seq) };
        if (input.person !== undefined && person !== null && said !== null) last = await insertNew(client, actor, chatId, input.person, person, said);
        else await advanceRead(client, chatId, actor.id, last.seq);
        return { ok: true, value: { person: last, agent: await insertNew(client, actor, chatId, input.agent, agent, answer) } };
      });
    },

    async setWaitingProblem(actor, chatId, problem) {
      await pool.query('UPDATE "chat_waiting" SET "problem" = $3 WHERE "chatId" = $1 AND "personId" = $2', [chatId, actor.id, problem]);
    },

    async waitingPeople(chatId) {
      if (chatId !== undefined && !isUuid(chatId)) return [];
      const r = await pool.query<{ chatId: string; id: string; email: string }>(
        `SELECT w."chatId", u."id", u."email" FROM "chat_waiting" w JOIN "user" u ON u."id" = w."personId"
          WHERE w."problem" IS NULL AND ($1::uuid IS NULL OR w."chatId" = $1) GROUP BY w."chatId", u."id", u."email" ORDER BY min(w."seq")`,
        [chatId ?? null],
      );
      return r.rows.map((x) => ({ chatId: x.chatId, person: { id: x.id, email: x.email } }));
    },

    async replacedAnswers(actor, chatId, personMessageId) {
      if (!isUuid(personMessageId)) return { ok: true, value: [] };
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const r = await pool.query<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM "chat_message" m WHERE m."chatId" = $1 AND m."replacedBy" = $2 AND m."role" = 'agent' ORDER BY m."seq"`, [chatId, personMessageId]);
      return { ok: true, value: await messagesOf(chat, r.rows) };
    },

    async updateMessage(actor, messageId, patch) {
      if (!isUuid(messageId)) return { ok: false, error: 'not-found' };
      const found = await pool.query<{ chatId: string }>('SELECT "chatId" FROM "chat_message" WHERE "id" = $1', [messageId]);
      const chatId = found.rows[0]?.chatId;
      if (chatId === undefined) return { ok: false, error: 'not-found' };
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      if (chat.ownerId !== actor.id) return { ok: false, error: 'forbidden' };

      let parts: MessagePart[] | undefined;
      if (patch.parts !== undefined) {
        const p = parseParts(patch.parts);
        if (p === null) return { ok: false, error: 'bad-parts' };
        parts = p;
      }
      let status: MessageStatus | undefined;
      if (patch.status !== undefined) {
        if (!has(MESSAGE_STATUSES, patch.status)) return { ok: false, error: 'bad-status' };
        status = patch.status;
      }
      let reason: MessageErrorReason | null | undefined;
      if (patch.errorReason !== undefined) {
        if (patch.errorReason !== null && !has(MESSAGE_ERROR_REASONS, patch.errorReason)) return { ok: false, error: 'bad-reason' };
        reason = patch.errorReason as MessageErrorReason | null;
      }
      const responder = patch.responder === undefined ? undefined : parseResponder(patch.responder);
      if (responder === null) return { ok: false, error: 'bad-responder' };
      const usage = patch.usage === undefined ? undefined : parseUsage(patch.usage);
      if (usage === null) return { ok: false, error: 'bad-usage' };
      const outcome = patch.outcome === undefined ? null : parseOutcome(patch.outcome);
      if (outcome === undefined) return { ok: false, error: 'bad-outcome' };
      const body = parts === undefined ? undefined : await content(chat, parts);
      if (body === null) return { ok: false, error: 'too-large' };

      const updated = await inTransaction(async (client): Promise<ChatResult<MessageRow>> => {
        const cur = await client.query<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM "chat_message" m WHERE m."id" = $1 FOR UPDATE`, [messageId]);
        const row = cur.rows[0];
        if (!row) return { ok: false, error: 'not-found' };
        // Правится только сообщение, которое ещё «идёт» (решение тимлида в #183, 7904637004).
        if (row.status !== 'streaming') return { ok: false, error: 'finished' };
        const nextStatus = status ?? row.status;
        const nextReason = reason === undefined ? (nextStatus === 'error' ? row.errorReason : null) : reason;
        if ((nextStatus === 'error') !== (nextReason !== null)) return { ok: false, error: 'bad-reason' };
        if (!outcomeFits(outcome, row.role, nextStatus, nextReason)) return { ok: false, error: 'bad-outcome' };
        const r = await client.query<MessageRow>(
          `WITH spend AS (UPDATE "llm_spend_open" SET "outputChars" = $18::bigint, "updatedAt" = now() WHERE "id" = $19::uuid AND "messageId" = $1)
           UPDATE "chat_message" m SET
             "status" = $2, "errorReason" = $3,
             "connectionId" = CASE WHEN $4 THEN $5::uuid ELSE m."connectionId" END,
             "provider" = CASE WHEN $4 THEN $6 ELSE m."provider" END,
             "model" = CASE WHEN $4 THEN $7 ELSE m."model" END,
             "inputUnits" = CASE WHEN $8 THEN $9::bigint ELSE m."inputUnits" END,
             "outputUnits" = CASE WHEN $8 THEN $10::bigint ELSE m."outputUnits" END,
             "usageExtra" = CASE WHEN $8 THEN $11::jsonb ELSE m."usageExtra" END,
             "sealed" = CASE WHEN $12 THEN $13::bytea ELSE m."sealed" END,
             "parts" = CASE WHEN $12 THEN $14::jsonb ELSE m."parts" END,
             "formatVersion" = CASE WHEN $12 THEN $15::smallint ELSE m."formatVersion" END,
             "outcome" = CASE WHEN $16 THEN $17::jsonb ELSE m."outcome" END,
             "updatedAt" = now()
           WHERE m."id" = $1
           RETURNING ${MESSAGE_COLUMNS}`,
          [
            messageId,
            nextStatus,
            nextReason,
            responder !== undefined,
            responder?.connectionId ?? null,
            responder?.provider ?? null,
            responder?.model ?? null,
            usage !== undefined,
            usage?.input ?? null,
            usage?.output ?? null,
            usage?.extra === undefined || usage.extra === null ? null : JSON.stringify(usage.extra),
            body !== undefined,
            body?.sealed ?? null,
            body?.parts ?? null,
            versionOf(parts ?? []),
            patch.outcome !== undefined,
            outcome === null ? null : JSON.stringify(outcome),
            patch.spend?.outputChars ?? null,
            patch.spend?.id ?? null,
          ],
        );
        const saved = r.rows[0] as MessageRow;
        if (patch.seen === true && ended(nextStatus)) await advanceRead(client, chatId, actor.id, Number(saved.seq));
        if (patch.notify === true && saved.role === 'agent' && ended(nextStatus)) {
          await client.query(
            `INSERT INTO "notification" ("recipientId", "kind", "code", "chatId", "messageId") VALUES ($1, 'answer', $2, $3, $4)
             ON CONFLICT ("messageId") DO NOTHING`,
            [actor.id, nextStatus === 'done' ? 'answer.ready' : 'answer.failed', chatId, messageId],
          );
        }
        return { ok: true, value: saved };
      });
      if (!updated.ok) return updated;
      const [message] = await messagesOf(chat, [updated.value]);
      return { ok: true, value: message as ChatMessage };
    },

    async getMessage(actor, chatId, messageId) {
      if (!isUuid(messageId)) return { ok: false, error: 'not-found' };
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const r = await pool.query<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM "chat_message" m WHERE m."id" = $1 AND m."chatId" = $2 AND m."seq" >= $3`, [
        messageId,
        chatId,
        readsFrom(chat),
      ]);
      const row = r.rows[0];
      if (!row) return { ok: false, error: 'not-found' };
      const closed = (await closedToReader(pool, actor.id, [chat.id])).get(chat.id);
      if (closed?.get(row.id)?.absent) return { ok: false, error: 'not-found' };
      const [message] = await markedForOwner(actor, chat, await messagesOf(chat, [row], closed));
      return { ok: true, value: message as ChatMessage };
    },

    async openAnswer(actor, chatId, messageId, scope) {
      return changeOpened(actor, chatId, messageId, async (client, chat, answer) => {
        const shut = await shutToOthers(client, chat.id);
        const target = shut.get(answer.id);
        if (target?.absent) return 'hidden-source';
        // Открыть другим может спросивший, пока права есть у него самого.
        const lost = (await closedToReader(client, actor.id, [chat.id])).get(chat.id);
        if (lost?.has(answer.id)) return 'closed-to-you';
        const same = (a: ShutAnswer): boolean => a.seq > Number(answer.seq) && !a.absent && a.sources.length > 0 && a.sources.every((s) => target?.sources.includes(s));
        const ids = [answer.id, ...(scope === 'following' ? [...shut].filter(([id, a]) => same(a) && lost?.has(id) !== true).map(([id]) => id) : [])];
        const r = await client.query('INSERT INTO "chat_answer_opened" ("messageId") SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING', [ids]);
        return { action: 'chat.answer-opened', answers: r.rowCount ?? 0 };
      });
    },

    async closeAnswer(actor, chatId, messageId, scope) {
      return changeOpened(actor, chatId, messageId, async (client, chat, answer) => {
        const r = await client.query(
          `DELETE FROM "chat_answer_opened" o USING "chat_message" m WHERE m."id" = o."messageId" AND m."chatId" = $1 AND (m."id" = $2 OR ($3 AND m."seq" > $4))`,
          [chat.id, answer.id, scope === 'following', answer.seq],
        );
        return { action: 'chat.answer-closed', answers: r.rowCount ?? 0 };
      });
    },

    async interruptStreaming() {
      const r = await pool.query<{ n: number }>(
        `WITH broken AS (
           UPDATE "chat_message" SET "status" = 'error', "errorReason" = 'interrupted', "updatedAt" = now()
           WHERE "status" = 'streaming' RETURNING "id", "chatId", "role"
         ), told AS (
           INSERT INTO "notification" ("recipientId", "kind", "code", "chatId", "messageId")
           SELECT c."ownerId", 'answer', 'answer.failed', b."chatId", b."id" FROM broken b JOIN "chat" c ON c."id" = b."chatId"
           WHERE b."role" = 'agent' ON CONFLICT ("messageId") DO NOTHING
         )
         SELECT count(*)::int AS "n" FROM broken`,
      );
      return r.rows[0]?.n ?? 0;
    },

    async transcriptOpen(actor, chatIds) {
      return openTranscripts(pool, actor.id, chatIds);
    },

    async recordOpened(actor, chatId) {
      if (!isUuid(chatId)) return;
      const r = await pool.query<{ ownerId: string; email: string }>('SELECT c."ownerId", u."email" FROM "chat" c JOIN "user" u ON u."id" = c."ownerId" WHERE c."id" = $1', [chatId]);
      const chat = r.rows[0];
      if (!chat || chat.ownerId === actor.id) return;
      await journal.record({ action: 'chat.opened', person: person(actor), object: { type: 'thing', id: chatId }, place: { chatId }, change: { owner: { after: chat.email } } });
    },

    async closedView(actor, chatId) {
      if (!(await openTranscripts(pool, actor.id, [chatId])).has(chatId.toLowerCase())) return null;
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return null;
      return { own: chat.ownerId === actor.id, from: readsFrom(chat), answers: (await closedToReader(pool, actor.id, [chat.id])).get(chat.id) ?? new Map<string, ShutAnswer>(), ...(chat.archived ? { archived: true as const } : {}) };
    },

    async relyingOn(ids, among) {
      const [things, chats] = [ids.filter(isUuid), among.filter(isUuid)];
      if (things.length === 0 || chats.length === 0) return [];
      const r = await pool.query<{ id: string }>(
        `SELECT s."chatId" AS "id" FROM "chat_source" s WHERE s."chatId" = ANY($2::uuid[]) AND s."sourceId" = ANY($1::uuid[])
         UNION SELECT m."chatId" FROM "chat_answer_source" a JOIN "chat_message" m ON m."id" = a."messageId" WHERE m."chatId" = ANY($2::uuid[]) AND a."sourceId" = ANY($1::uuid[])`,
        [things, chats],
      );
      return r.rows.map((x) => x.id);
    },

    async readMessages(actor, chatId, options = {}) {
      const limit = pageLimit(options.limit);
      const { before, after, around } = options;
      const only = options.only?.filter(isUuid) ?? null;
      const cursors = [before, after, around].filter((x) => x !== undefined).length;
      if (cursors > 1) return { ok: false, error: 'bad-cursor' };
      if (before !== undefined && !(Number.isSafeInteger(before) && before > 0)) return { ok: false, error: 'bad-cursor' };
      if (after !== undefined && !(Number.isSafeInteger(after) && after >= 0)) return { ok: false, error: 'bad-cursor' };
      if (around !== undefined && !isUuid(around)) return { ok: false, error: 'not-found' };
      const chat = await lookupChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      // Закрытой прежней части для этого человека как будто нет: ни сообщений, ни страниц (Т05.34).
      const first = readsFrom(chat);
      const closed = (await closedToReader(pool, actor.id, [chat.id])).get(chat.id);
      // Ответа по скрытой вещи для читателя нет вовсе (Т05.28).
      const absent = [...(closed ?? [])].filter(([, a]) => a.absent).map(([id]) => id);
      const newer = async (from: number, count: number): Promise<{ rows: MessageRow[]; more: boolean }> => {
        const n = await pool.query<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM "chat_message" m WHERE m."chatId" = $1 AND ${SHOWN} AND m."seq" > $2 AND NOT (m."id" = ANY($4::uuid[])) ORDER BY m."seq" ASC LIMIT $3`,
          [chatId, Math.max(from, first - 1), count + 1, absent],
        );
        return { rows: n.rows.slice(0, count), more: n.rows.length > count };
      };
      const older = async (upto: number, count: number): Promise<{ rows: MessageRow[]; more: boolean }> => {
        const o = await pool.query<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM "chat_message" m WHERE m."chatId" = $1 AND ${SHOWN} AND m."seq" <= $2 AND m."seq" >= $4 AND NOT (m."id" = ANY($5::uuid[])) ORDER BY m."seq" DESC LIMIT $3`,
          [chatId, upto, count + 1, first, absent],
        );
        return { rows: o.rows.slice(0, count), more: o.rows.length > count };
      };
      if (after !== undefined) {
        // Страница сразу после after; отдаётся от новых к старым, как остальные.
        const n = await newer(after, limit);
        const rows = [...n.rows].reverse();
        const top = rows[0];
        const bottom = rows[rows.length - 1];
        return {
          ok: true,
          value: {
            messages: await markedForOwner(actor, chat, await messagesOf(chat, rows, closed)),
            nextBefore: bottom && Number(bottom.seq) > first ? Number(bottom.seq) : null,
            nextAfter: n.more && top ? Number(top.seq) : null,
          },
        };
      }
      if (around !== undefined) {
        // Ссылка на заменённое (6.48) ведёт к сообщению, которое пришло взамен.
        const t = await pool.query<{ id: string; seq: string }>(
          'SELECT m."id", m."seq" FROM "chat_message" m WHERE m."chatId" = $2 AND m."id" = (SELECT coalesce(x."replacedBy", x."id") FROM "chat_message" x WHERE x."id" = $1 AND x."chatId" = $2 AND x."seq" >= $3)',
          [around, chatId, first],
        );
        const target = t.rows[0];
        if (!target || absent.includes(around.toLowerCase()) || absent.includes(target.id)) return { ok: false, error: 'not-found' };
        const seq = Number(target.seq);
        // Окно: половина новее цели, остальное — цель и старше.
        const n = await newer(seq, Math.floor((limit - 1) / 2));
        const o = await older(seq, limit - n.rows.length);
        const rows = [...[...n.rows].reverse(), ...o.rows];
        const top = n.rows[n.rows.length - 1];
        const bottom = o.rows[o.rows.length - 1];
        return {
          ok: true,
          value: {
            messages: await markedForOwner(actor, chat, await messagesOf(chat, rows, closed)),
            nextBefore: o.more && bottom ? Number(bottom.seq) : null,
            nextAfter: n.more ? Number(top?.seq ?? seq) : null,
            focus: target.id,
          },
        };
      }
      const r = await pool.query<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM "chat_message" m
         WHERE m."chatId" = $1 AND ${SHOWN} AND ($2::bigint IS NULL OR m."seq" < $2) AND m."seq" >= $4 AND NOT (m."id" = ANY($5::uuid[])) AND ($6::uuid[] IS NULL OR m."id" = ANY($6::uuid[]))
         ORDER BY m."seq" DESC LIMIT $3`,
        [chatId, before ?? null, limit + 1, first, absent, only],
      );
      const rows = r.rows.slice(0, limit);
      const messages = await markedForOwner(actor, chat, await messagesOf(chat, rows, closed));
      const last = rows[rows.length - 1];
      return { ok: true, value: { messages, nextBefore: r.rows.length > limit && last ? Number(last.seq) : null } };
    },
  };
}
