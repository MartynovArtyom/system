// Страница вещи (карточка 5.7): файл (Э62) — открыть, скачать, удалить; кому дан доступ и «Забрать» (часть Э66;
// Т11.34, Т11.35); нет доступа — Э64. Категории, видимость и тип вещи — карточка экранов базы, на этой же странице.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { NoAccess, ThingError } from './access-request';
import {
  ApiError,
  deleteFile,
  fileContentPath,
  getFile,
  getThingAuthor,
  getThingGrants,
  openThing,
  revokeAccess,
  type ClosedThing,
  type FileCard,
  type Thing,
  type ThingGrant,
} from './api';
import { useApp } from './app-context';
import { isKey, type Key } from './i18n';
import { Link, Page } from './layout';
import { dateTime } from './llm-limits';
import { fill, sizeText } from './notification-text';
import { signedOut } from './notifications-context';
import { goBack } from './router';
import { canView, thingAddress, thingFail, watchFile, type ThingFail } from './thing-model';

type Load =
  | { state: 'loading' }
  | { state: 'error'; fail: ThingFail }
  | { state: 'closed'; closed: ClosedThing | null }
  | { state: 'ready'; thing: Thing; file: FileCard | null };

export function ThingScreen({ id }: { id: string }): ReactNode {
  const { tr } = useApp();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => {
    setLoad({ state: 'loading' });
    setTurn((n) => n + 1);
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = await openThing(id);
        const next: Load = 'thing' in r ? { state: 'ready', thing: r.thing, file: r.thing.kind === 'file' ? await getFile(id) : null } : { state: 'closed', closed: r.closed };
        if (alive) setLoad(next);
      } catch (err) {
        if (!alive || signedOut(err)) return;
        // Вещь удалили между двумя вопросами: как несуществующая.
        if (err instanceof ApiError && err.status === 404) setLoad({ state: 'closed', closed: null });
        else setLoad({ state: 'error', fail: thingFail(err) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [id, turn]);

  const title = load.state === 'ready' ? (load.file?.name ?? load.thing.title) : tr('thingTitle');
  return (
    <Page testId="screen-thing" title={title} titleTestId="thing-title" back={{ fallback: '/home', crumbs: [{ label: 'home', to: '/home' }, { label: 'thingTitle' }] }}>
      {load.state === 'loading' && <p className="status">{tr('loading')}</p>}
      {load.state === 'error' && (
        <div>
          <ThingError fail={load.fail} testId="thing-error" />
          <button type="button" onClick={reload}>
            {tr('retry')}
          </button>
        </div>
      )}
      {load.state === 'closed' && <NoAccess key={turn} id={id} closed={load.closed} onOpened={reload} />}
      {load.state === 'ready' && <ThingPage key={id} thing={load.thing} given={load.file} />}
    </Page>
  );
}

const kindKey = (kind: string): Key => {
  const key = `thingKind_${kind}`;
  return isKey(key) ? key : 'thingTitle';
};

function ThingPage({ thing, given }: { thing: Thing; given: FileCard | null }): ReactNode {
  const { tr, lang, me } = useApp();
  const [file, setFile] = useState(given);
  const mine = thing.authorId === me.user.id;
  const owner = mine || me.user.role === 'master';
  const processing = file?.state === 'processing';
  useEffect(
    () => (processing ? watchFile(thing.id, (state) => setFile((f) => (f ? { ...f, state: state ?? 'failed' } : f))) : undefined),
    [thing.id, processing],
  );
  const [author, setAuthor] = useState<string | null>(null);
  useEffect(() => {
    if (mine) return undefined;
    let alive = true;
    // Почта — дополнение: не прочиталась (или сервер до 5.6) — страница работает без неё.
    getThingAuthor(thing.id).then(
      (a) => alive && setAuthor(a.email),
      (err: unknown) => void signedOut(err),
    );
    return () => {
      alive = false;
    };
  }, [thing.id, mine]);
  const facts = [
    tr(kindKey(thing.kind)),
    ...(file ? [sizeText(file.sizeBytes, lang)] : []),
    dateTime(thing.createdAt, lang),
    mine ? tr('thingAuthorYou') : author !== null ? fill(lang, 'thingAuthor', { person: author }) : tr('thingAuthorOther'),
  ];
  return (
    <article className="thing-page" data-testid="thing-page" data-id={thing.id} data-kind={thing.kind}>
      <p className="hint" data-testid="thing-meta">
        {facts.join(' · ')}
      </p>
      {file && <FileActions file={file} canDelete={owner} />}
      {thing.kind === 'chat' && <Link to={thingAddress(thing)}>{tr('thingOpenChat')}</Link>}
      <Grants thingId={thing.id} owner={owner} />
    </article>
  );
}

function FileActions({ file, canDelete }: { file: FileCard; canDelete: boolean }): ReactNode {
  const { tr, lang } = useApp();
  const [note, setNote] = useState<Key | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<ThingFail | null>(null);

  const remove = async (): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      await deleteFile(file.id);
      goBack('/home');
    } catch (err) {
      if (signedOut(err)) return;
      if (err instanceof ApiError && err.status === 404) goBack('/home');
      else setFail(thingFail(err));
      setBusy(false);
      setConfirming(false);
    }
  };

  if (file.state === 'failed') return <p className="file-failed">{tr('fileFailed')}</p>;
  return (
    <>
      {file.state === 'processing' && (
        <p className="hint" role="status">
          {tr('fileProcessingHint')}
        </p>
      )}
      <div className="actions thing-actions">
        {canView(file.mime) && (
          <a className="button primary" href={fileContentPath(file.id, true)} target="_blank" rel="noopener" data-testid="file-open" onClick={() => setNote('fileOpened')}>
            {tr('fileOpen')}
          </a>
        )}
        <a className="button" href={fileContentPath(file.id)} download={file.name} data-testid="file-download" onClick={() => setNote('fileDownloading')}>
          {tr('fileDownload')}
        </a>
        {canDelete && !confirming && (
          <button type="button" className="danger" data-testid="file-delete" onClick={() => setConfirming(true)}>
            {tr('accessDelete')}
          </button>
        )}
      </div>
      {confirming && (
        <div className="actions thing-actions">
          <span>{fill(lang, 'fileDeleteAsk', { name: file.name })}</span>
          <button type="button" className="danger" data-testid="file-delete-confirm" disabled={busy} onClick={() => void remove()}>
            {tr('accessDelete')}
          </button>
          <button type="button" data-testid="file-delete-cancel" disabled={busy} onClick={() => setConfirming(false)}>
            {tr('accessCancel')}
          </button>
        </div>
      )}
      <ThingError fail={fail} testId="thing-error" />
      {note && (
        <p className="hint" role="status">
          {tr(note)}
        </p>
      )}
    </>
  );
}

/** Кому дан доступ. Видно тем, кто вправе его давать; остальным блока нет (решение 7945596812). */
function Grants({ thingId, owner }: { thingId: string; owner: boolean }): ReactNode {
  const { tr, lang } = useApp();
  const [grants, setGrants] = useState<ThingGrant[] | null>(null);
  const [fail, setFail] = useState<ThingFail | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    getThingGrants(thingId).then(
      (list) => alive && setGrants(list),
      (err: unknown) => {
        if (!alive || signedOut(err)) return;
        if (!(err instanceof ApiError && (err.status === 403 || err.status === 404))) setFail(thingFail(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [thingId]);

  const revoke = async (personId: string): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      await revokeAccess(thingId, personId);
      setGrants((list) => list?.filter((g) => g.person.id !== personId) ?? null);
    } catch (err) {
      if (!signedOut(err)) setFail(thingFail(err));
    } finally {
      setBusy(false);
    }
  };

  if (grants === null && fail === null) return null;
  return (
    <section className="thing-access" data-testid="thing-access">
      <h2>{tr('thingAccess')}</h2>
      {grants?.length === 0 && (
        <p className="empty" data-testid="thing-access-empty">
          {tr('thingAccessEmpty')}
        </p>
      )}
      {grants !== null && grants.length > 0 && (
        <ul className="list">
          {grants.map((g) => (
            <li key={g.person.id} data-testid="thing-access-person" data-id={g.person.id} data-by-request={g.byRequest ? 'true' : 'false'}>
              <span className="file-name">{g.person.email}</span>
              <span className="hint">
                {fill(lang, g.grantedBy ? 'thingAccessGivenBy' : 'thingAccessGiven', { person: g.grantedBy?.email ?? '', at: dateTime(g.grantedAt, lang) })}
                {g.byRequest && ` · ${tr('thingAccessByRequest')}`}
              </span>
              {/* Роль забирает только выданное по запросу; чем поделился автор, забирают он и Мастер (5.5). */}
              {(owner || g.byRequest) && (
                <button type="button" data-testid="thing-access-revoke" disabled={busy} onClick={() => void revoke(g.person.id)}>
                  {tr('thingAccessRevoke')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <ThingError fail={fail} testId="thing-error" />
    </section>
  );
}
