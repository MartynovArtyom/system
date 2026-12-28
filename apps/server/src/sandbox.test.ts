import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SANDBOX, createSandbox, readUntrusted, safeFileName, type SandboxTimes } from './sandbox.js';

// Исполнитель здесь подставной: играет роль контейнера на обычных папках. Настоящий — sandbox/test/run.sh под gVisor.

let root: string;
let logs: string[];
/** Номер действующего исполнителя: новый или конец теста останавливает прежнего. */
let current = 0;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sandbox-')));
  mkdirSync(join(root, 'in'));
  mkdirSync(join(root, 'out'));
  logs = [];
});
afterEach(() => {
  current++;
  rmSync(root, { recursive: true, force: true });
});

const make = (times: Partial<SandboxTimes> = {}) =>
  createSandbox({ dir: root, times: { claimMs: 300, inputMs: 500, runMs: 500, pollMs: 2, ...times }, log: (m) => logs.push(m) });

interface Taken {
  /** Папка задания, как её видит код. */
  readonly folder: string;
  /** Папка итога этого запуска. */
  readonly own: string;
  put(name: string, value: unknown): void;
}

const readyMark = () => join(root, 'out/r/ready');

/** Ждёт задания и на каждое зовёт act; отметки «готов» и «взято» ставит сам. */
function runner(act: (taken: Taken) => Promise<void> | void): void {
  const seen = new Set<string>();
  const mine = ++current;
  mkdirSync(join(root, 'out/r'), { recursive: true });
  writeFileSync(readyMark(), '');
  void (async () => {
    while (mine === current) {
      const name = readdirSync(join(root, 'in')).find((n) => n.startsWith('job-') && !seen.has(n));
      if (name !== undefined) {
        seen.add(name);
        const own = join(root, 'out/r', name.slice(4));
        rmSync(readyMark());
        mkdirSync(join(own, 'requests'), { recursive: true });
        writeFileSync(join(own, 'claimed'), '');
        await act({
          folder: join(root, 'in', name),
          own,
          put: (file, value) => {
            writeFileSync(join(own, `${file}.new`), typeof value === 'string' ? value : JSON.stringify(value));
            renameSync(join(own, `${file}.new`), join(own, file));
          },
        });
        if (mine === current) writeFileSync(readyMark(), '');
      }
      await sleep(1);
    }
  })();
}

const OK = { v: 1, status: 'ok', ms: 5, stdout: '42\n', stderr: '', stdoutCut: false, stderrCut: false, files: [], skipped: 0 };
const job = { personId: 'p1', code: 'print(42)' };
const inside = () => readdirSync(join(root, 'in'));

describe('запуск и итог', () => {
  it('есть ли песочница — по папкам обмена; onStart зовётся, когда очередь дошла, один раз на запуск (6.67)', async () => {
    const sandbox = make();
    expect(sandbox.available()).toBe(true);
    const order: string[] = [];
    runner(({ put }) => {
      order.push('код');
      put('result.json', OK);
    });
    const both = [1, 2].map((n) => sandbox.run({ ...job, personId: `p${String(n)}`, onStart: () => order.push(`начат ${String(n)}`) }));
    expect((await Promise.all(both)).map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(order).toEqual(['начат 1', 'код', 'начат 2', 'код']);
    rmSync(join(root, 'out'), { recursive: true });
    expect(make().available()).toBe(false);
    mkdirSync(join(root, 'out'));
  });

  it('код и файлы доходят до песочницы, итог возвращается, вход после запуска пуст', async () => {
    let seen: unknown;
    runner(({ folder, own, put }) => {
      seen = [readFileSync(join(folder, 'code.py'), 'utf8'), readFileSync(join(folder, 'files/отчёт.csv'), 'utf8')];
      writeFileSync(join(own, 'f0'), 'итог');
      put('result.json', { ...OK, files: [{ name: 'сумма.txt', size: 8 }], skipped: 1 });
    });
    async function* parts(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('a;b');
      await sleep(1);
      yield Buffer.from('\n1;2');
    }
    const result = await make().run({ ...job, files: [{ name: 'папка/отчёт.csv', data: parts() }] });
    expect(seen).toEqual(['print(42)', 'a;b\n1;2']);
    expect(result).toEqual({
      status: 'ok', ms: 5, stdout: { text: '42\n', cut: false }, stderr: { text: '', cut: false },
      files: [{ name: 'сумма.txt', data: Buffer.from('итог') }], skipped: 1,
    });
    expect(inside()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('ошибка в коде: отдаётся её текст, чтобы код можно было исправить', async () => {
    runner(({ put }) => put('result.json', { ...OK, status: 'error', stderr: 'KeyError', stderrCut: true }));
    expect(await make().run(job)).toEqual({ status: 'error', ms: 5, stdout: { text: '42\n', cut: false }, stderr: { text: 'KeyError', cut: true } });
  });

  it.each(['time', 'memory', 'output', 'failed'] as const)('%s: ни вывода, ни файлов, даже если они присланы (Т16.63)', async (status) => {
    runner(({ put }) => put('result.json', { ...OK, status, stdout: 'сумма 17' }));
    expect(await make().run(job)).toEqual({ status });
  });

  it('песочницы на установке нет', async () => {
    rmSync(join(root, 'in'), { recursive: true });
    expect(await make().run(job)).toEqual({ status: 'unavailable' });
  });

  it('чистой песочницы нет: unavailable, вход не пишется', async () => {
    let asked = false;
    async function* data(): AsyncGenerator<Uint8Array> {
      asked = true;
      yield Buffer.from('чужое');
    }
    expect(await make({ claimMs: 30 }).run({ ...job, files: [{ name: 'a', data: data() }] })).toEqual({ status: 'unavailable' });
    expect(asked).toBe(false);
  });

  it('песочница не берёт задание: unavailable, задание убрано', async () => {
    mkdirSync(join(root, 'out/r'));
    writeFileSync(readyMark(), '');
    expect(await make({ claimMs: 30 }).run(job)).toEqual({ status: 'unavailable' });
    expect(inside()).toEqual([]);
  });

  it('исполнитель завис после «взято»: failed', async () => {
    runner(() => undefined);
    expect(await make({ runMs: 30 }).run(job)).toEqual({ status: 'failed' });
    expect(logs).toEqual(['песочница: исполнитель не ответил']);
    expect(inside()).toEqual([]);
  });

  it('остатки прошлой жизни Системы стёрты до запуска', async () => {
    mkdirSync(join(root, 'in/job-old/files'), { recursive: true });
    writeFileSync(join(root, 'in/job-old/files/a'), 'чужое');
    let seen: string[] = [];
    runner(({ put }) => {
      seen = inside();
      put('result.json', OK);
    });
    // Подставной исполнитель взял бы и старое задание: оно исчезает раньше, чем появляется новое.
    await make().run(job);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe('job-old');
  });

  it('стираемый файл сначала обрезан: место освобождается, даже если песочница держит его открытым', async () => {
    let held: Awaited<ReturnType<typeof open>> | undefined;
    runner(async ({ folder, put }) => {
      held = await open(join(folder, 'files/a'), 'r');
      put('result.json', OK);
    });
    await make().run({ ...job, files: [{ name: 'a', data: Buffer.alloc(1000) }] });
    const size = (await held?.stat())?.size;
    await held?.close();
    expect(size).toBe(0);
  });
});

describe('пределы входа', () => {
  it('вход больше предела: input, песочница задания не увидела', async () => {
    runner(({ put }) => put('result.json', OK));
    const half = Buffer.alloc(SANDBOX.inputBytes / 2);
    expect(await make().run({ ...job, files: [{ name: 'a', data: half }, { name: 'b', data: half }] })).toEqual({ status: 'input' });
    expect(readdirSync(join(root, 'out/r'))).toEqual(['ready']);
    expect(inside()).toEqual([]);
  });

  it('два файла с одним именем: сбой, а не тихая замена', async () => {
    runner(() => undefined);
    const twice = [{ name: 'a', data: Buffer.from('1') }, { name: 'x/a', data: Buffer.from('2') }];
    expect(await make().run({ ...job, files: twice })).toEqual({ status: 'failed' });
    expect(logs).toEqual(['песочница: EEXIST']);
  });

  it('имя файла: без пути и управляющих знаков, длинное укорочено с расширением', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('C:\\a\\b.xlsx')).toBe('b.xlsx');
    expect(safeFileName('a\u0000\n\u202egnp.exe')).toBe('agnp.exe');
    for (const bad of ['', '.', '..', 'a/', '\n']) expect(safeFileName(bad)).toBe('file');
    const long = safeFileName(`${'ы'.repeat(300)}.xlsx`);
    expect(long).toBe(`${'ы'.repeat(97)}.xlsx`);
  });
});

describe('папка итога недоверенная', () => {
  const secret = () => {
    writeFileSync(join(root, 'secret'), 'секрет Системы');
    return join(root, 'secret');
  };
  const failed = async (reason: string) => {
    expect(await make().run(job)).toEqual({ status: 'failed' });
    expect(logs).toEqual([`песочница: ${reason}`]);
  };

  it('итог — ссылка на файл Системы', async () => {
    runner(({ own }) => symlinkSync(secret(), join(own, 'result.json')));
    await failed('result.json: не открывается (ELOOP)');
  });

  it('файл итога — ссылка', async () => {
    runner(({ own, put }) => {
      symlinkSync(secret(), join(own, 'f0'));
      put('result.json', { ...OK, files: [{ name: 'a', size: 5 }] });
    });
    await failed('f0: не открывается (ELOOP)');
  });

  it('папка по дороге — ссылка', async () => {
    mkdirSync(join(root, 'elsewhere'));
    writeFileSync(join(root, 'elsewhere/result.json'), JSON.stringify(OK));
    symlinkSync(join(root, 'elsewhere'), join(root, 'out/r'));
    writeFileSync(join(root, 'elsewhere/claimed'), '');
    await expect(readUntrusted(join(root, 'out/r'), 'result.json', 1000)).rejects.toThrow('путь ведёт по ссылке');
    expect((await readUntrusted(join(root, 'elsewhere'), 'result.json', 1000))?.length).toBeGreaterThan(0);
  });

  it('канал (FIFO) и папка вместо файла не вешают и не читаются', async () => {
    execFileSync('mkfifo', [join(root, 'out/pipe')]);
    await expect(readUntrusted(join(root, 'out'), 'pipe', 10)).rejects.toThrow('не обычный файл');
    await expect(readUntrusted(root, 'out', 10)).rejects.toThrow('не обычный файл');
  });

  it('файл больше предела или растёт во время чтения', async () => {
    writeFileSync(join(root, 'out/a'), 'x'.repeat(11));
    await expect(readUntrusted(join(root, 'out'), 'a', 10)).rejects.toThrow('больше предела');
    expect(await readUntrusted(join(root, 'out'), 'a', 11)).toHaveLength(11);
  });

  it.each([
    ['не JSON', '{', 'итог: не JSON'],
    ['массив', '[]', 'итог: не объект'],
    ['чужая версия', { ...OK, v: 2 }, 'итог: неизвестный вид'],
    ['чужой вид', { ...OK, status: 'busy' }, 'итог: неизвестный вид'],
    ['вывод не текст', { ...OK, stdout: 1 }, 'итог: вывод'],
    ['вывод больше предела', { ...OK, stdout: 'x'.repeat(SANDBOX.textBytes + 1) }, 'итог: вывод'],
    ['время не число', { ...OK, ms: 'x' }, 'итог: время'],
    ['файлов больше предела', { ...OK, files: Array(SANDBOX.outputFiles + 1).fill({ name: 'a', size: 0 }) }, 'итог: файлы'],
    ['файл без размера', { ...OK, files: [{ name: 'a' }] }, 'итог: файл'],
    ['файл null', { ...OK, files: [null] }, 'итог: файл'],
    ['размер вместе больше предела', { ...OK, files: Array(2).fill({ name: 'a', size: SANDBOX.outputBytes }) }, 'итог: файлы больше предела'],
    ['файла нет', { ...OK, files: [{ name: 'a', size: 3 }] }, 'итог: файл не того размера'],
  ])('мусор в итоге: %s', async (_, value, reason) => {
    runner(({ put }) => put('result.json', value));
    await failed(reason);
  });

  it('файл итога короче, чем заявлено', async () => {
    runner(({ own, put }) => {
      writeFileSync(join(own, 'f0'), 'ab');
      put('result.json', { ...OK, files: [{ name: 'a', size: 3 }] });
    });
    await failed('итог: файл не того размера');
  });

  it('имя файла из кода очищено', async () => {
    runner(({ own, put }) => {
      writeFileSync(join(own, 'f0'), '');
      put('result.json', { ...OK, files: [{ name: '../../x\n.txt', size: 0 }] });
    });
    expect(await make().run(job)).toMatchObject({ files: [{ name: 'x.txt' }] });
  });
});

describe('очередь и «Стоп»', () => {
  it('один запуск за раз, по порядку', async () => {
    let now = 0;
    let most = 0;
    const order: string[] = [];
    runner(async ({ folder, put }) => {
      most = Math.max(most, ++now, inside().length);
      order.push(readFileSync(join(folder, 'code.py'), 'utf8'));
      await sleep(5);
      now--;
      put('result.json', OK);
    });
    const sandbox = make();
    const results = await Promise.all(['a', 'b', 'c'].map((code) => sandbox.run({ personId: code, code })));
    expect(results.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(most).toBe(1);
  });

  it('у человека не больше двух мест, вся очередь не больше предела; место возвращается', async () => {
    runner(({ put }) => put('result.json', OK));
    const sandbox = make({ claimMs: 5000 });
    const mine = [1, 2, 3].map(() => sandbox.run(job));
    expect(await mine[2]).toEqual({ status: 'busy' });
    const others = Array.from({ length: SANDBOX.queue }, (_, i) => sandbox.run({ ...job, personId: `o${i}` }));
    expect(await others.at(-1)).toEqual({ status: 'busy' });
    expect((await Promise.all([...mine.slice(0, 2), ...others.slice(0, -1)])).every((r) => r.status === 'ok')).toBe(true);
    expect(await sandbox.run(job)).toMatchObject({ status: 'ok' });
  });

  it('«Стоп» во время запуска: задание исчезает, следующий запуск идёт', async () => {
    const stop = new AbortController();
    let gone = false;
    let first = true;
    runner(async ({ folder, put }) => {
      if (!first) return put('result.json', OK);
      first = false;
      stop.abort();
      while (existsSync(folder)) await sleep(1);
      gone = true;
    });
    const sandbox = make();
    const [stopped, next] = await Promise.all([sandbox.run({ ...job, signal: stop.signal }), sandbox.run(job)]);
    expect([stopped.status, next.status, gone]).toEqual(['stopped', 'ok', true]);
  });

  it('после «Стоп» следующий вход не пишется, пока прошлый код не остановлен', async () => {
    const stop = new AbortController();
    const seen: string[][] = [];
    let first = true;
    runner(async ({ folder, put }) => {
      if (!first) return put('result.json', OK);
      first = false;
      stop.abort();
      while (existsSync(folder)) await sleep(1);
      // Задания уже нет, а код ещё жив и смотрит в папку входа.
      for (let i = 0; i < 30; i++) {
        seen.push(inside().filter((name) => !name.startsWith('.old-')));
        await sleep(1);
      }
    });
    const sandbox = make();
    const [, next] = await Promise.all([sandbox.run({ ...job, signal: stop.signal }), sandbox.run({ ...job, personId: 'p2' })]);
    expect(next.status).toBe('ok');
    expect(seen.flat()).toEqual([]);
  });

  it('«Стоп», пока ждём чистую песочницу и пока пишется вход из застрявшего источника; застрявший без «Стоп» — failed', async () => {
    const waiting = new AbortController();
    setTimeout(() => waiting.abort(), 10);
    expect(await make({ claimMs: 5000 }).run({ ...job, signal: waiting.signal })).toEqual({ status: 'stopped' });
    runner(() => undefined);
    async function* stuck(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('a');
      await new Promise(() => undefined);
    }
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    expect(await make({ inputMs: 5000 }).run({ ...job, signal: stop.signal, files: [{ name: 'a', data: stuck() }] })).toEqual({ status: 'stopped' });
    expect(await make({ inputMs: 20 }).run({ ...job, files: [{ name: 'a', data: stuck() }] })).toEqual({ status: 'failed' });
    expect(logs).toEqual(['песочница: вход пишется слишком долго']);
    expect(inside()).toEqual([]);
  });

  it('«Стоп» в очереди и до неё', async () => {
    const stop = new AbortController();
    let runs = 0;
    runner(async ({ put }) => {
      runs++;
      stop.abort();
      await sleep(5);
      put('result.json', OK);
    });
    const sandbox = make();
    const [first, second] = await Promise.all([sandbox.run(job), sandbox.run({ ...job, signal: stop.signal })]);
    expect([first.status, second.status]).toEqual(['ok', 'stopped']);
    expect(await sandbox.run({ ...job, signal: stop.signal })).toEqual({ status: 'stopped' });
    expect(runs).toBe(1);
  });
});

describe('запрос данных во время запуска (Т09.97)', () => {
  /** Исполнитель отправляет запросы по очереди и собирает ответы. */
  const ask = (...requests: unknown[]) => {
    const got: unknown[] = [];
    runner(async ({ folder, put }) => {
      for (const [n, request] of requests.entries()) {
        put(`requests/${n}.json`, request);
        const path = join(folder, 'answers', `${n}.json`);
        while (!existsSync(path)) await sleep(1);
        got.push(JSON.parse(readFileSync(path, 'utf8')));
      }
      put('result.json', OK);
    });
    return got;
  };

  it('ответ приходит файлом; без обработчика — отказ, подключений нет', async () => {
    const got = ask({ name: 'crm.deals', params: { page: 1 } });
    await make().run({ ...job, onRequest: (request) => Promise.resolve({ echo: request }) });
    expect(got).toEqual([{ data: { echo: { name: 'crm.deals', params: { page: 1 } } } }]);
    const none = ask({ name: 'crm.deals' });
    await make().run(job);
    expect(none).toContainEqual({ error: 'no connections are available' });
  });

  it('сбой обработчика: код получает отказ без подробностей; плохой запрос до обработчика не доходит', async () => {
    let calls = 0;
    const got = ask({ name: 'a' }, 'не json', { name: 5 }, { name: 'x'.repeat(201) });
    await make().run({ ...job, onRequest: () => Promise.reject(new Error(`пароль ${calls++}`)) });
    expect(got).toEqual([{ error: 'the System could not get this data' }, ...Array(3).fill({ error: 'bad request' })]);
    expect(calls).toBe(1);
  });

  it('большой ответ и общий предел входа', async () => {
    const got = ask({ name: 'big' }, { name: 'a' }, { name: 'b' }) as { error?: string }[];
    const sizes = [SANDBOX.answerBytes + 1, 6_000_000, 6_000_000];
    const file = Buffer.alloc(SANDBOX.inputBytes - 10_000_000);
    await make({ runMs: 5000 }).run({ ...job, files: [{ name: 'a', data: file }], onRequest: () => Promise.resolve('x'.repeat(sizes.shift() ?? 0)) });
    expect(got.map((answer) => answer.error)).toEqual(['the answer is too large', undefined, 'no room left for answers in this run']);
  });

  it('запросов больше предела Система не читает, готовит не больше 32 сразу', async () => {
    let calls = 0;
    let now = 0;
    let most = 0;
    const onRequest = async () => {
      calls++;
      most = Math.max(most, ++now);
      await sleep(50);
      now--;
    };
    runner(async ({ folder, put }) => {
      for (let n = 0; n <= SANDBOX.requests; n++) put(`requests/${n}.json`, { name: 'a' });
      while (!existsSync(join(folder, 'answers', `${SANDBOX.requests - 1}.json`))) await sleep(1);
      await sleep(20);
      put('result.json', OK);
    });
    await make({ runMs: 5000 }).run({ ...job, onRequest });
    expect([calls, most]).toEqual([SANDBOX.requests, SANDBOX.requestsAtOnce]);
  });

  it('запуск закончился раньше ответа: обработчик узнаёт об этом, поздний ответ не мешает следующему запуску', async () => {
    let told = false;
    runner(({ put }) => {
      put('requests/0.json', { name: 'slow' });
      put('result.json', OK);
    });
    const sandbox = make();
    const result = await sandbox.run({
      ...job,
      onRequest: async (_, signal) => {
        while (!signal.aborted) await sleep(1);
        told = true;
        return 1;
      },
    });
    await sleep(10);
    expect([result.status, told, inside().length, logs]).toEqual(['ok', true, 0, []]);
  });
});
