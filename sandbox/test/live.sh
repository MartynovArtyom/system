#!/usr/bin/env bash
# Система с песочницей и без неё на настоящем Docker с gVisor: live.sh <полный хеш>. Нужны образ system:<хеш>,
# /etc/system/db.env и настройки Docker из ops/server/daemon.json. Поднимает и сносит проект compose «system» вместе с
# томами, поэтому только на одноразовой машине: часть sandbox в ci.yml.
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
export SYSTEM_VERSION="${1:?полный хеш}"
sandbox=docker-compose.sandbox.yml
[[ -z "$(docker volume ls --quiet --filter name=^system_)" ]] || { echo 'проект system здесь уже есть, его данные не трогаю' >&2; exit 1; }
site() { docker compose --project-name system --project-directory . --file docker-compose.yml "$@"; }
full() { site --file "$sandbox" "$@"; }
trap 'code=$?; (( code == 0 )) || full logs --no-color --tail 50; full down --volumes --timeout 1 >/dev/null 2>&1' EXIT

# Тот же модуль, что у Системы, из её контейнера. Печатает итог одного запуска.
run_code() {
  docker exec -i system-system-1 node --input-type=module <<'JS'
import { createSandbox } from '/app/dist/sandbox.js';
const r = await createSandbox().run({ personId: 'p', code: 'import os\nprint(6 * 7, os.uname().release)' });
console.log(r.status, r.stdout?.text.trim() ?? '');
JS
}
expect() { # expect <название> <шаблон> <что получилось>
  [[ "$3" =~ ^$2$ ]] || { echo "НЕ ПРОШЛО: $1: $3" >&2; exit 1; }
  echo "ok: $1: $3"
}
smoke() { bash ops/server/smoke.sh http://127.0.0.1:3000 "$SYSTEM_VERSION"; }

full config --format json --no-env-resolution | bash ops/server/check-compose.sh "$PWD" "$SYSTEM_VERSION"
echo 'ok: проверка compose для сервера пропускает'

site up --detach --no-build --wait --wait-timeout 90
smoke
expect 'песочницы нет' unavailable "$(run_code | xargs)"

# Пропуск замера кончается кодом 0 и прежнюю отметку не трогает. Поэтому снимаем её сами: появилась — значит, от этого замера.
mark="${SANDBOX_MARK:-/etc/system/sandbox-ok}"
rm -f "$mark"
bash ops/server/sandbox-check.sh "$SYSTEM_VERSION"
[[ -s "$mark" ]] || { echo 'НЕ ПРОШЛО: замер пропущен' >&2; exit 1; }

# Как в deploy.sh: сайт отдельно, песочница после него.
full up --detach --no-build --remove-orphans $(site config --services)
smoke
full up --detach --no-build --no-deps sandbox
expect 'код выполнен в песочнице' 'ok 42 .+' "$(run_code)"

# Те же команды, что в ops/server/README.md, «Остановить песочницу сразу».
docker update --restart=no system-sandbox-1 >/dev/null
docker rm --force system-sandbox-1 >/dev/null
smoke
expect 'песочница пропала во время работы' unavailable "$(run_code | xargs)"
