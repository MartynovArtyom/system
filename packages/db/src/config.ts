import type { PoolConfig } from 'pg';

/** Как достучаться до базы. Строка подключения — для тестов и разработки; поля — для сервера. */
export type DatabaseConfig =
  | { readonly connectionString: string }
  | {
      readonly host: string;
      readonly port: number;
      readonly user: string;
      readonly password: string;
      readonly database: string;
    };

/**
 * Настройки базы из окружения сервера. Имена переменных — как у официального образа PostgreSQL,
 * чтобы оба сервиса читали один файл окружения на сервере (/etc/system/db.env, создаёт setup.sh):
 * POSTGRES_PASSWORD обязателен, POSTGRES_USER по умолчанию postgres, POSTGRES_DB — как пользователь.
 * Адрес — PGHOST (в compose: db) и PGPORT (по умолчанию 5432). Пароль в ошибках не печатается.
 */
export function databaseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DatabaseConfig {
  const host = env['PGHOST']?.trim() ?? '';
  const password = env['POSTGRES_PASSWORD'] ?? '';
  if (host === '') throw new Error('база: не задан PGHOST (адрес сервиса базы)');
  if (password === '') throw new Error('база: не задан POSTGRES_PASSWORD (файл окружения на сервере)');
  const portRaw = env['PGPORT']?.trim() || '5432';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`база: плохой PGPORT: ${JSON.stringify(portRaw)}`);
  const user = env['POSTGRES_USER']?.trim() || 'postgres';
  const database = env['POSTGRES_DB']?.trim() || user;
  return { host, port, user, password, database };
}

export function toPoolConfig(config: DatabaseConfig): PoolConfig {
  const common: PoolConfig = {
    // /health и старт не должны висеть, когда базы нет.
    connectionTimeoutMillis: 3000,
    max: 10,
    application_name: 'system',
    // Запросы короткие и частые, а условия прав длинные: компиляция перед запуском (JIT) стоит секунды и не окупается (0.20).
    options: '-c jit=off',
  };
  if ('connectionString' in config) return { ...common, connectionString: config.connectionString };
  return { ...common, host: config.host, port: config.port, user: config.user, password: config.password, database: config.database };
}
