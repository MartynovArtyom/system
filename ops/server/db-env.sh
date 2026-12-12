#!/usr/bin/env bash
# Файл с паролем базы: db-env.sh <файл>. Создаётся один раз, готовый файл не меняется. Пароль никуда не печатается.
# Права root:deploy 640, а не root 600: файл из env_file читает сам docker compose, а выкатка идёт от deploy.
# Нового доступа это не даёт: deploy входит в группу docker.
set -Eeuo pipefail

file="${1:?путь к файлу}"
die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

if [[ -e "$file" ]]; then
  grep -Eq '^POSTGRES_PASSWORD=.+' "$file" || die "в $file нет POSTGRES_PASSWORD, исправьте файл руками"
  chown root:deploy "$file"
  chmod 640 "$file"
  echo "пароль базы уже есть, не меняю"
  exit 0
fi

# PostgreSQL запоминает пароль при создании базы: новый файл к старым данным не подойдёт.
volume="$(docker volume ls --quiet --filter 'name=^system_db-data$')" || die "Docker не ответил, есть ли том базы"
[[ -z "$volume" ]] || die "том базы есть, а $file пропал: верните файл, новый пароль не подойдёт"

umask 077
password="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
[[ "$password" =~ ^[0-9a-f]{64}$ ]] || die "случайный пароль не получен"
printf 'POSTGRES_PASSWORD=%s\n' "$password" > "$file.new"
chown root:deploy "$file.new"
chmod 640 "$file.new"
mv -f "$file.new" "$file"
echo "пароль базы создан"
