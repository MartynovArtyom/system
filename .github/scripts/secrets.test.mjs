// Поиск ключей. Подставные ключи собираются из кусков, чтобы сам файл теста не ловился сканером.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanLine } from './check-secrets.mjs';

const j = (...parts) => parts.join('');

test('ловит известные виды ключей', () => {
  assert.deepEqual(scanLine(j('const t = "gh', 'p_', 'A'.repeat(36), '"')), ['ключ GitHub']);
  assert.deepEqual(scanLine(j('key=AK', 'IA', 'ABCDEFGHIJKLMNOP')), ['ключ AWS']);
  assert.deepEqual(scanLine(j('sk-', 'ant-', 'api03-', 'x'.repeat(30))), ['ключ Anthropic']);
  assert.deepEqual(scanLine(j('-----BEGIN ', 'OPENSSH PRIVATE KEY-----')), ['закрытый ключ']);
  assert.deepEqual(scanLine(j('AI', 'za', 'B'.repeat(35))), ['ключ Google']);
  assert.deepEqual(scanLine(j('postgres://user:', 'Sup3rS3cret', '@db:5432/x')), ['адрес с паролем']);
  assert.deepEqual(scanLine(j('password = "', 'k8Jd02mZpq7w', '"')), ['пароль или ключ в присваивании']);
});

test('не ловит заглушки и обычный код', () => {
  assert.deepEqual(scanLine('password = "<ваш пароль сюда>"'), []);
  assert.deepEqual(scanLine('api_key: "${{ secrets.X }}"'), []);
  assert.deepEqual(scanLine('const token = process.env.GITHUB_TOKEN;'), []);
  assert.deepEqual(scanLine('integrity: sha512-abcdef=='), []);
  assert.deepEqual(scanLine('Система, версия 0123456789abcdef0123456789abcdef01234567'), []);
});

test('пометка robot-secrets: ignore пропускает строку', () => {
  assert.deepEqual(scanLine(j('gh', 'p_', 'A'.repeat(36), ' // robot-secrets: ignore')), []);
});
