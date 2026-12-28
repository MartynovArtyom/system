// Агент считает кодом (карточка 6.68, #391; Т16.61, Т16.63): строка хода, пометка с кодом и выводом, строка неудачи.
// Код и вывод — чужие данные: только простым текстом. Файл, который сделал код, стоит в обычном списке файлов сообщения.
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { type CodeRun, type CodeWork, getAnswerCode } from './api';
import { useApp } from './app-context';
import type { Key } from './i18n';

export const CODE_REASONS = ['time', 'memory', 'output', 'input', 'error', 'busy', 'unavailable'] as const;
export type CodeReason = (typeof CODE_REASONS)[number];

/** Чем кончился последний запуск. Остановил человек — null: об этом уже сказано «Остановлено». Сбой и незнакомое — «недоступно». */
export function codeOutcome(run: { status: string } | null | undefined): 'ok' | CodeReason | null {
  if (!run || run.status === 'stopped') return null;
  if (run.status === 'ok') return 'ok';
  return CODE_REASONS.find((r) => r === run.status) ?? 'unavailable';
}

/** Что агент делает сейчас; незнакомое состояние — обычное «отвечает». */
export const workKey = (code: CodeWork | null | undefined): Key => (code === 'running' ? 'chatCodeRunning' : code === 'queued' ? 'chatCodeQueued' : 'chatTyping');

export function CodeLine({ chatId, messageId, run }: { chatId: string; messageId: string; run: { status: string } | null | undefined }): ReactNode {
  const { tr } = useApp();
  const outcome = codeOutcome(run);
  if (outcome === null) return null;
  if (outcome === 'ok') return <CodeShown chatId={chatId} messageId={messageId} />;
  return (
    <p className="notice chat-code-failed" role="status" data-testid="chat-message-code-failed" data-reason={outcome}>
      {tr('chatCodeFailed')} {tr(`chatCodeWhy_${outcome}`)}
    </p>
  );
}

/** Код бывает большим, поэтому грузится, когда его открыли, и один раз. */
function CodeShown({ chatId, messageId }: { chatId: string; messageId: string }): ReactNode {
  const { tr } = useApp();
  const [got, setGot] = useState<CodeRun | 'loading' | 'failed' | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = async (): Promise<void> => {
    setGot('loading');
    const next = await getAnswerCode(chatId, messageId).catch(() => 'failed' as const);
    if (alive.current) setGot(next);
  };
  return (
    <details
      className="chat-code"
      data-testid="chat-message-code"
      onToggle={(e) => {
        if (e.currentTarget.open && (got === null || got === 'failed')) void load();
      }}
    >
      <summary data-testid="chat-message-code-toggle">{tr('chatCodeDone')}</summary>
      {got === 'loading' && (
        <p className="hint" role="status">
          {tr('loading')}
        </p>
      )}
      {got === 'failed' && (
        <p role="alert" className="save-error" data-testid="chat-message-code-error">
          {tr('chatCodeLoadError')}{' '}
          <button type="button" data-testid="chat-message-code-retry" onClick={() => void load()}>
            {tr('retry')}
          </button>
        </p>
      )}
      {got !== null && typeof got === 'object' && (
        <>
          <CodeText title={tr('chatCodeCode')} text={got.code} testId="chat-message-code-text" />
          {got.output === '' ? (
            <p className="hint" data-testid="chat-message-code-silent">
              {tr('chatCodeSilent')}
            </p>
          ) : (
            <CodeText title={tr('chatCodeOutput')} text={got.output} testId="chat-message-code-output" />
          )}
          {got.outputCut && (
            <p className="hint" data-testid="chat-message-code-cut">
              {tr('chatCodeCut')}
            </p>
          )}
        </>
      )}
    </details>
  );
}

/** Рамка прокручивается сама, и с клавиатуры тоже. */
function CodeText({ title, text, testId }: { title: string; text: string; testId: string }): ReactNode {
  return (
    <figure>
      <figcaption>{title}</figcaption>
      <pre tabIndex={0} role="region" aria-label={title} data-testid={testId}>
        {text}
      </pre>
    </figure>
  );
}
