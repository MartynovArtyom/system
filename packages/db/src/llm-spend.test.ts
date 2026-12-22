// Учёт расхода и лимит трат (карточка 3.9, договор #214 7919982824): чистые правила без базы — границы периода по UTC,
// единицы ответа по поставщикам, порог длинного запроса, сумма целыми микродолларами, оценка по знакам, разбор цены.
import { describe, expect, it } from 'vitest';
import { appliedPrice, cleanPrice, costOf, estimateUnits, periodOf, unitsOf, type LlmPrice } from './llm-spend.js';

const iso = (p: { start: Date; end: Date }): [string, string] => [p.start.toISOString(), p.end.toISOString()];

describe('границы периода по UTC (п. 4)', () => {
  it('день: с 00:00 UTC до следующего 00:00; 31.12 → 01.01', () => {
    expect(iso(periodOf(new Date('2026-12-31T23:59:59.999Z'), 'day'))).toEqual(['2026-12-31T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
    expect(iso(periodOf(new Date('2027-01-01T00:00:00.000Z'), 'day'))).toEqual(['2027-01-01T00:00:00.000Z', '2027-01-02T00:00:00.000Z']);
  });

  it('месяц: с 1-го числа 00:00 UTC; декабрь → январь следующего года', () => {
    expect(iso(periodOf(new Date('2026-12-31T23:59:59.999Z'), 'month'))).toEqual(['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']);
    expect(iso(periodOf(new Date('2027-01-01T00:00:00.000Z'), 'month'))).toEqual(['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z']);
  });

  it('февраль високосного и обычного года', () => {
    expect(iso(periodOf(new Date('2028-02-29T12:00:00Z'), 'month'))).toEqual(['2028-02-01T00:00:00.000Z', '2028-03-01T00:00:00.000Z']);
    expect(iso(periodOf(new Date('2028-02-29T12:00:00Z'), 'day'))).toEqual(['2028-02-29T00:00:00.000Z', '2028-03-01T00:00:00.000Z']);
    expect(iso(periodOf(new Date('2027-02-28T23:59:59.999Z'), 'day'))).toEqual(['2027-02-28T00:00:00.000Z', '2027-03-01T00:00:00.000Z']);
    expect(iso(periodOf(new Date('2027-02-15T00:00:00Z'), 'month'))).toEqual(['2027-02-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z']);
  });

  it('ровно 00:00:00.000 — начало нового периода, а не конец старого', () => {
    expect(periodOf(new Date('2027-03-01T00:00:00.000Z'), 'month').start.toISOString()).toBe('2027-03-01T00:00:00.000Z');
    expect(periodOf(new Date('2027-03-01T00:00:00.000Z'), 'day').start.toISOString()).toBe('2027-03-01T00:00:00.000Z');
  });

  it('местное время машины не влияет: граница по UTC', () => {
    // 01.01 02:00 по Киеву — ещё 31.12 по UTC.
    expect(periodOf(new Date('2027-01-01T02:00:00+02:00'), 'day').start.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(periodOf(new Date('2027-01-01T01:59:59+02:00'), 'day').start.toISOString()).toBe('2026-12-31T00:00:00.000Z');
  });
});

describe('единицы ответа по поставщикам (п. 2)', () => {
  it('Anthropic: вход без кеша, чтение и запись кеша отдельно, выход', () => {
    expect(unitsOf('anthropic', { input: 100, output: 40, extra: { cache_read_input_tokens: 500, cache_creation_input_tokens: 70 } })).toEqual({
      input: 100,
      cached: 500,
      cacheWrite: 70,
      output: 40,
    });
    expect(unitsOf('anthropic', { input: 9, output: 1, extra: null })).toEqual({ input: 9, cached: 0, cacheWrite: 0, output: 1 });
  });

  it('OpenAI и «совместимый»: из prompt_tokens вычитается кеш; рассуждения уже в completion_tokens', () => {
    const usage = { input: 1000, output: 300, extra: { prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 200 } } };
    expect(unitsOf('openai', usage)).toEqual({ input: 200, cached: 800, cacheWrite: 0, output: 300 });
    expect(unitsOf('openai-compatible', usage)).toEqual({ input: 200, cached: 800, cacheWrite: 0, output: 300 });
    // Кеш больше входа (чужой сервер) — не уходит в минус.
    expect(unitsOf('openai-compatible', { input: 5, output: 1, extra: { prompt_tokens_details: { cached_tokens: 9 } } })).toEqual({ input: 0, cached: 5, cacheWrite: 0, output: 1 });
  });

  it('OpenAI и «совместимый»: запись в кеш отдельно, сумма частей равна входу (3.29)', () => {
    const units = (input: number, details: Record<string, number | string | null>) => unitsOf('openai', { input, output: 7, extra: { prompt_tokens_details: details } });
    // Пример из руководства OpenAI: 12000 − 4000 − 7000 = 1000 обычных.
    expect(units(12_000, { cached_tokens: 4000, cache_write_tokens: 7000 })).toEqual({ input: 1000, cached: 4000, cacheWrite: 7000, output: 7 });
    expect(unitsOf('openai-compatible', { input: 12_000, output: 7, extra: { prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 7000 } } })).toEqual({
      input: 1000,
      cached: 4000,
      cacheWrite: 7000,
      output: 7,
    });
    expect(units(2000, { cache_write_tokens: 1500 })).toEqual({ input: 500, cached: 0, cacheWrite: 1500, output: 7 });
    // Части пересеклись (такой ответ Chat Completions показан на форуме OpenAI): запись — только остаток после чтения.
    expect(units(4583, { cached_tokens: 3945, cache_write_tokens: 4580 })).toEqual({ input: 0, cached: 3945, cacheWrite: 638, output: 7 });
    expect(units(100, { cached_tokens: 0, cache_write_tokens: 900 })).toEqual({ input: 0, cached: 0, cacheWrite: 100, output: 7 });
    for (const bad of ['5', null, -5]) expect(units(100, { cached_tokens: 10, cache_write_tokens: bad })).toEqual({ input: 90, cached: 10, cacheWrite: 0, output: 7 });
  });

  it('Google: кеш вычитается из входа, размышления прибавляются к выходу', () => {
    expect(unitsOf('google', { input: 1000, output: 50, extra: { cachedContentTokenCount: 600, thoughtsTokenCount: 150 } })).toEqual({
      input: 400,
      cached: 600,
      cacheWrite: 0,
      output: 200,
    });
  });

  it('мусор в extra не ломает счёт: не число, отрицательное, дробное', () => {
    expect(unitsOf('google', { input: 10.7, output: 2, extra: { cachedContentTokenCount: 'x', thoughtsTokenCount: -3 } })).toEqual({ input: 10, cached: 0, cacheWrite: 0, output: 2 });
  });
});

const PRICE: LlmPrice = {
  provider: 'openai',
  model: 'm',
  input: 2_000_000,
  output: 10_000_000,
  cachedInput: 100_000,
  cacheWrite: null,
  tierThreshold: 272_000,
  tierInput: 4_000_000,
  tierOutput: 15_000_000,
  tierCachedInput: null,
  tierCacheWrite: null,
  updatedAt: new Date(0),
};

describe('цена и сумма ответа (пп. 1–2)', () => {
  it('обычный ответ: по базовым ценам; пустые цены кеша — по input', () => {
    expect(appliedPrice(PRICE, { input: 100, cached: 0, cacheWrite: 0, output: 10 })).toEqual({ input: 2_000_000, output: 10_000_000, cachedInput: 100_000, cacheWrite: 2_000_000, tier: false });
  });

  it('вход целиком (с кешем) больше порога — весь ответ по ценам порога; ровно порог — ещё нет', () => {
    expect(appliedPrice(PRICE, { input: 272_000, cached: 0, cacheWrite: 0, output: 1 }).tier).toBe(false);
    const over = appliedPrice(PRICE, { input: 72_000, cached: 200_001, cacheWrite: 0, output: 1 });
    expect(over).toEqual({ input: 4_000_000, output: 15_000_000, cachedInput: 4_000_000, cacheWrite: 4_000_000, tier: true });
  });

  it('сумма — целые µUSD, вверх один раз на ответ', () => {
    // 100 × 2 000 000 + 10 × 10 000 000 = 300 000 000 → 300 µUSD ровно.
    expect(costOf({ input: 100, cached: 0, cacheWrite: 0, output: 10 }, appliedPrice(PRICE, { input: 100, cached: 0, cacheWrite: 0, output: 10 }))).toBe(300);
    // 1 единица по 100 000 за миллион = 0,1 µUSD → 1.
    expect(costOf({ input: 0, cached: 1, cacheWrite: 0, output: 0 }, appliedPrice(PRICE, { input: 0, cached: 1, cacheWrite: 0, output: 0 }))).toBe(1);
    expect(costOf({ input: 0, cached: 0, cacheWrite: 0, output: 0 }, appliedPrice(PRICE, { input: 0, cached: 0, cacheWrite: 0, output: 0 }))).toBe(0);
  });

  it('большие числа без потери точности (BigInt)', () => {
    const big = { input: 900_000_000, cached: 0, cacheWrite: 0, output: 900_000_000 };
    const price = { input: 999_999_999, output: 999_999_999, cachedInput: 0, cacheWrite: 0, tier: false };
    // (9e8 × 999 999 999 × 2) / 1e6 = 1 799 999 998 200 ровно.
    expect(costOf(big, price)).toBe(1_799_999_998_200);
  });

  it('оценка без расхода от поставщика: знаки / 3 вверх (п. 3)', () => {
    expect(estimateUnits(10, 0)).toEqual({ input: 4, cached: 0, cacheWrite: 0, output: 0 });
    expect(estimateUnits(9, 1)).toEqual({ input: 3, cached: 0, cacheWrite: 0, output: 1 });
    expect(estimateUnits(-5, 0)).toEqual({ input: 0, cached: 0, cacheWrite: 0, output: 0 });
  });
});

describe('разбор строки цены (п. 9)', () => {
  const ok = { provider: 'openai', model: 'gpt-x', input: 1, output: 2 };
  it('годная строка; необязательное — null', () => {
    const r = cleanPrice(ok);
    expect(r.ok && r.value.values).toMatchObject({ input: 1, output: 2, cachedInput: null, tierThreshold: null });
  });

  it('поставщик, модель, суммы: не целое, отрицательное, строка — поле в ошибке', () => {
    expect(cleanPrice({ ...ok, provider: 'yandex' })).toEqual({ ok: false, error: 'bad-provider' });
    expect(cleanPrice({ ...ok, model: '' })).toEqual({ ok: false, error: 'bad-model' });
    expect(cleanPrice({ ...ok, input: 1.5 })).toEqual({ ok: false, error: 'bad-input' });
    expect(cleanPrice({ ...ok, output: -1 })).toEqual({ ok: false, error: 'bad-output' });
    expect(cleanPrice({ ...ok, output: undefined })).toEqual({ ok: false, error: 'bad-output' });
    expect(cleanPrice({ ...ok, cachedInput: '5' })).toEqual({ ok: false, error: 'bad-cachedInput' });
  });

  it('порог — только вместе с ценами выше порога, и наоборот', () => {
    expect(cleanPrice({ ...ok, tierThreshold: 100 })).toEqual({ ok: false, error: 'bad-tierInput' });
    expect(cleanPrice({ ...ok, tierThreshold: 100, tierInput: 3 })).toEqual({ ok: false, error: 'bad-tierOutput' });
    expect(cleanPrice({ ...ok, tierInput: 3 })).toEqual({ ok: false, error: 'bad-tierThreshold' });
    expect(cleanPrice({ ...ok, tierCachedInput: 3 })).toEqual({ ok: false, error: 'bad-tierThreshold' });
    expect(cleanPrice({ ...ok, tierThreshold: 0, tierInput: 3, tierOutput: 4 })).toEqual({ ok: false, error: 'bad-tierThreshold' });
    expect(cleanPrice({ ...ok, tierThreshold: 100, tierInput: 3, tierOutput: 4 }).ok).toBe(true);
  });
});
