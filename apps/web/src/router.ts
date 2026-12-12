import { useEffect, useState } from 'react';

/**
 * Маленький маршрутизатор на History API: без зависимости. В history.state хранится номер шага,
 * чтобы «← Назад» вёл туда, откуда человек пришёл, а без истории (открыто по ссылке) — на подпись «Назад в X».
 */
const EVENT = 'system:navigate';

interface NavState {
  idx: number;
}

function currentIdx(): number {
  const s = window.history.state as NavState | null;
  return typeof s?.idx === 'number' ? s.idx : 0;
}

export function navigate(to: string): void {
  if (to === window.location.pathname) return;
  window.history.pushState({ idx: currentIdx() + 1 } satisfies NavState, '', to);
  window.dispatchEvent(new Event(EVENT));
}

export function replace(to: string): void {
  window.history.replaceState({ idx: currentIdx() } satisfies NavState, '', to);
  window.dispatchEvent(new Event(EVENT));
}

/** Назад туда, откуда пришёл; если истории внутри Системы нет — на запасную цель. */
export function goBack(fallback: string): void {
  if (currentIdx() > 0) window.history.back();
  else navigate(fallback);
}

export function usePath(): string {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const on = (): void => setPath(window.location.pathname);
    window.addEventListener('popstate', on);
    window.addEventListener(EVENT, on);
    return () => {
      window.removeEventListener('popstate', on);
      window.removeEventListener(EVENT, on);
    };
  }, []);
  return path;
}
