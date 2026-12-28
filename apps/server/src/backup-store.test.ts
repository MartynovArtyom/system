// Место копий (карточка 2.5, Т01.11): папка целиком, проверка адреса хранилища, S3 по пути с подписью.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_NAME,
  TARGET_REASON_CODES,
  TargetError,
  backupName,
  checkEndpoint,
  folderStore,
  objectKey,
  parseListV2,
  regionOf,
  s3Store,
  storageRefusal,
} from './backup-store.js';

// Подмена чтения пробного файла — только для проверки кода folder-mismatch; иначе — настоящее чтение.
const fsSwap = vi.hoisted(() => ({ probeReadsGarbage: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (async (...args: Parameters<typeof real.readFile>) =>
      fsSwap.probeReadsGarbage && String(args[0]).includes('.probe-') ? 'не то' : real.readFile(...args)) as typeof real.readFile,
  };
});

/** Код причины, подробность и фраза отказа (карточка 2.12). */
async function reasonOf(p: Promise<unknown>): Promise<{ code: string; detail: string | undefined; message: string }> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TargetError);
  const t = err as TargetError;
  return { code: t.reasonCode, detail: t.detail, message: t.message };
}

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('имя копии и ключ объекта', () => {
  it('имя: YYYYMMDDTHHMMSSZ-<полный хеш>.dump', () => {
    const name = backupName(new Date('2026-12-14T03:00:05.123Z'), SHA);
    expect(name).toBe(`20261214T030005Z-${SHA}.dump`);
    expect(BACKUP_NAME.test(name)).toBe(true);
    expect(BACKUP_NAME.test('20261214T030005Z-abc.dump')).toBe(false);
    // Версия бывает и SHA-256 (64 знака, как FULL_SHA сервера): такая копия тоже своя.
    const sha256 = 'ab'.repeat(32);
    const long = backupName(new Date('2026-12-14T03:00:05Z'), sha256);
    expect(BACKUP_NAME.test(long)).toBe(true);
    expect(BACKUP_NAME.test(`20261214T030005Z-${'ab'.repeat(26)}.dump`)).toBe(false);
  });

  it('ключ = префикс без крайних слешей + / + имя', () => {
    expect(objectKey('', 'a.dump')).toBe('a.dump');
    expect(objectKey('/sys/backups/', 'a.dump')).toBe('sys/backups/a.dump');
    expect(objectKey('x', 'a.dump')).toBe('x/a.dump');
  });
});

describe('адрес хранилища (#130 7701152559, п. 7)', () => {
  it('https — любой; http — только localhost и частные сети числом', () => {
    expect(checkEndpoint('https://s3.eu-central-1.amazonaws.com')).toBeNull();
    expect(checkEndpoint('http://localhost:9000')).toBeNull();
    expect(checkEndpoint('http://127.0.0.1:9000')).toBeNull();
    expect(checkEndpoint('http://172.17.0.1:9000')).toBeNull();
    expect(checkEndpoint('http://10.1.2.3')).toBeNull();
    expect(checkEndpoint('http://192.168.0.5')).toBeNull();
    expect(checkEndpoint('http://[::1]:9000')).toBeNull();
    expect(checkEndpoint('http://172.32.0.1')).toMatchObject({ code: 'endpoint-http-public', reason: expect.stringMatching(/https/) });
    expect(checkEndpoint('http://storage.example.com')?.code).toBe('endpoint-http-public');
    expect(checkEndpoint('http://8.8.8.8')?.code).toBe('endpoint-http-public');
    expect(checkEndpoint('ftp://x')).toMatchObject({ code: 'endpoint-scheme', reason: expect.stringMatching(/https/) });
    expect(checkEndpoint('https://u:p@s3.example.com')).toMatchObject({ code: 'endpoint-credentials', reason: expect.stringMatching(/имени и пароля/) });
    expect(checkEndpoint('https://s3.example.com/?x=1')).toMatchObject({ code: 'endpoint-query', reason: expect.stringMatching(/запроса/) });
    expect(checkEndpoint('https://s3.example.com/#x')?.code).toBe('endpoint-query');
    expect(checkEndpoint('не адрес')).toMatchObject({ code: 'endpoint-unreadable', reason: expect.stringMatching(/не читается/) });
  });

  it('регион подписи из имени узла, иначе us-east-1', () => {
    expect(regionOf('https://s3.eu-central-1.amazonaws.com')).toBe('eu-central-1');
    expect(regionOf('https://s3.us-west-004.backblazeb2.com')).toBe('us-west-004');
    expect(regionOf('https://acc.r2.cloudflarestorage.com')).toBe('us-east-1');
    expect(regionOf('http://127.0.0.1:9000')).toBe('us-east-1');
  });

  it('разбор списка ListObjectsV2 с продолжением', () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>
      <Contents><Key>p/a&amp;b.dump</Key><Size>12</Size></Contents><Contents><Key>p/c.dump</Key><Size>3</Size></Contents>
      <NextContinuationToken>tok&amp;1</NextContinuationToken></ListBucketResult>`;
    expect(parseListV2(xml)).toEqual({ items: [{ key: 'p/a&b.dump', size: 12 }, { key: 'p/c.dump', size: 3 }], next: 'tok&1' });
    expect(parseListV2('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>')).toEqual({ items: [], next: null });
  });
});

describe('папка на сервере', () => {
  let dir: string;
  let src: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'store-'));
    src = join(dir, 'src.bin');
  });
  afterAll(async () => rm(dir, { recursive: true, force: true }));

  it('список стёртого лежит своей папкой и среди копий не показывается (карточка 7.11)', async () => {
    const target = join(dir, 'with-removals');
    const store = folderStore(target);
    await writeFile(src, '{}');
    expect(await store.listRemovals('o1')).toEqual([]);
    for (const n of ['00000002', '00000001']) await store.put(`removals/o1/${n}.jsonl`, src);
    await writeFile(join(target, 'removals', 'o1', 'чужой.txt'), 'y');
    expect(await store.listRemovals('o1')).toEqual([1, 2]);
    expect(await store.readRemovals('o1', 1)).toBe('{}');
    await expect(store.readRemovals('o1', 3)).rejects.toThrow(/не прочитан/);
    expect(await store.listRemovals('o2')).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect((await readdir(join(target, 'removals', 'o1'))).filter((n) => n.endsWith('.part'))).toEqual([]);
  });

  it('кладёт целиком (через временное имя), перечисляет только копии, удаляет', async () => {
    const target = join(dir, 'backups');
    const store = folderStore(target);
    await writeFile(src, 'x'.repeat(100));
    const name = backupName(new Date('2026-12-14T03:00:00Z'), SHA);
    await store.put(name, src);
    await writeFile(join(target, 'чужой.txt'), 'y');
    expect(await store.list()).toEqual([{ name, sizeBytes: 100 }]);
    expect((await readdir(target)).filter((n) => n.endsWith('.part'))).toEqual([]);
    await store.remove(name);
    expect(await store.list()).toEqual([]);
  });

  it('сбой записи не оставляет копию под её именем', async () => {
    const store = folderStore(join(dir, 'b2'));
    const name = backupName(new Date('2026-12-14T04:00:00Z'), SHA);
    expect(await reasonOf(store.put(name, join(dir, 'нет-такого')))).toMatchObject({ code: 'folder-not-writable', detail: 'ENOENT' });
    expect(await store.list()).toEqual([]);
    expect(await readdir(join(dir, 'b2'))).toEqual([]);
  });

  it('пробная запись: недоступная папка — причина', async () => {
    // На месте папки — файл: создать папку нельзя никому, даже root.
    const blocked = join(dir, 'blocked');
    await writeFile(blocked, 'x');
    expect(await reasonOf(folderStore(join(blocked, 'inner')).probe())).toEqual({
      code: 'folder-not-writable',
      detail: 'ENOTDIR',
      message: 'папка недоступна для записи (ENOTDIR)',
    });
    expect(await reasonOf(folderStore(join(blocked, 'inner')).list())).toMatchObject({ code: 'folder-not-writable', detail: 'ENOTDIR' });
    await expect(folderStore(join(dir, 'ok')).probe()).resolves.toBeUndefined();
    expect(await readdir(join(dir, 'ok'))).toEqual([]);
  });

  it('пробная запись: прочитано не то, что записано — folder-mismatch', async () => {
    fsSwap.probeReadsGarbage = true;
    try {
      expect(await reasonOf(folderStore(join(dir, 'mm')).probe())).toMatchObject({ code: 'folder-mismatch', detail: undefined });
    } finally {
      fsSwap.probeReadsGarbage = false;
    }
    expect(await readdir(join(dir, 'mm'))).toEqual([]);
  });
});

describe('хранилище S3 (заглушка по пути, подпись SigV4)', () => {
  const objects = new Map<string, Buffer>();
  const seen: { method: string; url: string; auth: string; length: string | undefined; sha: string | undefined }[] = [];
  let fail: number | null = null;
  let failCode = 'AccessDenied';
  let garbleReads = false;
  let server: Server;
  let endpoint: string;

  const body = (req: IncomingMessage): Promise<Buffer> =>
    new Promise((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      seen.push({ method: req.method ?? '', url: u.pathname + u.search, auth: String(req.headers.authorization ?? ''), length: req.headers['content-length'], sha: req.headers['x-amz-content-sha256'] as string | undefined });
      if (fail !== null) {
        res.writeHead(fail, { 'content-type': 'application/xml' });
        return res.end(`<Error><Code>${failCode}</Code></Error>`);
      }
      const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
      const key = rest.join('/');
      if (bucket !== 'bk') {
        res.writeHead(404, { 'content-type': 'application/xml' });
        return res.end('<Error><Code>NoSuchBucket</Code></Error>');
      }
      if (req.method === 'PUT') {
        objects.set(key, await body(req));
        return res.writeHead(200).end();
      }
      if (req.method === 'GET' && key === '') {
        const prefix = u.searchParams.get('prefix') ?? '';
        const items = [...objects.entries()].filter(([k]) => k.startsWith(prefix));
        const xml = `<ListBucketResult><IsTruncated>false</IsTruncated>${items.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join('')}</ListBucketResult>`;
        res.writeHead(200, { 'content-type': 'application/xml' });
        return res.end(xml);
      }
      if (req.method === 'GET') {
        const v = objects.get(key);
        if (v && garbleReads) return res.writeHead(200).end('не то');
        return v ? res.writeHead(200).end(v) : res.writeHead(404).end();
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        return res.writeHead(204).end();
      }
      res.writeHead(405).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => new Promise<void>((r) => server.close(() => r())));

  it('пробная запись и чтение, копия кладётся потоком с длиной, список по префиксу, удаление', async () => {
    const store = s3Store({ kind: 's3', endpoint, bucket: 'bk', prefix: '/sys/', accessKeyId: 'AKID', secretAccessKey: 'SECRET' });
    await store.probe();
    expect([...objects.keys()]).toEqual([]); // проба за собой убирает
    const dir = await mkdtemp(join(tmpdir(), 's3-'));
    const file = join(dir, 'f');
    await writeFile(file, 'z'.repeat(2048));
    const name = backupName(new Date('2026-12-14T03:00:00Z'), SHA);
    await store.put(name, file);
    const put = seen.find((s) => s.method === 'PUT' && s.url.endsWith(name));
    expect(put?.url).toBe(`/bk/sys/${name}`);
    expect(put?.length).toBe('2048');
    expect(put?.sha).toBe('UNSIGNED-PAYLOAD');
    expect(put?.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/);
    objects.set('sys/не-копия.txt', Buffer.from('x'));
    expect(await store.list()).toEqual([{ name, sizeBytes: 2048 }]);
    await store.remove(name);
    expect(await store.list()).toEqual([]);
    // Файлы людей (5.2) — под files/, в списке копий их нет, удаление копий их не касается.
    const fileId = '0f0e0d0c-0b0a-4909-8807-060504030201';
    await store.putFile(fileId, file);
    expect([...objects.keys()]).toContain(`sys/files/${fileId}`);
    objects.set('sys/files/чужое', Buffer.from('x'));
    expect(await store.listFiles()).toEqual(new Set([fileId]));
    expect(await store.list()).toEqual([]);
    expect(seen.filter((s) => s.url.includes('list-type')).every((s) => s.url.includes('delimiter=%2F'))).toBe(true);
    expect(seen.every((s) => !s.auth.includes('SECRET'))).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it('список стёртого — под removals/ своего списка (карточка 7.11)', async () => {
    const store = s3Store({ kind: 's3', endpoint, bucket: 'bk', prefix: '/list/', accessKeyId: 'AKID', secretAccessKey: 'SECRET' });
    const dir = await mkdtemp(join(tmpdir(), 's3-list-'));
    const file = join(dir, 'f');
    await writeFile(file, '{}');
    for (const n of ['00000002', '00000001']) await store.put(`removals/o1/${n}.jsonl`, file);
    expect([...objects.keys()]).toContain('list/removals/o1/00000001.jsonl');
    expect(await store.listRemovals('o1')).toEqual([1, 2]);
    expect(await store.readRemovals('o1', 1)).toBe('{}');
    await expect(store.readRemovals('o1', 3)).rejects.toThrow(/не прочитан/);
    expect(await store.listRemovals('o2')).toEqual([]);
    expect(await store.list()).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it('отказ хранилища и недоступный адрес — код причины и подробность', async () => {
    const store = s3Store({ kind: 's3', endpoint, bucket: 'bk', prefix: '', accessKeyId: 'AKID', secretAccessKey: 'SECRET' });
    fail = 403;
    expect(await reasonOf(store.probe())).toEqual({
      code: 'storage-access-denied',
      detail: '403 AccessDenied',
      message: 'пробная запись не прошла: хранилище ответило (403 AccessDenied)',
    });
    fail = 500;
    failCode = 'InternalError';
    expect(await reasonOf(store.probe())).toMatchObject({ code: 'storage-refused', detail: '500 InternalError' });
    fail = null;
    failCode = 'AccessDenied';
    const other = s3Store({ kind: 's3', endpoint, bucket: 'nobkt', prefix: '', accessKeyId: 'AKID', secretAccessKey: 'SECRET' });
    expect(await reasonOf(other.probe())).toMatchObject({ code: 'storage-no-bucket', detail: '404 NoSuchBucket' });
    garbleReads = true;
    try {
      expect(await reasonOf(store.probe())).toMatchObject({ code: 'storage-mismatch', detail: undefined });
    } finally {
      garbleReads = false;
    }
    const dead = s3Store({ kind: 's3', endpoint: 'http://127.0.0.1:1', bucket: 'bk', prefix: '', accessKeyId: 'A', secretAccessKey: 'S' });
    expect(await reasonOf(dead.probe())).toMatchObject({ code: 'storage-no-answer', message: expect.stringMatching(/хранилище не отвечает/) });
    const dir = await mkdtemp(join(tmpdir(), 's3-dead-'));
    await writeFile(join(dir, 'f'), 'x');
    expect(await reasonOf(dead.put(backupName(new Date(), SHA), join(dir, 'f')))).toMatchObject({ code: 'storage-no-answer', detail: 'ECONNREFUSED' });
    fail = 403;
    expect(await reasonOf(store.put(backupName(new Date(), SHA), join(dir, 'f')))).toMatchObject({ code: 'storage-access-denied', detail: '403 AccessDenied' });
    fail = null;
    await rm(dir, { recursive: true, force: true });
  });

  it('код отказа по ответу S3: доступ, корзина, прочее', () => {
    expect(storageRefusal('x', 403, undefined).reasonCode).toBe('storage-access-denied');
    expect(storageRefusal('x', 401, undefined).reasonCode).toBe('storage-access-denied');
    expect(storageRefusal('x', 400, 'InvalidAccessKeyId').reasonCode).toBe('storage-access-denied');
    expect(storageRefusal('x', 403, 'SignatureDoesNotMatch').reasonCode).toBe('storage-access-denied');
    expect(storageRefusal('x', 404, 'NoSuchBucket')).toMatchObject({ reasonCode: 'storage-no-bucket', detail: '404 NoSuchBucket' });
    expect(storageRefusal('x', 503, undefined)).toMatchObject({ reasonCode: 'storage-refused', detail: '503' });
    expect(TARGET_REASON_CODES).toHaveLength(7);
  });
});
