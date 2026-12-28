// Шов к базе (карточка 1.1). Единственное место в репозитории, где есть клиент PostgreSQL и SQL.
// Наружу — функции, а не соединение: остальной код к базе напрямую не ходит (проверка scripts/check-db-seam.mjs).
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runner } from 'node-pg-migrate';
import { toPoolConfig, type DatabaseConfig } from './config.js';
import { createAuth, type Auth } from './auth.js';
import { isUuid, openJournalStore, type Journal, type JournalOptions, type OpenedJournal } from './journal.js';
import { createRemovals, type Removals } from './removals.js';
import { createPeople, type People } from './people.js';
import { createAppearance, type AppearanceRepository } from './appearance.js';
import { createThings, type Things } from './things.js';
import { createRoles, type Roles } from './roles.js';
import { createAccessRequests, type AccessRequests } from './access-requests.js';
import { createChats, openPlaces, type Chats } from './chats.js';
import { createMemory, type Memory } from './memory.js';
import { createPersonSkills, type PersonSkills } from './person-skills.js';
import { createSkillUse, type SkillUse } from './skill-use.js';
import { createRepository, type Repository } from './repository.js';
import { createAgentMemorySettings, type AgentMemorySettings } from './agent-memory.js';
import { createTasks, type Tasks } from './tasks.js';
import { createNotifications, type Notifications } from './notifications.js';
import { createFiles, listFileIds, type Files } from './files.js';
import { createBase, type Base } from './base.js';
import { createPersonalKeys, type PersonalKeys, type PersonalKeysOptions } from './personal-key.js';
export {
  KEY_TROUBLES,
  NOTIFICATION_KINDS,
  NOTIFICATIONS_ONLY,
  UNREAD_MAX,
  type KeyTrouble,
  type MessageEvent,
  type Notification,
  type NotificationCounters,
  type NotificationKind,
  type NotificationResult,
  type Notifications,
  type NotificationsHome,
  type SignInLimitKind,
} from './notifications.js';
export {
  LLM_PROVIDERS,
  LLM_ROLES,
  MAX_CONNECTION_NAME,
  MAX_MODEL_ID,
  MAX_PROVIDER_KEY,
  MIN_PROVIDER_KEY,
  cleanBaseUrl,
  cleanModelId,
  cleanShareEmail,
  isLlmProvider,
  isProviderKey,
  type LlmConnection,
  type LlmConnectionError,
  type LlmConnections,
  type LlmConnectionSecret,
  type LlmProvider,
  type LlmResult,
  type LlmRole,
  type LlmShare,
  type NewLlmConnection,
  type SharePerson,
  type ShareReport,
  type SpendGate,
  type OpenSpend,
  type SpendInput,
  type SpendLeftover,
  type SpendRecovery,
} from './llm-connections.js';
export {
  LIMIT_PERIODS,
  MAX_LIMIT,
  MAX_PRICE,
  PRICE_FIELDS,
  PRICE_UNIT,
  SPEND_CURRENCY,
  appliedPrice,
  costOf,
  estimateUnits,
  periodOf,
  unitsOf,
  type LimitPeriod,
  type LimitStatus,
  type LlmPrice,
  type LlmPriceError,
  type LlmPriceResult,
  type LlmPrices,
  type PriceField,
  type ProviderUsage,
  type SpendUnits,
} from './llm-spend.js';
import { createLlmPrices, type LlmPrices } from './llm-spend.js';
import { createBackups, type Backups, type PgTools } from './backups.js';
import { createAgentBase, type AgentBase } from './agent-base.js';
import { createCodeRuns, type CodeRuns } from './code-runs.js';
import { createPersonalChats, type PersonalChats } from './personal-chats.js';
import { createPersonalFiles, type PersonalFiles } from './personal-files.js';
import { createThingProperties, type ThingPropertiesStore } from './thing-properties.js';
import { createThingTypes, type ThingTypes } from './types.js';
import { createSkills, type Skills } from './skills.js';
import { createLlmConnections, createSpendRecovery, type LlmConnections, type SpendRecovery } from './llm-connections.js';
import { QUEUE_MIGRATIONS_DIR, createJobQueue, migrateQueue, queueMigrated, type JobQueue, type JobQueueOptions } from './queue.js';

export {
  CATEGORY_PROPOSAL_LIMITS,
  type CategoryProposal,
  type CategoryProposalFailure,
  type CategoryProposalResult,
  type CategoryProposalSource,
  type CategoryProposalState,
  type ChangedCircle,
  type CircleChange,
  type Seen,
  type ThingProperties,
  type ThingPropertiesStore,
} from './thing-properties.js';
export {
  SKILL_LIMITS,
  type NewSkill,
  type Skill,
  type SkillError,
  type SkillFailure,
  type SkillItem,
  type SkillPage,
  type SkillPatch,
  type SkillQuery,
  type SkillResult,
  type SkillVersion,
  type SkillVersionItem,
  type SkillVersionPage,
  type Skills,
} from './skills.js';
export { type Sign, type SkillSign } from './skill-signs.js';
export { type LineChange } from './line-diff.js';
export { isPersonalChatsMemory, PERSONAL_CHATS_MEMORY, type AgentMemorySettings, type PersonalChatsMemory } from './agent-memory.js';
export {
  REPOSITORY_RIGHTS,
  type Repository,
  type RepositoryAccess,
  type RepositoryAccessResult,
  type RepositoryCheck,
  type RepositoryInput,
  type RepositoryRight,
  type RepositoryView,
} from './repository.js';
export { databaseConfigFromEnv, type DatabaseConfig } from './config.js';
export {
  AUTH_BASE_PATH,
  INSTALL_PENDING_TTL_MS,
  LOGIN_PROVIDERS,
  MAX_PASSWORD_LENGTH,
  SOCIAL_CALLBACK,
  SOCIAL_ERROR_CALLBACK,
  MIN_PASSWORD_LENGTH,
  isValidEmail,
  isValidPassword,
  type Auth,
  type CreateMasterResult,
  type LoginProvider,
  type LoginSettings,
  type RedeemResult,
  type SignedInUser,
} from './auth.js';
export {
  DEFAULT_PAGE_SIZE,
  HIDDEN,
  JOURNAL_ACTIONS,
  JOURNAL_APP_ROLE,
  JOURNAL_DATABASE,
  JOURNAL_FORBIDDEN,
  JOURNAL_UNAVAILABLE,
  MAX_PAGE_SIZE,
  JournalForbiddenError,
  JournalUnavailableError,
  isJournalAction,
  isUuid,
  journalOptionsFromEnv,
  sanitizeChange,
  type FieldChange,
  type Journal,
  type JournalAction,
  type JournalActor,
  type JournalEntry,
  type JournalPlace,
  type PlaceAccess,
  type JournalOptions,
  type OpenedJournal,
  type JournalPage,
  type JournalQuery,
  type JournalRecord,
  type JournalViewer,
  type JsonValue,
} from './journal.js';
export {
  MAIL_KEY_SECRET,
  type AcceptInvitationResult,
  type CreateInvitationResult,
  type InvitationLookup,
  type MailSettingsForSend,
  type MailSettingsInput,
  type MailSettingsView,
  type PendingInvitation,
  type People,
  type Person,
} from './people.js';
export { INVITE_TTL_MS, type InviteState } from './invite-token.js';
export { carryLogin, closeLogins, LOGIN_PARTS, LoginEmailTakenError, type CarriedLogin, type ClosedLogins, type LoginPart } from './login-carry.js';
export {
  QUEUE_MIGRATIONS_DIR,
  QUEUE_SCHEMA,
  JobsForbiddenError,
  cronFor,
  listQueueMigrations,
  type JobActor,
  type JobDefinition,
  type JobInfo,
  type JobQueue,
  type JobQueueOptions,
  type JobRun,
  type JobSchedule,
  type JobState,
} from './queue.js';
export {
  BACKUP_KEEP_DAYS,
  BACKUP_KEEP_NEWEST,
  BACKUP_SCHEDULE_UTC,
  BACKUP_SECRET,
  PG_TOOLS,
  BackupsForbiddenError,
  RestoreRefusedError,
  backupTargetChange,
  restoreDatabase,
  checkRestoreTarget,
  type BackupLast,
  type BackupLastOk,
  type PgTools,
  type BackupFilesState,
  type BackupKeysState,
  type BackupResult,
  type BackupTarget,
  type BackupTargetInput,
  type BackupTargetView,
  type Backups,
} from './backups.js';
export { noteRemoval, removalHash, type Removal, type Removals, type RemovalStore } from './removals.js';
export { appearanceChange, type AppearanceRepository, type StoredAppearance } from './appearance.js';
export {
  DEFAULT_VISIBILITY,
  MAX_LIST,
  MAX_TITLE,
  THING_KINDS,
  THING_VISIBILITIES,
  isThingKind,
  isVisibility,
  typeOfKind,
  type NewThing,
  type SystemMarks,
  type Thing,
  type ThingError,
  type ThingFailure,
  type ThingKind,
  type ThingListItem,
  type ThingPatch,
  type ThingResult,
  type ThingTitle,
  type ThingVisibility,
  type Things,
} from './things.js';
export {
  ACCESS_DENIED_PAUSE_HOURS,
  ACCESS_REQUESTS_PER_HOUR,
  ACCESS_REQUEST_STATES,
  isAccessRequestState,
  type AccessRequest,
  type AccessRequestFailure,
  type AccessRequestResult,
  type AccessRequestState,
  type AccessRequests,
  type ClosedThing,
  type PersonRef,
  type ThingGrant,
} from './access-requests.js';
export type { AccessAnswer } from './access-answer.js';
export { UPLOAD_KINDS, isUploadKind, type CategoryVisibility, type Rights, type UploadKind } from './access.js';
export {
  MAX_CATEGORY_NAME,
  type Categories,
  type Category,
  type CategoryError,
  type CategoryPatch,
  type CategoryPerson,
  type CategoryResult,
  type NewCategory,
} from './categories.js';
export { MAX_ROLE_NAME, type BuiltinRole, type PersonRights, type Role, type RoleError, type RoleResult, type RoleRights, type Roles } from './roles.js';
export {
  OPEN_SCOPES,
  type OpenScope,
  DEFAULT_AGENT_NAME,
  MAX_AGENT_PROMPT,
  MAX_PAGE as MAX_CHAT_PAGE,
  MESSAGE_ERROR_REASONS,
  MESSAGE_FORMAT_FILES,
  MESSAGE_FORMAT_SKILLS,
  MESSAGE_FORMAT_VERSION,
  MESSAGE_ROLES,
  MESSAGE_STATUSES,
  MODEL_PROVIDERS,
  SEALED_CHAT_TITLE,
  parseParts,
  type Agent,
  type AgentPatch,
  type NewAgent,
  type Chat,
  type ChatError,
  type ChatMessage,
  type ChatPage,
  type ChatResult,
  type Chats,
  type FilePart,
  type SkillPart,
  type MessageErrorReason,
  type MessagePage,
  type ClosedView,
  type MessagePart,
  type MessagePatch,
  type MessageRef,
  type Replacement,
  WAITING_LIMITS,
  type WaitingMessage,
  type MessageRole,
  FILE_UNREAD_REASONS,
  type FileUnread,
  type FileUnreadReason,
  type MessageCut,
  type MessageLimit,
  type MessageOutcome,
  type NotAccepted,
  type MessageStatus,
  type ModelChoiceInput,
  type ModelProvider,
  type NewMessage,
  type Responder,
  type Usage,
  openTranscripts,
} from './chats.js';
export {
  type AnswerPlace,
  FILE_FORMAT_VERSION,
  FILE_LIMITS,
  FILE_SOURCES,
  FILE_STATES,
  FILE_THREATS,
  ORIGIN_ANSWERS,
  type OriginAnswer,
  SEALED_FILE_NAME,
  cleanFileName,
  type FileAccess,
  type FileError,
  type FileResult,
  type FileSource,
  type FileState,
  type FileText,
  type FileThreat,
  type FileToCheck,
  type Files,
  type StoredFile,
  type UncheckedFile,
  type UploadPlace,
  type UploadTicket,
} from './files.js';
export {
  BASE_LIMITS,
  FILE_TEXT_STATES,
  MESSAGE_TYPE,
  type Base,
  type BaseCard,
  type BaseClosedItem,
  type BaseItem,
  type BaseMessageItem,
  type BasePage,
  type BaseQuery,
  type BaseResult,
  type FileTextState,
  type PersonalScan,
  type TextSource,
} from './base.js';
export { NO_TEXT_REASONS, TEXT_VIEW, type FileTextInfo, type NoTextReason } from './file-text.js';
export { CODE_RUN_STATUSES, type CodeRunBody, type CodeRunEnd, type CodeRuns, type CodeRunStatus, type MadeFile } from './code-runs.js';
export {
  FILE_TYPES,
  SUBTYPE_LANGUAGES,
  SUBTYPE_LIMITS,
  isFileType,
  type FileType,
  type Subtype,
  type SubtypeFailure,
  type SubtypeLanguage,
  type SubtypeResult,
  type ThingTypes,
} from './types.js';
export {
  PROPOSAL_LIMITS,
  type AgentBase,
  type AgentPlace,
  type AgentThing,
  type AnswerError,
  type AnswerResult,
  type Audience,
  type CopyBytes,
  type Proposal,
  type ProposalAnswer,
  type ProposalKind,
  type ProposalState,
  type ProposeError,
  type ProposeResult,
} from './agent-base.js';
export type { CategoryPath } from './circle.js';
export { OPENING_HISTORIES, type OpeningHistory, type OpeningNotice, type PersonalChatFailure, type PersonalChatResult, type PersonalChats } from './personal-chats.js';
export { type FileOpeningNotice, type PersonalFileFailure, type PersonalFileResult, type PersonalFiles } from './personal-files.js';
export {
  MEMORY_FORMAT_VERSION,
  MEMORY_LIMITS,
  parseMemoryRef,
  type ChatSummary,
  type IndexCandidate,
  type Memory,
  type MemoryError,
  type MemoryReader,
  type ReadableFile,
  type ReadableText,
  type MemoryRecord,
  type MemoryRef,
  type MemoryResult,
} from './memory.js';
export { HIDE_ANSWERS, personalFileFrom, type AnswerRequest, type AnswerSource, type Forbidden, type HideAnswers, type SourceVia } from './answer-sources.js';
export { describeRead, isRead, mergeRead, UNSTATED_IS_WHOLE, type FileRead, type ReadNeed } from './task-reading.js';
export { EDITABLE, EditMalformed, editReason, editToChanges, viewTask, type EditReason, type TaskReader, type TaskView } from './task-view.js';
export {
  OWN_SKILL_STATES,
  PERSON_SKILL_LIMITS,
  type OwnSkill,
  type OwnSkills,
  type OwnSkillsResult,
  type OwnSkillSource,
  type OwnSkillState,
  type PersonSkills,
  type ShownStop,
  type SkillLens,
  type SkillMark,
  type SkillStop,
  type SkillStopSource,
  type SkillStopState,
} from './person-skills.js';
export { countWords } from './words.js';
export { SKILL_USE_LIMITS, SKILL_WAYS, type NamedSkill, type NodeSkillUse, type PlacedSkills, type PutSkill, type ShownSkill, type SkillOffer, type SkillTaker, type SkillUse, type SkillWay, type TakenSkill, type TakeSkill } from './skill-use.js';
export { FINISHED_PAGE, TASK_FORMAT_VERSION, type FinishedTasks, type ChatTask, type TaskChange, type TaskChangeResult, type TaskEditResult, type Tasks, type TasksView } from './tasks.js';
export { acceptClosed, applyTaskChanges, closedItem, DEFAULT_DONE_WHEN, doneItems, currentPath, duringAnswer, mayAct, namedTasks, parseTaskRef, samePlan, TASK_LIMITS, TASK_STATUSES, TaskRefused, unreadMaterials, untilAccepted, withRead, writingsOf, bindSkill, skillsAtWork, type PersonField, type TaskField, type TaskRead, type TaskDoc, type TaskItem, type TaskRefusal, type TaskStatus, type TaskWriting, type NodeSkill } from './task-rules.js';
export {
  createPersonalKeys,
  PersonalClosedError,
  PersonalAbsentError,
  KeysUnavailableError,
  PERSONAL_CLOSED,
  PERSONAL_ABSENT,
  KEYS_UNAVAILABLE,
  KEYS_SKIP_REASONS,
  KeysNotEmptyError,
  KeysRestoreFailedError,
  KEYS_RESTORE_ATTEMPTS,
  keysInitialized,
  restoreKeysSnapshot,
  ROLE_ID_SECRET,
  SECRET_ID_SECRET,
  type PersonalKeys,
  type PersonalKeysOptions,
  type PersonalKeyState,
  type KeysSkipReason,
  type KeysSnapshot,
  type KeysRestoreOptions,
  type CreateResult as PersonalKeyCreateResult,
  type OpenResult as PersonalKeyOpenResult,
} from './personal-key.js';

/** Таблица, где node-pg-migrate отмечает применённые миграции. */
const MIGRATIONS_TABLE = 'pgmigrations';

/** Миграции пакета: packages/db/migrations (из dist/ и из src/ — на уровень выше). */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

/**
 * Код ошибки «база недоступна» (нет соединения, база ещё стартует). Только с ним старт сервера повторяет попытку;
 * ошибка самой миграции (SQL, порядок файлов) сразу завершает старт.
 */
export const DB_UNAVAILABLE = 'DB_UNAVAILABLE';

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE']);
// Коды PostgreSQL: 57P03 — база запускается или останавливается; 08xxx — ошибки соединения.
const PG_UNAVAILABLE = /^(?:57P03|08\d{3})$/;
const DRIVER_MESSAGES = /Connection terminated|timeout exceeded when trying to connect|the database system is (?:starting up|shutting down)/i;

/** Ошибка соединения с базой (а не ошибка запроса или миграции). */
export function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && (NETWORK_CODES.has(code) || PG_UNAVAILABLE.test(code))) return true;
  if (err instanceof AggregateError && err.errors.some(isConnectionError)) return true;
  return DRIVER_MESSAGES.test(err.message);
}

function unavailable(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  return Object.assign(new Error(`база недоступна: ${message}`, { cause: err }), { code: DB_UNAVAILABLE });
}

export interface DatabaseOptions {
  /** Папка миграций; по умолчанию миграции пакета. Другая — только для тестов. */
  readonly migrationsDir?: string;
  /**
   * Папка схемы очереди (pg-boss); null — не ставить. По умолчанию — папка пакета, а если задана своя
   * migrationsDir (тесты с частью миграций) — не ставить.
   */
  readonly queueMigrationsDir?: string | null;
  /** Куда писать сообщения; по умолчанию console. */
  readonly log?: (message: string) => void;
  /** pg_dump и pg_restore другой версии; по умолчанию инструменты образа. Другие — только для тестов (карточка 2.16). */
  readonly pgTools?: PgTools;
}

/** Плитки главного экрана человека: порядок идентификаторов плиток (карточка 1.5). */
export interface TileRepository {
  /** Сохранённый порядок или undefined, если человек плитки ещё не менял. */
  get(userId: string): Promise<string[] | undefined>;
  /** Записать порядок целиком. */
  set(userId: string, order: readonly string[]): Promise<void>;
}

/** Язык, выбранный человеком (карточка 1.6). */
export interface UserLanguageRepository {
  get(userId: string): Promise<string | undefined>;
  set(userId: string, language: string): Promise<void>;
  /**
   * Записать язык, только если у человека его ещё нет (карточка 1.14, Т04.32: выбор на входе).
   * Возвращает язык, который теперь действует: записанный или уже сохранённый раньше.
   */
  setIfAbsent(userId: string, language: string): Promise<string>;
}

export interface Database {
  /** Плитки главного экрана (карточка 1.5). */
  readonly tiles: TileRepository;
  /** Язык человека (карточка 1.6). */
  readonly userLanguage: UserLanguageRepository;
  /**
   * Применить новые миграции. Повторный запуск ничего не меняет. Возвращает имена применённых сейчас.
   * Нет соединения с базой — ошибка с code = DB_UNAVAILABLE; ошибка миграции — как есть.
   */
  migrate(): Promise<string[]>;
  /** База отвечает и все миграции из папки применены. Не бросает: при любой ошибке — false. */
  isReady(): Promise<boolean>;
  /**
   * Журнал действий (карточка 2.2): создать базу журнала, если её нет, применить её миграции, открыть под
   * учётной записью приложения (только INSERT и SELECT). Вызывать после migrate(). Не хватает прав — ошибка.
   * Право читать журнал — у Мастера (проверка внутри, Т11.03).
   */
  openJournal(options?: JournalOptions): Promise<OpenedJournal>;
  /** Список стёртого и снятых прав (карточка 7.11): перенос строк из основной базы и чтение для файлов рядом с копиями. */
  openRemovals(journal: OpenedJournal): Removals;
  /** Вход, установщик и запасной код (карточка 1.3); каждое действие пишется в журнал. Вызывать после migrate(). */
  openAuth(journal: Journal): Promise<Auth>;
  /** Люди, приглашения и почтовый сервис (карточка 1.4); приглашения и настройки почты пишутся в журнал (2.2). */
  openPeople(journal: Journal): People;
  /** Язык встречи и оформление установки (карточка 1.6); изменения пишутся в журнал (2.2). */
  openAppearance(journal: Journal): AppearanceRepository;
  /**
   * Вещи, категории и доступ (карточка 2.1); правило «кто открывает» внутри; действия пишутся в журнал (2.2).
   * keys — имена своих личных файлов (5.2): без него они показываются кодом вида.
   */
  openThings(journal: Journal, keys?: PersonalKeys): Things;
  /** Роли и доступ ролей (карточка 5.1): право внутри, действия пишутся в журнал. */
  openRoles(journal: Journal): Roles;
  /** Запрос доступа к вещи, ответ и выданные доступы (карточка 5.5): право внутри, действия — в журнал и уведомления. */
  openAccessRequests(journal: Journal): AccessRequests;
  /**
   * Очередь заданий (карточка 2.3): pg-boss за швом; схема — из migrate(). Постановка, сбой и завершение — в журнал.
   * Список заданий — только Мастеру (проверка внутри).
   */
  openJobs(journal: Journal, options?: JobQueueOptions): JobQueue;
  /**
   * Ключ личного (карточка 2.4): хранилище ключей OpenBao по адресу options.address (SYSTEM_KEYS_ADDR).
   * Шифрование личного — encryptPersonal / decryptPersonal; при закрытом личном — PersonalClosedError.
   */
  openPersonalKeys(journal: Journal, options: PersonalKeysOptions): PersonalKeys;
  /**
   * Резервные копии (карточка 2.5): место копий, итог последней, снятие копии (pg_dump). Журнал в копию не входит.
   * Смена места, удача и неудача копии — в журнал; чтение и смена места — только Мастер (проверка внутри).
   */
  openBackups(journal: Journal): Backups;
  /**
   * Агенты, чаты и сообщения (карточка 3.1): формат Системы, право внутри (личный чат — только владелец, не Мастер),
   * содержимое личного чата шифруется ключом личного (keys; без него личный чат — KeysUnavailableError).
   */
  openChats(journal: Journal, keys?: PersonalKeys): Chats;
  /** Память чата (3.13): пересказы, кандидаты индекса, записи для инструмента. */
  openMemory(journal: Journal, keys?: PersonalKeys): Memory;
  /** Узлы задач в чатах (карточка 6.43); keys — содержимое у личных чатов. */
  openTasks(journal: Journal, keys?: PersonalKeys): Tasks;
  /** Скиллы в ответах агента (карточка 6.51): что предложить, отдать текст и записать, показать под ответом. */
  openSkillUse(journal: Journal): SkillUse;
  /** Отметки «всегда» и снятые человеком скиллы (карточка 6.61). */
  openPersonSkills(journal: Journal): PersonSkills;
  /** Личная настройка памяти агента (карточка 5.37). */
  openAgentMemorySettings(journal: Journal): AgentMemorySettings;
  /** Подключение репозитория Системы (карточка 7.1): только Мастер. */
  openRepository(journal: Journal): Repository;
  /** Уведомления и непрочитанное (карточка 4.1); keys — только названия личных чатов в списке. */
  openNotifications(journal: Journal, keys?: PersonalKeys): Notifications;
  /** Файлы (карточка 5.2): запись, право, ключ байтов, журнал. Байты — у сервера. */
  openFiles(journal: Journal, keys?: PersonalKeys): Files;
  /** База знаний (карточка 5.6): список, поиск по словам, карточка, текст файлов. keys — для своего личного. */
  openBase(keys?: PersonalKeys): Base;
  /** Типы и подтипы вещей (карточка 5.10): читают все, список правит Мастер. */
  openThingTypes(journal: Journal): ThingTypes;
  /** Агент и база (карточка 5.10): предложения агента, ответ человека, тип по просьбе. keys — для своих личных файлов. */
  openAgentBase(journal: Journal, keys?: PersonalKeys): AgentBase;
  /** Запуски кода агентом и готовые файлы (карточка 6.67); keys — для личного. */
  openCodeRuns(journal: Journal, keys?: PersonalKeys): CodeRuns;
  /** Свойства вещи и предложения категорий (карточка 5.14). */
  openThingProperties(journal: Journal, keys?: PersonalKeys): ThingPropertiesStore;
  /** Скиллы (карточки 6.1 и 6.3): создать, открыть, исправить, версии и откат. */
  openSkills(journal: Journal): Skills;
  /** Открыть личный чат с подтверждением и вернуть «личное» (карточка 5.15). */
  openPersonalChats(journal: Journal, keys?: PersonalKeys): PersonalChats;
  /** Поделиться личным файлом с подтверждением и вернуть «личное» (карточка 5.26). */
  openPersonalFiles(journal: Journal, keys?: PersonalKeys): PersonalFiles;
  /** id всех файлов без журнала и ключей: команде restore, чтобы донести недостающие байты. */
  fileIds(): Promise<string[]>;
  /**
   * Подключения к моделям (карточка 3.2): свои у каждого человека; ключ поставщика шифруется ключом личного владельца
   * через хранилище keys (undefined — хранилище не настроено, шифрование отвечает KeysUnavailableError).
   */
  openLlmConnections(journal: Journal, keys: PersonalKeys | undefined): LlmConnections;
  /** Расход, оборванный падением сервера (3.36): отметки всех людей, только для подъёма. */
  openSpendRecovery(): SpendRecovery;
  /** Таблица цен моделей (карточка 3.9, Т02.40): читают все, правит Мастер (право «Система»). */
  openLlmPrices(journal: Journal): LlmPrices;
  /** Закрыть соединения. */
  close(): Promise<void>;
}

/** Имена миграций в папке — как их пишет node-pg-migrate в pgmigrations (имя файла без расширения). */
export async function listMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Promise<string[]> {
  const files = await readdir(dir);
  return files
    .filter((f) => f.endsWith('.sql') && !f.startsWith('.'))
    .map((f) => f.slice(0, -'.sql'.length))
    .sort();
}

export function openDatabase(config: DatabaseConfig, options: DatabaseOptions = {}): Database {
  const dir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const queueDir = options.queueMigrationsDir !== undefined ? options.queueMigrationsDir : options.migrationsDir ? null : QUEUE_MIGRATIONS_DIR;
  const log = options.log ?? ((m: string) => console.log(m));
  const pool = new pg.Pool(toPoolConfig(config));
  // Обрыв простаивающего соединения (база перезапустилась) не должен ронять сервер.
  pool.on('error', (err) => log(`база: соединение оборвалось: ${err.message}`));

  // Право на журнал и список заданий на этапе 2 — Мастер, тот, кого создал установщик (роли с правами — этап 10).
  const isMasterViewer = async (viewer: { id: string }): Promise<boolean> => {
    if (!isUuid(viewer.id)) return false;
    const r = await pool.query('SELECT 1 FROM "installation" WHERE "masterUserId" = $1', [viewer.id]);
    return r.rowCount !== 0;
  };

  return {
    tiles: {
      async get(userId) {
        const r = await pool.query<{ tile_order: string[] }>('SELECT tile_order FROM user_tiles WHERE user_id = $1', [userId]);
        return r.rows[0]?.tile_order;
      },
      async set(userId, order) {
        await pool.query(
          'INSERT INTO user_tiles (user_id, tile_order) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET tile_order = EXCLUDED.tile_order, updated_at = now()',
          [userId, [...order]],
        );
      },
    },

    userLanguage: {
      async get(userId) {
        const r = await pool.query<{ language: string }>('SELECT language FROM user_language WHERE user_id = $1', [userId]);
        return r.rows[0]?.language;
      },
      async set(userId, language) {
        await pool.query(
          'INSERT INTO user_language (user_id, language) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET language = EXCLUDED.language, updated_at = now()',
          [userId, language],
        );
      },
      async setIfAbsent(userId, language) {
        // Одним запросом: вставка без перезаписи; при конфликте — уже сохранённый язык.
        const r = await pool.query<{ language: string }>(
          `WITH ins AS (
             INSERT INTO user_language (user_id, language) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING RETURNING language
           )
           SELECT language FROM ins
           UNION ALL
           SELECT language FROM user_language WHERE user_id = $1
           LIMIT 1`,
          [userId, language],
        );
        // Соседний запрос вставил язык одновременно: вставка пропущена, а чтение в том же запросе чужой строки не видит.
        // Она уже сохранена, поэтому её видит следующий запрос.
        const effective = r.rows[0]?.language ?? (await this.get(userId));
        if (effective === undefined) throw new Error('язык: база не вернула язык человека');
        return effective;
      },
    },

    async migrate() {
      let client: pg.PoolClient;
      try {
        client = await pool.connect();
      } catch (err) {
        throw isConnectionError(err) ? unavailable(err) : err;
      }
      try {
        const done = await runner({
          dbClient: client,
          dir,
          direction: 'up',
          migrationsTable: MIGRATIONS_TABLE,
          checkOrder: true,
          singleTransaction: true,
          // Два экземпляра сервера при выкатке ждут друг друга, а не падают.
          advisoryLockMode: 'wait',
          log: () => undefined,
        });
        const names = done.map((m) => m.name);
        // Схема очереди (pg-boss) — после основных миграций: таблицу отметок ставит основная миграция.
        if (queueDir !== null) names.push(...(await migrateQueue(client, queueDir)));
        log(names.length === 0 ? 'база: новых миграций нет' : `база: применены миграции ${names.join(', ')}`);
        return names;
      } catch (err) {
        throw isConnectionError(err) ? unavailable(err) : err;
      } finally {
        client.release();
      }
    },

    async isReady() {
      try {
        const expected = await listMigrations(dir);
        const table = await pool.query<{ t: string | null }>('SELECT to_regclass($1) AS t', [MIGRATIONS_TABLE]);
        if (table.rows[0]?.t == null) return false;
        const applied = await pool.query<{ name: string }>(`SELECT name FROM ${MIGRATIONS_TABLE}`);
        const have = new Set(applied.rows.map((r) => r.name));
        return expected.every((name) => have.has(name)) && (queueDir === null || (await queueMigrated(pool, queueDir)));
      } catch {
        return false;
      }
    },

    openJournal(journalOptions = {}) {
      // Место записи открывается по правилу чтения переписки (3.16, договор #229).
      return openJournalStore(config, pool, isMasterViewer, journalOptions, log, (viewer, places) => openPlaces(pool, viewer.id, places));
    },

    openRemovals(journal) {
      return createRemovals(pool, journal.removals);
    },

    openAuth(journal) {
      return createAuth(pool, journal);
    },

    openPeople(journal) {
      return createPeople(pool, journal);
    },

    openAppearance(journal) {
      return createAppearance(pool, journal);
    },

    openThings(journal, keys) {
      return createThings(pool, journal, keys);
    },

    openRoles(journal) {
      return createRoles(pool, journal);
    },

    openAccessRequests(journal) {
      return createAccessRequests(pool, journal);
    },

    openJobs(journal, jobOptions = {}) {
      return createJobQueue(config, pool, journal, isMasterViewer, { log, ...jobOptions });
    },

    openPersonalKeys(journal, keyOptions) {
      return createPersonalKeys(pool, journal, keyOptions);
    },

    openBackups(journal) {
      return createBackups(config, pool, journal, isMasterViewer, options.pgTools);
    },

    openLlmConnections(journal, keys) {
      return createLlmConnections(pool, journal, keys);
    },

    openSpendRecovery() {
      return createSpendRecovery(pool);
    },

    openLlmPrices(journal) {
      return createLlmPrices(pool, journal);
    },

    openChats(journal, keys) {
      return createChats(pool, journal, keys);
    },
    openMemory(journal, keys) {
      return createMemory(pool, journal, keys);
    },
    openTasks(journal, keys) {
      return createTasks(pool, journal, keys);
    },
    openPersonSkills(journal) {
      return createPersonSkills(pool, journal);
    },
    openSkillUse(journal) {
      return createSkillUse(pool, journal);
    },

    openAgentMemorySettings(journal) {
      return createAgentMemorySettings(pool, journal);
    },
    openRepository(journal) {
      return createRepository(pool, journal, config);
    },
    openNotifications(journal, keys) {
      return createNotifications(pool, journal, keys);
    },
    openFiles(journal, keys) {
      return createFiles(pool, journal, keys);
    },

    openBase(keys) {
      return createBase(pool, keys);
    },

    openThingTypes(journal) {
      return createThingTypes(pool, journal);
    },

    openPersonalChats(journal, keys) {
      return createPersonalChats(pool, journal, keys);
    },

    openPersonalFiles(journal, keys) {
      return createPersonalFiles(pool, journal, keys);
    },

    openThingProperties(journal, keys) {
      return createThingProperties(pool, journal, createThings(pool, journal, keys));
    },

    openAgentBase(journal, keys) {
      return createAgentBase(pool, journal, createThings(pool, journal, keys), keys);
    },

    openSkills(journal) {
      return createSkills(pool, createThings(pool, journal));
    },
    openCodeRuns(journal, keys) {
      return createCodeRuns(pool, journal, keys);
    },

    fileIds() {
      return listFileIds(pool);
    },

    async close() {
      await pool.end();
    },
  };
}
