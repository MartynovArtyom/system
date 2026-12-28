// Проверка загруженного (карточка 5.8; Т17.14, Т17.22, Т17.24): вид файла, разбор ответа ClamAV, проход проверки,
// карантин. ClamAV здесь — подставной скрипт; настоящий проверен в образе (описание PR).
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Files, FileToCheck, UncheckedFile } from '@system/db';
import { sealBytes } from './file-cipher.js';
import { folderFileStore, listBlobs, type FileStore } from './file-store.js';
import { CHECK_JOB, CHECK_LIMITS, createUploadCheck, SIGNATURES_JOB, type UploadCheck } from './upload-check.js';
import { folderQuarantine } from './upload-quarantine.js';
import { clamScanner, parseScan, type Scanner } from './upload-scanner.js';
import { eicar, keepsPattern, readBase } from './upload-signatures.js';
import { checkContent, contentThreat, isProgram, namedAsProgram, ZIP_LIMITS } from './upload-threat.js';

// ---- Образцы ----

const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]);

/** ZIP с оглавлением: имя → содержимое (сжатое). */
function zip(entries: Record<string, string>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, body] of Object.entries(entries)) {
    const n = Buffer.from(name);
    const data = deflateRawSync(Buffer.from(body));
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(8, 8);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(body.length, 22);
    h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(8, 10);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(at, 42);
    local.push(h, n, data);
    central.push(c, n);
    at += 30 + n.length + data.length;
  }
  return Buffer.concat([...local, ...central]);
}
const types = (x: string): string => `<Types><Override PartName="/word/document.xml" ContentType="${x}"/></Types>`;
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';

/** OLE2: заголовок, записи каталога по 128 байт и хвост. */
function ole(names: readonly string[], tail: Buffer = Buffer.alloc(0), root: Buffer = Buffer.alloc(16)): Buffer {
  const head = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(head);
  const dirs = ['Root Entry', ...names].map((name, i) => {
    const e = Buffer.alloc(128);
    const n = Buffer.from(`${name}\0`, 'utf16le');
    n.copy(e);
    e.writeUInt16LE(n.length, 64);
    if (i === 0) root.copy(e, 80);
    return e;
  });
  return Buffer.concat([head, ...dirs, tail]);
}
function sheet(kind: number, name = 'Лист1'): Buffer {
  const n = Buffer.from(name, 'utf16le');
  const b = Buffer.alloc(12);
  b.writeUInt16LE(0x85, 0);
  b.writeUInt16LE(8 + n.length, 2);
  b.writeUInt32LE(100, 4);
  b[9] = kind;
  b[10] = name.length;
  b[11] = 1;
  return Buffer.concat([b, n, Buffer.alloc(200)]);
}
const MSI = Buffer.from('84100c0000000000c000000000000046', 'hex');

describe('программа под видом документа (Т17.22)', () => {
  it.each<[string, Buffer]>([
    ['Windows', exe],
    ['Linux', Buffer.from('7f454c4602010100', 'hex')],
    ['macOS', Buffer.from('cffaedfe07000001', 'hex')],
    ['составной macOS или класс Java', Buffer.from('cafebabe00000002', 'hex')],
    ['ярлык Windows', Buffer.from('4c0000000114020000000000c000000000000046', 'hex')],
    ['установщик Windows', ole([], Buffer.alloc(0), MSI)],
    ['скрипт', Buffer.from('#!/bin/sh\necho 1')],
    ['скрипт с меткой порядка байтов', Buffer.from('\ufeff#! /usr/bin/env python3\n')],
  ])('%s: названная документом поймана, названная программой — нет', (_n, bytes) => {
    expect(isProgram(bytes)).toBe(true);
    for (const name of ['отчёт.pdf', 'отчёт', 'отчёт.pdf.exe', 'смета.xlsx .sh', '.exe.docx']) expect(contentThreat(bytes, name)).toBe('program');
    for (const name of ['setup.exe', 'Setup.1.2.EXE', 'run.sh', 'libx.so', 'my.app.msi']) expect(contentThreat(bytes, name)).toBeNull();
  });

  it.each<[string, Buffer]>([
    ['пустой', Buffer.alloc(0)],
    ['текст с «MZ»', Buffer.from(`MZ — это не программа${' '.repeat(80)}`)],
    ['текст с #!', Buffer.from('#!важно\nпозвонить')],
    ['PDF', Buffer.from('%PDF-1.7\n\0\0MZ')],
    ['картинка', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
    ['документ Word 97', ole(['WordDocument'])],
  ])('%s — не программа', (_n, bytes) => {
    expect(contentThreat(bytes, 'файл.pdf')).toBeNull();
  });

  it('имя: одно программное расширение — честно, без имени или после документного — нет', () => {
    expect(['a.exe', 'v1.2.exe', 'x.tar.sh'].map(namedAsProgram)).toEqual([true, true, false]);
    expect(['exe', 'a.docx.js', 'a.pdf . exe', 'a.'].map(namedAsProgram)).toEqual([false, false, false, false]);
  });
});

describe('документ с макросом (Т17.22)', () => {
  it.each<[string, Buffer]>([
    ['DOCM', zip({ '[Content_Types].xml': types(DOCX), 'word/vbaProject.bin': 'x' })],
    ['обратные косые и регистр', zip({ 'word\\VBAPROJECT.BIN': 'x' })],
    ['макрос под другим именем части', zip({ '[Content_Types].xml': types('application/vnd.ms-office.vbaProject'), 'word/a.bin': 'x' })],
    ['то же, буква числом', zip({ '[Content_Types].xml': types('application/vnd.ms-office.&#118;ba&#x50;roject') })],
    ['то же в UTF-16', zip({ '[Content_Types].xml': [...types('application/vnd.ms-word.document.macroEnabled.main+xml')].join('\0') })],
    ['лист макросов Excel 4', zip({ 'xl/macrosheets/sheet1.xml': 'x' })],
    ['LibreOffice Basic', zip({ mimetype: 'application/vnd.oasis.opendocument.text', 'META-INF/manifest.xml': 'x', 'Basic/Standard/Module1.xml': 'x' })],
    ['LibreOffice Python', zip({ 'META-INF/manifest.xml': 'x', 'Scripts/python/a.py': 'x' })],
    ['DOC', ole(['WordDocument', 'Macros', '_VBA_PROJECT'])],
    ['XLS', ole(['Workbook', '_VBA_PROJECT_CUR'])],
    ['XLS с листом макросов', ole(['Workbook'], sheet(1))],
    ['PPT', ole(['PowerPoint Document'], Buffer.from('1f00ff031400000002000004' + '0c000000' + '01000000' + '01000000' + '02000000', 'hex'))],
    ['чужие байты перед ZIP', Buffer.concat([Buffer.from('мусор'), zip({ 'word/vbaProject.bin': 'x' })])],
  ])('%s — пойман', (_n, bytes) => {
    expect(contentThreat(bytes, 'отчёт.docx')).toBe('macro');
  });

  it.each<[string, Buffer]>([
    ['DOCX', zip({ '[Content_Types].xml': types(DOCX), 'word/document.xml': 'vbaProject.bin' })],
    ['XLSB без макросов', zip({ '[Content_Types].xml': types('application/vnd.ms-excel.sheet.binary.macroEnabled.main') })],
    ['ODT с пустой папкой', zip({ 'META-INF/manifest.xml': 'x', 'Basic/': '' })],
    ['архив с папкой scripts', zip({ 'scripts/build.sh': 'echo' })],
    ['DOC', ole(['WordDocument'], Buffer.from('_VBA_PROJECT', 'utf16le'))],
    ['XLS', ole(['Workbook'], sheet(0))],
    ['PPT без макросов', ole(['PowerPoint Document'], Buffer.from('1f00ff0314000000020000040c000000' + '01000000' + '00000000' + '02000000', 'hex'))],
    ['оборванный ZIP', zip({ 'word/document.xml': 'x' }).subarray(0, 40)],
    ['оборванный OLE', ole(['Workbook']).subarray(0, 700)],
  ])('%s — чист', (_n, bytes) => {
    expect(contentThreat(bytes, 'отчёт.docx')).toBeNull();
  });

  /** Записи оглавления, которые все указывают на заголовок по смещению at. */
  const pointers = (count: number, at: number, size = 0, method = 8): Buffer => {
    const n = Buffer.from('[Content_Types].xml');
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(size, 20);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(at, 42);
    const one = Buffer.concat([c, n]);
    return Buffer.alloc(one.length * count, one);
  };
  const timed = (bytes: Buffer): { threat: string | null; ms: number } => {
    const from = performance.now();
    const threat = contentThreat(bytes, 'отчёт.docx');
    return { threat, ms: performance.now() - from };
  };

  it('архив из 100 тысяч записей на один заголовок: список типов распакован один раз, доли секунды', () => {
    const heavy = zip({ '[Content_Types].xml': types(DOCX) + ' '.repeat(3_900_000) });
    const { threat, ms } = timed(Buffer.concat([heavy, pointers(100_000, 0)]));
    expect(threat).toBeNull();
    expect(ms).toBeLessThan(1_000);
    // Макрос в том же списке такая куча не прячет.
    expect(contentThreat(Buffer.concat([zip({ '[Content_Types].xml': types('application/vnd.ms-office.vbaProject') }), pointers(100_000, 0)]), 'a.docx')).toBe('macro');
  });

  it('пустая первая запись не прячет настоящий список типов', () => {
    const decoy = zip({ '[Content_Types].xml': types(DOCX) });
    const real = zip({ '[Content_Types].xml': types('application/vnd.ms-office.vbaProject') });
    expect(contentThreat(Buffer.concat([decoy, real]), 'a.docx')).toBe('macro');
    // Оглавление врёт о размере сжатых данных.
    expect(contentThreat(Buffer.concat([pointers(1, 65, 1), real]), 'a.docx')).toBe('macro');
  });

  it('сверх предела — закрыт, а не чист: записей, одного списка типов, всех списков вместе', () => {
    const plain = zip({ 'a.txt': 'x' });
    expect(timed(Buffer.concat([plain, pointers(ZIP_LIMITS.records, 0)])).threat).toBe('archive');
    expect(contentThreat(zip({ '[Content_Types].xml': ' '.repeat(ZIP_LIMITS.typesBytes + 1) }), 'a.docx')).toBe('archive');
    const many = Buffer.concat(Array.from({ length: 5 }, () => zip({ '[Content_Types].xml': ' '.repeat(3_900_000) })));
    expect(timed(many)).toMatchObject({ threat: 'archive' });
    // Обычный архив с сотней документов внутри до предела не доходит.
    const docs = Buffer.concat(Array.from({ length: 100 }, () => zip({ '[Content_Types].xml': types(DOCX), 'word/document.xml': 'x' })));
    expect(contentThreat(docs, 'a.zip')).toBeNull();
  });

  it('длинные имена не умножают работу: признак в начале и в конце имени виден', () => {
    const long = 'a/'.repeat(20_000);
    expect(contentThreat(zip({ [`${long}vbaProject.bin`]: 'x' }), 'a.docx')).toBe('macro');
    expect(contentThreat(zip({ [`xl/macrosheets/${long}`]: 'x' }), 'a.xlsx')).toBe('macro');
    expect(contentThreat(zip({ [long]: 'x' }), 'a.zip')).toBeNull();
  });

  it('разбор идёт в отдельном потоке: ответ тот же; срок и остановка — ошибка, а не «чисто»', async () => {
    const on = new AbortController().signal;
    expect(await checkContent(exe, 'отчёт.pdf', on)).toBe('program');
    expect(await checkContent(zip({ 'word/vbaProject.bin': 'x' }), 'a.docx', on)).toBe('macro');
    expect(await checkContent(Buffer.from('текст'), 'a.txt', on)).toBeNull();
    await expect(checkContent(exe, 'a.pdf', on, 1)).rejects.toThrow('не уложился в срок');
    await expect(checkContent(exe, 'a', AbortSignal.abort())).rejects.toThrow();
  });

  it('случайные байты не роняют разбор', () => {
    for (let i = 0; i < 200; i += 1) {
      const b = randomBytes(600);
      Buffer.from([0x50, 0x4b, i % 2 ? 1 : 3, i % 2 ? 2 : 4]).copy(b, i);
      if (i % 3 === 0) Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(b);
      expect(() => contentThreat(b, 'a')).not.toThrow();
    }
  });
});

describe('ClamAV', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clam-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const tool = async (body: string): Promise<string> => {
    const path = join(dir, 'clamscan');
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
    return path;
  };

  it('ответ: чистый, найденный, ошибка — не ответ; чужие пути не берутся', () => {
    const out = ['/a/1: OK', '/a/2: Eicar-Test-Signature.UNOFFICIAL FOUND', "/a/3: Can't open file ERROR", '/a/4: Win.X-1 FOUND', '/a/4: OK', '/b/9: OK', 'LibClamAV Warning: x'].join('\n');
    expect([...parseScan(out, ['/a/1', '/a/2', '/a/3', '/a/4'])]).toEqual([
      ['/a/1', { clean: true }],
      ['/a/2', { clean: false, signature: 'Eicar-Test-Signature' }],
      ['/a/4', { clean: false, signature: 'Win.X-1' }],
    ]);
  });

  it('паролей Системы в окружении процесса нет', async () => {
    process.env['UPLOAD_CHECK_PROBE'] = 'видно';
    const env = join(dir, 'env');
    await clamScanner('/db', await tool(`env > ${env}; exit 0`)).scan(['/a'], { tempDir: dir });
    delete process.env['UPLOAD_CHECK_PROBE'];
    const seen = (await readFile(env, 'utf8')).split('\n').map((l) => l.split('=')[0]);
    expect(seen.filter((k) => k && !['PATH', 'LC_ALL', 'PWD', 'SHLVL', '_', 'OLDPWD'].includes(k))).toEqual([]);
  });

  it('сбой, срок и остановка — ошибка, а не «чист»', async () => {
    const scan = async (body: string, ms?: number, signal?: AbortSignal): Promise<unknown> => clamScanner('/db', await tool(body), ms).scan(['/a'], { tempDir: dir, signal });
    await expect(scan('echo "/a: OK"; exit 40')).rejects.toThrow('код 40');
    await expect(scan('exit 2')).rejects.toThrow('код 2');
    await expect(scan('exec sleep 5', 100)).rejects.toThrow('убит');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 100);
    await expect(scan('exec sleep 5', undefined, stop.signal)).rejects.toThrow('убит');
    await expect(clamScanner('/db', join(dir, 'нет')).scan(['/a'], { tempDir: dir })).rejects.toThrow('ENOENT');
    expect(await scan('exit 0')).toMatchObject({ verdicts: new Map() });
  });

  it('облегчённый набор: без образцов для программ Windows; заголовок базы', async () => {
    expect(['X;Engine:51-255,Target:1;0;aa', 'X;Target:1;0;aa'].some((l) => keepsPattern('ldb', l))).toBe(false);
    expect(['X;Engine:51-255,Target:0;0;aa', 'X;Target:10;0;aa', 'X;Engine:81-255;0;Target:1'].every((l) => keepsPattern('ldb', l))).toBe(true);
    expect([keepsPattern('ndb', 'X:1:*:aa'), keepsPattern('ndb', 'X:0:*:aa'), keepsPattern('ndb', 'X:10:*:aa')]).toEqual([false, true, true]);
    const base = join(dir, 'daily.cvd');
    await writeFile(base, 'ClamAV-VDB:21 Dec 2026 07-25 +0000:28219:355104:90:x:y:raynman:1797837900'.padEnd(512) + 'данные');
    expect(await readBase(base)).toEqual({ path: base, version: 28219, builtAt: new Date(1797837900_000) });
    await writeFile(base, 'не база');
    expect(await readBase(base)).toBeNull();
    expect(await readBase(join(dir, 'нет'))).toBeNull();
    expect(eicar()).toHaveLength(68);
  });
});

interface Row {
  body: Buffer;
  name: string;
  key: Buffer | null;
  state: 'checking' | 'ready' | 'quarantined';
  checked: boolean;
  createdAt: Date;
  threat?: string;
  signature?: string | null;
}

describe('проход проверки', () => {
  let dir: string;
  let memoryDir: string;
  let store: FileStore;
  let rows: Map<string, Row>;
  let now: number;
  let keys: 'open' | 'closed';
  let scans: { paths: string[]; unpack: boolean }[];
  let answer: (path: string, body: Buffer, unpack: boolean) => string | null | Error;
  let noSignatures: Error | null;
  let queued: string[];
  let told: { reason: string; since: Date }[];
  let logs: string[];
  let check: UploadCheck;
  let queueDown: boolean;
  let builtAt: Date;
  let freeBytes: number;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'check-'));
    memoryDir = await mkdtemp(join(tmpdir(), 'mem-'));
    freeBytes = 10 * 1024 ** 3;
    store = { ...folderFileStore(join(dir, 'files')), freeBytes: async () => freeBytes };
    rows = new Map();
    now = Date.parse('2026-12-22T12:00:00Z');
    keys = 'open';
    scans = [];
    answer = (_p, body) => (body.includes('ВИРУС') ? 'Test.Virus-1' : null);
    noSignatures = null;
    queued = [];
    told = [];
    logs = [];
    queueDown = false;
    builtAt = new Date(now);
    const scanner: Scanner = {
      async scan(paths, { unpack = true }) {
        scans.push({ paths: [...paths], unpack });
        const verdicts = new Map<string, { clean: true } | { clean: false; signature: string }>();
        for (const p of paths) {
          const r = answer(p, await readFile(p), unpack);
          if (r instanceof Error) throw r;
          verdicts.set(p, r === null ? { clean: true } : { clean: false, signature: r });
        }
        return { verdicts, peakKb: 1000 };
      },
    };
    const files: Pick<Files, 'unchecked' | 'toCheck' | 'pass' | 'lost' | 'block'> = {
      unchecked: async (limit, skip = []): Promise<UncheckedFile[]> =>
        [...rows]
          .filter(([id, r]) => !r.checked && r.state !== 'quarantined' && !skip.includes(id))
          .sort(([, a], [, b]) => Number(b.state === 'checking') - Number(a.state === 'checking'))
          .slice(0, limit)
          .map(([id, r]) => ({ id, personal: r.key !== null, fresh: r.state === 'checking', createdAt: r.createdAt })),
      toCheck: async (id): Promise<FileToCheck | null> => {
        const r = rows.get(id);
        return r ? { id, name: r.name, personal: r.key !== null, sizeBytes: r.body.length, key: r.key } : null;
      },
      pass: async (id) => {
        Object.assign(rows.get(id) ?? {}, { state: 'ready', checked: true });
        return null;
      },
      lost: async (id) => void Object.assign(rows.get(id) ?? {}, { state: 'ready' }),
      block: async (id, threat, signature) => {
        Object.assign(rows.get(id) ?? {}, { state: 'quarantined', checked: true, threat, signature });
        return true;
      },
    };
    check = createUploadCheck({
      files: files as Files,
      store,
      quarantine: folderQuarantine(join(dir, 'quarantine'), store, { max: 1000, log: (m) => logs.push(m) }),
      signatures: {
        scanner: async () => {
          if (noSignatures) throw noSignatures;
          return scanner;
        },
        update: async () => builtAt,
      },
      queue: {
        define: () => undefined,
        schedule: async () => undefined,
        enqueue: async (name) => {
          if (queueDown) throw new Error('очередь лежит');
          queued.push(name);
          return 'id';
        },
      },
      notifications: { checkUnavailable: async (reason, since) => void told.push({ reason, since }) },
      keys: { state: async () => keys },
      memoryDir,
      now: () => now,
      log: (m) => logs.push(m),
    });
  });
  afterEach(async () => {
    check.stop();
    await rm(dir, { recursive: true, force: true });
    await rm(memoryDir, { recursive: true, force: true });
  });

  async function add(body: string | Buffer, o: { name?: string; personal?: boolean; old?: boolean; ageMs?: number; absent?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    const bytes = Buffer.from(body);
    const key = o.personal ? randomBytes(32) : null;
    rows.set(id, { body: bytes, name: o.name ?? 'a.txt', key, state: o.old ? 'ready' : 'checking', checked: false, createdAt: new Date(now - (o.ageMs ?? 0)) });
    async function* source(): AsyncGenerator<Buffer> {
      yield bytes;
    }
    if (!o.absent) await store.put(id, key ? sealBytes(source(), key, id) : source());
    return id;
  }
  const run = (): Promise<void> => check.run(new AbortController().signal);
  const state = (id: string): string | undefined => rows.get(id)?.state;
  const inQuarantine = async (): Promise<string[]> => (await listBlobs(join(dir, 'quarantine'))).map((b) => b.id);

  it('чистый открывается; вирус, программа и макрос закрыты и переехали в карантин', async () => {
    const clean = await add('привет');
    const virus = await add('ВИРУС');
    const program = await add(exe, { name: 'смета.pdf' });
    const macro = await add(zip({ 'word/vbaProject.bin': 'x' }), { name: 'счёт.docx' });
    await run();
    expect([clean, virus, program, macro].map(state)).toEqual(['ready', 'quarantined', 'quarantined', 'quarantined']);
    expect([virus, program, macro].map((id) => [rows.get(id)?.threat, rows.get(id)?.signature])).toEqual([['virus', 'Test.Virus-1'], ['program', null], ['macro', null]]);
    expect((await inQuarantine()).sort()).toEqual([virus, program, macro].sort());
    expect((await store.list()).map((b) => b.id)).toEqual([clean]);
    // Все, кого не поймал вид, — одним запуском.
    expect(scans).toHaveLength(1);
    expect(logs.join()).not.toContain('смета');
  });

  it('личный: проверяется расшифрованным в памяти, следов там не остаётся, в карантин уходит зашифрованным', async () => {
    const id = await add('ВИРУС и тайна', { personal: true, name: 'тайна.txt' });
    const ok = await add('просто', { personal: true });
    let modes: number[] = [];
    const before = answer;
    answer = (p, b, u) => {
      expect(p.startsWith(memoryDir)).toBe(true);
      modes = [...modes, b.length];
      return before(p, b, u);
    };
    await run();
    expect([state(id), state(ok)]).toEqual(['quarantined', 'ready']);
    expect(modes).toHaveLength(2);
    expect(await readdir(memoryDir)).toEqual([]);
    expect((await readFile(join(dir, 'quarantine', id.slice(0, 2), id))).includes('тайна')).toBe(false);
  });

  it('личное заперто: личный ждёт без тревоги, остальные проверяются; открыли — проверка ставится сама', async () => {
    keys = 'closed';
    const secret = await add('x', { personal: true, ageMs: 5 * 3600_000 });
    const plain = await add('y');
    await run();
    expect([state(secret), state(plain)]).toEqual(['checking', 'ready']);
    expect(told).toEqual([]);
    await check.tick();
    expect(queued).toEqual([]);
    keys = 'open';
    await check.tick();
    expect(queued).toEqual([CHECK_JOB]);
    await run();
    expect(state(secret)).toBe('ready');
  });

  it('ClamAV не работает: вид всё равно проверен, остальное ждёт и повторяется всё реже; больше часа — уведомление', async () => {
    noSignatures = new Error('сигнатур нет');
    const program = await add(exe, { name: 'a.pdf' });
    const waits = await add('y');
    const since = rows.get(waits)?.createdAt as Date;
    await run();
    expect([state(program), state(waits)]).toEqual(['quarantined', 'checking']);
    expect(told).toEqual([]);
    await check.tick();
    expect(queued).toEqual([]);
    const gaps: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      const from = now;
      do now += 30_000;
      while (!(await check.tick().then(() => queued.length > i)));
      gaps.push((now - from) / 60_000);
      await run();
    }
    expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
    expect(told[0]).toEqual({ reason: 'check', since });
    noSignatures = null;
    now += CHECK_LIMITS.retryMaxMs;
    await run();
    expect(state(waits)).toBe('ready');
    told = [];
    await run();
    expect(told).toEqual([]);
  });

  it('один плохой файл не держит остальных: после общего сбоя — по одному', async () => {
    const good = await add('хороший');
    const bad = await add('ПЛОХОЙ');
    const virus = await add('ВИРУС');
    answer = (_p, b) => (b.includes('ПЛОХОЙ') ? new Error('убит') : b.includes('ВИРУС') ? 'V' : null);
    await run();
    expect([good, bad, virus].map(state)).toEqual(['ready', 'checking', 'quarantined']);
  });

  it('личный архив не распаковался в память — проверяется целиком; не вышло и так — ждёт', async () => {
    const a = await add('архив', { personal: true });
    answer = (_p, _b, unpack) => (unpack ? new Error('места нет') : null);
    await run();
    expect(state(a)).toBe('ready');
    expect(scans.map((s) => s.unpack)).toEqual([true, false]);
    const b = await add('архив', { personal: true });
    answer = () => new Error('места нет');
    await run();
    expect(state(b)).toBe('checking');
  });

  it('загруженное раньше: проверяется, чистое остаётся, пойманное закрывается; новое идёт отдельно и первым', async () => {
    const old = await add('старый', { old: true });
    const oldBad = await add('ВИРУС', { old: true, ageMs: 9e9 });
    const fresh = await add('новый');
    await run();
    expect([old, oldBad, fresh].map(state)).toEqual(['ready', 'quarantined', 'ready']);
    expect(scans[0]?.paths[0]).toBe(store.pathOf(fresh));
    expect(told).toEqual([]);
  });

  it('байтов нет на месте: проверка идёт дальше и к нему не возвращается; удалённый не повторяется', async () => {
    const lost = await add('x', { absent: true });
    const ok = await add('y');
    await run();
    expect([state(lost), rows.get(lost)?.checked, state(ok)]).toEqual(['ready', false, 'ready']);
    const lines = logs.length;
    await run();
    expect(logs).toHaveLength(lines);
    answer = () => new Error('сбой');
    const gone = await add('z');
    await run();
    rows.delete(gone);
    now += 3600_000;
    await check.tick();
    expect(queued).toHaveLength(1);
    await run();
    await check.tick();
    expect(queued).toHaveLength(1);
  });

  it('карантин полон: байты стёрты, запись остаётся', async () => {
    const a = await add(`ВИРУС${'a'.repeat(600)}`);
    const b = await add(`ВИРУС${'b'.repeat(600)}`);
    await run();
    expect([state(a), state(b)]).toEqual(['quarantined', 'quarantined']);
    expect(await inQuarantine()).toHaveLength(1);
    expect(await store.list()).toEqual([]);
    expect(logs.some((l) => l.includes('карантин полон'))).toBe(true);
  });

  it('задание одно, пока не началось; очередь не приняла — повтор позже; прерванный проход продолжится', async () => {
    await add('x');
    check.kick();
    check.kick();
    expect(queued).toEqual([CHECK_JOB]);
    await run();
    queueDown = true;
    check.kick();
    await new Promise((r) => setImmediate(r));
    queueDown = false;
    await check.tick();
    expect(queued).toHaveLength(2);
    const stop = new AbortController();
    stop.abort();
    const id = await add('y');
    await check.run(stop.signal);
    expect(state(id)).toBe('checking');
    await check.tick();
    expect(queued).toHaveLength(3);
  });

  it('сигнатуры старше недели — уведомление; мало места — не качаются', async () => {
    await check.refresh(new AbortController().signal);
    expect(told).toEqual([]);
    builtAt = new Date(now - CHECK_LIMITS.signaturesAgeMs - 1);
    await check.refresh(new AbortController().signal);
    expect(told).toEqual([{ reason: 'signatures', since: builtAt }]);
    freeBytes = 1024 ** 3;
    await check.refresh(new AbortController().signal);
    expect(told).toHaveLength(1);
    expect(SIGNATURES_JOB).toBe('files.signatures');
  });
});
