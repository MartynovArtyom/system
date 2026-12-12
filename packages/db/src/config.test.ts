import { describe, expect, it } from 'vitest';
import { databaseConfigFromEnv, toPoolConfig } from './config.js';

describe('databaseConfigFromEnv', () => {
  it('собирает настройки из переменных официального образа и PGHOST', () => {
    expect(databaseConfigFromEnv({ PGHOST: 'db', POSTGRES_PASSWORD: 'p' })).toEqual({
      host: 'db',
      port: 5432,
      user: 'postgres',
      password: 'p',
      database: 'postgres',
    });
    expect(
      databaseConfigFromEnv({ PGHOST: 'db', PGPORT: '6543', POSTGRES_PASSWORD: 'p', POSTGRES_USER: 'u', POSTGRES_DB: 'd' }),
    ).toEqual({ host: 'db', port: 6543, user: 'u', password: 'p', database: 'd' });
  });

  it('база по умолчанию называется как пользователь', () => {
    expect(databaseConfigFromEnv({ PGHOST: 'db', POSTGRES_PASSWORD: 'p', POSTGRES_USER: 'u' })).toMatchObject({ database: 'u' });
  });

  it.each([
    ['без PGHOST', { POSTGRES_PASSWORD: 'p' }, /PGHOST/],
    ['без пароля', { PGHOST: 'db' }, /POSTGRES_PASSWORD/],
    ['плохой порт', { PGHOST: 'db', POSTGRES_PASSWORD: 'p', PGPORT: 'x' }, /PGPORT/],
    ['порт вне диапазона', { PGHOST: 'db', POSTGRES_PASSWORD: 'p', PGPORT: '70000' }, /PGPORT/],
  ])('отказ: %s', (_n, env, re) => {
    expect(() => databaseConfigFromEnv(env)).toThrow(re);
  });

  it('пароль не попадает в текст ошибки', () => {
    expect(() => databaseConfigFromEnv({ PGHOST: 'db', POSTGRES_PASSWORD: 'секрет', PGPORT: 'x' })).toThrow(/^(?!.*секрет)/);
  });
});

describe('toPoolConfig', () => {
  it('ограничивает ожидание соединения', () => {
    expect(toPoolConfig({ connectionString: 'postgres://x' })).toMatchObject({ connectionString: 'postgres://x', connectionTimeoutMillis: 3000 });
  });
});
