// Заглушка хранилища с интерфейсом S3 для приёмочных тестов копий (карточка 2.0, блок 3а; решение тимлида —
// #74, комментарий 7701033320: простой HTTP-сервер в тесте, подпись не проверяет, MinIO не брать).
// Без зависимостей: node:http. Адресация по пути (http://<адрес>:<порт>/<корзина>/<ключ>), только http.
// Понимает то, чем пользуются клиенты S3 при записи и чтении копии:
//   PUT объекта (в том числе тело aws-chunked с подписями частей и хвостом контрольной суммы), копирование
//   (PUT с x-amz-copy-source — так делается «переименование»), GET и HEAD объекта, DELETE объекта,
//   удаление пачкой (POST ?delete), список ListObjectsV2 (GET /<корзина>?list-type=2&prefix=…) и старый список,
//   HEAD и GET корзины, загрузку частями (POST ?uploads, PUT ?partNumber&uploadId, POST ?uploadId, DELETE ?uploadId).
// Корзины создаются сами при первой записи; в существующую корзину можно писать сразу (ensureBucket).
// Адрес, который тест вписывает в место копий Системы, — тот же, что у SMTP-приёмника (hostForSystem):
// Система в CI идёт в контейнере docker compose и видит машину тестов по адресу моста docker.

import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostForSystem } from '../../stage1/support/smtp';

export type StubObject = { body: Buffer; lastModified: Date; etag: string };

export type S3Stub = {
  /** Адрес для поля «адрес» места копий: http://<адрес машины для Системы>:<порт>. */
  endpoint: string;
  port: number;
  /** Объекты по корзине: ключ → объект. */
  buckets: Map<string, Map<string, StubObject>>;
  /** Сколько запросов пришло (любых). */
  requests: { method: string; path: string; query: string }[];
  ensureBucket(name: string): void;
  /** Ключи корзины с префиксом, по порядку. */
  keys(bucket: string, prefix?: string): string[];
  get(bucket: string, key: string): StubObject | undefined;
  close(): Promise<void>;
};

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const etagOf = (b: Buffer) => `"${createHash('md5').update(b).digest('hex')}"`;

/** Тело aws-chunked: «<hex>[;chunk-signature=…]\r\n<данные>\r\n» … «0…\r\n[хвост]\r\n». */
function decodeAwsChunked(raw: Buffer): Buffer {
  const out: Buffer[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const eol = raw.indexOf('\r\n', pos);
    if (eol < 0) break;
    const size = parseInt(raw.subarray(pos, eol).toString('latin1').split(';')[0]!.trim(), 16);
    if (!Number.isFinite(size)) throw new Error('aws-chunked: неверный размер части');
    if (size === 0) break;
    out.push(raw.subarray(eol + 2, eol + 2 + size));
    pos = eol + 2 + size + 2;
  }
  return Buffer.concat(out);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(parts);
      const sha = String(req.headers['x-amz-content-sha256'] ?? '');
      const enc = String(req.headers['content-encoding'] ?? '');
      resolve(sha.startsWith('STREAMING-') || enc.includes('aws-chunked') ? decodeAwsChunked(raw) : raw);
    });
    req.on('error', reject);
  });
}

function sendXml(res: ServerResponse, status: number, xml: string, headers: Record<string, string> = {}): void {
  const body = `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`;
  res.writeHead(status, { 'content-type': 'application/xml', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, code: string, method: string): void {
  if (method === 'HEAD') {
    res.writeHead(status);
    res.end();
    return;
  }
  sendXml(res, status, `<Error><Code>${code}</Code><Message>${code}</Message><RequestId>stub</RequestId></Error>`);
}

export async function startS3Stub(): Promise<S3Stub> {
  const buckets = new Map<string, Map<string, StubObject>>();
  const uploads = new Map<string, { bucket: string; key: string; parts: Map<number, Buffer> }>();
  const requests: S3Stub['requests'] = [];
  const bucket = (name: string) => {
    let b = buckets.get(name);
    if (!b) buckets.set(name, (b = new Map()));
    return b;
  };
  const keys = (b: string, prefix = '') => [...(buckets.get(b)?.keys() ?? [])].filter((k) => k.startsWith(prefix)).sort();

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://stub');
    requests.push({ method, path: url.pathname, query: url.search });
    const segs = url.pathname.split('/').filter((_, i) => i > 0);
    const bucketName = decodeURIComponent(segs[0] ?? '');
    const key = segs.slice(1).map(decodeURIComponent).join('/');
    const q = url.searchParams;
    const body = await readBody(req);
    if (!bucketName) {
      // ListBuckets
      const list = [...buckets.keys()].map((n) => `<Bucket><Name>${xmlEscape(n)}</Name><CreationDate>${new Date().toISOString()}</CreationDate></Bucket>`).join('');
      sendXml(res, 200, `<ListAllMyBucketsResult><Buckets>${list}</Buckets></ListAllMyBucketsResult>`);
      return;
    }
    const b = bucket(bucketName);

    if (!key) {
      if (method === 'HEAD' || (method === 'PUT' && body.length === 0)) {
        res.writeHead(200);
        res.end();
        return;
      }
      if (method === 'POST' && q.has('delete')) {
        const deleted = [...body.toString('utf8').matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) =>
          m[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'),
        );
        for (const k of deleted) b.delete(k);
        sendXml(res, 200, `<DeleteResult>${deleted.map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`).join('')}</DeleteResult>`);
        return;
      }
      if (method === 'GET') {
        const prefix = q.get('prefix') ?? '';
        const items = keys(bucketName, prefix)
          .map((k) => {
            const o = b.get(k)!;
            return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${o.lastModified.toISOString()}</LastModified><ETag>${xmlEscape(o.etag)}</ETag><Size>${o.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
          })
          .join('');
        const count = keys(bucketName, prefix).length;
        const v2 = q.get('list-type') === '2' ? `<KeyCount>${count}</KeyCount>` : '';
        sendXml(res, 200, `<ListBucketResult><Name>${xmlEscape(bucketName)}</Name><Prefix>${xmlEscape(prefix)}</Prefix>${v2}<MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
        return;
      }
      sendError(res, 405, 'MethodNotAllowed', method);
      return;
    }

    if (method === 'POST' && q.has('uploads')) {
      const id = randomUUID();
      uploads.set(id, { bucket: bucketName, key, parts: new Map() });
      sendXml(res, 200, `<InitiateMultipartUploadResult><Bucket>${xmlEscape(bucketName)}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }
    if (method === 'PUT' && q.has('uploadId')) {
      const up = uploads.get(q.get('uploadId')!);
      if (!up) return sendError(res, 404, 'NoSuchUpload', method);
      up.parts.set(Number(q.get('partNumber')), body);
      res.writeHead(200, { etag: etagOf(body) });
      res.end();
      return;
    }
    if (method === 'POST' && q.has('uploadId')) {
      const up = uploads.get(q.get('uploadId')!);
      if (!up) return sendError(res, 404, 'NoSuchUpload', method);
      const whole = Buffer.concat([...up.parts.entries()].sort((x, y) => x[0] - y[0]).map(([, p]) => p));
      const obj = { body: whole, lastModified: new Date(), etag: etagOf(whole) };
      bucket(up.bucket).set(up.key, obj);
      uploads.delete(q.get('uploadId')!);
      sendXml(res, 200, `<CompleteMultipartUploadResult><Bucket>${xmlEscape(up.bucket)}</Bucket><Key>${xmlEscape(up.key)}</Key><ETag>${xmlEscape(obj.etag)}</ETag></CompleteMultipartUploadResult>`);
      return;
    }
    if (method === 'DELETE' && q.has('uploadId')) {
      uploads.delete(q.get('uploadId')!);
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'PUT') {
      const copy = req.headers['x-amz-copy-source'];
      if (typeof copy === 'string' && copy) {
        const src = decodeURIComponent(copy.split('?')[0]!).replace(/^\//, '');
        const slash = src.indexOf('/');
        const from = buckets.get(src.slice(0, slash))?.get(src.slice(slash + 1));
        if (!from) return sendError(res, 404, 'NoSuchKey', method);
        const obj = { body: from.body, lastModified: new Date(), etag: from.etag };
        b.set(key, obj);
        sendXml(res, 200, `<CopyObjectResult><LastModified>${obj.lastModified.toISOString()}</LastModified><ETag>${xmlEscape(obj.etag)}</ETag></CopyObjectResult>`);
        return;
      }
      const obj = { body, lastModified: new Date(), etag: etagOf(body) };
      b.set(key, obj);
      res.writeHead(200, { etag: obj.etag });
      res.end();
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      const obj = b.get(key);
      if (!obj) return sendError(res, 404, 'NoSuchKey', method);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': obj.body.length,
        etag: obj.etag,
        'last-modified': obj.lastModified.toUTCString(),
      });
      res.end(method === 'HEAD' ? undefined : obj.body);
      return;
    }
    if (method === 'DELETE') {
      b.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    sendError(res, 405, 'MethodNotAllowed', method);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendError(res, 500, 'InternalError', req.method ?? 'GET');
      else res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    endpoint: `http://${hostForSystem()}:${port}`,
    port,
    buckets,
    requests,
    ensureBucket: (name) => void bucket(name),
    keys,
    get: (b, k) => buckets.get(b)?.get(k),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
