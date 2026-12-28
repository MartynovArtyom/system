// Порции и очередь запросов к хранилищу ключей (карточка 2.26, #275). Хранилище подменено fetch: docker не нужен.
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { memoryJournal } from './memory-journal.test.js';
import { createPersonalKeys, KEYS_PORTION, KeysRequestTooLargeError, keysPortions, KeysUnavailableError, weightGate } from './personal-key.js';

const PERSON = '00000000-0000-4000-8000-0000000000aa';
const MB = 1024 * 1024;
/** Шифротекст хранилища: без этого начала строку не расшифровывают (6.138). */
const V = 'vault:v1:';

describe('keysPortions', () => {
  it('режет по числу и по объёму, порядок и состав те же', () => {
    expect(keysPortions([])).toEqual([]);
    expect(keysPortions(new Array<number>(401).fill(1)).map((p) => [p.from, p.to])).toEqual([[0, 200], [200, 400], [400, 401]]);
    expect(keysPortions([MB, MB, 1, MB]).map((p) => [p.from, p.to, p.bytes])).toEqual([[0, 2, 2 * MB], [2, 4, MB + 1]]);
  });

  it('штука больше порции идёт одна, соседи — отдельно', () => {
    expect(keysPortions([10, 4 * MB, 10]).map((p) => [p.from, p.to])).toEqual([[0, 1], [1, 2], [2, 3]]);
  });
});

describe('weightGate', () => {
  it('сразу идёт не больше предела; слишком большое — одно; по порядку; сбой место освобождает', async () => {
    const gate = weightGate(6);
    const now = new Set<string>();
    const seen: string[] = [];
    const run = (name: string, weight: number, fails = false) =>
      gate(weight, async () => {
        now.add(name);
        seen.push([...now].join('+'));
        await new Promise((resolve) => setTimeout(resolve, 5));
        now.delete(name);
        if (fails) throw new Error(name);
      });
    const all = await Promise.allSettled([run('a', 4, true), run('b', 2), run('c', 9), run('d', 1)]);
    expect(all.map((x) => x.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(seen).toEqual(['a', 'a+b', 'c', 'd']);
  });
});

/** Ключи с хранилищем-подделкой: decrypt отвечает answer, остальное — открыто и впускает. */
function keysWith(answer: (body: { batch_input: { ciphertext: string }[] }) => { status: number; body: unknown }) {
  const sent: number[] = [];
  let now = 0;
  let most = 0;
  const fake = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const path = new URL(String(input)).pathname;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path.endsWith('/seal-status')) return reply(200, { initialized: true, sealed: false });
    if (path.endsWith('/login')) return reply(200, { auth: { client_token: 't' } });
    const text = String(init?.body);
    now += text.length;
    most = Math.max(most, now);
    await new Promise((resolve) => setTimeout(resolve, 2));
    now -= text.length;
    const body = JSON.parse(text) as { batch_input: { ciphertext: string }[]; plaintext?: string; ciphertext?: string };
    // Одна штука: шифрование и расшифровка возвращают то же содержимое.
    if (body.plaintext !== undefined) return reply(200, { data: { ciphertext: V + body.plaintext } });
    if (body.ciphertext !== undefined) return reply(200, { data: { plaintext: body.ciphertext.slice(V.length) } });
    sent.push(body.batch_input.length);
    const r = answer(body);
    return reply(r.status, r.body);
  }) as typeof fetch;
  const pool = { query: async () => ({ rows: [{ value: 'x' }] }) } as unknown as pg.Pool;
  const keys = createPersonalKeys(pool, memoryJournal(), { address: 'http://keys.invalid', fetch: fake });
  return { keys, sent, most: () => most };
}

const echo = (body: { batch_input: { ciphertext: string }[] }) => ({
  status: 200,
  body: { data: { batch_results: body.batch_input.map((x) => ({ plaintext: Buffer.from(x.ciphertext).toString('base64') })) } },
});

describe('decryptPersonalMany порциями', () => {
  it('много вызовов сразу: порядок верный, в работе не больше общего предела', async () => {
    const { keys, sent, most } = keysWith(echo);
    const items = Array.from({ length: 20 }, (_, i) => Buffer.from((V + String(i)).padEnd(MB / 2, '.')));
    const got = await Promise.all(Array.from({ length: 6 }, () => keys.decryptPersonalMany(PERSON, items)));
    for (const one of got) expect(one.map((x) => Buffer.from(x.subarray(0, 11)).toString())).toEqual(items.map((x) => x.subarray(0, 11).toString()));
    expect(Math.max(...sent)).toBe(4);
    expect(most()).toBeGreaterThan(KEYS_PORTION.bytes);
    expect(most()).toBeLessThan(KEYS_PORTION.inFlight + MB / 16);
  });

  it('одиночные шифрование и расшифровка — под тем же общим пределом, что и набор', async () => {
    const { keys, most } = keysWith(echo);
    const plain = Buffer.alloc((3 * MB) / 4, 'я');
    const sealed = Buffer.from(V + plain.toString('base64'));
    const set = Array.from({ length: 8 }, () => sealed);
    const got = await Promise.all([
      ...Array.from({ length: 8 }, () => keys.encryptPersonal(PERSON, plain)),
      ...Array.from({ length: 8 }, () => keys.decryptPersonal(PERSON, sealed)),
      keys.decryptPersonalMany(PERSON, set).then((x) => x[7] as Uint8Array),
    ]);
    for (const x of got.slice(0, 8)) expect(Buffer.from(x).equals(sealed)).toBe(true);
    for (const x of got.slice(8, 16)) expect(Buffer.from(x).equals(plain)).toBe(true);
    expect(Buffer.from(got[16] as Uint8Array).equals(sealed)).toBe(true);
    expect(most()).toBeGreaterThan(KEYS_PORTION.inFlight - MB);
    expect(most()).toBeLessThan(KEYS_PORTION.inFlight + MB / 16);
  });

  it('сбой порции: ошибка наружу, остальные порции не отправляются', async () => {
    const { keys, sent } = keysWith(() => ({ status: 500, body: {} }));
    await expect(keys.decryptPersonalMany(PERSON, new Array<Uint8Array>(2000).fill(Buffer.from(`${V}x`)))).rejects.toBeInstanceOf(KeysUnavailableError);
    expect(sent.length).toBeLessThanOrEqual(KEYS_PORTION.parallel);
  });

  it('отказ по размеру — не «недоступно»; обычный отказ 400 — как раньше', async () => {
    const big = keysWith(() => ({ status: 400, body: { errors: ['refused JSON input due to high complexity: exceeded maximum number of strings'] } }));
    await expect(big.keys.decryptPersonalMany(PERSON, [Buffer.from(`${V}x`)])).rejects.toBeInstanceOf(KeysRequestTooLargeError);
    const bad = keysWith(() => ({ status: 400, body: { errors: ['invalid ciphertext'] } }));
    await expect(bad.keys.decryptPersonalMany(PERSON, [Buffer.from(`${V}x`)])).rejects.toBeInstanceOf(KeysUnavailableError);
  });
});

describe('вид шифротекста (6.138)', () => {
  it('другой вид — ошибка до обращения к хранилищу; объём порций считается у каждого ключа свой', async () => {
    const { keys, sent } = keysWith(echo);
    for (const bad of ['', 'x', 'vault:', 'vault:vx:a', 'opened:', 'opened:x', 'opened:opened:vault:v1:a', 'OPENED:vault:v1:a', ' vault:v1:a', 'p-1:vault:v1:a']) {
      await expect(keys.decryptPersonal(PERSON, Buffer.from(bad))).rejects.toBeInstanceOf(KeysUnavailableError);
      await expect(keys.decryptPersonalMany(PERSON, [Buffer.from(`${V}a`), Buffer.from(bad)])).rejects.toBeInstanceOf(KeysUnavailableError);
    }
    expect(sent).toEqual([]);
    const big = (mark: string) => Buffer.from(mark + V + '.'.repeat(MB - 100));
    await keys.decryptPersonalMany(PERSON, [big(''), big('opened:'), big(''), big('opened:'), big('')]);
    expect(sent.sort()).toEqual([1, 2, 2]);
  });
});
