-- Up Migration
-- Резервные копии (карточка 2.5; Т01.11, Т01.12): место копий и итог последней копии. Одна строка на Систему.
-- Секрет ключа S3 — в system_secret (имя backup-s3-secret), наружу не отдаётся.
CREATE TABLE "backup_target" (
  "single" boolean DEFAULT true NOT NULL PRIMARY KEY CHECK ("single"),
  "kind" text NOT NULL CHECK ("kind" IN ('server', 's3')),
  "endpoint" text,
  "bucket" text,
  "prefix" text,
  "access_key_id" text,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);

CREATE TABLE "backup_last" (
  "single" boolean DEFAULT true NOT NULL PRIMARY KEY CHECK ("single"),
  "at" timestamptz NOT NULL,
  "name" text NOT NULL,
  "size_bytes" bigint,
  "ok" boolean NOT NULL,
  "error" text,
  "cleanup_error" text
);
