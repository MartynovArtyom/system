// Какие признаки выполнения можно записать у скилла (карточка 6.87; Т07.18, Т07.21; договор #519). Отдельно от проверки ответа
// (signs.ts): здесь нужны все инструменты агента, а инструмент скиллов сам опирается на проверку.
import type { SkillSign } from '@system/db';
import { AGENT_TOOLS } from './agent-tools.js';

/** Пределы исполнителя (договор #519), не строки ТЗ. */
export const SIGN_LIMITS = {
  /** Признаков у одного скилла. */
  count: 10,
  /** Знаков в заголовке раздела. */
  heading: 200,
  /** Слов в одном признаке и знаков в каждом. */
  words: 20,
  word: 100,
  /** Наибольший предел длины ответа, в словах. */
  length: 100_000,
} as const;

/** Строка признака без пробелов по краям; негодная — null. NUL и половину знака из пары jsonb не хранит. */
function signText(v: unknown, max: number): string | null {
  if (typeof v !== 'string' || v.includes('\0') || !v.isWellFormed()) return null;
  const t = v.trim();
  return t === '' || t.length > max ? null : t;
}

function readSign(v: unknown): SkillSign | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const { kind, value, everyAnswer = false, ...extra } = v as Record<string, unknown>;
  if (typeof everyAnswer !== 'boolean' || Object.keys(extra).length > 0) return null;
  switch (kind) {
    case 'table':
    case 'list':
      return value === undefined ? { kind, everyAnswer } : null;
    case 'heading': {
      const text = signText(value, SIGN_LIMITS.heading);
      return text === null ? null : { kind, value: text, everyAnswer };
    }
    case 'words': {
      if (!Array.isArray(value) || value.length === 0 || value.length > SIGN_LIMITS.words) return null;
      const words = value.map((w) => signText(w, SIGN_LIMITS.word));
      return words.every((w) => w !== null) ? { kind, value: words, everyAnswer } : null;
    }
    case 'max-words':
    case 'min-words':
      return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= SIGN_LIMITS.length ? { kind, value, everyAnswer } : null;
    case 'tool':
      return typeof value === 'string' && AGENT_TOOLS.includes(value) ? { kind, value, everyAnswer } : null;
    default:
      return null;
  }
}

/** Признаки из запроса (Т07.18). index — место первого негодного; нет его — негоден сам список. */
export function readSigns(v: unknown): { readonly ok: true; readonly signs: readonly SkillSign[] } | { readonly ok: false; readonly index?: number } {
  if (!Array.isArray(v) || v.length > SIGN_LIMITS.count) return { ok: false };
  const signs: SkillSign[] = [];
  for (const [index, x] of v.entries()) {
    const sign = readSign(x);
    if (sign === null) return { ok: false, index };
    signs.push(sign);
  }
  return { ok: true, signs };
}
