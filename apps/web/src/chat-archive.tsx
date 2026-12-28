// Архив чатов (карточка 6.132, #588; Т05.03, Т05.60): меню «⋯» у своего чата и строка вместо поля ввода. Сервер — 6.118:
// архивный чат читают целиком, писать в него нельзя никому. Договор экрана — 8137287970.
import { useCallback, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Chat } from './api';
import { useApp } from './app-context';
import { useDismiss } from './dismiss';

/**
 * Автор ли смотрящий. Читающему чужой чат сервер отвечает canSend: false, но в архиве так отвечает и автору. Тогда автора
 * выдаёт сам чат: личный открыт только ему, а способ закрывать ответы (hide) сервер отдаёт только ему. Верно, пока каждый чат
 * рождается личным (#588 8137541954); появятся другие — нужно явное поле сервера.
 */
export const isMine = (c: Chat): boolean => c.canSend !== false || (c.archived === true && (c.personal || (c.hide ?? null) !== null));

export function ChatMenu({ archived, busy, failed, onArchive }: { archived: boolean; busy: boolean; failed: boolean; onArchive: (archived: boolean) => void }): ReactNode {
  const { tr } = useApp();
  const [open, setOpen] = useState(false);
  const box: RefObject<HTMLDivElement | null> = useRef(null);
  useDismiss(open, box, useCallback(() => setOpen(false), []));
  return (
    <>
      <div className="chat-menu" ref={box}>
        <button type="button" data-testid="chat-menu" aria-haspopup="menu" aria-expanded={open} aria-label={tr('chatMenu')} onClick={() => setOpen((v) => !v)}>
          ⋯
        </button>
        {open && (
          <div className="chat-menu-list" role="menu" data-testid="chat-menu-list">
            <button
              type="button"
              role="menuitem"
              data-testid={archived ? 'chat-menu-unarchive' : 'chat-archive'}
              disabled={busy}
              onClick={() => {
                setOpen(false);
                onArchive(!archived);
              }}
            >
              {tr(archived ? 'chatUnarchiveMenu' : 'chatArchive')}
            </button>
          </div>
        )}
      </div>
      {failed && (
        <p role="alert" className="save-error" data-testid="chat-archive-error">
          {tr('chatArchiveError')}
        </p>
      )}
    </>
  );
}

/** На месте поля ввода. just — в архив убрали только что, отсюда же: рядом «Отменить», а не «Вернуть». */
export function ArchivedLine({ mine, just, busy, onReturn, children }: { mine: boolean; just: boolean; busy: boolean; onReturn: () => void; children?: ReactNode }): ReactNode {
  const { tr } = useApp();
  return (
    <div className="notice chat-archived">
      <p role="status" data-testid="chat-archived">
        {tr('chatArchived')}
      </p>
      {mine && (
        <button type="button" data-testid={just ? 'chat-archive-undo' : 'chat-unarchive'} disabled={busy} onClick={onReturn}>
          {tr(just ? 'chatArchiveUndo' : 'chatUnarchive')}
        </button>
      )}
      {children}
    </div>
  );
}
