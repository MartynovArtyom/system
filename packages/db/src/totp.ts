// Код из приложения (карточка 1.8, Т03.10): TOTP по RFC 6238 на node:crypto, без зависимостей.
// SHA-1, 6 цифр, шаг 30 с, окно ±1 шаг. Защита от повтора — номер последнего принятого шага у человека.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Сколько шагов назад и вперёд принимается (сдвиг часов телефона). */
export const TOTP_WINDOW = 1;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Секрет: 20 случайных байт (160 бит, как советует RFC 4226) в base32 без «=». */
export function generateTotpSecret(): string {
  return encodeBase32(randomBytes(20));
}

export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function decodeBase32(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=]/g, '');
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const v = BASE32.indexOf(ch);
    if (v < 0) throw new Error('секрет не в base32');
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Номер шага времени. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

/** Код на шаг (RFC 4226, динамическое усечение). */
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(counter).digest();
  const off = h.readUInt8(h.length - 1) & 0x0f;
  const n = h.readUInt32BE(off) & 0x7fffffff;
  return String(n % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

/**
 * Проверка введённого кода. Возвращает номер шага, на котором код верен, или null.
 * Шаг должен быть больше lastStep (последнего принятого): тот же код второй раз не проходит.
 */
export function verifyTotp(secretBase32: string, input: string, nowMs: number, lastStep: number | null): number | null {
  const code = input.replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return null;
  const secret = decodeBase32(secretBase32);
  const current = totpStep(nowMs);
  let found: number | null = null;
  // Все шаги окна проверяются без раннего выхода: время ответа не зависит от того, какой шаг совпал.
  for (let step = Math.max(0, current - TOTP_WINDOW); step <= current + TOTP_WINDOW; step++) {
    const expected = Buffer.from(totpCode(secret, step));
    if (timingSafeEqual(expected, Buffer.from(code)) && found === null && (lastStep === null || step > lastStep)) found = step;
  }
  return found;
}

/** Ссылка для приложения (QR или вставка): otpauth://totp/Система:<почта>?secret=…&issuer=Система. */
export function otpauthUri(secretBase32: string, account: string, issuer = 'System'): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({ secret: secretBase32, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SECONDS) });
  return `otpauth://totp/${label}?${params.toString()}`;
}
