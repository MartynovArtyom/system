// Счётчики непрочитанного (карточка 4.2; Т14.01, Т14.02): одно состояние на всю страницу — кнопка, центр
// уведомлений, стол, плитка кабинета и список чатов смотрят сюда, поэтому открытое гаснет везде сразу.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError, getNotificationCounters, NotSignedIn, type NotificationCounters } from './api';
import { LOGIN_PATH } from './auth/screens';
import { replace, usePath } from './router';

/** Как часто спрашивать счётчики, пока вкладка видна (предел исполнителя, #247 7944389002 п. 5). */
export const POLL_MS = 15_000;

export interface NotificationsState {
  /** null — ещё не пришли или сервер их не отдал. */
  counters: NotificationCounters | null;
  setCounters: (c: NotificationCounters) => void;
  /** Растёт, когда счётчики изменились: спискам пора перечитать себя. */
  version: number;
  open: boolean;
  setOpen: (open: boolean) => void;
}

const Context = createContext<NotificationsState | null>(null);

export function useNotifications(): NotificationsState {
  const ctx = useContext(Context);
  if (!ctx) throw new Error('NotificationsProvider не задан');
  return ctx;
}

const isVisible = (): boolean => document.visibilityState !== 'hidden';

/** Видна ли вкладка: скрытая не опрашивает сервер и не считает чат открытым на глазах. */
export function useVisible(): boolean {
  const [visible, setVisible] = useState(isVisible);
  useEffect(() => {
    const on = (): void => setVisible(isVisible());
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return visible;
}

/** Чат, в котором человек что-то делал, оказался в архиве (6.132): открытая страница чата перечитывает себя. */
export const CHAT_ARCHIVED = 'system:chat-archived';

/**
 * Отказ, о котором на месте говорить не нужно. Сессия кончилась — на экран входа. Чат убрали в архив — страница чата
 * показывает его архивным; нет её — отказ остаётся тому, кто спрашивал.
 */
export function signedOut(err: unknown): boolean {
  if (err instanceof ApiError && err.status === 409 && err.code === 'archived')
    return !window.dispatchEvent(new Event(CHAT_ARCHIVED, { cancelable: true }));
  if (!(err instanceof NotSignedIn)) return false;
  replace(LOGIN_PATH);
  return true;
}

export function NotificationsProvider({ children }: { children: ReactNode }): ReactNode {
  const [state, setState] = useState<{ counters: NotificationCounters | null; version: number }>({ counters: null, version: 0 });
  const [open, setOpen] = useState(false);
  const path = usePath();
  const visible = useVisible();

  const setCounters = useCallback((c: NotificationCounters) => {
    setState((prev) =>
      prev.counters && prev.counters.answers === c.answers && prev.counters.system === c.system
        ? prev
        : // Первые счётчики — не перемена: списки читают себя сами при открытии.
          { counters: { answers: c.answers, system: c.system }, version: prev.counters ? prev.version + 1 : prev.version },
    );
  }, []);

  // При входе, при переходе между экранами, при возвращении на вкладку и раз в POLL_MS, пока вкладка видна.
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    const load = (): void => {
      getNotificationCounters()
        .then((c) => alive && setCounters(c))
        // Сбой счётчиков экрану не мешает: остаётся прежнее число, следующий опрос повторит.
        .catch((err: unknown) => alive && signedOut(err));
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [path, visible, setCounters]);

  // Переход на другой экран закрывает центр уведомлений.
  useEffect(() => setOpen(false), [path]);

  const value = useMemo<NotificationsState>(() => ({ ...state, setCounters, open, setOpen }), [state, setCounters, open]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
