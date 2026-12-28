import { useEffect, type RefObject } from 'react';

/** Список поверх экрана закрывают Esc и нажатие мимо. */
export function useDismiss(open: boolean, box: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const key = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') close();
    };
    const away = (e: PointerEvent): void => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) close();
    };
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', away);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerdown', away);
    };
  }, [open, box, close]);
}
