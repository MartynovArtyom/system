#!/usr/bin/env bash
# Проверка deploy.sh без сети и Docker: настоящий git, подставные curl, docker и sleep.
# Запуск: bash ops/server/test/deploy.test.sh
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export T REAL_GIT="$(command -v git)"

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
git init --quiet --initial-branch=main "$T/src"
mkdir -p "$T/src/ops/server" "$T/bin"
cp "$here/smoke.sh" "$T/src/ops/server/smoke.sh"
echo 'services: {}' > "$T/src/docker-compose.yml"
echo 'FROM scratch' > "$T/src/Dockerfile"
ln -s /etc "$T/src/outside"
commit() { echo "$1" > "$T/src/n"; git -C "$T/src" add -A; git -C "$T/src" commit --quiet -m "$1"; git -C "$T/src" rev-parse HEAD; }
A="$(commit a)"; B="$(commit b)"; C="$(commit c)"
git -C "$T/src" checkout --quiet -b side; SIDE="$(commit side)"; git -C "$T/src" checkout --quiet main

# curl: сторож отвечает из файлов, сайт — версией, которую «запустил» подставной docker.
cat > "$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
url="${!#}"; out=''; format=''
while (( $# )); do [[ "$1" == --output ]] && out="$2"; [[ "$1" == --write-out ]] && format="$2"; shift; done
# Сайт: /health показывает версию, на / хеша нет. Ответ / можно задать файлом $T/page-<порт>: «код [Location]».
site() { # site <версия>
  local code=200 to='' port="${url#http://127.0.0.1:}"
  if [[ "$url" == */health ]]; then
    [[ -f "$T/other-version" ]] && set -- "$(cat "$T/other-version")"
    echo "{\"status\":\"ok\",\"version\":\"$1\"}"; return
  fi
  [[ -f "$T/page-${port%/}" ]] && read -r code to < "$T/page-${port%/}"
  [[ "$code" == 000 ]] && exit 52
  case "$to" in //*) to="http:$to" ;; /*) to="${url%/}$to" ;; esac # полный адрес, как у настоящего curl
  [[ -n "$out" ]] || echo 'страница без хеша'
  format="${format//'%{http_code}'/$code}"; printf '%s' "${format//'%{redirect_url}'/$to}"
}
case "$url" in
  https://watcher.invalid/approved) touch "$T/watcher-asked"
    [[ -f "$T/net-down" ]] && exit 6
    cat "$T/body" > "$out"; cat "$T/code" ;;
  http://127.0.0.1:3001/*) [[ -f "$T/bad-candidate" ]] && exit 22
    [[ -s "$T/unreadable" ]] && { echo "процесс не от root не прочтёт: $(head -n 3 "$T/unreadable" | tr '\n' ' ')" >&2; exit 22; }
    if [[ -s "$T/not-ready" ]]; then sed -i 1d "$T/not-ready"; exit 22; fi # столько раз /health ещё не готов
    site "$(cat "$T/candidate")" ;;
  http://127.0.0.1:3000/*) v="$(cat "$T/site")"; [[ -f "$T/bad-site" && "$v" == "$(cat "$T/bad-site")" ]] && exit 22
    site "$v" ;;
  *) exit 7 ;;
esac
EOF
cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$T/docker.log"
case "$*" in
  compose*' config --services') echo system; grep -qsx "$SYSTEM_VERSION" "$T/db-versions" && echo db; exit 0 ;;
  compose*' config '*) # вид вывода снят с Docker Compose 5.8.1; правка $T/compose-edit — фильтр jq
    dir="$(sed -E 's/.*--project-directory ([^ ]+).*/\1/' <<<"$*")"
    jq -n --arg dir "$dir" --arg v "$SYSTEM_VERSION" '{name: "system",
      networks: {default: {name: "system_default", ipam: {}}},
      services: {system: {restart: "unless-stopped", command: null, entrypoint: null, image: "system:\($v)",
        networks: {default: null},
        build: {context: $dir, dockerfile: "Dockerfile", args: {SYSTEM_VERSION: $v}},
        ports: [{mode: "ingress", host_ip: "127.0.0.1", target: 3000, published: "3000", protocol: "tcp"}]}}}' \
      | if grep -qsx "$SYSTEM_VERSION" "$T/db-versions"; then jq --arg digest "$(printf '0%.0s' {1..64})" '
          .volumes = {"db-data": {name: "system_db-data"}}
          | .services.system += {environment: {PGHOST: "db"}, env_file: [{path: "/etc/system/db.env"}],
              depends_on: {db: {condition: "service_healthy", required: true}}}
          | .services.db = {restart: "unless-stopped", command: null, entrypoint: null, networks: {default: null},
              image: "postgres:17-alpine@sha256:\($digest)", env_file: [{path: "/etc/system/db.env"}],
              volumes: [{type: "volume", source: "db-data", target: "/var/lib/postgresql/data", volume: {}}],
              healthcheck: {test: ["CMD", "pg_isready", "--host=127.0.0.1", "--username=postgres"], interval: "5s"}}'; else cat; fi \
      | jq "$(cat "$T/compose-edit" 2>/dev/null || echo .)" ;;
  compose*' build') [[ -f "$T/bad-build" ]] && exit 1
    # Права файлов переходят в образ, процесс там не root: запоминаем то, что он не прочтёт.
    dir="$(sed -E 's/.*--project-directory ([^ ]+).*/\1/' <<<"$*")"
    find "$dir" \( -type f ! -perm -o=r -o -type d ! -perm -o=rx \) > "$T/unreadable" ;;
  compose*' exec -T db pg_isready '*) [[ ! -f "$T/bad-db" ]] ;;
  compose*' exec -T db pg_dumpall '*) [[ -f "$T/bad-dump" ]] && exit 1; [[ -f "$T/bad-empty-dump" ]] && exit 0
    echo 'CREATE TABLE t();' # база журнала попадает в копию, пока её не исключили
    [[ " $* " == *' --exclude-database=system_journal '* ]] || printf '%s\n' 'CREATE DATABASE system_journal;' '\connect system_journal' ;;
  compose*' up '*' db') ;;
  compose*' up '*) echo "$SYSTEM_VERSION" > "$T/site" ;;
  run*) cat > "$T/candidate-env"; last="${!#}"; echo "${last#system:}" > "$T/candidate" ;;
esac
EOF
# git настоящий; ответ ls-remote можно подменить файлом $T/ls-remote или ошибкой $T/ls-remote-fails.
cat > "$T/bin/git" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == ls-remote ]]; then
  echo "$*" >> "$T/ls-remote.log"
  [[ -f "$T/ls-remote-fails" ]] && exit 128
  [[ -f "$T/ls-remote" ]] && { cat "$T/ls-remote"; exit 0; }
fi
exec "$REAL_GIT" "$@"
EOF
printf '#!/bin/sh\n' > "$T/bin/sleep"
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" SYSTEM_ROOT="$T/root" REPO_URL="$T/src" APPROVED_URL=https://watcher.invalid/approved

pass=0
fail() { echo "НЕ ПРОШЛО: $1"; cat "$T/out"; exit 1; }
reset_env() { rm -rf "$T/root" "$T"/bad-* "$T/compose-edit" "$T/net-down" "$T/db-versions" "$T/not-ready" "$T/watcher-asked" "$T/other-version" "$T"/page-* "$T"/ls-remote* "$T/site" "$T/candidate"; mkdir -p "$T/root"; : > "$T/docker.log"; }
answer() { printf '%s' "$1" > "$T/code"; printf "$2" > "$T/body"; }
run() { local rc=0; env "$@" bash "$here/deploy.sh" > "$T/out" 2>&1 || rc=$?; echo "$rc" > "$T/rc"; } # run [настройки env]
current() { [[ -L "$T/root/current" ]] && basename "$(readlink "$T/root/current")" || echo none; }
check() { # check <название> <код выхода> <текущая версия>
  [[ "$(cat "$T/rc")" == "$2" ]] || fail "$1: код $(cat "$T/rc"), ждали $2"
  [[ "$(current)" == "$3" ]] || fail "$1: версия $(current), ждали $3"
  pass=$((pass + 1)); echo "ok: $1"
}
untouched() { [[ ! -s "$T/docker.log" ]] || fail "$1: docker не должен был вызываться"; }

reset_env
answer 200 "$A\n"; run; check 'первая годная версия разворачивается' 0 "$A"
: > "$T/docker.log"; run; check 'та же версия: ничего не делается' 0 "$A"; untouched 'та же версия'

# Негодные ответы сторожа: версия не меняется, docker не трогаем.
bad() { : > "$T/docker.log"; answer "$2" "$3"; run; check "$1" "$4" "$A"; untouched "$1"; }
bad '404: годной версии нет' 404 'not found' 0
bad '500 с верным хешем' 500 "$B" 1
bad '302 с верным хешем' 302 "$B" 1
bad 'короткий хеш' 200 "${B:0:7}" 1
bad 'заглавные буквы' 200 "${B^^}" 1
bad 'два перевода строки' 200 "$B\n\n" 1
bad 'пробел перед хешем' 200 " $B" 1
bad 'нулевой байт в теле' 200 "$B\\000" 1
bad 'хеш с хвостом' 200 "${B}x" 1
bad 'пустое тело' 200 '' 1
bad 'несуществующий хеш' 200 '0123456789abcdef0123456789abcdef01234567' 1
bad 'хеш не из main' 200 "$SIDE" 1
touch "$T/net-down"; bad 'ошибка сети или TLS' 200 "$B" 1; rm "$T/net-down"

answer 200 "$B"
touch "$T/bad-build"; run; check 'сборка упала: старая версия остаётся' 1 "$A"; rm "$T/bad-build"
[[ "$(cat "$T/site")" == "$A" ]] || fail 'сайт переключился при упавшей сборке'
touch "$T/bad-candidate"; run; check 'проверка не прошла: старая версия остаётся' 1 "$A"
[[ "$(cat "$T/site")" == "$A" ]] || fail 'сайт переключился при упавшей проверке'
grep -q 'up --detach' <(tail -n 3 "$T/docker.log") && fail 'compose up при упавшей проверке'
run; check 'третья неудача' 1 "$A"; rm "$T/bad-candidate"
: > "$T/docker.log"; run; check 'после трёх неудач версия пропускается' 0 "$A"; untouched 'после трёх неудач'
answer 200 "$C"; run; check 'следующая годная версия разворачивается' 0 "$C"
: > "$T/docker.log"; answer 200 "$B"; run; check 'назад по истории не идём' 0 "$C"; untouched 'назад по истории'

reset_env
answer 200 "$A"; run; answer 200 "$B"; echo "$B" > "$T/bad-site"
run; check 'сбой после переключения: откат' 1 "$A"
[[ "$(cat "$T/site")" == "$A" ]] || fail 'после отката сайт не на старой версии'

# --- база: A без базы, B и C с базой ---
line() { grep -nE -- "$1" "$T/docker.log" | tail -n 1 | cut -d: -f1; }
dumps() { find "$T/root/backups" -name '*.sql' 2>/dev/null | wc -l; }
with_db() { reset_env; answer 200 "$A"; run; printf '%s\n' "$B" "$C" > "$T/db-versions"; answer 200 "$B"; : > "$T/docker.log"; }

with_db; printf '1\n2\n3\n' > "$T/not-ready"
run; check 'первая версия с базой: ждём готовности и переключаемся' 0 "$B"
grep -qE ' up .*--no-recreate' "$T/docker.log" && fail 'базу, которой никто не пользуется, можно пересоздать'
[[ "$(line ' up .* db$')" -lt "$(line pg_isready)" && "$(line pg_isready)" -lt "$(line pg_dumpall)" \
  && "$(line pg_dumpall)" -lt "$(line '^run ')" && "$(line '^run ')" -lt "$(line ' up .*--remove-orphans')" ]] \
  || fail 'порядок: база, готовность, копия, боковой запуск, переключение'
grep -E '^run ' "$T/docker.log" | grep -q -- '--network system_default .*--env-file /etc/system/db.env' || fail 'боковой запуск не видит базу'
[[ "$(cat "$T/candidate-env")" == PGHOST=db ]] || fail 'боковой запуск не получил PGHOST'
[[ "$(dumps)" == 1 && "$(stat -c %a "$T/root/backups" "$T/root/backups/"*.sql | tr '\n' ' ')" == '700 600 ' ]] || fail 'копия базы или её права'
pass=$((pass + 1)); echo 'ok: база поднята, копия снята до бокового запуска, права 600'

# Журнал (Т13.19): в копии его нет, а сама копия ничего не удаляет, значит подъём из неё журнал не трогает.
grep -q 'CREATE TABLE t();' "$T/root/backups/"*.sql || fail 'в копии нет рабочей базы'
grep -q 'system_journal' "$T/root/backups/"*.sql && fail 'база журнала попала в копию'
grep ' pg_dumpall ' "$T/docker.log" | grep -Eq -- ' (-c|--clean|--if-exists)( |$)' && fail 'подъём из копии удалял бы базы'
grep -q 'копия данных: .*, без базы журнала system_journal$' "$T/out" || fail 'в записи выкатки не видно, что копия без журнала'
pass=$((pass + 1)); echo 'ok: база журнала в копию не входит, копия ничего не удаляет'

for i in $(seq 10 21); do echo old > "$T/root/backups/200001${i}T000000Z-old.sql"; done
: > "$T/docker.log"; answer 200 "$C"; run; check 'следующая версия с базой' 0 "$C"
grep -qE ' up .*--no-recreate db$' "$T/docker.log" || fail 'база работающей версии пересоздана до проверки новой'
[[ "$(dumps)" == 10 && ! -e "$T/root/backups/20000112T000000Z-old.sql" && -e "$T/root/backups/20000121T000000Z-old.sql" ]] || fail 'хранятся не 10 последних копий'
pass=$((pass + 1)); echo 'ok: хранятся 10 последних копий'

for flag in bad-db bad-dump bad-empty-dump; do
  with_db; touch "$T/$flag"; run; check "$flag: выкатка встаёт, старая версия остаётся" 1 "$A"
  grep -Eq '^run |--remove-orphans' "$T/docker.log" && fail "$flag: запуск без базы или копии"
  [[ "$(dumps)" == 0 && -z "$(find "$T/root/backups" -name '*.new' 2>/dev/null)" ]] || fail "$flag: осталась негодная копия"
done

with_db; echo "$B" > "$T/bad-site"; run; check 'версия с базой упала после переключения: откат' 1 "$A"
reset_env; echo "$A" > "$T/db-versions"; echo "$A" > "$T/bad-site"; answer 200 "$A"; run; check 'первая версия с базой упала: снимаем контейнеры' 1 none
grep -q ' down$' "$T/docker.log" || fail 'контейнеры не сняты'
# Тома не удаляем никогда: ни в журнале подставного docker, ни в самих скриптах (без комментариев).
grep -Eq 'volume (rm|remove|prune)|system prune|(down|docker rm|compose rm).* (-v|--volumes)' \
  <<<"$(grep -hv '^ *#' "$here/deploy.sh" "$here/docker-config.sh" "$here/setup.sh" "$here/db-env.sh"; cat "$T/docker.log")" \
  && fail 'тома удаляются'
pass=$((pass + 1)); echo 'ok: тома никто не удаляет'

# Compose годной версии просит лишнее: отказ до сборки, старая версия остаётся.
reset_env
answer 200 "$A"; run; check 'обычный compose проходит' 0 "$A"
answer 200 "$B"
forbid() { # forbid <название> <фильтр jq, который портит описание>
  rm -f "$T/root/failed"; : > "$T/docker.log"; printf '%s' "$2" > "$T/compose-edit"
  run; check "compose: $1" 1 "$A"
  grep -q 'compose: запрещено' "$T/out" || fail "$1: отказ не от проверки compose"
  grep -Eq ' build$| up |^run ' "$T/docker.log" && fail "$1: сборка или запуск после отказа"
  rm "$T/compose-edit"
}
forbid 'privileged' '.services.system.privileged = true'
forbid 'cap_add' '.services.system.cap_add = ["SYS_ADMIN"]'
forbid 'devices' '.services.system.devices = [{source: "/dev/vda", target: "/dev/vda", permissions: "rwm"}]'
forbid 'network_mode: host' '.services.system.network_mode = "host"'
forbid 'pid: host' '.services.system.pid = "host"'
forbid 'ipc: host' '.services.system.ipc = "host"'
forbid 'userns_mode: host' '.services.system.userns_mode = "host"'
forbid 'security_opt unconfined' '.services.system.security_opt = ["seccomp:unconfined"]'
forbid 'том с путём хоста' '.services.system.volumes = [{type: "bind", source: "/", target: "/host"}]'
forbid 'именованный том' '.volumes = {data: {name: "system_data"}}'
forbid 'env_file' '.services.system.env_file = [{path: "/srv/system/.ssh/id_ed25519"}]'
forbid 'secrets' '.secrets = {k: {file: "/srv/system/.ssh/id_ed25519"}}'
forbid 'post_start' '.services.system.post_start = [{command: ["id"], privileged: true}]'
forbid 'порт без host_ip' 'del(.services.system.ports[0].host_ip)'
forbid 'порт на 0.0.0.0' '.services.system.ports[0].host_ip = "0.0.0.0"'
forbid 'внешняя сеть' '.networks.default = {name: "host", external: true}'
forbid 'вторая сеть' '.networks.other = {name: "other"}'
forbid 'чужой образ' '.services.system.image = "evil:latest"'
forbid 'любой security_opt' '.services.system.security_opt = ["no-new-privileges:true"]'
forbid 'второй сервис' '.services.two = .services.system'
forbid 'сервис с другим именем' '.services = {site: .services.system}'
forbid 'build.context вне каталога' '.services.system.build.context = "/etc"'
forbid 'build.context через ..' '.services.system.build.context += "/../.."'
forbid 'build.context через ссылку' '.services.system.build.context += "/outside"'
forbid 'build.context из сети' '.services.system.build.context = "https://example.invalid/x.git"'
forbid 'dockerfile вне каталога' '.services.system.build.dockerfile = "../../../src/Dockerfile"'
forbid 'build.network' '.services.system.build.network = "host"'
forbid 'build.additional_contexts' '.services.system.build.additional_contexts = {h: "/"}'
forbid 'нет сервисов' '.services = {}'
forbid 'env_file у system с другим путём рядом' '.services.system.env_file = [{path: "/etc/system/db.env"}, {path: "/etc/shadow"}]'
forbid 'необязательный env_file' '.services.system.env_file = [{path: "/etc/system/db.env", required: false}]'
forbid 'том db-data без сервиса db' '.volumes = {"db-data": {name: "system_db-data"}}'

echo "$B" > "$T/db-versions"
forbid 'db без system' 'del(.services.system)'
forbid 'db и третий сервис' '.services.two = .services.db'
forbid 'db: ports' '.services.db.ports = [{host_ip: "127.0.0.1", target: 5432, published: "5432"}]'
forbid 'db: privileged' '.services.db.privileged = true'
forbid 'db: security_opt' '.services.db.security_opt = ["seccomp:unconfined"]'
forbid 'db: network_mode' '.services.db.network_mode = "host"'
forbid 'db: cap_add' '.services.db.cap_add = ["SYS_ADMIN"]'
forbid 'db: devices' '.services.db.devices = [{source: "/dev/vda", target: "/dev/vda", permissions: "rwm"}]'
forbid 'db: build' '.services.db.build = .services.system.build'
forbid 'db: environment' '.services.db.environment = {POSTGRES_HOST_AUTH_METHOD: "trust"}'
forbid 'db: command' '.services.db.command = ["postgres", "-c", "ssl=off"]'
forbid 'db: entrypoint' '.services.db.entrypoint = ["sh"]'
forbid 'db: другая сеть' '.services.db.networks = {other: null}'
forbid 'db: псевдоним в сети' '.services.db.networks = {default: {aliases: ["system"]}}'
forbid 'db: нет env_file' 'del(.services.db.env_file)'
forbid 'db: другой env_file' '.services.db.env_file = [{path: "/etc/system/deploy.env"}]'
forbid 'db: второй env_file' '.services.db.env_file += [{path: "/etc/system/deploy.env"}]'
forbid 'db: образ без digest' '.services.db.image = "postgres:17-alpine"'
forbid 'db: короткий digest' '.services.db.image = "postgres:17@sha256:abc"'
forbid 'db: другой образ' '.services.db.image |= sub("postgres"; "evil/postgres")'
forbid 'db: другая версия' '.services.db.image |= sub("17"; "18")'
forbid 'db: версия 170' '.services.db.image |= sub("17-alpine"; "170")'
forbid 'db: нет образа' 'del(.services.db.image)'
forbid 'db: digest без метки 17' '.services.db.image |= sub(":17-alpine"; "")'
forbid 'db: образ из чужого реестра' '.services.db.image |= "evil.invalid/" + .'
forbid 'db: healthcheck через оболочку' '.services.db.healthcheck.test = ["CMD-SHELL", "pg_isready --host=127.0.0.1"]'
forbid 'db: healthcheck строкой' '.services.db.healthcheck.test = "pg_isready"'
forbid 'db: healthcheck с sh -c' '.services.db.healthcheck.test = ["CMD", "sh", "-c", "pg_isready"]'
forbid 'db: healthcheck другой командой' '.services.db.healthcheck.test = ["CMD", "psql", "--host=127.0.0.1"]'
forbid 'db: healthcheck по чужому пути' '.services.db.healthcheck.test[1] = "/var/lib/postgresql/data/pg_isready"'
forbid 'db: healthcheck с хвостом' '.services.db.healthcheck.test += ["; id"]'
forbid 'db: healthcheck на чужой адрес' '.services.db.healthcheck.test += ["--host=evil.invalid"]'
forbid 'db: healthcheck с --dbname' '.services.db.healthcheck.test += ["--dbname=host=evil.invalid"]'
forbid 'db: healthcheck NONE' '.services.db.healthcheck.test = ["NONE"]'
forbid 'db: healthcheck пустой' '.services.db.healthcheck.test = []'
forbid 'db: healthcheck без test' '.services.db.healthcheck = {disable: true}'
forbid 'db: healthcheck не объект' '.services.db.healthcheck = null'
forbid 'db: healthcheck с незнакомым ключом' '.services.db.healthcheck.x = 1'
forbid 'db: нет тома' 'del(.services.db.volumes)'
forbid 'db: путь хоста' '.services.db.volumes = [{type: "bind", source: "/", target: "/var/lib/postgresql/data", bind: {}}]'
forbid 'db: путь хоста вторым томом' '.services.db.volumes += [{type: "bind", source: "/", target: "/host", bind: {}}]'
forbid 'db: том не в папке данных' '.services.db.volumes[0].target = "/data"'
forbid 'db: безымянный том' 'del(.services.db.volumes[0].source)'
forbid 'db: подпапка тома' '.services.db.volumes[0].volume = {subpath: "x"}'
forbid 'том: другое имя' '.volumes["db-data"].name = "system_other"'
forbid 'том: путь хоста через driver_opts' '.volumes["db-data"].driver_opts = {type: "none", o: "bind", device: "/"}'
forbid 'том: внешний' '.volumes["db-data"].external = true'
forbid 'том: второй' '.volumes.other = {name: "system_other"}'
forbid 'system: том базы' '.services.system.volumes = .services.db.volumes'
rm "$T/db-versions"
for bad in empty '., .' '[.]'; do
  rm -f "$T/root/failed"; : > "$T/docker.log"; printf '%s' "$bad" > "$T/compose-edit"
  run; check "compose: негодный вывод ($bad)" 1 "$A"
  grep -q 'описание не разобрано' "$T/out" || fail "$bad: отказ не от проверки compose"
  grep -Eq ' build$| up |^run ' "$T/docker.log" && fail "$bad: сборка или запуск после отказа"
  rm "$T/compose-edit"
done
rm -f "$T/root/failed"; echo '{' > "$T/compose-edit"; : > "$T/docker.log"
run; check 'compose не читается: отказ' 1 "$A"; rm "$T/compose-edit"
rm -f "$T/root/failed"; run; check 'исправленный compose проходит' 0 "$B"

permit() { # permit <название> <фильтр jq>: версия с базой проходит
  with_db; printf '%s' "$2" > "$T/compose-edit"; run; check "compose: $1" 0 "$B"
}
permit 'db: образ из настоящего docker-compose.yml' ".services.db.image = \"$(sed -nE 's/^ +image: (postgres.*)$/\1/p' "$here/../../docker-compose.yml")\""
permit 'db без healthcheck' 'del(.services.db.healthcheck)'
permit 'db: healthcheck из одного pg_isready' '.services.db.healthcheck = {test: ["CMD", "pg_isready"]}'
permit 'db: healthcheck со всеми разрешёнными ключами' '.services.db.healthcheck = {test: ["CMD", "pg_isready", "--quiet", "--host=127.0.0.1", "--username=postgres"], interval: "5s", timeout: "3s", retries: 5, start_period: "10s", start_interval: "1s"}'

reset_env
answer 200 "$A"; run
grep -E '^run ' "$T/docker.log" | grep -Eq -- '--volume|-v |--mount|--network|db\.env|TOKEN' && fail 'боковой запуск получил тома, токен или пароль базы'
[[ ! -s "$T/candidate-env" ]] || fail 'боковой запуск получил лишние переменные'
grep -Eq '^run .*127\.0\.0\.1:3001:3000' "$T/docker.log" || fail 'боковой запуск слушает не только 127.0.0.1'
pass=$((pass + 1)); echo 'ok: боковой запуск без томов и токена, только 127.0.0.1'

# --- DEPLOY_SOURCE ---
run_main() { run -u APPROVED_URL DEPLOY_SOURCE=main; }
no_watcher() { [[ ! -e "$T/watcher-asked" ]] || fail "$1: сервер обратился к сторожу"; }

reset_env; answer 200 "$A"
run DEPLOY_SOURCE=watcher; check 'watcher: версия от сторожа, а не верх main' 0 "$A"
[[ -e "$T/watcher-asked" && ! -e "$T/ls-remote.log" ]] || fail 'watcher: источник не сторож'
run -u APPROVED_URL; check 'по умолчанию watcher: без адреса сторожа отказ' 1 "$A"
grep -q 'APPROVED_URL не задан' "$T/out" || fail 'не та ошибка без APPROVED_URL'

reset_env; answer 200 "$A"
run_main; check 'main: разворачивается верх main, APPROVED_URL не нужен' 0 "$C"
run DEPLOY_SOURCE=main; check 'main: адрес сторожа задан, но не используется' 0 "$C"; no_watcher 'main'
: > "$T/docker.log"; run_main; check 'main: та же версия, ничего не делается' 0 "$C"; untouched 'main: та же версия'

D="$(commit d)" # новый верх main: при любом негодном ответе сервер остаётся на C
junk() { # junk <название> <ответ ls-remote> [код]
  : > "$T/docker.log"; printf "$2" > "$T/ls-remote"; run_main; check "main: $1" "${3:-1}" "$C"
  untouched "main: $1"; no_watcher "main: $1"; rm "$T/ls-remote"
}
junk 'пустой ответ' ''
junk 'мусор вместо хеша' 'not a hash\trefs/heads/main\n'
junk 'хеш без имени ветки' "$D\n"
junk 'короткий хеш' "${D:0:7}\trefs/heads/main\n"
junk 'заглавные буквы' "${D^^}\trefs/heads/main\n"
junk 'хеш длиннее 40' "${D}a\trefs/heads/main\n"
junk 'два хеша' "$D\trefs/heads/main\n$C\trefs/heads/main\n"
junk 'два хеша, второй от похожей ветки' "$D\trefs/heads/main\n$SIDE\trefs/heads/x/refs/heads/main\n"
junk 'хеш другой ветки' "$D\trefs/heads/side\n"
junk 'строка перед хешем' "warning\n$D\trefs/heads/main\n"
junk 'хеша нет в main' "$SIDE\trefs/heads/main\n"
junk 'назад по истории не идём' "$A\trefs/heads/main\n" 0
touch "$T/ls-remote-fails"; : > "$T/docker.log"; run_main; check 'main: git ls-remote не удался' 1 "$C"; untouched 'ls-remote не удался'; rm "$T/ls-remote-fails"

for bad in '' Main MAIN 'main ' 'watcher main' none; do
  : > "$T/docker.log"; rm -f "$T/ls-remote.log"; run DEPLOY_SOURCE="$bad"; check "DEPLOY_SOURCE='$bad': отказ" 1 "$C"
  grep -q 'не годится, можно watcher или main' "$T/out" || fail "DEPLOY_SOURCE='$bad': непонятная ошибка"
  untouched "DEPLOY_SOURCE='$bad'"; no_watcher "DEPLOY_SOURCE='$bad'"
  [[ ! -e "$T/ls-remote.log" ]] || fail "DEPLOY_SOURCE='$bad': обращение к GitHub"
done

# Проверки выкатки в режиме main те же.
touch "$T/bad-candidate"; run_main; check 'main: боковая проверка не прошла, старая версия остаётся' 1 "$C"; rm "$T/bad-candidate"
echo "$D" > "$T/bad-site"; run_main; check 'main: сбой после переключения, откат' 1 "$C"; rm "$T/bad-site"
[[ "$(cat "$T/site")" == "$C" ]] || fail 'main: после отката сайт не на старой версии'
rm -f "$T/root/failed"; echo '.services.system.privileged = true' > "$T/compose-edit"; : > "$T/docker.log"
run_main; check 'main: запрещённый compose, отказ' 1 "$C"; rm "$T/compose-edit"
grep -q 'compose: запрещено' "$T/out" || fail 'main: отказ не от проверки compose'
grep -Eq ' build$| up |^run ' "$T/docker.log" && fail 'main: сборка или запуск после отказа'
run_main; check 'main: новый верх main разворачивается' 0 "$D"; no_watcher 'main: новый верх'

# Права файлов версии: сборка не от root обязана их прочитать, а файл 640 стенд обязан заметить.
mode="$(stat -c %a "$T/root/releases/$D" "$T/root/releases/$D/docker-compose.yml" | tr '\n' ' ')"
[[ "$mode" == '755 644 ' && ! -s "$T/unreadable" ]] || fail "файлы версии не прочитает пользователь образа: права $mode"
pass=$((pass + 1)); echo 'ok: файлы версии читаются в образе не от root'
chmod 640 "$T/root/releases/$D/docker-compose.yml"
docker compose --project-directory "$T/root/releases/$D" build
grep -q '/docker-compose.yml$' "$T/unreadable" || fail 'стенд не заметил файл 640'
! curl http://127.0.0.1:3001/health > "$T/out" 2>&1 || fail 'с файлом 640 боковая сборка не должна отвечать'
pass=$((pass + 1)); echo 'ok: файл 640 в рабочей копии ловится на боковой проверке'

# --- smoke.sh: версия только по /health, от / нужен ответ без ошибки ---
smoke_ok() { # smoke_ok <ответ />
  reset_env; answer 200 "$A"; echo "$1" | tee "$T/page-3001" > "$T/page-3000"
  run; check "smoke: / отвечает «$1», версия разворачивается" 0 "$A"
}
smoke_bad() { # smoke_bad <ответ />
  reset_env; answer 200 "$A"; run; answer 200 "$B"; echo "$1" > "$T/page-3001"
  run; check "smoke: / отвечает «$1», старая версия остаётся" 1 "$A"
  grep -q 'smoke: страница / ' "$T/out" || fail "/ отвечает «$1»: отказ не от проверки /"
  [[ "$(cat "$T/site")" == "$A" ]] || fail "/ отвечает «$1»: сайт переключился"
}
for page in 200 '303 /login' '303 /install' '303 /home' '301 /home' '302 /login' '307 /login' '308 /home'; do smoke_ok "$page"; done
for page in 000 204 304 400 401 404 500 502 503 '500 /login' '200 /login' 303 '303 /' '303 /admin' '303 /login/x' '303 /homepage' \
  '303 //evil.invalid/login' '303 https://evil.invalid/login' '303 http://127.0.0.1:3000/login'; do smoke_bad "$page"; done

reset_env; answer 200 "$A"; run; answer 200 "$B"; echo 500 > "$T/page-3000"
run; check 'smoke: / с ошибкой только после переключения, откат' 1 "$A"
[[ "$(cat "$T/site")" == "$A" ]] || fail 'smoke: после отката сайт не на старой версии'

reset_env; answer 200 "$A"; run; answer 200 "$B"; echo "$A" > "$T/other-version"
run; check 'smoke: /health показывает другую версию, старая остаётся' 1 "$A"
grep -q 'smoke: /health показывает другую версию' "$T/out" || fail 'отказ не от сверки версии'

echo "Прошло: $pass"
