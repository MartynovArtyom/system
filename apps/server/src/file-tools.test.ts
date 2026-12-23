// Инструменты чтения большого файла (карточка 5.4; Т16.12): куски, поиск, пределы.
import { describe, expect, it } from 'vitest';
import { FILE_LIMIT, FILE_TIMEOUT, FILE_TOOLS, parseFileCall, runFileCall, type FileCall } from './file-tools.js';

const ID = '11111111-1111-4111-8111-111111111111';

/** Байты файла кусками по size: границы кусков попадают внутрь знаков UTF-8. */
async function* bytesOf(text: string, size = 7): AsyncGenerator<Uint8Array> {
  const all = new TextEncoder().encode(text);
  for (let i = 0; i < all.length; i += size) yield all.subarray(i, i + size);
}

const read = (offset: number, length: number): FileCall => ({ tool: 'read', id: ID, offset, length });
const find = (query: string, offset = 0): FileCall => ({ tool: 'search', id: ID, query, offset });
const run = (call: FileCall, text: string, allowed: number = FILE_TOOLS.answerMax, size?: number) => runFileCall(call, bytesOf(text, size), allowed);
const offsets = (text: string): number[] => [...text.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));

describe('поля вызова', () => {
  it('умолчания, предел длины и негодные поля', () => {
    expect(parseFileCall('read_file', { id: ID })).toEqual(read(0, 20_000));
    expect(parseFileCall('read_file', { id: ID, offset: 5, length: 999_999 })).toEqual(read(5, 20_000));
    expect(parseFileCall('search_file', { id: ID, query: 'x' })).toEqual(find('x'));
    for (const bad of [{}, { id: 1 }, { id: ID, offset: -1 }, { id: ID, offset: 1.5 }, { id: ID, offset: '1' }, { id: ID, length: 0 }]) {
      expect(parseFileCall('read_file', bad), JSON.stringify(bad)).toBeNull();
    }
    for (const bad of [{ id: ID }, { id: ID, query: '' }, { id: ID, query: 'a'.repeat(201) }, { id: ID, query: 7 }]) {
      expect(parseFileCall('search_file', bad), JSON.stringify(bad)).toBeNull();
    }
    expect(parseFileCall('get_record', { id: ID })).toBeNull();
  });
});

describe('прочитать кусок', () => {
  const text = 'Привіт, світе! 😀 кінець';

  it('куски подряд складываются в исходный текст, границы и всего — верные', async () => {
    let got = '';
    for (let at = 0; at < text.length; ) {
      const r = await run(read(at, 5), text);
      const m = /^File: \S+\nCharacters: (\d+)-(\d+) of (\d+)\n\n([\s\S]*)$/.exec(r.text);
      expect(Number(m?.[1])).toBe(at);
      expect(Number(m?.[3])).toBe(text.length);
      expect(m?.[4]?.length).toBe(r.chars);
      expect(r.kept).toBe(r.text.slice(0, r.text.indexOf('\n\n')));
      got += m?.[4];
      at = Number(m?.[2]);
    }
    expect(got).toBe(text);
  });

  it('знак вне BMP не режется ни с начала, ни с конца, даже при длине 1', async () => {
    const at = text.indexOf('😀');
    expect((await run(read(at, 1), text)).text).toContain(`${at}-${at + 2} of ${text.length}\n\n😀`);
    expect((await run(read(at + 1, 2), text)).text).toMatch(new RegExp(`${at + 2}-${at + 4} of ${text.length}\n\n к$`));
  });

  it('за концом файла — пусто и верное «всего»; пустой предел — отказ', async () => {
    expect((await run(read(1_000, 5), text)).text).toBe(`File: ${ID}\nCharacters: ${text.length}-${text.length} of ${text.length}\n\n`);
    expect(await run(read(0, 5), text, 0)).toEqual({ text: FILE_LIMIT, kept: FILE_LIMIT, isError: true, chars: 0 });
    expect((await run(read(0, 5), text, 3)).chars).toBe(3);
  });
});

describe('поиск', () => {
  it('без учёта регистра, смещения годятся для чтения, границы кусков не мешают', async () => {
    const text = `${'x'.repeat(300)}Договір № 1${'y'.repeat(300)}ДОГОВІР № 2`;
    for (const size of [1, 7, 64, 5_000]) {
      const r = await run(find('договір'), text, undefined, size);
      expect(offsets(r.text), `кусок ${size}`).toEqual([300, 611]);
      expect(r.kept).toBe(`File: ${ID}\nMatches: 2, more: no`);
      expect(r.kept).not.toContain('№');
    }
    expect(offsets((await run(find('договір', 301), text)).text)).toEqual([611]);
    expect((await run(read(611, 7), text)).text).toContain('ДОГОВІР');
  });

  it('смещения верны после знаков, у которых нижний регистр длиннее, и у греческой сигмы', async () => {
    const text = 'İİİ ΟΔΟΣ target';
    expect(offsets((await run(find('TARGET'), text)).text)).toEqual([text.indexOf('target')]);
    expect(offsets((await run(find('οδοσ'), text)).text)).toEqual([4]);
  });

  it('запрос — текст, а не выражение; нет совпадений — ноль', async () => {
    expect(offsets((await run(find('a.c'), 'abc a.c')).text)).toEqual([4]);
    expect((await run(find('(a+)+$'), 'a'.repeat(5_000))).text).toBe(`File: ${ID}\nMatches: 0, more: no`);
  });

  it('не больше 20 совпадений и предела знаков; ещё есть — сказано', async () => {
    const r = await run(find('ab'), 'ab '.repeat(100));
    expect(offsets(r.text)).toHaveLength(20);
    expect(r.text).toContain('Matches: 20, more: yes');
    expect((await run(find('ab'), 'ab '.repeat(20))).text).toContain('Matches: 20, more: no');
    expect((await run(find('ab'), 'ab '.repeat(100), 10)).text).toBe(FILE_LIMIT);
  });
});

describe('большой и медленный файл', () => {
  it('50 МБ: кусок и поиск в конце', async () => {
    const block = new TextEncoder().encode('0123456789abcdef'.repeat(65_536));
    async function* big(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 49; i += 1) yield block;
      yield new TextEncoder().encode('needle');
    }
    const end = 49 * 1_048_576;
    expect((await runFileCall(read(end, 100), big(), 100_000)).text).toBe(`File: ${ID}\nCharacters: ${end}-${end + 6} of ${end + 6}\n\nneedle`);
    expect(offsets((await runFileCall(find('NEEDLE'), big(), 100_000)).text)).toEqual([end]);
  });

  it('источник молчит — отказ по времени, источник закрыт; сбой источника уходит вызывающему', async () => {
    let closed = false;
    const silent: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: async () => ((closed = true), { done: true, value: undefined }) }),
    };
    expect((await runFileCall(read(0, 5), silent, 100, 20)).text).toBe(FILE_TIMEOUT);
    expect(closed).toBe(true);
    // eslint-disable-next-line require-yield
    async function* broken(): AsyncGenerator<Uint8Array> {
      throw new Error('подмена куска');
    }
    await expect(runFileCall(read(0, 5), broken(), 100)).rejects.toThrow('подмена куска');
  });
});
