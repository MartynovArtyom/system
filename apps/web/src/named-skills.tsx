// Скилл у одного сообщения (карточка 6.79; Т07.34, Т07.35, Т07.39, Т07.50): косая черта в поле ввода открывает список своих скиллов,
// выбранный стоит отметкой над полем и действует на один запрос. Экран — раздел 2 #370 8054679479, сервер 6.78 — #504 8069578502.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { ApiError, getChatSkills, getSkills, type ChatSkills, type MessageSkill, type SkillItem } from './api';
import { useApp } from './app-context';
import type { Key, Lang } from './i18n';
import { Link } from './layout';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { skillPath } from './skill-model';

/** Пауза после буквы: искать на каждую незачем. */
const TYPING_MS = 200;

/** Отметка в поле. Вернулась от сервера закрытой или удалённой — id нет, отправить её нельзя. */
export interface NamedSkill extends MessageSkill {
  chars?: number;
}
/** Косая черта, у которой стоит курсор: где она и что набрано после неё. */
export interface Slash {
  at: number;
  q: string;
}
/** Только в начале строки или после пробела: «и/или», адреса и дроби списка не открывают. */
export function slashAt(text: string, caret: number): Slash | null {
  const m = /(?:^|\s)\/((?:[^\s/][^\n/]*)?)$/.exec(text.slice(0, caret));
  return m ? { at: caret - (m[1] ?? '').length - 1, q: (m[1] ?? '').trim() } : null;
}
/** Выбранное уходит из текста; два пробела подряд на его месте не остаются. */
export function withoutSlash(text: string, { at }: Slash, caret: number): string {
  const before = text.slice(0, at);
  const after = text.slice(caret);
  return before + (/(^|\s)$/.test(before) ? after.replace(/^ /, '') : after);
}
const same = (a: MessageSkill, b: MessageSkill): boolean => a.id !== undefined && a.id === b.id;
/** Один скилл у сообщения — один раз. */
export const addNamed = (list: readonly NamedSkill[], more: readonly NamedSkill[]): NamedSkill[] => [...list, ...more.filter((s) => !list.some((x) => same(x, s)))];
/** Что осталось в поле, когда сообщение ушло: выбранное, пока оно отправлялось, не пропадает. */
export const namedAfter = (sent: readonly NamedSkill[], now: readonly NamedSkill[]): NamedSkill[] => now.filter((s) => !sent.includes(s));
/** Поместятся ли названные вместе с действующими; включённый и названный ставится один раз. */
export function namedFit(named: readonly NamedSkill[], own: ChatSkills): boolean {
  const on = new Set(own.items.filter((s) => s.state === 'on').map((s) => s.id));
  return named.reduce((n, s) => n + (on.has(s.id) ? 0 : (s.chars ?? 0)), own.chars) <= own.charsMax;
}

export interface NamedFail {
  code: 'skill-unavailable' | 'too-many-skills';
  text: string;
  /** Какие отметки мешают. */
  ids: readonly (string | undefined)[];
}
const unavailable = (bad: readonly NamedSkill[], lang: Lang): NamedFail => ({
  code: 'skill-unavailable',
  text: fill(lang, 'namedSkillsUnavailable', { list: bad.map((s) => `«${s.title}»`).join(', ') }),
  ids: bad.map((s) => s.id),
});
/** Отметка без id: сервер её уже не откроет, поэтому и не спрашивается. */
export function namedStop(named: readonly NamedSkill[], lang: Lang): NamedFail | null {
  const bad = named.filter((s) => s.id === undefined);
  return bad.length === 0 ? null : unavailable(bad, lang);
}
/** Отказ, который касается скиллов: ничего не отправлено, текст и отметки на месте. Прочий — null. */
export function namedFail(err: unknown, named: readonly NamedSkill[], lang: Lang): NamedFail | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.body as { skills?: string[]; limit?: number } | undefined;
  if (err.code === 'skill-unavailable') return unavailable(named.filter((s) => body?.skills?.includes(s.id ?? '')), lang);
  if (err.code === 'too-many-skills') return { code: 'too-many-skills', text: fill(lang, 'namedSkillsTooMany', { limit: String(body?.limit) }), ids: [] };
  return null;
}

/** Отметки над полем: видны до отправки и убираются крестиком. */
export function NamedInField({ chatId, named, fail, onRemove }: { chatId: string; named: readonly NamedSkill[]; fail: NamedFail | null; onRemove: (s: NamedSkill) => void }): ReactNode {
  const { tr, lang } = useApp();
  const [own, setOwn] = useState<ChatSkills | null>(null);
  const ids = named.map((s) => s.id).join();
  useEffect(() => {
    if (ids === '') return;
    let alive = true;
    // Не прочиталось — предупреждения нет: причину назовёт ответ.
    getChatSkills(chatId).then((r) => alive && setOwn(r), (err: unknown) => void signedOut(err));
    return () => {
      alive = false;
    };
  }, [chatId, ids]);
  return (
    <>
      {fail !== null && (
        <p role="alert" className="save-error chat-attach-error" data-testid="chat-named-error" data-error={fail.code}>
          {fail.text}
        </p>
      )}
      {named.length > 0 && (
        <ul className="chat-attachments" aria-label={tr('namedSkills')}>
          {named.map((s, i) => {
            const bad = s.state !== 'on' || (fail?.ids.includes(s.id) ?? false);
            return (
              <li key={s.id ?? i} data-testid="chat-named" data-id={s.id} data-state={bad ? 'unavailable' : 'on'}>
                <span className="file-name">{s.title}</span>
                <span className="hint">{tr('namedSkill')}</span>
                <button type="button" className="chat-attachment-remove" data-testid="chat-named-remove" aria-label={fill(lang, 'namedSkillRemove', { skill: s.title })} onClick={() => onRemove(s)}>
                  ✕
                </button>
              </li>
            );
          })}
          {own !== null && !namedFit(named, own) && (
            <li className="chat-named-warning save-error" data-testid="chat-named-warning">
              {tr('namedSkillNoRoom')}
            </li>
          )}
        </ul>
      )}
    </>
  );
}

/** Отметки у своего сообщения, отправленного или ждущего. Другим участникам сервер их не отдаёт. */
export function NamedOf({ skills }: { skills: readonly MessageSkill[] }): ReactNode {
  const { tr } = useApp();
  return (
    <ul className="chat-files chat-named-list" aria-label={tr('namedSkills')} data-testid="chat-message-named">
      {skills.map((s, i) => (
        <li key={s.id ?? i} data-id={s.id} data-state={s.state}>
          <span className="tag">{tr('namedSkill')}</span> {s.id === undefined ? s.title : <Link to={skillPath(s.id)}>{s.title}</Link>}
          {s.state !== 'on' && <span className="hint"> {tr(`namedSkill_${s.state}` as Key)}</span>}
        </li>
      ))}
    </ul>
  );
}

interface Found {
  q: string;
  items: SkillItem[];
  more: boolean;
}

export interface SlashMenu {
  /** Свойства поля ввода, по которым список знает курсор, а программа чтения с экрана — список. */
  field: { 'aria-autocomplete': 'list'; 'aria-controls': string | undefined; 'aria-activedescendant': string | undefined; onSelect: () => void };
  /** true — клавиша ушла списку, полю она не достаётся. */
  onKey: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  view: ReactNode;
}

/** Список под косой чертой. on = false — чат, где скиллов у сообщения нет. */
export function useSlashMenu({ chatId, on, text, input, onPick }: { chatId: string; on: boolean; text: string; input: RefObject<HTMLTextAreaElement | null>; onPick: (s: NamedSkill, text: string, caret: number) => void }): SlashMenu {
  const { tr } = useApp();
  const listId = useId();
  const [caret, setCaret] = useState(0);
  /** Esc закрыл список у этой черты; у другой он откроется. */
  const [shut, setShut] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<Found | null>(null);
  const [failed, setFailed] = useState(false);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  const slash = on ? slashAt(text, caret) : null;
  const at = slash?.at ?? null;
  const q = slash?.q ?? '';
  const live = at !== null && at !== shut;
  // Дописали к тому, чего и так не нашлось: спрашивать незачем, это обычный текст.
  const dead = found !== null && found.items.length === 0 && !found.more && q.startsWith(found.q);

  useEffect(() => {
    if (at === null) setShut(null);
    setFound(null);
    setFailed(false);
    if (at === null) return;
    let alive = true;
    getChatSkills(chatId).then(
      (r) => alive && setOff(new Set(r.items.flatMap((s) => (s.state === 'off' && s.id !== undefined ? [s.id] : [])))),
      (err: unknown) => void signedOut(err),
    );
    return () => {
      alive = false;
    };
  }, [chatId, at]);
  const ask = live && !dead && found?.q !== q;
  useEffect(() => {
    if (!ask) return;
    let alive = true;
    const timer = window.setTimeout(
      () => {
        getSkills({ mine: false, q, cursor: null }).then(
          (r) => {
            if (!alive) return;
            // Пустой скилл сервер у сообщения не примет.
            setFound({ q, items: r.items.filter((s) => s.chars !== 0), more: r.next !== null });
            setFailed(false);
            setActive(0);
          },
          (err: unknown) => {
            if (alive && !signedOut(err)) setFailed(true);
          },
        );
      },
      q === '' ? 0 : TYPING_MS,
    );
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [ask, q]);

  const items = found?.items ?? [];
  const open = live && (failed || items.length > 0);
  const option = (i: number): string => `${listId}-${i}`;
  const pick = (s: SkillItem): void => {
    if (slash === null) return;
    onPick({ id: s.id, title: s.title, state: 'on', ...(s.chars === undefined ? {} : { chars: s.chars }) }, withoutSlash(text, slash, caret), slash.at);
    setCaret(slash.at);
  };
  const go = (i: number): void => {
    setActive(i);
    box.current?.querySelector(`#${CSS.escape(option(i))}`)?.scrollIntoView({ block: 'nearest' });
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!live || dead || e.nativeEvent.isComposing) return false;
    const chosen = items[active];
    if (e.key === 'Escape' && open) setShut(at);
    else if (e.key === 'ArrowDown' && chosen) go((active + 1) % items.length);
    else if (e.key === 'ArrowUp' && chosen) go((active + items.length - 1) % items.length);
    else if ((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Tab' && !e.shiftKey)) {
      if (failed) return false;
      // Список ещё ищет: «/отч» не должно уйти агенту вместо выбора.
      if (ask) return e.key === 'Enter' ? (e.preventDefault(), true) : false;
      if (!chosen) return false;
      pick(chosen);
    } else return false;
    e.preventDefault();
    return true;
  };

  return {
    field: {
      'aria-autocomplete': 'list',
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': open && items.length > 0 ? option(active) : undefined,
      onSelect: () => setCaret(input.current?.selectionStart ?? 0),
    },
    onKey,
    view: open && (
      // Нажатие мышью не забирает курсор из поля.
      <div className="slash-menu" ref={box} onMouseDown={(e) => e.preventDefault()}>
        {failed ? (
          <p role="alert" className="save-error" data-testid="slash-menu-error">
            {tr('skillsFailed')}
          </p>
        ) : (
          <>
            <div role="listbox" id={listId} aria-label={tr('chatSkills')} data-testid="slash-menu">
              {/* Процессы (Т09.23) встанут сюда второй группой, со своей карточкой. */}
              <div role="group" aria-label={tr('chatSkills')}>
                <p className="hint" aria-hidden="true">
                  {tr('chatSkills')}
                </p>
                {items.map((s, i) => (
                  <div key={s.id} id={option(i)} role="option" aria-selected={i === active} data-testid="slash-item" data-id={s.id} onClick={() => pick(s)}>
                    {s.title}
                    {(!s.mine || off.has(s.id)) && <span className="hint">{[...(s.mine ? [] : [s.author.email]), ...(off.has(s.id) ? [tr('namedSkillOnce')] : [])].join(' · ')}</span>}
                  </div>
                ))}
              </div>
            </div>
            {found?.more && (
              <p className="hint" data-testid="slash-menu-more">
                {tr('namedSkillsMore')}
              </p>
            )}
          </>
        )}
      </div>
    ),
  };
}
