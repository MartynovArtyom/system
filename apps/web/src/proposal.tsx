// Предложение агента под его ответом (карточка 5.13; Э24, Э63; Т16.06, Т16.33). Что произойдёт и кто увидит, считает
// сервер (5.10); экран показывает его поля и отправляет «да» или «нет» человека. Метки — #280 7952104215.
import { useEffect, useState, type ReactNode } from 'react';
import { chain, roleName, toggled } from './access-model';
import { answerProposal, ApiError, getCategories, type Audience, type CategoryPath, type CategoryVisibility, type Proposal } from './api';
import { useApp } from './app-context';
import type { Lang } from './i18n';
import { forgetList } from './knowledge';
import { Link } from './link';
import { dateTime } from './llm-limits';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { thingAddress, thingPath } from './thing-model';

export const PROPOSAL_ERRORS = ['upload-forbidden', 'widens-access', 'bad-category', 'no-space', 'missing', 'forbidden', 'not-found', 'failed'] as const;
export type ProposalError = (typeof PROPOSAL_ERRORS)[number];
const VISIBILITIES: readonly CategoryVisibility[] = ['public', 'hidden', 'personal'];

/** Кто видит вещь — словами. Автор видит её всегда, поэтому назван, только когда больше никого. */
export function audienceText(a: Audience, lang: Lang): string {
  const list = [
    ...(a.master ? [roleName({ builtin: 'master', name: '' }, lang)] : []),
    ...a.roles.map((r) => roleName(r, lang)),
    ...(a.people > 0 ? [fill(lang, 'proposalSeenPeople', { n: String(a.people) })] : []),
  ];
  const seen = list.length > 0 ? list : [fill(lang, 'proposalSeenYou', {})];
  return [...seen, ...(a.title ? [fill(lang, 'proposalSeenTitle', {})] : [])].join(', ');
}

/** Категории на выбор: названные в предложении и те, что человек вправе присвоить; без повторов, по пути. */
export function choices(p: Proposal, assignable: readonly CategoryPath[]): CategoryPath[] {
  const byId = new Map([...assignable, ...p.categoriesNow, ...p.categories].map((c) => [c.id, c]));
  return [...byId.values()].sort((a, b) => a.path.localeCompare(b.path));
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/** locked — чат в архиве: предложение видно, ответить на него нельзя. */
export function ProposalCard({ chatId, given, locked = false }: { chatId: string; given: Proposal; locked?: boolean }): ReactNode {
  const { lang, tr } = useApp();
  /** Пришедшее в ответе на нажатие новее того, что в ленте. */
  const [answered, setAnswered] = useState<Proposal | null>(null);
  const p = answered ?? given;
  const [changed, setChanged] = useState(false);
  const name = p.thing?.title ?? '';
  return (
    <section className="proposal" data-testid="proposal" data-id={p.id} data-kind={p.kind} data-state={p.state}>
      {p.thing === null ? (
        <p className="hint" data-testid="proposal-gone">
          {tr('proposalGone')}
        </p>
      ) : (
        <p className="proposal-title">
          <Link to={thingAddress(p.thing)} testId="proposal-thing">
            {fill(lang, p.kind === 'put' ? 'proposalPut' : 'proposalChange', { name })}
          </Link>
        </p>
      )}
      {p.state === 'open' && p.thing !== null && !locked && (
        <OpenProposal
          // Круг стал другим: выбор начинается с того, что прислал сервер.
          key={`${p.expiresAt} ${changed} ${JSON.stringify([p.categories, p.visibility, p.seenAfter])}`}
          chatId={chatId}
          p={p}
          changed={changed}
          onAnswer={(next, circle) => {
            setAnswered(next);
            setChanged(circle);
          }}
        />
      )}
      {p.state === 'accepted' && (
        <p role="status" data-testid="proposal-result">
          {tr('proposalAccepted')} {p.resultId !== null && <Link to={thingPath(p.resultId)}>{tr('proposalOpen')}</Link>}
        </p>
      )}
      {p.state === 'declined' && (
        <p role="status" className="hint">
          {tr('proposalDeclined')}
        </p>
      )}
      {p.state === 'expired' && (
        <p role="status" className="hint">
          {tr('proposalExpired')}
        </p>
      )}
    </section>
  );
}

function OpenProposal(props: { chatId: string; p: Proposal; changed: boolean; onAnswer: (p: Proposal, changed: boolean) => void }): ReactNode {
  const { chatId, p } = props;
  const { tr, lang } = useApp();
  const [assignable, setAssignable] = useState<CategoryPath[]>([]);
  const [picked, setPicked] = useState(() => p.categories.map((c) => c.id));
  const [visibility, setVisibility] = useState(p.visibility);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<ProposalError | null>(null);

  useEffect(() => {
    let alive = true;
    getCategories().then(
      (all) => {
        if (!alive) return;
        const path = (id: string): string =>
          chain(all, id)
            .map((c) => c.name)
            .reverse()
            .join(' / ');
        setAssignable(all.filter((c) => c.canAssign).map((c) => ({ id: c.id, path: path(c.id) })));
      },
      (err: unknown) => void signedOut(err),
    );
    return () => {
      alive = false;
    };
  }, []);

  const now = p.categoriesNow.map((c) => c.id);
  const edited = visibility !== p.visibility || !sameSet(picked, p.categories.map((c) => c.id));
  const answer = async (yes: boolean): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      const next = await answerProposal(chatId, p.id, yes ? { answer: 'yes', ...(edited ? { categoryIds: picked, visibility } : {}) } : { answer: 'no' });
      forgetList();
      props.onAnswer(next, false);
    } catch (err) {
      if (signedOut(err)) return;
      setBusy(false);
      const fresh = err instanceof ApiError ? (err.body as { proposal?: Proposal } | undefined)?.proposal : undefined;
      if (fresh) props.onAnswer(fresh, (err as ApiError).code === 'changed');
      else setFail(err instanceof ApiError ? (PROPOSAL_ERRORS.find((c) => c === err.code) ?? 'failed') : 'failed');
    }
  };

  const list = choices(p, assignable);
  return (
    <>
      {/* Мастер не открывает только личное по происхождению. */}
      {p.kind === 'put' && !p.seenNow.master && <p className="hint">{tr('proposalCopy')}</p>}
      <fieldset className="proposal-categories" disabled={busy}>
        <legend>{tr('proposalCategories')}</legend>
        {list.length === 0 && <span className="hint">{tr('proposalNoCategories')}</span>}
        {list.map((c) => {
          const on = picked.includes(c.id);
          const mark = p.kind === 'change' && on !== now.includes(c.id) ? tr(on ? 'proposalAdded' : 'proposalRemoved') : null;
          return (
            <label key={c.id} className="check">
              <input type="checkbox" data-testid="proposal-category" data-id={c.id} checked={on} onChange={(e) => setPicked((x) => toggled(x, c.id, e.target.checked))} />
              <span className="access-name">
                {c.path}
                {mark !== null && <span className="hint">{mark}</span>}
              </span>
            </label>
          );
        })}
      </fieldset>
      <label className="field">
        {tr('categoryVisibility')}
        <select data-testid="proposal-visibility" value={visibility} disabled={busy} onChange={(e) => setVisibility(VISIBILITIES.find((v) => v === e.target.value) ?? visibility)}>
          {VISIBILITIES.map((v) => (
            <option key={v} value={v}>
              {tr(`categoryVisibility_${v}`)}
            </option>
          ))}
        </select>
      </label>
      <p data-testid="proposal-seen-now">{fill(lang, 'proposalSeenNow', { list: audienceText(p.seenNow, lang) })}</p>
      <p data-testid="proposal-seen-after" data-known={edited ? 'false' : 'true'}>
        {edited ? tr('proposalSeenLater') : fill(lang, 'proposalSeenAfter', { list: audienceText(p.seenAfter, lang) })}
      </p>
      {props.changed && (
        <p role="alert" className="save-error" data-testid="proposal-changed">
          {tr('proposalChanged')}
        </p>
      )}
      {fail && (
        <p role="alert" className="save-error" data-testid="proposal-error" data-error={fail}>
          {tr(`proposalError_${fail}`)}
        </p>
      )}
      <div className="actions">
        <button type="button" className="primary" data-testid="proposal-yes" disabled={busy} onClick={() => void answer(true)}>
          {tr('proposalYes')}
        </button>
        <button type="button" data-testid="proposal-no" disabled={busy} onClick={() => void answer(false)}>
          {tr('proposalNo')}
        </button>
      </div>
      <p className="hint">{fill(lang, 'proposalUntil', { at: dateTime(p.expiresAt, lang) })}</p>
    </>
  );
}
