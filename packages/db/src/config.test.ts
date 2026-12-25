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

  it('выключает JIT на соединении, как бы ни был задан адрес базы (0.20)', () => {
    for (const config of [{ connectionString: 'postgres://x' }, { host: 'db', port: 5432, user: 'u', password: 'p', database: 'd' }]) {
      expect(toPoolConfig(config)).toMatchObject({ options: '-c jit=off' });
    }
  });
});

describe('isConnectionError', () => {
  it('узнаёт ошибки соединения и отличает их от ошибок запроса', async () => {
    const { isConnectionError } = await import('./index.js');
    const withCode = (code: string) => Object.assign(new Error('x'), { code });
    expect(isConnectionError(withCode('ECONNREFUSED'))).toBe(true);
    expect(isConnectionError(withCode('57P03'))).toBe(true);
    expect(isConnectionError(withCode('08006'))).toBe(true);
    expect(isConnectionError(new Error('Connection terminated unexpectedly'))).toBe(true);
    expect(isConnectionError(new AggregateError([withCode('ECONNREFUSED')], ''))).toBe(true);
    expect(isConnectionError(withCode('42601'))).toBe(false); // синтаксическая ошибка SQL
    expect(isConnectionError(new Error('Not run migration 1000_x is preceding already run migration 2000_y'))).toBe(false);
    expect(isConnectionError('строка')).toBe(false);
  });
});
