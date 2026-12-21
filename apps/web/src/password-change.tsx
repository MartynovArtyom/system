// Э95 «Настройки», блок «Пароль» (карточка 2.22; Т03.16): человек меняет свой пароль, введя текущий.
// Адрес и метки data-testid — договор в #178 (комментарии 7904504403, 7904729478).
// Пароли живут только в полях формы: после успеха поля очищаются, нигде больше они не хранятся.
import { useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, changePassword } from './api';
import { useApp } from './app-context';
import type { Key } from './i18n';

export const MIN_PASSWORD = 12;

/** Причина отказа: значение data-error и текст. */
export type PasswordError = 'empty-current' | 'wrong-current' | 'bad-password' | 'too-many' | 'failed';

const ERROR_TEXT: Record<PasswordError, Key> = {
  'empty-current': 'passwordEmptyCurrent',
  'wrong-current': 'passwordWrongCurrent',
  'bad-password': 'badPassword',
  'too-many': 'tooMany',
  failed: 'error',
};

/** Ответ сервера → причина: 400 wrong-current / bad-password, 429 — предел попыток, прочее — сбой. */
export function passwordError(err: unknown): PasswordError {
  if (err instanceof ApiError) {
    if (err.status === 429) return 'too-many';
    if (err.status === 400 && (err.code === 'wrong-current' || err.code === 'bad-password')) return err.code;
  }
  return 'failed';
}

/**
 * Отказ, который виден без сервера (решение 7905470224, п. 3): текущий не введён (empty-current, не wrong-current),
 * новый короче 12 знаков (bad-password). Сервер проверяет то же сам.
 */
export function localError(current: string, next: string): PasswordError | null {
  if (current === '') return 'empty-current';
  if (next.length < MIN_PASSWORD) return 'bad-password';
  return null;
}

export function PasswordChangeBlock(): ReactNode {
  const { tr } = useApp();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<PasswordError | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setSaved(false);
    // Те же правила, что на сервере, и в том же порядке: очевидный отказ виден сразу, без запроса и без траты попытки.
    const local = localError(current, next);
    if (local) {
      setError(local);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      setCurrent('');
      setNext('');
      setSaved(true);
    } catch (err) {
      setError(passwordError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="block password-change" data-testid="settings-password">
      <h2>{tr('passwordChangeTitle')}</h2>
      <form noValidate onSubmit={(e) => void submit(e)}>
        <label className="field">
          {tr('passwordCurrent')}
          <input
            data-testid="settings-password-current"
            type="password"
            autoComplete="current-password"
            required
            value={current}
            onChange={(e) => {
              setCurrent(e.target.value);
              setSaved(false);
            }}
          />
        </label>
        <label className="field">
          {tr('passwordNew')}
          <input
            data-testid="settings-password-new"
            type="password"
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD}
            value={next}
            onChange={(e) => {
              setNext(e.target.value);
              setSaved(false);
            }}
          />
          <span className="hint">{tr('passwordHint')}</span>
        </label>
        <button type="submit" className="primary" data-testid="settings-password-save" disabled={busy}>
          {tr('passwordChangeSave')}
        </button>
      </form>
      {saved && (
        <p role="status" data-testid="settings-password-saved">
          {tr('passwordChanged')}
        </p>
      )}
      {error && (
        <p role="alert" className="save-error" data-testid="settings-password-error" data-error={error}>
          {tr(ERROR_TEXT[error])}
        </p>
      )}
    </section>
  );
}
