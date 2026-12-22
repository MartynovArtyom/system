// Подтипы документов (карточка 5.13; Т16.48): список, добавить, переименовать. Удаления нет: код подтипа хранят вещи.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, getSubtypes, patchSubtype, postSubtype, type Subtype } from './api';
import { useApp } from './app-context';
import { Page } from './layout';
import { signedOut } from './notifications-context';

export const TYPES_PATH = '/system/types';
const ERRORS = ['bad-name', 'name-taken', 'too-many', 'failed'] as const;
interface Fail {
  code: (typeof ERRORS)[number];
  field: string | null;
}
const EMPTY = { en: '', uk: '' };

export function TypesScreen(): ReactNode {
  const { tr } = useApp();
  const [list, setList] = useState<Subtype[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [turn, setTurn] = useState(0);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let alive = true;
    getSubtypes().then(
      (l) => {
        if (!alive) return;
        setList(l);
        setFailed(false);
      },
      (err: unknown) => alive && !signedOut(err) && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [turn]);
  const put = useCallback((s: Subtype) => {
    setList((l) => (l?.some((x) => x.code === s.code) ? l.map((x) => (x.code === s.code ? s : x)) : [...(l ?? []), s]));
    setSaved(true);
  }, []);
  const touched = useCallback(() => setSaved(false), []);
  return (
    <Page testId="screen-types" title={tr('room_types')} back={{ fallback: '/system', crumbs: [{ label: 'systemTitle', to: '/system' }, { label: 'room_types' }] }}>
      <p className="hint">{tr('typesHint')}</p>
      {failed && (
        <p role="alert" className="save-error" data-testid="subtype-error" data-error="failed">
          {tr('typesError_failed')}{' '}
          <button type="button" onClick={() => setTurn((n) => n + 1)}>
            {tr('retry')}
          </button>
        </p>
      )}
      {saved && (
        <p role="status" data-testid="subtype-saved">
          {tr('typesSaved')}
        </p>
      )}
      {list === null && !failed && <p className="status">{tr('loading')}</p>}
      {list !== null && (
        <>
          <ul className="list types-list">
            {list.map((s) => (
              <Row key={s.code} s={s} onSaved={put} onTouched={touched} />
            ))}
          </ul>
          <AddForm key={list.length} onSaved={put} onTouched={touched} />
        </>
      )}
    </Page>
  );
}

/** Отправка названий: отказ сервера с полем, прочее — failed. */
function useSave(onSaved: (s: Subtype) => void, onTouched: () => void): { busy: boolean; fail: Fail | null; save: (go: () => Promise<Subtype>) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<Fail | null>(null);
  const save = async (go: () => Promise<Subtype>): Promise<boolean> => {
    setBusy(true);
    setFail(null);
    onTouched();
    try {
      onSaved(await go());
      return true;
    } catch (err) {
      if (!signedOut(err)) {
        const code = err instanceof ApiError ? ERRORS.find((c) => c === err.code) : undefined;
        setFail({ code: code ?? 'failed', field: err instanceof ApiError ? (err.field ?? null) : null });
      }
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, fail, save };
}

function SaveFail({ fail }: { fail: Fail | null }): ReactNode {
  const { tr } = useApp();
  if (!fail) return null;
  return (
    <p role="alert" className="save-error" data-testid="subtype-error" data-error={fail.code} data-field={fail.field ?? undefined}>
      {tr(`typesError_${fail.code}`)}
    </p>
  );
}

function Names(props: { ids: { en: string; uk: string }; value: Subtype['names']; onChange: (v: Subtype['names']) => void }): ReactNode {
  const { tr } = useApp();
  return (
    <>
      <label className="field">
        {tr('typesEn')}
        <input type="text" lang="en" maxLength={60} data-testid={props.ids.en} value={props.value.en} onChange={(e) => props.onChange({ ...props.value, en: e.target.value })} />
      </label>
      <label className="field">
        {tr('typesUk')}
        <input type="text" lang="uk" maxLength={60} data-testid={props.ids.uk} value={props.value.uk} onChange={(e) => props.onChange({ ...props.value, uk: e.target.value })} />
      </label>
    </>
  );
}

const trimmed = (n: Subtype['names']): Subtype['names'] => ({ en: n.en.trim(), uk: n.uk.trim() });

function Row({ s, onSaved, onTouched }: { s: Subtype; onSaved: (s: Subtype) => void; onTouched: () => void }): ReactNode {
  const { tr, lang } = useApp();
  const [names, setNames] = useState<Subtype['names'] | null>(null);
  const { busy, fail, save } = useSave(onSaved, onTouched);
  const second = lang === 'uk' ? 'en' : 'uk';
  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (names && (await save(() => patchSubtype(s.code, trimmed(names))))) setNames(null);
  };
  return (
    <li className="llm-row" data-testid="subtype" data-code={s.code} data-builtin={s.builtin ? 'true' : 'false'}>
      {names === null ? (
        <div className="types-row">
          <strong className="access-name">{s.names[lang]}</strong>
          <span className="hint access-name" lang={second}>
            {s.names[second]}
          </span>
          {s.builtin && <span className="hint">{tr('typesBuiltin')}</span>}
          <button type="button" data-testid="subtype-rename" onClick={() => setNames(s.names)}>
            {tr('typesRename')}
          </button>
        </div>
      ) : (
        <form className="access-form" onSubmit={(e) => void submit(e)}>
          <Names ids={{ en: 'subtype-name-en', uk: 'subtype-name-uk' }} value={names} onChange={setNames} />
          <button type="submit" className="primary" data-testid="subtype-save" disabled={busy}>
            {tr('typesSave')}
          </button>
          <button type="button" data-testid="subtype-cancel" disabled={busy} onClick={() => setNames(null)}>
            {tr('accessCancel')}
          </button>
          <SaveFail fail={fail} />
        </form>
      )}
    </li>
  );
}

function AddForm({ onSaved, onTouched }: { onSaved: (s: Subtype) => void; onTouched: () => void }): ReactNode {
  const { tr } = useApp();
  const [names, setNames] = useState<Subtype['names']>(EMPTY);
  const { busy, fail, save } = useSave(onSaved, onTouched);
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void save(() => postSubtype(trimmed(names)));
  };
  return (
    <form className="llm-row access-form" onSubmit={submit}>
      <h2>{tr('typesAdd')}</h2>
      <Names ids={{ en: 'subtype-add-en', uk: 'subtype-add-uk' }} value={names} onChange={setNames} />
      <button type="submit" className="primary" data-testid="subtype-add" disabled={busy}>
        {tr('typesAddSend')}
      </button>
      <SaveFail fail={fail} />
    </form>
  );
}
