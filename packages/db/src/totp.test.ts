import { describe, expect, it } from 'vitest';
import { decodeBase32, encodeBase32, generateTotpSecret, otpauthUri, totpCode, totpStep, verifyTotp } from './totp.js';

// Векторы RFC 6238, приложение B (SHA-1, секрет «12345678901234567890»): 8 цифр, у нас 6 — последние 6.
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');
const VECTORS: [number, string][] = [
  [59, '287082'],
  [1111111109, '081804'],
  [1111111111, '050471'],
  [1234567890, '005924'],
  [2000000000, '279037'],
];

describe('код из приложения (TOTP)', () => {
  it('совпадает с векторами RFC 6238', () => {
    for (const [seconds, code] of VECTORS) expect(totpCode(RFC_SECRET, totpStep(seconds * 1000))).toBe(code);
  });

  it('base32 туда и обратно; секрет — 160 бит, 32 знака', () => {
    expect(decodeBase32(encodeBase32(RFC_SECRET)).equals(RFC_SECRET)).toBe(true);
    const s = generateTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(decodeBase32(s)).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(s);
  });

  it('принимает код текущего шага и соседних (±1), не дальше', () => {
    const secret = encodeBase32(RFC_SECRET);
    const now = 1234567890 * 1000;
    const step = totpStep(now);
    expect(verifyTotp(secret, totpCode(RFC_SECRET, step), now, null)).toBe(step);
    expect(verifyTotp(secret, totpCode(RFC_SECRET, step - 1), now, null)).toBe(step - 1);
    expect(verifyTotp(secret, totpCode(RFC_SECRET, step + 1), now, null)).toBe(step + 1);
    expect(verifyTotp(secret, totpCode(RFC_SECRET, step - 2), now, null)).toBeNull();
    expect(verifyTotp(secret, totpCode(RFC_SECRET, step + 2), now, null)).toBeNull();
  });

  it('использованный код второй раз не проходит (шаг не больше последнего принятого)', () => {
    const secret = encodeBase32(RFC_SECRET);
    const now = 1234567890 * 1000;
    const step = totpStep(now);
    const code = totpCode(RFC_SECRET, step);
    expect(verifyTotp(secret, code, now, step)).toBeNull();
    expect(verifyTotp(secret, code, now, step - 1)).toBe(step);
    // Код прошлого шага после принятого текущего — тоже отказ.
    expect(verifyTotp(secret, totpCode(RFC_SECRET, step - 1), now, step)).toBeNull();
  });

  it('мусор вместо кода — отказ', () => {
    const secret = encodeBase32(RFC_SECRET);
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 34 5a']) expect(verifyTotp(secret, bad, 0, null)).toBeNull();
    expect(verifyTotp(secret, ` ${totpCode(RFC_SECRET, 0).slice(0, 3)} ${totpCode(RFC_SECRET, 0).slice(3)} `, 0, null)).toBe(0);
  });

  it('ссылка otpauth несёт секрет и параметры', () => {
    const uri = new URL(otpauthUri('ABC234', 'a@b.c'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('secret')).toBe('ABC234');
    expect(uri.searchParams.get('digits')).toBe('6');
    expect(uri.searchParams.get('period')).toBe('30');
  });
});
