#!/usr/bin/env bash
# Проверка docker-compose.yml годной версии до сборки и запуска: check-compose.sh <каталог версии> <хеш>
# На вход подаётся вывод `docker compose config --format json --no-env-resolution`.
#
# Compose управляет Docker, а значит, может дать права root на сервере. Поэтому здесь список РАЗРЕШЁННОГО:
# любой незнакомый ключ (privileged, devices, cap_add, network_mode, pid, post_start…) — отказ.
# Сервисов два: system (обязателен) и db (PostgreSQL). У db всё задано точно: образ, том, файл окружения, проверка готовности.
# Имя тома закреплено: с другим именем база молча поднялась бы пустой.
# Нужен новый ключ — он добавляется сюда отдельной правкой, и setup.sh запускают заново.
# Скрипт ставится на сервер через setup.sh и из проверяемой версии не берётся.
set -Eeuo pipefail

# Единственный разрешённый образ базы. Метку рядом с digest Docker не сверяет, поэтому закреплён сам digest.
DB_IMAGE='postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67'

release="$(realpath -e "${1:?каталог версии}")"
sha="${2:?полный хеш версии}"
model="$(cat)"
# Пустой ввод jq считает удачей, поэтому сначала требуем ровно один объект.
jq -es 'length == 1 and (.[0] | type == "object")' <<<"$model" >/dev/null 2>&1 \
  || { echo "compose: описание не разобрано" >&2; exit 1; }

violations="$(jq -r --arg image "system:$sha" --arg db_image "$DB_IMAGE" '
  def extra($allowed): (keys - $allowed)[];
  def db_env_file: [{path: "/etc/system/db.env"}];
  # Только сам pg_isready, без оболочки. --dbname сюда нельзя: в нём можно передать чужой адрес.
  def db_ready: (type == "array") and (.[0:2] == ["CMD", "pg_isready"])
    and ((.[2:] - ["--quiet", "--host=127.0.0.1", "--username=postgres"]) == []);
  def other_networks: (.networks // {}) as $n | ($n | keys - ["default"]) != [] or ($n.default // {}) != {};
  [
    (extra(["name", "services", "networks", "volumes"]) | "раздел \(.)"),
    (if (.services // {} | keys) as $k | $k != ["system"] and $k != ["db", "system"]
      then "разрешены только сервисы system и db, system обязателен" else empty end),
    (if (.volumes // {}) != (if (.services // {} | has("db")) then {"db-data": {name: "system_db-data"}} else {} end)
      then "тома: разрешён только db-data сервиса db, без настроек" else empty end),

    ((.networks // {}) | to_entries[]
      | if .key != "default" then "сеть \(.key)"
        elif (.value // {}) as $n | ($n | keys - ["name", "ipam"]) != [] or ($n.name // "system_default") != "system_default" or ($n.ipam // {}) != {}
        then "настройки сети default" else empty end),

    (.services // {} | select(has("db")) | .db
      | (extra(["image", "env_file", "volumes", "networks", "restart", "healthcheck", "command", "entrypoint"])
          | "db: ключ \(.)"),
        (if .command != null or .entrypoint != null then "db: своя команда запуска" else empty end),
        (if .image != $db_image then "db: образ не \($db_image)" else empty end),
        (if has("healthcheck") | not then empty
          elif (.healthcheck | type) != "object" then "db: healthcheck"
          else .healthcheck
            | (extra(["test", "interval", "timeout", "retries", "start_period", "start_interval"])
                | "db: ключ healthcheck.\(.)"),
              (if .test | db_ready then empty else "db: healthcheck не pg_isready с известными параметрами" end)
          end),
        (if .env_file != db_env_file then "db: env_file не /etc/system/db.env" else empty end),
        (if other_networks then "db: сеть" else empty end),
        (if .volumes != [{type: "volume", source: "db-data", target: "/var/lib/postgresql/data", volume: {}}]
          then "db: нужен ровно один том, db-data в /var/lib/postgresql/data" else empty end)),

    (.services // {} | to_entries[] | select(.key != "db") | .key as $s | .value
      | (extra(["build", "image", "ports", "restart", "command", "entrypoint", "networks", "environment",
          "env_file", "healthcheck", "read_only", "cap_drop", "mem_limit", "init", "user",
          "working_dir", "expose", "stop_grace_period", "depends_on"]) | "\($s): ключ \(.)"),
        (if .image != $image then "\($s): образ не \($image)" else empty end),
        (if has("env_file") and .env_file != db_env_file then "\($s): env_file не /etc/system/db.env" else empty end),
        (if other_networks then "\($s): сеть" else empty end),
        ((.ports // [])[] | select(.host_ip != "127.0.0.1")
          | "\($s): порт \(.published // .target) слушает не 127.0.0.1"),
        (if (.build | type) != "object" then "\($s): нет сборки из каталога версии"
          else .build
            | (extra(["context", "dockerfile", "args", "target"]) | "\($s): ключ build.\(.)"),
              ((.context, (.dockerfile // "Dockerfile")) | select((type != "string") or (test("^[A-Za-z0-9._/-]+$") | not))
                | "\($s): недопустимый путь сборки")
          end))
  ] | .[]' <<<"$model")" || { echo "compose: описание не разобрано" >&2; exit 1; }

if [[ -z "$violations" ]]; then
  # Пути сборки с учётом символических ссылок обязаны лежать внутри каталога версии.
  while IFS=$'\t' read -r context dockerfile; do
    [[ "$dockerfile" == /* ]] || dockerfile="$context/$dockerfile"
    for path in "$context" "$dockerfile"; do
      real="$(realpath -e "$path" 2>/dev/null)" || real=''
      [[ "$real" == "$release" || "$real" == "$release"/* ]] || violations+="путь сборки вне каталога версии: $path"$'\n'
    done
  done < <(jq -r '.services.system.build | [.context, (.dockerfile // "Dockerfile")] | @tsv' <<<"$model")
fi

if [[ -n "$violations" ]]; then
  printf 'compose: запрещено: %s\n' "$violations" >&2
  exit 1
fi
