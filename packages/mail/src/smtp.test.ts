// Модульные тесты SMTP-клиента (карточка 1.4, обязательные свойства из решения тимлида в #39).
// Сервер — маленький SMTP на node:net/node:tls в этом же процессе; сертификат самоподписанный, создаётся openssl на время теста.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildMessage, dotStuff, encodeHeaderWord, sendMail, SmtpError, type MailMessage } from './smtp.js';

let cert = '';
let key = '';
let otherCert = '';

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'smtp-test-'));
  try {
    const make = (name: string) => {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`),
      ], { stdio: 'ignore' });
      return [readFileSync(join(dir, `${name}.crt`), 'utf8'), readFileSync(join(dir, `${name}.key`), 'utf8')] as const;
    };
    [cert, key] = make('server');
    [otherCert] = make('other');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface ServerOptions {
  starttls?: boolean;
  implicitTls?: boolean;
  auth?: string[];
  silent?: boolean;
  /** Ответ на AUTH (по умолчанию 235). */
  authReply?: string;
  rcptReply?: string;
  /** Сырые строки вместо ответа на EHLO. */
  ehloRaw?: string;
  /** Дописать в открытый канал сразу за «220» на STARTTLS (как активный посредник, CVE-2011-0411). */
  starttlsInject?: string;
}

interface Session {
  commands: string[];
  authOverTls: boolean | undefined;
  data: string;
}

async function startServer(opts: ServerOptions = {}): Promise<{ port: number; sessions: Session[]; close: () => Promise<void> }> {
  const sessions: Session[] = [];
  const handle = (raw: net.Socket, startEncrypted: boolean) => {
    const session: Session = { commands: [], authOverTls: undefined, data: '' };
    sessions.push(session);
    if (opts.silent) return;
    let socket: net.Socket = raw;
    let encrypted = startEncrypted;
    let buf = '';
    let inData = false;
    let loginStep = 0;
    const reply = (line: string) => socket.write(`${line}\r\n`);
    const onLine = (line: string) => {
      if (inData) {
        if (line === '.') {
          inData = false;
          reply('250 OK queued');
        } else session.data += `${line}\r\n`;
        return;
      }
      if (loginStep > 0) {
        session.commands.push(`LOGIN-STEP ${line}`);
        if (loginStep === 1) {
          loginStep = 2;
          reply('334 UGFzc3dvcmQ6');
        } else {
          loginStep = 0;
          reply(opts.authReply ?? '235 ok');
        }
        return;
      }
      session.commands.push(line);
      const verb = line.split(' ')[0]?.toUpperCase();
      switch (verb) {
        case 'EHLO': {
          if (opts.ehloRaw) {
            socket.write(opts.ehloRaw);
            break;
          }
          const ext = ['250-test.example'];
          if (opts.starttls && !encrypted) ext.push('250-STARTTLS');
          if (opts.auth?.length) ext.push(`250-AUTH ${opts.auth.join(' ')}`);
          ext.push('250 8BITMIME');
          socket.write(ext.join('\r\n') + '\r\n');
          break;
        }
        case 'STARTTLS': {
          socket.write(`220 go ahead\r\n${opts.starttlsInject ?? ''}`);
          socket.removeAllListeners('data');
          const secure = new tls.TLSSocket(socket, { isServer: true, cert, key });
          socket = secure;
          encrypted = true;
          buf = '';
          secure.on('data', onData);
          secure.on('error', () => undefined);
          break;
        }
        case 'AUTH':
          session.authOverTls = encrypted;
          if (line.toUpperCase().startsWith('AUTH LOGIN')) {
            loginStep = 1;
            reply('334 VXNlcm5hbWU6');
          } else reply(opts.authReply ?? '235 ok');
          break;
        case 'MAIL':
          reply('250 ok');
          break;
        case 'RCPT':
          reply(opts.rcptReply ?? '250 ok');
          break;
        case 'DATA':
          inData = true;
          reply('354 go');
          break;
        case 'QUIT':
          reply('221 bye');
          socket.end();
          break;
        default:
          reply('502 no');
      }
    };
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        onLine(line);
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
    reply('220 test.example ESMTP');
  };
  const server = opts.implicitTls
    ? tls.createServer({ cert, key }, (s) => handle(s, true))
    : net.createServer((s) => handle(s, false));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    sessions,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Открытые соединения закрываются вместе с сервером.
        (server as net.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      }),
  };
}

function last(srv: { sessions: Session[] }): Session {
  const s = srv.sessions.at(-1);
  if (!s) throw new Error('сервер не видел соединения');
  return s;
}

const msg: MailMessage = { to: 'guest@outside.example.net', subject: 'Приглашение в Систему', text: 'Здравствуйте!\n.точка в начале\nhttps://system.example/invite/abc', fromName: 'Система' };
const FROM = 'system@company.example.com';
const SECRET = 'key-0123456789abcdef-secret'; // robot-secrets: ignore — выдуманный ключ тестового приёмника

function decodeBody(data: string): string {
  const body = data.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n/g, '');
  return Buffer.from(body, 'base64').toString('utf8');
}

describe('отправка без шифрования', () => {
  let srv: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    srv = await startServer({ auth: ['PLAIN', 'LOGIN'] });
  });
  afterAll(() => srv.close());

  it('без имени и ключа письмо уходит; адреса, заголовки и тело верные', async () => {
    await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM }, msg);
    const s = last(srv);
    expect(s.commands).toContain(`MAIL FROM:<${FROM}>`);
    expect(s.commands).toContain(`RCPT TO:<${msg.to}>`);
    expect(s.commands.some((c) => c.startsWith('AUTH'))).toBe(false);
    expect(s.data).toContain(`To: ${msg.to}`);
    expect(s.data).toContain(`Subject: ${encodeHeaderWord(msg.subject)}`);
    expect(s.data).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(decodeBody(s.data)).toBe(msg.text.replace(/\n/g, '\r\n'));
  });

  it('имя и ключ заданы, а STARTTLS сервер не объявил — отказ, ключ не отправлен и не в тексте ошибки', async () => {
    const before = srv.sessions.length;
    const err = await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer', key: SECRET }, msg).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SmtpError);
    expect((err as Error).message).toMatch(/шифрование/);
    expect((err as Error).message).not.toContain(SECRET);
    const s = srv.sessions[before];
    if (!s) throw new Error('сервер не видел соединения');
    expect(s.commands.some((c) => c.startsWith('AUTH') || c.includes(Buffer.from(SECRET).toString('base64')))).toBe(false);
    expect(s.commands.some((c) => c.startsWith('MAIL'))).toBe(false);
  });

  it('имя без ключа — отказ до соединения', async () => {
    await expect(sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer' }, msg)).rejects.toThrow(/вместе/);
  });
});

describe('STARTTLS и вход', () => {
  it('AUTH PLAIN только после STARTTLS, сервер проверен по сертификату из настроек', async () => {
    const srv = await startServer({ starttls: true, auth: ['PLAIN', 'LOGIN'] });
    try {
      await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer', key: SECRET }, msg, { ca: cert });
      const s = last(srv);
      expect(s.commands.filter((c) => c.startsWith('EHLO'))).toHaveLength(2);
      expect(s.authOverTls).toBe(true);
      const token = (s.commands.find((c) => c.startsWith('AUTH PLAIN ')) ?? '').slice('AUTH PLAIN '.length);
      expect(Buffer.from(token, 'base64').toString('utf8')).toBe(`\0mailer\0${SECRET}`);
      expect(decodeBody(s.data)).toContain('https://system.example/invite/abc');
    } finally {
      await srv.close();
    }
  });

  it('лишние строки в открытом канале за ответом на STARTTLS — отказ, ключ не отправлен (CVE-2011-0411)', async () => {
    const srv = await startServer({ starttls: true, auth: ['PLAIN'], starttlsInject: '250 AUTH PLAIN\r\n' });
    try {
      const err = await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer', key: SECRET }, msg, { ca: cert }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(SmtpError);
      expect(String((err as Error).message)).toContain('STARTTLS');
      expect(String((err as Error).message)).not.toContain(SECRET);
      const s = last(srv);
      expect(s.commands.some((c) => c.startsWith('AUTH'))).toBe(false);
      expect(s.commands.filter((c) => c.startsWith('EHLO'))).toHaveLength(1);
    } finally {
      await srv.close();
    }
  });

  it('AUTH LOGIN, если сервер предлагает только его', async () => {
    const srv = await startServer({ starttls: true, auth: ['LOGIN'] });
    try {
      await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer', key: SECRET }, msg, { ca: cert });
      const s = last(srv);
      expect(s.authOverTls).toBe(true);
      expect(s.commands).toContain('AUTH LOGIN');
      expect(s.commands).toContain(`LOGIN-STEP ${Buffer.from('mailer').toString('base64')}`);
      expect(s.commands).toContain(`LOGIN-STEP ${Buffer.from(SECRET).toString('base64')}`);
    } finally {
      await srv.close();
    }
  });

  it('сертификат сервера не проверился (самоподписанный, не из настроек) — отказ до входа', async () => {
    const srv = await startServer({ starttls: true, auth: ['PLAIN'] });
    try {
      // Причина отказа — проверка сертификата (самоподписанный / чужой), а не что-то другое.
      await expect(sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer', key: SECRET }, msg)).rejects.toThrow(/self[- ]signed|certificate/i);
      await expect(
        sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer', key: SECRET }, msg, { ca: otherCert }),
      ).rejects.toThrow(/self[- ]signed|certificate|signature/i);
      expect(srv.sessions.every((s) => s.authOverTls === undefined)).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('порт 465 — сразу TLS (implicit), вход по зашифрованному соединению', async () => {
    const srv = await startServer({ implicitTls: true, auth: ['PLAIN'] });
    try {
      // Тестовый сервер не может слушать 465, поэтому сокет на 465 подменяется подключением к его порту.
      await sendMail({ host: 'localhost', port: 465, from: FROM, user: 'mailer', key: SECRET }, msg, {
        ca: cert,
        connect: (host, port, implicitTls) => {
          expect(port).toBe(465);
          expect(implicitTls).toBe(true);
          return tls.connect({ host: '127.0.0.1', port: srv.port, servername: host, ca: cert, rejectUnauthorized: true });
        },
      });
      expect(last(srv).authOverTls).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('сервер повторил ключ в ответе об ошибке — в тексте ошибки ключа нет', async () => {
    const srv = await startServer({ starttls: true, auth: ['PLAIN'], authReply: `535 bad credentials ${SECRET} ${Buffer.from(`\0mailer\0${SECRET}`).toString('base64')}` });
    try {
      const err = await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM, user: 'mailer', key: SECRET }, msg, { ca: cert }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SmtpError);
      expect((err as SmtpError).replyCode).toBe(535);
      expect((err as Error).message).not.toContain(SECRET);
      expect((err as Error).message).not.toContain(Buffer.from(`\0mailer\0${SECRET}`).toString('base64'));
    } finally {
      await srv.close();
    }
  });
});

describe('проверка адресов и заголовков', () => {
  it.each([
    ['перевод строки в адресе получателя', { ...msg, to: 'a@b.example\r\nRCPT TO:<x@evil.example>' }, FROM],
    ['перевод строки в теме', { ...msg, subject: 'тема\r\nBcc: x@evil.example' }, FROM],
    ['перевод строки в имени отправителя', { ...msg, fromName: 'Система\nBcc: x@evil.example' }, FROM],
    ['перевод строки в адресе отправителя', msg, 'system@company.example.com\nX: y'],
    ['пробел в адресе', { ...msg, to: 'a b@c.example' }, FROM],
    ['угловые скобки в адресе', { ...msg, to: 'a@b.example>' }, FROM],
  ])('отказ до соединения: %s', async (_n, m, from) => {
    let connected = false;
    await expect(
      sendMail({ host: '127.0.0.1', port: 1, from }, m, {
        connect: () => {
          connected = true;
          return new net.Socket();
        },
      }),
    ).rejects.toThrow(SmtpError);
    expect(connected).toBe(false);
  });

  it('тема и имя кодируются по RFC 2047, ASCII остаётся как есть', () => {
    expect(encodeHeaderWord('Invitation')).toBe('Invitation');
    const enc = encodeHeaderWord('Запрошення до Системи — довга тема, щоб розбити на кілька слів');
    for (const word of enc.split(' ')) {
      expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      expect(word.length).toBeLessThanOrEqual(75);
    }
    const decoded = enc.split(' ').map((w) => Buffer.from(w.slice(10, -2), 'base64').toString('utf8')).join('');
    expect(decoded).toBe('Запрошення до Системи — довга тема, щоб розбити на кілька слів');
  });

  it('точки в начале строк удваиваются, переводы строк — CRLF', () => {
    expect(dotStuff('a\n.b\r\n..c\n.')).toBe('a\r\n..b\r\n...c\r\n..');
  });

  it('письмо: заголовки без лишних строк, тело в base64 UTF-8 строками до 76 знаков', () => {
    const data = buildMessage(FROM, msg, new Date('2026-12-12T10:00:00Z'));
    const [head, body] = data.split('\r\n\r\n') as [string, string];
    expect(head.split('\r\n').map((l) => l.split(':')[0])).toEqual(['From', 'To', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding']);
    expect(head).toContain(`From: ${encodeHeaderWord('Система')} <${FROM}>`);
    for (const line of body.split('\r\n').filter(Boolean)) expect(line.length).toBeLessThanOrEqual(76);
  });
});

describe('тайм-ауты и разбор ответов', () => {
  it('нет соединения за срок — отказ', async () => {
    const t0 = Date.now();
    // Сокет, который никогда не соединится.
    await expect(sendMail({ host: '127.0.0.1', port: 25, from: FROM }, msg, { connectTimeoutMs: 150, connect: () => new net.Socket() })).rejects.toThrow(/нет соединения за 150/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('сервер принял соединение и молчит — отказ по тайм-ауту ответа', async () => {
    const srv = await startServer({ silent: true });
    try {
      await expect(sendMail({ host: '127.0.0.1', port: srv.port, from: FROM }, msg, { replyTimeoutMs: 150 })).rejects.toThrow(/не ответил за 150/);
    } finally {
      await srv.close();
    }
  });

  it('многострочный ответ EHLO разбирается целиком (STARTTLS в середине списка)', async () => {
    const srv = await startServer({ ehloRaw: '250-test.example\r\n250-SIZE 1000\r\n250-PIPELINING\r\n250 HELP\r\n' });
    try {
      await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM }, msg);
      expect(last(srv).commands).toContain(`RCPT TO:<${msg.to}>`);
    } finally {
      await srv.close();
    }
  });

  it('слишком длинная строка ответа — отказ', async () => {
    const srv = await startServer({ ehloRaw: `250 ${'x'.repeat(5000)}\r\n` });
    try {
      await expect(sendMail({ host: '127.0.0.1', port: srv.port, from: FROM }, msg)).rejects.toThrow(/слишком длинная строка/);
    } finally {
      await srv.close();
    }
  });

  it('отказ сервера на получателя — ошибка с кодом ответа', async () => {
    const srv = await startServer({ rcptReply: '550 no such user' });
    try {
      const err = await sendMail({ host: '127.0.0.1', port: srv.port, from: FROM }, msg).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SmtpError);
      expect((err as SmtpError).replyCode).toBe(550);
      expect((err as Error).message).toMatch(/получатель: сервер ответил 550/);
    } finally {
      await srv.close();
    }
  });
});
