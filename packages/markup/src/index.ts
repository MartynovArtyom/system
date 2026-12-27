// Разбор разметки ответа модели (карточки 3.5 и 6.49, договор #322 7982498273, раздел 5, п. 5). Один на экран и сервер: что человек видит
// таблицей, то таблица и для проверки признаков (Т07.21). Ответ модели — недоверенные данные, и на сервере разбор идёт в общем потоке:
// время растёт вместе с длиной текста, а не с её квадратом, поэтому поиск пары к знаку — с памятью, а не регулярным выражением.

export type Block =
  | { type: 'p'; text: string }
  | { type: 'h'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'ul' | 'ol'; start: number; items: string[] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'table'; head: string[]; align: ('left' | 'center' | 'right' | null)[]; rows: string[][] }
  | { type: 'hr' };

/** Глубже цитаты не вкладываются: знаки «>» остаются текстом. Иначе строка из тысяч «>» исчерпала бы стек. */
export const QUOTE_DEPTH = 50;

const HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const UL = /^ {0,3}[-*+]\s+(?!\s)(.*)$/;
const OL = /^ {0,3}(\d{1,9})[.)]\s+(?!\s)(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;

function fenceOf(line: string): { mark: string; lang: string } | null {
  const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (mark === null) return null;
  const rest = line.slice(mark[0].length);
  return rest.includes('`') ? null : { mark: mark[1] as string, lang: /^\S*/.exec(rest.trimStart())?.[0] ?? '' };
}

function headingOf(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const mark = /^ {0,3}(#{1,6})(?=\s)/.exec(line);
  if (mark === null) return null;
  let text = line.slice(mark[0].length).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end--;
  text = text.slice(0, end).trimEnd();
  return /[\u2028\u2029]/.test(text) ? null : { level: (mark[1] as string).length as 1 | 2 | 3 | 4 | 5 | 6, text };
}

function isTableRule(line: string): boolean {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').every((c) => /^:?-+:?$/.test(c.trim()));
}

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string;
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|') {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const startsBlock = (line: string): boolean => fenceOf(line) !== null || headingOf(line) !== null || HR.test(line) || UL.test(line) || OL.test(line) || QUOTE.test(line);

/** Строки → блоки. Незакрытый блок кода (ответ ещё идёт) — код до конца текста. */
export function parseBlocks(src: string): Block[] {
  return blocksOf(src, 0);
}

function blocksOf(src: string, depth: number): Block[] {
  if (depth > QUOTE_DEPTH) return [{ type: 'p', text: src }];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === '') {
      i++;
      continue;
    }
    const fence = fenceOf(line);
    if (fence) {
      const close = new RegExp(`^ {0,3}\\${fence.mark[0] as string}{${fence.mark.length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i] as string)) body.push(lines[i++] as string);
      i++;
      blocks.push({ type: 'code', lang: fence.lang, text: body.join('\n') });
      continue;
    }
    const h = headingOf(line);
    if (h) {
      blocks.push({ type: 'h', ...h });
      i++;
      continue;
    }
    if (HR.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string)) body.push((QUOTE.exec(lines[i++] as string) as RegExpExecArray)[1] ?? '');
      blocks.push({ type: 'quote', blocks: blocksOf(body.join('\n'), depth + 1) });
      continue;
    }
    const ul = UL.exec(line);
    const ol = ul ? null : OL.exec(line);
    if (ul || ol) {
      const re = ul ? UL : OL;
      const items: string[] = [];
      const start = ol ? Number(ol[1]) : 1;
      while (i < lines.length) {
        const cur = lines[i] as string;
        const m = re.exec(cur);
        if (m) {
          items.push((ul ? m[1] : m[2]) ?? '');
          i++;
        } else if (cur.trim() !== '' && /^\s{2,}\S/.test(cur) && items.length > 0) {
          // Продолжение пункта с отступом.
          items[items.length - 1] += ` ${cur.trim()}`;
          i++;
        } else break;
      }
      blocks.push({ type: ul ? 'ul' : 'ol', start, items });
      continue;
    }
    const next = lines[i + 1];
    if (line.includes('|') && next !== undefined && isTableRule(next)) {
      const head = cells(line);
      const align = cells(next).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] as string).includes('|') && (lines[i] as string).trim() !== '') rows.push(cells(lines[i++] as string));
      blocks.push({ type: 'table', head, align, rows });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && (lines[i] as string).trim() !== '' && (para.length === 0 || !startsBlock(lines[i] as string))) para.push(lines[i++] as string);
    blocks.push({ type: 'p', text: para.join('\n') });
  }
  return blocks;
}

/** Ссылка только http(s); иначе (javascript:, data:, относительная) — просто текст. */
export function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Часть строки. href: null — картинка или ссылка не http(s): видна только подпись. */
export type Inline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string | null; parts: Inline[] }
  | { type: 'strong' | 'em'; parts: Inline[] }
  | { type: 'br' };

/** Ближайшее место не раньше from, где test верен; нет — Infinity. Спрашивают по возрастанию from: строка проходится один раз. */
function seeker(s: string, test: (i: number) => boolean): (from: number) => number {
  let asked = 0;
  let found = -1;
  return (from) => {
    if (from < asked || found < from) {
      asked = from;
      found = from;
      while (found < s.length && !test(found)) found++;
      if (found >= s.length) found = Infinity;
    }
    return found;
  };
}

/** Строка → части: код, ссылки, жирный, курсив, переносы строк. Всё прочее — текст как есть. */
export function parseInline(s: string): Inline[] {
  const space = (i: number): boolean => /\s/.test(s[i] as string);
  const solid = (i: number): boolean => i < s.length && !space(i);
  const isTick = (i: number): boolean => s[i] === '`';

  // Код: закрывает ближайший ряд апострофов ровно той же длины.
  const tickRuns = new Map<number, number[]>();
  for (let i = s.indexOf('`'); i !== -1; ) {
    let end = i;
    while (isTick(end)) end++;
    const list = tickRuns.get(end - i);
    if (list) list.push(i);
    else tickRuns.set(end - i, [i]);
    i = s.indexOf('`', end);
  }
  const taken = new Map<number, number>();
  const closingRun = (length: number, from: number): number | undefined => {
    const list = tickRuns.get(length);
    if (!list) return undefined;
    let k = taken.get(length) ?? 0;
    while (k < list.length && (list[k] as number) < from) k++;
    taken.set(length, k);
    return list[k];
  };

  const labelEnd = seeker(s, (i) => s[i] === ']' || s[i] === '\n');
  const addressEnd = seeker(s, (i) => s[i] === ')' || space(i));
  const spaceEnd = seeker(s, (i) => !space(i));
  const quoteEnd = seeker(s, (i) => s[i] === '"');
  /** [подпись](адрес "название"); at — место скобки. */
  const linkAt = (at: number): { label: string; address: string; end: number } | null => {
    const close = labelEnd(at + 1);
    if (s[close] !== ']' || s[close + 1] !== '(') return null;
    const stop = addressEnd(close + 2);
    let end = stop;
    if (s[stop] !== ')') {
      const open = stop < s.length ? spaceEnd(stop) : Infinity;
      if (s[open] !== '"') return null;
      end = quoteEnd(open + 1) + 1;
      if (s[end] !== ')') return null;
    }
    return { label: s.slice(at + 1, close), address: s.slice(close + 2, stop), end: end + 1 };
  };

  const closers = new Map<string, (from: number) => number>();
  /** Выделение знаком mark с места at: сразу за открывающим и перед закрывающим — не пробел. */
  const markedAt = (mark: string, at: number): { inner: string; end: number } | null => {
    if (!s.startsWith(mark, at) || !solid(at + mark.length)) return null;
    let next = closers.get(mark);
    if (!next) {
      next = seeker(s, (i) => s.startsWith(mark, i) && i > 0 && !space(i - 1) && (mark.length === 2 || !/\w/.test(s[i + 1] ?? '')));
      closers.set(mark, next);
    }
    const close = next(at + mark.length + 1);
    return close === Infinity ? null : { inner: s.slice(at + mark.length, close), end: close + mark.length };
  };

  const out: Inline[] = [];
  let from = 0;
  let i = 0;
  const put = (part: Inline, end: number): void => {
    if (i > from) out.push({ type: 'text', text: s.slice(from, i) });
    out.push(part);
    from = i = end;
  };
  while (i < s.length) {
    const ch = s[i] as string;
    if (ch === '`') {
      let end = i;
      while (isTick(end)) end++;
      let length = end - i;
      let close: number | undefined;
      while (length > 0 && (close = closingRun(length, end)) === undefined) length--;
      if (close === undefined) i = end;
      else put({ type: 'code', text: s.slice(i + length, close) }, close + length);
    } else if (ch === '[' || (ch === '!' && s[i + 1] === '[')) {
      const link = linkAt(ch === '!' ? i + 1 : i);
      if (link) put({ type: 'link', href: ch === '!' ? null : safeHref(link.address), parts: parseInline(link.label) }, link.end);
      else i++;
    } else if (ch === '*' || ch === '_') {
      const strong = markedAt(ch + ch, i);
      const em = strong ? null : markedAt(ch, i);
      if (strong) put({ type: 'strong', parts: parseInline(strong.inner) }, strong.end);
      else if (em) put({ type: 'em', parts: parseInline(em.inner) }, em.end);
      else i++;
    } else if (ch === '\n') put({ type: 'br' }, i + 1);
    else i++;
  }
  if (from < s.length) out.push({ type: 'text', text: s.slice(from) });
  return out;
}

/** Строка, как её видит человек: без знаков разметки и адресов ссылок. */
export function plainText(s: string): string {
  const flat = (parts: readonly Inline[]): string => parts.map((p) => (p.type === 'br' ? '\n' : p.type === 'text' || p.type === 'code' ? p.text : flat(p.parts))).join('');
  return flat(parseInline(s));
}

/** Все блоки по порядку вместе с теми, что внутри цитат. */
export function flatBlocks(blocks: readonly Block[]): Exclude<Block, { type: 'quote' }>[] {
  return blocks.flatMap((b) => (b.type === 'quote' ? flatBlocks(b.blocks) : [b]));
}

/** Видимый текст блока по кускам: абзац, пункт, ячейка. Ячейки шире шапки таблицы экран не рисует. */
export function visibleTexts(b: Exclude<Block, { type: 'quote' }>): string[] {
  switch (b.type) {
    case 'p':
    case 'h':
      return [plainText(b.text)];
    case 'code':
      return [b.text];
    case 'ul':
    case 'ol':
      return b.items.map(plainText);
    case 'table':
      return [b.head, ...b.rows.map((r) => r.slice(0, b.head.length))].flat().map(plainText);
    case 'hr':
      return [];
  }
}
