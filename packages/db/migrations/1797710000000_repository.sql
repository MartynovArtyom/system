-- Up Migration
-- Репозиторий Системы (карточка 7.1, Т18.11): одно подключение на установку. Ключ лежит шифротекстом; чем он закрыт — в repository.ts.
CREATE TABLE "repository" (
  "only" boolean NOT NULL PRIMARY KEY DEFAULT true CHECK ("only"),
  "ownerId" uuid NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "kind" text NOT NULL CHECK ("kind" IN ('key', 'app')),
  "owner" text NOT NULL,
  "name" text NOT NULL,
  "keySealed" bytea NOT NULL,
  "keyLast4" text,
  "keyExpiresAt" timestamptz,
  -- 'app' (приложение GitHub) придёт следующим PR, у него последних знаков нет: вид строки задан сразу, миграции только добавляют.
  -- Ключ прежнего вида: открывает все репозитории владельца.
  "oldKind" boolean NOT NULL,
  "public" boolean NOT NULL,
  -- Итог последней проверки.
  "state" text NOT NULL CHECK ("state" IN ('connected', 'missing-rights', 'expired', 'unreachable')),
  "missingRights" text[] NOT NULL DEFAULT '{}',
  -- Меняется вместе с ключом: итог проверки прежнего ключа новому не достанется.
  "stamp" uuid NOT NULL DEFAULT gen_random_uuid(),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);
-- Список стёртого и снятых прав (7.11): отключённый или прежний ключ после возврата базы виден как снятый. Адреса и ключа в списке нет.
SELECT "removal_watch"('repository', 'INSERT OR UPDATE OR DELETE', '{only}', '{ownerId,kind}', '{keySealed,owner,name}', '{ownerId:user}');
