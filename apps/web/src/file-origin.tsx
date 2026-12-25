// «Личное или рабочее» о файле из личного чата (карточка 5.24, #348 7989397040; Т16.45, Т16.51, Т16.52; сервер 5.15).
// Спрашивать ли, решает сервер (ask) и только у автора. Молчание — «личное»: вопрос остаётся, агент отвечает.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ThingError } from './access-request';
import { answerFileOrigin, type FileOriginAnswer } from './api';
import { useApp } from './app-context';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { thingFail, type ThingFail } from './thing-model';

const ANSWERS: readonly FileOriginAnswer[] = ['personal', 'work'];

/** О каких файлах спросить: у сообщения один вопрос на все. Не загрузился или удалён — спрашивать не о чем. */
export const askedFiles = (files: readonly { fileId: string; state?: string | null; ask?: boolean }[]): string[] =>
  files.filter((f) => f.ask === true && (f.state === 'ready' || f.state === 'processing')).map((f) => f.fileId);

/** ids — файлы, у которых ответа ещё нет; reread перечитывает их у сервера: ответить могли в другой вкладке. */
export function FileOrigin({ ids, reread }: { ids: readonly string[]; reread: () => Promise<void> }): ReactNode {
  const { tr, lang } = useApp();
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<ThingFail | null>(null);
  const [done, setDone] = useState<{ value: FileOriginAnswer; many: boolean } | null>(null);
  const line = useRef<HTMLParagraphElement>(null);
  const label = useId();
  // Кнопки, на которой был фокус, больше нет.
  useEffect(() => {
    if (done) line.current?.focus();
  }, [done]);

  const answer = async (value: FileOriginAnswer): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      await answerFileOrigin(ids, value);
      setDone({ value, many: ids.length > 1 });
      await reread();
    } catch (err) {
      if (signedOut(err)) return;
      const f = thingFail(err);
      setFail(f);
      if (f.code === 'answered' || f.code === 'not-found') await reread();
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <p className="hint file-origin-done" role="status" tabIndex={-1} ref={line} data-testid="file-origin-done" data-value={done.value}>
        {tr(`fileOriginDone_${done.value}${done.many ? '_many' : ''}`)}
      </p>
    );
  }
  const many = ids.length > 1;
  return (
    <>
      {ids.length > 0 && (
        <div className="file-origin" role="group" aria-labelledby={label} data-testid="file-origin" data-count={ids.length}>
          <p id={label}>{many ? fill(lang, 'fileOriginAskMany', { n: String(ids.length) }) : tr('fileOriginAsk')}</p>
          <div className="file-origin-answers">
            {ANSWERS.map((value) => (
              <div key={value}>
                <button type="button" data-testid="file-origin-answer" data-value={value} disabled={busy} aria-describedby={`${label}-${value}`} onClick={() => void answer(value)}>
                  {tr(`fileOrigin_${value}`)}
                </button>
                <span className="hint" id={`${label}-${value}`}>
                  {tr(`fileOriginHint_${value}${many ? '_many' : ''}`)}
                </span>
              </div>
            ))}
          </div>
          <p className="hint">{tr(many ? 'fileOriginSilentMany' : 'fileOriginSilent')}</p>
        </div>
      )}
      <ThingError fail={fail} testId="file-origin-error" />
    </>
  );
}
