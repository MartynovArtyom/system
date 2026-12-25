#!/usr/bin/env bash
# Ставит настройки Docker: docker-config.sh <новый daemon.json>. Вызывает setup.sh от root.
# userns-remap переносит хранилище Docker в другую папку, а live-restore оставляет контейнеры работать без dockerd.
# Вместе они дают сироту: старый контейнер держит порт сайта, но новый Docker его не видит. Поэтому сначала
# снимаем контейнеры Системы и ссылку current (следующая выкатка соберёт версию заново), потом перезапускаем.
# Исключение — раздел runtimes (среды запуска, gVisor): его Docker перечитывает на ходу, контейнеры не трогаем.
set -Eeuo pipefail

new="${1:?файл с новыми настройками}"
target="${DAEMON_JSON:-/etc/docker/daemon.json}"
ROOT="${SYSTEM_ROOT:-/srv/system}"
# Отметка живёт, пока проверка после перезапуска не прошла: повторный запуск не примет сбой за готовое.
# Слово reload внутри — не прошло только перечитывание runtimes.
pending="$target.pending"

die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

if [[ ! -e "$pending" ]] && cmp -s "$new" "$target"; then
  echo "настройки Docker не изменились, перезапуск не нужен"; exit 0
fi

if ! systemctl cat docker.service >/dev/null 2>&1; then
  install -m 0644 "$new" "$target"
  echo "Docker ещё не установлен, настройки положены заранее"; exit 0
fi

# Ждём конца идущей выкатки и не даём начаться новой. Нет файла блокировки — выкатки ещё не было.
if [[ -e "$ROOT/deploy.lock" ]]; then
  exec 8< "$ROOT/deploy.lock"
  flock --wait 900 8 || die "выкатка идёт дольше 15 минут, настройки не меняю"
fi

systemctl start docker.service

# Сравниваем смысл, а не байты: пакет runsc при каждом обновлении переписывает daemon.json в своём порядке ключей.
others() { jq --exit-status --sort-keys --compact-output 'del(.runtimes)' "$1"; }
if [[ ! -e "$pending" || "$(cat "$pending")" == reload ]] \
  && wanted="$(others "$new")" && actual="$(others "$target" 2>/dev/null)" && [[ "$wanted" == "$actual" ]]; then
  echo reload > "$pending"
  install -m 0644 "$new" "$target"
  systemctl reload docker.service
  # Негодные настройки Docker при перечитывании молча пропускает, поэтому спрашиваем, что он принял.
  for _ in $(seq 1 10); do
    if docker info --format '{{json .Runtimes}}' | jq --exit-status --slurpfile new "$new" \
      'def view: map_values({path, args: (.runtimeArgs // [])});
      (($new[0].runtimes // {}) | view) as $want | (with_entries(select(.key | in($want))) | view) == $want' >/dev/null; then
      rm -f "$pending"
      echo "изменились только среды запуска: Docker перечитал настройки, контейнеры работают"; exit 0
    fi
    sleep 1
  done
  die "Docker не принял новые среды запуска, смотри: journalctl -u docker"
fi

running="$(docker ps --format '{{.Names}} {{.Label "com.docker.compose.project"}}')"
foreign="$(awk 'NF && $2 != "system" && $1 != "system-candidate" {print $1}' <<<"$running")"
[[ -z "$foreign" ]] || die "работают контейнеры не Системы, после перезапуска они стали бы сиротами: $foreign"

echo "настройки Docker изменились: снимаю контейнеры Системы, сайт вернёт следующая выкатка"
rm -f "$ROOT/current"
ours="$(docker ps --all --quiet --filter label=com.docker.compose.project=system)"
ours+=" $(docker ps --all --quiet --filter 'name=^/?system-candidate$')"
for id in $ours; do docker rm --force "$id" >/dev/null; done

: > "$pending" # не touch: прежнее слово reload здесь надо стереть
install -m 0644 "$new" "$target"
systemctl restart docker.service

left="$(docker ps --quiet)"
[[ -z "$left" ]] || die "после перезапуска Docker остались контейнеры: $left"
busy="$(ss -Hltnp 'sport = :3000 or sport = :3001')"
[[ -z "$busy" ]] || die "после перезапуска Docker порт 3000 или 3001 занят: $busy"
rm -f "$pending"
echo "Docker перезапущен: контейнеров нет, порты 3000 и 3001 свободны"
