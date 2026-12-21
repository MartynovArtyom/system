// Проверка адреса «совместимого» вне частной сети (карточка 3.6, договор #194 7908541601, п. 2): запрещённые сети,
// проверка при сохранении, fetch с проверкой адреса соединения. Сеть — только локальный сервер теста.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAdapter, isModelError } from '@system/models';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPublicUrl, createGuardedFetch, isBlockedAddress, type Resolve } from './model-address.js';

describe('запрещённые адреса', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.5.4',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.168.0.1',
    '198.18.0.1',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::10.0.0.1',
    // Замечание 7914041647 к 3.6 (решение #206 7914475632): IPv4-совместимый вид и 6to4 закрыты целиком.
    '::7f00:1',
    '::127.0.0.1',
    '::a00:1',
    '::8.8.8.8',
    '2002:7f00:1::1',
    '2002:c0a8:101::',
    '2002:808:808::1',
    'не адрес',
  ])('%s — запрещён', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '2003::1', '::1:0:0:1'])('%s — разрешён', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

const table: Record<string, string[]> = {
  'public.test': ['93.184.216.34'],
  'inner.test': ['10.0.0.7'],
  'mixed.test': ['93.184.216.34', '127.0.0.1'],
  'local.test': ['127.0.0.1'],
};
const resolve: Resolve = async (host) => {
  const found = table[host];
  if (!found) throw Object.assign(new Error('нет имени'), { code: 'ENOTFOUND' });
  return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

describe('проверка при сохранении', () => {
  it.each([
    ['https://public.test/v1', null],
    ['https://93.184.216.34/v1', null],
    ['http://public.test/v1', 'bad-request'],
    ['https://u:p@public.test/v1', 'bad-request'],
    ['https://public.test/v1#x', 'bad-request'],
    ['https://inner.test/v1', 'address-refused'],
    ['https://mixed.test/v1', 'address-refused'],
    ['https://[fd00:ec2::254]/', 'address-refused'],
    ['https://none.test/v1', 'address-unresolved'],
    ['не адрес', 'bad-request'],
  ] as const)('%s → %s', async (url, problem) => {
    expect(await checkPublicUrl(url, resolve)).toBe(problem);
  });
});

describe('fetch с проверкой адреса соединения', () => {
  let server: Server;
  let port: number;
  const hits: string[] = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url} ${req.headers['authorization'] ?? ''}`);
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest' });
        res.end();
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1', object: 'model', created: 0, owned_by: 'x' }] }));
        return;
      }
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-two': ['a', 'b'] });
        res.write('part1;');
        setTimeout(() => res.end(`echo:${body}`), 10);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('имя ведёт во внутреннюю сеть — отказ address-refused, до сервера запрос не доходит', async () => {
    hits.length = 0;
    const f = createGuardedFetch({ resolve });
    await expect(f(`http://local.test:${port}/x`)).rejects.toMatchObject({ reason: 'address-refused' });
    await expect(f(`http://mixed.test:${port}/x`)).rejects.toMatchObject({ reason: 'address-refused' });
    expect(hits).toEqual([]);
  });

  it('числовой внутренний адрес — отказ без соединения', async () => {
    hits.length = 0;
    await expect(createGuardedFetch({ resolve })(`http://127.0.0.1:${port}/x`)).rejects.toMatchObject({ reason: 'address-refused' });
    expect(hits).toEqual([]);
  });

  it('разрешённый адрес: метод, заголовки и тело уходят; ответ идёт потоком; соединение — на проверенный адрес', async () => {
    hits.length = 0;
    // Модульный тест: локальный адрес сервера теста считаем разрешённым, остальное — как в Системе.
    const f = createGuardedFetch({ resolve, blocked: (ip) => ip !== '127.0.0.1' && isBlockedAddress(ip) });
    const r = await f(`http://local.test:${port}/echo`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: 'привет' });
    expect([r.status, r.headers.get('content-type'), r.headers.get('x-two')]).toEqual([200, 'text/plain', 'a, b']);
    expect(await r.text()).toBe('part1;echo:привет');
    expect(hits).toEqual(['POST /echo Bearer t']);
  });

  it('переадресация не выполняется', async () => {
    const f = createGuardedFetch({ resolve, blocked: (ip) => ip !== '127.0.0.1' && isBlockedAddress(ip) });
    await expect(f(`http://local.test:${port}/redirect`)).rejects.toThrow(TypeError);
  });

  it('имя не разрешилось — ошибка соединения, не address-refused', async () => {
    const err = await createGuardedFetch({ resolve })(`http://none.test:${port}/x`).catch((e: unknown) => e);
    expect(isModelError(err)).toBe(false);
  });

  it('через адаптер «совместимого»: отказ по адресу доходит причиной address-refused, разрешённый — список моделей', async () => {
    const refused = createAdapter({ provider: 'openai-compatible', key: 'test-key-0000', baseUrl: `http://inner.test:${port}/v1` }, { fetch: createGuardedFetch({ resolve }) });
    const err = await refused.listModels().catch((e: unknown) => e);
    expect([isModelError(err), (err as { reason?: string }).reason]).toEqual([true, 'address-refused']);
    const allowed = createAdapter(
      { provider: 'openai-compatible', key: 'test-key-0000', baseUrl: `http://local.test:${port}/v1` },
      { fetch: createGuardedFetch({ resolve, blocked: (ip) => ip !== '127.0.0.1' && isBlockedAddress(ip) }) },
    );
    expect(await allowed.listModels()).toEqual([{ id: 'm1', name: 'm1' }]);
  });
});
