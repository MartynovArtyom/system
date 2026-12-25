// Запрос доступа (карточка 5.7; Т11.24, Т11.27, Т11.29–Т11.33): карточка «нет доступа» с кнопкой (Э64) и запрос
// в чате уведомлений (Э70). Метки — #271 7948843863, договор сервера — #253 7945444432.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { answerAccessRequest, ApiError, askAccess, getAccessRequest, openThing, type AccessRequest, type ClosedThing, type OpeningNotice, type SystemEvent, type ThingRef } from './api';
import { useApp } from './app-context';
import { GrantDialog, noticeOf } from './chat-access';
import { Link } from './link';
import { dateTime } from './llm-limits';
import { fill } from './notification-text';
import { signedOut, useNotifications } from './notifications-context';
import { thingAddress, thingFail, thingPath, type ThingFail } from './thing-model';

function ThingError({ fail, testId }: { fail: ThingFail | null; testId: string }): ReactNode {
  const { lang } = useApp();
  if (!fail) return null;
  return (
    <p role="alert" className="save-error" data-testid={testId} data-error={fail.code}>
      {fill(lang, `thingError_${fail.code}`, { at: fail.retryAt ? dateTime(fail.retryAt, lang) : '—' })}
    </p>
  );
}
export { ThingError };

/**
 * Э64. closed: null — вещь скрыта или её нет: без имени и без кнопки, одинаково. onOpened — доступ дали, пока карточка
 * на экране: ответ приходит уведомлением, поэтому вещь спрашивается заново, когда меняются счётчики.
 */
export function NoAccess({ id, closed, onOpened }: { id: string; closed: ClosedThing | null; onOpened: () => void }): ReactNode {
  const { tr, lang } = useApp();
  const { version } = useNotifications();
  const [request, setRequest] = useState(closed?.request ?? null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<ThingFail | null>(null);
  const seen = useRef(version);
  const asked = request !== null;

  useEffect(() => {
    if (!asked || seen.current === version) return;
    seen.current = version;
    let alive = true;
    openThing(id).then(
      (r) => {
        if (!alive) return;
        if ('thing' in r) onOpened();
        else setRequest(r.closed?.request ?? null);
      },
      (err: unknown) => alive && signedOut(err),
    );
    return () => {
      alive = false;
    };
  }, [id, asked, version, onOpened]);

  const ask = async (): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      setRequest(await askAccess(id));
    } catch (err) {
      if (signedOut(err)) return;
      // Пока человек смотрел на карточку, вещь ему открыли.
      if (err instanceof ApiError && err.code === 'already-open') onOpened();
      else setFail(thingFail(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="no-access" data-testid="no-access" data-named={closed ? 'true' : 'false'}>
      <p className="no-access-title">{closed ? fill(lang, 'noAccessNamed', { name: closed.thing.title }) : tr('noAccess')}</p>
      {closed &&
        (asked ? (
          <p role="status" data-testid="access-asked">
            {tr('accessAsked')}
          </p>
        ) : (
          <>
            <p className="hint">{tr('accessAskHint')}</p>
            <button type="button" className="primary" data-testid="access-ask" disabled={busy} onClick={() => void ask()}>
              {tr('accessAsk')}
            </button>
          </>
        ))}
      <ThingError fail={fail} testId="access-ask-error" />
      <Link to="/home">{tr('home')}</Link>
    </div>
  );
}

const ACCESS_CODES: readonly string[] = ['access.requested', 'access.granted', 'access.denied'];
export const isAccessEvent = (code: string): boolean => ACCESS_CODES.includes(code);

const thingOf = (event: SystemEvent): ThingRef | null => {
  const t = event.params['thing'] as Partial<ThingRef> | undefined;
  return typeof t?.id === 'string' && typeof t.kind === 'string' ? { id: t.id, kind: t.kind, title: t.title ?? '' } : null;
};

/** Событие запроса в чате уведомлений: фраза приходит в children, здесь состояние, кнопки и ссылка. */
export function AccessRequestCard({ event, children }: { event: SystemEvent; children: ReactNode }): ReactNode {
  const { tr } = useApp();
  const id = typeof event.params['requestId'] === 'string' ? event.params['requestId'] : null;
  const thing = thingOf(event);
  if (event.code === 'access.requested' && id !== null) return <Answer id={id}>{children}</Answer>;
  const granted = event.code === 'access.granted';
  return (
    <div className="access-request" data-testid="access-request" data-id={id ?? undefined} data-state={granted ? 'granted' : 'denied'}>
      {children}
      {granted && thing && (
        <Link to={thingAddress(thing)} testId="access-open-thing">
          {tr('accessOpenThing')}
        </Link>
      )}
    </div>
  );
}

const decidedBy = (err: unknown): AccessRequest | undefined =>
  err instanceof ApiError && err.code === 'already-decided' ? (err.body as { request?: AccessRequest }).request : undefined;

/** Получателю: ответить можно, пока не ответил другой; состояние — с сервера, а не из события. */
function Answer({ id, children }: { id: string; children: ReactNode }): ReactNode {
  const { tr, lang } = useApp();
  const { version } = useNotifications();
  const [request, setRequest] = useState<AccessRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<ThingFail | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<OpeningNotice | null>(null);

  useEffect(() => {
    let alive = true;
    getAccessRequest(id).then(
      (r) => {
        if (!alive) return;
        setRequest(r);
        setFail(null);
      },
      (err: unknown) => {
        if (alive && !signedOut(err)) setFail(thingFail(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [id, version, attempt]);

  const answer = async (what: 'grant' | 'deny'): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      setRequest(await answerAccessRequest(id, what));
    } catch (err) {
      if (signedOut(err)) return;
      const warning = noticeOf(err);
      const decided = decidedBy(err);
      if (warning) setNotice(warning);
      else if (decided) setRequest(decided);
      else setFail(thingFail(err));
    } finally {
      setBusy(false);
    }
  };

  /** Подтверждённое в предупреждении; пока его читали, на просьбу могли ответить в другой вкладке. */
  const grant = async ({ confirm }: { confirm?: string }): Promise<void> => {
    try {
      setRequest(await answerAccessRequest(id, 'grant', confirm));
    } catch (err) {
      const decided = decidedBy(err);
      if (!decided) throw err;
      setRequest(decided);
    }
    setNotice(null);
  };

  // Право отвечать пропало (роль сменили): запрос больше не виден, отвечать нечем.
  const gone = fail?.code === 'not-found' || fail?.code === 'forbidden';
  return (
    <div className="access-request" data-testid="access-request" data-id={id} data-state={request?.state}>
      {children}
      {request?.state === 'open' && !gone && (
        <div className="chat-message-actions">
          <button type="button" className="primary" data-testid="access-grant" disabled={busy} onClick={() => void answer('grant')}>
            {tr('accessGrant')}
          </button>
          <button type="button" data-testid="access-deny" disabled={busy} onClick={() => void answer('deny')}>
            {tr('accessDeny')}
          </button>
        </div>
      )}
      {notice && <GrantDialog notice={notice} run={grant} onClose={() => setNotice(null)} />}
      {request && request.state !== 'open' && (
        <p className="hint" data-testid="access-decided-by">
          {fill(lang, request.state === 'granted' ? 'accessGrantedBy' : 'accessDeniedBy', { person: request.decidedBy?.email ?? tr('eventSomeone') })}
        </p>
      )}
      <ThingError fail={fail} testId="access-request-error" />
      {fail?.code === 'failed' && request === null && (
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>
          {tr('retry')}
        </button>
      )}
      {request && !gone && (
        <Link to={thingPath(request.thing.id)} testId="access-open-thing">
          {tr('accessOpenThing')}
        </Link>
      )}
    </div>
  );
}
