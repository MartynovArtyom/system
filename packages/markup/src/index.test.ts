// Общий разбор разметки (6.49): видимый текст, пары знаков и время на длинном тексте. Вид блоков на экране — apps/web/src/markdown.test.ts.
import { describe, expect, it } from 'vitest';
import { flatBlocks, parseBlocks, parseInline, plainText, QUOTE_DEPTH, visibleTexts, type Block } from './index.js';

const seen = (text: string): string[] => flatBlocks(parseBlocks(text)).flatMap(visibleTexts);

describe('видимый текст', () => {
  it('без знаков разметки и адресов ссылок', () => {
    expect(plainText('**До**говор и *срок*, `x_y`, [сайт](https://example.com/abc "имя"), ![схема](https://example.com/p.png)')).toBe('Договор и срок, x_y, сайт, схема');
    expect(plainText('[нажми](javascript:alert(1))')).toBe('нажми)');
  });

  it('знак без пары остаётся текстом', () => {
    for (const s of ['2 * 3 * 4', '**нет', 'snake_case_name', 'a``b', '[a](b', '[a]', '* a*']) expect(plainText(s), s).toBe(s);
  });

  it('абзац, пункты, ячейки и код; цитата раскрыта; ячейки шире шапки не видны', () => {
    expect(seen('# **А**\n\nб\nв\n\n- г\n- д\n\n> е\n> > ж\n\n|з|и|\n|-|-|\n|к|л|м|\n\n```\nн\n```\n\n---')).toEqual(['А', 'б\nв', 'г', 'д', 'е', 'ж', 'з', 'и', 'к', 'л', 'н']);
  });
});

describe('недоверенный текст не останавливает сервер', () => {
  const N = 100_000;
  const long = (s: string): string => s.repeat(Math.ceil(N / s.length));

  it('знаки без пары и длинные пробелы разбираются за время, близкое к длине', () => {
    const bad = ['*a ', '**a ', '_a*b ', '`a``b', '[a', '[](a', '[](a "', '[]( '].map(long);
    bad.push(`# a${long(' ')}b`, `a|b\n---${long(' ')}x`, `\`\`\`${long('a')}\``, `- ${long(' ')}a\u2028x`);
    const from = performance.now();
    for (const s of bad) {
      parseInline(s);
      parseBlocks(s);
    }
    // Обычно доли секунды; прежний разбор только на одной строке заголовка не закончил бы никогда.
    expect(performance.now() - from).toBeLessThan(10_000);
  });

  it('тысячи знаков цитаты не исчерпывают стек', () => {
    let blocks: Block[] = parseBlocks(long('>'));
    let depth = 0;
    while (blocks[0]?.type === 'quote') {
      blocks = blocks[0].blocks;
      depth++;
    }
    expect(depth).toBe(QUOTE_DEPTH + 1);
    expect(blocks[0]?.type).toBe('p');
  });
});
