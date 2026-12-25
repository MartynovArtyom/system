// Страница вещи (карточка 5.7): файл (Э62) — открыть, скачать, удалить; кому дан доступ и «Забрать» (часть Э66;
// Т11.34, Т11.35); нет доступа — Э64. Тип, категории, видимость, место рождения и «Читать» — карточка 5.12.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { NoAccess, ThingError } from './access-request';
import {
  ApiError,
  deleteFile,
  fileContentPath,
  getFile,
  getBaseCard,
  getCategories,
  getSubtypes,
  getThingGrants,
  openThing,
  patchVisibility,
  revokeAccess,
  type BaseCard,
  type Category,
  type ClosedThing,
  type FileCard,
  type OpeningNotice,
  type Subtype,
  type Thing,
  type ThingGrant,
} from './api';
import { useApp } from './app-context';
import { isReadable, readerPath, typeText } from './base-model';
import { isKey, type Key } from './i18n';
import { forgetList } from './knowledge';
import { noticeOf, OfferPersonal, ShareDialog, TitleDialog } from './chat-access';
import { askedFiles, FileOrigin } from './file-origin';
import { Link, Page } from './layout';
import { dateTime } from './llm-limits';
import { fill, sizeText } from './notification-text';
import { signedOut } from './notifications-context';
import { goBack } from './router';
import { TypeAsk } from './type-ask';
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
  // Список доступа открыт тем, кто вправе менять вещь: отдельного признака сервер не даёт (решение 3, #280).
  const [grants, setGrants] = useState(false);
  const onGrants = useCallback(() => setGrants(true), []);
  const [card, setCard] = useState<BaseCard | null>(null);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let alive = true;
    // Свойства — дополнение: не прочитались — страница работает без них. Тип ставится после обработки: тогда перечитать.
    getBaseCard(thing.id).then(
      (c) => alive && setCard(c),
      (err: unknown) => void signedOut(err),
    );
    return () => {
      alive = false;
    };
  }, [thing.id, processing, turn]);
  // Ответ «рабочее» меняет и свойства: тип, категории.
  const rereadFile = async (): Promise<void> => {
    try {
      setFile(await getFile(thing.id));
      setTurn((n) => n + 1);
    } catch (err) {
      signedOut(err);
    }
  };
  const facts = [
    tr(kindKey(thing.kind)),
    ...(file ? [sizeText(file.sizeBytes, lang)] : []),
    dateTime(thing.createdAt, lang),
    ...(file?.personal ? [tr('filePersonal')] : []),
    mine ? tr('thingAuthorYou') : card ? fill(lang, 'thingAuthor', { person: card.author.email }) : tr('thingAuthorOther'),
  ];
  return (
    <article className="thing-page" data-testid="thing-page" data-id={thing.id} data-kind={thing.kind}>
      <p className="hint" data-testid="thing-meta">
        {facts.join(' · ')}
      </p>
      {file && (
        <FileActions file={file} canDelete={owner} read={card !== null && isReadable(card)} />
      )}
      {file && <FileOrigin ids={askedFiles([{ ...file, fileId: file.id }])} reread={rereadFile} />}
      {card && <Properties card={card} />}
      {file?.state === 'ready' && card && (owner || grants) && <TypeAsk card={card} />}
      {thing.kind === 'chat' && <Link to={thingAddress(thing)}>{tr('thingOpenChat')}</Link>}
      {thing.kind === 'skill' && <Link to={thingAddress(thing)}>{tr('thingOpenSkill')}</Link>}
      <Grants thingId={thing.id} owner={owner} onVisible={onGrants} mine={mine && canShare(file) ? file : null} onChanged={rereadFile} />
    </article>
  );
}

/** Свойства вещи. Категории, которых смотрящий не видит, сервер не называет. */
function Properties({ card }: { card: BaseCard }): ReactNode {
  const { tr, lang } = useApp();
  const [categories, setCategories] = useState<Category[]>([]);
  const [subtypes, setSubtypes] = useState<Subtype[]>([]);
  useEffect(() => {
    let alive = true;
    getCategories().then((list) => alive && setCategories(list), (err: unknown) => void signedOut(err));
    getSubtypes().then((list) => alive && setSubtypes(list), (err: unknown) => void signedOut(err));
    return () => {
      alive = false;
    };
  }, []);
  const names = categories.filter((c) => card.categoryIds.includes(c.id)).map((c) => c.name);
  return (
    <dl className="thing-props">
      <dt>{tr('baseType')}</dt>
      <dd data-testid="thing-type" data-type={card.type} data-subtype={card.subtype ?? ''}>
        {typeText(card.type, card.subtype, subtypes, lang)}
      </dd>
      <dt>{tr('thingCategories')}</dt>
      <dd data-testid="thing-categories" data-ids={card.categoryIds.join(',')}>
        {card.categoryIds.length === 0 ? tr('thingNoCategories') : names.join(', ') || '—'}
      </dd>
      <dt>{tr('categoryVisibility')}</dt>
      <dd data-testid="thing-visibility" data-visibility={card.visibility}>
        {tr(`categoryVisibility_${card.visibility}`)}
      </dd>
      {(card.chatId !== null || card.file) && (
        <>
          <dt>{tr('thingOrigin')}</dt>
          <dd data-testid="thing-origin" data-chat-id={card.chatId ?? undefined}>
            {card.chatId !== null ? <Link to={thingAddress({ id: card.chatId, kind: 'chat' })}>{tr('thingOriginChat')}</Link> : card.file && tr(`baseSource_${card.file.source}`)}
          </dd>
        </>
      )}
    </dl>
  );
}

function FileActions({ file, canDelete, read }: { file: FileCard; canDelete: boolean; read: boolean }): ReactNode {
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
      forgetList();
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
        {read && file.state === 'ready' && (
          <Link to={readerPath(file.id)} className="button" testId="thing-read">
            {tr('baseRead')}
          </Link>
        )}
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

/** Поделиться можно любым своим готовым файлом, и личным тоже (#395 8004308850); пока не ответил «личное или рабочее» — нет. */
const canShare = (file: FileCard | null): boolean => file !== null && file.state === 'ready' && file.ask !== true;

/** Кому дан доступ. Видно тем, кто вправе его давать; остальным блока нет (решение 7945596812). */
function Grants({
  thingId,
  owner,
  onVisible,
  mine,
  onChanged,
}: {
  thingId: string;
  owner: boolean;
  onVisible: () => void;
  /** Свой файл, которым можно поделиться; null — кнопки нет. */
  mine: FileCard | null;
  onChanged: () => Promise<void>;
}): ReactNode {
  const { tr, lang } = useApp();
  const [grants, setGrants] = useState<ThingGrant[] | null>(null);
  const [fail, setFail] = useState<ThingFail | null>(null);
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [offer, setOffer] = useState(false);
  const [titling, setTitling] = useState<OpeningNotice | null>(null);
  const [turn, setTurn] = useState(0);
  /** Личным файл стал или перестал быть: и отметка, и список — заново. */
  const changed = async (): Promise<void> => {
    setOffer(false);
    setSharing(false);
    setTitling(null);
    setTurn((n) => n + 1);
    await onChanged();
  };

  useEffect(() => {
    let alive = true;
    getThingGrants(thingId).then(
      (list) => {
        if (!alive) return;
        setGrants(list);
        onVisible();
      },
      (err: unknown) => {
        if (!alive || signedOut(err)) return;
        if (!(err instanceof ApiError && (err.status === 403 || err.status === 404))) setFail(thingFail(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [thingId, onVisible, turn]);

  const makePersonal = async (): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      await patchVisibility(thingId, 'personal');
      await changed();
    } catch (err) {
      if (!signedOut(err)) setFail(thingFail(err));
    } finally {
      setBusy(false);
    }
  };
  /** Без подтверждения сервер не ставит отметку, а присылает предупреждение (Т16.69). */
  const showTitle = async (): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      await patchVisibility(thingId, 'public');
      await changed();
    } catch (err) {
      if (signedOut(err)) return;
      const notice = noticeOf(err);
      if (notice) setTitling(notice);
      else setFail(thingFail(err));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (personId: string): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      const { offerPersonal } = await revokeAccess(thingId, personId);
      setGrants((list) => list?.filter((g) => g.person.id !== personId) ?? null);
      setOffer(offerPersonal);
    } catch (err) {
      if (!signedOut(err)) setFail(thingFail(err));
    } finally {
      setBusy(false);
    }
  };

  if (grants === null && fail === null && mine === null) return null;
  return (
    <section className="thing-access" data-testid="thing-access">
      <h2>{tr('thingAccess')}</h2>
      {mine && (
        <div className="actions">
          <button type="button" data-testid="thing-share" onClick={() => setSharing(true)}>
            {tr('chatShare')}
          </button>
          {(mine.personal || mine.canMakePersonal) && !mine.titleForAll && (
            <button type="button" data-testid="thing-show-title" disabled={busy} onClick={() => void showTitle()}>
              {tr('fileTitleOpen')}
            </button>
          )}
        </div>
      )}
      {titling && <TitleDialog id={thingId} first={titling} onDone={() => void changed()} onClose={() => setTitling(null)} />}
      {sharing && mine && (
        <ShareDialog
          file
          thing={{ id: thingId, personal: mine.personal === true }}
          onShared={() => void onChanged()}
          onPersonal={() => void changed()}
          onClose={() => {
            setSharing(false);
            setTurn((n) => n + 1);
          }}
        />
      )}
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
      {offer && <OfferPersonal file busy={busy} onYes={() => void makePersonal()} onNo={() => setOffer(false)} />}
      {mine?.canMakePersonal && !offer && (
        <div className="thing-make-personal">
          {mine.titleForAll && <p data-testid="thing-title-shown">{tr('fileTitleShown')}</p>}
          <button type="button" data-testid="thing-make-personal" disabled={busy} aria-describedby="thing-make-personal-hint" onClick={() => void makePersonal()}>
            {tr('chatOfferPersonalYes')}
          </button>
          <span className="hint" id="thing-make-personal-hint">
            {tr(mine.personal ? 'fileTitleBackHint' : 'fileMakePersonalHint')}
          </span>
        </div>
      )}
      <ThingError fail={fail} testId="thing-error" />
    </section>
  );
}
