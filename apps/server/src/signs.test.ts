// Признаки скилла (6.49; Т07.21): на каждый вид — ответ с ним принят, без него возвращён.
import { describe, expect, it } from 'vitest';
import type { MadeCall } from './redo.js';
import { readSigns, SIGN_LIMITS } from './sign-input.js';
import { conflictingSigns, type Sign, unmetSigns } from './signs.js';

const unmet = (text: string, signs: Sign[], calls: MadeCall[] = []): number[] => unmetSigns({ text, calls }, signs).map((x) => x.sign);
const ok = (text: string, sign: Sign, calls: MadeCall[] = []): boolean => unmet(text, [sign], calls).length === 0;
const TABLE = '| а | б |\n|---|---|\n| 1 | 2 |';
const words = (...value: string[]): Sign => ({ kind: 'words', value });

describe('виды признаков', () => {
  it('таблица: сама и в цитате; в блоке кода и без строки-черты — нет', () => {
    const s: Sign = { kind: 'table' };
    expect(ok(`Вот:\n\n${TABLE}`, s)).toBe(true);
    expect(ok(TABLE.replace(/^/gm, '> '), s)).toBe(true);
    for (const text of ['Таблицы нет', `\`\`\`\n${TABLE}\n\`\`\``, `~~~md\n${TABLE}`, '| а | б |\n| 1 | 2 |', '']) expect(ok(text, s), text).toBe(false);
  });

  it('список: с точками и с номерами; тире в тексте и список в коде — нет', () => {
    const s: Sign = { kind: 'list' };
    expect(ok('- раз', s) && ok('1. раз\n2. два', s)).toBe(true);
    for (const text of ['раз - два', '-раз', '```\n- раз\n```']) expect(ok(text, s), text).toBe(false);
  });

  it('раздел: заголовок целиком, любого уровня, без знаков выделения и разницы букв', () => {
    const s: Sign = { kind: 'heading', value: 'Итоги  месяца' };
    expect(ok('# итоги месяца\nтекст', s) && ok('### **Итоги** месяца ###', s) && ok('> ## Итоги месяца', s)).toBe(true);
    for (const text of ['Итоги месяца', '**Итоги месяца**', '## Итоги месяца: май', '```\n# Итоги месяца\n```']) expect(ok(text, s), text).toBe(false);
  });

  it('слова: все и точно в этой форме; «Договор» да, «договора» нет', () => {
    expect(ok('Договор №5 подписан', words('договор'))).toBe(true);
    expect(ok('Срок **до**говора', words('договор'))).toBe(false);
    expect(ok('**До**говор', words('договор'))).toBe(true);
    expect(unmetSigns({ text: 'Есть договор', calls: [] }, [words('договор', 'срок', 'цена')])[0]?.tell).toContain('"срок", "цена"');
    expect(ok('| договор |\n|---|\n| срок |', words('договор', 'срок'))).toBe(true);
    // Сначала форма, которая не подходит, потом нужная.
    expect(ok('Договора нет, есть договор.', words('договор'))).toBe(true);
  });

  it('слова: апостроф любого вида, фраза через перенос, адрес ссылки не виден, край не из букв', () => {
    expect(ok('Нас п’ять', words("п'ять")) && ok("п'ять", words('пʼять'))).toBe(true);
    expect(ok("п'ять", words('п')) || ok("п'ять", words('ять'))).toBe(false);
    expect(ok('коммерческое\nпредложение', words('коммерческое предложение'))).toBe(true);
    expect(ok('коммерческое\n\nпредложение', words('коммерческое предложение'))).toBe(false);
    expect(ok('[сайт](https://example.com/dogovor)', words('dogovor'))).toBe(false);
    expect(ok('Пишем на C++, доля 50%.', words('c++', '50%'))).toBe(true);
    expect(ok('150%', words('50%'))).toBe(false);
    // «й» из двух знаков — та же буква.
    expect(ok('мои\u0306', words('мой')) && !ok('мои\u0306', words('мои'))).toBe(true);
  });

  it('длина в словах видимого текста: тире, знаки разметки и адреса не считаются', () => {
    const text = '# Итог\n\n- кто-то — [сайт](https://example.com "a b c")\n- 5 %\n\n| а | б |\n|---|---|\n| в | |';
    // Итог, кто-то, сайт, 5, а, б, в.
    expect(ok(text, { kind: 'max-words', value: 7 }) && ok(text, { kind: 'min-words', value: 7 })).toBe(true);
    expect(ok(text, { kind: 'max-words', value: 6 }) || ok(text, { kind: 'min-words', value: 8 })).toBe(false);
    expect(unmetSigns({ text: 'раз два три', calls: [] }, [{ kind: 'max-words', value: 2 }])[0]?.tell).toBe('The answer must be at most 2 words long; it has 3.');
  });

  it('примеры из Т07.21: «Итоги» и «итоги» — да, «Итоги года» — нет; 80 слов и таблица на 40 при пределе 100 — возвращён', () => {
    const s: Sign = { kind: 'heading', value: 'Итоги' };
    expect(['## Итоги', '## итоги', '## Итоги года'].map((text) => ok(text, s))).toEqual([true, true, false]);
    const said = Array.from({ length: 80 }, () => 'слово').join(' ');
    const table = ['| а | б |', '|---|---|', ...Array.from({ length: 19 }, () => '| в | г |')].join('\n');
    const max: Sign = { kind: 'max-words', value: 100 };
    expect([ok(said, max), ok(`${said}\n\n${table}`, max)]).toEqual([true, false]);
  });

  it('инструмент: вызван и выполнен; отказ не в счёт', () => {
    const s: Sign = { kind: 'tool', value: 'read_file' };
    const call = (name: string, done: boolean): MadeCall => ({ name, args: {}, ok: done });
    expect(ok('x', s, [call('read_file', false), call('read_file', true)])).toBe(true);
    expect(ok('read_file', s) || ok('x', s, [call('read_file', false), call('search_file', true)])).toBe(false);
  });

  it('несколько признаков: выполнены должны быть все, номера — места в списке', () => {
    const signs: Sign[] = [{ kind: 'table' }, { kind: 'list' }, words('срок')];
    expect(unmet(`${TABLE}\n\nсрок`, signs)).toEqual([1]);
    expect(unmet('', signs)).toEqual([0, 1, 2]);
    expect(unmet('что угодно', [])).toEqual([]);
  });
});

describe('спорящие признаки', () => {
  it('предел длины меньше того, что требует другой признак', () => {
    const max = (value: number): Sign => ({ kind: 'max-words', value });
    const min = (value: number): Sign => ({ kind: 'min-words', value });
    expect(conflictingSigns([min(1000), { kind: 'table' }, max(500)])).toEqual([[0, 2]]);
    expect(conflictingSigns([max(100), min(100), max(50)])).toEqual([[1, 2]]);
    expect(conflictingSigns([max(2), { kind: 'heading', value: 'Итоги за май' }, words('срок', 'цена'), words('один два три')])).toEqual([[0, 1], [0, 3]]);
    expect(conflictingSigns([max(500), min(100), { kind: 'list' }])).toEqual([]);
  });
});

describe('readSigns: какие признаки можно записать у скилла (6.87; Т07.18, Т07.21)', () => {
  const read = (v: unknown) => readSigns(v);
  const one = (sign: unknown) => {
    const r = read([sign]);
    return r.ok ? r.signs[0] : r;
  };

  it('каждый вид проходит; everyAnswer без значения — false; пробелы по краям убраны', () => {
    const { heading, word, words, length } = SIGN_LIMITS;
    const good = [
      { kind: 'table' },
      { kind: 'list', everyAnswer: true },
      { kind: 'heading', value: 'я'.repeat(heading) },
      { kind: 'words', value: Array.from({ length: words }, () => 'я'.repeat(word)) },
      { kind: 'max-words', value: length },
      { kind: 'min-words', value: 1 },
      { kind: 'tool', value: 'read_file' },
    ];
    expect(read(good)).toEqual({ ok: true, signs: good.map((s) => ({ everyAnswer: false, ...s })) });
    expect(one({ kind: 'words', value: [' акт ', 'договор\t'] })).toEqual({ kind: 'words', value: ['акт', 'договор'], everyAnswer: false });
    expect(read([])).toEqual({ ok: true, signs: [] });
  });

  it('негодный признак — отказ с его местом', () => {
    const bad = { ok: false, index: 0 };
    for (const sign of [
      null, 'table', ['table'], {}, { kind: 'file' }, { kind: 'meaning', value: 'вежливо' }, { kind: 'toString' },
      { kind: 'table', value: 1 }, { kind: 'list', value: null }, { kind: 'table', everyAnswer: 'yes' }, { kind: 'table', everyAnswer: null }, { kind: 'table', title: 'x' },
      { kind: 'heading' }, { kind: 'heading', value: '  ' }, { kind: 'heading', value: 'я'.repeat(SIGN_LIMITS.heading + 1) }, { kind: 'heading', value: 'а\0' }, { kind: 'heading', value: 'а\ud800' },
      { kind: 'words', value: 'акт' }, { kind: 'words', value: [] }, { kind: 'words', value: ['акт', ''] }, { kind: 'words', value: ['акт', 1] },
      { kind: 'words', value: ['я'.repeat(SIGN_LIMITS.word + 1)] }, { kind: 'words', value: Array.from({ length: SIGN_LIMITS.words + 1 }, () => 'а') },
      ...['max-words', 'min-words'].flatMap((kind) => [undefined, '5', 0, -1, 1.5, SIGN_LIMITS.length + 1].map((value) => ({ kind, value }))),
      { kind: 'tool' }, { kind: 'tool', value: 'rm' }, { kind: 'tool', value: ['read_file'] },
    ]) expect([sign, one(sign)]).toEqual([sign, bad]);
    expect(read([{ kind: 'table' }, { kind: 'list' }, { kind: 'x' }, { kind: 'y' }])).toEqual({ ok: false, index: 2 });
  });

  it('негоден сам список — места нет', () => {
    const many = (n: number) => Array.from({ length: n }, () => ({ kind: 'table' }));
    for (const v of [undefined, null, {}, 'table', many(SIGN_LIMITS.count + 1)]) expect(read(v)).toEqual({ ok: false });
    expect(read(many(SIGN_LIMITS.count))).toMatchObject({ ok: true });
  });
});
