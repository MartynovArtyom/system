// Проверка ответа по признакам скилла (карточка 6.49; Т07.15, Т07.21). Только чистые функции: что проверяет Система сама, без модели.
// К скиллам пока не подключено: признаки хранит 6.8б, какие скиллы проверять, решает 6.8в. Вида «приложен файл» нет: агент файлов ещё не
// создаёт (Т08.30), такой признак не выполнился бы никогда.
import { countWords } from '@system/db';
import { flatBlocks, parseBlocks, plainText, visibleTexts } from '@system/markup';
import type { FinishedAnswer } from './redo.js';

export type Sign =
  | { readonly kind: 'table' | 'list' }
  /** Раздел с этим заголовком, любого уровня. */
  | { readonly kind: 'heading'; readonly value: string }
  /** Все эти слова, каждое точно в этой форме. */
  | { readonly kind: 'words'; readonly value: readonly string[] }
  /** Длина в словах: не больше, не меньше. */
  | { readonly kind: 'max-words' | 'min-words'; readonly value: number }
  /** Инструмент вызван в этом ответе и выполнен. */
  | { readonly kind: 'tool'; readonly value: string };

/** Невыполненный признак: номер в списке (его и хранит notAccepted) и слова для модели. */
export interface UnmetSign {
  readonly sign: number;
  readonly tell: string;
}

/** Большие и маленькие буквы не различаются; вид апострофа и пробела — тоже: модель ставит их как придётся. */
const plain = (s: string): string => s.normalize('NFC').toLowerCase().replace(/[’ʼ‘`´]/g, "'").replace(/\s+/g, ' ').trim();

const LETTER_BEFORE = /[\p{L}\p{N}\p{M}]'?$/u;
const LETTER_AFTER = /^'?[\p{L}\p{N}\p{M}]/u;

/** Слово стоит в тексте целиком: «договор» есть в «Договор №5» и нет в «договора». Обе строки уже через plain. */
function hasWord(text: string, word: string): boolean {
  if (word === '') return true;
  const opens = /^[\p{L}\p{N}]/u.test(word);
  const closes = /[\p{L}\p{N}\p{M}]$/u.test(word);
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const end = at + word.length;
    // Четырёх знаков хватает на апостроф и букву из двух половин.
    if (!(opens && LETTER_BEFORE.test(text.slice(Math.max(0, at - 4), at))) && !(closes && LETTER_AFTER.test(text.slice(end, end + 4)))) return true;
  }
  return false;
}

/** Какие признаки не выполнены, по порядку списка. Текст — такой, каким его видит человек; таблица внутри блока кода — это код. */
export function unmetSigns({ text, calls }: FinishedAnswer, signs: readonly Sign[]): UnmetSign[] {
  const blocks = flatBlocks(parseBlocks(text));
  const pieces = blocks.flatMap(visibleTexts);
  const words = pieces.reduce((n, s) => n + countWords(s), 0);
  const texts = pieces.map(plain);
  const headings = new Set(blocks.flatMap((b) => (b.type === 'h' ? [plain(plainText(b.text))] : [])));

  const wrong = (sign: Sign): string | null => {
    switch (sign.kind) {
      case 'table':
        return blocks.some((b) => b.type === 'table') ? null : 'The answer must contain a table (a Markdown table, not inside a code block).';
      case 'list':
        return blocks.some((b) => b.type === 'ul' || b.type === 'ol') ? null : 'The answer must contain a list (a Markdown list, not inside a code block).';
      case 'heading':
        return headings.has(plain(sign.value)) ? null : `The answer must contain a section with the Markdown heading ${JSON.stringify(sign.value)}, worded exactly like this.`;
      case 'words': {
        const missing = sign.value.filter((w) => !texts.some((t) => hasWord(t, plain(w))));
        return missing.length === 0 ? null : `The answer must contain these words exactly in this form: ${missing.map((w) => JSON.stringify(w)).join(', ')}.`;
      }
      case 'max-words':
        return words <= sign.value ? null : `The answer must be at most ${sign.value} words long; it has ${words}.`;
      case 'min-words':
        return words >= sign.value ? null : `The answer must be at least ${sign.value} words long; it has ${words}.`;
      case 'tool':
        return calls.some((c) => c.ok && c.name === sign.value) ? null : `The tool ${sign.value} must be called successfully before the answer is given.`;
    }
  };
  return signs.flatMap((s, sign) => {
    const tell = wrong(s);
    return tell === null ? [] : [{ sign, tell }];
  });
}

/** Короче этого ответ с таким признаком не бывает. */
function leastWords(s: Sign): number {
  switch (s.kind) {
    case 'min-words':
      return s.value;
    case 'heading':
      return countWords(s.value);
    case 'words':
      return Math.max(0, ...s.value.map(countWords));
    default:
      return 0;
  }
}

/** Пары признаков, которые вместе не выполнить (Т07.21): предел длины меньше того, что требует другой. Номера — в общем списке. */
export function conflictingSigns(signs: readonly Sign[]): [number, number][] {
  const out: [number, number][] = [];
  signs.forEach((a, i) => {
    signs.forEach((b, j) => {
      if (a.kind === 'max-words' && leastWords(b) > a.value) out.push(i < j ? [i, j] : [j, i]);
    });
  });
  return out.sort(([a, b], [c, d]) => a - c || b - d);
}
