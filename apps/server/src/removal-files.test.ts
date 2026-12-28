// Файлы списка стёртого и снятых прав рядом с копиями (карточка 7.11, #652): по тысяче строк, полный больше не трогается, после
// перезапуска и смены места дописывается недостающее, чужой и более длинный список не затирается.
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupTarget, Removal, Removals } from '@system/db';
import { createRemovalFiles, REMOVALS_AGAIN_MS, REMOVALS_PER_FILE } from './removal-files.js';
import { folderStore, type BackupStore } from './backup-store.js';

const ORIGIN = '11111111-2222-3333-4444-555555555555';

/** Список в памяти: grow добавляет строки, перенос их «видит». */
function list(origin = ORIGIN, seed = 'h'): Removals & { grow(n: number): void; down: boolean } {
  const rows: Removal[] = [];
  return {
    down: false,
    grow(n) {
      for (let i = 0; i < n; i += 1) {
        const number = rows.length + 1;
        rows.push({ number, id: number === 1 ? origin : `id-${number}`, at: '2026-12-28T00:00:00.000000Z', kind: 'thing', subject: '{}', state: null, changed: [], hash: `${seed}-${number}` });
      }
    },
    async carry() {
      if (this.down) throw new Error('база журнала не отвечает');
      return 0;
    },
    last: async () => rows.length,
    origin: async () => rows[0]?.id ?? null,
    range: async (from, to) => rows.slice(from - 1, to),
  };
}

describe('файлы списка стёртого рядом с копиями', () => {
  let dir: string;
  let puts: string[];
  let errors: string[];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'removals-'));
    puts = [];
    errors = [];
    vi.spyOn(console, 'error').mockImplementation((m: unknown) => void errors.push(String(m)));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const files = (removals: Removals, target: () => Promise<BackupTarget> = async () => ({ kind: 'server' })): ReturnType<typeof createRemovalFiles> =>
    createRemovalFiles({
      removals,
      target,
      dir,
      storeFor: (t, d): BackupStore => {
        const store = folderStore(t.kind === 's3' ? join(d, t.bucket) : d);
        return { ...store, put: (name, file, signal) => (puts.push(name.split('/').at(-1) ?? ''), store.put(name, file, signal)) };
      },
    });
  const numbers = async (at = dir, origin = ORIGIN): Promise<number[]> => {
    const folder = join(at, 'removals', origin);
    const out: number[] = [];
    for (const name of (await readdir(folder)).sort()) for (const line of (await readFile(join(folder, name), 'utf8')).trim().split('\n')) out.push((JSON.parse(line) as Removal).number);
    return out;
  };
  const upTo = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

  it('дописывает последний файл, полный не трогает; новых строк нет — не пишет ничего', async () => {
    const removals = list();
    const f = files(removals);
    await f.sync();
    expect(puts).toEqual([]);
    removals.grow(REMOVALS_PER_FILE - 1);
    await f.sync();
    removals.grow(3);
    await f.sync();
    await f.sync();
    removals.grow(1);
    await f.sync();
    expect(puts).toEqual(['00000001.jsonl', '00000001.jsonl', '00000002.jsonl', '00000002.jsonl']);
    expect(await numbers()).toEqual(upTo(REMOVALS_PER_FILE + 3));
    expect(errors).toEqual([]);
  });

  it('после перезапуска — с последнего файла; пропал файл в середине — вместе с ним всё, что после', async () => {
    const removals = list();
    removals.grow(3 * REMOVALS_PER_FILE + 5);
    await files(removals).sync();
    puts = [];
    await files(removals).sync();
    expect(puts).toEqual(['00000004.jsonl']);
    puts = [];
    await rm(join(dir, 'removals', ORIGIN, '00000002.jsonl'));
    await files(removals).sync();
    expect(puts).toEqual(['00000001.jsonl', '00000002.jsonl', '00000003.jsonl', '00000004.jsonl']);
    expect(await numbers()).toEqual(upTo(3 * REMOVALS_PER_FILE + 5));
  });

  it('место копий сменили — весь список ложится и в новое', async () => {
    const removals = list();
    removals.grow(5);
    let target: BackupTarget = { kind: 'server' };
    const f = files(removals, async () => target);
    await f.sync();
    target = { kind: 's3', endpoint: 'https://s3.example.com', bucket: 'bk', prefix: '', accessKeyId: 'A', secretAccessKey: 'S' };
    await f.sync();
    expect(await numbers(join(dir, 'bk'))).toEqual(upTo(5));
    expect(await numbers()).toEqual(upTo(5));
  });

  it('другой список в том же месте лежит рядом; свой, но длиннее нашего, не затирается', async () => {
    const [ours, theirs] = [list(), list('99999999-2222-3333-4444-555555555555')];
    ours.grow(2 * REMOVALS_PER_FILE + 1);
    theirs.grow(2);
    await files(ours).sync();
    await files(theirs).sync();
    expect(await numbers()).toEqual(upTo(2 * REMOVALS_PER_FILE + 1));
    expect(await numbers(dir, '99999999-2222-3333-4444-555555555555')).toEqual([1, 2]);

    const past = list();
    past.grow(10);
    await files(past).sync();
    expect(await numbers()).toEqual(upTo(2 * REMOVALS_PER_FILE + 1));
    expect(errors).toEqual([expect.stringMatching(/файлов больше, чем строк/)]);
  });

  it('после подъёма из копии в последнем файле есть строки, которых у нас нет: он не затирается, пока их не сведут', async () => {
    const before = list();
    before.grow(REMOVALS_PER_FILE + 9);
    await files(before).sync();
    const lifted = list();
    lifted.grow(REMOVALS_PER_FILE + 4);
    const f = files(lifted);
    await f.sync();
    expect(await numbers()).toEqual(upTo(REMOVALS_PER_FILE + 9));
    expect(errors).toEqual([expect.stringMatching(/строки, которых нет в базе журнала/)]);

    // Новых набралось больше прежнего, но строки под теми же номерами другие.
    const other = list(ORIGIN, 'other');
    other.grow(REMOVALS_PER_FILE + 20);
    await files(other).sync();
    expect(await numbers()).toEqual(upTo(REMOVALS_PER_FILE + 9));
  });

  it('выкатка: прежняя версия положила последний файл короче — через минуту он снова полный', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout', 'clearInterval', 'clearTimeout'] });
    try {
      const [ours, old] = [list(), list()];
      ours.grow(7);
      old.grow(5);
      const f = files(ours);
      f.start();
      await f.sync();
      const late = join(dir, 'late.jsonl');
      await writeFile(late, (await old.range(1, 5)).map((r) => `${JSON.stringify(r)}\n`).join(''));
      await folderStore(dir).put(`removals/${ORIGIN}/00000001.jsonl`, late);
      vi.advanceTimersByTime(REMOVALS_AGAIN_MS);
      await vi.waitFor(async () => expect(await numbers()).toEqual(upTo(7)));
      f.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('сбой — одна строка в логе, следующий заход дописывает', async () => {
    const removals = list();
    removals.grow(1);
    const f = files(removals);
    removals.down = true;
    await f.sync();
    await f.sync();
    removals.down = false;
    await f.sync();
    expect(await numbers()).toEqual([1]);
    expect(errors).toEqual([expect.stringMatching(/не отвечает/), 'список стёртого: снова записывается']);
  });
});
