// «Полка» и карточка скилла (карточка 6.56; Э50, Э51; Т10.03, Т10.04, Т10.15, Т10.32, Т10.33, Т10.47, Т11.37, Т16.50).
// Сервер — 6.1 (#292). Версии, «поделиться», признаки и подключение к чату — отдельные карточки (#291, #346).
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { NoAccess, ThingError } from './access-request';
import { toggled, treeRows, visibilityFrom } from './access-model';
import { getCategories, getSkills, openSkill, patchSkill, postSkill, type Category, type CategoryVisibility, type ClosedThing, type Skill, type SkillItem } from './api';
import { useApp } from './app-context';
import { Link, Page } from './layout';
import { dateTime } from './llm-limits';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { replace, useSearch } from './router';
import { changedSkill, draftOf, NEW_SKILL_PATH, SHELF_PATH, SKILL_LIMITS, skillFail, skillPatch, skillPath, type SkillDraft, type SkillFail } from './skill-model';
import { SkillAlways } from './skill-always';
import { thingFail, type ThingFail } from './thing-model';

const VISIBILITIES: readonly CategoryVisibility[] = ['public', 'hidden', 'personal'];
const CRUMBS = [{ label: 'cabinetTitle', to: '/cabinet' }, { label: 'shelfTitle', to: SHELF_PATH }] as const;

/** Э50 Полка. Мастеру открыты почти все скиллы, поэтому сначала свои. */
export function ShelfScreen(): ReactNode {
  const { tr, me } = useApp();
  // Отбор лежит в адресе: «Назад» с карточки возвращает тот же список.
  const params = new URLSearchParams(useSearch());
  const mine = params.get('all') === null;
  const q = params.get('q') ?? '';
  const [text, setText] = useState(q);
  const [empty, setEmpty] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const [turn, setTurn] = useState(0);
  const show = (next: { mine: boolean; q: string }): void => {
    const to = new URLSearchParams({ ...(next.mine ? {} : { all: '1' }), ...(next.q === '' ? {} : { q: next.q }) }).toString();
    replace(to === '' ? SHELF_PATH : `${SHELF_PATH}?${to}`);
    setTurn((n) => n + 1);
  };
  const search = (e: FormEvent): void => {
    e.preventDefault();
    const word = text.trim();
    // Искать нечего и сбрасывать нечего: сказать, чего не хватает (как в базе знаний).
    setEmpty(word === '' && q === '');
    if (word === '' && q === '') input.current?.focus();
    else show({ mine, q: word });
  };
  return (
    <Page testId="screen-shelf" title={tr('shelfTitle')} back={{ fallback: '/cabinet', crumbs: [CRUMBS[0], { label: 'shelfTitle' }] }}>
      <section className="shelf" data-testid="shelf-skills">
        <h2>{tr('shelfSkills')}</h2>
        <div className="base-bar">
          <div className="lang" role="group" aria-label={tr('skillsWhose')}>
            <button type="button" aria-pressed={mine} data-testid="shelf-skills-mine" onClick={() => show({ mine: true, q })}>
              {tr('skillsMine')}
            </button>
            <button type="button" aria-pressed={!mine} data-testid="shelf-skills-all" onClick={() => show({ mine: false, q })}>
              {tr('skillsAll')}
            </button>
          </div>
          <form className="base-search" role="search" onSubmit={search}>
            <input ref={input} type="search" data-testid="shelf-skills-search" aria-label={tr('skillsSearch')} placeholder={tr('skillsSearch')} maxLength={SKILL_LIMITS.title} value={text} onChange={(e) => {
              setText(e.target.value);
              setEmpty(false);
            }} />
            <button type="submit" data-testid="shelf-skills-search-submit">
              {tr('baseFind')}
            </button>
            {empty && (
              <p className="hint" role="status" data-testid="shelf-skills-search-hint">
                {tr('baseFindEmpty')}
              </p>
            )}
          </form>
          {me.rights?.createSkills === true && (
            <Link to={NEW_SKILL_PATH} className="button primary" testId="shelf-skill-create">
              {tr('skillCreate')}
            </Link>
          )}
        </div>
        <SkillList key={`${mine} ${q} ${turn}`} mine={mine} q={q} />
      </section>
      <Link to="/cabinet" testId="shelf-back-to-cabinet">
        {tr('backToCabinet')}
      </Link>
    </Page>
  );
}

function SkillList({ mine, q }: { mine: boolean; q: string }): ReactNode {
  const { tr, lang } = useApp();
  const [items, setItems] = useState<SkillItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  /** Какую страницу читать; null — первая. */
  const [want, setWant] = useState<{ cursor: string | null }>({ cursor: null });

  useEffect(() => {
    let alive = true;
    getSkills({ mine, q, cursor: want.cursor }).then(
      (r) => {
        if (!alive) return;
        // Список мог сдвинуться между страницами: одна и та же строка дважды не нужна.
        setItems((old) => [...(old ?? []), ...r.items.filter((x) => !old?.some((o) => o.id === x.id))]);
        setNext(r.next);
        setBusy(false);
      },
      (err: unknown) => {
        if (!alive || signedOut(err)) return;
        setFailed(true);
        setBusy(false);
      },
    );
    return () => {
      alive = false;
    };
  }, [mine, q, want]);
  const read = (cursor: string | null): void => {
    setFailed(false);
    setBusy(true);
    setWant({ cursor });
  };

  return (
    <>
      <ul className="list base-list" data-testid="shelf-skills-list" aria-busy={busy}>
        {(items ?? []).map((s) => (
          <li key={s.id} data-testid="shelf-skill" data-id={s.id} data-mine={s.mine}>
            <Link to={skillPath(s.id)} className="base-item-title">
              {s.title}
            </Link>
            {s.always === true && (
              <span className="tag" data-testid="shelf-skill-always">
                {tr('alwaysTag')}
              </span>
            )}
            <p className="hint">
              {[...(s.mine ? [] : [s.author.email]), tr(`categoryVisibility_${s.visibility}`), fill(lang, 'skillUpdated', { at: dateTime(s.updatedAt, lang) })].join(' · ')}
            </p>
          </li>
        ))}
      </ul>
      {items?.length === 0 && (
        <p className="empty" data-testid="shelf-skills-empty">
          {q !== '' ? tr('skillsNotFound') : tr(mine ? 'shelfSkillsEmpty' : 'skillsEmptyAll')}
        </p>
      )}
      {busy && items === null && <p className="status">{tr('loading')}</p>}
      {failed && (
        <div role="alert" className="base-fail" data-testid="shelf-skills-error">
          <p className="save-error">{tr('skillsFailed')}</p>
          <button type="button" onClick={() => read(want.cursor)}>
            {tr('retry')}
          </button>
        </div>
      )}
      {next !== null && !failed && (
        <button type="button" data-testid="shelf-skills-more" disabled={busy} onClick={() => read(next)}>
          {tr('baseMore')}
        </button>
      )}
    </>
  );
}

/** Новый скилл. Категория и видимость обязательны (Т19.03); без категории — только когда выбрать не из чего (Т16.50). */
export function NewSkillScreen(): ReactNode {
  const { tr, me } = useApp();
  const [categories, setCategories] = useState<Category[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [turn, setTurn] = useState(0);
  const allowed = me.rights?.createSkills === true;
  useEffect(() => {
    if (!allowed) return;
    let alive = true;
    getCategories().then(
      (list) => alive && setCategories(list),
      (err: unknown) => {
        if (alive && !signedOut(err)) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [allowed, turn]);
  return (
    <Page testId="screen-skill-new" title={tr('skillNew')} back={{ fallback: SHELF_PATH, crumbs: [...CRUMBS, { label: 'skillNew' }] }}>
      {!allowed && (
        <p className="empty" data-testid="skill-create-forbidden">
          {tr('skillCreateForbidden')}
        </p>
      )}
      {/* Без списка категорий форма заведомо получит отказ: сначала прочитать его. */}
      {allowed && failed && (
        <div role="alert" className="base-fail">
          <p className="save-error">{tr('skillCategoriesFailed')}</p>
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setTurn((n) => n + 1);
            }}
          >
            {tr('retry')}
          </button>
        </div>
      )}
      {allowed && !failed && categories === null && <p className="status">{tr('loading')}</p>}
      {allowed && categories !== null && <NewSkillForm categories={categories} />}
    </Page>
  );
}

function NewSkillForm({ categories }: { categories: Category[] }): ReactNode {
  const { tr, lang } = useApp();
  const [draft, setDraft] = useState<SkillDraft>({ title: '', text: '', whenToUse: '' });
  const [picked, setPicked] = useState<string[]>([]);
  const [visibility, setVisibility] = useState<CategoryVisibility | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<SkillFail | null>(null);
  const rows = treeRows(categories).filter((r) => r.category.canAssignOwn === true);
  const given = visibilityFrom(categories, picked);

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const missing = missingIn(draft) ?? (rows.length > 0 && picked.length === 0 ? 'bad-category' : visibility === null && given === null ? 'bad-visibility' : null);
    if (missing) return setFail({ code: missing, suggestion: null });
    setBusy(true);
    setFail(null);
    try {
      const s = await postSkill({
        title: draft.title.trim(),
        text: draft.text,
        categoryIds: picked,
        ...(visibility === null ? {} : { visibility }),
        ...(draft.whenToUse === null || draft.whenToUse.trim() === '' ? {} : { whenToUse: draft.whenToUse.trim() }),
      });
      // «Назад» с готового скилла ведёт на полку, а не в пустую форму.
      replace(skillPath(s.id));
    } catch (err) {
      if (signedOut(err)) return;
      setFail(skillFail(err));
      setBusy(false);
    }
  };

  return (
    <form className="skill-form" data-testid="skill-form" onSubmit={(e) => void save(e)}>
      <SkillFields draft={draft} onChange={setDraft} fail={fail} onSuggest={() => setFail(null)} />
      {rows.length > 0 ? (
        <fieldset className="access-checks">
          <legend>{tr('thingCategories')}</legend>
          {rows.map(({ category: c, depth }) => (
            <label key={c.id} className="check" style={{ paddingInlineStart: Math.min(depth, 6) * 16 }}>
              <input type="checkbox" data-testid="skill-form-category" data-id={c.id} checked={picked.includes(c.id)} onChange={(e) => setPicked((list) => toggled(list, c.id, e.target.checked))} />
              <span className="access-name">{c.name}</span>
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="hint" data-testid="skill-form-no-categories">
          {tr('skillNoCategories')}
        </p>
      )}
      <label className="field">
        {tr('categoryVisibility')}
        <select data-testid="skill-form-visibility" value={visibility ?? ''} onChange={(e) => setVisibility(VISIBILITIES.find((v) => v === e.target.value) ?? null)}>
          <option value="">{given === null ? tr('skillVisibilityPick') : fill(lang, 'skillVisibilityGiven', { visibility: tr(`categoryVisibility_${given}`) })}</option>
          {VISIBILITIES.map((v) => (
            <option key={v} value={v}>
              {tr(`categoryVisibility_${v}`)}
            </option>
          ))}
        </select>
      </label>
      <Fail fail={fail} />
      <div className="actions">
        <button type="submit" className="primary" data-testid="skill-form-save" disabled={busy}>
          {tr('skillCreate')}
        </button>
        <Link to={SHELF_PATH} testId="skill-form-cancel">
          {tr('accessCancel')}
        </Link>
      </div>
    </form>
  );
}

const missingIn = (d: SkillDraft): 'bad-title' | 'bad-text' | null => (d.title.trim() === '' ? 'bad-title' : d.text.trim() === '' ? 'bad-text' : null);

function Fail({ fail }: { fail: SkillFail | null }): ReactNode {
  const { tr } = useApp();
  if (!fail) return null;
  return (
    <p role="alert" className="save-error" data-testid="skill-form-error" data-error={fail.code}>
      {tr(`skillError_${fail.code}`)}
    </p>
  );
}

function SkillFields(props: { draft: SkillDraft; onChange: (d: SkillDraft) => void; fail: SkillFail | null; onSuggest: () => void }): ReactNode {
  const { draft, onChange, fail } = props;
  const { tr, lang } = useApp();
  const suggestion = fail?.suggestion ?? null;
  return (
    <>
      <label className="field">
        {tr('skillName')}
        <input type="text" data-testid="skill-form-title" maxLength={SKILL_LIMITS.title} value={draft.title} aria-invalid={fail?.code === 'bad-title' || fail?.code === 'name-taken'} onChange={(e) => onChange({ ...draft, title: e.target.value })} />
      </label>
      {suggestion !== null && (
        <button
          type="button"
          className="skill-suggest"
          data-testid="skill-form-suggest"
          onClick={() => {
            onChange({ ...draft, title: suggestion });
            props.onSuggest();
          }}
        >
          {fill(lang, 'skillSuggest', { name: suggestion })}
        </button>
      )}
      <label className="field">
        {tr('skillText')}
        <textarea data-testid="skill-form-text" rows={12} maxLength={SKILL_LIMITS.text} value={draft.text} aria-invalid={fail?.code === 'bad-text'} onChange={(e) => onChange({ ...draft, text: e.target.value })} />
      </label>
      {draft.whenToUse !== null && (
        <label className="field">
          {tr('skillWhen')}
          <textarea data-testid="skill-form-when" rows={2} maxLength={SKILL_LIMITS.whenToUse} value={draft.whenToUse} onChange={(e) => onChange({ ...draft, whenToUse: e.target.value })} />
          <span className="hint">{tr('skillWhenHint')}</span>
        </label>
      )}
    </>
  );
}

type Load = { state: 'loading' } | { state: 'ready'; skill: Skill } | { state: 'closed'; closed: ClosedThing | null } | { state: 'error'; fail: ThingFail };

/** Э51 Карточка скилла. */
export function SkillScreen({ id }: { id: string }): ReactNode {
  const { tr } = useApp();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [turn, setTurn] = useState(0);
  const reload = useCallback(() => {
    setLoad({ state: 'loading' });
    setTurn((n) => n + 1);
  }, []);
  useEffect(() => {
    let alive = true;
    openSkill(id).then(
      (r) => alive && setLoad('skill' in r ? { state: 'ready', skill: r.skill } : { state: 'closed', closed: r.closed }),
      (err: unknown) => {
        if (alive && !signedOut(err)) setLoad({ state: 'error', fail: thingFail(err) });
      },
    );
    return () => {
      alive = false;
    };
  }, [id, turn]);
  return (
    <Page testId="screen-skill" title={load.state === 'ready' ? load.skill.title : tr('skillTitle')} titleTestId="skill-title" back={{ fallback: SHELF_PATH, crumbs: [...CRUMBS, { label: 'skillTitle' }] }}>
      {load.state === 'loading' && <p className="status">{tr('loading')}</p>}
      {load.state === 'error' && (
        <div>
          <ThingError fail={load.fail} testId="skill-error" />
          <button type="button" onClick={reload}>
            {tr('retry')}
          </button>
        </div>
      )}
      {load.state === 'closed' && <NoAccess key={turn} id={id} closed={load.closed} onOpened={reload} />}
      {load.state === 'ready' && <SkillPage key={id} skill={load.skill} onSkill={(skill) => setLoad({ state: 'ready', skill })} />}
    </Page>
  );
}

function SkillPage({ skill, onSkill }: { skill: Skill; onSkill: (s: Skill) => void }): ReactNode {
  const { tr, lang } = useApp();
  const [editing, setEditing] = useState(false);
  const [categories, setCategories] = useState<Category[]>([]);
  useEffect(() => {
    let alive = true;
    // Названия категорий — дополнение: не прочитались — карточка работает без них.
    getCategories().then((list) => alive && setCategories(list), (err: unknown) => void signedOut(err));
    return () => {
      alive = false;
    };
  }, []);
  const names = categories.filter((c) => skill.categoryIds.includes(c.id)).map((c) => c.name);
  return (
    <article className="thing-page" data-testid="skill-page" data-id={skill.id} data-revision={skill.revision}>
      <p className="hint" data-testid="skill-meta">
        {[skill.mine ? tr('skillAuthorYou') : fill(lang, 'skillAuthor', { person: skill.author.email }), fill(lang, 'skillUpdated', { at: dateTime(skill.updatedAt, lang) })].join(' · ')}
      </p>
      <dl className="thing-props">
        <dt>{tr('thingCategories')}</dt>
        <dd data-testid="skill-categories" data-ids={skill.categoryIds.join(',')}>
          {skill.categoryIds.length === 0 ? tr('thingNoCategories') : names.join(', ') || '—'}
        </dd>
        <dt>{tr('categoryVisibility')}</dt>
        <dd data-testid="skill-visibility" data-visibility={skill.visibility}>
          {tr(`categoryVisibility_${skill.visibility}`)}
        </dd>
      </dl>
      {editing ? (
        <EditForm
          skill={skill}
          onClose={() => setEditing(false)}
          onSaved={(s) => {
            onSkill(s);
            setEditing(false);
          }}
        />
      ) : (
        <>
          <SkillAlways skill={skill} onSkill={onSkill} />
          {skill.whenToUse !== undefined && (
            <section>
              <h2>{tr('skillWhen')}</h2>
              <p className={skill.whenToUse ? 'skill-words' : 'hint'} data-testid="skill-when">
                {skill.whenToUse || tr('skillWhenEmpty')}
              </p>
            </section>
          )}
          <section>
            <h2>{tr('skillText')}</h2>
            {skill.text === '' ? <p className="hint">{tr('skillTextEmpty')}</p> : <pre className="skill-text" data-testid="skill-text">{skill.text}</pre>}
          </section>
          {skill.canEdit && (
            <div className="actions">
              <button type="button" className="primary" data-testid="skill-edit" onClick={() => setEditing(true)}>
                {tr('skillEdit')}
              </button>
            </div>
          )}
        </>
      )}
    </article>
  );
}

function EditForm({ skill, onClose, onSaved }: { skill: Skill; onClose: () => void; onSaved: (s: Skill) => void }): ReactNode {
  const { tr } = useApp();
  /** С чего человек начал: по нему видно, что поправил он, а что — другой. */
  const [from, setFrom] = useState(() => draftOf(skill));
  const [now, setNow] = useState(skill);
  const [draft, setDraft] = useState(from);
  const [changed, setChanged] = useState<Skill | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<SkillFail | null>(null);

  const save = async (at: Skill): Promise<void> => {
    const missing = missingIn(draft);
    if (missing) return setFail({ code: missing, suggestion: null });
    const patch = skillPatch(from, draft, at);
    if (patch === null) return onSaved(at);
    setBusy(true);
    setFail(null);
    try {
      onSaved(await patchSkill(skill.id, patch));
    } catch (err) {
      if (signedOut(err)) return;
      const current = changedSkill(err);
      setChanged(current);
      setFail(current ? null : skillFail(err));
      setBusy(false);
    }
  };
  const settle = (s: Skill): void => {
    setNow(s);
    setChanged(null);
  };

  return (
    <form
      className="skill-form"
      data-testid="skill-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save(now);
      }}
    >
      <SkillFields draft={draft} onChange={setDraft} fail={fail} onSuggest={() => setFail(null)} />
      <Fail fail={fail} />
      {changed ? (
        <Changed
          skill={changed}
          busy={busy}
          onTake={() => {
            const taken = draftOf(changed);
            setFrom(taken);
            setDraft(taken);
            settle(changed);
          }}
          onKeep={() => {
            settle(changed);
            void save(changed);
          }}
        />
      ) : (
        <div className="actions">
          <button type="submit" className="primary" data-testid="skill-form-save" disabled={busy}>
            {tr('save')}
          </button>
          <button type="button" data-testid="skill-form-cancel" disabled={busy} onClick={() => (now === skill ? onClose() : onSaved(now))}>
            {tr('accessCancel')}
          </button>
        </div>
      )}
    </form>
  );
}

/** Скилл успели изменить (Т09.72): нынешний виден целиком, выбирает человек. */
function Changed({ skill, busy, onTake, onKeep }: { skill: Skill; busy: boolean; onTake: () => void; onKeep: () => void }): ReactNode {
  const { tr, lang } = useApp();
  return (
    <section className="skill-changed" role="alert" data-testid="skill-changed">
      <p className="save-error">{fill(lang, 'skillChanged', { at: dateTime(skill.updatedAt, lang) })}</p>
      <p>
        <strong>{skill.title}</strong>
      </p>
      {skill.whenToUse && <p className="skill-words">{skill.whenToUse}</p>}
      <pre className="skill-text" data-testid="skill-changed-text">
        {skill.text}
      </pre>
      <div className="actions">
        <button type="button" data-testid="skill-changed-take" disabled={busy} onClick={onTake}>
          {tr('skillChangedTake')}
        </button>
        <button type="button" className="primary" data-testid="skill-changed-keep" disabled={busy} onClick={onKeep}>
          {tr('skillChangedKeep')}
        </button>
      </div>
    </section>
  );
}
