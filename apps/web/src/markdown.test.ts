// Разметка ответа модели (карточка 3.5): разбор узкого markdown и вывод только элементами React.
// Ответ модели — недоверенные данные: HTML и скрипт из него не исполняются, ссылки только http(s), картинки не грузятся.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { parseBlocks, safeHref } from '@system/markup';
import { Markdown } from './markdown';

const html = (text: string): string => renderToStaticMarkup(createElement(Markdown, { text }));

describe('разметка ответа: блоки', () => {
  it('абзацы, заголовки, списки, цитата, код, таблица, черта', () => {
    const blocks = parseBlocks(
      [
        '# Итог',
        '',
        'Первый абзац',
        'вторая строка.',
        '',
        '- раз',
        '- два',
        '',
        '3. три',
        '4. четыре',
        '',
        '> цитата',
        '',
        '```ts',
        'const a = 1;',
        '```',
        '',
        '| Имя | Число |',
        '|:----|-----:|',
        '| а | 1 |',
        '| б \\| в | 2 |',
        '',
        '---',
      ].join('\n'),
    );
    expect(blocks.map((b) => b.type)).toEqual(['h', 'p', 'ul', 'ol', 'quote', 'code', 'table', 'hr']);
    expect(blocks[3]).toEqual({ type: 'ol', start: 3, items: ['три', 'четыре'] });
    expect(blocks[5]).toEqual({ type: 'code', lang: 'ts', text: 'const a = 1;' });
    expect(blocks[6]).toEqual({ type: 'table', head: ['Имя', 'Число'], align: ['left', 'right'], rows: [['а', '1'], ['б | в', '2']] });
  });

  it('незакрытый блок кода (ответ ещё идёт) — код до конца текста', () => {
    expect(parseBlocks('Смотри:\n```\nline 1\nline 2')).toEqual([
      { type: 'p', text: 'Смотри:' },
      { type: 'code', lang: '', text: 'line 1\nline 2' },
    ]);
  });

  it('выделение, код в строке и ссылки', () => {
    expect(html('**жирно** и *курсив*, `x < y`, [сайт](https://example.com/a?b=1)')).toBe(
      '<p><strong>жирно</strong> и <em>курсив</em>, <code>x &lt; y</code>, <a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer">сайт</a></p>',
    );
  });

  it('обычный текст без разметки — как есть', () => {
    expect(html('Ответ заглушки: привет 2*3=6 и snake_case_name')).toBe('<p>Ответ заглушки: привет 2*3=6 и snake_case_name</p>');
  });
});

describe('разметка ответа: недоверенные данные', () => {
  it('сырой HTML и скрипт — только текст', () => {
    const out = html('<script>alert(1)</script>\n\n<img src=x onerror="alert(2)">\n\n<b>жирно?</b>');
    expect(out).not.toMatch(/<script|<img|<b>|<[a-z]+[^>]*\sonerror=/);
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(out).toContain('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;');
  });

  it('ссылки только http(s): javascript:, data:, относительные — текстом', () => {
    expect(safeHref('https://example.com')).toBe('https://example.com/');
    expect(safeHref('http://10.0.0.5/x')).toBe('http://10.0.0.5/x');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>', '/cabinet', 'vbscript:x', 'file:///etc/passwd']) {
      expect(safeHref(bad), bad).toBeNull();
    }
    const out = html('[нажми](javascript:alert(1)) и [файл](data:text/html,x)');
    expect(out).not.toContain('href');
    expect(out).toContain('нажми');
  });

  it('картинка не грузится: видна только подпись', () => {
    const out = html('![схема](https://example.com/track.png)');
    expect(out).not.toMatch(/<img|href|track\.png/);
    expect(out).toBe('<p>схема</p>');
  });

  it('язык блока кода не попадает в атрибуты как разметка', () => {
    const out = html('```"><script>x</script>\ncode\n```');
    expect(out).not.toContain('<script');
  });
});
