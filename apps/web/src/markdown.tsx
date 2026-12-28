// Разметка ответа модели (карточка 3.5, договор #187 7905121806, решение тимлида 7905133988).
// Ответ модели — недоверенные данные. Здесь узкий разбор markdown (абзацы, заголовки, списки, цитаты, код, таблицы,
// выделение, ссылки) в дерево элементов React: ни innerHTML, ни dangerouslySetInnerHTML. Сырой HTML из ответа
// остаётся текстом (React экранирует строки), ссылки — только http(s) с rel="noopener noreferrer", картинки
// не загружаются: ![подпись](адрес) показывается подписью. Без зависимостей.
// Разбор общий с сервером, в packages/markup (6.49): здесь только элементы React.
import { parseBlocks, parseInline, type Block, type Inline } from '@system/markup';
import { Fragment, type ReactNode } from 'react';

const renderInline = (text: string, key: string): ReactNode[] => renderParts(parseInline(text), key);

function renderParts(parts: readonly Inline[], key: string): ReactNode[] {
  let n = 0;
  return parts.map((p) => {
    if (p.type === 'text') return p.text;
    const k = `${key}.${n++}`;
    switch (p.type) {
      case 'code':
        return <code key={k}>{p.text}</code>;
      case 'link':
        // Картинка не грузится: видна только её подпись.
        return p.href !== null ? (
          <a key={k} href={p.href} target="_blank" rel="noopener noreferrer">
            {renderParts(p.parts, k)}
          </a>
        ) : (
          <Fragment key={k}>{renderParts(p.parts, k)}</Fragment>
        );
      case 'strong':
        return <strong key={k}>{renderParts(p.parts, k)}</strong>;
      case 'em':
        return <em key={k}>{renderParts(p.parts, k)}</em>;
      case 'br':
        return <br key={k} />;
    }
  });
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
