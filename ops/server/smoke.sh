#!/usr/bin/env bash
# Короткая проверка сборки перед переключением: smoke.sh <адрес> <полный хеш>
# /health отвечает 200 и version равна хешу; / отвечает 200 и содержит этот хеш.
set -Eeuo pipefail

base="${1:?адрес, например http://127.0.0.1:3001}"
sha="${2:?полный хеш версии}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "smoke: хеш должен быть полным, 40 строчных hex" >&2; exit 1; }

get() { curl --silent --fail --max-time 5 "$base$1"; }

health=''
for _ in $(seq 1 30); do
  health="$(get /health)" && break
  health=''
  sleep 1
done
[[ -n "$health" ]] || { echo "smoke: /health не отвечает 200 за 30 попыток" >&2; exit 1; }
[[ "$health" == *"\"version\":\"$sha\""* ]] || { echo "smoke: /health показывает другую версию: $health" >&2; exit 1; }

page="$(get /)" || { echo "smoke: страница / не отвечает 200" >&2; exit 1; }
[[ "$page" == *"$sha"* ]] || { echo "smoke: на странице / нет хеша $sha" >&2; exit 1; }

echo "smoke: $base отдаёт версию $sha"
