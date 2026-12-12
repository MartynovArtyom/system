#!/usr/bin/env bash
# Проверка docker-compose.yml годной версии до сборки и запуска: check-compose.sh <каталог версии> <хеш>
# На вход подаётся вывод `docker compose config --format json --no-env-resolution`.
#
# Compose управляет Docker, а значит, может дать права root на сервере. Поэтому здесь список РАЗРЕШЁННОГО:
# любой незнакомый ключ (privileged, volumes, devices, cap_add, network_mode, pid, env_file, post_start…) — отказ.
# Нужен новый ключ — он добавляется сюда отдельной правкой, и setup.sh запускают заново.
# Скрипт ставится на сервер через setup.sh и из проверяемой версии не берётся.
set -Eeuo pipefail

release="$(realpath -e "${1:?каталог версии}")"
sha="${2:?полный хеш версии}"
model="$(cat)"
# Пустой ввод jq считает удачей, поэтому сначала требуем ровно один объект.
jq -es 'length == 1 and (.[0] | type == "object")' <<<"$model" >/dev/null 2>&1 \
  || { echo "compose: описание не разобрано" >&2; exit 1; }

violations="$(jq -r --arg image "system:$sha" '
  def extra($allowed): (keys - $allowed)[];
  [
    (extra(["name", "services", "networks"]) | "раздел \(.)"),
    (if (.services // {} | length) == 0 then "нет сервисов" else empty end),

    ((.networks // {}) | to_entries[]
      | if .key != "default" then "сеть \(.key)"
        elif (.value // {}) as $n | ($n | keys - ["name", "ipam"]) != [] or ($n.name // "system_default") != "system_default" or ($n.ipam // {}) != {}
        then "настройки сети default" else empty end),

    (.services // {} | to_entries[] | .key as $s | .value
      | (extra(["build", "image", "ports", "restart", "command", "entrypoint", "networks", "environment",
          "healthcheck", "read_only", "cap_drop", "security_opt", "mem_limit", "init", "user",
          "working_dir", "expose", "stop_grace_period", "depends_on"]) | "\($s): ключ \(.)"),
        (if .image != $image then "\($s): образ не \($image)" else empty end),
        (if (.networks // {}) as $n | ($n | keys - ["default"]) != [] or ($n.default // {}) != {}
          then "\($s): сеть" else empty end),
        ((.security_opt // [])[] | select(. != "no-new-privileges:true" and . != "no-new-privileges")
          | "\($s): security_opt \(.)"),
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
  done < <(jq -r '.services[].build | [.context, (.dockerfile // "Dockerfile")] | @tsv' <<<"$model")
fi

if [[ -n "$violations" ]]; then
  printf 'compose: запрещено: %s\n' "$violations" >&2
  exit 1
fi
