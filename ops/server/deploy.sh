#!/usr/bin/env bash
# Выкатка годной версии. Запускает systemd-таймер раз в 2 минуты от пользователя deploy.
# Карточка 0.5, строка ТЗ Т01.18. Порядок:
#   хеш от сторожа или верх main (DEPLOY_SOURCE) -> git fetch -> сверка полного хеша -> проверка compose -> сборка -> база и её копия ->
#   проверка на боковом порту -> переключение -> проверка -> иначе назад.
# Тома Docker скрипт не удаляет никогда: ни down --volumes, ни volume rm, ни volume prune здесь быть не должно.
# Любая ошибка до переключения оставляет работать старую версию.
set -Eeuo pipefail
umask 027

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${SYSTEM_ROOT:-/srv/system}"
REPO_URL="${REPO_URL:-git@github.com:MartynovArtyom/system.git}"
# Откуда брать хеш версии, решает только файл настроек на сервере (/etc/system/deploy.env):
#   watcher (по умолчанию) — годный хеш от сторожа по адресу APPROVED_URL;
#   main — верх ветки main, сторожа не спрашиваем. Все проверки ниже одинаковы для обоих.
DEPLOY_SOURCE="${DEPLOY_SOURCE-watcher}"
case "$DEPLOY_SOURCE" in
  watcher) : "${APPROVED_URL:?APPROVED_URL не задан: адрес сторожа берётся из /etc/system/deploy.env}" ;;
  main) ;;
  *) printf 'ОШИБКА: DEPLOY_SOURCE=%q в /etc/system/deploy.env не годится, можно watcher или main. Ничего не меняю\n' "$DEPLOY_SOURCE" >&2
    exit 1 ;;
esac

SITE_PORT=3000
CANDIDATE_PORT=3001
CANDIDATE_NAME=system-candidate
PROJECT=system
# Песочница лежит в версии отдельным файлом: без неё сайт поднимается по одному docker-compose.yml.
SANDBOX_FILE=docker-compose.sandbox.yml
SANDBOX_SERVICE=sandbox
SANDBOX_READY=/var/lib/system/sandbox/out/r/ready
# Описание сервисов берём только из каталога версии: include и extends умеют скачивать файлы из чужого репозитория или
# реестра, и это случилось бы на сервере ещё до сверки (0.35). Значение из .env версии эти переменные не меняет.
export COMPOSE_EXPERIMENTAL_GIT_REMOTE=false COMPOSE_EXPERIMENTAL_OCI_REMOTE=false
sandbox_checked='' # хеши версий, чей файл песочницы прошёл check-compose.sh в этом запуске
no_sandbox='' # почему этот сервер сейчас не поднимает песочницу; пусто — поднимает
MAX_ATTEMPTS=3
KEEP_BACKUPS=10
DB_ENV=/etc/system/db.env
SANDBOX_MARK="${SANDBOX_MARK:-/etc/system/sandbox-ok}" # ставит замер в конце setup.sh
JOURNAL_DB=system_journal # журнал живёт только в рабочей базе, в копию не входит (Т13.19)

REPO="$ROOT/repo"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
FAILED="$ROOT/failed"
BACKUPS="$ROOT/backups"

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

# Печатает хеш верха main. Ответ обязан быть ровно одной строкой с полным хешем, иначе код 1.
fetch_main_head() {
  local answer
  answer="$(timeout 60 git ls-remote "$REPO_URL" refs/heads/main)" || return 1
  if ! [[ "$answer" =~ ^([0-9a-f]{40})$'\t'refs/heads/main$ ]]; then
    log "ответ git ls-remote не является одним полным хешем main" >&2; return 1
  fi
  printf '%s' "${BASH_REMATCH[1]}"
}

compose_files() { # compose_files <site|all> <хеш> <команда...>: site — без песочницы, all — с ней
  local which="$1" sha="$2" files; shift 2
  files=(--file "$RELEASES/$sha/docker-compose.yml")
  if [[ "$which" == all ]]; then files+=(--file "$RELEASES/$sha/$SANDBOX_FILE"); fi
  SYSTEM_VERSION="$sha" docker compose --project-name "$PROJECT" --project-directory "$RELEASES/$sha" "${files[@]}" "$@"
}

# Сверка docker-compose.yml вместе с файлом песочницы. Нужна каждой версии, и прежней при откате: её мог поставить
# старый deploy.sh, который второго файла не видел. Код 2 — файлы не читаются, код 1 — просят запрещённое.
check_sandbox() {
  local model
  model="$(compose_files all "$1" config --format json --no-env-resolution)" || return 2
  bash "$HERE/check-compose.sh" "$RELEASES/$1" "$1" <<<"$model" || return 1
  sandbox_checked+=" $1 "
}

# Берём ли у этой версии песочницу: файл сверен, сервер годится, образ собран. Иначе версия идёт без неё.
sandbox_used() {
  [[ -z "$no_sandbox" && -f "$RELEASES/$1/$SANDBOX_FILE" && "$sandbox_checked" == *" $1 "* ]] && docker image inspect "system-sandbox:$1" >/dev/null 2>&1
}

compose() { # compose <хеш> <команда...>
  if sandbox_used "$1"; then compose_files all "$@"; else compose_files site "$@"; fi
}

# start_site <хеш>: сайт, база и хранилище ключей. Песочницу поднимает только start_sandbox, после проверки сайта:
# её сбой не должен отменять переключение.
start_site() {
  local services
  if ! sandbox_used "$1"; then compose_files site "$1" up --detach --no-build --remove-orphans; return; fi
  services="$(compose_files site "$1" config --services)" || return 1
  compose_files all "$1" up --detach --no-build --remove-orphans $services
}

# Сбой только пишется в журнал: сайт уже работает, а sandbox.ts без песочницы отвечает unavailable.
start_sandbox() {
  local id='' why="$no_sandbox"
  if [[ ! -f "$RELEASES/$1/$SANDBOX_FILE" ]]; then return 0; fi
  if [[ -z "$why" && "$sandbox_checked" != *" $1 "* ]]; then why="$SANDBOX_FILE этой версии не прошёл сверку"; fi
  if ! sandbox_used "$1"; then log "песочница: не включена, причина: ${why:-нет её образа}"; return 0; fi
  # Контейнер всегда новый, и при откате тоже: у прежнего счётчик перезапусков не ноль (песочница перезапускается после
  # каждого кода), а у оставшегося от неудачного запуска снят автоперезапуск.
  if ! compose_files all "$1" up --detach --no-build --no-deps --force-recreate "$SANDBOX_SERVICE"; then
    # Сначала снять автоперезапуск: иначе Docker может не удалить контейнер и поднимать его несколько раз в секунду.
    id="$(compose_files all "$1" ps --all --quiet "$SANDBOX_SERVICE")" || true
    if [[ -n "$id" ]]; then docker update --restart=no $id >/dev/null || true; docker rm --force $id >/dev/null || true; fi
    log "песочница: не поднялась, причина: контейнер не запустился"; return 0
  fi
  # Отметка ready могла остаться от прежнего контейнера, поэтому смотрим ещё, что новый ни разу не падал.
  id="$(compose_files all "$1" ps --all --quiet "$SANDBOX_SERVICE")" || true
  for _ in $(seq 1 10); do
    sleep 3
    if [[ "$(docker inspect --format '{{.State.Running}} {{.RestartCount}}' "$id" 2>/dev/null)" == 'true 0' ]] \
      && compose_files all "$1" exec -T system test -e "$SANDBOX_READY" </dev/null; then
      log "песочница: работает"; return 0
    fi
  done
  log "песочница: не поднялась, причина: нет отметки готовности за 30 секунд"
}

remove_candidate() { docker rm --force "$CANDIDATE_NAME" >/dev/null 2>&1 || true; }

# start_db <хеш> <текущий хеш>: поднимает базу до боковой проверки. Если базой уже пользуется текущая версия,
# её контейнер не пересоздаём: новые настройки базы применит переключение.
start_db() {
  local args=(up --detach --no-build) services=''
  if [[ -n "$2" ]]; then services="$(compose "$2" config --services)" || return 1; fi
  if grep -qx db <<<"$services"; then args+=(--no-recreate); fi
  compose "$1" "${args[@]}" db || return 1
  # По TCP: при первом запуске образ поднимает временный сервер только на сокете, он не считается.
  for _ in $(seq 1 60); do
    if compose "$1" exec -T db pg_isready --quiet --host=127.0.0.1 </dev/null; then return 0; fi
    sleep 1
  done
  log "база не отвечает за 60 попыток" >&2; return 1
}

# Копия до смены структуры базы. Возвращают её только руками, с потерей записанного позже (README).
backup_data() {
  local file old
  file="$BACKUPS/$(date -u +%Y%m%dT%H%M%SZ)-$1.sql"
  mkdir -p "$BACKUPS" && chmod 700 "$BACKUPS" || return 1
  # Без --clean: подъём из копии ничего не удаляет. Если базы журнала ещё нет, исключение ничего не меняет.
  if ! (umask 077; compose "$1" exec -T db pg_dumpall --username=postgres --exclude-database="$JOURNAL_DB" </dev/null >"$file.new") \
    || [[ ! -s "$file.new" ]]; then
    rm -f "$file.new"; return 1
  fi
  mv -f "$file.new" "$file" || return 1
  old=("$BACKUPS"/*.sql)
  if (( ${#old[@]} > KEEP_BACKUPS )); then rm -f "${old[@]:0:${#old[@]}-KEEP_BACKUPS}"; fi
  log "копия данных: $(basename "$file"), без базы журнала $JOURNAL_DB"
}

# run_candidate <хеш> <описание compose>: те же переменные и та же база, что у сервиса system, но без томов.
run_candidate() {
  local args=(--detach --name "$CANDIDATE_NAME" --publish "127.0.0.1:$CANDIDATE_PORT:3000"
    --memory 512m --cap-drop ALL --security-opt no-new-privileges)
  if jq -e '.services | has("db")' <<<"$2" >/dev/null; then args+=(--network "${PROJECT}_default"); fi
  if jq -e '.services.system | has("env_file")' <<<"$2" >/dev/null; then args+=(--env-file "$DB_ENV"); fi
  jq -r '.services.system.environment // {} | to_entries[] | select(.value != null) | "\(.key)=\(.value)"' <<<"$2" \
    | docker run "${args[@]}" --env-file /dev/stdin "system:$1" >/dev/null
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
    docker image rm "system-sandbox:$sha" >/dev/null 2>&1 || true
  done
  docker builder prune --force --max-used-space 3GB >/dev/null || true
}

main() {
  local approved rc=0 current='' actual compose_model runsc

  mkdir -p "$RELEASES"
  cd "$ROOT" # docker compose требует доступный текущий каталог
  exec 9> "$ROOT/deploy.lock"
  flock --nonblock 9 || { log "предыдущая выкатка ещё идёт"; return 0; }

  if [[ "$DEPLOY_SOURCE" == main ]]; then
    approved="$(fetch_main_head)" || die "верх main не получен, ничего не меняю"
  else
    approved="$(fetch_approved)" || rc=$?
    if (( rc == 2 )); then log "у сторожа ещё нет годной версии"; return 0; fi
    (( rc == 0 )) || die "ответ сторожа не принят, ничего не меняю"
  fi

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
    log "предложена более старая версия $approved, остаюсь на $current"; return 0
  fi

  log "новая версия: $approved (сейчас: ${current:-нет}, источник: $DEPLOY_SOURCE)"
  # gVisor обновляется сам, поэтому какая версия стояла при выкатке, видно только отсюда.
  read -r runsc < <(runsc --version 2>/dev/null) || runsc='не установлен'
  log "gVisor: $runsc"
  git -C "$REPO" worktree remove --force "$RELEASES/$approved" 2>/dev/null || true
  rm -rf "${RELEASES:?}/$approved"
  git -C "$REPO" worktree prune
  # Права файлов версии попадают в образ, а сервер там работает не от root: с umask 027 он их не прочтёт.
  # На сервере их по-прежнему закрывает каталог $ROOT (750).
  (umask 022; git -C "$REPO" worktree add --quiet --detach "$RELEASES/$approved" "$approved") \
    || reject "$approved" "не удалось получить файлы версии"
  actual="$(git -C "$RELEASES/$approved" rev-parse HEAD)"
  [[ "$actual" == "$approved" ]] || die "хеш файлов $actual не равен годному $approved, стоп"

  # Compose может дать права root, поэтому разрешено только известное. Скрипт проверки — с сервера, не из версии.
  # Проверяются оба вида: сам docker-compose.yml и он же вместе с песочницей, даже если она здесь не включена.
  compose_model="$(compose_files site "$approved" config --format json --no-env-resolution)" \
    || reject "$approved" "docker-compose.yml не читается"
  bash "$HERE/check-compose.sh" "$RELEASES/$approved" "$approved" <<<"$compose_model" \
    || reject "$approved" "docker-compose.yml просит запрещённое"

  # Без отметки замера или годного gVisor код не выполняется вовсе: песочница бывает только под runsc.
  if jq -e '.services | has("sandbox")' <<<"$compose_model" >/dev/null; then
    reject "$approved" "sandbox стоит в docker-compose.yml, а его место в $SANDBOX_FILE"
  fi
  if [[ -f "$RELEASES/$approved/$SANDBOX_FILE" ]]; then
    check_sandbox "$approved" || rc=$?
    case "$rc" in
      0) ;;
      2) reject "$approved" "$SANDBOX_FILE не читается" ;;
      *) reject "$approved" "$SANDBOX_FILE просит запрещённое" ;;
    esac
  fi
  if [[ ! -f "$SANDBOX_MARK" ]]; then no_sandbox='на сервере не было удачного замера, его делает setup.sh'
  else no_sandbox="$(bash "$HERE/runsc-check.sh")" || no_sandbox="${no_sandbox:-проверка gVisor не ответила}"; fi

  compose_files site "$approved" build || reject "$approved" "сборка упала"
  if [[ -z "$no_sandbox" && -f "$RELEASES/$approved/$SANDBOX_FILE" ]]; then
    compose_files all "$approved" build "$SANDBOX_SERVICE" \
      || { log "образ песочницы не собрался, версия идёт без неё" >&2; docker image rm "system-sandbox:$approved" >/dev/null 2>&1 || true; }
  fi
  if jq -e '.services | has("db")' <<<"$compose_model" >/dev/null; then
    start_db "$approved" "$current" || reject "$approved" "база не поднялась"
    backup_data "$approved" || reject "$approved" "копия данных не снята"
  else
    log "копия данных: у версии нет базы"
  fi

  # Боковой запуск: та же база, без томов и без токена туннеля, виден только самому серверу.
  # Миграции выполняет он, поэтому они только добавляющие: текущая версия работает на новой схеме.
  remove_candidate
  trap remove_candidate EXIT
  # Проверка — установленная копия: из самой версии на сервере не выполняется ничего, только в её контейнерах (карточка 0.35).
  run_candidate "$approved" "$compose_model" || reject "$approved" "новая сборка не запустилась"
  bash "$HERE/smoke.sh" "http://127.0.0.1:$CANDIDATE_PORT" "$approved" \
    || reject "$approved" "проверка новой сборки не прошла"
  remove_candidate

  if start_site "$approved" \
    && bash "$HERE/smoke.sh" "http://127.0.0.1:$SITE_PORT" "$approved"; then
    ln -sfn "$RELEASES/$approved" "$CURRENT.new"
    mv -T "$CURRENT.new" "$CURRENT"
    rm -f "$FAILED"
    log "развёрнута версия $approved"
    start_sandbox "$approved"
    cleanup_old "$approved" "$current"
    return 0
  fi

  if [[ -n "$current" ]]; then
    log "после переключения проверка не прошла, возвращаю $current" >&2
    if [[ -f "$RELEASES/$current/$SANDBOX_FILE" ]]; then check_sandbox "$current" || true; fi # не прошла — сайт без песочницы
    start_site "$current" \
      && bash "$HERE/smoke.sh" "http://127.0.0.1:$SITE_PORT" "$current" \
      || log "ВНИМАНИЕ: прежняя версия $current тоже не отвечает" >&2
    start_sandbox "$current"
  else
    compose "$approved" down || true
  fi
  reject "$approved" "проверка после переключения не прошла"
}

main "$@"
