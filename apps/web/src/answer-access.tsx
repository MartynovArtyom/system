// Ответ, закрытый от части читателей открытого чата (карточка 5.32; Т05.14–Т05.17, Т05.28, Т05.46–Т05.48, Т05.50, Т05.51).
// Что кому закрыто, решает сервер (5.15): читателю текст не приходит вовсе. Метки и тексты — #442 8028366703, 8028376997.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { answerForOthers, ApiError, type AnswerScope, type ForOthers } from './api';
import { useApp } from './app-context';
import { signedOut } from './notifications-context';

export const ANSWER_OPEN_ERRORS = ['closed-to-you', 'hidden-source', 'failed'] as const;
type AnswerOpenError = (typeof ANSWER_OPEN_ERRORS)[number];
const SCOPES: readonly AnswerScope[] = ['one', 'following'];

/** Место закрытого ответа. own — это спросивший, у которого забрали доступ к опоре. Размыт рисунок: текста под ним нет. */
export function ClosedAnswer({ own }: { own: boolean }): ReactNode {
  const { tr } = useApp();
  return (
    <div className="closed-answer" data-testid="chat-message-closed-answer" data-own={own}>
      <span className="closed-answer-blur" aria-hidden="true" />
      <p className="hint">{tr(own ? 'answerClosedOwn' : 'answerClosed')}</p>
    </div>
  );
}

/** Пометка спросившему под его ответом: закрыт кому-то, раскрыт или раскрыть нельзя; раскрытие и закрытие обратно. */
export function AnswerForOthers(props: {
  chatId: string;
  messageId: string;
  state: ForOthers;
  /** Перечитать показанные ответы: этот или этот и следующие. */
  onChanged: (scope: AnswerScope) => Promise<void>;
}): ReactNode {
  const { state } = props;
  const { tr } = useApp();
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AnswerOpenError | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const choice = useRef<HTMLDivElement>(null);
  const acted = useRef(false);
  // Лента перечитана и состояние другое: выбор был для прежнего.
  useEffect(() => {
    setChoosing(false);
    setFail(null);
  }, [state]);
  // Выбор под последним ответом раскрывается ниже края ленты.
  useEffect(() => {
    if (choosing) choice.current?.scrollIntoView({ block: 'nearest' });
  }, [choosing]);
  // Нажатая кнопка выбора исчезла: фокус — на оставшуюся.
  useEffect(() => {
    if (busy || !acted.current) return;
    acted.current = false;
    toggle.current?.focus({ preventScroll: true });
  }, [busy]);

  const opening = state === 'closed';
  const apply = async (scope: AnswerScope): Promise<void> => {
    acted.current = true;
    setBusy(true);
    setFail(null);
    try {
      await answerForOthers(props.chatId, props.messageId, opening, scope);
      await props.onChanged(scope);
      setChoosing(false);
    } catch (err) {
      if (signedOut(err)) return;
      setFail(err instanceof ApiError ? (ANSWER_OPEN_ERRORS.find((c) => c === err.code) ?? 'failed') : 'failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="answer-access" data-testid="chat-message-for-others" data-state={state}>
      <p className="hint">{tr(`answerForOthers_${state}`)}</p>
      {state !== 'hidden' && (
        <button
          ref={toggle}
          type="button"
          data-testid={opening ? 'chat-answer-open' : 'chat-answer-close'}
          aria-expanded={choosing}
          disabled={busy}
          onClick={() => {
            setChoosing((v) => !v);
            setFail(null);
          }}
        >
          {tr(opening ? 'answerOpen' : 'answerClose')}
        </button>
      )}
      {choosing && state !== 'hidden' && (
        <div ref={choice} className="answer-access-choice" role="group" aria-label={tr(opening ? 'answerOpen' : 'answerClose')}>
          {opening && <p className="hint">{tr('answerOpenHint')}</p>}
          {SCOPES.map((scope) => (
            <button key={scope} type="button" data-testid="chat-answer-scope" data-scope={scope} disabled={busy} onClick={() => void apply(scope)}>
              {tr(scope === 'one' ? 'answerScope_one' : opening ? 'answerOpenFollowing' : 'answerCloseFollowing')}
            </button>
          ))}
          <button
            type="button"
            data-testid="chat-answer-scope-cancel"
            disabled={busy}
            onClick={() => {
              setChoosing(false);
              setFail(null);
              toggle.current?.focus();
            }}
          >
            {tr('answerScopeCancel')}
          </button>
        </div>
      )}
      {fail && (
        <p role="alert" className="save-error" data-testid="chat-answer-open-error" data-error={fail}>
          {tr(`answerOpenError_${fail}`)}
        </p>
      )}
    </div>
  );
}
