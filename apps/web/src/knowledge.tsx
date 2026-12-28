// База знаний и поиск (карточка 5.12; Э60, Э63, Э65; Т04.03, Т04.05, Т11.23, Т16.09, Т16.35, Т16.37, Т16.38).
// Что человек находит, решает сервер (5.6, 5.11); здесь — слова и отбор в адресе, список, загрузка. Метки — #279 7952103763.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  FILE_MAX_BYTES,
  getCategories,
  getSubtypes,
  searchBase,
  uploadToBase,
  type BaseItem,
  type BasePage,
  type Category,
  type CategoryVisibility,
  type FileState,
  type Subtype,
} from './api';
import { treeRows, toggled } from './access-model';
import { useApp } from './app-context';
import {
  baseFail,
  baseQuery,
  baseUploadFail,
  filterFromUrl,
  filterToUrl,
  isFiltered,
  isMessage,
  isReadable,
  itemAddress,
  itemKey,
  joined,
  KNOWLEDGE_PATH,
  READER_PATH,
  readerPath,
  SUBTYPED,
  takeFocus,
  TYPE_OPTIONS,
  typeText,
  uploadErrorKey,
  type BaseErrorCode,
  type BaseFilter,
  type UploadError,
} from './base-model';
import { Link, Page } from './layout';
import { dateTime } from './llm-limits';
import { fill, sizeText } from './notification-text';
import { signedOut } from './notifications-context';
import { entryKey, replace, useSearch } from './router';
import { thingPath, watchFile } from './thing-model';

interface Listed {
  items: BaseItem[];
  next: string | null;
  personal: BasePage['personal'];
}
/** Список, с которого человек ушёл: «Назад» возвращает его на то же место, а не на первую страницу. */
let left: { key: string; filter: string; list: Listed; scroll: number } | null = null;
/** Вещь удалили: прежний список показал бы её снова. */
export const forgetList = (): void => {
  left = null;
};

export function KnowledgeScreen(): ReactNode {
  const { tr, me } = useApp();
  const search = useSearch();
  const filter = filterFromUrl(search);
  const address = filterToUrl(filter);
  const [categories, setCategories] = useState<Category[]>([]);
  const [subtypes, setSubtypes] = useState<Subtype[]>([]);
  const [uploading, setUploading] = useState(false);
  const [turn, setTurn] = useState(0);
  const refresh = useCallback(() => {
    forgetList();
    setTurn((n) => n + 1);
  }, []);
  const apply = (change: Partial<BaseFilter>): void => {
    const next = { ...filter, ...change };
    replace(filterToUrl(next.type === SUBTYPED ? next : { ...next, subtype: '' }));
  };

  useEffect(() => {
    let alive = true;
    // Отборы — дополнение: не прочитались (или сервер старше) — список работает без них.
    getCategories().then((list) => alive && setCategories(list), (err: unknown) => void signedOut(err));
    getSubtypes().then((list) => alive && setSubtypes(list), (err: unknown) => void signedOut(err));
    return () => {
      alive = false;
    };
  }, []);

  const canUpload = me.rights?.upload.includes('file') === true;
  const openUpload = (): void => setUploading(true);
  return (
    <Page testId="screen-knowledge" title={tr('tile_knowledge')} back={{ fallback: '/home', crumbs: [{ label: 'home', to: '/home' }, { label: 'tile_knowledge' }] }}>
      <div className="base-bar">
        <SearchBox key={filter.q} q={filter.q} onSearch={(q) => (q === filter.q ? refresh() : apply({ q }))} />
        <Link to={READER_PATH} className="button" testId="base-reader">
          {tr('reader')}
        </Link>
        {canUpload && !uploading && (
          <button type="button" className="primary" data-testid="base-upload" onClick={openUpload}>
            {tr('baseUpload')}
          </button>
        )}
      </div>
      {canUpload && uploading && <UploadForm categories={categories} onClose={() => setUploading(false)} onChanged={refresh} />}
      <List
        key={`${address} ${turn}`}
        filter={filter}
        address={address}
        subtypes={subtypes}
        filters={(authorEmail) => <Filters filter={filter} categories={categories} subtypes={subtypes} authorEmail={authorEmail} onChange={apply} />}
        onChange={apply}
        onRetry={refresh}
        onUpload={canUpload && !uploading ? openUpload : null}
      />
    </Page>
  );
}

function SearchBox({ q, onSearch }: { q: string; onSearch: (q: string) => void }): ReactNode {
  const { tr } = useApp();
  const [text, setText] = useState(q);
  const [empty, setEmpty] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (takeFocus()) input.current?.focus();
  }, []);
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    const word = text.trim();
    // Искать нечего и сбрасывать нечего: сказать, чего не хватает.
    setEmpty(word === '' && q === '');
    if (word === '' && q === '') input.current?.focus();
    else onSearch(word);
  };
  return (
    <form className="base-search" role="search" onSubmit={submit}>
      <input ref={input} type="search" data-testid="base-search" aria-label={tr('baseSearch')} placeholder={tr('baseSearch')} maxLength={200} value={text} onChange={(e) => {
        setText(e.target.value);
        setEmpty(false);
      }} />
      <button type="submit" data-testid="base-search-submit">
        {tr('baseFind')}
      </button>
      {empty && (
        <p className="hint" role="status" data-testid="base-search-hint">
          {tr('baseFindEmpty')}
        </p>
      )}
    </form>
  );
}

function Filters(props: {
  filter: BaseFilter;
  categories: Category[];
  subtypes: Subtype[];
  /** Почта выбранного автора, если она уже встретилась в списке. */
  authorEmail: string | null;
  onChange: (change: Partial<BaseFilter>) => void;
}): ReactNode {
  const { filter, onChange } = props;
  const { tr, lang } = useApp();
  const other = filter.author !== '' && filter.author !== 'me';
  return (
    <div className="base-filters">
      <label>
        {tr('baseType')}
        <select data-testid="base-filter-type" value={filter.type} onChange={(e) => onChange({ type: e.target.value })}>
          <option value="">{tr('baseAny')}</option>
          {TYPE_OPTIONS.map((x) => (
            <option key={x} value={x}>
              {typeText(x, null, [], lang)}
            </option>
          ))}
        </select>
      </label>
      {filter.type === SUBTYPED && props.subtypes.length > 0 && (
        <label>
          {tr('baseSubtype')}
          <select data-testid="base-filter-subtype" value={filter.subtype} onChange={(e) => onChange({ subtype: e.target.value })}>
            <option value="">{tr('baseAny')}</option>
            {props.subtypes.map((s) => (
              <option key={s.code} value={s.code}>
                {s.names[lang]}
              </option>
            ))}
          </select>
        </label>
      )}
      {props.categories.length > 0 && (
        <label>
          {tr('accessCategory')}
          <select data-testid="base-filter-category" value={filter.category} onChange={(e) => onChange({ category: e.target.value })}>
            <option value="">{tr('baseAnyCategory')}</option>
            {treeRows(props.categories).map(({ category: c, depth }) => (
              <option key={c.id} value={c.id}>
                {`${'\u00a0\u00a0'.repeat(depth)}${c.name}`}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        {tr('baseAuthor')}
        <select data-testid="base-filter-author" value={filter.author} onChange={(e) => onChange({ author: e.target.value })}>
          <option value="">{tr('baseAnyone')}</option>
          <option value="me">{tr('baseMe')}</option>
          {other && <option value={filter.author}>{props.authorEmail ?? tr('baseChosenAuthor')}</option>}
        </select>
      </label>
      <DayField testId="base-filter-from" label={tr('baseFrom')} value={filter.from} onChange={(from) => onChange({ from })} />
      <DayField testId="base-filter-to" label={tr('baseTo')} value={filter.to} onChange={(to) => onChange({ to })} />
      {isFiltered(filter) && (
        <button type="button" data-testid="base-reset" onClick={() => replace(KNOWLEDGE_PATH)}>
          {tr('baseReset')}
        </button>
      )}
    </div>
  );
}

function DayField(props: { testId: string; label: string; value: string; onChange: (day: string) => void }): ReactNode {
  return (
    <label>
      {props.label}
      <input type="date" data-testid={props.testId} value={props.value} onChange={(e) => props.onChange(e.target.value)} />
    </label>
  );
}

/** Список одного отбора: при смене отбора экран создаёт его заново. */
function List(props: {
  filter: BaseFilter;
  address: string;
  subtypes: Subtype[];
  filters: (authorEmail: string | null) => ReactNode;
  onChange: (change: Partial<BaseFilter>) => void;
  onRetry: () => void;
  onUpload: (() => void) | null;
}): ReactNode {
  const { filter, address } = props;
  const { tr, me } = useApp();
  const [stamp] = useState(() => `${me.user.id} ${entryKey()}`);
  const [back] = useState(() => (left?.key === stamp && left.filter === address ? left : null));
  const [list, setList] = useState<Listed | null>(back?.list ?? null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<BaseErrorCode | null>(null);
  const alive = useRef(false);
  const latest = useRef(list);
  useEffect(() => {
    latest.current = list;
  }, [list]);

  const read = useCallback(
    async (from: Listed | null): Promise<void> => {
      setBusy(true);
      setFail(null);
      try {
        const page = await searchBase(baseQuery(filterFromUrl(address.slice(KNOWLEDGE_PATH.length)), from?.next ?? null));
        // «Заперто» и «просмотрено не всё» на одной из страниц относятся ко всему списку.
        const personal = page.personal === 'ok' && from ? from.personal : page.personal;
        if (alive.current) setList({ items: joined(from?.items ?? [], page.items), next: page.next, personal });
      } catch (err) {
        if (alive.current && !signedOut(err)) setFail(baseFail(err));
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [address],
  );

  useEffect(() => {
    alive.current = true;
    if (!back) void read(null);
    return () => {
      alive.current = false;
    };
  }, [back, read]);

  // Место в списке: вернуть до показа, запомнить при уходе.
  const scroll = useRef(back?.scroll ?? 0);
  useLayoutEffect(() => {
    if (back) window.scrollTo(0, back.scroll);
    const on = (): void => {
      scroll.current = window.scrollY;
    };
    window.addEventListener('scroll', on, { passive: true });
    return () => {
      window.removeEventListener('scroll', on);
      left = latest.current && { key: stamp, filter: address, list: latest.current, scroll: scroll.current };
    };
  }, [back, stamp, address]);

  const authorEmail = list?.items.find((x) => x.access && !isMessage(x) && x.author.id === filter.author);
  const personal = list?.personal ?? 'ok';
  const needWords = filter.type === 'message' && filter.q === '';
  return (
    <>
      {props.filters(authorEmail && 'author' in authorEmail ? authorEmail.author.email : null)}
      {fail && (
        <div className="base-fail">
          <p role="alert" className="save-error" data-testid="base-error" data-error={fail}>
            {tr(`baseError_${fail}`)}
          </p>
          <button type="button" data-testid="base-retry" onClick={() => (list ? void read(list) : props.onRetry())}>
            {tr('retry')}
          </button>
        </div>
      )}
      {personal !== 'ok' && (
        <p className="hint" role="status" data-testid="base-personal" data-state={personal}>
          {tr(`basePersonal_${personal}`)}
        </p>
      )}
      {list && list.items.length > 0 && (
        <ul className="list base-list" data-testid="base-list">
          {list.items.map((item) => (
            <Item key={itemKey(item)} item={item} filter={filter} subtypes={props.subtypes} onAuthor={(author) => props.onChange({ author })} />
          ))}
        </ul>
      )}
      {busy && (
        <p className="status" role="status">
          {tr('loading')}
        </p>
      )}
      {list && !busy && list.items.length === 0 && list.next === null && (
        <div data-testid="base-empty" data-reason={isFiltered(filter) ? 'nothing' : 'empty'}>
          <p className="empty">{tr(needWords ? 'baseNeedWords' : isFiltered(filter) ? 'baseNothing' : 'baseEmpty')}</p>
          {!isFiltered(filter) && props.onUpload && (
            <button type="button" onClick={props.onUpload}>
              {tr('baseUpload')}
            </button>
          )}
        </div>
      )}
      {list && !busy && !fail && list.next !== null && (
        <div>
          {list.items.length === 0 && <p className="empty">{tr('baseNotYet')}</p>}
          <button type="button" data-testid="base-more" onClick={() => void read(list)}>
            {tr(list.items.length === 0 || personal === 'partial' ? 'baseSearchOn' : 'baseMore')}
          </button>
        </div>
      )}
    </>
  );
}

function Item(props: { item: BaseItem; filter: BaseFilter; subtypes: Subtype[]; onAuthor: (author: string) => void }): ReactNode {
  const { item, filter } = props;
  const { tr, lang, me } = useApp();
  const message = isMessage(item);
  const title = item.title ?? tr(message || item.kind === 'chat' ? 'baseUntitledChat' : 'baseUntitled');
  const data = message
    ? { 'data-chat-id': item.chatId, 'data-message-id': item.messageId }
    : { 'data-id': item.id };
  const mine = item.access && !message && item.author.id === me.user.id;
  const chosen = mine ? 'me' : item.access && !message ? item.author.id : '';
  return (
    <li data-testid="base-item" data-kind={item.kind} data-access={item.access ? 'true' : 'false'} data-match={item.access ? (item.match ?? undefined) : undefined} {...data}>
      <div className="base-item-head">
        <Link to={itemAddress(item)} testId="base-item-link" className="base-item-title">
          {title}
        </Link>
        {item.access && !message && isReadable(item) && (
          <Link to={readerPath(item.id)} testId="base-read">
            {tr('baseRead')}
          </Link>
        )}
      </div>
      <p className="hint base-item-facts">
        <span>{message ? tr(item.role === 'person' ? 'baseSaidYou' : 'baseSaidAgent') : typeText(item.type, item.subtype, props.subtypes, lang)}</span>
        {item.access && item.archived && <span data-testid="base-item-archived">{tr('baseArchived')}</span>}
        {!item.access && <span data-testid="base-item-closed">{tr('baseClosed')}</span>}
        {item.access && !message && (filter.author === chosen || (mine && filter.author === me.user.id) ? (
          <span data-testid="base-item-author">{mine ? tr('baseYou') : item.author.email}</span>
        ) : (
          <button type="button" className="as-link" data-testid="base-item-author" title={tr('baseByAuthor')} onClick={() => props.onAuthor(chosen)}>
            {mine ? tr('baseYou') : item.author.email}
          </button>
        ))}
        {item.access && <span>{dateTime(item.createdAt, lang)}</span>}
      </p>
      {item.access && item.snippet !== null && item.snippet !== '' && (
        <p className="base-item-snippet" data-testid="base-item-snippet">
          {item.snippet}
        </p>
      )}
    </li>
  );
}

// ---- Э63: загрузка в базу ----

type Upload =
  | { state: 'idle'; error: UploadError | null }
  | { state: 'sending'; progress: number }
  | { state: 'done'; id: string; file: FileState };
const VISIBILITIES: readonly CategoryVisibility[] = ['public', 'hidden', 'personal'];

function UploadForm({ categories, onClose, onChanged }: { categories: Category[]; onClose: () => void; onChanged: () => void }): ReactNode {
  const { tr, lang } = useApp();
  const [file, setFile] = useState<File | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [visibility, setVisibility] = useState<CategoryVisibility | null>(null);
  const [upload, setUpload] = useState<Upload>({ state: 'idle', error: null });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const doneId = upload.state === 'done' && upload.file === 'processing' ? upload.id : null;
  useEffect(
    () =>
      doneId === null
        ? undefined
        : watchFile(doneId, (state) => {
            setUpload(state === null || state === 'failed' ? { state: 'idle', error: 'failed' } : { state: 'done', id: doneId, file: state });
            onChanged();
          }),
    [doneId, onChanged],
  );

  const send = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const error: UploadError | null = file === null ? 'no-file' : file.size === 0 ? 'empty-file' : file.size > FILE_MAX_BYTES ? 'too-large' : null;
    if (file === null || error) return setUpload({ state: 'idle', error });
    const ctl = new AbortController();
    abort.current = ctl;
    setUpload({ state: 'sending', progress: 0 });
    try {
      const f = await uploadToBase(file, { visibility, categoryIds: picked }, (part) => setUpload((u) => (u.state === 'sending' ? { ...u, progress: Math.floor(part * 100) } : u)), ctl.signal);
      if (ctl.signal.aborted) return;
      setUpload(f.state === 'failed' ? { state: 'idle', error: 'failed' } : { state: 'done', id: f.id, file: f.state });
      onChanged();
    } catch (err) {
      if (ctl.signal.aborted || signedOut(err)) return;
      setUpload({ state: 'idle', error: baseUploadFail(err) });
    }
  };

  const rows = treeRows(categories).filter((r) => r.category.canAssign);
  return (
    <section className="llm-row base-upload" aria-label={tr('baseUploadTitle')}>
      <h2>{tr('baseUploadTitle')}</h2>
      {upload.state === 'done' ? (
        <>
          <p role="status" data-testid="base-upload-done" data-state={upload.file}>
            {tr(upload.file === 'processing' ? 'baseUploadProcessing' : 'baseUploadDone')}
          </p>
          <div className="actions">
            <Link to={thingPath(upload.id)} className="button primary" testId="base-upload-open">
              {tr('baseUploadOpen')}
            </Link>
            <button type="button" data-testid="base-upload-close" onClick={onClose}>
              {tr('close')}
            </button>
          </div>
        </>
      ) : (
        <form data-testid="base-upload-form" onSubmit={(e) => void send(e)}>
          <div className="base-file">
            {/* Своя подпись: у поля файла браузер пишет на языке системы, а не человека. */}
            <label className="button">
              <input
                type="file"
                className="visually-hidden"
                data-testid="base-upload-input"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setUpload({ state: 'idle', error: null });
                }}
              />
              {tr('baseUploadPick')}
            </label>
            <span className={file ? 'file-name' : 'hint'}>{file ? `${file.name} · ${sizeText(file.size, lang)}` : tr('baseUploadFile')}</span>
          </div>
          {rows.length > 0 && (
            <fieldset className="access-checks">
              <legend>{tr('baseUploadCategories')}</legend>
              {rows.map(({ category: c, depth }) => (
                <label key={c.id} className="check" style={{ paddingInlineStart: Math.min(depth, 6) * 16 }}>
                  <input type="checkbox" data-testid="base-upload-category" data-id={c.id} checked={picked.includes(c.id)} onChange={(e) => setPicked((list) => toggled(list, c.id, e.target.checked))} />
                  <span className="access-name">{c.name}</span>
                </label>
              ))}
            </fieldset>
          )}
          <label className="field">
            {tr('categoryVisibility')}
            <select data-testid="base-upload-visibility" value={visibility ?? ''} onChange={(e) => setVisibility(VISIBILITIES.find((v) => v === e.target.value) ?? null)}>
              <option value="">{tr('baseUploadAsCategories')}</option>
              {VISIBILITIES.map((v) => (
                <option key={v} value={v}>
                  {tr(`categoryVisibility_${v}`)}
                </option>
              ))}
            </select>
          </label>
          {upload.state === 'idle' && upload.error && (
            <p role="alert" className="save-error" data-testid="base-upload-error" data-error={upload.error}>
              {fill(lang, uploadErrorKey(upload.error), { name: file?.name ?? '' })}
            </p>
          )}
          {upload.state === 'sending' && (
            <p role="status" data-testid="base-upload-progress">
              {fill(lang, 'fileUploading', { n: String(upload.progress) })}
            </p>
          )}
          <div className="actions">
            {upload.state === 'idle' && (
              <button type="submit" className="primary" data-testid="base-upload-submit">
                {tr('baseUploadSend')}
              </button>
            )}
            <button type="button" data-testid="base-upload-close" onClick={onClose}>
              {tr(upload.state === 'sending' ? 'accessCancel' : 'close')}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
