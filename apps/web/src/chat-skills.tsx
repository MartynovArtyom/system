// Свои скиллы в чате (карточка 6.65, #370 8054679479; Т07.56, Т10.06, Т07.42, Т07.35): одна кнопка рядом со скрепкой и в окне нового чата.
// Сервер — 6.61 (#360 7994484260). Список у каждого свой: что действует в его запросах здесь, что он снял и что может добавить.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { getAlwaysSkills, getChatSkills, getSkills, openSkill, turnOnSkill, type AlwaysSkills, type ChatSkill, type ChatSkills as Own, type Skill, type SkillItem } from './api';
import { useApp } from './app-context';
import { Dialog } from './chat-access';
import { Link } from './layout';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { alwaysFail, SkillPrice, SkillSwitch, type AlwaysFail, type SkillCtx } from './skill-always';
import { SKILL_LIMITS, skillPath } from './skill-model';

/** Пауза после буквы: искать на каждую незачем. */
const TYPING_MS = 300;

/** Поместится ли ещё один вместе с действующими. */
export const fits = (now: { chars: number; charsMax: number }, skill: { chars?: number }): boolean => now.chars + (skill.chars ?? 0) <= now.charsMax;

function SkillsIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 6.5C10 5 7.5 4.5 4 4.5v13c3.5 0 6 .5 8 2 2-1.5 4.5-2 8-2v-13c-3.5 0-6 .5-8 2Zm0 0v13" />
    </svg>
  );
}

/** Скилл из поиска: цена и признаки видны до включения, включает вторая кнопка (Т10.06). */
function Found({ item, now, onAdd }: { item: SkillItem; now: { chars: number; charsMax: number }; onAdd: (s: Skill) => Promise<void> }): ReactNode {
  const { tr, lang } = useApp();
  const [open, setOpen] = useState(false);
  const [skill, setSkill] = useState<Skill | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AlwaysFail | null>(null);
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setFail(null);
    try {
      await work();
    } catch (err) {
      if (!signedOut(err)) setFail(alwaysFail(err));
    } finally {
      setBusy(false);
    }
  };
  const read = (): Promise<void> =>
    run(async () => {
      const r = await openSkill(item.id);
      if ('skill' in r) setSkill(r.skill);
      else setFail({ code: 'not-found', limit: null });
    });
  return (
    <li data-testid="skill-found" data-id={item.id}>
      <button
        type="button"
        className="skill-found-name"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open && skill === null) void read();
        }}
      >
        {item.title}
        {!item.mine && <span className="hint">{item.author.email}</span>}
      </button>
      {open && (
        <div className="notice" data-testid="skill-found-card">
          {skill === null && fail === null && <p className="status">{tr('loading')}</p>}
          {skill !== null && (
            <>
              <SkillPrice words={skill.words ?? 0} checks={skill.checks ?? []} />
              {!fits(now, skill) && (
                <p className="save-error" data-testid="skill-found-warning">
                  {tr('chatSkillsNoRoom')}
                </p>
              )}
            </>
          )}
          {fail !== null && (
            <p role="alert" className="save-error" data-testid="skill-found-error" data-error={fail.code}>
              {fail.code === 'too-many' ? fill(lang, 'chatSkillsTooMany', { limit: String(fail.limit) }) : tr(`alwaysError_${fail.code}`)}
            </p>
          )}
          {skill !== null && (
            <button type="button" className="primary" data-testid="skill-found-add" disabled={busy} onClick={() => void run(() => onAdd(skill))}>
              {tr('chatSkillsTurnOn')}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** «Додати скіл»: поиск по открытым человеку и личным. Уже стоящие в списке сверху не предлагаются. */
function Finder({ taken, now, onAdd }: { taken: ReadonlySet<string>; now: { chars: number; charsMax: number }; onAdd: (s: Skill) => Promise<void> }): ReactNode {
  const { tr } = useApp();
  const [text, setText] = useState('');
  const [want, setWant] = useState<{ q: string; cursor: string | null }>({ q: '', cursor: null });
  const [items, setItems] = useState<SkillItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const title = useId();

  useEffect(() => {
    const q = text.trim();
    if (q === want.q) return;
    const timer = window.setTimeout(() => setWant({ q, cursor: null }), TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [text, want.q]);
  useEffect(() => {
    let alive = true;
    setFailed(false);
    getSkills({ mine: false, q: want.q, cursor: want.cursor }).then(
      (r) => {
        if (!alive) return;
        setItems((old) => (want.cursor === null ? r.items : [...(old ?? []), ...r.items.filter((x) => !old?.some((o) => o.id === x.id))]));
        setNext(r.next);
      },
      (err: unknown) => {
        if (alive && !signedOut(err)) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [want]);

  const free = (items ?? []).filter((s) => !taken.has(s.id));
  // Страница из одних включённых — не «ничего не нашлось»: дальше могут быть другие.
  const empty = items !== null && free.length === 0 && next === null && !failed;
  return (
    <section className="skill-finder" aria-labelledby={title}>
      <h3 id={title}>{tr('chatSkillsAdd')}</h3>
      <input
        type="search"
        data-testid="skill-finder-search"
        aria-label={tr('skillsSearch')}
        placeholder={tr('skillsSearch')}
        maxLength={SKILL_LIMITS.title}
        value={text}
        onChange={(e) => setText(e.target.value)}
        // Поле стоит и внутри формы нового чата: Enter ищет, а не создаёт чат.
        onKeyDown={(e: KeyboardEvent) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          setWant({ q: text.trim(), cursor: null });
        }}
      />
      {items === null && !failed && <p className="status">{tr('loading')}</p>}
      <ul className="list" data-testid="skill-finder-list">
        {free.map((s) => (
          <Found key={s.id} item={s} now={now} onAdd={onAdd} />
        ))}
      </ul>
      {empty && (
        <p className="empty" data-testid="skill-finder-empty">
          {tr(want.q !== '' ? 'skillsNotFound' : items.length > 0 ? 'chatSkillsAllOn' : 'skillsEmptyAll')}
        </p>
      )}
      {failed && (
        <div role="alert">
          <p className="save-error" data-testid="skill-finder-error">
            {tr('skillsFailed')}
          </p>
          <button type="button" onClick={() => setWant({ ...want })}>
            {tr('retry')}
          </button>
        </div>
      )}
      {next !== null && !failed && (
        <button type="button" data-testid="skill-finder-more" onClick={() => setWant({ q: want.q, cursor: next })}>
          {tr('baseMore')}
        </button>
      )}
    </section>
  );
}

/** Имя, откуда скилл, слова или причина, по которой работа стоит. */
function Row({ skill: s, children }: { skill: ChatSkill; children?: ReactNode }): ReactNode {
  const { tr, lang } = useApp();
  const notes = [
    ...(s.owner === undefined ? [] : [s.owner]),
    ...(s.state === 'off' || s.source === 'agent' ? [] : [tr(s.source === 'here' ? 'chatSkillsHere' : 'alwaysTag')]),
    ...(s.state === 'on' || s.state === 'no-room' ? [fill(lang, 'alwaysWordsShort', { n: String(s.words) })] : []),
  ];
  return (
    <li data-testid="chat-skills-item" data-id={s.id} data-state={s.state} data-source={s.source}>
      <span className="always-skill-name">
        {s.id === undefined ? s.title : <Link to={skillPath(s.id)}>{s.title}</Link>}
        {notes.length > 0 && <span className="hint">{notes.join(' · ')}</span>}
        {s.state !== 'on' && s.state !== 'off' && <span className="save-error">{tr(`alwaysState_${s.state}`)}</span>}
      </span>
      {children}
    </li>
  );
}

/** Кнопка рядом со скрепкой и окно с одним списком (Т07.56). watch меняется — список мог измениться без этого окна. */
export function ChatSkillsButton({ ctx, watch }: { ctx: SkillCtx; watch: string }): ReactNode {
  const { tr, lang } = useApp();
  const { chatId } = ctx;
  const [list, setList] = useState<Own | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const turn = useRef(0);
  const read = useCallback((): void => {
    const mine = ++turn.current;
    setFailed(false);
    getChatSkills(chatId).then(
      (r) => {
        if (mine === turn.current) setList(r);
      },
      (err: unknown) => {
        if (mine === turn.current && !signedOut(err)) setFailed(true);
      },
    );
  }, [chatId]);
  useEffect(() => {
    read();
    return () => {
      turn.current++;
    };
  }, [read, watch]);
  const close = useCallback((): void => {
    setOpen(false);
    button.current?.focus();
  }, []);
  const on = list?.items.filter((s) => s.state === 'on').length ?? 0;
  const label = on === 0 ? tr('chatSkills') : fill(lang, 'chatSkillsCount', { n: String(on) });
  return (
    <>
      <button
        ref={button}
        type="button"
        className="chat-attach chat-skills-button"
        data-testid="chat-skills"
        data-count={on}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
          read();
        }}
      >
        <SkillsIcon />
        {on > 0 && (
          <span className="unread" aria-hidden="true">
            {on}
          </span>
        )}
      </button>
      {open && (
        <Dialog labelledBy="chat-skills-title" testId="chat-skills-dialog" onClose={close}>
          <div className="chat-skills">
            <div className="chat-skills-head">
              <h2 id="chat-skills-title">{tr('chatSkills')}</h2>
              <button type="button" autoFocus data-testid="chat-skills-close" onClick={close}>
                {tr('chatShareClose')}
              </button>
            </div>
            <p className="hint">{tr('chatSkillsAbout')}</p>
            {failed && (
              <div role="alert">
                <p className="save-error" data-testid="chat-skills-error">
                  {tr('skillsFailed')}
                </p>
                <button type="button" onClick={read}>
                  {tr('retry')}
                </button>
              </div>
            )}
            {list === null && !failed && <p className="status">{tr('loading')}</p>}
            {list !== null && (
              <>
                <section aria-labelledby="chat-skills-here">
                  <h3 id="chat-skills-here">{tr('chatSkillsInChat')}</h3>
                  {list.items.length === 0 ? (
                    <p className="empty" data-testid="chat-skills-empty">
                      {tr('chatSkillsEmpty')}
                    </p>
                  ) : (
                    <ul className="list always-skills">
                      {list.items.map((s) => (
                        <Row key={s.key} skill={s}>
                          <SkillSwitch target={{ key: s.key }} name={s.title} removed={s.state === 'off'} ctx={ctx} />
                        </Row>
                      ))}
                    </ul>
                  )}
                  <p data-testid="chat-skills-words" data-words={list.words}>
                    {fill(lang, 'chatSkillsWords', { n: String(list.words) })}
                  </p>
                </section>
                <Finder
                  taken={new Set(list.items.flatMap((s) => (s.id === undefined ? [] : [s.id])))}
                  now={list}
                  onAdd={async (s) => {
                    await turnOnSkill(chatId, s.id);
                    ctx.onChange('returned', { id: s.id });
                  }}
                />
              </>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}

/** Имена скиллов, которые не включились при создании чата: сказать об этом надо уже в нём. До перезагрузки. */
const missed = new Map<string, string[]>();

/** Включить выбранное в только что созданном чате; не включилось — чат остаётся, имя скилла скажет он сам. */
export async function turnOnChosen(chatId: string, chosen: readonly Skill[]): Promise<void> {
  const names: string[] = [];
  for (const s of chosen) {
    try {
      await turnOnSkill(chatId, s.id);
    } catch (err) {
      if (signedOut(err)) return;
      names.push(s.title);
    }
  }
  if (names.length > 0) missed.set(chatId, names);
}

export function MissedSkills({ chatId }: { chatId: string }): ReactNode {
  const { tr, lang } = useApp();
  const [names, setNames] = useState(() => missed.get(chatId) ?? []);
  if (names.length === 0) return null;
  return (
    <div className="notice" role="alert" data-testid="chat-skills-missed">
      <p>{fill(lang, 'chatSkillsMissed', { list: names.map((n) => `«${n}»`).join(', ') })}</p>
      <button
        type="button"
        onClick={() => {
          missed.delete(chatId);
          setNames([]);
        }}
      >
        {tr('chatShareClose')}
      </button>
    </div>
  );
}

/** Та же кнопка в окне нового чата. «Всегда» здесь только видно: снять их можно в самом чате. */
export function CreateSkills({ chosen, onChange }: { chosen: readonly Skill[]; onChange: (list: Skill[]) => void }): ReactNode {
  const { tr, lang } = useApp();
  const [open, setOpen] = useState(false);
  const [always, setAlways] = useState<AlwaysSkills | null>(null);
  const [failed, setFailed] = useState(false);
  const read = (): void => {
    setFailed(false);
    getAlwaysSkills().then(setAlways, (err: unknown) => {
      if (!signedOut(err)) setFailed(true);
    });
  };
  // Скилл, выбранный здесь и отмеченный «всегда», действует один раз.
  const extra = chosen.filter((s) => !always?.items.some((a) => a.id === s.id));
  const sum = (of: 'chars' | 'words'): number => (always?.[of] ?? 0) + extra.reduce((n, s) => n + (s[of] ?? 0), 0);
  return (
    <div className="create-skills">
      <button
        type="button"
        data-testid="chat-create-skills"
        data-count={chosen.length}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open) read();
        }}
      >
        {chosen.length === 0 ? tr('chatSkills') : fill(lang, 'chatSkillsCount', { n: String(chosen.length) })}
      </button>
      {open && (
        <div className="chat-skills" data-testid="chat-create-skills-list">
          <p className="hint">{tr('chatSkillsAbout')}</p>
          {failed && (
            <div role="alert">
              <p className="save-error">{tr('skillsFailed')}</p>
              <button type="button" onClick={read}>
                {tr('retry')}
              </button>
            </div>
          )}
          {always === null && !failed && <p className="status">{tr('loading')}</p>}
          {always !== null && (
            <>
              {always.items.length + chosen.length > 0 && (
                <ul className="list always-skills">
                  {chosen.map((s) => (
                    <Row key={s.id} skill={{ key: s.id, id: s.id, title: s.title, source: 'here', state: 'on', words: s.words ?? 0, ...(s.mine ? {} : { owner: s.author.email }) }}>
                      <button type="button" className="skill-act" data-testid="chat-create-skill-remove" aria-label={fill(lang, 'attachRemove', { name: s.title })} onClick={() => onChange(chosen.filter((x) => x.id !== s.id))}>
                        {tr('chatSkillsUnpick')}
                      </button>
                    </Row>
                  ))}
                  {always.items.filter((a) => !chosen.some((s) => s.id === a.id)).map((a) => (
                    <Row key={a.key} skill={{ ...a, source: 'always' }} />
                  ))}
                </ul>
              )}
              <p data-testid="chat-skills-words" data-words={sum('words')}>
                {fill(lang, 'chatSkillsWords', { n: String(sum('words')) })}
              </p>
              <Finder
                taken={new Set([...chosen.map((s) => s.id), ...always.items.flatMap((a) => (a.id === undefined ? [] : [a.id]))])}
                now={{ chars: sum('chars'), charsMax: always.charsMax }}
                onAdd={(s) => {
                  onChange([...chosen, s]);
                  return Promise.resolve();
                }}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}
