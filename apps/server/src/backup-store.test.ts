// Место копий (карточка 2.5, Т01.11): папка целиком, проверка адреса хранилища, S3 по пути с подписью.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BACKUP_NAME, backupName, checkEndpoint, folderStore, objectKey, parseListV2, regionOf, s3Store } from './backup-store.js';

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
    expect(checkEndpoint('http://172.32.0.1')).toMatch(/https/);
    expect(checkEndpoint('http://storage.example.com')).toMatch(/https/);
    expect(checkEndpoint('http://8.8.8.8')).toMatch(/https/);
    expect(checkEndpoint('ftp://x')).toMatch(/https/);
    expect(checkEndpoint('https://u:p@s3.example.com')).toMatch(/имени и пароля/);
    expect(checkEndpoint('https://s3.example.com/?x=1')).toMatch(/запроса/);
    expect(checkEndpoint('не адрес')).toMatch(/не читается/);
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
    await expect(store.put(name, join(dir, 'нет-такого'))).rejects.toThrow();
    expect(await store.list()).toEqual([]);
    expect(await readdir(join(dir, 'b2'))).toEqual([]);
  });

  it('пробная запись: недоступная папка — причина', async () => {
    // На месте папки — файл: создать папку нельзя никому, даже root.
    const blocked = join(dir, 'blocked');
    await writeFile(blocked, 'x');
    await expect(folderStore(join(blocked, 'inner')).probe()).rejects.toThrow(/папка недоступна для записи: ENOTDIR/);
    await expect(folderStore(join(dir, 'ok')).probe()).resolves.toBeUndefined();
    expect(await readdir(join(dir, 'ok'))).toEqual([]);
  });
});

describe('хранилище S3 (заглушка по пути, подпись SigV4)', () => {
  const objects = new Map<string, Buffer>();
  const seen: { method: string; url: string; auth: string; length: string | undefined; sha: string | undefined }[] = [];
  let fail: number | null = null;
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
        return res.end('<Error><Code>AccessDenied</Code></Error>');
      }
      const [, bucket, ...rest] = decodeURIComponent(u.pathname).split('/');
      const key = rest.join('/');
      if (bucket !== 'bk') return res.writeHead(404).end();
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
    expect(seen.every((s) => !s.auth.includes('SECRET'))).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it('отказ хранилища и недоступный адрес — понятная причина', async () => {
    fail = 403;
    const store = s3Store({ kind: 's3', endpoint, bucket: 'bk', prefix: '', accessKeyId: 'AKID', secretAccessKey: 'SECRET' });
    await expect(store.probe()).rejects.toThrow(/пробная запись не прошла: хранилище ответило 403 AccessDenied/);
    fail = null;
    const dead = s3Store({ kind: 's3', endpoint: 'http://127.0.0.1:1', bucket: 'bk', prefix: '', accessKeyId: 'A', secretAccessKey: 'S' });
    await expect(dead.probe()).rejects.toThrow(/хранилище не отвечает/);
  });
});
