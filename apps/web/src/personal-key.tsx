// Э90 «Данные», блок «Код личного» (карточка 2.4э; Т08.29). Адреса — договор карточки 2.4 (#133 и комментарии
// 7701738744, 7701829379); метки data-testid — договор с тестировщиком (#137).
// Код Система не хранит: сервер отдаёт его один раз при создании; экран держит его только до «Готово».
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, createPersonalKey, getPersonalKey, openPersonalKey, type PersonalKeyState } from './api';
import { useApp } from './app-context';
import type { Key } from './i18n';
import { Link } from './link';
import { FROM_MODELS, MODELS_PATH } from './models-path';
import { useSearch } from './router';

const STATE_TEXT: Record<PersonalKeyState, Key | null> = {
  absent: null,
  open: 'personalKeyOpen',
  closed: 'personalKeyClosed',
  foreign: 'personalKeyForeign',
};

/** Сообщение у поля кода по отказу сервера: неверный код, слишком часто (429) или прочее. */
export function openError(err: unknown): Key {
  if (err instanceof ApiError && err.code === 'wrong-code') return 'personalKeyWrong';
  if (err instanceof ApiError && err.status === 429) return 'personalKeyTooOften';
  return 'personalKeyFailed';
}

export function PersonalKeyBlock(): ReactNode {
  const { tr } = useApp();
  const fromModels = useSearch().includes(FROM_MODELS);
  const [state, setState] = useState<PersonalKeyState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // Показанный один раз код. После «Готово» — null: на экране и в состоянии страницы его больше нет.
  const [shown, setShown] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Key | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      setState(await getPersonalKey());
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const code = await createPersonalKey();
      setShown(code);
      setSaved(false);
      setCopied(false);
      setState('open');
    } catch (err) {
      // 409: код уже создан или хранилище чужое — показываем, что на самом деле.
      if (err instanceof ApiError && err.status === 409) await load();
      else setError('personalKeyFailed');
    } finally {
      setBusy(false);
    }
  };

  const copy = async (): Promise<void> => {
    if (!shown) return;
    try {
      await navigator.clipboard.writeText(shown);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const done = (): void => {
    setShown(null);
    setSaved(false);
    setCopied(false);
  };

  const open = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!input) return;
    setBusy(true);
    setError(null);
    try {
      setState(await openPersonalKey(input));
      setInput('');
    } catch (err) {
      // Состояние прежнее; при 409 (кода нет или хранилище чужое) — перечитываем, что на самом деле.
      if (err instanceof ApiError && err.status === 409) await load();
      else setError(openError(err));
    } finally {
      setBusy(false);
    }
  };

  const text = state ? STATE_TEXT[state] : null;

  return (
    <section className="block personal-key">
      <h2>{tr('personalKeyTitle')}</h2>
      {loadFailed && (
        <p role="alert" className="save-error" data-testid="personal-key-load-error">
          {tr('personalKeyLoadFailed')}
        </p>
      )}
      {state && (
        <div data-testid="personal-key-state" data-state={state}>
          {text && <p>{tr(text)}</p>}
          {state === 'absent' && (
            <>
              <p className="hint">{tr('personalKeyExplain')}</p>
              <button type="button" className="primary" data-testid="personal-key-create" disabled={busy} onClick={() => void create()}>
                {tr('personalKeyCreate')}
              </button>
            </>
          )}
          {state === 'closed' && (
            <form className="personal-key-open" onSubmit={(e) => void open(e)}>
              <label className="field">
                <span>{tr('personalKeyInput')}</span>
                <input
                  type="password"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={input}
                  data-testid="personal-key-input"
                  onChange={(e) => {
                    setInput(e.target.value);
                    setError(null);
                  }}
                />
              </label>
              <button type="submit" className="primary" data-testid="personal-key-open" disabled={busy || !input}>
                {tr('personalKeyOpenButton')}
              </button>
            </form>
          )}
        </div>
      )}
      {shown !== null && (
        <div className="personal-key-shown">
          <p>{tr('personalKeyShownOnce')}</p>
          <p className="auth-code" data-testid="personal-key-code">
            {shown}
          </p>
          <button type="button" data-testid="personal-key-copy" onClick={() => void copy()}>
            {tr('personalKeyCopy')}
          </button>
          {copied && <span role="status"> {tr('personalKeyCopied')}</span>}
          <label className="auth-check">
            <input type="checkbox" data-testid="personal-key-saved" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            {tr('codeSaved')}
          </label>
          <button type="button" className="primary" data-testid="personal-key-done" disabled={!saved} onClick={done}>
            {tr('done')}
          </button>
        </div>
      )}
      {/* Код на экране один раз: вернуться зовём, только когда человек отметил, что сохранил его. */}
      {fromModels && state === 'open' && shown === null && (
        <Link to={MODELS_PATH} className="button primary" testId="personal-key-to-models">
          {tr('personalKeyToModels')}
        </Link>
      )}
      {error && (
        <p role="alert" className="save-error" data-testid="personal-key-error">
          {tr(error)}
        </p>
      )}
    </section>
  );
}
