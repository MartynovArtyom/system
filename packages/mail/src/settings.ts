// Проверка настроек почтового сервиса с экрана Э84 (Т01.13, Т01.19) и текст письма-приглашения (EN/UK).
import { X509Certificate } from 'node:crypto';

/** Поля, которые принимает сервер. Любое другое поле — отказ (Т01.19: выключателя проверки сертификата нет). */
export const MAIL_FIELDS = ['host', 'port', 'user', 'key', 'from', 'ca'] as const;

export interface MailSettingsForm {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  /** Пусто — прежний ключ остаётся. */
  readonly key: string;
  readonly from: string;
  readonly ca: string;
}

export type MailSettingsError =
  | 'unknown-field'
  | 'bad-host'
  | 'bad-port'
  | 'bad-user'
  | 'bad-key'
  | 'bad-from'
  | 'bad-ca'
  | 'key-without-user';

const CRLF = /[\r\n]/;
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\d{1,3}(?:\.\d{1,3}){3}$/;
const ADDRESS_RE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;
const MAX_CA = 12 * 1024;

/**
 * Разбор и проверка тела запроса настроек почты. Возвращает настройки или код ошибки.
 * Строки обрезаются по краям (кроме ключа: он как есть).
 */
export function parseMailSettings(body: Record<string, unknown>): { ok: true; value: MailSettingsForm } | { ok: false; error: MailSettingsError } {
  for (const name of Object.keys(body)) {
    if (!(MAIL_FIELDS as readonly string[]).includes(name)) return { ok: false, error: 'unknown-field' };
  }
  const text = (v: unknown): string | null => (v === undefined ? '' : typeof v === 'string' ? v : null);
  const host = text(body['host'])?.trim() ?? null;
  const user = text(body['user'])?.trim() ?? null;
  const key = text(body['key']);
  const from = text(body['from'])?.trim() ?? null;
  const ca = text(body['ca'])?.trim() ?? null;
  const rawPort = body['port'];
  const port = typeof rawPort === 'number' ? rawPort : typeof rawPort === 'string' && /^\d{1,5}$/.test(rawPort.trim()) ? Number(rawPort.trim()) : NaN;

  if (host === null || host === '' || host.length > 253 || !HOST_RE.test(host)) return { ok: false, error: 'bad-host' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'bad-port' };
  if (user === null || user.length > 254 || CRLF.test(user)) return { ok: false, error: 'bad-user' };
  if (key === null || key.length > 1024 || CRLF.test(key)) return { ok: false, error: 'bad-key' };
  if (from === null || from.length > 254 || !ADDRESS_RE.test(from)) return { ok: false, error: 'bad-from' };
  if (ca === null || !isValidCa(ca)) return { ok: false, error: 'bad-ca' };
  if (key !== '' && user === '') return { ok: false, error: 'key-without-user' };
  return { ok: true, value: { host, port, user, key, from, ca } };
}

/** Пусто — можно (проверка по системным центрам). Иначе — сертификат(ы) PEM, которые читает Node. */
export function isValidCa(ca: string): boolean {
  if (ca === '') return true;
  if (ca.length > MAX_CA) return false;
  const blocks = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (blocks === null) return false;
  // Кроме блоков сертификатов — только пробелы и переводы строк.
  if (blocks.reduce((rest, b) => rest.replace(b, ''), ca).trim() !== '') return false;
  try {
    for (const block of blocks) new X509Certificate(block);
    return true;
  } catch {
    return false;
  }
}

export type MailLanguage = 'en' | 'uk';

/** Письмо-приглашение. Ссылка — отдельной строкой, первой ссылкой в тексте. */
export function inviteMail(language: MailLanguage, link: string, days: number): { subject: string; text: string } {
  if (language === 'uk') {
    return {
      subject: 'Запрошення до Системи',
      text: [
        'Вас запросили до Системи.',
        '',
        'Щоб задати пароль і увійти, відкрийте посилання:',
        link,
        '',
        `Посилання одноразове і діє ${days} днів.`,
        'Якщо ви не чекали цього листа, просто проігноруйте його.',
      ].join('\n'),
    };
  }
  return {
    subject: 'Invitation to the System',
    text: [
      'You have been invited to the System.',
      '',
      'To set your password and sign in, open this link:',
      link,
      '',
      `The link works once and expires in ${days} days.`,
      'If you did not expect this email, simply ignore it.',
    ].join('\n'),
  };
}

/**
 * Письмо Мастеру после старта сервера, если личное закрыто (карточка 2.4, п. 9): одно за закрытие.
 * Ни кода, ни адреса сервера в письме нет: Мастер открывает Систему так же, как обычно.
 */
export function personalClosedMail(language: MailLanguage): { subject: string; text: string } {
  if (language === 'uk') {
    return {
      subject: 'Систему перезапущено: особисте закрите',
      text: [
        'Сервер Системи перезапустився.',
        '',
        'Особисте закрите, доки Майстер не введе код особистого.',
        'Усе інше в Системі працює як звичайно.',
        '',
        'Щоб відкрити особисте, увійдіть до Системи як Майстер і введіть код.',
      ].join('\n'),
    };
  }
  return {
    subject: 'The System restarted: personal data is closed',
    text: [
      'The System server has restarted.',
      '',
      'Personal data stays closed until the Master enters the personal data code.',
      'Everything else in the System works as usual.',
      '',
      'To open personal data, sign in to the System as the Master and enter the code.',
    ].join('\n'),
  };
}
