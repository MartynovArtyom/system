// Сообщение, которое ждёт, пока агент отвечает (карточка 6.63, #367; Т05.45). Хранит его сервер: видно только автору, переживает
// перезагрузку. Договор — 7994879236 с правкой 7995371141.
import type { ReactNode } from 'react';
import type { WaitingMessage } from './api';
import { useApp } from './app-context';
import { MessageFile } from './attachments';
import type { Key } from './i18n';
import { NamedOf } from './named-skills';
import { fill } from './notification-text';

/** Почему ждущее не ушло само; незнакомый код — unavailable. */
export const WAITING_PROBLEMS = ['no-model', 'no-connection', 'no-price', 'limit-reached', 'personal-closed', 'keys-unavailable', 'archived', 'unavailable'] as const;
export const waitingProblem = (code: string): (typeof WAITING_PROBLEMS)[number] => WAITING_PROBLEMS.find((p) => p === code) ?? 'unavailable';

/** Уйдёт само, как только агент закончит: ни причины, ни непринятого ответа перед ним. */
export const leavesItself = (m: WaitingMessage): boolean => m.held !== true && m.problem === undefined;

/** Возвращённый текст встаёт перед набранным: набранное не теряется. */
export const returned = (text: string, draft: string): string => (text === '' || draft === '' ? text + draft : `${text}\n${draft}`);

/** Что осталось в поле, когда сообщение ушло: написанное, пока оно отправлялось, не стирается. */
export const typedAfter = (sent: string, now: string): string => (now.startsWith(sent) ? now.slice(sent.length).trimStart() : now);

/** Ждущие — последними в ленте. Уходят они вместе, поэтому «Надіслати» одно на всех, под последним. */
export function Waiting({ list, archived, busy, onCancel, onSend }: { list: readonly WaitingMessage[]; archived: boolean; busy: boolean; onCancel: (m: WaitingMessage) => void; onSend: () => void }): ReactNode {
  const { tr, lang } = useApp();
  // В архиве не уйдёт ничего, пока чат не вернут: причину называет строка, кнопки отправки нет.
  const why = (problem: string): string => tr(archived && problem === 'archived' ? 'chatWaitingArchived' : (`chatWaitingWhy_${waitingProblem(problem)}` as Key));
  return list.map((m, i) => {
    const state = m.held && !(archived && m.problem !== undefined) ? 'held' : m.problem === undefined ? 'waiting' : 'problem';
    return (
      <article key={m.id} className="chat-message person waiting" data-testid="chat-waiting" data-id={m.id} data-state={state} data-problem={m.problem}>
        <div className="chat-who">{tr('chatYou')}</div>
        {m.text !== '' && (
          <div className="chat-text plain" data-testid="chat-waiting-text">
            {m.text}
          </div>
        )}
        {m.files.length > 0 && (
          <ul className="chat-files">
            {m.files.map((f) => (
              <MessageFile key={f.fileId} file={f} />
            ))}
          </ul>
        )}
        {m.skills && <NamedOf skills={m.skills} />}
        <p className="hint" role="status" data-testid="chat-waiting-note">
          {state === 'problem' ? `${tr('chatWaitingNotSent')} ${why(m.problem ?? '')} ${tr(archived ? 'chatWaitingAfterReturn' : 'chatWaitingWithNext')}` : tr(state === 'held' ? 'chatWaitingHeld' : 'chatWaiting')}
        </p>
        <div className="chat-waiting-actions">
          {state === 'held' && !archived && i === list.length - 1 && (
            <button type="button" className="primary" data-testid="chat-waiting-send" disabled={busy} onClick={onSend}>
              {list.length === 1 ? tr('chatSend') : fill(lang, 'chatWaitingSendAll', { n: String(list.length) })}
            </button>
          )}
          <button type="button" data-testid="chat-waiting-cancel" disabled={busy} onClick={() => onCancel(m)}>
            {tr('chatWaitingCancel')}
          </button>
        </div>
      </article>
    );
  });
}
