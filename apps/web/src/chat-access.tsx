// Окно «Поделиться» — одно для чата и для файла (карточка 5.26; Т16.64, Т16.65): различаются только слова.
// Видимость чата и «Поделиться» в строке над чатом (карточка 5.23; Т05.27, Т05.29–Т05.36, Т05.38, Т05.39, Т05.42, Т05.43). Сервер — 5.15: круг
// видящих, числа и строку подтверждения даёт он, своих правил у экрана нет. Отказ confirm-required и есть предупреждение.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { roleName } from './access-model';
import {
  ApiError,
  getThingGrants,
  NotSignedIn,
  openThing,
  patchHide,
  patchVisibility,
  revokeAccess,
  shareThing,
  type CategoryVisibility,
  type Chat,
  type HiddenAnswers,
  type HideAnswers,
  type Opening,
  type OpeningHistory,
  type OpeningNotice,
  type ThingGrant,
} from './api';
import { useApp } from './app-context';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';

export const CHAT_VISIBILITIES: readonly CategoryVisibility[] = ['personal', 'public', 'hidden'];
export const HIDE_ANSWERS: readonly HideAnswers[] = ['read', 'any'];
export const OPENING_HISTORIES: readonly OpeningHistory[] = ['all', 'new'];
export const CHAT_ACCESS_ERRORS = ['answer-running', 'personal-closed', 'unknown-person', 'bad-email', 'too-many', 'forbidden', 'not-found', 'failed'] as const;
export type ChatAccessError = (typeof CHAT_ACCESS_ERRORS)[number];

export function chatAccessError(err: unknown): ChatAccessError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 423) return 'personal-closed';
  if (err.status === 429) return 'too-many';
  if (err.status === 400) return err.code === 'self' || err.field === 'email' ? 'bad-email' : 'failed';
  return CHAT_ACCESS_ERRORS.find((e) => e === err.code) ?? 'failed';
}

/** Отказы, где у чата названо слово «чат». */
const FILE_ERRORS = ['forbidden', 'not-found', 'personal-closed'] as const;

/** Предупреждение, если отказ — оно. */
export const noticeOf = (err: unknown): OpeningNotice | null =>
  err instanceof ApiError && err.status === 409 && err.code === 'confirm-required' ? (err.body as OpeningNotice) : null;

/** Открыть чат: без confirm сервер отвечает предупреждением, с ним — открывает. */
interface Act {
  run: (opening: Opening) => Promise<void>;
  notice: OpeningNotice;
  /**
   * earlier — открывают прежнюю часть публичного чата (Т05.36); person — добавляют человека в уже открытый: способ у чата
   * выбран раньше; hide — меняют сам способ (Т05.43).
   */
  kind: 'open' | 'earlier' | 'person' | 'hide';
}

function AccessError({ code, testId, file = false }: { code: ChatAccessError | null; testId: string; file?: boolean }): ReactNode {
  const { tr } = useApp();
  if (code === null) return null;
  const own = file ? FILE_ERRORS.find((e) => e === code) : undefined;
  return (
    <p role="alert" className="save-error" data-testid={testId} data-error={code}>
      {tr(own ? `fileAccessError_${own}` : `chatAccessError_${code}`)}
    </p>
  );
}

export function ChatAccess({ chat, onChanged }: { chat: Chat; onChanged: () => void }): ReactNode {
  const { tr } = useApp();
  const mine = chat.canSend !== false;
  const [given, setGiven] = useState<CategoryVisibility | null>(null);
  const [menu, setMenu] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [act, setAct] = useState<Act | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChatAccessError | null>(null);

  // Закрытость чата приходит с самим чатом; у открытого видимость — у вещи.
  const closed = chat.personal;
  const load = useCallback((): (() => void) => {
    let alive = true;
    openThing(chat.id).then(
      (r) => {
        if (alive && 'thing' in r) setGiven(r.thing.visibility ?? null);
      },
      (err: unknown) => {
        signedOut(err);
      },
    );
    return () => {
      alive = false;
    };
  }, [chat.id]);
  useEffect(load, [load]);
  const now: CategoryVisibility | null = closed ? 'personal' : given;
  // Список лежит поверх чата: закрывают его Esc и нажатие мимо.
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const key = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') setMenu(false);
    };
    const away = (e: PointerEvent): void => {
      if (e.target instanceof Node && !bar.current?.contains(e.target)) setMenu(false);
    };
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', away);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerdown', away);
    };
  }, [menu]);

  const done = (visibility?: CategoryVisibility): void => {
    setAct(null);
    setMenu(false);
    if (visibility) setGiven(visibility);
    onChanged();
  };

  /** Сначала без подтверждения: сервер либо сразу меняет (круг не шире), либо присылает предупреждение. */
  const attempt = async (kind: Act['kind'], run: Act['run'], first: Opening): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await run(first);
    } catch (err) {
      if (signedOut(err)) return;
      const notice = noticeOf(err);
      if (notice) {
        setMenu(false);
        setAct({ run, notice, kind });
      } else setError(chatAccessError(err));
    } finally {
      setBusy(false);
    }
  };
  const change = (visibility: CategoryVisibility, earlier: boolean): Promise<void> =>
    attempt(
      earlier ? 'earlier' : 'open',
      async (opening) => {
        await patchVisibility(chat.id, visibility, opening);
        done(visibility);
      },
      earlier ? { history: 'all' } : {},
    );
  const changeHide = (hide: HideAnswers): Promise<void> =>
    attempt(
      'hide',
      async ({ confirm }) => {
        await patchHide(chat.id, hide, confirm);
        done();
      },
      {},
    );

  if (!mine) {
    return now === null ? null : (
      <p className="chat-access">
        <span className="tag" data-testid="chat-visibility" data-visibility={now}>
          {tr('chatVisibility')}: {tr(`categoryVisibility_${now}`)}
        </span>
      </p>
    );
  }
  return (
    <div className="chat-access" ref={bar}>
      {now !== null && (
        <button type="button" data-testid="chat-visibility" data-visibility={now} aria-expanded={menu} onClick={() => setMenu(!menu)}>
          {tr('chatVisibility')}: {tr(`categoryVisibility_${now}`)} ▾
        </button>
      )}
      <button
        type="button"
        data-testid="chat-share"
        onClick={() => {
          setMenu(false);
          setSharing(true);
        }}
      >
        {tr('chatShare')}
      </button>
      {menu && now !== null && (
        <ul className="chat-access-menu" data-testid="chat-visibility-menu">
          {CHAT_VISIBILITIES.map((v) => (
            <li key={v}>
              <button type="button" data-testid="chat-visibility-option" data-visibility={v} aria-pressed={v === now} disabled={busy} onClick={() => (v === now ? setMenu(false) : void change(v, false))}>
                <strong>{tr(`categoryVisibility_${v}`)}</strong>
                <span className="hint">{tr(`chatVisibilityHint_${v}`)}</span>
              </button>
            </li>
          ))}
          {now !== 'personal' && typeof chat.openFrom === 'number' && (
            <li>
              <button type="button" data-testid="chat-open-earlier" disabled={busy} onClick={() => void change(now, true)}>
                <strong>{tr('chatOpenEarlier')}</strong>
                <span className="hint">{tr('chatOpenEarlierHint')}</span>
              </button>
            </li>
          )}
          {now !== 'personal' && typeof chat.openFrom !== 'number' && chat.hide && (
            <li>
              <button type="button" data-testid="chat-hide-change" data-hide={chat.hide} disabled={busy} onClick={() => void changeHide(chat.hide === 'any' ? 'read' : 'any')}>
                <strong>{tr(chat.hide === 'any' ? 'chatHideLess' : 'chatHideMore')}</strong>
                <span className="hint">{tr(chat.hide === 'any' ? 'chatHideLessHint' : 'chatHideMoreHint')}</span>
              </button>
            </li>
          )}
        </ul>
      )}
      <AccessError code={error} testId="chat-visibility-error" />
      {act && (
        <Dialog labelledBy="chat-open-title" testId="chat-open-dialog" onClose={() => setAct(null)}>
          <OpenWarning act={act} from={now} onCancel={() => setAct(null)} />
        </Dialog>
      )}
      {sharing && <ShareDialog thing={chat} visibility={now} onShared={() => done(closed ? 'hidden' : undefined)} onPersonal={() => done('personal')} onClose={() => setSharing(false)} />}
    </div>
  );
}

export function Dialog({ labelledBy, testId, onClose, children }: { labelledBy: string; testId: string; onClose: () => void; children: ReactNode }): ReactNode {
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div className="dialog-backdrop">
      <section className="dialog chat-share" role="dialog" aria-modal="true" aria-labelledby={labelledBy} data-testid={testId}>
        {children}
      </section>
    </div>
  );
}

/** Кто увидит, что откроется и что останется закрытым. Подтверждают ровно то, что показано: строку даёт сервер. */
function OpenWarning({ act, from, onCancel, file = false }: { act: Act; from: CategoryVisibility | null; onCancel: () => void; file?: boolean }): ReactNode {
  const { tr, lang } = useApp();
  const [notice, setNotice] = useState(act.notice);
  const [chosen, setChosen] = useState<OpeningHistory | null>(act.kind === 'earlier' ? 'all' : null);
  /** Выбрал сам; пока не выбирал, действует то, что прислал сервер. */
  const [hide, setHide] = useState<HideAnswers | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChatAccessError | null>(null);
  // У файла истории нет, а «публичное» бывает: название уже открыто всем (Т16.69).
  const choice = !file && notice.visibility === 'public' && act.kind === 'open';
  const seen = notice.seenAfter;
  const asksHide = notice.answers !== undefined && notice.history === 'all';

  const run = async (history: OpeningHistory | null, how: HideAnswers | null, confirm?: string): Promise<void> => {
    setBusy(true);
    setError(null);
    setChanged(false);
    try {
      await act.run({ ...(history ? { history } : {}), ...(how && history !== 'new' ? { hide: how } : {}), ...(confirm === undefined ? {} : { confirm }) });
    } catch (err) {
      if (err instanceof NotSignedIn) return void signedOut(err);
      const next = noticeOf(err);
      if (next) {
        setNotice(next);
        // Подтвердили, а сервер снова прислал предупреждение: показанное устарело.
        setChanged(confirm !== undefined);
      } else setError(chatAccessError(err));
      setBusy(false);
    }
  };

  const title = file
    ? 'fileOpenTitle'
    : act.kind === 'hide' ? 'chatHideTitle' : act.kind === 'earlier' ? 'chatOpenEarlierTitle' : act.kind === 'person' ? 'chatOpenPersonTitle' : from === 'personal' || from === null ? 'chatOpenTitle' : 'chatOpenPublicTitle';
  return (
    <div className="chat-open" data-testid="chat-open-warning" data-visibility={notice.visibility} data-history={notice.history ?? ''}>
      <h2 id="chat-open-title">{tr(title)}</h2>
      {changed && (
        <p role="alert" className="notice" data-testid="chat-open-changed">
          {tr('chatOpenChanged')}
        </p>
      )}
      <p>{tr('chatOpenSeen')}</p>
      <ul data-testid="chat-open-seen" data-master={seen.master} data-everyone={seen.everyone} data-people={seen.people}>
        {seen.everyone && <li>{tr('chatOpenEveryone')}</li>}
        {seen.master && <li>{tr('chatOpenMaster')}</li>}
        {seen.roles.map((r) => (
          <li key={r.id} data-testid="chat-open-role" data-id={r.id}>
            {fill(lang, 'chatOpenRole', { role: roleName(r, lang), n: String(r.people) })}
          </li>
        ))}
        {notice.named.map((p) => (
          <li key={p.id} data-testid="chat-open-named" data-id={p.id}>
            {p.email}
          </li>
        ))}
      </ul>
      {seen.title && !seen.everyone && <p className="hint">{tr(file ? 'fileOpenTitleOnly' : 'chatOpenTitleOnly')}</p>}
      {choice && (
        <fieldset data-testid="chat-open-history">
          <legend>{tr('chatOpenChoose')}</legend>
          {OPENING_HISTORIES.map((h) => (
            <label key={h} className="chat-open-choice">
              <input
                type="radio"
                name="chat-open-history"
                data-testid="chat-open-history-option"
                data-value={h}
                checked={chosen === h}
                disabled={busy}
                onChange={() => {
                  setChosen(h);
                  void run(h, hide);
                }}
              />
              {tr(`chatOpen_${h}`)}
            </label>
          ))}
        </fieldset>
      )}
      {!file && notice.history !== null && (
        <div data-testid="chat-open-counts" data-messages={notice.messages} data-files={notice.files} data-personal-files={notice.personalFiles}>
          <p>{fill(lang, 'chatOpenMessages', { n: String(notice.messages) })}</p>
          {notice.files > 0 && <p>{fill(lang, 'chatOpenFiles', { n: String(notice.files) })}</p>}
          {notice.personalFiles > 0 && <p>{fill(lang, 'chatOpenPersonalFiles', { n: String(notice.personalFiles) })}</p>}
        </div>
      )}
      {asksHide && notice.answers && (
        <HiddenChoice
          notice={notice}
          answers={notice.answers}
          chosen={hide}
          fixed={act.kind === 'person' || act.kind === 'hide'}
          busy={busy}
          onChoose={(h) => {
            setHide(h);
            void run(chosen, h);
          }}
        />
      )}
      <p className="hint">{tr(file ? 'fileOpenBack' : 'chatOpenBack')}</p>
      <AccessError code={error} testId="chat-open-error" file={file} />
      <div className="actions">
        <button
          type="button"
          className="primary"
          data-testid="chat-open-confirm"
          disabled={busy || notice.confirm === null || (choice && notice.history !== chosen) || (asksHide && hide !== null && notice.hide !== hide)}
          onClick={() => void run(chosen, hide, notice.confirm ?? undefined)}
        >
          {tr(act.kind === 'hide' ? 'chatHideConfirm' : file || act.kind === 'person' ? 'chatShare' : 'chatOpenConfirm')}
        </button>
        <button type="button" data-testid="chat-open-cancel" onClick={onCancel}>
          {tr('chatOpenCancel')}
        </button>
      </div>
    </div>
  );
}

/** Какие прежние ответы закроются (Т05.33, Т05.39, Т05.43). Скрывать из-за выбора нечего — выбора нет. */
function HiddenChoice({
  notice,
  answers,
  chosen,
  fixed,
  busy,
  onChoose,
}: {
  notice: OpeningNotice;
  answers: HiddenAnswers;
  /** Нажатое; числа и предупреждение к нему ещё идут. */
  chosen: HideAnswers | null;
  /** Способ уже выбран: только числа. */
  fixed: boolean;
  busy: boolean;
  onChoose: (hide: HideAnswers) => void;
}): ReactNode {
  const { tr, lang } = useApp();
  const { total, hidden, unknown } = answers;
  const now = notice.hide ?? 'read';
  // Закрытое при любом способе — отдельным числом: под способом только то, что закроется из-за него.
  const count = (h: HideAnswers): string => fill(lang, 'chatHideCount', { n: String(hidden[h] - unknown), total: String(total) });
  const matters = hidden.any > unknown;
  const mentioned = notice.mentioned;
  const names = now === 'read' && (mentioned ? mentioned.chats + mentioned.files > 0 : hidden.any > hidden.read);
  if (hidden.any === 0) return null;
  return (
    <div data-testid="chat-hide" data-hide={now} data-total={total} data-read={hidden.read} data-any={hidden.any} data-unknown={unknown}>
      {matters && !fixed && (
        <fieldset data-testid="chat-hide-choice">
          <legend>{tr('chatHideChoose')}</legend>
          {HIDE_ANSWERS.map((h) => (
            <label key={h} className="chat-open-choice">
              <input type="radio" name="chat-hide" data-testid="chat-hide-option" data-value={h} checked={(chosen ?? now) === h} disabled={busy} onChange={() => onChoose(h)} />
              <span>
                {tr(`chatHide_${h}`)}
                <span className="hint chat-hide-count">{count(h)}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {matters && fixed && (
        <p>
          {tr(`chatHide_${now}`)}. {count(now)}
        </p>
      )}
      {unknown > 0 && <p data-testid="chat-hide-unknown">{fill(lang, 'chatHideUnknown', { n: String(unknown), total: String(total) })}</p>}
      <p>{tr('chatHideAfter')}</p>
      {names && (
        <p className="notice" data-testid="chat-hide-names">
          {tr('chatHideNames')}
          {mentioned && ` ${fill(lang, 'chatHideNamesCount', { chats: String(mentioned.chats), files: String(mentioned.files) })}`}
        </p>
      )}
    </div>
  );
}

/** Дать доступ по просьбе к своему личному файлу: предупреждение то же, что у «Поделиться» (Т16.69). */
export function GrantDialog({ notice, run, onClose }: { notice: OpeningNotice; run: Act['run']; onClose: () => void }): ReactNode {
  return (
    <Dialog labelledBy="chat-open-title" testId="access-grant-dialog" onClose={onClose}>
      <OpenWarning act={{ run, notice, kind: 'open' }} from="personal" onCancel={onClose} file />
    </Dialog>
  );
}

/** Название своего личного файла увидят все (Т16.69); содержимое от этого никому не открывается. */
export function TitleDialog({ id, first, onDone, onClose }: { id: string; first: OpeningNotice; onDone: () => void; onClose: () => void }): ReactNode {
  const { tr } = useApp();
  const [notice, setNotice] = useState(first);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChatAccessError | null>(null);
  const shared = notice.seenAfter.master;

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setChanged(false);
    try {
      await patchVisibility(id, 'public', notice.confirm === null ? {} : { confirm: notice.confirm });
      onDone();
    } catch (err) {
      if (signedOut(err)) return;
      const next = noticeOf(err);
      if (next) {
        setNotice(next);
        setChanged(true);
      } else setError(chatAccessError(err));
      setBusy(false);
    }
  };

  return (
    <Dialog labelledBy="file-title-title" testId="file-title-dialog" onClose={onClose}>
      <h2 id="file-title-title">{tr('fileTitleAsk')}</h2>
      {changed && (
        <p role="alert" className="notice" data-testid="file-title-changed">
          {tr('chatOpenChanged')}
        </p>
      )}
      <p>{tr('fileTitleWhat')}</p>
      <p data-testid="file-title-readers" data-shared={shared}>
        {tr(shared ? 'fileTitleReadersShared' : 'fileTitleReadersMe')}
      </p>
      <AccessError code={error} testId="file-title-error" file />
      <div className="actions">
        <button type="button" className="primary" data-testid="file-title-confirm" disabled={busy || notice.confirm === null} onClick={() => void confirm()}>
          {tr('fileTitleConfirm')}
        </button>
        <button type="button" data-testid="file-title-cancel" onClick={onClose}>
          {tr('chatOpenCancel')}
        </button>
      </div>
    </Dialog>
  );
}

export function ShareDialog({
  thing,
  file = false,
  visibility = null,
  onShared,
  onPersonal,
  onClose,
}: {
  thing: { id: string; personal: boolean };
  /** Слова о файле, а не о чате. */
  file?: boolean;
  visibility?: CategoryVisibility | null;
  onShared: () => void;
  onPersonal: () => void;
  onClose: () => void;
}): ReactNode {
  const { tr } = useApp();
  const [email, setEmail] = useState('');
  const [grants, setGrants] = useState<ThingGrant[] | null>(null);
  const [act, setAct] = useState<Act | null>(null);
  const [offer, setOffer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChatAccessError | null>(null);

  const load = useCallback((): Promise<void> => {
    return getThingGrants(thing.id).then(setGrants, (err: unknown) => {
      if (!signedOut(err)) setError(chatAccessError(err));
    });
  }, [thing.id]);
  useEffect(() => void load(), [load]);

  const attempt = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      if (!signedOut(err)) setError(chatAccessError(err));
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent): void => {
    e.preventDefault();
    const to = email.trim();
    if (to === '') return setError('bad-email');
    const run = async (opening: Opening): Promise<void> => {
      await shareThing(thing.id, to, opening);
      setAct(null);
      setEmail('');
      setOffer(false);
      onShared();
      await load();
    };
    void attempt(async () => {
      try {
        await run({});
      } catch (err) {
        const notice = noticeOf(err);
        if (!notice) throw err;
        setAct({ run, notice, kind: thing.personal ? 'open' : 'person' });
      }
    });
  };

  const revoke = (personId: string): void =>
    void attempt(async () => {
      const { offerPersonal } = await revokeAccess(thing.id, personId);
      setOffer(offerPersonal);
      await load();
    });

  if (act) {
    return (
      <Dialog labelledBy="chat-open-title" testId="chat-share-dialog" onClose={onClose}>
        <OpenWarning act={act} from={visibility} onCancel={() => setAct(null)} file={file} />
      </Dialog>
    );
  }
  return (
    <Dialog labelledBy="chat-share-title" testId="chat-share-dialog" onClose={onClose}>
      <h2 id="chat-share-title">{tr(file ? 'fileShareTitle' : 'chatShareTitle')}</h2>
      <p className="hint">{tr(file ? 'fileShareHint' : 'chatShareHint')}</p>
      <form onSubmit={submit} noValidate>
        <label className="field">
          {tr('llmShareAddEmail')}
          <input type="email" autoFocus autoComplete="off" data-testid="chat-share-email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <div className="actions">
          <button type="submit" className="primary" data-testid="chat-share-submit" disabled={busy}>
            {tr('chatShare')}
          </button>
          <button type="button" data-testid="chat-share-close" onClick={onClose}>
            {tr('chatShareClose')}
          </button>
        </div>
      </form>
      <AccessError code={error} testId="chat-share-error" file={file} />
      {offer && (
        <OfferPersonal
          file={file}
          busy={busy}
          onYes={() =>
            void attempt(async () => {
              await patchVisibility(thing.id, 'personal');
              setOffer(false);
              onPersonal();
            })
          }
          onNo={() => setOffer(false)}
        />
      )}
      {grants !== null && (
        <>
          <h3>{tr('thingAccess')}</h3>
          {grants.length === 0 ? (
            <p className="empty" data-testid="chat-share-empty">
              {tr('thingAccessEmpty')}
            </p>
          ) : (
            <ul className="list">
              {grants.map((g) => (
                <li key={g.person.id} data-testid="chat-share-person" data-id={g.person.id}>
                  <span>
                    {g.person.email}
                    {g.byRequest && <span className="hint"> · {tr('thingAccessByRequest')}</span>}
                  </span>
                  <button type="button" data-testid="chat-share-revoke" disabled={busy} onClick={() => revoke(g.person.id)}>
                    {tr('thingAccessRevoke')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Dialog>
  );
}

/** Доступ забрали у последнего: Мастер всё ещё видит, вернуть «личное» предлагает Система (Т05.31). */
export function OfferPersonal({ file, busy, onYes, onNo }: { file: boolean; busy: boolean; onYes: () => void; onNo: () => void }): ReactNode {
  const { tr } = useApp();
  return (
    <div className="notice" role="status" data-testid="chat-offer-personal">
      <p>{tr(file ? 'fileOfferPersonal' : 'chatOfferPersonal')}</p>
      <div className="actions">
        <button type="button" className="primary" data-testid="chat-offer-personal-yes" disabled={busy} onClick={onYes}>
          {tr('chatOfferPersonalYes')}
        </button>
        <button type="button" data-testid="chat-offer-personal-no" onClick={onNo}>
          {tr('chatOfferPersonalNo')}
        </button>
      </div>
    </div>
  );
}
