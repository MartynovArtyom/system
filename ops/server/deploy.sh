#!/usr/bin/env bash
# Выкатка годной версии. Запускает systemd-таймер раз в 2 минуты от пользователя deploy.
# Карточка 0.5, строка ТЗ Т01.18. Порядок:
#   ответ сторожа -> git fetch -> сверка полного хеша -> проверка compose -> сборка -> копия данных ->
#   проверка на боковом порту -> переключение -> проверка -> иначе назад.
# Любая ошибка до переключения оставляет работать старую версию.
set -Eeuo pipefail
umask 027

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${SYSTEM_ROOT:-/srv/system}"
REPO_URL="${REPO_URL:-git@github.com:MartynovArtyom/system.git}"
# Адрес сторожа приходит только из файла настроек на сервере (/etc/system/deploy.env).
: "${APPROVED_URL:?APPROVED_URL не задан: адрес сторожа берётся из /etc/system/deploy.env}"

SITE_PORT=3000
CANDIDATE_PORT=3001
CANDIDATE_NAME=system-candidate
PROJECT=system
MAX_ATTEMPTS=3

REPO="$ROOT/repo"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
FAILED="$ROOT/failed"

export GIT_SSH_COMMAND="ssh -i $ROOT/.ssh/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/etc/system/github_known_hosts"
export GIT_TERMINAL_PROMPT=0

log() { printf '%s\n' "$*"; }
die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

# Печатает годный хеш. Код 2 — годной версии ещё нет (404), код 1 — ответ негодный.
fetch_approved() {
  local body_file code body exact=no
  body_file="$(mktemp)"
  # Без -k и без -L: сертификат проверяется, перенаправления не принимаются.
  if ! code="$(curl --silent --show-error --proto '=https' --max-time 20 --max-filesize 1024 \
      --output "$body_file" --write-out '%{http_code}' "$APPROVED_URL")"; then
    rm -f "$body_file"; return 1
  fi
  # Берём первые 40 байт и сверяем файл побайтно: лишнего в теле быть не должно, даже нулевого байта.
  body="$(head -c 40 "$body_file" | tr -d '\0')"
  if cmp -s "$body_file" <(printf '%s' "$body") || cmp -s "$body_file" <(printf '%s\n' "$body"); then exact=yes; fi
  rm -f "$body_file"
  if [[ "$code" == 404 ]]; then return 2; fi
  if [[ "$code" != 200 ]]; then log "сторож ответил кодом $code" >&2; return 1; fi
  if [[ "$exact" != yes ]] || ! [[ "$body" =~ ^[0-9a-f]{40}$ ]]; then
    log "тело ответа сторожа не является полным хешем" >&2; return 1
  fi
  printf '%s' "$body"
}

compose() { # compose <хеш> <команда...>
  local sha="$1"; shift
  SYSTEM_VERSION="$sha" docker compose --project-name "$PROJECT" \
    --project-directory "$RELEASES/$sha" --file "$RELEASES/$sha/docker-compose.yml" "$@"
}

remove_candidate() { docker rm --force "$CANDIDATE_NAME" >/dev/null 2>&1 || true; }

# Данных на этапе 0 нет. Если тома появились, а копия ещё не написана, выкатка встаёт.
backup_data() {
  local volumes
  volumes="$(docker volume ls --quiet --filter "label=com.docker.compose.project=$PROJECT")" || return 1
  if [[ -n "$volumes" ]]; then
    log "у Системы появились тома данных, а снятие копии ещё не написано" >&2; return 1
  fi
  log "копия данных: данных пока нет"
}

attempts_for() {
  local sha n
  if [[ -f "$FAILED" ]] && read -r sha n < "$FAILED" && [[ "$sha" == "$1" ]]; then printf '%s' "$n"; else printf 0; fi
}

reject() { # reject <хеш> <причина>: считает попытки, старая версия остаётся
  local n; n=$(( $(attempts_for "$1") + 1 ))
  printf '%s %s\n' "$1" "$n" > "$FAILED"
  die "версия $1 не развёрнута (попытка $n из $MAX_ATTEMPTS): $2"
}

cleanup_old() { # оставить текущую и предыдущую версии
  local dir sha
  for dir in "$RELEASES"/*; do
    [[ -d "$dir" ]] || continue
    sha="$(basename "$dir")"
    [[ "$sha" == "$1" || "$sha" == "$2" ]] && continue
    git -C "$REPO" worktree remove --force "$dir" || true
    docker image rm "system:$sha" >/dev/null 2>&1 || true
  done
  docker builder prune --force --max-used-space 3GB >/dev/null || true
}

main() {
  local approved rc=0 current='' actual compose_model

  mkdir -p "$RELEASES"
  cd "$ROOT" # docker compose требует доступный текущий каталог
  exec 9> "$ROOT/deploy.lock"
  flock --nonblock 9 || { log "предыдущая выкатка ещё идёт"; return 0; }

  approved="$(fetch_approved)" || rc=$?
  if (( rc == 2 )); then log "у сторожа ещё нет годной версии"; return 0; fi
  (( rc == 0 )) || die "ответ сторожа не принят, ничего не меняю"

  if [[ -L "$CURRENT" ]]; then current="$(basename "$(readlink "$CURRENT")")"; fi
  [[ "$approved" == "$current" ]] && return 0
  if (( $(attempts_for "$approved") >= MAX_ATTEMPTS )); then
    log "версия $approved уже не прошла $MAX_ATTEMPTS раза, жду следующую"; return 0
  fi

  if [[ ! -d "$REPO" ]]; then git init --quiet --bare "$REPO"; fi
  git -C "$REPO" fetch --quiet --prune --no-tags "$REPO_URL" '+refs/heads/main:refs/heads/main' \
    || die "git fetch не удался, ничего не меняю"

  git -C "$REPO" merge-base --is-ancestor "$approved" refs/heads/main 2>/dev/null \
    || die "хеша $approved нет в main, ничего не меняю"
  # Хранилище сторожа может на минуту отдать прежнее значение: назад по истории не идём.
  if [[ -n "$current" ]] && git -C "$REPO" merge-base --is-ancestor "$approved" "$current" 2>/dev/null; then
    log "сторож отдал более старую версию $approved, остаюсь на $current"; return 0
  fi

  log "новая годная версия: $approved (сейчас: ${current:-нет})"
  git -C "$REPO" worktree remove --force "$RELEASES/$approved" 2>/dev/null || true
  rm -rf "${RELEASES:?}/$approved"
  git -C "$REPO" worktree prune
  git -C "$REPO" worktree add --quiet --detach "$RELEASES/$approved" "$approved" \
    || reject "$approved" "не удалось получить файлы версии"
  actual="$(git -C "$RELEASES/$approved" rev-parse HEAD)"
  [[ "$actual" == "$approved" ]] || die "хеш файлов $actual не равен годному $approved, стоп"

  # Compose может дать права root, поэтому разрешено только известное. Скрипт проверки — с сервера, не из версии.
  compose_model="$(compose "$approved" config --format json --no-env-resolution)" \
    || reject "$approved" "docker-compose.yml не читается"
  bash "$HERE/check-compose.sh" "$RELEASES/$approved" "$approved" <<<"$compose_model" \
    || reject "$approved" "docker-compose.yml просит запрещённое"

  compose "$approved" build || reject "$approved" "сборка упала"
  backup_data || reject "$approved" "копия данных не снята"

  # Боковой запуск: без томов данных и без токена туннеля, виден только самому серверу.
  remove_candidate
  trap remove_candidate EXIT
  docker run --detach --name "$CANDIDATE_NAME" --publish "127.0.0.1:$CANDIDATE_PORT:3000" \
    --memory 512m --cap-drop ALL --security-opt no-new-privileges "system:$approved" >/dev/null \
    || reject "$approved" "новая сборка не запустилась"
  bash "$RELEASES/$approved/ops/server/smoke.sh" "http://127.0.0.1:$CANDIDATE_PORT" "$approved" \
    || reject "$approved" "проверка новой сборки не прошла"
  remove_candidate

  if compose "$approved" up --detach --no-build --remove-orphans \
    && bash "$RELEASES/$approved/ops/server/smoke.sh" "http://127.0.0.1:$SITE_PORT" "$approved"; then
    ln -sfn "$RELEASES/$approved" "$CURRENT.new"
    mv -T "$CURRENT.new" "$CURRENT"
    rm -f "$FAILED"
    log "развёрнута версия $approved"
    cleanup_old "$approved" "$current"
    return 0
  fi

  if [[ -n "$current" ]]; then
    log "после переключения проверка не прошла, возвращаю $current" >&2
    compose "$current" up --detach --no-build --remove-orphans \
      && bash "$RELEASES/$current/ops/server/smoke.sh" "http://127.0.0.1:$SITE_PORT" "$current" \
      || log "ВНИМАНИЕ: прежняя версия $current тоже не отвечает" >&2
  else
    compose "$approved" down || true
  fi
  reject "$approved" "проверка после переключения не прошла"
}

main "$@"
