// Ответ, который не прошёл проверку Системы (карточка 6.48; Т07.20): пометка, причины, «Изменить и
// попробовать ещё раз» (Т07.50), «Принять» (Т07.45), «переделан N раз» (Т07.46). Экран и метки — #323 7989396707. Скрытое от человека сервер не присылает: только rule: 'hidden'.
import type { ReactNode } from 'react';
import type { MessageStatus, Refusal } from './api';
import { useApp } from './app-context';
import type { Key } from './i18n';
import { fill } from './notification-text';

/** Сообщение человека, на которое дан ответ. */
export const requestOf = <T extends { id: string; role: string }>(msgs: readonly T[], answerId: string): T | undefined =>
  msgs.slice(0, Math.max(0, msgs.findIndex((m) => m.id === answerId))).findLast((m) => m.role === 'person');

/** Лента без непринятого ответа и его запроса: новая пара встаёт вместо них (Т07.50). Запрос, на который есть и другой ответ, остаётся. */
export function withoutRefused<T extends { id: string; role: string }>(msgs: readonly T[], answerId: string): T[] {
  const asked = requestOf(msgs, answerId);
  const first = asked && msgs.slice(msgs.indexOf(asked)).find((m) => m.role === 'agent');
  return msgs.filter((m) => m.id !== answerId && !(m === asked && first?.id === answerId));
}

/** Причины по порядку. Незнакомая — та же «не прошёл проверку», и такая строка одна, сколько бы их ни было. */
export function refusalLines(given: readonly Refusal[]): { rule: 'not-read' | 'skill' | 'hidden'; name?: string }[] {
  const lines: { rule: 'not-read' | 'skill' | 'hidden'; name?: string }[] = [];
  let hidden = false;
  for (const r of given) {
    const name = r.rule === 'skill' ? r.skill?.name : undefined;
    if (r.rule === 'not-read') lines.push({ rule: 'not-read' });
    else if (name) lines.push({ rule: 'skill', name });
    else hidden = true;
  }
  if (hidden) lines.push({ rule: 'hidden' });
  return lines;
}
/** Название признака у skill придёт с 6.8в: встанет сюда. */
const ruleText = (l: { rule: string; name?: string }, tr: (k: Key) => string): string =>
  l.rule === 'not-read' ? tr('chatRefusalNotRead') : l.rule === 'skill' ? `${tr('chatRefusalSkill')}: ${l.name ?? ''}` : tr('chatRefusalHidden');

/** Пометка рядом с автором: у ответа — проверяется, не принят, принят человеком или переделан; у человека — изменено. */
export function AnswerMark({ m, refused }: { m: { role: string; status: MessageStatus; edited?: boolean; checking?: boolean; redone?: number; acceptedByPerson?: boolean }; refused: boolean }): ReactNode {
  const { tr, lang } = useApp();
  if (m.role === 'person')
    return m.edited ? (
      <span className="tag" data-testid="chat-message-edited">
        {tr('chatEdited')}
      </span>
    ) : null;
  if (m.role !== 'agent') return null;
  if (m.status === 'streaming')
    return m.checking ? (
      <span className="tag" role="status" data-testid="chat-message-checking">
        {tr('chatChecking')}
      </span>
    ) : null;
  if (m.acceptedByPerson)
    return (
      <span className="tag" data-testid="chat-message-accepted">
        {tr('chatAccepted')}
      </span>
    );
  if (refused)
    return (
      <span className="tag bad" data-testid="chat-message-not-accepted">
        {tr('chatNotAccepted')}
      </span>
    );
  return m.redone && m.status === 'done' ? (
    <span className="tag" data-testid="chat-message-redone" data-count={m.redone}>
      {m.redone === 1 ? tr('chatRedoneOnce') : fill(lang, 'chatRedoneTimes', { n: String(m.redone) })}
    </span>
  ) : null;
}

export function RetryButton({ onRetry, busy }: { onRetry: () => void; busy: boolean }): ReactNode {
  const { tr } = useApp();
  return (
    <button type="button" data-testid="chat-message-retry" disabled={busy} onClick={onRetry}>
      {tr('chatRetry')}
    </button>
  );
}

export function NotAccepted({
  given,
  onRetry,
  onAccept,
  busy,
}: {
  given: readonly Refusal[];
  onRetry?: (() => void) | undefined;
  onAccept?: (() => void) | undefined;
  busy: boolean;
}): ReactNode {
  const { tr } = useApp();
  return (
    <div className="notice chat-refusal" role="status" data-testid="chat-message-refusal">
      {refusalLines(given).map((l, i) => (
        <p key={i} data-testid="chat-message-refusal-rule" data-rule={l.rule}>
          {ruleText(l, tr)}
        </p>
      ))}
      {(onRetry || onAccept) && (
        <div className="chat-refusal-actions">
          {onRetry && <RetryButton onRetry={onRetry} busy={busy} />}
          {onAccept && (
            <button type="button" data-testid="chat-message-accept" disabled={busy} onClick={onAccept}>
              {tr('chatAccept')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Над полем: видно, что это правка прежнего запроса; отмена возвращает всё, как было. */
export function EditBar({ busy, onCancel }: { busy: boolean; onCancel: () => void }): ReactNode {
  const { tr } = useApp();
  return (
    <div className="chat-edit" data-testid="chat-edit-bar">
      <p role="status">{tr('chatEditBar')}</p>
      <button type="button" data-testid="chat-edit-cancel" disabled={busy} onClick={onCancel}>
        {tr('chatEditCancel')}
      </button>
    </div>
  );
}
