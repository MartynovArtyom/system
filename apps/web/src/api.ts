import type { Lang } from './i18n';
import type { Tile, TileId } from './tiles';

export interface Me {
  user: { id: string; role: 'master' | 'employee' };
  canOpenSystem: boolean;
  /** Полный хеш работающей версии — только при праве на раздел «Система» (Т01.18). */
  version?: string;
  /** Права роли человека (карточка 5.1); у Мастера — все. */
  rights?: RoleRights & { upload: UploadKind[] };
  /** Роль человека (5.1); у Мастера null. Свою роль нельзя расширить самому. */
  roleId?: string | null;
  /** Язык человека: свой выбор или язык встречи (карточка 1.6). */
  language: Lang;
}

/** Язык встречи и оформление установки: публично, нужно и экрану входа. */
export interface Brand {
  language: Lang;
  primary: string | null;
  logo: string | null;
}

export class NotSignedIn extends Error {}

/** Поставщик в вопросе «чей это ключ» (3.31, #298 7963403819). */
export interface KnownProvider {
  id: string;
  name: string;
}
const knownProviders = (v: unknown): KnownProvider[] | undefined =>
  Array.isArray(v)
    ? v.filter((p): p is KnownProvider => typeof (p as KnownProvider | null)?.id === 'string' && typeof (p as KnownProvider).name === 'string')
    : undefined;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** Пояснение сервера к отказу, если он его дал (например, reason у target-unreachable). */
    readonly reason?: string,
    /** Код причины отказа (карточка 2.12): экран переводит его на язык человека. */
    readonly reasonCode?: string,
    /** Техническая подробность отказа (код ошибки системы, ответ хранилища). */
    readonly detail?: string,
    /** Поле, которое сервер не принял (400 bad-request у подключений к моделям, #184). */
    readonly field?: string,
    /** Сколько людей или вещей держат отказ (role-in-use, has-things; карточка 5.1). */
    readonly count?: number,
    /** Тело отказа целиком: закрытая вещь и запрос доступа приходят в нём (карточка 5.7). */
    readonly body?: unknown,
    /** Чей ключ: варианты для вопроса человеку (400 provider-unknown, 3.31). */
    readonly providers?: readonly KnownProvider[],
    /** Через сколько секунд спросить снова (429, заголовок Retry-After; карточка 5.36). */
    readonly retryAfter?: number,
  ) {
    super(`${status} ${code}`);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  return (await (await checked(path, init)).json()) as T;
}

/** Запрос с проверкой ответа: 401 — NotSignedIn, иначе не-2xx — ApiError с полями отказа. */
async function checked(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  if (res.status === 401) throw new NotSignedIn();
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; reason?: unknown; reasonCode?: unknown; detail?: unknown; field?: unknown; providers?: unknown; count?: unknown };
    const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    throw new ApiError(res.status, body.error ?? 'error', text(body.reason), text(body.reasonCode), text(body.detail), text(body.field), typeof body.count === 'number' ? body.count : undefined, body, knownProviders(body.providers), Number(res.headers.get('Retry-After')) || undefined);
  }
  return res;
}

const putJson = <T>(path: string, body: unknown): Promise<T> =>
  call<T>(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const getMe = (): Promise<Me> => call<Me>('/api/me');
export const getBrand = (): Promise<Brand> => call<Brand>('/api/brand');
export const putLanguage = (language: Lang): Promise<unknown> => putJson('/api/me/language', { language });
/** Т04.32: выбор со входа — языком человека, если своего нет; в ответе действующий язык. */
export const postLoginLanguage = async (language: Lang): Promise<Lang> =>
  (
    await call<{ language: Lang }>('/api/me/language/initial', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language }),
    })
  ).language;

export const getTiles = async (): Promise<Tile[]> => (await call<{ tiles: Tile[] }>('/api/tiles')).tiles;
export const putTiles = async (order: TileId[]): Promise<Tile[]> => (await putJson<{ tiles: Tile[] }>('/api/tiles', { order })).tiles;

export interface AppearanceInput {
  language?: Lang;
  /** null — сбросить цвет компании к значению по умолчанию. */
  primary?: string | null;
  logo?: { type: string; data: string };
}
export const putAppearance = (input: AppearanceInput): Promise<Brand> => putJson<Brand>('/api/appearance', input);
/** Данные экрана Э89 — с проверкой права на сервере (только Мастер, Т11.03), а не из открытого /api/brand. */
export const getAppearance = (): Promise<Brand> => call<Brand>('/api/appearance');

/** Запись журнала (карточка 2.2), как её отдаёт GET /api/journal. */
export interface JournalEntry {
  id: string;
  when: string;
  action: string;
  who: string;
  via: { kind: string; id: string | null; label: string | null } | null;
  object: { type: string; id: string | null } | null;
  /** Поля «было → стало»: имена и значения закрытых списков — кодами, введённое человеком — как есть. */
  change: Record<string, { before?: unknown; after?: unknown }>;
  /**
   * Место в переписке (3.16, договор #229 7928511351): null — у записи места нет; open — смотрящему открыт чат,
   * messageId — сообщение (null — сам чат); { open: false } — место закрыто, ни чата, ни сообщения.
   */
  place?: { open: true; chatId: string; messageId: string | null } | { open: false } | null;
}

export interface JournalPage {
  entries: JournalEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface JournalFilters {
  search?: string;
  who?: string;
  action?: string;
  from?: string;
  to?: string;
  page?: number;
}

export const getJournal = (f: JournalFilters): Promise<JournalPage> => {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '') params.set(k, String(v));
  const qs = params.toString();
  return call<JournalPage>(`/api/journal${qs ? `?${qs}` : ''}`);
};

/** Место копий и последняя копия (карточка 2.5, договор адресов в #130). Только Мастер. */
export type BackupTargetKind = 'server' | 's3';
export interface BackupTarget {
  kind: BackupTargetKind;
  endpoint?: string;
  bucket?: string;
  prefix?: string;
  accessKeyId?: string;
  /** Секрет ключа наружу не отдаётся — только признак «задан». */
  hasSecret: boolean;
}
export interface BackupInfo {
  at: string;
  name: string;
  sizeBytes: number;
  ok: boolean;
  error?: string;
  /** Копия удачна, но старые копии убрать не удалось — почему (#131, комментарий 7707133629). */
  cleanupError?: string;
  /** Коды причин и технические подробности (карточка 2.12): экран показывает текст по коду. */
  errorCode?: string;
  errorDetail?: string | null;
  cleanupErrorCode?: string;
  cleanupErrorDetail?: string | null;
  /** Вошли ли ключи личного в копию (карточка 2.13); у копий до 2.13 поля нет. */
  keys?: BackupKeysInfo;
}
/** Вошли ли ключи личного в копию (карточка 2.13): причина — только у пропущенных. */
export interface BackupKeysInfo {
  state: 'included' | 'none' | 'skipped';
  reason?: string;
}
export interface Backups {
  target: BackupTarget;
  schedule: { everyDayAtUtc: string };
  last: BackupInfo | null;
}
export type BackupTargetInput =
  | { kind: 'server' }
  | { kind: 's3'; endpoint: string; bucket: string; prefix?: string; accessKeyId: string; secretAccessKey?: string };

export const BACKUPS_API = '/api/system/backups';
export const getBackups = (): Promise<Backups> => call<Backups>(BACKUPS_API);
export const putBackupTarget = (input: BackupTargetInput): Promise<Backups> => putJson<Backups>(`${BACKUPS_API}/target`, input);
export const runBackup = async (): Promise<string> =>
  (
    await call<{ jobId: string }>(`${BACKUPS_API}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).jobId;

/** Задание очереди (карточка 2.3) — для состояния «делается» у копии по кнопке. */
export interface JobView {
  id: string;
  name: string;
  state: 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';
  error: string | null;
}
export const getJobs = async (): Promise<JobView[]> => (await call<{ items: JobView[] }>('/api/system/jobs')).items;

/** Код личного (карточка 2.4, договор адресов в #133 и комментариях к нему). Только Мастер. */
export type PersonalKeyState = 'absent' | 'closed' | 'open' | 'foreign';
export const PERSONAL_KEY_API = '/api/system/personal-key';
export const getPersonalKey = async (): Promise<PersonalKeyState> => (await call<{ state: PersonalKeyState }>(PERSONAL_KEY_API)).state;
const postJson = <T>(path: string, body: unknown): Promise<T> =>
  call<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
/** Создаёт код: сервер отдаёт его один раз, дальше его нет нигде. */
export const createPersonalKey = async (): Promise<string> => (await postJson<{ code: string }>(PERSONAL_KEY_API, {})).code;
export const openPersonalKey = async (code: string): Promise<PersonalKeyState> =>
  (await postJson<{ state: PersonalKeyState }>(`${PERSONAL_KEY_API}/open`, { code })).state;

/** Смена своего пароля (карточка 2.22, адрес — договор в #178, комментарий 7904504403). */
export const PASSWORD_API = '/api/me/password';
export const changePassword = async (currentPassword: string, newPassword: string): Promise<void> => {
  await postJson<{ ok: true }>(PASSWORD_API, { currentPassword, newPassword });
};

/** Подключения к моделям (карточка 3.2, договор адресов #184 7904653327, 7904795878, 7904862055). Только свои. */
export type LlmProvider = 'anthropic' | 'openai' | 'openai-compatible' | 'google';
/** Роль подключения (карточка 3.6, #194 7908541601 п. 3): основная одна всегда, вторая не больше одной. */
export type LlmRole = 'main' | 'secondary' | null;
export type LlmStoreState = 'open' | 'closed' | 'absent' | 'unavailable';
export interface LlmConnection {
  id: string;
  provider: LlmProvider;
  name: string;
  baseUrl: string | null;
  /** Ключ наружу не отдаётся — только последние четыре знака; null у своего — без ключа (3.31), у выданного другим (3.10) — всегда. */
  keyLast4: string | null;
  defaultModel: string | null;
  /** Даёт ли Система модели по умолчанию память и инструменты (3.24, #256 7945997831); null — модели нет. */
  defaultModelTools?: boolean | null;
  /** Нет в ответах до 3.6 — тогда «без роли». */
  role?: LlmRole;
  /** Лимит трат (3.9, #214 7919982824 п. 4): null — нет лимита; нет поля в ответах до 3.9. Суммы — целые µUSD. */
  limit?: LlmLimit | null;
  /** Своё — null; выданное другим человеком — от кого (3.10, #220 7926529460 п. 3). У выданного limit — лимит этому человеку. */
  shared?: { from: { id: string; email: string } } | null;
  createdAt: string;
}
export type LimitPeriod = 'day' | 'month';
export interface LlmLimit {
  amount: number;
  period: LimitPeriod;
  currency: string;
  spent: number;
  periodStart: string;
  resetsAt: string;
  reached: boolean;
}
/** Чей лимит в отказе чата (3.10, #220 п. 5): person — лимит человеку на выданном, connection — общий лимит подключения. */
export type LimitScope = 'person' | 'connection';
/** Лимит в отказе чата: у получателя общий лимит владельца приходит без сумм (amount и spent — null). */
export type ChatLimit = Pick<LlmLimit, 'period' | 'resetsAt'> & { amount: number | null; spent: number | null; scope?: LimitScope };
export interface LlmModel {
  id: string;
  name: string;
}
export const LLM_API = '/api/me/llm-connections';
const llmOne = (id: string): string => `${LLM_API}/${encodeURIComponent(id)}`;
export const getLlmConnections = (): Promise<{ store: LlmStoreState; connections: LlmConnection[] }> =>
  call<{ store: LlmStoreState; connections: LlmConnection[] }>(LLM_API);
/** Поставщика определяет сервер по ключу и адресу (3.31); provider — ответ человека на «чей это ключ». */
export interface NewLlmConnection {
  key?: string;
  baseUrl?: string;
  name?: string;
  provider?: string;
}
/** Добавленное подключение: список моделей и поставленная средняя в connection, или причина, почему списка нет. */
export type AddedLlmConnection = { connection: LlmConnection; models: LlmModel[] } | { connection: LlmConnection; models: null; reason: string };
/** auto: true — ключ проверяется до записи: не принят — 502 bad-key и ничего не сохранено (3.31). */
export const createLlmConnection = (input: NewLlmConnection): Promise<AddedLlmConnection> =>
  postJson<AddedLlmConnection>(LLM_API, { ...input, auto: true });
export const checkLlmConnection = async (id: string): Promise<void> => {
  await postJson<{ ok: true }>(`${llmOne(id)}/check`, {});
};
export const getLlmModels = async (id: string): Promise<LlmModel[]> => (await call<{ models: LlmModel[] }>(`${llmOne(id)}/models`)).models;
export const putLlmDefaultModel = async (id: string, model: string | null): Promise<LlmConnection> =>
  (await putJson<{ connection: LlmConnection }>(`${llmOne(id)}/default-model`, { model })).connection;
/** «Проверить ключ», пока модели нет (3.31): взять список и поставить среднюю; выбор человека не меняется. */
export const autoLlmDefaultModel = (id: string): Promise<{ connection: LlmConnection; models: LlmModel[] }> =>
  putJson<{ connection: LlmConnection; models: LlmModel[] }>(`${llmOne(id)}/default-model`, { auto: true });
/** Смена роли (3.6): сервер отвечает всем списком — роли могли поменяться у двух подключений. */
export const putLlmRole = async (id: string, role: LlmRole): Promise<{ store: LlmStoreState; connections: LlmConnection[] }> =>
  putJson<{ store: LlmStoreState; connections: LlmConnection[] }>(`${llmOne(id)}/role`, { role });
/** Лимит трат подключения (3.9): сервер отвечает всем списком. amount — целые µUSD. */
export const putLlmLimit = (id: string, amount: number, period: LimitPeriod): Promise<{ store: LlmStoreState; connections: LlmConnection[] }> =>
  putJson(`${llmOne(id)}/limit`, { amount, period });
export const deleteLlmLimit = (id: string): Promise<{ store: LlmStoreState; connections: LlmConnection[] }> =>
  call(`${llmOne(id)}/limit`, { method: 'DELETE' });
/** Выдача своего подключения другому человеку (3.10, договор #220 7926529460): только владелец. */
export interface LlmShare {
  person: { id: string; email: string };
  role: LlmRole;
  /** Лимит этому человеку: null — нет. */
  limit: LlmLimit | null;
  /** Расход человека за текущий период подключения (µUSD); в ответе на выдачу и лимит может не быть. */
  spent?: number;
  createdAt: string;
}
export interface LlmShares {
  period: { period: LimitPeriod; start: string; end: string };
  own: { spent: number };
  shares: LlmShare[];
}
const shareOne = (id: string, personId: string): string => `${llmOne(id)}/shares/${encodeURIComponent(personId)}`;
export const getLlmShares = (id: string): Promise<LlmShares> => call<LlmShares>(`${llmOne(id)}/shares`);
/** Выдать по почте: 201 — выдано сейчас, 200 — уже было выдано. */
export const postLlmShare = async (id: string, email: string): Promise<{ share: LlmShare; created: boolean }> => {
  const res = await checked(`${llmOne(id)}/shares`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
  const body = (await res.json()) as { share: LlmShare };
  return { share: body.share, created: res.status === 201 };
};
export const deleteLlmShare = async (id: string, personId: string): Promise<void> => {
  await checked(shareOne(id, personId), { method: 'DELETE' });
};
export const putShareLimit = async (id: string, personId: string, amount: number, period: LimitPeriod): Promise<LlmShare> =>
  (await putJson<{ share: LlmShare }>(`${shareOne(id, personId)}/limit`, { amount, period })).share;
export const deleteShareLimit = async (id: string, personId: string): Promise<LlmShare> =>
  (await call<{ share: LlmShare }>(`${shareOne(id, personId)}/limit`, { method: 'DELETE' })).share;
/** Таблица цен моделей (3.9, Т02.40): читает каждый вошедший, правит право «Система». Цены — целые µUSD за миллион. */
export interface LlmPrice {
  provider: LlmProvider;
  model: string;
  input: number;
  output: number;
  cachedInput: number | null;
  cacheWrite: number | null;
  tierThreshold: number | null;
  tierInput: number | null;
  tierOutput: number | null;
  tierCachedInput: number | null;
  tierCacheWrite: number | null;
  updatedAt: string;
}
export type LlmPriceInput = Omit<LlmPrice, 'updatedAt'>;
export const LLM_PRICES_API = '/api/llm-prices';
export const getLlmPrices = async (): Promise<LlmPrice[]> => (await call<{ prices: LlmPrice[] }>(LLM_PRICES_API)).prices;
export const putLlmPrice = async (price: LlmPriceInput): Promise<LlmPrice> => (await putJson<{ price: LlmPrice }>(LLM_PRICES_API, price)).price;
export const deleteLlmPrice = async (provider: LlmProvider, model: string): Promise<void> => {
  await call<{ ok: true }>(LLM_PRICES_API, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, model }) });
};
export const deleteLlmConnection = async (id: string): Promise<void> => {
  const res = await fetch(llmOne(id), { method: 'DELETE', credentials: 'same-origin' });
  if (res.status === 401) throw new NotSignedIn();
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? 'error');
  }
};
/** Чаты с агентом (карточка 3.4, договор адресов #186 7904831906, поправка 7904836603: позиция непрозрачна). */
export interface Chat {
  id: string;
  agentId: string;
  title: string | null;
  personal: boolean;
  createdAt: string;
  lastMessageAt: string | null;
  runningMessageId: string | null;
  /** Своя модель чата (3.7, #204 7913431269 п. 3): оба null — отвечает умолчание. Нет в ответах до 3.7. */
  connectionId?: string | null;
  model?: string | null;
  /** Выбранное подключение удалено: model остался, connectionId стал null. */
  connectionMissing?: boolean;
  /** Чья модель действует сейчас (3.14, #227 7927789034): свой выбор чата, модель агента или умолчание. */
  modelSource?: ModelSource;
  /** Память и инструменты у модели, которая ответит сейчас (3.24); null — отвечать некому или чат уведомлений. */
  tools?: boolean | null;
  /** Ведёт ли план модель, которая ответит сейчас (6.43, Т07.43); null — отвечать некому. */
  plan?: 'on' | 'no-tools' | null;
  /** Непрочитанные сообщения агента и Системы, не больше 100 (4.1). Нет в ответах до 4.1. */
  unread?: number;
  /** Чат уведомлений (4.1); null — обычный чат. */
  system?: SystemKind | null;
  /** Вправе ли смотрящий писать сюда (5.5, #253 7950520653). Нет в ответах до 5.5 — считается, что вправе. */
  canSend?: boolean;
  /** В архиве (6.118): читать можно, писать нельзя никому, canSend тогда false и у автора. */
  archived?: boolean;
  /** С какого сообщения чат открыт остальным: выбрано «только новое» (5.15, Т05.34). Приходит только автору. */
  openFrom?: number | null;
  /** Какие ответы закрыты от читающих открытый чат (5.15, Т05.43); видит только автор. */
  hide?: HideAnswers;
  /** Почему работа смотрящего здесь стоит (6.61). Нет в ответах до 6.61. */
  skillStops?: SkillStop[];
}
/** Признак вещи, которую ведёт сама Система (4.1, #245 7944319771 п. 1). */
export type SystemKind = 'notifications';
export type ModelSource = 'chat' | 'agent' | 'default';
/** Выбор модели чата: подключение и модель только вместе (3.7). */
export interface ChatModelChoice {
  connectionId: string;
  model: string;
  /** Имя вписано руками (3.31, Т02.47): в списке поставщика его не ищут. */
  manual?: true;
}
export type MessageStatus = 'streaming' | 'done' | 'stopped' | 'error';
/** Событие Системы: код и параметры, текст даёт экран (4.1, #245 7944319771 пп. 2, 5). */
export interface SystemEvent {
  code: string;
  params: Record<string, unknown>;
}
export type AnswerCut = 'length' | 'filter';
export interface ChatMessage {
  id: string;
  seq: number;
  role: 'person' | 'agent' | 'system';
  status: MessageStatus;
  errorReason: string | null;
  parts: ({ type: string; text?: string } | FilePart)[];
  /** Непрозрачная позиция для «что нового»: браузер только возвращает её серверу. */
  position: number;
  provider: string | null;
  model: string | null;
  /** Записи памяти, которые модель достала для этого ответа (3.13). */
  memoryUsed?: { ref: string; title: string }[];
  /** Скиллы, которые агент взял для ответа (6.51); скрытое от читателя сервер не отдаёт. */
  skillsUsed?: SkillUsed[];
  /** Скиллы, названные у этого сообщения (6.78); приходит только автору. */
  skills?: MessageSkill[];
  /** Предписанные скиллы, без которых дан ответ (6.61). */
  skillStop?: SkillStop[];
  /** Агенты, созданные в этом ответе по просьбе человека (3.14). */
  agentsCreated?: { id: string; name: string }[];
  /** Событие вместо текста (4.1); null — обычное сообщение. */
  event?: SystemEvent | null;
  /** Почему ответ оборван у поставщика: предел длины или фильтр (3.24); null — ответ целый. */
  cut?: AnswerCut | null;
  /** Лимит на момент отказа limit-reached (3.24); null — сообщение старше этого поля. */
  limit?: ChatLimit | null;
  /** Файлы, содержимого которых модель не получила и прочитать не может (5.17). */
  filesUnread?: FileUnread[];
  /** Файлы, которые поставщик не принял: ответ дан без них (5.4). */
  filesNotSent?: string[];
  /** Что агент предлагает сделать с вещами базы (5.10); только тому, кто отвечает. */
  proposals?: Proposal[];
  /** Только спросившему в чате, открытом другим: ответ закрыт кому-то из читателей (5.15); нет поля — читают все. */
  forOthers?: ForOthers;
  /** Почему ответ не принят (6.48); пусто — принят или не проверялся. */
  notAccepted?: Refusal[];
  /** Запрос этого ответа можно изменить и отправить ещё раз (Т07.50). */
  canRetry?: boolean;
  /** Сообщение человека отправлено в новом виде (Т05.22). */
  edited?: boolean;
  /** Ответ идёт, и Система его проверяет (Т07.44). */
  checking?: boolean;
  /** Сколько раз принятый ответ переделан (Т07.46). */
  redone?: number;
  /** Принять как есть (Т07.45): можно ли и принят ли человеком. */
  canAccept?: boolean;
  acceptedByPerson?: boolean;
  /** Агент считает кодом (6.68): что идёт сейчас и чем кончился последний запуск. Кому ответ закрыт, тому поля нет. */
  code?: CodeWork | null;
  codeRun?: { status: string } | null;
  createdAt: string;
}
/** closed — кому-то закрыт; opened — спросивший раскрыл; hidden — раскрыть нельзя: опора из скрытой вещи. */
export type ForOthers = 'closed' | 'opened' | 'hidden';
/** one — этот ответ; following — и следующие, закрытые по той же причине (у закрытия обратно — и раскрытые после него). */
export type AnswerScope = 'one' | 'following';
/** Скилл у сообщения (6.78). Закрыт или удалён — id нет, имя то, каким его видел автор. */
export interface MessageSkill {
  id?: string;
  title: string;
  state: 'on' | 'closed' | 'deleted';
}
/** Закрытый читателю и удалённый скилл — без имени и id (6.52). */
export type SkillUsed =
  /** remove — спросивший может снять его в этом чате; removed — уже снят (6.61). */
  { id: string; title: string; remove?: 'chat' | null; removed?: boolean } | { hidden: true } | { deleted: true };
/** Предписанный скилл не поставлен, работа стоит (6.61). unavailable — вопрос чужой, о скилле не говорится; key — пока его можно снять. */
export interface SkillStop {
  key?: string;
  title?: string;
  state: 'closed' | 'deleted' | 'no-room' | 'unavailable';
  source?: string;
}
export type CodeWork = 'running' | 'queued';
/** Код и вывод удавшегося запуска: тот же текст, что получила модель; outputCut — вывод обрезан. */
export interface CodeRun {
  code: string;
  output: string;
  outputCut: boolean;
}
/** reason — код из договора #326 7983768417; незнакомый показывается без объяснения. */
export interface FileUnread {
  fileId: string;
  reason: string;
}
/** Причина непринятого ответа. hidden — без подробностей: скилл человеку не виден или чат чужой. */
export interface Refusal {
  rule: string;
  skill?: { id: string; name: string };
}
/** Файл в сообщении (5.2). state (5.8) — для смотрящего; null — файл ему не открыт или удалён. */
export interface FilePart {
  type: 'file';
  fileId: string;
  name: string;
  mime: string;
  sizeBytes: number;
  state?: FileState | null;
  /** Спросить автора, личный файл или рабочий (5.15, Т16.45); приходит только ему и только до ответа. */
  ask?: boolean;
  /** Личный файл (6.68): приходит только тому, чей он. Остальным сервер самого файла не отдаёт. */
  personal?: boolean;
  text?: never;
}
/** Проверка наружу не названа: «обрабатывается» и «не загрузился» (5.8, Т17.24). */
export type FileState = 'processing' | 'ready' | 'failed';
export interface MessageUpdate {
  position: number;
  text: string;
  status: MessageStatus;
  errorReason: string | null;
  provider: string | null;
  model: string | null;
  reset: boolean;
  cut?: AnswerCut | null;
  limit?: ChatLimit | null;
  /** Файлы, содержимого которых модель не получила и прочитать не может (5.17). */
  filesUnread?: FileUnread[];
  filesNotSent?: string[];
  /** Растёт, когда изменился план чата (6.45). Нет в ответах до 6.45. */
  tasksRevision?: number;
  notAccepted?: Refusal[];
  canRetry?: boolean;
  checking?: boolean;
  /** Следующий ответ, который агент начал сам: пункты плана идут подряд (6.59). */
  nextMessageId?: string | null;
  /** Растёт, когда изменились свои ждущие сообщения (6.63). */
  waitingRevision?: number;
  code?: CodeWork | null;
  codeRun?: { status: string } | null;
}
export const CHATS_API = '/api/chats';
const chatOne = (id: string): string => `${CHATS_API}/${encodeURIComponent(id)}`;
/** Чат уведомлений приходит рядом со списком, на первой странице (4.1, п. 7). */
export interface ChatsPage {
  chats: Chat[];
  nextCursor: string | null;
  titlesLocked: boolean;
  notifications?: { chat: Chat } | null;
}
export const getChats = (cursor?: string, archived = false): Promise<ChatsPage> => {
  const query = new URLSearchParams({ ...(archived ? { archived: '1' } : {}), ...(cursor ? { cursor } : {}) }).toString();
  return call(`${CHATS_API}${query ? `?${query}` : ''}`);
};
/** Убрать свой чат в архив или вернуть (6.118); повтор — успех. */
export const putArchived = (id: string, archived: boolean): Promise<unknown> => putJson(`${chatOne(id)}/archive`, { archived });
export const createChat = async (title?: string, choice?: ChatModelChoice): Promise<Chat> =>
  (await postJson<{ chat: Chat }>(CHATS_API, { ...(title ? { title } : {}), ...(choice ?? {}) })).chat;
/** Смена модели чата (3.7): действует со следующего ответа. */
export const putChatModel = async (id: string, choice: ChatModelChoice): Promise<Chat> =>
  (await putJson<{ chat: Chat }>(`${chatOne(id)}/model`, choice)).chat;
/** Вернуть чат к умолчанию (3.7); повтор без ошибки. */
export const deleteChatModel = async (id: string): Promise<Chat> =>
  (await call<{ chat: Chat }>(`${chatOne(id)}/model`, { method: 'DELETE' })).chat;
export const getChat = async (id: string): Promise<Chat> => (await call<{ chat: Chat }>(chatOne(id))).chat;
/** Своё сообщение, которое ждёт, пока агент отвечает (6.63). held — ответ не принят, решает человек; problem — уйти не смогло и само не уйдёт. */
export interface WaitingMessage {
  id: string;
  text: string;
  files: FilePart[];
  createdAt: string;
  held?: boolean;
  problem?: string;
  /** Вещь, о которой пишет человек (5.10). */
  about?: string;
  skills?: MessageSkill[];
}
/** Страница переписки: от новых к старым. before — старше; after — новее (3.16); around — окно вокруг сообщения (3.16). */
export interface MessagesPage {
  messages: ChatMessage[];
  nextBefore: number | null;
  /** Только у after и around: курсор следующей страницы новее; null — это последние. */
  nextAfter?: number | null;
  focus?: string;
  /** Откуда спрашивать новое в чате (5.35): приходит с концом переписки. */
  mark?: string;
  /** Свои ждущие, по порядку; на любой странице — все. */
  waiting?: WaitingMessage[];
}
/**
 * Новое в чате (5.35, #448 8031676034, 8032383574). Права сервер проверяет при каждой отдаче. Владельцу чата messages и
 * writing всегда пустые: ход своего ответа он берёт из updates.
 */
export interface ChatNews {
  /** Непрозрачная отметка: браузер только возвращает её серверу. */
  mark: string;
  /** Перечитать ленту: ответ раскрыли или закрыли, забрали доступ к опоре, сообщение заменили. */
  reload: boolean;
  /** Новые и изменившиеся сообщения, в том же виде, что в ленте. */
  messages: ChatMessage[];
  /** Ответы, которые агент пишет сейчас. */
  writing: string[];
}
export type MessagesCursor = { before: number } | { after: number } | { around: string };
export const getMessages = (id: string, cursor?: number | MessagesCursor, limit?: number): Promise<MessagesPage> => {
  const params = new URLSearchParams();
  const c = typeof cursor === 'number' ? { before: cursor } : cursor;
  if (c) for (const [k, v] of Object.entries(c)) params.set(k, String(v));
  if (limit !== undefined) params.set('limit', String(limit));
  const qs = params.toString();
  return call(`${chatOne(id)}/messages${qs ? `?${qs}` : ''}`);
};
/** Раскрыть свой ответ всем читателям чата или закрыть обратно (Т05.15, Т05.47). */
export const answerForOthers = (chatId: string, messageId: string, open: boolean, scope: AnswerScope): Promise<{ answers: number }> => {
  const path = `${chatOne(chatId)}/messages/${encodeURIComponent(messageId)}/open`;
  return open ? send('POST', path, { scope }) : call(`${path}?scope=${scope}`, { method: 'DELETE' });
};
/** Ждёт нового до 20 с; ничего не случилось — ответ пустой, с новой отметкой. */
export const getChatNews = (id: string, mark: string, signal: AbortSignal): Promise<ChatNews> =>
  call(`${chatOne(id)}/news?after=${encodeURIComponent(mark)}`, { signal });
/** Сообщения и ответ на них — уже в чате; person — последнее из ушедших. */
export interface Sent {
  person: { id: string; seq: number };
  agent: { id: string; seq: number; status: MessageStatus; errorReason?: string | null; provider: string | null; model: string | null; event?: SystemEvent | null };
  /** Лимит достигнут (3.9): ответ 202, у агента limit-reached, здесь — лимит на сейчас; scope — чей (3.10). */
  limit?: ChatLimit;
}
/** Агент отвечает — сообщение принято и ждёт (6.63); отправка взамен непринятого ответа и просьба в новый чат не ждут. */
export const sendMessage = (
  id: string,
  text: string,
  files: readonly string[] = [],
  /** О какой вещи сообщение (5.10): просьба сменить тип. */
  about?: string,
  /** Непринятый ответ, запрос которого изменён (6.48): новая пара встаёт вместо прежней. */
  replaces?: string,
  wait = about === undefined && replaces === undefined,
  /** Скиллы, названные у сообщения (6.78), по порядку выбора. */
  skills: readonly string[] = [],
): Promise<Sent | { waiting: { id: string; createdAt: string } }> =>
  postJson(`${chatOne(id)}/messages`, { text, ...(files.length > 0 ? { files } : {}), ...(skills.length > 0 ? { skills } : {}), ...(about === undefined ? {} : { about }), ...(replaces === undefined ? {} : { replaces }), ...(wait ? { wait: true } : {}) });
/** «Не отправлять»: ждущее снято, его содержимое — для поля ввода. Уже ушло — 404. */
export const cancelWaiting = (id: string, waitingId: string): Promise<{ text: string; files: FilePart[]; about?: string; skills?: MessageSkill[] }> =>
  call(`${chatOne(id)}/waiting/${encodeURIComponent(waitingId)}`, { method: 'DELETE' });
/** Отправить придержанные: уходят все вместе. */
export const sendWaiting = (id: string): Promise<Sent> => postJson(`${chatOne(id)}/waiting/send`, {});
export const getAnswerCode = (id: string, messageId: string): Promise<CodeRun> => call(`${chatOne(id)}/messages/${encodeURIComponent(messageId)}/code`);
/** Принять непринятый ответ как есть (Т07.45). */
export const acceptMessage = (id: string, messageId: string): Promise<unknown> => postJson(`${chatOne(id)}/messages/${encodeURIComponent(messageId)}/accept`, {});
/** away — вкладка скрыта: человек в чат не смотрит, и готовый ответ станет уведомлением (4.1, п. 4). */
/** tasks и waiting — известные экрану tasksRevision и waitingRevision: другое у сервера — ответ приходит сразу (6.45, 6.63). */
/** next — ответ закончен: сервер скажет, когда ушли (или не смогли уйти) ждущие (6.63). */
export const getMessageUpdates = (chatId: string, messageId: string, after: number, away: boolean, signal?: AbortSignal, seen: { tasks?: number | undefined; waiting?: number; next?: true; code?: CodeWork | null | undefined } = {}): Promise<MessageUpdate> =>
  call<MessageUpdate>(
    `${chatOne(chatId)}/messages/${encodeURIComponent(messageId)}/updates?after=${after}${away ? '&away=1' : ''}${seen.tasks === undefined ? '' : `&tasks=${seen.tasks}`}${seen.waiting === undefined ? '' : `&waiting=${seen.waiting}`}${seen.next ? '&next=1' : ''}${seen.code === undefined ? '' : `&code=${seen.code ?? ''}`}`,
    signal ? { signal } : undefined,
  );
export const stopChat = (id: string): Promise<{ stopped: boolean; messageId: string | null }> => postJson(`${chatOne(id)}/stop`, {});

// План задачи в чате (карточка 6.46; сервер 6.45 — #320, договор 7982128999).
export type TaskStatus = 'filling' | 'asked' | 'awaiting-ok' | 'working' | 'done';
interface TaskBody {
  status: TaskStatus;
  /** null — пусто; имя поля есть в closed — место закрыто от этого читателя. */
  deliverable: string | null;
  doneWhen: string | null;
  /** Человек признака готовности не назвал. */
  doneWhenDefault: boolean;
  result: string | null;
  /** Поля, которые человек поправил руками. */
  byPerson: string[];
  closed: string[];
  items: TaskItem[];
}
export interface TaskItem extends TaskBody {
  path: string;
}
export type TaskMaterial =
  | { closed: true }
  | {
      closed: false;
      fileId: string;
      /** null — файла больше нет. */
      name: string | null;
      scope: string | null;
      need: 'all' | { from: number; to: number } | null;
      read: 'all' | { done: number; total: number } | null;
    };
export interface Task extends TaskBody {
  number: number;
  version: number;
  current: string | null;
  /** Какие поля человек вправе править; plan — пункты. */
  editable: string[];
  /** План новее последнего сообщения человека: агент его ждёт (Т07.48). */
  waits?: boolean;
  given: {
    messages: { id: string; seq: number; text: string }[];
    forwarded: { messageId: string; start: number; length: number }[];
    materials: TaskMaterial[];
  };
  aim: string | null;
}
export interface FinishedTask {
  number: number;
  deliverable: string | null;
  /** «Что отдать» закрыто от этого читателя. */
  closed: boolean;
}
export interface TasksPage {
  tasks: Task[];
  finished: FinishedTask[];
  more: boolean;
  canEdit: boolean;
  /** План закрыт от этого читателя целиком. */
  closed: boolean;
  /** Каким по счёту в идущем ответе стал этот план; ответ не идёт — 0. */
  tasksRevision: number;
}
export interface PlanItemInput {
  keep?: string;
  deliverable?: string;
  items?: PlanItemInput[];
}
export type TaskChange =
  | { op: 'set'; path: string; aim?: string; deliverable?: string; doneWhen?: string | null }
  | { op: 'plan'; path: ''; items: PlanItemInput[] };
const tasksOf = (chatId: string): string => `${chatOne(chatId)}/tasks`;
export const getTasks = (chatId: string, before?: number): Promise<TasksPage> => call(`${tasksOf(chatId)}${before === undefined ? '' : `?before=${before}`}`);
export const getTask = (chatId: string, number: number): Promise<{ task: Task; canEdit: boolean }> => call(`${tasksOf(chatId)}/${number}`);
export const patchTask = async (chatId: string, number: number, version: number, changes: TaskChange[]): Promise<Task> =>
  (
    await call<{ task: Task }>(`${tasksOf(chatId)}/${number}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version, changes }),
    })
  ).task;

// Агенты (карточка 3.23, #238; сервер 3.14 — #227: договор 7927789034, решения 7927799579, 7928791536).
// Подсказка приходит только в GET /api/agents/:id; при запертом хранилище — 423 (personal-closed) или 409 (not-created).
export interface Agent {
  id: string;
  name: string;
  isDefault: boolean;
  /** Своя модель агента; оба null — отвечает умолчание. */
  connectionId: string | null;
  model: string | null;
  /** Подключение модели удалено: model остался, connectionId стал null. */
  connectionMissing: boolean;
  hasPrompt: boolean;
  /** Агент уведомлений (4.1): имя — код, правки нет; null — обычный агент. */
  system?: SystemKind | null;
}
export interface AgentInput {
  name: string;
  prompt?: string;
  connectionId?: string;
  model?: string;
  manual?: true;
}
export const AGENTS_API = '/api/agents';
const agentOne = (id: string): string => `${AGENTS_API}/${encodeURIComponent(id)}`;
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export const getAgents = async (): Promise<Agent[]> => (await call<{ agents: Agent[] }>(AGENTS_API)).agents;
/** Чат агента уведомлений: приходит рядом со списком агентов (4.1, п. 7). */
export const getNotificationsChatId = async (): Promise<string | null> =>
  (await call<{ notifications?: { chatId: string } | null }>(AGENTS_API)).notifications?.chatId ?? null;
export const getAgent = async (id: string): Promise<Agent & { prompt: string | null }> =>
  (await call<{ agent: Agent & { prompt: string | null } }>(agentOne(id))).agent;
export const createAgent = async (input: AgentInput): Promise<Agent> =>
  (await call<{ agent: Agent }>(AGENTS_API, jsonInit('POST', input))).agent;
/** Имя и/или подсказка; prompt null или пустая строка — снять подсказку. */
export const patchAgent = async (id: string, patch: { name?: string; prompt?: string | null }): Promise<Agent> =>
  (await call<{ agent: Agent }>(agentOne(id), jsonInit('PATCH', patch))).agent;
export const putAgentModel = async (id: string, choice: ChatModelChoice): Promise<Agent> =>
  (await putJson<{ agent: Agent }>(`${agentOne(id)}/model`, choice)).agent;
export const deleteAgentModel = async (id: string): Promise<Agent> =>
  (await call<{ agent: Agent }>(`${agentOne(id)}/model`, { method: 'DELETE' })).agent;
/** Новый чат с этим агентом (POST /api/chats с agentId, 3.4). */
export const createAgentChat = async (agentId: string): Promise<Chat> =>
  (await call<{ chat: Chat }>(CHATS_API, jsonInit('POST', { agentId }))).chat;

// Уведомления и непрочитанное (карточка 4.2, #247; сервер 4.1 — #245: договор 7944319771, решение 7944334934).
export type NotificationKind = 'answer' | 'system';
export interface Notification {
  id: string;
  kind: NotificationKind;
  code: string;
  params: Record<string, unknown>;
  /** titleHidden — хранилище личного заперто, название не прочесть. */
  chat: { id: string; title: string | null; titleHidden: boolean; system: boolean };
  messageId: string;
  createdAt: string;
  read: boolean;
}
/** Непрочитанные, каждый не больше 100. */
export interface NotificationCounters {
  answers: number;
  system: number;
}
export interface NotificationsPage {
  notifications: Notification[];
  nextCursor: string | null;
}
const NOTIFICATIONS_API = '/api/notifications';
export const getNotifications = (query: { kind: NotificationKind; unread: boolean; cursor?: string }): Promise<NotificationsPage> => {
  const params = new URLSearchParams({ kind: query.kind });
  if (query.unread) params.set('unread', '1');
  if (query.cursor) params.set('cursor', query.cursor);
  return call(`${NOTIFICATIONS_API}?${params.toString()}`);
};
export const getNotificationCounters = (): Promise<NotificationCounters> => call(`${NOTIFICATIONS_API}/counters`);
/** Отметить прочитанным всё: и ответы, и системные. */
export const readAllNotifications = async (): Promise<NotificationCounters> =>
  (await postJson<{ counters: NotificationCounters }>(`${NOTIFICATIONS_API}/read-all`, {})).counters;
/** Чат прочитан до этого сообщения: уведомления о нём и о более ранних гаснут везде. */
export const putChatRead = async (chatId: string, messageId: string): Promise<NotificationCounters> =>
  (await putJson<{ counters: NotificationCounters }>(`${chatOne(chatId)}/read`, { messageId })).counters;

/** Роли и доступ к базе (карточка 5.3), договор сервера — #249 (7944385062, 7944775341, 7945359239). */
export type UploadKind = 'file' | 'record';
export interface RoleRights {
  createCategories: boolean;
  assignCategories: boolean;
  grantAccess: boolean;
  /** Получать уведомления безопасности (карточка 5.8). */
  securityNotices?: boolean;
  /** Создавать скиллы и артефакты (Т11.37; карточка 6.1). */
  createSkills?: boolean;
}
export interface Role {
  id: string;
  /** Роль из коробки: имя на экране — по коду, на языке человека. */
  builtin: 'master' | 'user' | null;
  name: string;
  people: number;
  rights: RoleRights;
  upload: UploadKind[];
  /** Открытые роли категории; подкатегории открыты вместе с ними (Т16.31). */
  categoryIds: string[];
  /** Какие категории получает загруженное ролью (Т11.18). */
  uploadCategoryIds: string[];
}
export interface RoleAccess {
  categoryIds?: string[];
  upload?: UploadKind[];
  uploadCategoryIds?: string[];
}

const send = <T>(method: 'POST' | 'PUT' | 'PATCH', path: string, body: unknown): Promise<T> =>
  call<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
/** Запрос, на который сервер отвечает 204 без тела. */
const sendEmpty = async (method: 'PUT' | 'DELETE', path: string, body?: unknown): Promise<void> => {
  await checked(path, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
};

const ROLES = '/api/system/roles';
export const getRoles = async (): Promise<Role[]> => (await call<{ items: Role[] }>(ROLES)).items;
export const postRole = (name: string): Promise<Role> => send('POST', ROLES, { name });
export const patchRole = (id: string, patch: { name?: string; rights?: Partial<RoleRights> }): Promise<Role> => send('PATCH', `${ROLES}/${id}`, patch);
export const deleteRole = (id: string): Promise<void> => sendEmpty('DELETE', `${ROLES}/${id}`);
/** Каждый названный список — целиком. */
export const putRoleAccess = (id: string, access: RoleAccess): Promise<Role> => send('PUT', `${ROLES}/${id}/access`, access);
export const putPersonRole = (personId: string, roleId: string): Promise<void> => sendEmpty('PUT', `/api/people/${personId}/role`, { roleId });

export type CategoryVisibility = 'personal' | 'hidden' | 'public';
export interface Category {
  id: string;
  name: string;
  /** null — корень или родитель человеку не виден. */
  parentId: string | null;
  /** Своя видимость; null — действует ближайшая сверху. */
  visibility: CategoryVisibility | null;
  own: boolean;
  canAssign: boolean;
  /** Поставить на свой скилл, процесс или артефакт: права присваивать не нужно (Т16.49; карточка 6.1). */
  canAssignOwn?: boolean;
  canCreateSub: boolean;
  canEdit: boolean;
}
export interface CategoryPerson {
  id: string;
  email: string;
  assign: boolean;
  createSub: boolean;
}

const CATEGORIES = '/api/categories';
export const getCategories = async (): Promise<Category[]> => (await call<{ items: Category[] }>(CATEGORIES)).items;
export const postCategory = (input: { name: string; parentId: string | null; visibility: CategoryVisibility | null }): Promise<Category> =>
  send('POST', CATEGORIES, input);
export const patchCategory = (
  id: string,
  patch: { name?: string; visibility?: CategoryVisibility | null; parentId?: string | null },
): Promise<Category> => send('PATCH', `${CATEGORIES}/${id}`, patch);
/** things — сколько вещей останется без категории: число, которое человек увидел и подтвердил. */
export const deleteCategory = (id: string, things?: number): Promise<void> =>
  sendEmpty('DELETE', `${CATEGORIES}/${id}${things === undefined ? '' : `?things=${things}`}`);
export const getCategoryPeople = async (id: string): Promise<CategoryPerson[]> =>
  (await call<{ items: CategoryPerson[] }>(`${CATEGORIES}/${id}/people`)).items;
export const putCategoryPerson = (id: string, personId: string, rights: { assign: boolean; createSub: boolean }): Promise<void> =>
  sendEmpty('PUT', `${CATEGORIES}/${id}/people/${personId}`, rights);
export const deleteCategoryPerson = (id: string, personId: string): Promise<void> => sendEmpty('DELETE', `${CATEGORIES}/${id}/people/${personId}`);

// Файлы (карточка 5.7; сервер 5.2 — #250 7944301976, 7944321067; состояние — 5.8, #265).
/** Пределы сервера (FILE_LIMITS шва): экран говорит о них до загрузки. */
export const FILE_MAX_BYTES = 50 * 1024 * 1024;
export const FILES_PER_MESSAGE = 10;
export interface UploadedFile {
  id: string;
  name: string;
  sizeBytes: number;
  mime: string;
  state: FileState;
  createdAt: string;
}
export interface FileCard extends UploadedFile {
  authorId: string;
  chatId: string | null;
  ask?: boolean;
  /** Личный файл: приходит только хозяину (5.26). */
  personal?: boolean;
  /** Личным не закрыт целиком: открыт через «Поделиться» (Т16.65) или показывает всем название (Т16.69); хозяин может вернуть. */
  canMakePersonal?: boolean;
  /** Название своего личного файла видят все, до «Поделиться» и после (Т16.69); нет поля — закрыто. Только хозяину. */
  titleForAll?: boolean;
}
const FILES_API = '/api/files';
export type FileOriginAnswer = 'personal' | 'work';
/** Один ответ на все файлы (5.15); хоть один уже не ждёт ответа — 409 answered, и не меняется ни один. */
export const answerFileOrigin = async (ids: readonly string[], answer: FileOriginAnswer): Promise<void> => {
  await checked(`${FILES_API}/origin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, answer }) });
};
const fileOne = (id: string): string => `${FILES_API}/${encodeURIComponent(id)}`;
export const getFile = (id: string): Promise<FileCard> => call(fileOne(id));
export const deleteFile = (id: string): Promise<void> => sendEmpty('DELETE', fileOne(id));
export const fileContentPath = (id: string, view = false): string => `${fileOne(id)}/content${view ? '?view=1' : ''}`;
/** Загрузка с ходом: fetch хода отправки не сообщает, поэтому XMLHttpRequest. onProgress — от 0 до 1. */
const sendFile = (address: string, file: File, onProgress: (part: number) => void, signal: AbortSignal): Promise<UploadedFile> =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', address);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      const body = xhr.response as (UploadedFile & { error?: unknown }) | null;
      if (xhr.status === 201 && body) resolve(body);
      else if (xhr.status === 401) reject(new NotSignedIn());
      else reject(new ApiError(xhr.status, typeof body?.error === 'string' ? body.error : 'error'));
    };
    xhr.onerror = () => reject(new Error('network'));
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
export const uploadFile = (chatId: string, file: File, onProgress: (part: number) => void, signal: AbortSignal): Promise<UploadedFile> =>
  sendFile(`${chatOne(chatId)}/files?name=${encodeURIComponent(file.name)}`, file, onProgress, signal);
/** Файл прямо в базу (сервер 5.6, #268). Чего нет в place, то решает роль: её категории и их видимость. */
export const uploadToBase = (
  file: File,
  place: { visibility: CategoryVisibility | null; categoryIds: readonly string[] },
  onProgress: (part: number) => void,
  signal: AbortSignal,
): Promise<UploadedFile> => {
  const params = new URLSearchParams({ name: file.name });
  if (place.visibility !== null) params.set('visibility', place.visibility);
  for (const id of place.categoryIds) params.append('categoryId', id);
  return sendFile(`${FILES_API}?${params.toString()}`, file, onProgress, signal);
};

// Вещь и доступ к ней (карточка 5.7; сервер 2.1 и 5.5 — #253 7945444432, 7945596812).
export interface Person {
  id: string;
  email: string;
}
export interface ThingRef {
  id: string;
  kind: string;
  title: string;
}
export interface Thing extends ThingRef {
  authorId: string;
  createdAt: string;
  visibility?: CategoryVisibility;
}
export interface AccessRequest {
  id: string;
  thing: ThingRef;
  requester: Person;
  state: 'open' | 'granted' | 'denied';
  createdAt: string;
  decidedAt: string | null;
  decidedBy: Person | null;
}
/** Вещь, которую человек видит названием, но не открывает, и его открытый запрос. */
export interface ClosedThing {
  thing: ThingRef;
  request: AccessRequest | null;
}
export interface ThingGrant {
  person: Person;
  grantedAt: string;
  grantedBy: Person | null;
  byRequest: boolean;
}
const thingOne = (id: string): string => `/api/things/${encodeURIComponent(id)}`;
/** Вещь; closed: null — скрыта или её нет, отличить нельзя. Прочие отказы — исключением. */
export async function openThing(id: string): Promise<{ thing: Thing } | { closed: ClosedThing | null }> {
  try {
    return { thing: await call<Thing>(thingOne(id)) };
  } catch (err) {
    return { closed: closedThing(err) };
  }
}
/** Закрытая вещь из отказа; прочие отказы — исключением дальше. */
function closedThing(err: unknown): ClosedThing | null {
  if (!(err instanceof ApiError) || (err.status !== 403 && err.status !== 404)) throw err;
  const body = err.body as { thing?: ThingRef; request?: AccessRequest | null } | undefined;
  return err.status === 403 && body?.thing ? { thing: body.thing, request: body.request ?? null } : null;
}
export const askAccess = async (thingId: string): Promise<AccessRequest> =>
  (await postJson<{ request: AccessRequest }>(`${thingOne(thingId)}/access-requests`, {})).request;
export const getThingGrants = async (thingId: string): Promise<ThingGrant[]> => (await call<{ items: ThingGrant[] }>(`${thingOne(thingId)}/access`)).items;
/** offerPersonal — доступ забран у последнего: чат остался открыт Мастеру, можно вернуть «личное» (5.15, Т05.31). */
export async function revokeAccess(thingId: string, personId: string): Promise<{ offerPersonal: boolean }> {
  const res = await checked(`${thingOne(thingId)}/access/${encodeURIComponent(personId)}`, { method: 'DELETE' });
  return { offerPersonal: res.status === 200 && ((await res.json()) as { offer?: unknown }).offer === 'personal' };
}
/** Кто увидит вещь (5.14, 5.15): роли поимённо, люди числом. */
export interface Seen {
  author: Person;
  master: boolean;
  roles: { id: string; name: string; builtin: Role['builtin']; people: number }[];
  people: number;
  title: boolean;
  everyone: boolean;
}
export type OpeningHistory = 'all' | 'new';
/** read — «обычно»: ответы, для которых агент читал другой личный чат или личный файл; any — «строго»: и те, где о них была строка в памяти. */
export type HideAnswers = 'read' | 'any';
/** Ответы агента, которые закроются: всего при каждом способе и из них при любом — опора не записана. */
export interface HiddenAnswers {
  total: number;
  hidden: Record<HideAnswers, number>;
  unknown: number;
}
// У файла (5.26) приходят только visibility, seenAfter, named и confirm: считать в нём нечего.
/** Что откроется и кому, если подтвердить (5.15, Т05.27); confirm: null — сначала выбрать, что открыть (Т05.34). */
export interface OpeningNotice {
  visibility: 'public' | 'hidden';
  history: OpeningHistory | null;
  seenAfter: Seen;
  named: Person[];
  messages: number;
  files: number;
  personalFiles: number;
  /** Файл отмечают «публичным»: название увидят все (Т16.69). */
  titleForAll?: boolean;
  hide?: HideAnswers;
  answers?: HiddenAnswers;
  /** О скольких других личных чатах и личных файлах строка остаётся в открытых ответах. */
  mentioned?: { chats: number; files: number };
  confirm: string | null;
}
export interface Opening {
  history?: OpeningHistory;
  hide?: HideAnswers;
  confirm?: string;
}
export const patchVisibility = (thingId: string, visibility: CategoryVisibility, opening: Opening = {}): Promise<Thing> =>
  send('PATCH', thingOne(thingId), { visibility, ...opening });
/** Сменить способ у открытого чата: со «строго» на «обычно» — с предупреждением. */
export const patchHide = (thingId: string, hide: HideAnswers, confirm?: string): Promise<Thing> =>
  send('PATCH', thingOne(thingId), { hide, ...(confirm === undefined ? {} : { confirm }) });
export const shareThing = (thingId: string, email: string, opening: Pick<Opening, 'hide' | 'confirm'> = {}): Promise<{ person: Person }> =>
  send('POST', `${thingOne(thingId)}/access`, { email, ...opening });
const requestOne = (id: string): string => `/api/access-requests/${encodeURIComponent(id)}`;
export const getAccessRequest = async (id: string): Promise<AccessRequest> => (await call<{ request: AccessRequest }>(requestOne(id))).request;
/** Дать доступ к личному файлу с открытым названием — то же «Поделиться»: без confirm сервер отвечает предупреждением (Т16.69). */
export const answerAccessRequest = async (id: string, answer: 'grant' | 'deny', confirm?: string): Promise<AccessRequest> =>
  (await postJson<{ request: AccessRequest }>(`${requestOne(id)}/${answer}`, confirm === undefined ? {} : { confirm })).request;

// Скиллы (карточка 6.56; сервер 6.1 — #292 7960010007, 7963018365).
export interface SkillItem extends Thing {
  author: Person;
  mine: boolean;
  /** Правит имя и текст. */
  canEdit: boolean;
  visibility: CategoryVisibility;
  /** Только категории, которые смотрящий видит. */
  categoryIds: string[];
  updatedAt: string;
  /** Смотрящий отметил его себе «всегда» (6.61). */
  always?: boolean;
  /** Знаков текста: по ним считается, поместится ли скилл (6.65); в списке — с 6.78, 0 — скилл пуст. */
  chars?: number;
}
export interface Skill extends SkillItem {
  text: string;
  /** Номер правки: по нему сервер узнаёт, что скилл успели изменить. */
  revision: number;
  /** «Когда применять» (Т10.47). Поля нет — сервер старше 6.51. */
  whenToUse?: string | null;
  /** Сколько слов скилл добавит в запрос (6.61). Поля нет — отметок «всегда» сервер не знает. */
  words?: number;
  /** Поместится ли вместе с уже отмеченными. */
  willFit?: boolean;
  checks?: { title: string; everyAnswer: boolean }[];
}
export interface SkillPatch {
  revision: number;
  title?: string;
  text?: string;
  whenToUse?: string;
}
const SKILLS_API = '/api/skills';
const skillOne = (id: string): string => `${SKILLS_API}/${encodeURIComponent(id)}`;
export const getSkills = (query: { mine: boolean; q: string; cursor: string | null }): Promise<{ items: SkillItem[]; next: string | null }> => {
  const params = new URLSearchParams();
  if (query.mine) params.set('mine', 'true');
  if (query.q !== '') params.set('q', query.q);
  if (query.cursor !== null) params.set('cursor', query.cursor);
  return call(`${SKILLS_API}?${params.toString()}`);
};
/** Скилл; closed — как у вещи: 403 с названием и запросом, 404 — null. */
export const openSkill = async (id: string): Promise<{ skill: Skill } | { closed: ClosedThing | null }> => {
  try {
    return { skill: await call<Skill>(skillOne(id)) };
  } catch (err) {
    return { closed: closedThing(err) };
  }
};
export const postSkill = (input: { title: string; text: string; categoryIds: string[]; visibility?: CategoryVisibility; whenToUse?: string }): Promise<Skill> =>
  send('POST', SKILLS_API, input);
/** Своя отметка «всегда» (6.61, Т07.53); id нет у закрытого и удалённого, имя есть: отмечал он сам. */
export interface AlwaysSkill {
  key: string;
  id?: string;
  title: string;
  owner?: string;
  state: 'on' | 'closed' | 'deleted' | 'no-room';
  words: number;
}
export interface AlwaysSkills {
  items: AlwaysSkill[];
  words: number;
  /** Знаков у действующих и предел на один запрос. */
  chars: number;
  charsMax: number;
}
const ALWAYS_API = `${SKILLS_API}/always`;
export const getAlwaysSkills = (): Promise<AlwaysSkills> => call(ALWAYS_API);
export const setAlways = async (id: string): Promise<{ warning?: string }> => {
  const res = await checked(`${skillOne(id)}/always`, { method: 'PUT' });
  return res.status === 204 ? {} : ((await res.json()) as { warning?: string });
};
export const removeAlways = (ref: string): Promise<void> => sendEmpty('DELETE', `${ALWAYS_API}/${encodeURIComponent(ref)}`);
/** Снять скилл себе в этом чате и вернуть (Т07.35, Т07.56); ref — key или id. Ответ — свой список чата: по нему ключ сводится с id. */
const switchSkill = async (method: 'PUT' | 'DELETE', chatId: string, ref: string): Promise<{ key: string; id?: string }[]> =>
  ((await (await checked(`${chatOne(chatId)}/skills/${encodeURIComponent(ref)}/off`, { method })).json()) as { items: { key: string; id?: string }[] }).items;
export const skipSkill = (chatId: string, ref: string) => switchSkill('PUT', chatId, ref);
export const returnSkill = (chatId: string, ref: string) => switchSkill('DELETE', chatId, ref);
/** Свой скилл в этом чате (Т07.56). source agent — его брал сам агент, а человек снял; off — снят здесь. */
export interface ChatSkill extends Omit<AlwaysSkill, 'state'> {
  source: 'here' | 'always' | 'agent';
  state: AlwaysSkill['state'] | 'off';
}
export interface ChatSkills extends Omit<AlwaysSkills, 'items'> {
  items: ChatSkill[];
}
export const getChatSkills = (chatId: string): Promise<ChatSkills> => call(`${chatOne(chatId)}/skills`);
/** Включить себе «в этом агенте» (Т10.06). */
export const turnOnSkill = async (chatId: string, id: string): Promise<void> => {
  await checked(`${chatOne(chatId)}/skills/${encodeURIComponent(id)}`, { method: 'PUT' });
};
export const patchSkill = (id: string, patch: SkillPatch): Promise<Skill> => send('PATCH', skillOne(id), patch);

// База знаний (карточка 5.12; сервер 5.6 — #268, типы 5.10 — #272, сообщения чатов 5.11 — #274).
export type FileSource = 'chat-upload' | 'base-upload' | 'agent' | 'connector';
export interface BaseThing {
  access: true;
  id: string;
  kind: string;
  type: string;
  subtype: string | null;
  /** null — название личного сейчас не раскрыть или его нет. */
  title: string | null;
  author: Person;
  createdAt: string;
  categoryIds: string[];
  visibility: CategoryVisibility;
  file: { mime: string; sizeBytes: number; source: FileSource } | null;
}
export interface BaseFound extends BaseThing {
  match: 'title' | 'text' | null;
  snippet: string | null;
  /** Чат в архиве (6.118). */
  archived?: true;
}
/** Закрытая вещь: видна только названием (Т11.23). */
export interface BaseClosed {
  access: false;
  id: string;
  kind: string;
  type: string;
  subtype: string | null;
  title: string;
}
export interface BaseMessage {
  access: true;
  kind: 'message';
  chatId: string;
  messageId: string;
  title: string | null;
  role: 'person' | 'agent';
  createdAt: string;
  match: 'text';
  snippet: string;
  /** Чат в архиве (6.118). */
  archived?: true;
}
export type BaseItem = BaseFound | BaseClosed | BaseMessage;
export interface BasePage {
  items: BaseItem[];
  next: string | null;
  /** locked — хранилище личного заперто, по нему не искали; partial — просмотрено не всё. */
  personal: 'ok' | 'locked' | 'partial';
}
export interface BaseCard extends BaseThing {
  /** Чат рождения; null — его нет или смотрящему он закрыт. */
  chatId: string | null;
}
/** Текст, извлечённый из файла: none — прочитать не вышло, truncated — отдано начало. */
export interface BaseText {
  state: 'ready' | 'pending' | 'none' | 'truncated';
  text: string | null;
}
export interface Subtype {
  code: string;
  names: { en: string; uk: string };
  builtin: boolean;
}
const BASE_API = '/api/base';
const baseOne = (id: string): string => `${BASE_API}/${encodeURIComponent(id)}`;
export const searchBase = (params: URLSearchParams): Promise<BasePage> => call(`${BASE_API}?${params.toString()}`);
export const getBaseCard = (id: string): Promise<BaseCard> => call(baseOne(id));
export const getBaseText = (id: string): Promise<BaseText> => call(`${baseOne(id)}/text`);
/** Подтипы документов: коробочные и добавленные Мастером. */
export const getSubtypes = async (): Promise<Subtype[]> =>
  (await call<{ items: { code: string; subtypes: Subtype[] }[] }>('/api/types')).items.find((x) => x.code === 'document')?.subtypes ?? [];

const SUBTYPES_API = '/api/system/types/document/subtypes';
export const postSubtype = (names: Subtype['names']): Promise<Subtype> => send('POST', SUBTYPES_API, { names });
export const patchSubtype = (code: string, names: Partial<Subtype['names']>): Promise<Subtype> => send('PATCH', `${SUBTYPES_API}/${encodeURIComponent(code)}`, { names });

/** Предложение агента (карточка 5.13; сервер 5.10 — #272): все поля собирает сервер, слов модели в них нет. */
export interface Audience {
  /** Мастер открывает всё, кроме личного. */
  master: boolean;
  roles: { id: string; name: string; builtin: Role['builtin'] }[];
  /** Со сколькими людьми вещью поделились. */
  people: number;
  /** Остальные видят её название. */
  title: boolean;
}
export interface CategoryPath {
  id: string;
  path: string;
}
export interface Proposal {
  id: string;
  kind: 'put' | 'change';
  state: 'open' | 'accepted' | 'declined' | 'expired';
  /** null — вещи больше нет или она человеку закрыта. */
  thing: { id: string; kind: string; title: string; type: string; subtype: string | null } | null;
  categories: CategoryPath[];
  categoriesNow: CategoryPath[];
  visibility: CategoryVisibility;
  seenNow: Audience;
  seenAfter: Audience;
  expiresAt: string;
  /** Что получилось: сама вещь или её рабочая копия. */
  resultId: string | null;
}
export type ProposalAnswer = { answer: 'no' } | { answer: 'yes'; categoryIds?: string[]; visibility?: CategoryVisibility };
export const answerProposal = async (chatId: string, id: string, answer: ProposalAnswer): Promise<Proposal> =>
  (await postJson<{ proposal: Proposal }>(`${chatOne(chatId)}/proposals/${encodeURIComponent(id)}`, answer)).proposal;
