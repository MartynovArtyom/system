// Модульные тесты входа без базы (карточка 1.3): запасной код, проверки почты и пароля, настройки Better Auth.
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  betterAuthOptions,
  generateRecoveryCode,
  hashRecoveryCode,
  isValidEmail,
  isValidPassword,
  normalizeRecoveryCode,
} from './auth.js';

describe('запасной код', () => {
  it('160 бит: 32 знака base32 Крокфорда группами по 4', () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
    // 32 знака × 5 бит = 160 бит ≥ 128 (решение тимлида).
    expect(normalizeRecoveryCode(code)).toHaveLength(32);
  });

  it('каждый раз новый', () => {
    const codes = new Set(Array.from({ length: 200 }, () => generateRecoveryCode()));
    expect(codes.size).toBe(200);
  });

  it('ввод прощает регистр, пробелы, дефисы и похожие буквы', () => {
    const code = generateRecoveryCode();
    const typed = ` ${code.toLowerCase().replaceAll('-', ' ')} `;
    expect(hashRecoveryCode(typed)).toBe(hashRecoveryCode(code));
    expect(normalizeRecoveryCode('o-i-l')).toBe('011');
  });

  it('в базу идёт хеш, а не сам код', () => {
    const code = generateRecoveryCode();
    const hash = hashRecoveryCode(code);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(normalizeRecoveryCode(code));
  });
});

describe('почта и пароль', () => {
  it('пароль не короче 12 знаков, без правил состава', () => {
    expect(isValidPassword('a'.repeat(11))).toBe(false);
    expect(isValidPassword('a'.repeat(12))).toBe(true);
    expect(isValidPassword('пароль пароль')).toBe(true);
    expect(isValidPassword('a'.repeat(129))).toBe(false);
  });

  it('почта', () => {
    expect(isValidEmail('master@example.com')).toBe(true);
    expect(isValidEmail('master@example')).toBe(false);
    expect(isValidEmail('a b@example.com')).toBe(false);
  });
});

describe('настройки Better Auth', () => {
  const options = betterAuthOptions({} as pg.Pool, 's'.repeat(43));

  it('регистрация выключена (Т03.07)', () => {
    expect(options.emailAndPassword.disableSignUp).toBe(true);
    expect(options.emailAndPassword.minPasswordLength).toBe(12);
  });

  it('идентификаторы записей — UUID (правило тимлида в #31)', () => {
    expect(options.advanced.database.generateId).toBe('uuid');
  });

  it('cookie сессии: httpOnly, Secure, SameSite=Lax', () => {
    expect(options.advanced.useSecureCookies).toBe(true);
    expect(options.advanced.defaultCookieAttributes).toEqual({ httpOnly: true, secure: true, sameSite: 'lax' });
  });

  it('телеметрия выключена; частоту попыток ведёт сервер', () => {
    expect(options.telemetry.enabled).toBe(false);
    expect(options.rateLimit.enabled).toBe(false);
  });

  it('доверен только адрес самого запроса', () => {
    expect(options.trustedOrigins(new Request('https://system.example/api/auth/sign-in/email'))).toEqual(['https://system.example']);
    expect(options.trustedOrigins()).toEqual([]);
  });
});
