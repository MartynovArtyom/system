#!/usr/bin/env bash
# Короткая проверка сборки перед переключением: smoke.sh <адрес> <полный хеш>
# /health отвечает 200 и version равна хешу; / отвечает 200 или ведёт на /login, /install, /home. Хеш на / не ищем.
set -Eeuo pipefail

base="${1:?адрес, например http://127.0.0.1:3001}"
sha="${2:?полный хеш версии}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "smoke: хеш должен быть полным, 40 строчных hex" >&2; exit 1; }

health=''
for _ in $(seq 1 30); do
  health="$(curl --silent --fail --max-time 5 "$base/health")" && break
  health=''
  sleep 1
done
[[ -n "$health" ]] || { echo "smoke: /health не отвечает 200 за 30 попыток" >&2; exit 1; }
[[ "$health" == *"\"version\":\"$sha\""* ]] || { echo "smoke: /health показывает другую версию: $health" >&2; exit 1; }

# Переход не выполняем: curl сам дополняет адрес из Location до полного, чужой адрес не подойдёт.
page="$(curl --silent --output /dev/null --max-time 5 --write-out '%{http_code} %{redirect_url}' "$base/")" \
  || { echo "smoke: страница / не отвечает" >&2; exit 1; }
case "$page" in
  '200 ') ;;
  30[12378]" $base/login" | 30[12378]" $base/install" | 30[12378]" $base/home") ;;
  *) echo "smoke: страница / ответила «$page», а годится 200 или переход на /login, /install, /home" >&2; exit 1 ;;
esac

echo "smoke: $base отдаёт версию $sha"
