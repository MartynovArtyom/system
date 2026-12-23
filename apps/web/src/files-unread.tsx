// Агент ответил, не видя содержимого приложенных файлов (карточка 5.17, Т16.53). Метки data-testid — #325 7983791512.
import type { ReactNode } from 'react';
import type { FileUnread } from './api';
import { useApp } from './app-context';
import { fill } from './notification-text';

export const UNREAD_REASONS = ['kind', 'kind-any', 'too-large', 'no-room', 'no-tools', 'unavailable'] as const;
/** Причины, при которых поможет другая модель. */
const MODEL_REASONS: readonly string[] = ['kind', 'no-tools'];
export const helpsAnotherModel = (files: readonly FileUnread[]): boolean => files.some((f) => MODEL_REASONS.includes(f.reason));

/** По строке на причину. Имени может не быть: сообщение с файлом выше показанного. */
export function FilesUnread({ files, names }: { files: readonly FileUnread[]; names: ReadonlyMap<string, string> }): ReactNode {
  const { tr, lang } = useApp();
  return [...new Set(files.map((f) => f.reason))].map((reason) => {
    const ids = files.filter((f) => f.reason === reason).map((f) => f.fileId);
    const list = ids.map((id) => names.get(id)).filter((n) => n !== undefined);
    const known = UNREAD_REASONS.find((r) => r === reason);
    return (
      <p key={reason} className="hint file-not-sent" data-testid="chat-message-files-unread" data-reason={reason} data-ids={ids.join(',')}>
        {list.length === 0 ? tr('filesUnreadUnnamed') : fill(lang, 'filesUnread', { list: list.join(', ') })}
        {known && ` ${tr(`fileUnread_${known}`)}`}
      </p>
    );
  });
}
