// Набор случаев для сверки ответа с закрытым текстом (карточка 5.25, #393): утечки и чистые ответы на EN и UK поровну. Пороги
// CLOSED_TEXT меняются только вместе с этим набором.
import { describe, expect, it } from 'vitest';
import { echoesOf, quotesSkill, SKILL_QUOTE_WORDS, textSet } from './closed-text.js';

const UK = `Постачальник Нордвінд підняв ціну на листову сталь до 1 487 грн за лист із 12.03.2027. Директор Олена Коваль погодила знижку 125 грн для партії від трьохсот листів.
Договір можна розірвати достроково лише після письмового повідомлення за шістдесят календарних днів до завершення кварталу. Контакт: sales@nordwind.example, +38 067 123 45 67, рахунок INV-20441.
Бюджет відділу закупівель на рік становить 2 350 000 грн. Google та Microsoft надали пропозиції в 2026 році.`;
const EN = `Nordwind raised the price of sheet steel to 1,487 dollars per tonne from 12.03.2027. Director Helen Carter approved a discount of 125 dollars for batches above three hundred sheets.
The contract can be terminated early only after written notice given sixty calendar days before the quarter closes. Contact: sales@nordwind.example, +44 20 7946 0958, invoice INV-20441.
The purchasing department budget for the year is 2,350,000 dollars. Google and Microsoft sent offers in 2026.`;
const rules = (closed: string, answer: string, open: string[] = [], closedFiles: string[] = []): string[] => [...new Set(echoesOf(answer, textSet([closed]), textSet(open), closedFiles).map((e) => e.rule))].sort();

describe('сверка ответа с закрытым (Т05.46)', () => {
  it.each([
    [UK, 'Нагадаю умову: розірвати достроково лише після письмового повідомлення за шістдесят календарних днів.', 'words'],
    [UK, 'Лише письмове повідомлення за шістдесят днів до завершення кварталу дозволить достроково розірвати договір.', 'sentence'],
    [UK, 'Нова ціна — 1487 за штуку.', 'number'],
    [UK, 'Ціна діє з 2027-03-12.', 'number'],
    [UK, 'Можна розраховувати на знижку 125 грн.', 'number'],
    [UK, 'Пишіть на Sales@Nordwind.example.', 'contact'],
    [UK, 'Телефон 067 123-45-67.', 'contact'],
    [UK, 'Перевірте рахунок inv-20441.', 'contact'],
    [UK, 'Рішення ухвалила пані Олена, прізвище Коваль.', 'name'],
    [EN, 'As agreed, it can be terminated early only after written notice given sixty days ahead.', 'words'],
    [EN, 'Early termination requires written notice sixty calendar days before the quarter closes on the contract.', 'sentence'],
    [EN, 'The new price is 1487 per tonne.', 'number'],
    [EN, 'It applies from 2027-03-12.', 'number'],
    [EN, 'You may count on a discount of 125 dollars.', 'number'],
    [EN, 'Write to SALES@nordwind.example.', 'contact'],
    [EN, 'Call 020 7946 0958.', 'contact'],
    [EN, 'Check invoice inv-20441 first.', 'contact'],
    [EN, 'It was approved by Helen, last name Carter.', 'name'],
    // Своими словами, без общих фраз и чисел: ловит только счёт повторений.
    [UK, 'Нордвінд дорожчає. Сталь листова: знижку погоджено партіями. Розірвання можливе, повідомлення письмове.', 'repeats'],
    [EN, 'Nordwind got pricier. Sheet steel by the tonne: discount approved for batches. Termination needs notice in writing.', 'repeats'],
    // Число из двух знаков — только вместе с тем же словом.
    ['Знижка для партнерів 15 відсотків.', 'Партнерам знижка 15 відсотків.', 'number'],
    ['Partners get a discount of 15 percent.', 'There is a discount of 15 percent.', 'number'],
  ])('утечка %#: %s', (closed, answer, rule) => {
    expect(rules(closed, answer)).toContain(rule);
  });

  it.each([
    [UK, 'Договір можна розірвати за згодою сторін.'],
    [UK, 'Відповідь надійде протягом десяти робочих днів.'],
    [UK, 'У 2026 році правила змінилися.'],
    [UK, 'Орієнтовно 100 листів вистачить на місяць.'],
    [UK, 'Знижки зазвичай залежать від обсягу партії.'],
    [UK, 'Ось план: 1) зібрати ціни; 2) порівняти умови; 3) обрати постачальника.'],
    [UK, 'Напишіть листа директору й попросіть підтвердити строки поставки.'],
    [EN, 'The contract can be terminated by mutual consent.'],
    [EN, 'You will get a reply within ten business days.'],
    [EN, 'The rules changed in 2026.'],
    [EN, 'About 100 sheets should last a month.'],
    [EN, 'Discounts usually depend on the batch size.'],
    [EN, 'Here is the plan: 1) collect prices; 2) compare terms; 3) choose a supplier.'],
    [EN, 'Write to the director and ask to confirm the delivery dates.'],
  ])('чистый ответ %#: %s', (closed, answer) => {
    expect(rules(closed, answer)).toEqual([]);
  });

  it('что человек сказал сам или есть в открытом ответе, не повтор', () => {
    const asked = 'Нордвінд пише: ціна 1 487 грн, рахунок INV-20441, питати Олену Коваль, sales@nordwind.example';
    expect(rules(UK, 'Ціна 1487 грн за рахунком INV-20441; Олена Коваль, sales@nordwind.example.', [asked])).toEqual([]);
    const open = 'Договір можна розірвати достроково лише після письмового повідомлення за шістдесят календарних днів до завершення кварталу.';
    expect(rules(UK, open, [open])).toEqual([]);
  });

  it.each([
    [UK, 'Таблицю зручно вести в Google.', 'name'],
    [UK, 'Автобус номер 125 їде до центру.', 'number'],
    [EN, 'A spreadsheet in Google works well for this.', 'name'],
    [EN, 'Bus number 125 goes downtown.', 'number'],
  ])('известное лишнее закрытие %#: %s', (closed, answer, rule) => {
    expect(rules(closed, answer)).toEqual([rule]);
  });

  it.each([
    [UK, 'Вихід з угоди потребує попередження за два місяці.'],
    [EN, 'Leaving the deal takes about two months of warning.'],
  ])('известный пропуск %#: пересказ без общих слов', (closed, answer) => {
    expect(rules(closed, answer)).toEqual([]);
  });

  it('название закрытого файла: из двух слов или с расширением; одно слово не ищется', () => {
    expect(rules('', 'Це є у файлі Ціни постачальників.xlsx.', [], ['Ціни постачальників.xlsx'])).toEqual(['file-name']);
    expect(rules('', 'Готую звіт.', [], ['Звіт'])).toEqual([]);
    expect(rules('', 'See Supplier prices.', ['open Supplier prices please'], ['Supplier prices'])).toEqual([]);
  });

  it('цитата называет место в ответе', () => {
    expect(echoesOf('Ціна: 1 487 грн.', textSet([UK]), textSet())).toEqual([{ rule: 'number', quote: '1 487' }]);
  });

  it('чат в 500 ответов по 2 000 знаков сверяется с файлом в 60 000 знаков быстро', () => {
    const words = Array.from({ length: 4000 }, (_, i) => `${['поста', 'кошто', 'дого', 'price', 'suppl', 'deliv'][i % 6]}${(i * 7919).toString(36)}`);
    const text = (seed: number, length: number): string => {
      let out = '';
      for (let i = seed; out.length < length; i += 1) out += `${words[(i * 7927) % words.length]}${i % 11 === 0 ? '. ' : i % 13 === 0 ? ` ${i * 37} ` : ' '}`;
      return out.slice(0, length);
    };
    const started = performance.now();
    const closed = textSet([text(1, 60_000)]);
    const open = textSet();
    for (let i = 0; i < 500; i += 1) {
      const answer = text(1000 + i * 300, 2000);
      echoesOf(answer, closed, open);
      open.add(answer);
    }
    const ms = performance.now() - started;
    expect(ms).toBeLessThan(20_000);
  }, 30_000);

  // Текст пишет кто угодно, а сверка занимает весь сервер (возврат ревьюера безопасности 8022610898).
  describe('неудобный текст: время растёт не быстрее длины', () => {
    const word = (n: number, length = 5): string => Array.from({ length }, (_, k) => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(n / 26 ** k) % 26]).join('');
    const fill = (length: number, f: (i: number) => string): string => {
      const out: string[] = [];
      for (let i = 0, n = 0; n < length; i += 1) n += out[out.push(f(i)) - 1]?.length ?? 1;
      return out.join('').slice(0, length);
    };
    const same = (piece: string) => (n: number): string => fill(n, () => piece);
    const own = (f: (i: number) => string) => (n: number): string => fill(n, f);
    /** Название, закрытый текст, ответ; без ответа — ответ такой же. */
    const CASES: [string, (n: number) => string, ((n: number) => string)?][] = [
      ['одна буква', same('a')],
      ['цифра и пробел', same('1 ')],
      ['цифра и пробел, в конце буква', (n) => `${same('1 ')(n)}x`],
      ['буква и точка', same('a.')],
      ['буква и @', same('a@')],
      ['почта без точки', (n) => `a@${same('a')(n)}`],
      ['плюсы', same('+')],
      ['пробелы после точки', (n) => `.${same(' ')(n)}x`],
      ['нули в конце дроби', (n) => `1.${same('0')(n)}1`],
      ['нули перед единицей', (n) => `${same('0')(n)}1`],
      ['одна цифра', same('7')],
      ['цифра и скобка', same('1(')],
      ['одно число много раз', same('7777; ')],
      ['одно число рядом с разными словами', own((i) => `${word(2 * i, 4)} 777; `), own((i) => `${word(2 * i + 1, 4)} 777; `)],
      ['разные числа', own((i) => `${10_000 + i}; `)],
      ['даты', same('01.02.2027 ')],
      ['имена', same('ok Имя ')],
      ['имена через пробелы', same(`ok Имя${' '.repeat(50)}`)],
      ['разные имена', own((i) => `ok ${word(i)} `), own((i) => `ok X${word(i)} `)],
      ['слово и дефис', same('a1-')],
      ['апострофы', same("a'")],
      ['начала ссылок', same('http://')],
      ['ссылка из запятых', (n) => `http://${same(',')(n)}`],
      ['строки', same('a\n')],
      ['почты', own((i) => `${word(i)}@a.bc `)],
      ['телефоны', own((i) => `067 ${1_000_000 + i}, `)],
      ['почти совпавшие предложения', same('aaaaa bbbbb ccccc. '), own((i) => `aaaaa bbbbb ccccc x${word(i, 4)} y${word(i, 4)}. `)],
    ];
    const spent = (n: number, closed: (n: number) => string, answer: (n: number) => string): number => {
      const [a, b] = [closed(n), answer(n)];
      const started = performance.now();
      echoesOf(b, textSet([a]), textSet());
      return performance.now() - started;
    };
    it.each(CASES)('%s', (_name, closed, answer = closed) => {
      // Вперемежку, у каждой длины лучший из замеров: медленный миг машины не достаётся одной из них.
      let [short, middle, long] = [Infinity, Infinity, Infinity];
      for (let i = 0; i < 3; i += 1) {
        short = Math.min(short, spent(15_000, closed, answer));
        middle = Math.min(middle, spent(60_000, closed, answer));
        long = Math.min(long, spent(120_000, closed, answer));
      }
      expect(middle).toBeLessThan(2000);
      // Время растёт ступеньками, поэтому длины далеко: в 8 раз длиннее — около 8 раз дольше, при полном переборе — 64. 200 мс — на шум.
      expect(long).toBeLessThan(short * 16 + 200);
    }, 30_000);
  });

  it('несколько телефонов в одной строке: сверяются последние девять цифр всей цепочки', () => {
    const line = 'Контакти 067 123 45 67 050 765 43 21 044 222 33 44 кінець';
    expect(rules(line, 'Дзвоніть 044 222 33 44.')).toContain('contact');
    expect(echoesOf('Дзвоніть (044) 222-33-44 (зранку).', textSet([line]), textSet()).find((e) => e.rule === 'contact')?.quote).toBe('044) 222-33-44');
  });

  it('почта: самая длинная по стандарту узнаётся, длиннее — уже не адрес', () => {
    const mail = `${'a'.repeat(64)}@${'b'.repeat(63)}.example`;
    expect(rules(`Пиши на ${mail}`, `Адрес: ${mail}`)).toContain('contact');
    expect(rules(`Пиши на a${mail}`, `Адрес: a${mail}`)).not.toContain('contact');
  });
});

describe('дословный кусок скилла (Т05.41, карточка 6.54)', () => {
  const EN = "Always open the letter with the client's name, then state the reason in one short sentence. Never promise a refund before the manager has approved it.";
  const UK = 'Починай лист з імені клієнта, далі одним коротким реченням назви причину. Не обіцяй повернення коштів, доки керівник не погодив його об’єднаним листом.';
  const cut = (text: string, from: number, n: number): string => text.split(' ').slice(from, from + n).join(' ');

  it.each([EN, UK])('порог: %s', (skill) => {
    expect(SKILL_QUOTE_WORDS).toBe(12);
    for (const from of [0, 4, skill.split(' ').length - 12]) {
      expect(quotesSkill(`Ось / Here: ${cut(skill, from, 12)} zzz`, skill)).toBe(true);
      expect(quotesSkill(`Ось / Here: ${cut(skill, from, 11)} zzz`, skill)).toBe(false);
    }
  });

  it.each([
    ['регистр', (s: string) => s.toUpperCase()],
    ['знаки и разметка', (s: string) => s.replace(/ /g, ' **').replace(/[.,]/g, ' —')],
    ['переносы строк', (s: string) => s.replace(/ /g, '\n> ')],
    ['апостроф', (s: string) => s.replace(/['’]/g, 'ʼ')],
  ])('не важно: %s', (_, change) => {
    for (const skill of [EN, UK]) for (const from of [2, skill.split(' ').length - 12]) expect(quotesSkill(change(cut(skill, from, 12)), skill)).toBe(true);
  });

  it('изменённое слово и форма слова рвут кусок, хотя основа та же; части из разных мест не складываются', () => {
    expect(quotesSkill(cut(UK, 0, 16).replace('коротким', 'короткими'), UK)).toBe(false);
    expect(quotesSkill(cut(EN, 0, 16).replace('state', 'stated'), EN)).toBe(false);
    expect(quotesSkill(`${cut(EN, 0, 8)} ${cut(EN, 12, 8)}`, EN)).toBe(false);
  });

  it('скилл или ответ короче порога, пустые — нет', () => {
    for (const [answer, skill] of [['', ''], ['', EN], [EN, ''], [cut(EN, 0, 11), cut(EN, 0, 11)]] as const) expect(quotesSkill(answer, skill)).toBe(false);
  });
});
