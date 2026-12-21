// Адрес «совместимого с OpenAI» поставщика вне частной сети (карточка 3.6; договор — #194 7908541601, п. 2).
// Сервер не должен по чужому адресу ходить в свою внутреннюю сеть (SSRF): только https; имя разрешается здесь,
// каждый полученный адрес проверяется, и соединение идёт именно на проверенный адрес (подмена DNS между проверкой
// и запросом не проходит). Частные, локальные, link-local, служебные адреса облака и зарезервированные сети
// отклоняются. Переадресация не выполняется. Только встроенные модули Node: новых зависимостей нет.
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { ModelError } from '@system/models';

const BLOCKED = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, служебные адреса облака (169.254.169.254)
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  // Устаревший IPv4-совместимый вид ::a.b.c.d — весь диапазон, вместе с :: и ::1 (замечание 7914041647 к 3.6, решение #206 7914475632).
  ['::', 96],
  ['fc00::', 7], // частные IPv6, в том числе fd00:ec2::254
  ['fe80::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4: устаревший, может нести любой IPv4 — закрыт целиком (там же)
] as const) {
  BLOCKED.addSubnet(net, bits, 'ipv6');
}

/** IPv4, вложенный в IPv6 (::ffff:a.b.c.d, 64:ff9b::a.b.c.d), — для проверки по правилам IPv4. */
function embeddedV4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const m = /^(?:::ffff:|64:ff9b::)(?:0:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (m?.[1]) return m[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex?.[1] && hex[2]) {
    const a = parseInt(hex[1], 16);
    const b = parseInt(hex[2], 16);
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  return null;
}

/** Адрес нельзя использовать для «совместимого» вне частной сети: внутренний, служебный или зарезервированный. */
export function isBlockedAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return BLOCKED.check(ip, 'ipv4');
  if (v === 6) {
    const v4 = embeddedV4(ip);
    if (v4 !== null) return BLOCKED.check(v4, 'ipv4');
    if (/^(?:::ffff:|64:ff9b::)/i.test(ip)) return true;
    return BLOCKED.check(ip, 'ipv6');
  }
  return true;
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** Разрешение имени в адреса (в тестах подменяется). */
export type Resolve = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export const systemResolve: Resolve = async (hostname) => {
  const all = await dnsLookup(hostname, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

export type PublicUrlProblem = 'bad-request' | 'address-refused' | 'address-unresolved';

/**
 * Проверка адреса при сохранении: https, без имени и пароля, запроса и якоря; имя разрешается, и все его адреса
 * должны быть разрешёнными. Числовой адрес проверяется сам.
 */
export async function checkPublicUrl(raw: string, resolve: Resolve = systemResolve): Promise<PublicUrlProblem | null> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return 'bad-request';
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return 'bad-request';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) return isBlockedAddress(host) ? 'address-refused' : null;
  let found: readonly ResolvedAddress[];
  try {
    found = await resolve(host);
  } catch {
    return 'address-unresolved';
  }
  if (found.length === 0) return 'address-unresolved';
  return found.some((a) => isBlockedAddress(a.address)) ? 'address-refused' : null;
}

/** Ошибка отказа по адресу: адаптер переводит её в причину address-refused. */
class AddressRefused extends Error {
  readonly code = 'ADDRESS_REFUSED';
}

function guardedLookup(resolve: Resolve, blocked: (ip: string) => boolean): LookupFunction {
  return (hostname, options, callback) => {
    const done = callback as (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void;
    const host = hostname.replace(/^\[|\]$/g, '');
    const literal = isIP(host);
    const found: Promise<readonly ResolvedAddress[]> = literal !== 0 ? Promise.resolve([{ address: host, family: literal === 6 ? 6 : 4 }]) : resolve(host);
    found.then(
      (list) => {
        const wanted = options.family === 4 || options.family === 6 ? list.filter((a) => a.family === options.family) : list;
        if (wanted.length === 0) return done(Object.assign(new Error('имя не разрешилось'), { code: 'ENOTFOUND' }), '');
        // Хоть один запрещённый адрес — отказ целиком: имя, которое смотрит и наружу, и внутрь, не используем.
        if (list.some((a) => blocked(a.address))) return done(new AddressRefused('адрес во внутренней сети'), '');
        if (options.all) return done(null, wanted.map((a) => ({ address: a.address, family: a.family })));
        const first = wanted[0] as ResolvedAddress;
        return done(null, first.address, first.family);
      },
      (err: unknown) => done(Object.assign(new Error('имя не разрешилось'), { code: (err as { code?: string }).code ?? 'ENOTFOUND' }), ''),
    );
  };
}

function bodyOf(body: RequestInit['body']): Buffer | string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return body.toString();
  throw new TypeError('тело запроса этого вида не поддерживается');
}

export interface GuardedFetchOptions {
  readonly resolve?: Resolve;
  /** Только для модульных тестов: какой адрес запрещён (по умолчанию isBlockedAddress). */
  readonly blocked?: (ip: string) => boolean;
}

/**
 * fetch для «совместимого» вне частной сети: адрес соединения проверен до подключения (lookup), переадресации нет
 * (ответ 3xx — ошибка), отказ по адресу — ModelError address-refused.
 */
export function createGuardedFetch(options: GuardedFetchOptions = {}): typeof fetch {
  const blocked = options.blocked ?? isBlockedAddress;
  const lookup = guardedLookup(options.resolve ?? systemResolve, blocked);
  const guarded = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = bodyOf(init.body);
    const signal = init.signal ?? undefined;
    const lib = url.protocol === 'https:' ? https : url.protocol === 'http:' ? http : null;
    if (lib === null) return Promise.reject(new TypeError('адрес не http(s)'));
    // Числовой адрес Node соединяет без lookup — проверяем его здесь.
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(literal) !== 0 && blocked(literal)) return Promise.reject(new ModelError('address-refused'));
    return new Promise<Response>((resolveResponse, reject) => {
      const req = lib.request(
        url,
        {
          method,
          headers: Object.fromEntries(headers.entries()),
          lookup,
          // Соединение не берётся из общего пула: каждое проходит проверку адреса.
          agent: false,
          ...(signal ? { signal } : {}),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.destroy();
            reject(new TypeError('переадресация не выполняется'));
            return;
          }
          const out = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const x of v) out.append(k, x);
            else if (v !== undefined) out.set(k, v);
          }
          const empty = status === 204 || status === 304 || method === 'HEAD';
          resolveResponse(
            new Response(empty ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>), { status, statusText: res.statusMessage ?? '', headers: out }),
          );
        },
      );
      req.on('error', (err) => {
        if ((err as { code?: unknown }).code === 'ADDRESS_REFUSED' || err instanceof AddressRefused) reject(new ModelError('address-refused'));
        else reject(err);
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  };
  return guarded as typeof fetch;
}
