// Карточка 3.21 (#224; Т02.04, Т02.05, Т02.15, Т02.16, часть Т02.35): блок «Кому дано» у своего подключения на вкладке
// «Модели» — выдать по почте, расход каждого за период, лимит человеку, забрать право. Сервер — карточка 3.10, договор
// #220 (7926529460, решение 7926540690). Метки data-testid — #224 7926599136, решение 7926605817.
// Список выдач читается при первом раскрытии блока, а не при открытии вкладки: на вкладке нет запроса на каждую строку.
import { useState, type FormEvent, type ReactNode } from 'react';
import {
  ApiError,
  deleteLlmShare,
  deleteShareLimit,
  getLlmShares,
  NotSignedIn,
  postLlmShare,
  putShareLimit,
  type LlmConnection,
  type LlmShare,
  type LlmShares,
} from './api';
import { useApp } from './app-context';
import { LOGIN_PATH } from './auth/screens';
import { LimitEditor, SHARE_LIMIT_IDS, usd } from './llm-limits';
import { replace } from './router';

function signedOut(err: unknown): boolean {
  if (!(err instanceof NotSignedIn)) return false;
  replace(LOGIN_PATH);
  return true;
}

/** Отказ на чтение выдач. */
export const SHARES_ERRORS = ['failed', 'forbidden', 'not-found', 'too-many'] as const;
export type SharesError = (typeof SHARES_ERRORS)[number];
export function sharesError(err: unknown): SharesError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 403) return 'forbidden';
  if (err.status === 404) return 'not-found';
  if (err.status === 429) return 'too-many';
  return 'failed';
}

/** Отказ на выдачу по почте (#220 п. 4): 400 field email, 404 unknown-person, 429 предел, 403 не владелец. */
export const SHARE_ADD_ERRORS = ['bad-request', 'unknown-person', 'too-many', 'forbidden', 'failed'] as const;
export type ShareAddError = (typeof SHARE_ADD_ERRORS)[number];
export function shareAddError(err: unknown): ShareAddError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 400) return 'bad-request';
  if (err.status === 404 && err.code === 'unknown-person') return 'unknown-person';
  if (err.status === 429) return 'too-many';
  if (err.status === 403) return 'forbidden';
  return 'failed';
}

/** Отказ на «Забрать право». */
export const REVOKE_ERRORS = ['not-found', 'too-many', 'failed'] as const;
export type RevokeError = (typeof REVOKE_ERRORS)[number];
export function revokeError(err: unknown): RevokeError {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 404) return 'not-found';
  if (err.status === 429) return 'too-many';
  return 'failed';
}

type Load = { state: 'idle' } | { state: 'loading' } | { state: 'error'; error: SharesError } | { state: 'ready'; data: LlmShares };

/** «1 Dec 2026 — 1 Jan 2027»: даты периода без времени. */
function day(iso: string, lang: 'en' | 'uk'): string {
  return new Date(iso).toLocaleDateString(lang === 'uk' ? 'uk-UA' : 'en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
}

export function SharesBlock({ c }: { c: LlmConnection }): ReactNode {
  const { tr, lang } = useApp();
  const [load, setLoad] = useState<Load>({ state: 'idle' });

  const reload = async (): Promise<void> => {
    setLoad((prev) => (prev.state === 'ready' ? prev : { state: 'loading' }));
    try {
      setLoad({ state: 'ready', data: await getLlmShares(c.id) });
    } catch (err) {
      if (signedOut(err)) return;
      setLoad({ state: 'error', error: sharesError(err) });
    }
  };

  const onToggle = (open: boolean): void => {
    if (open && load.state === 'idle') void reload();
  };

  return (
    <details className="llm-shares" data-testid="llm-shares" onToggle={(e) => onToggle(e.currentTarget.open)}>
      <summary data-testid="llm-shares-toggle">{tr('llmSharesTitle')}</summary>
      {load.state === 'loading' && (
        <p className="status" data-testid="llm-shares-loading">
          {tr('loading')}
        </p>
      )}
      {load.state === 'error' && (
        <div role="alert" className="save-error" data-testid="llm-shares-error" data-error={load.error}>
          <p>{tr(`llmSharesError_${load.error}`)}</p>
          <button type="button" data-testid="llm-shares-retry" onClick={() => void reload()}>
            {tr('llmSharesRetry')}
          </button>
        </div>
      )}
      {load.state === 'ready' && (
        <>
          <p className="hint" data-testid="llm-shares-period" data-period={load.data.period.period}>
            {tr('llmSharesPeriod')} {day(load.data.period.start, lang)} — {day(load.data.period.end, lang)} {tr('llmLimitUtc')}
          </p>
          <p data-testid="llm-shares-own">
            {tr('llmSharesOwn')} {usd(load.data.own.spent)}
          </p>
          {load.data.shares.length === 0 ? (
            <p className="empty" data-testid="llm-shares-empty">
              {tr('llmSharesEmpty')}
            </p>
          ) : (
            <ul className="list llm-share-list">
              {load.data.shares.map((s) => (
                <ShareRow key={s.person.id} c={c} s={s} onChanged={() => void reload()} />
              ))}
            </ul>
          )}
          <AddShare c={c} onAdded={() => void reload()} />
        </>
      )}
    </details>
  );
}

function ShareRow({ c, s, onChanged }: { c: LlmConnection; s: LlmShare; onChanged: () => void }): ReactNode {
  const { tr } = useApp();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RevokeError | null>(null);

  const revoke = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await deleteLlmShare(c.id, s.person.id);
      onChanged();
    } catch (err) {
      if (signedOut(err)) return;
      setError(revokeError(err));
      setBusy(false);
    }
  };

  return (
    <li className="llm-share" data-testid="llm-share" data-person={s.person.id} data-email={s.person.email}>
      <div className="llm-share-head">
        <strong data-testid="llm-share-email">{s.person.email}</strong>
        <span data-testid="llm-share-spent">
          {tr('llmShareSpent')} {usd(s.spent ?? 0)}
        </span>
      </div>
      <LimitEditor
        c={c}
        limit={s.limit}
        ids={SHARE_LIMIT_IDS}
        onSave={async (micro, period) => {
          await putShareLimit(c.id, s.person.id, micro, period);
          onChanged();
        }}
        onClear={async () => {
          await deleteShareLimit(c.id, s.person.id);
          onChanged();
        }}
      />
      {confirm ? (
        <div className="notice llm-share-confirm" role="group">
          <p>
            <strong>{s.person.email}</strong> {tr('llmShareRevokeText')}
          </p>
          <div className="actions">
            <button type="button" className="danger" data-testid="llm-share-revoke-confirm" disabled={busy} onClick={() => void revoke()}>
              {tr('llmShareRevokeYes')}
            </button>
            <button
              type="button"
              data-testid="llm-share-revoke-cancel"
              disabled={busy}
              onClick={() => {
                setConfirm(false);
                setError(null);
              }}
            >
              {tr('llmShareRevokeNo')}
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button type="button" data-testid="llm-share-revoke" onClick={() => setConfirm(true)}>
            {tr('llmShareRevoke')}
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="save-error" data-testid="llm-share-revoke-error" data-error={error}>
          {tr(`llmShareRevokeError_${error}`)}
        </p>
      )}
    </li>
  );
}

function AddShare({ c, onAdded }: { c: LlmConnection; onAdded: () => void }): ReactNode {
  const { tr } = useApp();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ error: ShareAddError; field?: string } | null>(null);
  const [done, setDone] = useState<'added' | 'already' | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setDone(null);
    if (email.trim() === '') {
      setError({ error: 'bad-request', field: 'email' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await postLlmShare(c.id, email.trim());
      setEmail('');
      setDone(r.created ? 'added' : 'already');
      onAdded();
    } catch (err) {
      if (signedOut(err)) return;
      const code = shareAddError(err);
      setError(code === 'bad-request' ? { error: code, field: 'email' } : { error: code });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form llm-share-add" noValidate onSubmit={(e) => void submit(e)}>
      <label className="field">
        {tr('llmShareAddEmail')}
        <input
          data-testid="llm-share-add-email"
          type="email"
          autoComplete="off"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setDone(null);
          }}
        />
      </label>
      <div className="actions">
        <button type="submit" data-testid="llm-share-add-save" disabled={busy}>
          {tr('llmShareAdd')}
        </button>
      </div>
      {error && (
        <p role="alert" className="save-error" data-testid="llm-share-add-error" data-error={error.error} data-field={error.field}>
          {tr(`llmShareAddError_${error.error}`)}
        </p>
      )}
      {done && (
        <p role="status" className="hint" data-testid="llm-share-add-done" data-state={done}>
          {tr(done === 'added' ? 'llmShareAdded' : 'llmShareAlready')}
        </p>
      )}
    </form>
  );
}
