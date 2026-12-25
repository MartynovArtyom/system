// Скиллы без экрана (карточка 6.56): адреса, причины отказа, что именно человек поправил.
// Право, имя и пределы решает сервер (6.1, #292); здесь — только то, что показать.
import { ApiError, type Skill, type SkillPatch } from './api';

export const SHELF_PATH = '/cabinet/shelf';
export const NEW_SKILL_PATH = `${SHELF_PATH}/new-skill`;
export const SKILL_PREFIX = `${SHELF_PATH}/skills/`;
export const skillPath = (id: string): string => SKILL_PREFIX + encodeURIComponent(id);

/** Пределы сервера (6.1; «когда применять» — 6.51): поле не даёт написать больше. */
export const SKILL_LIMITS = { title: 300, text: 100_000, whenToUse: 200 } as const;

export interface SkillDraft {
  title: string;
  text: string;
  /** null — сервер этого поля не знает. */
  whenToUse: string | null;
}
export const draftOf = (s: Skill): SkillDraft => ({ title: s.title, text: s.text, whenToUse: s.whenToUse === undefined ? null : (s.whenToUse ?? '') });

/**
 * Что отправить: только поля, которые человек поправил. Так чужая правка другого поля остаётся цела (Т09.72).
 * from — скилл, с которого человек начал, now — нынешний на сервере. null — менять нечего.
 */
export function skillPatch(from: SkillDraft, draft: SkillDraft, now: Skill): SkillPatch | null {
  const at = draftOf(now);
  const patch: SkillPatch = { revision: now.revision };
  const title = draft.title.trim();
  if (title !== from.title && title !== at.title) patch.title = title;
  if (draft.text !== from.text && draft.text !== at.text) patch.text = draft.text;
  if (draft.whenToUse !== null && at.whenToUse !== null && draft.whenToUse.trim() !== from.whenToUse && draft.whenToUse.trim() !== at.whenToUse) patch.whenToUse = draft.whenToUse.trim();
  return Object.keys(patch).length === 1 ? null : patch;
}

/** Причины отказа, у которых есть свой текст; прочее — failed. */
export const SKILL_ERRORS = ['bad-title', 'bad-text', 'bad-when-to-use', 'bad-category', 'bad-visibility', 'name-taken', 'forbidden', 'not-found', 'failed'] as const;
export type SkillErrorCode = (typeof SKILL_ERRORS)[number];
export interface SkillFail {
  code: SkillErrorCode;
  /** Свободное имя рядом с «имя занято» (Т10.33). */
  suggestion: string | null;
}
export function skillFail(err: unknown): SkillFail {
  if (!(err instanceof ApiError)) return { code: 'failed', suggestion: null };
  const code = (SKILL_ERRORS as readonly string[]).includes(err.code) ? (err.code as SkillErrorCode) : 'failed';
  const suggestion = (err.body as { suggestion?: unknown } | undefined)?.suggestion;
  return { code, suggestion: code === 'name-taken' && typeof suggestion === 'string' ? suggestion : null };
}

/** Скилл успели изменить: в отказе лежит нынешний. */
export function changedSkill(err: unknown): Skill | null {
  if (!(err instanceof ApiError) || err.status !== 409 || err.code !== 'changed') return null;
  const skill = (err.body as { skill?: Skill } | undefined)?.skill;
  return typeof skill?.revision === 'number' ? skill : null;
}
