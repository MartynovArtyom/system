// SMTP-клиент Системы (карточка 1.4, решение тимлида в #39): обычный SMTP, без зависимостей и без привязки
// к поставщику. Только то, что нужно для письма Системы: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL, RCPT, DATA.
//
// Правила безопасности (каждое держит модульный тест):
// - сертификат сервера проверяется всегда, выключателя нет (можно только добавить доверенный корень — ca);
// - имя и ключ уходят только по шифрованному соединению: порт 465 — сразу TLS, иначе STARTTLS; если сервер
//   STARTTLS не объявил, а имя и ключ заданы, — отказ до отправки ключа; без шифрования — только без имени и ключа;
// - адреса и заголовки с переводом строки или возвратом каретки — отказ до соединения;
// - тайм-ауты на соединение и на каждый ответ, предел длины строки ответа;
// - ключ не попадает в тексты ошибок (модуль ничего не пишет в журнал сам).
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export interface SmtpSettings {
  readonly host: string;
  readonly port: number;
  /** Имя для входа; без имени и ключа вход не выполняется. */
  readonly user?: string | undefined;
  /** Ключ (пароль) почтового сервиса. */
  readonly key?: string | undefined;
  /** Адрес отправителя. */
  readonly from: string;
}

export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  /** Текст письма (UTF-8). */
  readonly text: string;
  /** Имя отправителя в заголовке From. */
  readonly fromName?: string | undefined;
}

export interface SendOptions {
  /** Тайм-аут соединения, мс (по умолчанию 10 000). */
  readonly connectTimeoutMs?: number;
  /** Тайм-аут каждого ответа сервера, мс (по умолчанию 30 000). */
  readonly replyTimeoutMs?: number;
  /**
   * Сертификат сервера или его центра (PEM) из настроек почты (решение тимлида в #39): задан — сервер
   * проверяется только по нему и только в этом соединении; не задан — по системным центрам. Проверку не отключает.
   */
  readonly ca?: string | undefined;
  /** Имя клиента в EHLO (по умолчанию localhost). */
  readonly clientName?: string;
  /** Только для тестов: как открыть сокет (вместо net.connect / tls.connect). */
  readonly connect?: (host: string, port: number, implicitTls: boolean) => net.Socket;
}

/** Ошибка отправки. Текст никогда не содержит ключ. */
export class SmtpError extends Error {
  override readonly name = 'SmtpError';
  constructor(
    message: string,
    /** Код ответа сервера, если ошибка пришла от него. */
    readonly replyCode?: number,
  ) {
    super(message);
  }
}

/** Самая длинная строка ответа, которую принимаем (RFC 5321 требует не больше 512). */
export const MAX_REPLY_LINE = 2048;
const MAX_REPLY_LINES = 100;

const CRLF_RE = /[\r\n]/;
// Адрес: локальная часть и домен без пробелов, угловых скобок и управляющих знаков.
// eslint-disable-next-line no-control-regex
const ADDRESS_RE = /^[^\s<>()@,;:"\\\u0000-\u001f\u007f]+@[^\s<>()@,;:"\\\u0000-\u001f\u007f]+$/;

/** Проверка адреса: перевод строки, пробелы и скобки — отказ. */
export function assertAddress(what: string, address: string): void {
  if (CRLF_RE.test(address)) throw new SmtpError(`${what}: перевод строки в адресе`);
  if (address.length > 254 || !ADDRESS_RE.test(address)) throw new SmtpError(`${what}: недопустимый адрес`);
}

/** Проверка значения заголовка: перевод строки или возврат каретки — отказ. */
export function assertHeader(what: string, value: string): void {
  if (CRLF_RE.test(value)) throw new SmtpError(`${what}: перевод строки в заголовке`);
}

/** RFC 2047: значение заголовка как есть, если только ASCII без управляющих; иначе =?UTF-8?B?…?= кусками. */
export function encodeHeaderWord(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && !value.includes('=?')) return value;
  const words: string[] = [];
  let chunk = '';
  for (const ch of value) {
    // Кусок не длиннее 45 байт UTF-8 → закодированное слово не длиннее 75 знаков.
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk !== '') words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(' ');
}

/** RFC 5321 4.5.2: строка, начинающаяся с точки, получает ещё одну точку; переводы строк — CRLF. */
export function dotStuff(data: string): string {
  return data
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

/** Собрать письмо (заголовки и тело) до точек и конца DATA. */
export function buildMessage(from: string, message: MailMessage, now: Date = new Date()): string {
  assertAddress('отправитель', from);
  assertAddress('получатель', message.to);
  assertHeader('тема', message.subject);
  if (message.fromName !== undefined) assertHeader('имя отправителя', message.fromName);
  const domain = from.slice(from.lastIndexOf('@') + 1);
  const fromHeader = message.fromName ? `${encodeHeaderWord(message.fromName.replace(/"/g, ''))} <${from}>` : from;
  const body = Buffer.from(message.text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${fromHeader}`,
    `To: ${message.to}`,
    `Subject: ${encodeHeaderWord(message.subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomBytes(16).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}

interface Reply {
  readonly code: number;
  readonly lines: readonly string[];
}

/** Чтение ответов сервера с тайм-аутом, многострочных (250-…/250 …) и с пределом длины строки. */
class ReplyReader {
  private buffer = '';
  private readonly lines: string[] = [];
  private waiter: (() => void) | undefined;
  private failure: Error | undefined;
  private socket: net.Socket;

  constructor(socket: net.Socket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: net.Socket): void {
    this.socket = socket;
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let i: number;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i).replace(/\r$/, '');
        this.buffer = this.buffer.slice(i + 1);
        if (line.length > MAX_REPLY_LINE) return this.fail(new SmtpError('слишком длинная строка ответа сервера'));
        this.lines.push(line);
      }
      if (this.buffer.length > MAX_REPLY_LINE) return this.fail(new SmtpError('слишком длинная строка ответа сервера'));
      this.wake();
    });
    socket.on('error', (err) => this.fail(new SmtpError(`соединение: ${err.message}`)));
    socket.on('close', () => this.fail(new SmtpError('сервер закрыл соединение')));
  }

  /** Перестать слушать старый сокет (перед STARTTLS: дальше читает TLS-сокет поверх него). */
  detach(): void {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('close');
    // CVE-2011-0411: всё, что пришло открытым каналом после ответа на STARTTLS, могло быть дописано посредником.
    // Такое не переносится в шифрованный сеанс: отказ.
    const leftover = this.buffer.length > 0 || this.lines.length > 0;
    this.buffer = '';
    this.lines.length = 0;
    if (leftover) this.fail(new SmtpError('лишние данные после ответа на STARTTLS'));
  }

  /** Не случилось ли отказа (после detach — до перехода на TLS). */
  throwIfFailed(): void {
    if (this.failure !== undefined) throw this.failure;
  }

  private fail(err: Error): void {
    this.failure ??= err;
    this.wake();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  async read(timeoutMs: number): Promise<Reply> {
    const deadline = Date.now() + timeoutMs;
    const collected: string[] = [];
    for (;;) {
      while (this.lines.length > 0) {
        const line = this.lines.shift() as string;
        const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
        if (!m) throw new SmtpError(`непонятный ответ сервера: ${JSON.stringify(line.slice(0, 80))}`);
        collected.push(m[3] ?? '');
        if (collected.length > MAX_REPLY_LINES) throw new SmtpError('слишком длинный ответ сервера');
        if (m[2] !== '-') return { code: Number(m[1]), lines: collected };
      }
      if (this.failure) throw this.failure;
      const left = deadline - Date.now();
      if (left <= 0) throw new SmtpError(`сервер не ответил за ${timeoutMs} мс`);
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiter = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  }
}

function openSocket(host: string, port: number, implicitTls: boolean, options: SendOptions): net.Socket {
  if (options.connect) return options.connect(host, port, implicitTls);
  if (implicitTls) {
    return tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ca: tlsCa(options), rejectUnauthorized: true });
  }
  return net.connect({ host, port });
}

function tlsCa(options: SendOptions): string | undefined {
  const ca = options.ca?.trim();
  return ca ? ca : undefined;
}

function waitConnected(socket: net.Socket, implicitTls: boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const event = implicitTls ? 'secureConnect' : 'connect';
    const t = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new SmtpError(`нет соединения за ${timeoutMs} мс`));
    }, timeoutMs);
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(new SmtpError(`соединение: ${err.message}`));
    };
    const cleanup = () => {
      clearTimeout(t);
      socket.off(event, onOk);
      socket.off('error', onErr);
    };
    socket.once(event, onOk);
    socket.once('error', onErr);
  });
}

/**
 * Отправить письмо. Порт 465 — сразу TLS; любой другой — открытое соединение и STARTTLS, если сервер его объявил.
 * Бросает SmtpError; ключа в тексте ошибки нет.
 */
export async function sendMail(settings: SmtpSettings, message: MailMessage, options: SendOptions = {}): Promise<void> {
  const key = settings.key ?? '';
  try {
    await deliver(settings, message, options);
  } catch (err) {
    throw scrub(err, key, settings.user ?? '');
  }
}

/** Убрать ключ (и его base64 в составе AUTH) из текста ошибки. */
function scrub(err: unknown, key: string, user: string): SmtpError {
  const base = err instanceof SmtpError ? err : new SmtpError(err instanceof Error ? err.message : String(err));
  if (key === '') return base;
  const secrets = [
    key,
    Buffer.from(key, 'utf8').toString('base64'),
    Buffer.from(`\0${user}\0${key}`, 'utf8').toString('base64'),
  ];
  let text = base.message;
  for (const s of secrets) if (s !== '') text = text.split(s).join('***');
  return text === base.message ? base : new SmtpError(text, base.replyCode);
}

async function deliver(settings: SmtpSettings, message: MailMessage, options: SendOptions): Promise<void> {
  const data = buildMessage(settings.from, message); // проверка адресов и заголовков — до соединения
  const user = settings.user ?? '';
  const key = settings.key ?? '';
  if ((user === '') !== (key === '')) throw new SmtpError('имя и ключ почтового сервиса задаются вместе');
  if (CRLF_RE.test(user) || CRLF_RE.test(key)) throw new SmtpError('перевод строки в имени или ключе');
  if (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) throw new SmtpError('недопустимый порт');
  if (settings.host === '' || CRLF_RE.test(settings.host)) throw new SmtpError('недопустимый адрес сервера');
  const clientName = options.clientName ?? 'localhost';
  assertHeader('имя клиента', clientName);

  const implicitTls = settings.port === 465;
  const replyTimeout = options.replyTimeoutMs ?? 30_000;
  let socket = openSocket(settings.host, settings.port, implicitTls, options);
  let encrypted = implicitTls;
  try {
    await waitConnected(socket, implicitTls, options.connectTimeoutMs ?? 10_000);
    const reader = new ReplyReader(socket);

    const expect = async (codes: readonly number[], what: string): Promise<Reply> => {
      const reply = await reader.read(replyTimeout);
      if (!codes.includes(reply.code)) {
        throw new SmtpError(`${what}: сервер ответил ${reply.code} ${reply.lines.join(' ').slice(0, 200)}`, reply.code);
      }
      return reply;
    };
    const command = async (line: string, codes: readonly number[], what: string): Promise<Reply> => {
      socket.write(`${line}\r\n`);
      return expect(codes, what);
    };

    await expect([220], 'приветствие');
    let ehlo = await command(`EHLO ${clientName}`, [250], 'EHLO');

    if (!encrypted && hasExtension(ehlo, 'STARTTLS')) {
      await command('STARTTLS', [220], 'STARTTLS');
      reader.detach();
      reader.throwIfFailed();
      const plain = socket;
      socket = tls.connect({
        socket: plain,
        servername: net.isIP(settings.host) ? undefined : settings.host,
        ca: tlsCa(options),
        rejectUnauthorized: true,
      });
      await waitConnected(socket, true, options.connectTimeoutMs ?? 10_000);
      reader.attach(socket);
      encrypted = true;
      ehlo = await command(`EHLO ${clientName}`, [250], 'EHLO после STARTTLS');
    }

    if (user !== '') {
      if (!encrypted) throw new SmtpError('сервер не предлагает шифрование (STARTTLS): имя и ключ не отправлены');
      const methods = extensionArgs(ehlo, 'AUTH');
      if (methods.includes('PLAIN')) {
        const token = Buffer.from(`\0${user}\0${key}`, 'utf8').toString('base64');
        await command(`AUTH PLAIN ${token}`, [235], 'вход (AUTH PLAIN)');
      } else if (methods.includes('LOGIN')) {
        await command('AUTH LOGIN', [334], 'вход (AUTH LOGIN)');
        await command(Buffer.from(user, 'utf8').toString('base64'), [334], 'вход (AUTH LOGIN, имя)');
        await command(Buffer.from(key, 'utf8').toString('base64'), [235], 'вход (AUTH LOGIN)');
      } else {
        throw new SmtpError('сервер не предлагает вход AUTH PLAIN или LOGIN');
      }
    }

    await command(`MAIL FROM:<${settings.from}>`, [250], 'отправитель');
    await command(`RCPT TO:<${message.to}>`, [250, 251], 'получатель');
    await command('DATA', [354], 'DATA');
    socket.write(`${dotStuff(data)}\r\n.\r\n`);
    await expect([250], 'письмо');
    socket.write('QUIT\r\n');
    await reader.read(Math.min(replyTimeout, 5000)).catch(() => undefined);
  } finally {
    socket.destroy();
  }
}

function hasExtension(ehlo: Reply, name: string): boolean {
  return ehlo.lines.some((l) => l.toUpperCase().split(/\s+/)[0] === name);
}

function extensionArgs(ehlo: Reply, name: string): string[] {
  for (const l of ehlo.lines) {
    const parts = l.toUpperCase().split(/[\s=]+/);
    if (parts[0] === name) return parts.slice(1);
  }
  return [];
}
