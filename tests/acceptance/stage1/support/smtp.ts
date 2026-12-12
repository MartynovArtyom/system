// Тестовый SMTP-приёмник внутри прогона (карточка 1.0, пункт 3, карточка 1.4).
// Решение тимлида: письмо ловится приёмником в самом тесте, без внешних сервисов и без новых зависимостей,
// поэтому здесь небольшой SMTP-сервер на node:net и node:tls: EHLO/HELO, STARTTLS, AUTH PLAIN и LOGIN,
// MAIL, RCPT, DATA, RSET, NOOP, QUIT.
//
// Правило Системы (решение тимлида в #39): имя и ключ почты уходят только по шифрованному соединению,
// проверка сертификата сервера всегда включена. Поэтому приёмник по умолчанию объявляет STARTTLS
// с самоподписанным сертификатом, который создаётся при запуске (openssl на машине тестов, без зависимостей);
// Мастер вводит этот сертификат в поле настроек почты «сертификат сервера (PEM)». AUTH объявляется только
// после STARTTLS. Приёмник с { tls: 'none' } шифрования не предлагает и объявляет AUTH сразу: по нему
// тест видит, что Система туда имя и ключ не отправляет. Приёмник запоминает, с каким именем и ключом
// Система вошла и было ли соединение шифрованным, — по нему тест строки Т01.14 видит, что после замены
// ключа письмо ушло с новым.
//
// Адрес, который тест вписывает в настройки почты Системы: TEST_SMTP_HOST, иначе адрес моста docker
// на этой машине (Система в CI идёт в контейнере docker compose и видит машину по нему), иначе первый
// внешний IPv4, иначе 127.0.0.1. Приёмник слушает все адреса. Этот адрес вписан в сертификат (SAN).

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, isIP, type Server, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';

export type Mail = {
  authUser: string | undefined;
  authPass: string | undefined;
  /** Письмо пришло по соединению после STARTTLS. */
  secure: boolean;
  from: string;
  to: string[];
  /** Письмо целиком, как пришло после DATA. */
  raw: string;
  /** Текст письма: заголовки и части, base64 и quoted-printable раскодированы. */
  text: string;
};

/** Попытка входа на приёмник: что Система прислала в AUTH и было ли соединение шифрованным. */
export type AuthAttempt = { user: string | undefined; pass: string | undefined; secure: boolean };

export type Receiver = {
  host: string;
  port: number;
  /** Сертификат приёмника (PEM) для поля «сертификат сервера»; пустая строка у приёмника без шифрования. */
  certPem: string;
  mails: Mail[];
  auths: AuthAttempt[];
  /** Сколько раз к приёмнику подключались. */
  connections: number;
  /** Ждёт письмо на адрес to, пришедшее после индекса since. */
  waitFor(to: string, since?: number, timeoutMs?: number): Promise<Mail>;
  close(): Promise<void>;
};

export function hostForSystem(): string {
  const fromEnv = process.env.TEST_SMTP_HOST?.trim();
  if (fromEnv) return fromEnv;
  const nets = networkInterfaces();
  const v4 = (names: string[]) =>
    names.flatMap((n) => (nets[n] ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address));
  const names = Object.keys(nets);
  const bridge = v4(names.filter((n) => n === 'docker0' || n.startsWith('br-')));
  if (bridge.length > 0) return bridge[0]!;
  const any = v4(names);
  return any[0] ?? '127.0.0.1';
}

function decodeQuotedPrintable(s: string): string {
  const bytes = s.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** Раскодирует части письма достаточно, чтобы найти в нём ссылку и текст. */
export function decodeMail(raw: string): string {
  // Раскодированные части идут первыми: ссылку ищут в них, сырое письмо — в конце, на крайний случай.
  const out: string[] = [];
  const parts = raw.split(/\r?\n--[^\r\n]+\r?\n/);
  for (const part of [raw, ...parts]) {
    const split = part.search(/\r?\n\r?\n/);
    if (split < 0) continue;
    const headers = part.slice(0, split);
    const body = part.slice(split).trim();
    if (/content-transfer-encoding:\s*base64/i.test(headers)) {
      out.push(Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8'));
    } else if (/content-transfer-encoding:\s*quoted-printable/i.test(headers)) {
      out.push(decodeQuotedPrintable(body));
    }
  }
  out.push(raw.replace(/=\r?\n/g, ''));
  return out.join('\n');
}

/** Первая ссылка в письме, переведённая на адрес проверяемой Системы (BASE_URL): берётся путь и запрос. */
export function linkFrom(mail: Mail, base: string): string {
  const urls = mail.text.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
  const link = urls.find((u) => !/\.(png|svg|jpe?g|gif|css)(\?|$)/i.test(u));
  if (!link) throw new Error(`в письме нет ссылки; начало письма: ${mail.text.slice(0, 300)}`);
  const u = new URL(link.replace(/&amp;/g, '&'));
  return new URL(u.pathname + u.search + u.hash, base).toString();
}

type Cert = { cert: string; key: string };
const certs = new Map<string, Cert>();

/** Самоподписанный сертификат на адрес host (и 127.0.0.1, localhost), один на процесс и адрес. */
function selfSignedCert(host: string): Cert {
  const cached = certs.get(host);
  if (cached) return cached;
  const dir = mkdtempSync(join(tmpdir(), 'test-smtp-cert-'));
  try {
    const san = [...new Set([host, '127.0.0.1', 'localhost'])].map((h) => (isIP(h) ? `IP:${h}` : `DNS:${h}`)).join(',');
    writeFileSync(
      join(dir, 'openssl.cnf'),
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = ext',
        'prompt = no',
        '[dn]',
        'CN = test-smtp',
        '[ext]',
        `subjectAltName = ${san}`,
        'basicConstraints = critical, CA:TRUE',
        'keyUsage = critical, digitalSignature, keyCertSign',
        'extendedKeyUsage = serverAuth',
        '',
      ].join('\n'),
    );
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
        '-config', join(dir, 'openssl.cnf'), '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const made = { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') };
    certs.set(host, made);
    return made;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type ReceiverOptions = { tls?: 'starttls' | 'none' };

export async function startReceiver(options: ReceiverOptions = {}): Promise<Receiver> {
  const useTls = (options.tls ?? 'starttls') === 'starttls';
  const host = hostForSystem();
  const cert = useTls ? selfSignedCert(host) : undefined;
  const auths: AuthAttempt[] = [];
  let connections = 0;
  const mails: Mail[] = [];
  const waiters = new Set<() => void>();

  const server: Server = createServer((socket: Socket) => {
    connections += 1;
    let stream: Socket | TLSSocket = socket;
    let secure = false;
    let buffer = '';
    let inData = false;
    let data = '';
    let authUser: string | undefined;
    let authPass: string | undefined;
    let authStep: 'none' | 'login-user' | 'login-pass' | 'plain' = 'none';
    let from = '';
    let to: string[] = [];
    const reply = (line: string) => stream.write(`${line}\r\n`);
    const authed = (user: string | undefined, pass: string | undefined) => {
      authUser = user;
      authPass = pass;
      auths.push({ user, pass, secure });
      reply('235 Authentication successful');
    };
    reply('220 test-smtp ready');

    const handle = (line: string) => {
      if (inData) {
        if (line === '.') {
          inData = false;
          const raw = data.replace(/^\.\./gm, '.');
          mails.push({ authUser, authPass, secure, from, to, raw, text: decodeMail(raw) });
          for (const w of waiters) w();
          from = '';
          to = [];
          data = '';
          reply('250 OK queued');
        } else {
          data += `${line}\r\n`;
        }
        return;
      }
      if (authStep === 'login-user') {
        authUser = Buffer.from(line, 'base64').toString('utf8');
        authStep = 'login-pass';
        reply('334 UGFzc3dvcmQ6');
        return;
      }
      if (authStep === 'login-pass') {
        authStep = 'none';
        authed(authUser, Buffer.from(line, 'base64').toString('utf8'));
        return;
      }
      if (authStep === 'plain') {
        authStep = 'none';
        const [, user, pass] = Buffer.from(line, 'base64').toString('utf8').split('\0');
        authed(user, pass);
        return;
      }
      const [verb = '', ...rest] = line.split(' ');
      const arg = rest.join(' ');
      switch (verb.toUpperCase()) {
        case 'EHLO':
          reply('250-test-smtp');
          if (useTls && !secure) reply('250-STARTTLS');
          if (!useTls || secure) reply('250-AUTH PLAIN LOGIN');
          reply('250-8BITMIME');
          reply('250-SMTPUTF8');
          reply('250 SIZE 10485760');
          return;
        case 'HELO':
          return reply('250 test-smtp');
        case 'STARTTLS': {
          if (!cert || secure) return reply('502 command not implemented');
          reply('220 Ready to start TLS');
          // По RFC 3207 после STARTTLS сеанс начинается заново: всё, что было до шифрования, забывается.
          socket.removeAllListeners('data');
          buffer = '';
          authUser = undefined;
          authPass = undefined;
          from = '';
          to = [];
          const tlsSocket = new TLSSocket(socket, { isServer: true, cert: cert.cert, key: cert.key });
          tlsSocket.setEncoding('utf8');
          tlsSocket.on('secure', () => {
            secure = true;
          });
          tlsSocket.on('data', onData);
          tlsSocket.on('error', () => undefined);
          stream = tlsSocket;
          return;
        }
        case 'AUTH': {
          const [mech = '', initial] = arg.split(' ');
          if (useTls && !secure) {
            // AUTH не объявлен до STARTTLS; если Система всё же прислала имя и ключ открыто — это записывается.
            if (mech.toUpperCase() === 'PLAIN' && initial) {
              const [, user, pass] = Buffer.from(initial, 'base64').toString('utf8').split('\0');
              auths.push({ user, pass, secure: false });
            }
            return reply('530 5.7.0 Must issue a STARTTLS command first');
          }
          if (mech.toUpperCase() === 'PLAIN') {
            if (initial) {
              const [, user, pass] = Buffer.from(initial, 'base64').toString('utf8').split('\0');
              authed(user, pass);
              return;
            }
            authStep = 'plain';
            return reply('334 ');
          }
          if (mech.toUpperCase() === 'LOGIN') {
            if (initial) {
              authUser = Buffer.from(initial, 'base64').toString('utf8');
              authStep = 'login-pass';
              return reply('334 UGFzc3dvcmQ6');
            }
            authStep = 'login-user';
            return reply('334 VXNlcm5hbWU6');
          }
          return reply('504 unsupported mechanism');
        }
        case 'MAIL':
          from = arg.replace(/^FROM:\s*/i, '').replace(/[<>]/g, '').split(' ')[0] ?? '';
          return reply('250 OK');
        case 'RCPT':
          to.push((arg.replace(/^TO:\s*/i, '').replace(/[<>]/g, '').split(' ')[0] ?? '').toLowerCase());
          return reply('250 OK');
        case 'DATA':
          inData = true;
          return reply('354 End data with <CR><LF>.<CR><LF>');
        case 'RSET':
          from = '';
          to = [];
          return reply('250 OK');
        case 'NOOP':
          return reply('250 OK');
        case 'QUIT':
          reply('221 Bye');
          stream.end();
          return;
        default:
          return reply('502 command not implemented');
      }
    };

    function onData(chunk: string | Buffer): void {
      buffer += chunk.toString();
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).replace(/\r$/, '');
        buffer = buffer.slice(i + 1);
        handle(line);
      }
    }
    socket.setEncoding('utf8');
    socket.on('data', onData);
    socket.on('error', () => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    host,
    port,
    certPem: cert?.cert ?? '',
    mails,
    auths,
    get connections() {
      return connections;
    },
    async waitFor(toAddr: string, since = 0, timeoutMs = 15_000): Promise<Mail> {
      const target = toAddr.toLowerCase();
      const find = () => mails.slice(since).find((m) => m.to.includes(target));
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = find();
        if (found) return found;
        await new Promise<void>((resolve) => {
          const done = () => {
            waiters.delete(done);
            resolve();
          };
          waiters.add(done);
          setTimeout(done, 500);
        });
      }
      throw new Error(`письмо на ${toAddr} не пришло на тестовый SMTP-приёмник за ${timeoutMs / 1000} с`);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
