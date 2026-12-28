// Скилл «всегда» для себя (карточка 6.57, #346 7994442754; Т07.34–Т07.38, Т07.42, Т07.53, Т07.56). Сервер — 6.61 (#360 7994484260).
// Отметка одна на все чаты и видна только самому человеку: ставится в карточке скилла, убирается там же и в настройках.
// «Зняти» в чате её не трогает: скилл отключается самому человеку в этом чате, пока он не вернёт его.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError, getAlwaysSkills, removeAlways, setAlways, skipSkill, returnSkill, type AlwaysSkills, type Skill, type SkillStop, type SkillUsed } from './api';
import { useApp } from './app-context';
import { Link } from './layout';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { SHELF_PATH, skillPath } from './skill-model';

export const ALWAYS_ERRORS = ['not-found', 'too-many', 'failed'] as const;
export interface AlwaysFail {
  code: (typeof ALWAYS_ERRORS)[number];
  limit: number | null;
}
export function alwaysFail(err: unknown): AlwaysFail {
  if (!(err instanceof ApiError)) return { code: 'failed', limit: null };
  const limit = (err.body as { limit?: unknown } | undefined)?.limit;
  // «Слишком много» без предела — другой отказ (частота запросов), числа в нём нет.
  if (err.code === 'too-many' && typeof limit === 'number') return { code: 'too-many', limit };
  return { code: err.code === 'not-found' ? 'not-found' : 'failed', limit: null };
}

/** Одно действие с отметкой: занято и отказ. Удалось — true. */
function useAct(): { busy: boolean; fail: AlwaysFail | null; act: (run: () => Promise<void>) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AlwaysFail | null>(null);
  const act = async (run: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setFail(null);
    try {
      await run();
      return true;
    } catch (err) {
      if (!signedOut(err)) setFail(alwaysFail(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, fail, act };
}

function Fail({ fail }: { fail: AlwaysFail | null }): ReactNode {
  const { lang } = useApp();
  if (!fail) return null;
  return (
    <span role="alert" className="save-error" data-testid="skill-always-error" data-error={fail.code}>
      {fill(lang, `alwaysError_${fail.code}`, { limit: String(fail.limit ?? '') })}
    </span>
  );
}

/** «Прибрати відмітку»: сначала сказано, что она уйдёт во всех чатах (Т07.35). target — key или id. */
export function AlwaysRemove({ target, name, testId, onRemoved }: { target: string; name: string; testId: string; onRemoved: () => void }): ReactNode {
  const { tr, lang } = useApp();
  const [asking, setAsking] = useState(false);
  const { busy, fail, act } = useAct();
  const remove = async (): Promise<void> => {
    const ok = await act(async () => {
      try {
        await removeAlways(target);
      } catch (err) {
        // Уже убрана в другой вкладке: человек хотел этого же.
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
    });
    if (ok) onRemoved();
  };
  if (!asking) {
    return (
      <button type="button" className="skill-act" data-testid={testId} aria-label={fill(lang, 'alwaysRemoveNamed', { skill: name })} onClick={() => setAsking(true)}>
        {tr('alwaysRemove')}
      </button>
    );
  }
  return (
    <span className="skill-always-sure" role="group" aria-label={fill(lang, 'alwaysRemoveNamed', { skill: name })}>
      <span>{tr('alwaysRemoveAsk')}</span>
      <button type="button" className="skill-act" autoFocus data-testid="skill-always-remove-confirm" disabled={busy} onClick={() => void remove()}>
        {tr('alwaysRemove')}
      </button>
      <button type="button" className="skill-act" data-testid="skill-always-remove-cancel" disabled={busy} onClick={() => setAsking(false)}>
        {tr('accessCancel')}
      </button>
      <Fail fail={fail} />
    </span>
  );
}

/** Сколько слов добавится и какие признаки когда проверяются: видно до включения (Т07.53, Т10.06). */
export function SkillPrice({ words, checks }: { words: number; checks: NonNullable<Skill['checks']> }): ReactNode {
  const { tr, lang } = useApp();
  return (
    <>
      <p data-testid="skill-always-words" data-words={words}>
        {fill(lang, 'alwaysWords', { n: String(words) })}
      </p>
      {[true, false].map((every) => {
        const list = checks.filter((c) => c.everyAnswer === every);
        if (list.length === 0) return null;
        return (
          <div key={String(every)} data-testid="skill-always-check" data-when={every ? 'every' : 'closing'}>
            <p>{tr(every ? 'alwaysChecksEvery' : 'alwaysChecksClosing')}</p>
            <ul>
              {list.map((c, i) => (
                <li key={i}>{c.title}</li>
              ))}
            </ul>
          </div>
        );
      })}
    </>
  );
}

/** Блок в карточке скилла: цена и признаки видны до отметки (Т07.53). Сервер до 6.61 слов не считает — блока нет. */
export function SkillAlways({ skill, onSkill }: { skill: Skill; onSkill: (s: Skill) => void }): ReactNode {
  const { tr } = useApp();
  const [asking, setAsking] = useState(false);
  const [noRoom, setNoRoom] = useState(false);
  const { busy, fail, act } = useAct();
  if (skill.words === undefined) return null;
  const on = skill.always === true;
  const checks = skill.checks ?? [];
  const mark = async (): Promise<void> => {
    await act(async () => {
      setNoRoom((await setAlways(skill.id)).warning === 'no-room');
      setAsking(false);
      onSkill({ ...skill, always: true });
    });
  };
  if (on) {
    return (
      <section className="skill-always" data-testid="skill-always" data-on="true">
        <div className="skill-always-row">
          <span className="tag">{tr('alwaysTag')}</span>
          <AlwaysRemove
            target={skill.id}
            name={skill.title}
            testId="skill-always-remove"
            onRemoved={() => {
              setNoRoom(false);
              onSkill({ ...skill, always: false });
            }}
          />
        </div>
        <SkillPrice words={skill.words} checks={[]} />
        {noRoom && (
          <p role="alert" className="notice" data-testid="skill-always-warning">
            {tr('alwaysNoRoomNow')}
          </p>
        )}
      </section>
    );
  }
  return (
    <section className="skill-always" data-testid="skill-always" data-on="false">
      <div className="skill-always-row">
        <button type="button" data-testid="skill-always-ask" aria-expanded={asking} onClick={() => setAsking(!asking)}>
          {tr('alwaysAsk')}
        </button>
      </div>
      {asking && (
        <div className="notice">
          <p>{tr('alwaysAbout')}</p>
          <SkillPrice words={skill.words} checks={checks} />
          {skill.willFit === false && (
            <p className="save-error" data-testid="skill-always-warning">
              {tr('alwaysNoRoom')}
            </p>
          )}
          <Fail fail={fail} />
          <div className="actions">
            <button type="button" className="primary" data-testid="skill-always-confirm" disabled={busy} onClick={() => void mark()}>
              {tr('alwaysSet')}
            </button>
            <button type="button" data-testid="skill-always-cancel" disabled={busy} onClick={() => setAsking(false)}>
              {tr('accessCancel')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** «Скіли, що діють завжди» в своих настройках. Сервер старше 6.61 адреса не знает — раздела нет. */
export function AlwaysSettings(): ReactNode {
  const { tr, lang } = useApp();
  const [list, setList] = useState<AlwaysSkills | 'none' | null>(null);
  const [failed, setFailed] = useState(false);
  const read = useCallback(() => {
    setFailed(false);
    getAlwaysSkills().then(setList, (err: unknown) => {
      if (signedOut(err)) return;
      if (err instanceof ApiError && err.status === 404) setList('none');
      else setFailed(true);
    });
  }, []);
  useEffect(read, [read]);
  if (list === 'none' || (list === null && !failed)) return null;
  return (
    <section className="block always-skills" data-testid="always-skills">
      <h2>{tr('alwaysTitle')}</h2>
      <p className="hint">{tr('alwaysAboutAll')}</p>
      {failed && (
        <div role="alert">
          <p className="save-error" data-testid="always-skills-error">
            {tr('skillsFailed')}
          </p>
          <button type="button" onClick={read}>
            {tr('retry')}
          </button>
        </div>
      )}
      {list?.items.length === 0 && (
        <p className="empty" data-testid="always-skills-empty">
          {tr('alwaysEmpty')}
        </p>
      )}
      {list !== null && list.items.length > 0 && (
        <>
          <ul className="list">
            {list.items.map((s) => (
              <li key={s.key} data-testid="always-skill" data-state={s.state} data-id={s.id}>
                <span className="always-skill-name">
                  {s.id === undefined ? s.title : <Link to={skillPath(s.id)}>{s.title}</Link>}
                  <span className="hint">
                    {[...(s.owner === undefined ? [] : [s.owner]), ...(s.state === 'on' || s.state === 'no-room' ? [fill(lang, 'alwaysWordsShort', { n: String(s.words) })] : [])].join(' · ')}
                  </span>
                  {s.state !== 'on' && <span className="save-error">{tr(`alwaysState_${s.state}`)}</span>}
                </span>
                <AlwaysRemove target={s.key} name={s.title} testId="always-skill-remove" onRemoved={read} />
              </li>
            ))}
          </ul>
          <p data-testid="always-skills-words" data-words={list.words}>
            {fill(lang, 'alwaysWordsAll', { n: String(list.words) })}
          </p>
        </>
      )}
      <Link to={SHELF_PATH}>{tr('alwaysToShelf')}</Link>
    </section>
  );
}

/** Что изменилось у скилла, пока смотрят чат: лента показывает это сразу. */
export type SkillChange = 'skipped' | 'returned';
export interface SkillCtx {
  chatId: string;
  onChange: (change: SkillChange, ref: { id?: string; key?: string }) => void;
}

/** Записи под показанными ответами после правки: сам ответ остаётся прежним (Т07.35). */
export function usedAfter(used: SkillUsed[], change: SkillChange, id: string | undefined): SkillUsed[] {
  return used.map((s) => {
    if (!('id' in s) || s.id !== id) return s;
    if (change === 'skipped') return s.remove === 'chat' ? { ...s, remove: null, removed: true } : s;
    return s.removed === true ? { ...s, remove: 'chat', removed: false } : s;
  });
}

/** Скилл уже снят — снимать нечего, причина у ответа остаётся. */
export function withoutKey(stop: SkillStop): SkillStop {
  const rest = { ...stop };
  delete rest.key;
  return rest;
}

/** «Зняти» и «Повернути»: сразу, без вопроса — действие обратимо и касается только самого человека в этом чате. */
export function SkillSwitch({ target, name, removed, ctx }: { target: { id: string } | { key: string }; name: string; removed: boolean; ctx: SkillCtx }): ReactNode {
  const { tr, lang } = useApp();
  const { busy, fail, act } = useAct();
  const run = async (): Promise<void> => {
    await act(async () => {
      const ref = 'id' in target ? target.id : target.key;
      const items = await (removed ? returnSkill : skipSkill)(ctx.chatId, ref);
      const id = 'id' in target ? target.id : items.find((s) => s.key === ref)?.id;
      ctx.onChange(removed ? 'returned' : 'skipped', { ...target, ...(id === undefined ? {} : { id }) });
    });
  };
  return (
    <>
      {removed && <span>{tr('usedRemoved')}</span>}
      <button
        type="button"
        className="skill-act"
        data-testid={removed ? 'chat-skill-return' : 'chat-skill-remove'}
        aria-label={fill(lang, removed ? 'usedReturnNamed' : 'usedRemoveNamed', { skill: name })}
        disabled={busy}
        onClick={() => void run()}
      >
        {tr(removed ? 'usedReturn' : 'usedRemove')}
      </button>
      <Fail fail={fail} />
    </>
  );
}

/** Почему работа стоит: над полем ввода (now) и у ответа, данного без скилла (Т07.38). Чужой вопрос — без имени и кнопки. */
export function SkillStops({ stops, ctx, now }: { stops: readonly SkillStop[]; ctx: SkillCtx | null; now: boolean }): ReactNode {
  const { tr, lang } = useApp();
  const mine = stops.filter((s) => s.state !== 'unavailable');
  if (stops.length === 0) return null;
  return (
    <div className={now ? 'notice chat-skill-stops' : 'hint chat-skill-stops'} role={now ? 'status' : undefined}>
      {mine.length === 0 ? (
        <p data-testid="chat-skill-stop" data-state="unavailable" data-where={now ? 'input' : 'message'}>
          {tr('skillStop_unavailable')}
        </p>
      ) : (
        <p>{tr(now ? 'skillStopNow' : 'skillStopThen')}</p>
      )}
      {mine.map((s, i) => (
        <div key={s.key ?? i} className="chat-skill-stop" data-testid="chat-skill-stop" data-state={s.state} data-where={now ? 'input' : 'message'}>
          <span>{fill(lang, `skillStop_${s.state}`, { skill: s.title ?? '' })}</span>
          {ctx !== null && s.key !== undefined && <SkillSwitch target={{ key: s.key }} name={s.title ?? ''} removed={false} ctx={ctx} />}
        </div>
      ))}
    </div>
  );
}
