#!/usr/bin/env bash
# Настоящий исполнитель под gVisor и настоящий модуль Системы (карточка 6.64, #369). Идёт минут шесть: контейнер живёт
# не меньше 10 с, и на каждый запуск он новый.
# Нужны Docker с настройками из ops/server/daemon.json и собранный сервер (pnpm -r build). Сервер Системы не трогает:
# свой проект compose, портов нет, тома в памяти. Готовый образ можно передать в SANDBOX_IMAGE, модуль Системы в SANDBOX_MODULE,
# параметры node:test — доводами: ./run.sh --test-name-pattern='Стоп'
set -Eeuo pipefail
cd "$(dirname "$0")"
[[ "$(docker info --format '{{json .Runtimes}}')" == *'"runsc"'* ]] || { echo "Docker не знает среду runsc" >&2; exit 1; }
module="${SANDBOX_MODULE:-../../apps/server/dist/sandbox.js}"
[[ -f "$module" ]] || { echo "нет $module: сначала pnpm -r build" >&2; exit 1; }
if [[ -z "${SANDBOX_IMAGE:-}" ]]; then
  export SANDBOX_IMAGE=system-sandbox:test
  docker build -t "$SANDBOX_IMAGE" ..
fi
trap 'docker compose down -v --timeout 1 >/dev/null 2>&1' EXIT
docker compose down -v --timeout 1 >/dev/null 2>&1
docker compose up -d --quiet-pull
# Файлы кладём через ввод: так системе в проверке не нужны папки этой машины.
for file in "$module" cases.mjs; do docker compose exec -T system sh -c "cat > /home/node/$(basename "$file" .js | sed 's/\.mjs$//').mjs" <"$file"; done
code=0
docker compose exec -T system node --test-reporter=spec "$@" /home/node/cases.mjs || code=$?
echo "Журнал песочницы:"
docker compose logs --no-log-prefix sandbox
exit "$code"
