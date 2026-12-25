// Слова поиска (карточка 5.6; Н.12; договор #268 7947819782, п. 3). Одно правило для названия, текста файла и запроса.
// Английское слово сводится словарём english из PostgreSQL; кириллическое от 5 букв ищется по началу: украинского
// словаря в PostgreSQL нет. Личное база не видит, поэтому его то же правило проверяет здесь, в памяти.

/** Знаки, которые делят слова: иначе разбор PostgreSQL считает «invoice-2024.pdf» одним словом. */
const SEPARATORS = '._-/\\:;,@&=?#+()[]{}<>"|~*!%$^`';
/** Апострофы внутри слова убираются: «м'ята» и «м’ята» — одно слово. */
const APOSTROPHES = "'’ʼ‘";

/** Предел запроса: знаков и слов. */
export const QUERY_LIMITS = { chars: 200, words: 10 } as const;

const literal = (s: string): string => `'${s.replaceAll("'", "''")}'`;

/** Выражение SQL: слова текста expr. Его же повторяет индекс thing_title_words_idx (миграция base_search). */
export function searchWords(expr: string): string {
  return `to_tsvector('english', translate(normalize(${expr}, NFC), ${literal(SEPARATORS + APOSTROPHES)}, ${literal(' '.repeat(SEPARATORS.length))}))`;
}

const SEPARATOR = new Set(SEPARATORS);
const APOSTROPHE = new Set(APOSTROPHES);

const SEPARATORS_RE = /[._\-/\\:;,@&=?#+()[\]{}<>"|~*!%$^`]/g;
const APOSTROPHES_RE = /['’ʼ‘]/g;
const flat = (text: string): string => text.toLowerCase().replace(SEPARATORS_RE, ' ').replace(APOSTROPHES_RE, '');

/** То же с местами: at[i] — место i-го знака в исходном тексте. */
function placed(text: string): { line: string; at: number[] } {
  let line = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i] as string;
    if (APOSTROPHE.has(c)) continue;
    const low = SEPARATOR.has(c) ? ' ' : c.toLowerCase();
    line += low.length === 1 ? low : c;
    at.push(i);
  }
  return { line, at };
}

export interface QueryWord {
  readonly word: string;
  /** english — основу находит словарь PostgreSQL; prefix — по началу; exact — целиком. */
  readonly rule: 'english' | 'prefix' | 'exact';
  /** Начало слова для rule = prefix. */
  readonly start: string;
}

const STEM_MIN = 5;
const STEM_TAIL = 3;

/** Слова запроса; ни одного — пустой список (искать остаётся по части названия). */
export function queryWords(query: string): QueryWord[] {
  const words = [...new Set(flat(query.normalize('NFC')).split(/[^\p{L}\p{M}\p{N}]+/u).filter((w) => w !== ''))];
  return words.map((word) => {
    if (/^\p{Script=Latin}+$/u.test(word)) return { word, rule: 'english', start: word };
    if (/^\p{Script=Cyrillic}+$/u.test(word) && word.length >= STEM_MIN) {
      return { word, rule: 'prefix', start: word.slice(0, Math.max(STEM_MIN, word.length - STEM_TAIL)) };
    }
    return { word, rule: 'exact', start: word };
  });
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface TextMatcher {
  /** Искать нечего: слов нет или все служебные. */
  readonly empty: boolean;
  all(text: string): boolean;
  first(text: string): number;
}

/**
 * Поиск слов в тексте в памяти: для личного и для отрывка. stems — основы английских слов из словаря PostgreSQL
 * (пустая — служебное слово, его не ищем). Основа ищется как начало слова, поэтому находит чуть шире словаря.
 */
export function textMatcher(words: readonly QueryWord[], stems: ReadonlyMap<string, string>): TextMatcher {
  const patterns: RegExp[] = [];
  for (const w of words) {
    let start = w.start;
    if (w.rule === 'english') {
      start = stems.get(w.word) ?? w.word;
      // «company» словарь сводит к «compani»: в самом слове такого начала нет.
      if (start.endsWith('i') && !w.word.startsWith(start)) start = start.slice(0, -1);
      if (start === '') continue;
    }
    patterns.push(new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escape(start)}${w.rule === 'exact' ? '(?![\\p{L}\\p{M}\\p{N}])' : ''}`, 'u'));
  }
  return {
    empty: patterns.length === 0,
    all(text) {
      if (patterns.length === 0) return false;
      const line = flat(text);
      return patterns.every((p) => p.test(line));
    },
    first(text) {
      const { line, at } = placed(text);
      let best = -1;
      for (const p of patterns) {
        const m = p.exec(line);
        if (m && (best < 0 || m.index < best)) best = m.index;
      }
      return best < 0 ? -1 : (at[best] ?? -1);
    },
  };
}

const SNIPPET = 200;

/** До 200 знаков вокруг места at, одной строкой, без разрыва слов на краях. */
export function snippetAt(text: string, at: number): string {
  const gap = text.indexOf(' ', Math.max(0, at - 60));
  const from = at <= 60 ? 0 : gap < 0 || gap >= at ? at : gap + 1;
  const part = text
    .slice(from, from + SNIPPET * 3)
    // eslint-disable-next-line no-control-regex -- управляющие знаки из текста файла в ответ не идут
    .replace(/[\s\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  const head = from > 0 ? '…' : '';
  if (head.length + part.length <= SNIPPET) return head + part;
  const cut = part.slice(0, SNIPPET - 1 - head.length);
  const space = cut.lastIndexOf(' ');
  return `${head}${(space > SNIPPET / 2 ? cut.slice(0, space) : cut).trimEnd()}…`.toWellFormed();
}
