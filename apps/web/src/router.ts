import { useEffect, useState } from 'react';

/**
 * Маленький маршрутизатор на History API: без зависимости. В history.state хранится номер шага,
 * чтобы «← Назад» вёл туда, откуда человек пришёл, а без истории (открыто по ссылке) — на подпись «Назад в X».
 */
const EVENT = 'system:navigate';

interface NavState {
  idx: number;
  /** Метка записи истории: по ней экран узнаёт, что к нему вернулись «Назад», а не открыли заново. */
  key?: string;
}

function currentIdx(): number {
  const s = window.history.state as NavState | null;
  return typeof s?.idx === 'number' ? s.idx : 0;
}

export function entryKey(): string {
  const s = window.history.state as NavState | null;
  return typeof s?.key === 'string' ? s.key : '';
}

let entries = 0;
/** Счётчика мало: после перезагрузки он начался бы сначала и совпал с меткой старой записи. */
const newKey = (): string => `${Date.now()}-${++entries}`;

export function navigate(to: string): void {
  if (to === window.location.pathname + window.location.search) return;
  window.history.pushState({ idx: currentIdx() + 1, key: newKey() } satisfies NavState, '', to);
  window.dispatchEvent(new Event(EVENT));
}

export function replace(to: string): void {
  window.history.replaceState({ idx: currentIdx(), key: entryKey() } satisfies NavState, '', to);
  window.dispatchEvent(new Event(EVENT));
}

/** Назад туда, откуда пришёл; если истории внутри Системы нет — на запасную цель. */
export function goBack(fallback: string): void {
  if (currentIdx() > 0) window.history.back();
  else navigate(fallback);
}

/** Часть адреса, за которой следит экран: меняется при переходе внутри Системы и по «Назад» браузера. */
function useLocation(read: () => string): string {
  const [value, setValue] = useState(read);
  useEffect(() => {
    const on = (): void => setValue(read());
    window.addEventListener('popstate', on);
    window.addEventListener(EVENT, on);
    return () => {
      window.removeEventListener('popstate', on);
      window.removeEventListener(EVENT, on);
    };
  }, [read]);
  return value;
}

const readPath = (): string => window.location.pathname;
const readSearch = (): string => window.location.search;

export const usePath = (): string => useLocation(readPath);
/** Строка запроса (?message= у чата): переход к другому сообщению того же чата путь не меняет. */
export const useSearch = (): string => useLocation(readSearch);
