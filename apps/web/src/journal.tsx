// Э87 Журнал (карточка 2.2; Т13.03, Т13.04, Т13.07): лента, поиск, фильтры «кто», «что», «когда», запись справа.
// Только просмотр: на экране нет действий правки, удаления и отката. «Объяснение» и ссылки в транскрипт — этап 3.
// Договор data-testid с приёмочными тестами: #74, комментарии 7680251131 и 7680255927.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { getJournal, getSubtypes, type JournalEntry, type JournalFilters, type Subtype } from './api';
import { useApp } from './app-context';
import { isKey, type Key } from './i18n';
import { CHAT_PREFIX } from './chat';
import { Page } from './layout';
import { navigate } from './router';

/** Виды действий этапа 2 — значения фильтра «что» (как JOURNAL_ACTIONS в @system/db). */
export const JOURNAL_ACTIONS = [
  'install.completed',
  'auth.sign-in',
  'auth.sign-out',
  'auth.sign-in-failed',
  'invite.created',
  'invite.accepted',
  'settings.changed',
  'auth.recovered',
  'install.recovery-code-reissued',
  'auth.recovery-code-revoked',
  'auth.password-changed',
  'llm-connection.created',
  'llm-connection.deleted',
  'llm-connection.default-model-changed',
  'llm-connection.role-changed',
  'llm-connection.limit-changed',
  'llm-connection.shared',
  'llm-connection.unshared',
  'llm-connection.person-limit-changed',
  'llm-price.changed',
  'llm-price.deleted',
  'thing.created',
  'chat.model-changed',
  'chat.opened',
  'chat.task-edited',
  'chat.archived',
  'chat.unarchived',
  'agent.changed',
  'thing.changed',
  'thing.access-granted',
  'thing.access-revoked',
  'access.requested',
  'access.denied',
  'category.created',
  'category.changed',
  'category.deleted',
  'category.right-granted',
  'category.right-revoked',
  'role.created',
  'role.changed',
  'role.deleted',
  'role.assigned',
  'role.access-changed',
  'job.queued',
  'job.failed',
  'job.completed',
  'personal-key.created',
  'personal-key.opened',
  'personal-key.open-failed',
  'personal-key.foreign',
  'backup.completed',
  'backup.failed',
  'memory.read',
  'memory.setting-changed',
  'skill.taken',
  'skill.always-on',
  'skill.always-off',
  'skill.here-on',
  'skill.here-off',
  'skill.skipped',
  'skill.returned',
  'file.uploaded',
  'file.downloaded',
  'file.deleted',
  'file.blocked',
  'agent.proposed',
  'agent.declined',
  'subtype.created',
  'subtype.changed',
  'category.proposed',
  'category.proposal-declined',
  'chat.shared',
  'chat.made-personal',
  'chat.answer-opened',
  'chat.answer-closed',
  'file.origin-answered',
  'file.shared',
  'file.made-personal',
  'code.started',
  'code.finished',
  'repository.connected',
  'repository.key-replaced',
  'repository.disconnected',
] as const;

/**
 * Закрытые списки Системы, которые журнал хранит кодами (решение тимлида по #76): имена полей «было → стало»,
 * их значения, виды объектов и «через кого». Экран переводит их по словарю (EN и UK); то, что ввёл человек
 * (почта, имя), показывается как есть; кода без перевода показывается сам код.
 */
export const JOURNAL_FIELDS = [
  'how',
  'chat',
  'task',
  'places',
  'session',
  'sessions',
  'master',
  'installer',
  'access',
  'backup',
  'reason',
  'invitee',
  'invitation',
  'previous-invitation',
  'account',
  'mail-host',
  'mail-port',
  'mail-user',
  'mail-from',
  'mail-certificate',
  'mail-key',
  'second-step',
  'google-client-id',
  'google-secret',
  'microsoft-client-id',
  'microsoft-secret',
  'meeting-language',
  'brand-color',
  'logo',
  'kind',
  'title',
  'visibility',
  'categories',
  'shared-with',
  'requester',
  'request',
  'name',
  'parent',
  'job',
  'state',
  'attempt',
  'schedule',
  'backup-name',
  'backup-size',
  'backup-kind',
  'backup-endpoint',
  'backup-bucket',
  'backup-prefix',
  'backup-access-id',
  'backup-secret',
  'cleanup-error',
  'backup-vault',
  'vault-reason',
  'provider',
  'model',
  'role',
  'cause',
  'connection',
  // Лимит трат и таблица цен (карточка 3.9): суммы — целые микродоллары (µUSD), цены — µUSD за миллион единиц.
  'limit',
  'period',
  // Выдача своего подключения (карточка 3.10): кому выдано — почта человека.
  'grantee',
  'input',
  'output',
  'cachedInput',
  'cacheWrite',
  'tierThreshold',
  'tierInput',
  'tierOutput',
  'tierCachedInput',
  'tierCacheWrite',
  // Обращение модели к инструменту «достать запись» (3.13): ссылка на запись (как есть) и итог.
  'ref',
  'result',
  // Личная настройка памяти агента (5.37).
  'personal-chats',
  // Агент (3.14): подсказка — только отметка «есть / нет» (текст личный), источник переноса — id агента.
  'prompt',
  'source',
  // Скилл (6.1, 6.87): о тексте, «когда применять» и признаках — только отметка «задано / заменено / нет».
  'text',
  'when-to-use',
  'signs',
  // Версия скилла (6.3): номер новой и той, чей текст вернули.
  'version',
  'restored-from',
  // Файл (5.2): тип и размер; файлы людей в копии.
  'mime',
  'sizeBytes',
  'backup-files',
  'files-reason',
  // Роли и категории (5.1): права и виды загрузки — «включено / выключено».
  'create-categories',
  'assign-categories',
  'grant-access',
  'security-notices',
  'create-skills',
  'upload-file',
  'upload-record',
  'upload-categories',
  'things-left',
  // Файл не прошёл проверку (5.8): вид угрозы и название сигнатуры.
  'threat',
  'threat-name',
  // Агент и база (5.10): номер предложения, тип и подтип вещи; названия подтипа.
  'proposal',
  'proposed-by',
  'type',
  'subtype',
  'en',
  'uk',
  // Личный чат и файл из него (5.15): сколько открылось и сколько доступов снято; ответ «личное или рабочее».
  'messages',
  'files',
  'accesses',
  'history',
  'hide',
  'answers',
  'origin',
  // Агент считает кодом (6.67): номера файлов, сколько шёл запуск.
  'source-files',
  'made-files',
  'duration-ms',
] as const;
export const JOURNAL_VALUES = [
  'read',
  'any',
  'put',
  'change',
  'document',
  'image',
  'report',
  'regulation',
  'procedure',
  'book',
  'article',
  'chosen',
  'prescribed',
  'named',
  'mode',
  'always',
  'here',
  'none',
  'open',
  'closed',
  'lost',
  'recovering',
  'restored',
  'valid',
  'replaced',
  'wrong-email-or-password',
  'wrong-login-code',
  'login-closed',
  'too-many-attempts',
  'used',
  'revoked',
  'created',
  'set',
  'on',
  'off',
  'en',
  'uk',
  'record',
  'file',
  'chat',
  'project',
  'process',
  'skill',
  'artifact',
  'agent',
  'personal',
  'public',
  'hidden',
  'active',
  'retry',
  'failed',
  'completed',
  'interrupted',
  'absent',
  'foreign',
  'server',
  's3',
  'included',
  'skipped',
  'old-policy',
  'unavailable',
  'write-failed',
  'main',
  'secondary',
  'person',
  'main-deleted',
  'share-revoked',
  'day',
  'month',
  'found',
  'denied',
  'missing',
  'role-master',
  'role-user',
  'program',
  'macro',
  'archive',
  'virus',
  'work',
  'all',
  'new',
  'code-ok',
  'code-error',
  'code-time',
  'code-memory',
  'code-output',
  'code-input',
  'code-failed',
  'code-busy',
  'code-unavailable',
  'code-stopped',
  'line',
  'fact',
] as const;
export const JOURNAL_OBJECTS = ['session', 'installation', 'user', 'invitation', 'setting', 'thing', 'category', 'job', 'personal-key', 'backup', 'llm-connection', 'llm-price', 'role', 'subtype'] as const;
/** Какая настройка установки изменена (объект «настройка», его код). */
export const JOURNAL_SETTINGS = ['mail', 'login', 'login-google', 'login-microsoft', 'appearance', 'backup-target', 'agent-memory'] as const;
export const JOURNAL_VIA = ['agent', 'process', 'system'] as const;
/** Так хранилище журнала заменяет секрет (HIDDEN в @system/db). */
export const JOURNAL_HIDDEN = '[hidden]';

interface Inputs {
  search: string;
  who: string;
  action: string;
  from: string;
  to: string;
}

const EMPTY: Inputs = { search: '', who: '', action: '', from: '', to: '' };

/** Поле date или datetime-local (время браузера) → ISO; «по» — до конца минуты или дня включительно. */
export function toIso(value: string, end: boolean): string | undefined {
  if (value.trim() === '') return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(dateOnly ? `${value}T00:00` : value);
  if (Number.isNaN(d.getTime())) return undefined;
  if (end) d.setTime(d.getTime() + (dateOnly ? 86_400_000 : 60_000) - 1);
  return d.toISOString();
}

export function toFilters(i: Inputs): JournalFilters {
  const f: JournalFilters = {};
  if (i.search.trim()) f.search = i.search.trim();
  if (i.who.trim()) f.who = i.who.trim();
  if (i.action) f.action = i.action;
  const from = toIso(i.from, false);
  const to = toIso(i.to, true);
  if (from) f.from = from;
  if (to) f.to = to;
  return f;
}

type Tr = (k: Key) => string;

/** Код из закрытого списка → строка на языке человека; нет перевода — сам код. */
export function label(tr: Tr, kind: 'action' | 'field' | 'value' | 'object' | 'via' | 'setting', code: string): string {
  const key = `${kind}.${code}`;
  return isKey(key) ? tr(key) : code;
}

const actionLabel = (tr: Tr, action: string): string => label(tr, 'action', action);

/** Подтип документа в записи — код; человеку показывается его нынешнее название (5.13). */
type SubtypeNames = ReadonlyMap<string, string> | null;
const NO_NAMES: SubtypeNames = new Map();
/** Названия ещё идут (null) — многоточие, а не код на долю секунды; названия нет — код. */
const subtypeName = (code: string, subtypes: SubtypeNames): string => (subtypes === null ? '…' : (subtypes.get(code) ?? code));
const named = (name: string, value: unknown, subtypes: SubtypeNames): unknown => (name === 'subtype' && typeof value === 'string' ? subtypeName(value, subtypes) : value);

/** Объект записи: вид переводится; у настройки переводится и её код, у остальных id показывается как есть. */
export function objectLabel(tr: Tr, object: { type: string; id: string | null }, subtypes: SubtypeNames = NO_NAMES): string {
  const kind = label(tr, 'object', object.type);
  if (object.id === null || object.id === '') return kind;
  return `${kind}: ${object.type === 'setting' ? label(tr, 'setting', object.id) : object.type === 'subtype' ? subtypeName(object.id, subtypes) : object.id}`;
}

/** Значение «было → стало»: код закрытого списка переводится, введённое человеком — как есть. */
export function showValue(tr: Tr, value: unknown): string {
  if (value === undefined || value === null || value === '') return tr('journalNothing');
  if (value === JOURNAL_HIDDEN) return tr('journalHidden');
  if (typeof value === 'string') return label(tr, 'value', value);
  // Список введённого человеком (названия категорий вещи) — через запятую, как есть.
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
    return value.length === 0 ? tr('journalNothing') : value.join(', ');
  }
  return JSON.stringify(value);
}

function When(props: { iso: string; testId: string; lang: string }): ReactNode {
  const d = new Date(props.iso);
  return (
    <time dateTime={props.iso} data-testid={props.testId}>
      {d.toLocaleString(props.lang === 'uk' ? 'uk-UA' : 'en-GB')}
    </time>
  );
}

/** Запись справа: что изменилось, кто, когда. Только текст — ни кнопок, ни полей. */
/**
 * Место в переписке (3.16, Т13.05, Т13.06; экран — 3.23, #238): открыто — ссылка к чату и сообщению;
 * закрыто — одна строка без ссылки и без адреса; места нет — ничего.
 */
function Place({ place }: { place: JournalEntry['place'] }): ReactNode {
  const { tr } = useApp();
  if (!place) return null;
  if (!place.open) {
    return (
      <p className="hint journal-place" data-testid="journal-entry-place-closed">
        {tr('journalPlaceClosed')}
      </p>
    );
  }
  const to = `${CHAT_PREFIX}${encodeURIComponent(place.chatId)}${place.messageId ? `?message=${encodeURIComponent(place.messageId)}` : ''}`;
  return (
    <a
      className="journal-place"
      href={to}
      data-testid="journal-entry-place"
      data-chat={place.chatId}
      data-message={place.messageId ?? undefined}
      onClick={(ev) => {
        if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        ev.preventDefault();
        navigate(to);
      }}
    >
      {tr(place.messageId ? 'journalPlaceOpen' : 'journalPlaceChat')}
    </a>
  );
}

function Detail(props: { entry: JournalEntry; subtypes: SubtypeNames }): ReactNode {
  const { tr, lang } = useApp();
  const e = props.entry;
  const fields = Object.entries(e.change);
  return (
    <aside className="journal-detail" data-testid="journal-detail" aria-live="polite">
      <h2 data-testid="journal-detail-what">{actionLabel(tr, e.action)}</h2>
      <dl>
        <dt>{tr('journalWho')}</dt>
        <dd data-testid="journal-detail-who">{e.who}</dd>
        {e.via && (
          <>
            <dt>{tr('journalVia')}</dt>
            <dd>{`${label(tr, 'via', e.via.kind)}: ${e.via.label ?? e.via.id ?? ''}`}</dd>
          </>
        )}
        <dt>{tr('journalWhen')}</dt>
        <dd>
          <When iso={e.when} testId="journal-detail-when" lang={lang} />
        </dd>
        {e.object && (
          <>
            <dt>{tr('journalObject')}</dt>
            <dd>{objectLabel(tr, e.object, props.subtypes)}</dd>
          </>
        )}
        <dt>{tr('journalChange')}</dt>
        <dd data-testid="journal-detail-change">
          {fields.length === 0 ? (
            <p>{tr('journalNothing')}</p>
          ) : (
            <ul className="journal-fields">
              {fields.map(([name, c]) => (
                <li key={name}>
                  {label(tr, 'field', name)}: {showValue(tr, named(name, c.before, props.subtypes))} → {showValue(tr, named(name, c.after, props.subtypes))}
                </li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
    </aside>
  );
}

export function JournalScreen(): ReactNode {
  const { tr, lang } = useApp();
  const [inputs, setInputs] = useState<Inputs>(EMPTY);
  const [applied, setApplied] = useState<JournalFilters>({});
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [selected, setSelected] = useState<string | null>(null);
  const [types, setTypes] = useState<Subtype[] | null>(null);
  const subtypes = useMemo(() => types && new Map(types.map((s) => [s.code, s.names[lang]])), [types, lang]);
  // Ответ на устаревший запрос (фильтр сменился, пока шёл прошлый) не показывается.
  const seq = useRef(0);

  const load = useCallback((filters: JournalFilters, p: number) => {
    const my = ++seq.current;
    setState('loading');
    getJournal({ ...filters, ...(p > 1 ? { page: p } : {}) })
      .then((res) => {
        if (my !== seq.current) return;
        setEntries((prev) => (p > 1 ? [...prev, ...res.entries] : res.entries));
        setTotal(res.total);
        setPage(p);
        setState('ready');
      })
      .catch(() => {
        if (my === seq.current) setState('error');
      });
  }, []);

  useEffect(() => load(applied, 1), [applied, load]);

  const apply = (next: Inputs): void => {
    setInputs(next);
    setSelected(null);
    // Старая лента уходит сразу: пока идёт новый запрос, на экране нет строк, которые фильтр уже отсёк.
    setEntries([]);
    setTotal(0);
    setApplied(toFilters(next));
  };
  const onSubmit = (ev: FormEvent): void => {
    ev.preventDefault();
    apply(inputs);
  };
  // «Найти» — только когда введённое ещё не применено (Enter в поле делает то же).
  const dirty = JSON.stringify(toFilters(inputs)) !== JSON.stringify(applied);
  const filtered = Object.keys(applied).length > 0 || Object.values(inputs).some((v) => v !== '');
  const current = entries.find((e) => e.id === selected);
  // Названия подтипов нужны только записи о подтипе: до неё не спрашиваются. Не прочитались — в записи останется код.
  const asksNames = current !== undefined && (current.object?.type === 'subtype' || 'subtype' in current.change);
  useEffect(() => {
    if (!asksNames) return;
    let on = true;
    getSubtypes().then((list) => on && setTypes(list), () => on && setTypes((was) => was ?? []));
    return () => {
      on = false;
    };
  }, [asksNames]);

  return (
    <Page
      testId="journal-page"
      title={tr('journalTitle')}
      back={{ fallback: '/system', crumbs: [{ label: 'systemTitle', to: '/system' }, { label: 'journalTitle' }] }}
    >
      <form className="journal-filters" role="search" onSubmit={onSubmit}>
        <label className="journal-search">
          <span>{tr('journalSearch')}</span>
          <input
            type="search"
            data-testid="journal-search"
            value={inputs.search}
            onChange={(e) => setInputs({ ...inputs, search: e.target.value })}
          />
        </label>
        <label>
          <span>{tr('journalWho')}</span>
          <input
            type="text"
            inputMode="email"
            placeholder={tr('journalWhoHint')}
            data-testid="journal-filter-who"
            value={inputs.who}
            onChange={(e) => setInputs({ ...inputs, who: e.target.value })}
          />
        </label>
        <label>
          <span>{tr('journalWhat')}</span>
          <select data-testid="journal-filter-what" value={inputs.action} onChange={(e) => apply({ ...inputs, action: e.target.value })}>
            <option value="">{tr('journalWhatAll')}</option>
            {JOURNAL_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {actionLabel(tr, a)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{tr('journalFrom')}</span>
          <input type="datetime-local" data-testid="journal-filter-from" value={inputs.from} onChange={(e) => apply({ ...inputs, from: e.target.value })} />
        </label>
        <label>
          <span>{tr('journalTo')}</span>
          <input type="datetime-local" data-testid="journal-filter-to" value={inputs.to} onChange={(e) => apply({ ...inputs, to: e.target.value })} />
        </label>
        {dirty && (
          <button type="submit" className="primary" data-testid="journal-apply">
            {tr('journalApply')}
          </button>
        )}
        {filtered && (
          <button type="button" data-testid="journal-filter-reset" onClick={() => apply(EMPTY)}>
            {tr('journalReset')}
          </button>
        )}
      </form>
      <p className="hint">{tr('journalReadOnly')}</p>

      <div className="journal">
        <section className="journal-feed" aria-busy={state === 'loading'}>
          {state === 'error' && (
            <p role="alert" className="save-error" data-testid="journal-error">
              {tr('loadError')}
            </p>
          )}
          {state === 'ready' && entries.length === 0 && (
            <p className="empty" data-testid="journal-empty">
              {tr('journalEmpty')}
            </p>
          )}
          <ul className="journal-list">
            {entries.map((e) => (
              <li key={e.id} data-testid="journal-entry" data-id={e.id} data-action={e.action} className={e.id === selected ? 'selected' : undefined}>
                <button type="button" aria-expanded={e.id === selected} onClick={() => setSelected(e.id === selected ? null : e.id)}>
                  <span className="journal-what" data-testid="journal-entry-what">
                    {actionLabel(tr, e.action)}
                  </span>
                  <span className="journal-who" data-testid="journal-entry-who">
                    {e.who}
                  </span>
                  <When iso={e.when} testId="journal-entry-when" lang={lang} />
                </button>
                <Place place={e.place} />
              </li>
            ))}
          </ul>
          {state === 'ready' && entries.length < total && (
            <button type="button" data-testid="journal-more" onClick={() => load(applied, page + 1)}>
              {tr('journalMore')}
            </button>
          )}
        </section>
        {current ? <Detail entry={current} subtypes={subtypes} /> : <p className="journal-pick hint">{tr('journalPick')}</p>}
      </div>
    </Page>
  );
}
