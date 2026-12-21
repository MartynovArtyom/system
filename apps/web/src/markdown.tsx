// Разметка ответа модели (карточка 3.5, договор #187 7905121806, решение тимлида 7905133988).
// Ответ модели — недоверенные данные. Здесь узкий разбор markdown (абзацы, заголовки, списки, цитаты, код, таблицы,
// выделение, ссылки) в дерево элементов React: ни innerHTML, ни dangerouslySetInnerHTML. Сырой HTML из ответа
// остаётся текстом (React экранирует строки), ссылки — только http(s) с rel="noopener noreferrer", картинки
// не загружаются: ![подпись](адрес) показывается подписью. Без зависимостей.
import { Fragment, type ReactNode } from 'react';

export type Block =
  | { type: 'p'; text: string }
  | { type: 'h'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'ul' | 'ol'; start: number; items: string[] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'table'; head: string[]; align: ('left' | 'center' | 'right' | null)[]; rows: string[][] }
  | { type: 'hr' };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const UL = /^ {0,3}[-*+]\s+(.*)$/;
const OL = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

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

const startsBlock = (line: string): boolean => FENCE.test(line) || HEADING.test(line) || HR.test(line) || UL.test(line) || OL.test(line) || QUOTE.test(line);

/** Строки → блоки. Незакрытый блок кода (ответ ещё идёт) — код до конца текста. */
export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === '') {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = (fence[1] as string)[0] as string;
      const len = (fence[1] as string).length;
      const body: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}\\${mark}{${len},}\\s*$`).test(lines[i] as string)) body.push(lines[i++] as string);
      i++;
      blocks.push({ type: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ type: 'h', level: (h[1] as string).length as 1 | 2 | 3 | 4 | 5 | 6, text: h[2] ?? '' });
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
      blocks.push({ type: 'quote', blocks: parseBlocks(body.join('\n')) });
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
    if (line.includes('|') && next !== undefined && TABLE_SEP.test(next) && next.includes('-')) {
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

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|(!?)\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)|(\*\*|__)(?=\S)([\s\S]*?\S)\6|(\*|_)(?=\S)([\s\S]*?\S)\8(?![\w])|(\n)/;

/** Строка → элементы: код, ссылки, жирный, курсив, переносы строк. Всё прочее — текст как есть. */
export function renderInline(text: string, key = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let n = 0;
  while (rest.length > 0) {
    const m = INLINE.exec(rest);
    if (!m) {
      out.push(rest);
      break;
    }
    if (m.index > 0) out.push(rest.slice(0, m.index));
    const k = `${key}.${n++}`;
    if (m[1] !== undefined) out.push(<code key={k}>{m[2]}</code>);
    else if (m[4] !== undefined) {
      const label = m[4];
      const href = m[3] === '!' ? null : safeHref(m[5] ?? '');
      // Картинка не грузится: видна только её подпись.
      if (href) {
        out.push(
          <a key={k} href={href} target="_blank" rel="noopener noreferrer">
            {renderInline(label, k)}
          </a>,
        );
      } else out.push(<Fragment key={k}>{renderInline(label, k)}</Fragment>);
    } else if (m[6] !== undefined) out.push(<strong key={k}>{renderInline(m[7] ?? '', k)}</strong>);
    else if (m[8] !== undefined) out.push(<em key={k}>{renderInline(m[9] ?? '', k)}</em>);
    else out.push(<br key={k} />);
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

function renderBlock(b: Block, k: string): ReactNode {
  switch (b.type) {
    case 'p':
      return <p key={k}>{renderInline(b.text, k)}</p>;
    case 'h': {
      // Заголовки ответа не спорят с заголовками страницы: на уровень ниже h3.
      const Tag = (`h${Math.min(6, b.level + 2)}`) as 'h3' | 'h4' | 'h5' | 'h6';
      return <Tag key={k}>{renderInline(b.text, k)}</Tag>;
    }
    case 'code':
      return (
        <pre key={k} data-lang={b.lang || undefined}>
          <code>{b.text}</code>
        </pre>
      );
    case 'ul':
      return (
        <ul key={k}>
          {b.items.map((x, i) => (
            <li key={i}>{renderInline(x, `${k}.${i}`)}</li>
          ))}
        </ul>
      );
    case 'ol':
      return (
        <ol key={k} start={b.start === 1 ? undefined : b.start}>
          {b.items.map((x, i) => (
            <li key={i}>{renderInline(x, `${k}.${i}`)}</li>
          ))}
        </ol>
      );
    case 'quote':
      return <blockquote key={k}>{b.blocks.map((x, i) => renderBlock(x, `${k}.${i}`))}</blockquote>;
    case 'table':
      return (
        <div key={k} className="md-table">
          <table>
            <thead>
              <tr>
                {b.head.map((c, i) => (
                  <th key={i} style={b.align[i] ? { textAlign: b.align[i] as 'left' | 'center' | 'right' } : undefined}>
                    {renderInline(c, `${k}.h${i}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, ri) => (
                <tr key={ri}>
                  {b.head.map((_, ci) => (
                    <td key={ci} style={b.align[ci] ? { textAlign: b.align[ci] as 'left' | 'center' | 'right' } : undefined}>
                      {renderInline(r[ci] ?? '', `${k}.${ri}.${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'hr':
      return <hr key={k} />;
  }
}

/** Текст ответа модели с разметкой: только элементы React, никакого HTML из текста. */
export function Markdown({ text }: { text: string }): ReactNode {
  return <>{parseBlocks(text).map((b, i) => renderBlock(b, `b${i}`))}</>;
}
