#!/usr/bin/env bash
# Замер песочницы на этом сервере: sandbox-check.sh [полный хеш версии]. Запускает setup.sh в самом конце, от root.
# Собирает образ песочницы из этой версии и гоняет sandbox/test/run.sh под gVisor: свой проект compose, без портов и
# сети. Контейнеры Системы только смотрит. Прошло всё — ставит отметку, без неё deploy.sh песочницу не включает.
# Вывод пересылают в открытую карточку, поэтому печатаются только известные строки: ни адресов, ни имён, ни ключей.
# Полный журнал остаётся на сервере в файле LOG.
set -Eeuo pipefail

here="$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")" && pwd)"
release="$(cd "$here/../.." && pwd)"
sha="${1:-$(basename "$release")}"
MARK="${SANDBOX_MARK:-/etc/system/sandbox-ok}"
LOG="${SANDBOX_LOG:-/var/log/system-sandbox-check.log}"
LOCK="${SYSTEM_ROOT:-/srv/system}/deploy.lock"
MEMINFO="${MEMINFO:-/proc/meminfo}"
MIN_COMPOSE=5 # Compose 2 раскрывает env_file: check-compose.sh откажет на выкатке любой версии
MIN_DOCKER=28 # старее не проверялось
MIN_FREE_MB=1500 # предел исполнителя, не строка ТЗ: песочнице 768 МБ, остальное — запас сайту и сборке образа

skip() { echo "Замер не запускался: $1"; echo 'Сайт работает как раньше.'; exit 0; }
free_mb() { awk '$1 == "MemAvailable:" {print int($2 / 1024)}' "$MEMINFO"; }
ours() { docker ps --all --quiet --filter label=com.docker.compose.project=system; }
# Когда запущен каждый контейнер Системы и сколько раз перезапускался.
state() { local ids; ids="$(ours)"; [[ -z "$ids" ]] || docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.RestartCount}}' $ids | sort; }

# Номер версии и ничего больше. Нет программы или ответ непонятен — «не определена».
number() { local v; v="$("$@" 2>/dev/null | sed -nE '1s/^v?([0-9]+(\.[0-9]+)+).*/\1/p')" || true; echo "${v:-не определена}"; }
old() { [[ ! "$1" =~ ^([0-9]+)\. ]] || (( BASH_REMATCH[1] < $2 )); }

echo 'Замер песочницы'
docker_v="$(number docker info --format '{{.ServerVersion}}')"
compose_v="$(number docker compose version --short)"
runsc_v="$(runsc --version 2>/dev/null | sed -nE '1s/.*(release-[0-9.]+).*/\1/p')" || true
echo "Docker: $docker_v. Compose: $compose_v. gVisor: ${runsc_v:-не определена}"
! old "$docker_v" "$MIN_DOCKER" || skip "Docker ниже нужной версии: $docker_v, нужна $MIN_DOCKER или новее"
! old "$compose_v" "$MIN_COMPOSE" || skip "Compose ниже нужной версии: $compose_v, нужна $MIN_COMPOSE или новее"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] && docker image inspect "system:$sha" >/dev/null 2>&1 \
  || skip 'эта версия ещё не развёрнута. Повторите setup.sh после выкатки'
why="$(bash "$here/runsc-check.sh")" || skip "$why"

# Выкатка в это время не идёт: иначе память мерили бы вместе со сборкой.
if [[ -e "$LOCK" ]]; then
  exec 8< "$LOCK"
  flock --nonblock 8 || { echo 'Идёт выкатка, жду её окончания, до 15 минут'; flock --wait 900 8; } \
    || skip 'выкатка идёт дольше 15 минут'
fi
before_mb="$(free_mb)"
(( before_mb >= MIN_FREE_MB )) || skip "свободно $before_mb МБ памяти, нужно $MIN_FREE_MB"

tmp="$(mktemp -d)"
sampler=''
trap '[[ -z "$sampler" ]] || kill "$sampler" 2>/dev/null || true; rm -rf "$tmp"' EXIT
(umask 077; : > "$LOG")
rm -f "$MARK" # прерванный замер отметки не оставляет: она появится снова только в самом конце
state > "$tmp/before"
free_mb > "$tmp/low"
# 8<&-: после KILL счётчик не должен держать блокировку выкатки, и сам он тогда заканчивается.
while sleep 1 && kill -0 $$ 2>/dev/null; do now="$(free_mb)"; (( now >= $(cat "$tmp/low") )) || echo "$now" > "$tmp/low"; done 8<&- &
sampler=$!

echo "Версия: $sha"
echo "Процессор: $(uname -m), ядер $(nproc). Ядро Linux: $(uname -r)"
echo "cgroup: v$(docker info --format '{{.CgroupVersion}}')"
echo "Память сервера: $(awk '$1 == "MemTotal:" {print int($2 / 1024)}' "$MEMINFO") МБ, свободно до замера: $before_mb МБ"
ids="$(ours)"
if [[ -n "$ids" ]]; then
  echo 'Память Системы:'
  docker stats --no-stream --format '{{.ID}} {{.MemUsage}}' $ids | while read -r id used _; do
    echo "  $(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$id"): $used"
  done
fi

rc=0
{
  docker build --tag "system-sandbox:$sha" "$release/sandbox" \
    && docker run --rm --network none --entrypoint cat "system:$sha" /app/dist/sandbox.js > "$tmp/sandbox.js" \
    && SANDBOX_IMAGE="system-sandbox:$sha" SANDBOX_MODULE="$tmp/sandbox.js" timeout 1200 bash "$release/sandbox/test/run.sh"
} >> "$LOG" 2>&1 8<&- || rc=$?

count() { sed -nE "s/^ℹ $1 ([0-9]+)\$/\1/p" "$LOG" | tail -n 1; }
total="$(count tests)"; good="$(count pass)"
sed -nE -e 's/^ +от постановки до итога ([0-9]+) мс, код ([0-9]+) мс$/Первый запуск: \1 мс от постановки до итога, сам код \2 мс/p' \
  -e 's/^ +([0-9]+) МБ, код ([0-9]+) мс$/Таблица \1 МБ и книга Excel: \2 мс/p' \
  -e 's/^ +медиана и худший, мс: ([0-9]+(\.[0-9]+)?) ([0-9]+(\.[0-9]+)?)$/Запрос данных из кода: медиана \1 мс, худший \3 мс/p' "$LOG"
echo "Меньше всего свободной памяти за время замера: $(cat "$tmp/low") МБ"
state > "$tmp/after"
if cmp -s "$tmp/before" "$tmp/after"; then same=yes; echo 'Контейнеры Системы: не перезапускались'
else same=no; echo 'Контейнеры Системы: ПЕРЕЗАПУСКАЛИСЬ во время замера'; fi
echo "Проверки: ${good:-0} из ${total:-0}"

if (( rc == 0 )) && [[ "$same" == yes && -n "$total" && "$good" == "$total" ]]; then
  date -u +%Y-%m-%dT%H:%M:%SZ > "$MARK.new"
  chmod 0644 "$MARK.new"
  mv -f "$MARK.new" "$MARK"
  echo 'Итог: песочница годится, отметка стоит'
else
  echo "Итог: НЕ ПРОШЛО, песочница не включится, сайт работает как раньше. Журнал на сервере: $LOG"
  exit 1
fi
