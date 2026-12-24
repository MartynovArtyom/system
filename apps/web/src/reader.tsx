// Читалка (карточка 5.12; Э61; Т04.04, Т16.03): разделы и документы слева, документ справа; на телефоне — по одному.
// Извлечённый текст всегда показан текстом: чужой разметки на странице нет. Метки — #279 7952103763.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { NoAccess, ThingError } from './access-request';
import {
  ApiError,
  fileContentPath,
  getBaseCard,
  getBaseText,
  getFile,
  getSubtypes,
  openThing,
  searchBase,
  type BaseCard,
  type BaseItem,
  type BaseText,
  type ClosedThing,
  type FileCard,
  type Subtype,
} from './api';
import { useApp } from './app-context';
import { baseFail, isPlain, isSection, joined, KNOWLEDGE_PATH, OTHER, READER_PATH, readerPath, readerView, sectionName, sectionOf, SECTIONS, SUBTYPED, type BaseErrorCode } from './base-model';
import { Link, Page } from './layout';
import { dateTime } from './llm-limits';
import { Markdown } from './markdown';
import { fill, sizeText } from './notification-text';
import { signedOut } from './notifications-context';
import { navigate, replace, useSearch } from './router';
import { canView, pauseMs, thingFail, thingPath, watchFile, type ThingFail } from './thing-model';

const NARROW = '(max-width: 640px)';
/** Разметку длиннее этого разбор показывал бы секундами: дальше — просто текст. */
const MARKDOWN_MAX = 200_000;

function useWide(): boolean {
  const [wide, setWide] = useState(() => !window.matchMedia(NARROW).matches);
  useEffect(() => {
    const m = window.matchMedia(NARROW);
    const on = (): void => setWide(!m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return wide;
}

export function ReaderScreen({ id }: { id: string | null }): ReactNode {
  const { tr } = useApp();
  const asked = new URLSearchParams(useSearch()).get('section');
  const [own, setOwn] = useState<{ id: string; section: string } | null>(null);
  // Раздел без адреса: у открытого документа — его собственный, иначе первый.
  const section = isSection(asked) ? asked : id === null ? SECTIONS[0] : own?.id === id ? own.section : null;
  const onSection = useCallback((code: string) => id !== null && setOwn({ id, section: code }), [id]);
  return (
    <Page
      testId="screen-reader"
      title={tr('reader')}
      back={{ fallback: KNOWLEDGE_PATH, crumbs: [{ label: 'home', to: '/home' }, { label: 'tile_knowledge', to: KNOWLEDGE_PATH }, { label: 'reader' }] }}
    >
      <div className={`reader${id === null ? '' : ' one'}`}>
        <aside className="reader-side">
          <Sections current={section} inDocument={id !== null} />
          {section !== null && <Documents key={section} section={section} />}
        </aside>
        <div className="reader-main">{id === null ? <p className="empty">{tr('readerChoose')}</p> : <Document key={id} id={id} onSection={onSection} />}</div>
      </div>
    </Page>
  );
}

/** Названия разделов — у сервера: Мастер мог их переименовать (Т16.48). */
function Sections({ current, inDocument }: { current: string | null; inDocument: boolean }): ReactNode {
  const { tr, lang } = useApp();
  const [subtypes, setSubtypes] = useState<Subtype[]>([]);
  useEffect(() => {
    let alive = true;
    getSubtypes().then((list) => alive && setSubtypes(list), (err: unknown) => void signedOut(err));
    return () => {
      alive = false;
    };
  }, []);
  return (
    <nav className="reader-sections" aria-label={tr('readerSections')}>
      {([...SECTIONS, OTHER] as const).map((code) => {
        const to = `${READER_PATH}?section=${code}`;
        return (
          <a
            key={code}
            href={to}
            className="button"
            data-testid="reader-section"
            data-code={code}
            aria-current={code === current ? (inDocument ? 'true' : 'page') : undefined}
            onClick={(e) => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              // Из документа «Назад» возвращает к нему; между разделами «Назад» ведёт из читалки.
              if (inDocument) navigate(to);
              else if (code !== current) replace(to);
            }}
          >
            {sectionName(code, subtypes, lang)}
          </a>
        );
      })}
    </nav>
  );
}

function Documents({ section }: { section: string }): ReactNode {
  const { tr, lang } = useApp();
  const [items, setItems] = useState<BaseItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [fail, setFail] = useState<BaseErrorCode | null>(null);
  const [ask, setAsk] = useState<{ cursor: string | null }>({ cursor: null });

  useEffect(() => {
    let alive = true;
    void (async () => {
      const params = new URLSearchParams({ type: SUBTYPED, limit: '100' });
      if (section !== OTHER) params.set('subtype', section);
      if (ask.cursor !== null) params.set('cursor', ask.cursor);
      try {
        const page = await searchBase(params);
        if (!alive) return;
        // «Другие» сервер не отбирает: у части документов подтипа нет вовсе.
        const mine = page.items.filter((x) => x.access && 'subtype' in x && sectionOf(x.subtype) === section);
        setItems((before) => joined(ask.cursor === null ? [] : (before ?? []), mine));
        setNext(page.next);
        setFail(null);
      } catch (err) {
        if (alive && !signedOut(err)) setFail(baseFail(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [section, ask]);

  return (
    <>
      {fail && (
        <div className="base-fail">
          <p role="alert" className="save-error" data-testid="reader-error" data-error={fail}>
            {tr(`baseError_${fail}`)}
          </p>
          <button type="button" onClick={() => setAsk({ ...ask })}>
            {tr('retry')}
          </button>
        </div>
      )}
      {items === null && !fail && <p className="status">{tr('loading')}</p>}
      {items?.length === 0 && next === null && <p className="empty">{tr('readerEmpty')}</p>}
      {items !== null && items.length > 0 && (
        <ul className="list reader-list">
          {items.map(
            (x) =>
              'id' in x && (
                <li key={x.id}>
                  <Link to={readerPath(x.id, section)} testId="reader-item" data={{ 'data-id': x.id }}>
                    {x.title ?? tr('baseUntitled')}
                  </Link>
                  {x.access && <span className="hint">{dateTime(x.createdAt, lang)}</span>}
                </li>
              ),
          )}
        </ul>
      )}
      {next !== null && !fail && (
        <button type="button" data-testid="reader-more" onClick={() => setAsk({ cursor: next })}>
          {tr('baseMore')}
        </button>
      )}
      {section !== OTHER && items !== null && <p className="hint">{tr('readerNoPersonal')}</p>}
    </>
  );
}

type Load =
  | { state: 'loading' }
  | { state: 'error'; fail: ThingFail }
  | { state: 'closed'; closed: ClosedThing | null }
  | { state: 'ready'; file: FileCard | null; card: BaseCard | null };

function Document({ id, onSection }: { id: string; onSection: (code: string) => void }): ReactNode {
  const { tr, lang, me } = useApp();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [note, setNote] = useState<'fileOpened' | 'fileDownloading' | null>(null);
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => {
    setLoad({ state: 'loading' });
    setTurn((n) => n + 1);
  }, []);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await openThing(id);
        if (!('thing' in r)) return alive && setLoad({ state: 'closed', closed: r.closed });
        const [file, card] = await Promise.all([
          r.thing.kind === 'file' ? getFile(id) : null,
          // Свойства — дополнение: без них документ всё равно читается.
          getBaseCard(id).catch((err: unknown) => (signedOut(err), null)),
        ]);
        if (!alive) return;
        setLoad({ state: 'ready', file, card });
        onSection(sectionOf(card?.subtype ?? null));
      } catch (err) {
        if (!alive || signedOut(err)) return;
        if (err instanceof ApiError && err.status === 404) setLoad({ state: 'closed', closed: null });
        else setLoad({ state: 'error', fail: thingFail(err) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [id, turn, onSection]);

  const waiting = load.state === 'ready' && load.file?.state === 'processing';
  useEffect(() => (waiting ? watchFile(id, reload) : undefined), [id, waiting, reload]);

  if (load.state === 'loading') return <p className="status">{tr('loading')}</p>;
  if (load.state === 'error') {
    return (
      <div>
        <ThingError fail={load.fail} testId="reader-error" />
        <button type="button" onClick={reload}>
          {tr('retry')}
        </button>
      </div>
    );
  }
  if (load.state === 'closed') return <NoAccess key={turn} id={id} closed={load.closed} onOpened={reload} />;
  const { file, card } = load;
  if (file === null) {
    return (
      <p>
        {tr('readerNotFile')} <Link to={thingPath(id)}>{tr('accessOpenThing')}</Link>
      </p>
    );
  }
  const facts = [
    ...(card?.file ? [tr(`baseSource_${card.file.source}`)] : []),
    dateTime(file.createdAt, lang),
    ...(file.authorId === me.user.id ? [tr('thingAuthorYou')] : card ? [fill(lang, 'thingAuthor', { person: card.author.email })] : []),
    sizeText(file.sizeBytes, lang),
  ];
  return (
    <article className="reader-page">
      <h2>{file.name}</h2>
      <p className="hint" data-testid="reader-meta">
        {facts.join(' · ')}
      </p>
      {file.state === 'failed' ? (
        <p className="file-failed">{tr('fileFailed')}</p>
      ) : (
        <>
          <div className="actions thing-actions">
            {canView(file.mime) && (
              <a className="button" href={fileContentPath(id, true)} target="_blank" rel="noopener" data-testid="reader-open" onClick={() => setNote('fileOpened')}>
                {tr('fileOpen')}
              </a>
            )}
            <a className="button" href={fileContentPath(id)} download={file.name} data-testid="reader-download" onClick={() => setNote('fileDownloading')}>
              {tr('fileDownload')}
            </a>
            <Link to={thingPath(id)} className="button">
              {tr('readerAbout')}
            </Link>
          </div>
          {note && (
            <p className="hint" role="status">
              {tr(note)}
            </p>
          )}
          {file.state === 'processing' ? (
            <p className="hint" role="status" data-testid="reader-pending">
              {tr('fileProcessingHint')}
            </p>
          ) : (
            <Content file={file} />
          )}
        </>
      )}
    </article>
  );
}

function Content({ file }: { file: FileCard }): ReactNode {
  const { tr } = useApp();
  const view = readerView(file, useWide());
  if (view === 'pdf') {
    return (
      <div className="reader-doc" data-testid="reader-doc" data-view="pdf">
        <iframe src={fileContentPath(file.id, true)} title={file.name} data-testid="reader-frame" />
      </div>
    );
  }
  if (view === 'image') {
    return (
      <div className="reader-doc" data-testid="reader-doc" data-view="image">
        <img src={fileContentPath(file.id, true)} alt={file.name} />
      </div>
    );
  }
  return <TextContent file={file} markdown={view === 'markdown'} hint={isPlain(file.mime) ? null : tr('readerPlainHint')} />;
}

function TextContent({ file, markdown, hint }: { file: FileCard; markdown: boolean; hint: string | null }): ReactNode {
  const { tr } = useApp();
  const [got, setGot] = useState<BaseText | null>(null);
  const [fail, setFail] = useState<ThingFail | null>(null);
  const [turn, setTurn] = useState(0);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (attempt: number): void => {
      getBaseText(file.id).then(
        (r) => {
          if (!alive) return;
          setGot(r);
          if (r.state === 'pending') timer = setTimeout(() => ask(attempt + 1), pauseMs(attempt));
        },
        (err: unknown) => alive && !signedOut(err) && setFail(thingFail(err)),
      );
    };
    ask(0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [file.id, turn]);

  if (fail) {
    return (
      <div>
        <ThingError fail={fail} testId="reader-error" />
        <button
          type="button"
          onClick={() => {
            setFail(null);
            setTurn((n) => n + 1);
          }}
        >
          {tr('retry')}
        </button>
      </div>
    );
  }
  if (got === null) return <p className="status">{tr('loading')}</p>;
  if (got.state === 'pending') {
    return (
      <p className="hint" role="status" data-testid="reader-pending">
        {tr('readerPending')}
      </p>
    );
  }
  const text = got.text ?? '';
  if (got.state === 'none' || text.trim() === '') {
    return (
      <p className="empty" data-testid="reader-doc" data-view="none">
        {tr('readerNone')}
      </p>
    );
  }
  const asMarkdown = markdown && text.length <= MARKDOWN_MAX;
  return (
    <div className="reader-doc" data-testid="reader-doc" data-view={asMarkdown ? 'markdown' : 'text'}>
      {hint !== null && <p className="hint">{hint}</p>}
      <div className={asMarkdown ? 'reader-text' : 'reader-text plain'} data-testid="reader-text">
        {asMarkdown ? <Markdown text={text} /> : text}
      </div>
      {got.state === 'truncated' && (
        <p className="hint" data-testid="reader-truncated">
          {tr('readerTruncated')}
        </p>
      )}
    </div>
  );
}
