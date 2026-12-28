// План задачи в чате: чтение (карточка 6.46; Т07.22, Т07.31). Адреса — #320 7982128999, метки — #321 7982189362.
// Правка — ./task-form. Сервер решает, что закрыто и кто правит; закрытого текста он не присылает.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, getTask, getTasks, type FinishedTask, type Task, type TaskItem, type TaskMaterial, type TasksPage } from './api';
import { useApp } from './app-context';
import { Link } from './link';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { TaskForm } from './task-form';
import { flat, readShare } from './task-model';
import { thingAddress, thingPath } from './thing-model';

/** У задачи в один шаг плана нет, и строки о ней нет (Т07.47). */
const shown = (t: Task): boolean => t.items.length > 0;

/** Место закрыто от читателя: вместо текста — размытая полоса, для чтения с экрана — слово. */
function ClosedPlace({ field }: { field: string }): ReactNode {
  const { tr } = useApp();
  return (
    <span data-testid="task-closed-place" data-field={field}>
      <span className="task-blur" aria-hidden="true" />
      <span className="sr-only">{tr('taskClosedPlace')}</span>
    </span>
  );
}

interface FieldProps {
  name: 'aim' | 'deliverable' | 'doneWhen' | 'result';
  /** Метка места: у задачи и у пункта она разная. */
  testId: string;
  value: string | null;
  closed: readonly string[];
  byPerson: readonly string[];
  /** Чем назвать пустое поле. */
  empty: ReactNode;
  isDefault?: boolean;
}
function Value({ name, testId, value, closed, byPerson, empty, isDefault }: FieldProps): ReactNode {
  const { tr } = useApp();
  return (
    <span data-testid={testId} data-default={isDefault === undefined ? undefined : isDefault}>
      {closed.includes(name) ? <ClosedPlace field={name} /> : value === null ? <span className="hint">{empty}</span> : <span className="task-text">{value}</span>}
      {byPerson.includes(name) && (
        <>
          {' '}
          <span className="tag" data-testid="task-by-person" data-field={name}>
            {tr('taskByPerson')}
          </span>
        </>
      )}
    </span>
  );
}

function Material({ m }: { m: TaskMaterial }): ReactNode {
  const { tr, lang } = useApp();
  if (m.closed)
    return (
      <li data-testid="task-material" data-closed="true">
        <ClosedPlace field="material" />
      </li>
    );
  const read = readShare(m.read);
  const need =
    m.need === 'all' ? tr('taskNeedAll') : m.need ? fill(lang, 'taskNeedPart', { from: String(m.need.from), to: String(m.need.to) }) : (m.scope ?? tr('taskNeedUnknown'));
  return (
    <li data-testid="task-material" data-id={m.fileId} data-read={read.state}>
      {m.name === null ? <span>{tr('taskFileGone')}</span> : <Link to={thingPath(m.fileId)}>{m.name}</Link>}
      <span className="hint">
        {need}
        {' · '}
        {read.state === 'part' ? fill(lang, 'taskReadPart', { n: String(read.percent) }) : tr(read.state === 'all' ? 'taskReadAll' : 'taskReadNone')}
      </span>
    </li>
  );
}

function Given({ chatId, given }: { chatId: string; given: Task['given'] }): ReactNode {
  const { tr, lang } = useApp();
  if (given.messages.length + given.forwarded.length + given.materials.length === 0) return null;
  const chat = thingAddress({ id: chatId, kind: 'chat' });
  return (
    <div className="task-given">
      {given.messages.length > 0 && <h4>{tr('taskWords')}</h4>}
      {given.messages.map((m) => (
        // Длинные слова прокручиваются на месте: показаны целиком, но план остаётся обозримым.
        <blockquote key={m.id} data-testid="task-word" data-id={m.id} tabIndex={0}>
          {m.text}
        </blockquote>
      ))}
      {given.forwarded.length > 0 && <h4>{tr('taskForwarded')}</h4>}
      {given.forwarded.map((f) => (
        <p key={`${f.messageId}:${f.start}`}>
          <Link to={`${chat}?message=${encodeURIComponent(f.messageId)}`} testId="task-forwarded">
            {fill(lang, 'taskForwardedText', { n: String(f.length) })}
          </Link>
        </p>
      ))}
      {given.materials.length > 0 && (
        <>
          <h4>{tr('taskMaterials')}</h4>
          <ul className="task-materials">
            {given.materials.map((m, n) => (
              <Material key={m.closed ? `closed-${n}` : m.fileId} m={m} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function PlanItems({ items, current }: { items: readonly TaskItem[]; current: string | null }): ReactNode {
  const { tr } = useApp();
  return (
    <ol className="task-items">
      {items.map((i) => (
        <li key={i.path} data-testid="task-item" data-path={i.path} data-status={i.status} data-current={i.path === current} aria-current={i.path === current ? 'step' : undefined}>
          <div className="task-item-line">
            <span className="task-item-number">{i.path}</span>
            <Value name="deliverable" testId="task-item-deliverable" value={i.deliverable} closed={i.closed} byPerson={i.byPerson} empty={tr('taskEmpty')} />
            <span className={`tag task-status ${i.status}`}>{tr(`taskStatus_${i.status}`)}</span>
          </div>
          {(i.doneWhen !== null || i.closed.includes('doneWhen')) && (
            <p className="task-item-more">
              {tr('taskDoneWhen')}
              {': '}
              <Value name="doneWhen" testId="task-item-done-when" value={i.doneWhen} closed={i.closed} byPerson={i.byPerson} empty="" />
            </p>
          )}
          {(i.result !== null || i.closed.includes('result')) && (
            <p className="task-item-more">
              {tr('taskResult')}
              {': '}
              <Value name="result" testId="task-item-result" value={i.result} closed={i.closed} byPerson={i.byPerson} empty="" />
            </p>
          )}
          {i.items.length > 0 && <PlanItems items={i.items} current={current} />}
        </li>
      ))}
    </ol>
  );
}

interface TaskProps {
  chatId: string;
  task: Task;
  canEdit: boolean;
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSaved: () => void;
}
function TaskView({ chatId, task: t, canEdit, editing, onEdit, onCancel, onSaved }: TaskProps): ReactNode {
  const { tr } = useApp();
  const editRef = useRef<HTMLButtonElement>(null);
  // Форма закрылась: курсор клавиатуры возвращается на «Изменить», а не в начало страницы.
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current && !editing) editRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const mine = { closed: t.closed, byPerson: t.byPerson };
  return (
    <article className="task" data-testid="task" data-number={t.number} data-status={t.status}>
      <p className="task-head">
        <span className={`tag task-status ${t.status}`} data-testid="task-status">
          {tr(`taskStatus_${t.status}`)}
        </span>
        {canEdit && t.editable.length > 0 && !editing && (
          <button type="button" data-testid="task-edit" ref={editRef} onClick={onEdit}>
            {tr('taskEdit')}
          </button>
        )}
      </p>
      <Given chatId={chatId} given={t.given} />
      {editing ? (
        <TaskForm chatId={chatId} task={t} onCancel={onCancel} onSaved={onSaved} />
      ) : (
        <>
          <dl className="task-fields">
            <dt>{tr('taskAim')}</dt>
            <dd>
              <Value name="aim" testId="task-aim" value={t.aim} {...mine} empty={tr('taskEmpty')} />
            </dd>
            <dt>{tr('taskDeliverable')}</dt>
            <dd>
              <Value name="deliverable" testId="task-deliverable" value={t.deliverable} {...mine} empty={tr('taskEmpty')} />
            </dd>
            <dt>{tr('taskDoneWhen')}</dt>
            <dd>
              <Value
                name="doneWhen"
                testId="task-done-when"
                value={t.doneWhen}
                {...mine}
                isDefault={t.doneWhenDefault}
                empty={tr(t.doneWhenDefault ? 'taskDoneWhenDefault' : 'taskEmpty')}
              />
            </dd>
            {(t.result !== null || t.closed.includes('result')) && (
              <>
                <dt>{tr('taskResult')}</dt>
                <dd>
                  <Value name="result" testId="task-result" value={t.result} {...mine} empty="" />
                </dd>
              </>
            )}
          </dl>
          {t.items.length > 0 && (
            <>
              <h4>{tr('taskSteps')}</h4>
              <PlanItems items={t.items} current={t.current} />
            </>
          )}
        </>
      )}
    </article>
  );
}

/** Что сейчас делает агент, одной строкой: статус и текущий пункт самой новой открытой задачи. */
function Now({ task, more }: { task: Task; more: number }): ReactNode {
  const { tr, lang } = useApp();
  const item = task.current === null ? undefined : flat(task.items).find((i) => i.path === task.current);
  const from = item ?? task;
  const text = from.closed.includes('deliverable') ? <ClosedPlace field="deliverable" /> : from.deliverable;
  return (
    <span className="task-plan-current" data-testid="task-plan-current">
      <span className={`tag task-status ${task.status}`}>{tr(`taskStatus_${task.status}`)}</span>{' '}
      {item && `${fill(lang, 'taskCurrent', { path: item.path })} `}
      {text}
      {more > 0 && <span className="hint"> {fill(lang, 'taskMore', { n: String(more) })}</span>}
    </span>
  );
}

const PLAN_ID = 'task-plan-body';

interface TaskPlanProps {
  chatId: string;
  tick: number;
  /** Модель чата план не ведёт (Т07.43). */
  noTools: boolean;
  /** Чат в архиве: план видно, править его нельзя, и агент по нему не ждёт. */
  locked: boolean;
  /** Какой по счёту план прочитан: чат не перечитывает его зря. */
  onRevision: (n: number) => void;
}
export function TaskPlan({ chatId, tick, noTools, locked, onRevision }: TaskPlanProps): ReactNode {
  const { tr } = useApp();
  const [page, setPage] = useState<TasksPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  /** Задача, которую правят: пока форма открыта, агент мог её закончить, и из списка открытых она ушла. */
  const [editing, setEditing] = useState<Task | null>(null);
  const [opened, setOpened] = useState<{ task: Task; canEdit: boolean } | null>(null);
  const [older, setOlder] = useState<{ list: FinishedTask[]; more: boolean } | null>(null);
  const asked = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const n = ++asked.current;
    try {
      const next = await getTasks(chatId);
      if (n !== asked.current) return;
      setPage(next);
      onRevision(next.tasksRevision);
      setOlder(null);
      setFailed(false);
    } catch (err) {
      if (n !== asked.current || signedOut(err)) return;
      // Нет плана у этого чата, или личное заперто: об этом уже сказано у переписки.
      if (err instanceof ApiError && [404, 409, 423].includes(err.status)) {
        setPage(null);
        setFailed(false);
      } else setFailed(true);
    }
  }, [chatId, onRevision]);
  useEffect(() => {
    void load();
    const seen = asked;
    return () => {
      seen.current++;
    };
  }, [load, tick]);

  const openFinished = async (number: number): Promise<void> => {
    if (opened?.task.number === number) {
      setOpened(null);
      return;
    }
    try {
      setOpened(await getTask(chatId, number));
    } catch (err) {
      if (!signedOut(err)) setFailed(true);
    }
  };
  const showOlder = async (): Promise<void> => {
    const list = older?.list ?? page?.finished ?? [];
    const last = list.at(-1);
    if (!last) return;
    try {
      const next = await getTasks(chatId, last.number);
      setOlder({ list: [...list, ...next.finished], more: next.more });
    } catch (err) {
      if (!signedOut(err)) setFailed(true);
    }
  };

  const tasks = (page?.tasks ?? []).filter(shown).sort((a, b) => b.number - a.number);
  const finished = older?.list ?? page?.finished ?? [];
  const lost = editing !== null && opened?.task.number !== editing.number && !tasks.some((t) => t.number === editing.number) ? editing : null;
  const list = lost ? [lost, ...tasks] : tasks;
  if (!failed && !page?.closed && list.length === 0 && finished.length === 0) {
    // На месте плана сказано, почему его нет.
    return !noTools ? null : (
      <p className="task-plan task-plan-note" data-testid="task-plan-no-tools">
        {tr('taskNoPlan')}
      </p>
    );
  }

  const newest = tasks[0];
  const view = (t: Task, canEdit: boolean): ReactNode => (
    <TaskView
      key={t.number}
      chatId={chatId}
      task={t}
      canEdit={canEdit && !locked}
      editing={!locked && editing?.number === t.number}
      onEdit={() => setEditing(t)}
      onCancel={() => setEditing(null)}
      onSaved={() => {
        setEditing(null);
        setOpened(null);
        void load();
      }}
    />
  );
  return (
    <section className="task-plan" data-testid="task-plan" data-open={unfolded} aria-label={tr('taskPlanTitle')}>
      <button type="button" className="task-plan-toggle" data-testid="task-plan-toggle" aria-expanded={unfolded} aria-controls={PLAN_ID} onClick={() => setUnfolded((v) => !v)}>
        <span className="task-plan-name">{tr('taskPlanTitle')}</span>
        {newest ? <Now task={newest} more={tasks.length - 1} /> : page && !page.closed && <span className="hint">{tr('taskNoOpen')}</span>}
      </button>
      {/* Видно и у свёрнутого плана: агент стоит, пока не вернут модель или не придёт сообщение. */}
      {noTools && (
        <p className="task-plan-note" data-testid="task-plan-no-tools">
          {tr(list.length > 0 ? 'taskNoTools' : 'taskNoPlan')}
        </p>
      )}
      {!noTools && !locked && page?.canEdit && list.some((t) => t.waits) && (
        <p role="status" className="task-plan-note" data-testid="task-waits">
          {tr('taskWaits')}
        </p>
      )}
      <div id={PLAN_ID} className="task-plan-body" hidden={!unfolded}>
        {failed && (
          <div role="alert" className="save-error" data-testid="task-plan-error">
            <p>{tr('taskPlanError')}</p>
            <button type="button" data-testid="task-plan-retry" onClick={() => void load()}>
              {tr('retry')}
            </button>
          </div>
        )}
        {page?.closed && (
          <p data-testid="task-plan-closed">
            <span className="task-blur" aria-hidden="true" /> {tr('taskPlanClosed')}
          </p>
        )}
        {list.map((t) => view(t, page?.canEdit === true))}
        {finished.length > 0 && (
          <div className="task-finished" data-testid="task-finished">
            <h3>{tr('taskFinished')}</h3>
            <ul>
              {finished.map((f) => (
                <li key={f.number}>
                  <button
                    type="button"
                    className="as-link"
                    data-testid="task-finished-item"
                    data-number={f.number}
                    aria-expanded={opened?.task.number === f.number}
                    onClick={() => void openFinished(f.number)}
                  >
                    {f.closed ? <ClosedPlace field="deliverable" /> : (f.deliverable ?? tr('taskEmpty'))}
                  </button>
                  {opened?.task.number === f.number && view(opened.task, opened.canEdit)}
                </li>
              ))}
            </ul>
            {(older?.more ?? page?.more) && (
              <button type="button" data-testid="task-finished-more" onClick={() => void showOlder()}>
                {tr('taskFinishedMore')}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
