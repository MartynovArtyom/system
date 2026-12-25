// Правка плана человеком (карточка 6.46; Т07.27). Одно сохранение — один запрос, в нём только изменённое. Текст человека
// не теряется ни при отказе, ни когда план тем временем изменил агент или другая вкладка (./task-model, rebase).
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, patchTask, type Task } from './api';
import { useApp } from './app-context';
import type { Key } from './i18n';
import { signedOut } from './notifications-context';
import {
  badChange,
  changesOf,
  draftOf,
  editItem,
  emptied,
  MAX_DEPTH,
  moveItem,
  newItem,
  rebase,
  spot,
  TASK_FIELDS,
  taskError,
  type Clash,
  type Draft,
  type DraftItem,
  type FieldReason,
  type TaskError,
  type TaskFieldName,
} from './task-model';
import { PlanItems } from './task-plan';

const LABELS: Record<TaskFieldName, { label: Key; testId: string }> = {
  aim: { label: 'taskAim', testId: 'task-form-aim' },
  deliverable: { label: 'taskDeliverable', testId: 'task-form-deliverable' },
  doneWhen: { label: 'taskDoneWhen', testId: 'task-form-done-when' },
};

interface FieldError {
  at: string;
  reason: FieldReason;
}
interface State {
  /** Последний прочитанный план: от него считается, что человек изменил. */
  base: Task;
  draft: Draft;
  clash: Clash[];
  /** План изменился, пока человек правил. */
  changed: boolean;
}
/** Пришёл план новее: правка человека остаётся; говорить есть о чём, только когда то же место изменили и там. */
const refreshed = (s: State, fresh: Task): State => {
  const r = rebase(s.base, s.draft, fresh);
  return { base: fresh, draft: r.draft, clash: [...new Set([...s.clash, ...r.clash])], changed: s.changed || r.clash.length > 0 };
};
/** Версия растёт и без чужой правки: агент дочитал файл или закончил пункт (#320 7982361321). Столько раз повторить молча. */
const RETRIES = 3;

export function TaskForm({ chatId, task, onCancel, onSaved }: { chatId: string; task: Task; onCancel: () => void; onSaved: () => void }): ReactNode {
  const { tr } = useApp();
  const [state, setState] = useState<State>(() => ({ base: task, draft: draftOf(task), clash: [], changed: false }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TaskError | null>(null);
  const [errors, setErrors] = useState<FieldError[]>([]);
  const { base, draft, clash } = state;
  if (task.version > base.version) setState(refreshed(state, task));

  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    // Форма встаёт в начало окна плана: иначе на телефоне первое поле оказалось бы под «Сохранить».
    formRef.current?.scrollIntoView({ block: 'start' });
    formRef.current?.querySelector('textarea')?.focus({ preventScroll: true });
  }, []);
  // План изменился: предупреждение стоит вверху формы, а человек мог быть внизу.
  const clashes = clash.length;
  const told = useRef(0);
  useEffect(() => {
    if (clashes > told.current) formRef.current?.scrollIntoView({ block: 'start' });
    told.current = clashes;
  }, [clashes]);
  // Причина отказа может стоять далеко от «Сохранить»: первое место с ошибкой получает курсор.
  useEffect(() => {
    if (errors.length > 0) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);

  const edit = (f: (d: Draft) => Draft): void => {
    setState((s) => ({ ...s, draft: f(s.draft) }));
    setErrors([]);
    setError(null);
  };
  const setItems = (f: (items: DraftItem[]) => DraftItem[]): void => edit((d) => ({ ...d, items: f(d.items) }));

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const empty = emptied(base, draft);
    if (empty.length > 0) {
      setErrors(empty.map((at) => ({ at, reason: 'empty' })));
      return;
    }
    let now = state;
    setErrors([]);
    setError(null);
    for (let retry = 0; ; retry++) {
      const { changes, where } = changesOf(now.base, now.draft);
      if (changes.length === 0) {
        onCancel();
        return;
      }
      setBusy(true);
      try {
        await patchTask(chatId, now.base.number, now.base.version, changes);
        onSaved();
        return;
      } catch (err) {
        if (signedOut(err)) return;
        const fresh = err instanceof ApiError && err.code === 'task-changed' ? (err.body as { task?: Task } | undefined)?.task : undefined;
        if (fresh) {
          const had = now.clash.length;
          now = refreshed(now, fresh);
          if (now.clash.length === had && retry < RETRIES) continue;
          setState(now);
          if (now.clash.length === had) setError('failed');
        } else {
          const bad = badChange(err, where, now.draft);
          // Повторы шли по новой версии: форма должна знать её же.
          setState(now);
          if (bad) setErrors([bad]);
          else setError(taskError(err));
        }
        setBusy(false);
        return;
      }
    }
  };

  const errorAt = (at: string): ReactNode => {
    const found = errors.find((x) => x.at === at);
    return (
      found && (
        <span role="alert" className="save-error" data-testid="task-form-field-error" data-field={at} data-reason={found.reason}>
          {tr(`taskReason_${found.reason}`)}
        </span>
      )
    );
  };
  const invalid = (at: string): true | undefined => (errors.some((x) => x.at === at) ? true : undefined);
  const settle = (c: Clash, f?: (d: Draft) => Draft): void => {
    setState((s) => ({ ...s, clash: s.clash.filter((x) => x !== c), draft: f ? f(s.draft) : s.draft }));
  };

  const row = (d: DraftItem, n: number, all: readonly DraftItem[], prefix: string): ReactNode => {
    const path = `${prefix}${n + 1}`;
    const locked = d.closed.includes('deliverable');
    return (
      <li key={d.key} data-testid="task-form-item" data-path={d.keep ?? ''}>
        <fieldset disabled={busy}>
          <legend>
            {tr('taskStep')} {path}
          </legend>
          {locked ? (
            <p className="hint">{tr('taskClosedPlace')}</p>
          ) : (
            <label className="field">
              {tr('taskDeliverable')}
              <textarea
                data-testid="task-form-item-deliverable"
                rows={2}
                value={d.deliverable}
                aria-invalid={invalid(spot(d.key, 'deliverable'))}
                onChange={(e) => setItems((items) => editItem(items, d.key, (x) => ({ ...x, deliverable: e.target.value })))}
              />
              {errorAt(spot(d.key, 'deliverable'))}
            </label>
          )}
          {!d.closed.includes('doneWhen') && (
            <label className="field">
              {tr('taskDoneWhen')}
              <textarea
                data-testid="task-form-item-done-when"
                rows={1}
                value={d.doneWhen}
                placeholder={tr('taskDoneWhenDefault')}
                aria-invalid={invalid(spot(d.key, 'doneWhen'))}
                onChange={(e) => setItems((items) => editItem(items, d.key, (x) => ({ ...x, doneWhen: e.target.value })))}
              />
              {errorAt(spot(d.key, 'doneWhen'))}
            </label>
          )}
          <div className="actions">
            <button type="button" data-testid="task-form-item-up" disabled={n === 0} aria-label={`${tr('taskUp')}: ${path}`} onClick={() => setItems((items) => moveItem(items, d.key, -1))}>
              {tr('taskUp')}
            </button>
            <button
              type="button"
              data-testid="task-form-item-down"
              disabled={n === all.length - 1}
              aria-label={`${tr('taskDown')}: ${path}`}
              onClick={() => setItems((items) => moveItem(items, d.key, 1))}
            >
              {tr('taskDown')}
            </button>
            {path.split('.').length < MAX_DEPTH && (
              <button
                type="button"
                data-testid="task-form-item-add"
                aria-label={`${tr('taskAddSub')}: ${path}`}
                onClick={() => setItems((items) => editItem(items, d.key, (x) => ({ ...x, items: [...x.items, newItem()] })))}
              >
                {tr('taskAddSub')}
              </button>
            )}
            <button type="button" data-testid="task-form-item-remove" aria-label={`${tr('taskRemove')}: ${path}`} onClick={() => setItems((items) => editItem(items, d.key, () => null))}>
              {tr('taskRemove')}
            </button>
          </div>
        </fieldset>
        {d.items.length > 0 && <ol className="task-form-items">{d.items.map((x, i) => row(x, i, d.items, `${path}.`))}</ol>}
      </li>
    );
  };

  return (
    <form className="task-form" data-testid="task-form" ref={formRef} noValidate onSubmit={(e) => void submit(e)}>
      {state.changed && (
        <p role="alert" className="notice" data-testid="task-form-changed">
          {tr('taskChanged')}
        </p>
      )}
      {TASK_FIELDS.filter((f) => base.editable.includes(f) && !base.closed.includes(f)).map((f) => (
        <div key={f}>
          <label className="field">
            {tr(LABELS[f].label)}
            <textarea
              data-testid={LABELS[f].testId}
              rows={2}
              value={draft[f]}
              disabled={busy}
              placeholder={f === 'doneWhen' ? tr('taskDoneWhenDefault') : undefined}
              aria-invalid={invalid(spot('', f))}
              onChange={(e) => edit((d) => ({ ...d, [f]: e.target.value }))}
            />
            {errorAt(spot('', f))}
          </label>
          {clash.includes(f) && (
            <div className="notice" data-testid="task-form-now" data-field={f}>
              <p>
                {tr('taskNow')}
                {': '}
                <span className="task-text">{base[f] ?? tr(f === 'doneWhen' ? 'taskDoneWhenDefault' : 'taskEmpty')}</span>
              </p>
              <button type="button" data-testid="task-form-take-now" data-field={f} onClick={() => settle(f, (d) => ({ ...d, [f]: base[f] ?? '' }))}>
                {tr('taskTakeNow')}
              </button>
            </div>
          )}
        </div>
      ))}
      {base.editable.includes('plan') && (
        <>
          <h4>{tr('taskSteps')}</h4>
          {clash.includes('plan') && (
            <div className="notice" data-testid="task-form-now" data-field="plan">
              <p>{tr('taskPlanNow')}</p>
              {base.items.length > 0 ? <PlanItems items={base.items} current={base.current} /> : <p className="hint">{tr('taskNoSteps')}</p>}
              <button type="button" data-testid="task-form-take-now" data-field="plan" onClick={() => settle('plan', (d) => ({ ...d, items: draftOf(base).items }))}>
                {tr('taskTakeNow')}
              </button>
            </div>
          )}
          {draft.items.length > 0 && <ol className="task-form-items">{draft.items.map((d, n) => row(d, n, draft.items, ''))}</ol>}
          {errorAt('plan')}
          <div className="actions">
            <button type="button" data-testid="task-form-add" disabled={busy} onClick={() => setItems((items) => [...items, newItem()])}>
              {tr('taskAdd')}
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="save-error" data-testid="task-form-error" data-error={error}>
          {tr(`taskError_${error}`)}
        </p>
      )}
      <div className="actions task-form-end">
        <button type="submit" className="primary" data-testid="task-form-save" disabled={busy}>
          {tr('taskSave')}
        </button>
        <button type="button" data-testid="task-form-cancel" disabled={busy} onClick={onCancel}>
          {tr('taskCancel')}
        </button>
      </div>
    </form>
  );
}
