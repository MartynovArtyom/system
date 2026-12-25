// Строка «Использован скилл» под ответом (карточка 6.52, #338; сервер 6.51 — #337, договор #336 7986373986; Т07.12, Т10.11).
// Имена даёт сервер по правам читателя. Скилл с видимостью «скрытое» он не отдаёт вовсе: о нём здесь ничего нет.
import type { ReactNode } from 'react';
import type { SkillUsed } from './api';
import { useApp } from './app-context';
import { Link } from './layout';
import { fill } from './notification-text';
import { SkillSwitch, type SkillCtx } from './skill-always';
import { skillPath } from './skill-model';

export interface SkillLine {
  state: 'open' | 'hidden' | 'deleted';
  id?: string;
  title?: string;
  count: number;
  remove?: 'chat' | null;
  removed?: boolean;
}

/** Открытые — по одному и без повторов, затем закрытые и удалённые числом: различить их человек не может. */
export function skillLines(used: readonly SkillUsed[]): SkillLine[] {
  const open = new Map<string, SkillLine>();
  let hidden = 0;
  let deleted = 0;
  for (const s of used) {
    if ('deleted' in s) deleted += 1;
    else if ('hidden' in s) hidden += 1;
    else open.set(s.id, { state: 'open', id: s.id, title: s.title, count: 1, remove: s.remove ?? null, removed: s.removed === true });
  }
  return [...open.values(), ...(hidden > 0 ? [{ state: 'hidden', count: hidden } as const] : []), ...(deleted > 0 ? [{ state: 'deleted', count: deleted } as const] : [])];
}

const acts = (l: SkillLine): boolean => l.removed === true || (l.remove ?? null) !== null;

/** ctx — чат, где снимают (6.57); null — чужой чат: только имена. */
export function SkillsUsed({ used, ctx }: { used: readonly SkillUsed[]; ctx: SkillCtx | null }): ReactNode {
  const { tr, lang } = useApp();
  const lines = skillLines(used);
  if (lines.length === 0) return null;
  const rows = ctx !== null && lines.some(acts);
  const named = lines.filter((l) => l.state === 'open').length;
  const text = (l: SkillLine): string => {
    if (l.state === 'open') return l.title ?? '';
    return l.count === 1 ? tr(`skillUsed_${l.state}`) : fill(lang, `skillsUsed_${l.state}`, { n: String(l.count) });
  };
  return (
    <div className={`hint chat-memory${rows ? ' with-acts' : ''}`} data-testid="chat-message-skills">
      {tr(named === 0 ? 'chatSkillUnnamed' : named === 1 ? 'chatSkillUsed' : 'chatSkillsUsed')}{' '}
      {lines.map((l, i) => (
        <span key={l.id ?? l.state} className="chat-skill-used">
          {i > 0 && !rows && ', '}
          <span className={l.state === 'open' ? 'chat-memory-item' : undefined} data-testid="chat-message-skill" data-state={l.state} data-id={l.id}>
            {l.id === undefined ? text(l) : <Link to={skillPath(l.id)}>{text(l)}</Link>}
          </span>
          {ctx !== null && l.id !== undefined && acts(l) && (
            <SkillSwitch target={{ id: l.id }} name={l.title ?? ''} removed={l.removed === true} ctx={ctx} />
          )}
        </span>
      ))}
    </div>
  );
}
