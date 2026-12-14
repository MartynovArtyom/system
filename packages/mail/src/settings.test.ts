// Проверка настроек почты с экрана Э84 (Т01.13, Т01.19) и текст письма-приглашения.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { inviteMail, isValidCa, parseMailSettings } from './settings.js';

let cert = '';
beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-settings-test-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'),
    ], { stdio: 'ignore' });
    cert = readFileSync(join(dir, 'c.pem'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const good = { host: 'smtp.example.com', port: 587, user: 'robot', key: 'k', from: 'system@example.com', ca: '' };

describe('parseMailSettings', () => {
  it('берёт верные настройки; порт строкой тоже; строки обрезаются, ключ — нет', () => {
    expect(parseMailSettings(good)).toEqual({ ok: true, value: good });
    expect(parseMailSettings({ ...good, port: ' 465 ', host: ' smtp.example.com ', key: ' k ' })).toEqual({
      ok: true,
      value: { ...good, port: 465, key: ' k ' },
    });
    expect(parseMailSettings({ ...good, host: '10.0.0.5' }).ok).toBe(true);
  });

  it('без имени и ключа можно (сервер без входа); ключ без имени — отказ', () => {
    expect(parseMailSettings({ ...good, user: '', key: '' }).ok).toBe(true);
    expect(parseMailSettings({ ...good, user: '' })).toEqual({ ok: false, error: 'key-without-user' });
  });

  it('лишнее поле — отказ: выключателя проверки сертификата нет (Т01.19)', () => {
    expect(parseMailSettings({ ...good, rejectUnauthorized: false })).toEqual({ ok: false, error: 'unknown-field' });
    expect(parseMailSettings({ ...good, insecure: true })).toEqual({ ok: false, error: 'unknown-field' });
  });

  it.each([
    [{ host: '' }, 'bad-host'],
    [{ host: 'smtp example.com' }, 'bad-host'],
    [{ host: 'smtp.example.com\r\nX' }, 'bad-host'],
    [{ port: 0 }, 'bad-port'],
    [{ port: 70000 }, 'bad-port'],
    [{ port: '25a' }, 'bad-port'],
    [{ port: 1.5 }, 'bad-port'],
    [{ user: 'a\nb' }, 'bad-user'],
    [{ key: 'a\r\nRCPT TO:<x@y.z>' }, 'bad-key'],
    [{ key: 5 }, 'bad-key'],
    [{ from: 'not-an-address' }, 'bad-from'],
    [{ from: 'a@b.c\r\nBcc: x@y.z' }, 'bad-from'],
    [{ ca: 'not a pem' }, 'bad-ca'],
  ] as const)('отказ: %j → %s', (patch, error) => {
    expect(parseMailSettings({ ...good, ...patch })).toEqual({ ok: false, error });
  });
});

describe('isValidCa', () => {
  it('пусто или настоящий PEM — можно; испорченный, с мусором или ключ — нет', () => {
    expect(isValidCa('')).toBe(true);
    expect(isValidCa(cert.trim())).toBe(true);
    expect(isValidCa(`${cert}\n${cert}`)).toBe(true);
    expect(isValidCa(cert.replace(/[A-Za-z]{10}\n/, 'AAAAAAAAAA\n').replace(/\n[A-Za-z0-9+/]{20}/, '\n!!!!'))).toBe(false);
    expect(isValidCa(`${cert}\nлишнее`)).toBe(false);
    expect(isValidCa('-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----')).toBe(false); // robot-secrets: ignore — заведомо испорченный образец для теста, не ключ
    expect(isValidCa('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----')).toBe(false);
  });
});

describe('inviteMail', () => {
  it('EN и UK: ссылка — первая ссылка, отдельной строкой; срок назван', () => {
    for (const lang of ['en', 'uk'] as const) {
      const m = inviteMail(lang, 'https://x.example/invite/abc', 7);
      expect(m.text.match(/https?:\/\/\S+/)?.[0]).toBe('https://x.example/invite/abc');
      expect(m.text.split('\n')).toContain('https://x.example/invite/abc');
      expect(m.text).toContain('7');
    }
    expect(inviteMail('uk', 'l', 7).subject).toBe('Запрошення до Системи');
    expect(inviteMail('en', 'l', 7).subject).toBe('Invitation to the System');
  });
});
