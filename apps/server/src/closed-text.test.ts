// Набор случаев для сверки ответа с закрытым текстом (карточка 5.25, #393): утечки и чистые ответы на EN и UK поровну. Пороги
// CLOSED_TEXT меняются только вместе с этим набором.
import { describe, expect, it } from 'vitest';
import { echoesOf, textSet } from './closed-text.js';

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
});
