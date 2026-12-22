// Стол кабинета (Э21) — карточка 4.2; Т04.25, Т14.03. Только непрочитанные ответы: открытое со стола исчезает,
// копии ответа на столе нет — карточка ведёт к сообщению в чате. Итоги процессов появятся здесь на этапе 6.
import type { ReactNode } from 'react';
import { useApp } from './app-context';
import { Page } from './layout';
import { AnswerLink, useAnswers } from './notifications';

export const DESK_PATH = '/cabinet/desk';

export function DeskScreen(): ReactNode {
  const { tr } = useApp();
  const list = useAnswers(true);
  return (
    <Page
      testId="screen-desk"
      title={tr('tile_desk')}
      back={{ fallback: '/cabinet', crumbs: [{ label: 'cabinetTitle', to: '/cabinet' }, { label: 'tile_desk' }] }}
    >
      {list.failed && (
        <div role="alert" className="save-error" data-testid="desk-error">
          <p>{tr('notificationsError')}</p>
          <button type="button" data-testid="desk-retry" onClick={list.retry}>
            {tr('retry')}
          </button>
        </div>
      )}
      {list.items === null && !list.failed && (
        <p className="status" role="status" data-testid="desk-loading">
          {tr('loading')}
        </p>
      )}
      {list.items?.length === 0 && (
        <p className="empty" data-testid="desk-empty">
          {tr('deskEmpty')}
        </p>
      )}
      {list.items !== null && list.items.length > 0 && (
        <ul className="desk-cards">
          {list.items.map((n) => (
            <li key={n.id}>
              <AnswerLink n={n} testId="desk-card" />
            </li>
          ))}
        </ul>
      )}
      {list.hasMore && (
        <button type="button" data-testid="desk-more" onClick={list.more}>
          {tr('notificationsMore')}
        </button>
      )}
    </Page>
  );
}
