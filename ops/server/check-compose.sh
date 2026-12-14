#!/usr/bin/env bash
# Проверка docker-compose.yml годной версии до сборки и запуска: check-compose.sh <каталог версии> <хеш>
# На вход подаётся вывод `docker compose config --format json --no-env-resolution`.
#
# Compose управляет Docker, а значит, может дать права root на сервере. Поэтому здесь список РАЗРЕШЁННОГО:
# любой незнакомый ключ (privileged, devices, cap_add, network_mode, pid, post_start…) — отказ.
# Сервисы: system (обязателен), db (PostgreSQL) и keys (хранилище ключей OpenBao), последние два необязательны.
# У db и keys всё задано точно: образ, том, настройка, проверка готовности. У system разрешён один том — копии.
# Имена томов закреплены: с другим именем база или хранилище молча поднялись бы пустыми.
# Нужен новый ключ — он добавляется сюда отдельной правкой, и setup.sh запускают заново.
# Скрипт ставится на сервер через setup.sh и из проверяемой версии не берётся.
set -Eeuo pipefail

release="$(realpath -e "${1:?каталог версии}")"
sha="${2:?полный хеш версии}"
model="$(cat)"
# Пустой ввод jq считает удачей, поэтому сначала требуем ровно один объект.
jq -es 'length == 1 and (.[0] | type == "object")' <<<"$model" >/dev/null 2>&1 \
  || { echo "compose: описание не разобрано" >&2; exit 1; }

# Настройка хранилища ключей (карточка 2.6, #132): сравнивается целиком. Хранилище raft в папке тома,
# слушает только сеть compose без TLS (порт наружу запрещён ниже), без веб-интерфейса.
keys_config='{"storage":{"raft":{"path":"/openbao/file","node_id":"keys"}},"listener":[{"tcp":{"address":"0.0.0.0:8200","tls_disable":true}}],"api_addr":"http://keys:8200","cluster_addr":"http://keys:8201","ui":false}'

violations="$(jq -r --arg image "system:$sha" --arg keys_config "$keys_config" '
  def extra($allowed): (keys - $allowed)[];
  def db_env_file: [{path: "/etc/system/db.env"}];
  # Только сам pg_isready, без оболочки. --dbname сюда нельзя: в нём можно передать чужой адрес.
  def db_ready: (type == "array") and (.[0:2] == ["CMD", "pg_isready"])
    and ((.[2:] - ["--quiet", "--host=127.0.0.1", "--username=postgres"]) == []);
  def other_networks: (.networks // {}) as $n | ($n | keys - ["default"]) != [] or ($n.default // {}) != {};
  # Проверка готовности keys: только wget по своему адресу; 200 и у незаведённого, и у запертого хранилища.
  def keys_ready: . == ["CMD", "wget", "-q", "-O", "/dev/null",
    "http://127.0.0.1:8200/v1/sys/health?uninitcode=200&sealedcode=200"];
  def services: (.services // {});
  def expected_volumes:
    (if services | has("db") then {"db-data": {name: "system_db-data"}} else {} end)
    + (if services.system | has("volumes") then {backups: {name: "system_backups"}} else {} end)
    + (if services | has("keys") then {"keys-data": {name: "system_keys-data"}} else {} end);
  [
    (extra(["name", "services", "networks", "volumes"]) | "раздел \(.)"),
    (if (services | keys) as $k | ($k - ["db", "keys"]) != ["system"]
      then "разрешены только сервисы system, db и keys, system обязателен" else empty end),
    (if (.volumes // {}) != expected_volumes
      then "тома: разрешены только db-data у db, backups у system и keys-data у keys, без настроек" else empty end),

    ((.networks // {}) | to_entries[]
      | if .key != "default" then "сеть \(.key)"
        elif (.value // {}) as $n | ($n | keys - ["name", "ipam"]) != [] or ($n.name // "system_default") != "system_default" or ($n.ipam // {}) != {}
        then "настройки сети default" else empty end),

    (.services // {} | select(has("db")) | .db
      | (extra(["image", "env_file", "volumes", "networks", "restart", "healthcheck", "command", "entrypoint"])
          | "db: ключ \(.)"),
        (if .command != null or .entrypoint != null then "db: своя команда запуска" else empty end),
        (if .image | type == "string" and test("^postgres:17([.-][a-z0-9.-]+)?@sha256:[0-9a-f]{64}$") then empty
          else "db: образ не postgres:17 с digest" end),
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

    (services | select(has("keys")) | .keys
      | (extra(["image", "command", "entrypoint", "environment", "volumes", "networks", "restart", "healthcheck",
          "mem_limit", "memswap_limit"]) | "keys: ключ \(.)"),
        (if .entrypoint != null then "keys: своя точка входа" else empty end),
        (if .command != ["server"] then "keys: команда не [\"server\"]" else empty end),
        (if .image | type == "string" and test("^openbao/openbao:2(\\.[0-9]+){0,2}@sha256:[0-9a-f]{64}$") then empty
          else "keys: образ не openbao/openbao:2 с digest" end),
        (if .environment != {BAO_LOCAL_CONFIG: $keys_config}
          then "keys: окружение не ровно BAO_LOCAL_CONFIG с закреплённой настройкой" else empty end),
        (if has("healthcheck") | not then empty
          elif (.healthcheck | type) != "object" then "keys: healthcheck"
          else .healthcheck
            | (extra(["test", "interval", "timeout", "retries", "start_period", "start_interval"])
                | "keys: ключ healthcheck.\(.)"),
              (if .test | keys_ready then empty else "keys: healthcheck не закреплённый wget" end)
          end),
        # Подкачки у хранилища нет (OpenBao убрал mlock и велит запускать без swap): memswap_limit = mem_limit.
        (if (.mem_limit | type == "string" and test("^[1-9][0-9]*$")) | not then "keys: нет mem_limit"
          elif .memswap_limit != .mem_limit then "keys: memswap_limit не равен mem_limit" else empty end),
        (if other_networks then "keys: сеть" else empty end),
        (if .volumes != [{type: "volume", source: "keys-data", target: "/openbao/file", volume: {}}]
          then "keys: нужен ровно один том, keys-data в /openbao/file" else empty end)),

    (services | to_entries[] | select(.key != "db" and .key != "keys") | .key as $s | .value
      | (extra(["build", "image", "ports", "restart", "command", "entrypoint", "networks", "environment",
          "env_file", "healthcheck", "read_only", "cap_drop", "mem_limit", "init", "user",
          "working_dir", "expose", "stop_grace_period", "depends_on", "volumes"]) | "\($s): ключ \(.)"),
        (if has("volumes") and .volumes != [{type: "volume", source: "backups", target: "/var/lib/system/backups", volume: {}}]
          then "\($s): разрешён ровно один том, backups в /var/lib/system/backups" else empty end),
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
