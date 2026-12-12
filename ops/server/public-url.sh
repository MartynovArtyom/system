#!/usr/bin/env bash
# Записывает адрес временного туннеля в файл: public-url.sh <файл>. Вызывает system-quick-tunnel.service.
# Адрес cloudflared сообщает сам на своём служебном порту, виден он только серверу.
set -Eeuo pipefail

out="${1:?файл для адреса}"
for _ in {1..60}; do
  host="$(curl --silent --fail --max-time 2 http://127.0.0.1:20241/quicktunnel | jq -r '.hostname // empty')" || host=''
  if [[ "$host" =~ ^[a-z0-9-]+\.trycloudflare\.com$ ]]; then
    printf 'https://%s\n' "$host" > "$out.new"
    chmod 644 "$out.new"
    mv "$out.new" "$out"
    echo "адрес сайта: https://$host"
    exit 0
  fi
  sleep 1
done
echo "cloudflared не сообщил адрес за минуту" >&2
exit 1
