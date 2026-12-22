// Центр уведомлений (Э22) и его кнопка — карточка 4.2; Т14.02, Т14.03. Метки — #247 7944376979, решение 7944389002.
// Здесь только ответы агентов; системные события приходят в чат уведомлений (Т14.04), сюда — одна строка с их числом.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { getChats, getNotifications, readAllNotifications, type Notification } from './api';
import { useApp } from './app-context';
import { Link } from './link';
import { dateTime } from './llm-limits';
import { answerKey, capped, fill } from './notification-text';
import { signedOut, useNotifications } from './notifications-context';

// Адрес чата — здесь, а не из chat.tsx: тот импортирует страницу, а страница — этот файл.
const chatAt = (chatId: string, messageId?: string): string =>
  `/cabinet/comp/chats/${encodeURIComponent(chatId)}${messageId ? `?message=${encodeURIComponent(messageId)}` : ''}`;

export function NotificationsButton({ testId }: { testId: string }): ReactNode {
  const { tr } = useApp();
  const { counters, open, setOpen } = useNotifications();
  const count = counters ? counters.answers + counters.system : 0;
  return (
    <button type="button" className="nav-notifications" aria-expanded={open} data-testid={testId} data-count={count} onClick={() => setOpen(!open)}>
      {tr('notifications')}
      {count > 0 && (
        <span className="unread" data-testid="notifications-count">
          {capped(count)}
        </span>
      )}
    </button>
  );
}

export interface AnswersList {
  items: Notification[] | null;
  failed: boolean;
  hasMore: boolean;
  more: () => void;
  retry: () => void;
}

/** Ответы агентов, от новых к старым. Счётчики изменились — перечитываются все уже показанные страницы. */
export function useAnswers(unread: boolean): AnswersList {
  const { version } = useNotifications();
  const [items, setItems] = useState<Notification[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const pages = useRef(1);
  const run = useRef(0);

  const load = useCallback(
    async (count: number): Promise<void> => {
      const mine = ++run.current;
      try {
        const all: Notification[] = [];
        let next: string | null = null;
        let got = 0;
        do {
          const page: Awaited<ReturnType<typeof getNotifications>> = await getNotifications({ kind: 'answer', unread, ...(next ? { cursor: next } : {}) });
          if (mine !== run.current) return;
          all.push(...page.notifications.filter((n) => !all.some((x) => x.id === n.id)));
          next = page.nextCursor;
          got++;
        } while (next !== null && got < count);
        pages.current = got;
        setItems(all);
        setCursor(next);
        setFailed(false);
      } catch (err) {
        if (mine === run.current && !signedOut(err)) setFailed(true);
      }
    },
    [unread],
  );

  // Другой фильтр — другой список: прежний не показываем под новым названием.
  useEffect(() => {
    pages.current = 1;
    setItems(null);
    setFailed(false);
  }, [unread]);
  useEffect(() => {
    void load(pages.current);
    return () => {
      run.current++;
    };
  }, [load, version, attempt]);

  return {
    items,
    failed,
    hasMore: cursor !== null,
    more: () => void load(pages.current + 1),
    retry: () => setAttempt((n) => n + 1),
  };
}

/** Одно уведомление об ответе: название чата, что случилось, когда. Клик открывает чат на этом сообщении (Т14.03). */
export function AnswerLink({ n, testId, onOpen }: { n: Notification; testId: string; onOpen?: () => void }): ReactNode {
  const { tr, lang } = useApp();
  return (
    <Link
      to={chatAt(n.chat.id, n.messageId)}
      className={`answer${n.read ? '' : ' new'}`}
      testId={testId}
      data={{
        'data-id': n.id,
        'data-code': n.code,
        'data-read': n.read ? 'true' : 'false',
        'data-chat': n.chat.id,
        'data-message': n.messageId,
      }}
      {...(onOpen ? { onGo: onOpen } : {})}
    >
      <span className="answer-chat" data-testid="notification-chat">
        {n.chat.titleHidden ? tr('notificationTitleHidden') : (n.chat.title ?? tr('chatUntitled'))}
      </span>
      <span>{tr(answerKey(n.code))}</span>
      <span className="hint">
        {dateTime(n.createdAt, lang)}
        {!n.read && <span className="answer-new"> · {tr('notificationNew')}</span>}
      </span>
    </Link>
  );
}

export function NotificationsPanel(): ReactNode {
  const { open } = useNotifications();
  return open ? <Panel /> : null;
}

function Panel(): ReactNode {
  const { tr, lang } = useApp();
  const { counters, setCounters, setOpen, version } = useNotifications();
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);
  const [systemChat, setSystemChat] = useState<string | null>(null);
  const list = useAnswers(unread);
  const closeRef = useRef<HTMLButtonElement>(null);
  const system = counters?.system ?? 0;
  const total = system + (counters?.answers ?? 0);

  // Открыли с клавиатуры — фокус внутри; закрыли — вернулся туда, где был.
  useEffect(() => {
    const before = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen]);

  // Чат уведомлений приходит рядом со списком чатов; пока его нет, строка системных ведёт в «Комп», где он тоже виден.
  useEffect(() => {
    if (systemChat) return;
    let alive = true;
    getChats()
      .then((r) => alive && setSystemChat(r.notifications?.chat.id ?? null))
      .catch((err: unknown) => alive && signedOut(err));
    return () => {
      alive = false;
    };
  }, [systemChat, version]);

  const readAll = async (): Promise<void> => {
    setBusy(true);
    setActionFailed(false);
    try {
      setCounters(await readAllNotifications());
    } catch (err) {
      if (!signedOut(err)) setActionFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const close = (): void => setOpen(false);
  return (
    <section className="notifications" role="dialog" aria-label={tr('notifications')} data-testid="notifications-panel">
      <div className="notifications-head">
        <h2>{tr('notifications')}</h2>
        <button type="button" ref={closeRef} data-testid="notifications-close" onClick={close}>
          {tr('close')}
        </button>
      </div>
      <Link
        to={systemChat ? chatAt(systemChat) : '/cabinet/comp'}
        className={`answer${system > 0 ? ' new' : ''}`}
        testId="notifications-system"
        data={{ 'data-count': system }}
        onGo={close}
      >
        {system > 0 ? fill(lang, 'notificationsSystemNew', { n: capped(system) }) : tr('notificationsSystem')}
      </Link>
      <div className="notifications-tools">
        <div className="tabs" role="group" aria-label={tr('notificationsFilter')}>
          <button type="button" aria-pressed={!unread} data-testid="notifications-filter-all" onClick={() => setUnread(false)}>
            {tr('notificationsAll')}
          </button>
          <button type="button" aria-pressed={unread} data-testid="notifications-filter-unread" onClick={() => setUnread(true)}>
            {tr('notificationsUnread')}
          </button>
        </div>
        {total > 0 && (
          <button type="button" data-testid="notifications-read-all" disabled={busy} onClick={() => void readAll()}>
            {tr('notificationsReadAll')}
          </button>
        )}
      </div>
      {actionFailed && (
        <p role="alert" className="save-error" data-testid="notifications-action-error">
          {tr('notificationsActionError')}
        </p>
      )}
      {list.failed && (
        <div role="alert" className="save-error" data-testid="notifications-error">
          <p>{tr('notificationsError')}</p>
          <button type="button" data-testid="notifications-retry" onClick={list.retry}>
            {tr('retry')}
          </button>
        </div>
      )}
      {list.items === null && !list.failed && (
        <p className="status" role="status" data-testid="notifications-loading">
          {tr('loading')}
        </p>
      )}
      {list.items?.length === 0 && (
        <p className="empty" data-testid="notifications-empty" data-filter={unread ? 'unread' : 'all'}>
          {tr(unread ? 'notificationsEmptyUnread' : 'notificationsEmptyAll')}
        </p>
      )}
      {list.items !== null && list.items.length > 0 && (
        <ul className="list" data-testid="notifications-list">
          {list.items.map((n) => (
            <li key={n.id}>
              <AnswerLink n={n} testId="notification" onOpen={close} />
            </li>
          ))}
        </ul>
      )}
      {list.hasMore && (
        <button type="button" data-testid="notifications-more" onClick={list.more}>
          {tr('notificationsMore')}
        </button>
      )}
    </section>
  );
}
