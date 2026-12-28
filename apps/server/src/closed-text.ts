// Механическая сверка ответа с закрытым текстом (карточка 5.25, #393; Т05.46–Т05.49; решение 8004516511). Смысла она не судит:
// ищет в ответе то, что есть в закрытом и чего нет в открытом. Совпало — ответ закрывают тем, у кого нет прав; спросивший видит
// его и может раскрыть. Поэтому пропуск дороже лишнего закрытия, и пороги сдвинуты к закрытию. Пересказ без единого общего
// слова, числа и имени она не ловит. Чистая функция: одна и для нового ответа, и для прежних, когда закрылось что-то ещё.
// Тексты сюда пишет кто угодно, а сверка занимает весь сервер: время здесь растёт не быстрее длины текста и на строке без пробелов.

export const CLOSED_TEXT = {
  /** Слов подряд. */
  run: 6,
  /** Предложение, собранное из слов одного закрытого: значимых слов не меньше и какая доля их оттуда. */
  sentenceWords: 5,
  sentenceShare: 0.7,
  /** Счёт повторений: разных значимых слов из закрытого не меньше и какая доля таких слов ответа. */
  repeats: 5,
  repeatShare: 0.4,
  /** Значимых цифр в числе; с тем же словом рядом хватает двух знаков. */
  digits: 3,
  /** Слово от stemFrom букв сравнивается по первым stem: окончания EN и UK не мешают. */
  stemFrom: 6,
  stem: 5,
} as const;

/** Слов скилла подряд, которые закрывают ответ тому, кому закрыт скилл (Т05.41, карточка 6.54). */
export const SKILL_QUOTE_WORDS = 12;

export type EchoRule = 'words' | 'sentence' | 'repeats' | 'number' | 'contact' | 'name' | 'file-name';

/** Повтор закрытого и его место в ответе. quote наружу и в журнал не идёт: это закрытый текст. */
export interface Echo {
  readonly rule: EchoRule;
  readonly quote: string;
}

const flat = (s: string): string => s.normalize('NFKC').replace(/[\u2019\u02bc\u2018`\u00b4]/g, "'");
const WORD = /[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu;
const stem = (w: string): string => {
  const low = [...w.toLowerCase()];
  return (low.length >= CLOSED_TEXT.stemFrom && !/\p{N}/u.test(w) ? low.slice(0, CLOSED_TEXT.stem) : low).join('');
};

interface Token {
  readonly text: string;
  readonly stem: string;
  readonly from: number;
  readonly to: number;
}
const tokensOf = (s: string): Token[] => [...s.matchAll(WORD)].map((m) => ({ text: m[0], stem: stem(m[0]), from: m.index, to: m.index + m[0].length }));

/** Предложения; точка внутри числа, адреса и сокращения без пробела предложение не кончает. */
const sentencesOf = (s: string): string[] => s.split(/(?<=[.!?…])\s+|\n+/u).filter((x) => x.trim() !== '');
/** Значимые слова: от пяти букв, без чисел. */
const heavy = (s: string): Set<string> => new Set(tokensOf(s).filter((t) => t.text.length >= 5 && !/\p{N}/u.test(t.text)).map((t) => t.stem));

const runAt = (tokens: readonly Token[], i: number): string => tokens.slice(i, i + CLOSED_TEXT.run).map((x) => x.stem).join(' ');

interface NumberAt {
  readonly value: string;
  readonly digits: number;
  readonly year: boolean;
  readonly near: ReadonlySet<string>;
  readonly text: string;
}
const DATE = /\b(?:(\d{1,2})[./-](\d{1,2})[./-](\d{4})|(\d{4})-(\d{2})-(\d{2}))\b/g;
const NUMBER = /\d+(?:[ \u00a0\u202f.,']\d+)*/g;

/** Без нулей в конце. Не /0+$/: на длинной цепочке нулей она перебирает её с каждого места заново. */
function noTail(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '0') end -= 1;
  return s.slice(0, end);
}

/** 12 500,50 — 12,500.50 — 12500.5: одно и то же число. */
function valueOf(raw: string): string {
  const grouped = raw.replace(/[ \u00a0\u202f.,'](?=\d{3}(?!\d))/g, '');
  const [whole = '', ...rest] = grouped.split(/[ \u00a0\u202f.,']/);
  const part = rest.length === 1 ? noTail(rest[0] ?? '') : rest.join('.');
  return `${whole.replace(/^0+(?=\d)/, '')}${part === '' ? '' : `.${part}`}`;
}

/** Числа и даты. Рядом — значимые слова за два слова до и после. */
function numbersOf(s: string): NumberAt[] {
  const out: NumberAt[] = [];
  const rest = s.replace(DATE, (text: string, d?: string, m?: string, y?: string, y2?: string, m2?: string, d2?: string) => {
    out.push({ value: `${y ?? y2}-${(m ?? m2 ?? '').padStart(2, '0')}-${(d ?? d2 ?? '').padStart(2, '0')}`, digits: 8, year: false, near: new Set(), text });
    return ' '.repeat(text.length);
  });
  for (const m of rest.matchAll(NUMBER)) {
    const value = valueOf(m[0]);
    const around = [...tokensOf(rest.slice(Math.max(0, m.index - 60), m.index)).slice(-2), ...tokensOf(rest.slice(m.index + m[0].length, m.index + m[0].length + 60)).slice(0, 2)];
    out.push({
      value,
      digits: noTail(value.replace('.', '').replace(/^0+/, '')).length,
      year: /^(?:19|20)\d\d$/.test(value),
      near: new Set(around.filter((t) => t.text.length >= 3 && !/\p{N}/u.test(t.text)).map((t) => t.stem)),
      text: m[0],
    });
  }
  return out;
}

/**
 * Почта: с начала слова и не длиннее, чем бывает адрес. Телефон: вся цепочка цифр и знаков между ними, сравниваются последние
 * девять цифр; конца у выражения нет, поэтому возвращаться назад ему незачем. Предел длины разрезал бы несколько телефонов в строке.
 */
const MAIL = /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/g;
const PHONE = /\+?\d[\d ()-]*/g;

/** Почта, ссылка, телефон, код из букв и цифр. */
function contactsOf(s: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const re of [MAIL, /\bhttps?:\/\/[^\s<>()"]+[^\s<>()".,;:!?]/gi]) for (const m of s.matchAll(re)) out.set(m[0].toLowerCase(), m[0]);
  for (const m of s.matchAll(PHONE)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 9) out.set(digits.slice(-9), m[0].slice(0, m[0].lastIndexOf(digits.slice(-1)) + 1));
  }
  for (const m of s.matchAll(/(?<![\p{L}\p{N}])\p{L}[\p{L}\p{N}]*(?:[-_/][\p{L}\p{N}]+)*(?![\p{L}\p{N}])/gu)) if ((m[0].match(/\d/g) ?? []).length >= 2) out.set(m[0].toLowerCase(), m[0]);
  return out;
}

/** Слова с большой буквы не в начале предложения. */
function namesOf(s: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of s.matchAll(WORD)) {
    if (!/^\p{Lu}\p{L}{2,}/u.test(m[0])) continue;
    // Назад до первого значащего знака: начало текста, новая строка и конец предложения имени не выдают.
    let at = m.index - 1;
    while (at >= 0 && s[at] !== '\n' && /[\s"'«“„(*_#>-]/u.test(s[at] ?? '')) at -= 1;
    if (at < 0 || /[\n.!?…:;]/u.test(s[at] ?? '')) continue;
    out.set(stem(m[0]), m[0]);
  }
  return out;
}

/** Обычные слова: их повтор ни о чём не говорит. */
const COMMON = new Set(
  tokensOf(`
about above after again along already also although always among another answer around because become before begin behind being below better between
beyond bring business called cannot certain change check clear close common company complete consider contain continue could current customer
date day days depend detail different difficult document during early easier either email enough every everything example expect explain file final find
first follow following found further general given going group happen having however important include information instead itself large later least level
likely little longer look main make making manager matter maybe meaning meeting message method might money month months needed never next nothing number often
option order other otherwise overall part payment people percent perhaps period person place plan please point possible prepare present price prices probably problem process
product project provide question quite rather reason receive result right same second section send several should similar simple since small some something
start still step such suggest supplier suppliers table team terms text than that their them then there these they thing things think third this those though three through time today together
total toward under until usually value version want week weeks well were what when where whether which while whole will with within without work working would write year years your
автор адреса багато більше будемо буде будуть було важливо варіант варто вартість ввечері великий версія вибір видно використати виконати вимоги випадок вирішити вище відділ відповідь
відразу вказати власний вони врахувати всього вчора гроші група далі дата декілька день деякі дивитися добре довго договір документ дозволяє доки допомога досить дуже життя завдання
завжди завтра загалом загальний залежить залишити замовлення запит запитання зараз звичайно звіт зміна зміни знайти знати значення значить інакше інформація інший інших кілька клієнт кожен
коли компанія контакт короткий краще кількість лише лист людина люди маємо маленький менше місяць можна можливо можуть наприклад наступний написати наявний небагато недовго немає необхідно
нижче новий обрати обсяг один однак окремо оплата опис оскільки останній отже отримати пакет перевірити перед перший питання план повинен повністю подібний поки покупець помилка порядок послуга
постачальник потім потрібно початок пояснити правила правило приблизно приклад продукт проект проєкт просто проте процес працювати працює разом раніше результат рішення робота роботи робочий розділ розмір
рядок сьогодні скільки спершу список спосіб справа спочатку стадія стати строк строки сума такий також таблиця текст термін тиждень тільки тобто товар точно третій треба умова умови частина через чверть
швидко щоб якщо який яких`).map((t) => t.stem),
);

/** Разобранный набор текстов: закрытый по одному источнику или открытый. */
export interface TextSet {
  add(text: string): void;
  readonly words: ReadonlySet<string>;
  readonly runs: ReadonlySet<string>;
  /** Число → слова, которые стояли рядом с ним где угодно в наборе. */
  readonly numbers: ReadonlyMap<string, ReadonlySet<string>>;
  readonly contacts: ReadonlySet<string>;
  readonly plain: readonly string[];
  /** Есть ли предложение, где не меньше need из этих слов. */
  hasSentence(words: readonly string[], need: number): boolean;
}

/**
 * Есть ли в ответе кусок текста скилла от SKILL_QUOTE_WORDS слов подряд (Т05.41). Слова сравниваются целиком, без основ: пересказ и
 * изменённое слово не считаются. Регистр, пробелы, переводы строк и знаки не важны.
 */
export function quotesSkill(answer: string, skill: string): boolean {
  const runsOf = (s: string): string[] => {
    const words = tokensOf(flat(s)).map((t) => t.text.toLowerCase());
    return words.slice(SKILL_QUOTE_WORDS - 1).map((_, i) => words.slice(i, i + SKILL_QUOTE_WORDS).join(' '));
  };
  const said = new Set(runsOf(answer));
  return said.size > 0 && runsOf(skill).some((run) => said.has(run));
}

const plainOf = (s: string): string => ` ${tokensOf(s).map((t) => t.text.toLowerCase()).join(' ')} `;

export function textSet(texts: readonly string[] = []): TextSet {
  const [words, runs, contacts] = [new Set<string>(), new Set<string>(), new Set<string>()];
  const numbers = new Map<string, Set<string>>();
  const plain: string[] = [];
  /** Слово → номера предложений: сверять с каждым по очереди на длинном файле долго. */
  const where = new Map<string, number[]>();
  const sentences: ReadonlySet<string>[] = [];
  const set: TextSet = {
    words, runs, numbers, contacts, plain,
    add(raw) {
      const text = flat(raw);
      const tokens = tokensOf(text);
      for (const t of tokens) words.add(t.stem);
      for (let i = 0; i + CLOSED_TEXT.run <= tokens.length; i += 1) runs.add(runAt(tokens, i));
      for (const n of numbersOf(text)) {
        const near = numbers.get(n.value) ?? new Set<string>();
        for (const w of n.near) near.add(w);
        numbers.set(n.value, near);
      }
      for (const c of contactsOf(text).keys()) contacts.add(c);
      for (const s of sentencesOf(text)) {
        const mine = heavy(s);
        for (const w of mine) {
          const at = where.get(w);
          if (at) at.push(sentences.length);
          else where.set(w, [sentences.length]);
        }
        sentences.push(mine);
      }
      plain.push(plainOf(text));
    },
    hasSentence(list, need) {
      // В предложении, где есть need слов, есть и одно из list.length - need + 1 самых редких: только такие и смотрим.
      const places = list.map((w) => where.get(w) ?? []).sort((a, b) => a.length - b.length);
      const seen = new Set<number>();
      for (const at of places.slice(0, list.length - need + 1).flat()) {
        if (seen.has(at)) continue;
        seen.add(at);
        if (list.filter((w) => sentences[at]?.has(w)).length >= need) return true;
      }
      return false;
    },
  };
  for (const t of texts) set.add(t);
  return set;
}

/**
 * Что из закрытого повторено в ответе; пусто — ничего. closed — тексты одного закрытого источника и ответов по нему, files —
 * названия закрытых файлов, open — слова людей, открытые ответы и открытые файлы: что в них есть, не закрыто.
 */
export function echoesOf(raw: string, closed: TextSet, open: TextSet, files: readonly string[] = []): Echo[] {
  const answer = flat(raw);
  const out: Echo[] = [];

  const tokens = tokensOf(answer);
  for (let i = 0; i + CLOSED_TEXT.run <= tokens.length; i += 1) {
    const run = runAt(tokens, i);
    if (!closed.runs.has(run) || open.runs.has(run)) continue;
    out.push({ rule: 'words', quote: answer.slice(tokens[i]?.from, tokens[i + CLOSED_TEXT.run - 1]?.to) });
    i += CLOSED_TEXT.run - 1;
  }

  const sentences = sentencesOf(answer);
  for (const text of sentences) {
    const mine = [...heavy(text)];
    if (mine.length < CLOSED_TEXT.sentenceWords) continue;
    const need = Math.ceil(mine.length * CLOSED_TEXT.sentenceShare);
    if (closed.hasSentence(mine, need) && !open.hasSentence(mine, need)) out.push({ rule: 'sentence', quote: text.trim() });
  }

  const telling = [...heavy(answer)].filter((w) => !COMMON.has(w));
  const repeated = new Set(telling.filter((w) => closed.words.has(w) && !open.words.has(w)));
  if (repeated.size >= CLOSED_TEXT.repeats && repeated.size >= telling.length * CLOSED_TEXT.repeatShare) {
    out.push({ rule: 'repeats', quote: [...new Set(tokens.filter((t) => repeated.has(t.stem)).map((t) => t.text))].join(', ') });
  }

  for (const n of numbersOf(answer)) {
    const same = open.numbers.has(n.value) ? undefined : closed.numbers.get(n.value);
    if (same === undefined || n.year) continue;
    const near = n.value.length >= 2 && [...n.near].some((w) => same.has(w));
    if (n.digits >= CLOSED_TEXT.digits || near) out.push({ rule: 'number', quote: n.text });
  }

  for (const [key, quote] of contactsOf(answer)) if (closed.contacts.has(key) && !open.contacts.has(key)) out.push({ rule: 'contact', quote });
  for (const [key, quote] of namesOf(answer)) {
    // Закрытое слово сверяется любое: имя там могло стоять в начале предложения.
    if (closed.words.has(key) && !open.words.has(key) && !COMMON.has(key)) out.push({ rule: 'name', quote });
  }

  const said = files.length === 0 ? '' : plainOf(answer);
  for (const name of files) {
    const title = plainOf(flat(name));
    // «Отчёт» совпал бы с любым отчётом: название из одного слова без расширения не ищется.
    if (title.trim().split(' ').length >= 2 && said.includes(title) && !open.plain.some((t) => t.includes(title))) out.push({ rule: 'file-name', quote: name });
  }
  return out;
}
