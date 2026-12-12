#!/usr/bin/env bash
# Проверка deploy.sh без сети и Docker: настоящий git, подставные curl, docker и sleep.
# Запуск: bash ops/server/test/deploy.test.sh
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export T

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
git init --quiet --initial-branch=main "$T/src"
mkdir -p "$T/src/ops/server" "$T/bin"
cp "$here/smoke.sh" "$T/src/ops/server/smoke.sh"
echo 'services: {}' > "$T/src/docker-compose.yml"
commit() { echo "$1" > "$T/src/n"; git -C "$T/src" add -A; git -C "$T/src" commit --quiet -m "$1"; git -C "$T/src" rev-parse HEAD; }
A="$(commit a)"; B="$(commit b)"; C="$(commit c)"
git -C "$T/src" checkout --quiet -b side; SIDE="$(commit side)"; git -C "$T/src" checkout --quiet main

# curl: сторож отвечает из файлов, сайт — версией, которую «запустил» подставной docker.
cat > "$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
url="${!#}"; out=''
while (( $# )); do [[ "$1" == --output ]] && out="$2"; shift; done
case "$url" in
  https://watcher.invalid/approved)
    [[ -f "$T/net-down" ]] && exit 6
    cat "$T/body" > "$out"; cat "$T/code" ;;
  http://127.0.0.1:3001/*) [[ -f "$T/bad-candidate" ]] && exit 22
    v="$(cat "$T/candidate")"; echo "{\"status\":\"ok\",\"version\":\"$v\"}" ;;
  http://127.0.0.1:3000/*) v="$(cat "$T/site")"; [[ -f "$T/bad-site" && "$v" == "$(cat "$T/bad-site")" ]] && exit 22
    echo "{\"status\":\"ok\",\"version\":\"$v\"}" ;;
  *) exit 7 ;;
esac
EOF
cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$T/docker.log"
case "$*" in
  compose*' build') [[ ! -f "$T/bad-build" ]] ;;
  compose*' up '*) echo "$SYSTEM_VERSION" > "$T/site" ;;
  'volume ls'*) cat "$T/volumes" 2>/dev/null || true ;;
  run*) last="${!#}"; echo "${last#system:}" > "$T/candidate" ;;
esac
EOF
printf '#!/bin/sh\n' > "$T/bin/sleep"
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" SYSTEM_ROOT="$T/root" REPO_URL="$T/src" APPROVED_URL=https://watcher.invalid/approved

pass=0
fail() { echo "НЕ ПРОШЛО: $1"; cat "$T/out"; exit 1; }
reset_env() { rm -rf "$T/root" "$T"/bad-* "$T/net-down" "$T/volumes" "$T/site" "$T/candidate"; mkdir -p "$T/root"; : > "$T/docker.log"; }
answer() { printf '%s' "$1" > "$T/code"; printf "$2" > "$T/body"; }
run() { local rc=0; bash "$here/deploy.sh" > "$T/out" 2>&1 || rc=$?; echo "$rc" > "$T/rc"; }
current() { [[ -L "$T/root/current" ]] && basename "$(readlink "$T/root/current")" || echo none; }
check() { # check <название> <код выхода> <текущая версия>
  [[ "$(cat "$T/rc")" == "$2" ]] || fail "$1: код $(cat "$T/rc"), ждали $2"
  [[ "$(current)" == "$3" ]] || fail "$1: версия $(current), ждали $3"
  pass=$((pass + 1)); echo "ok: $1"
}
untouched() { [[ ! -s "$T/docker.log" ]] || fail "$1: docker не должен был вызываться"; }

reset_env
answer 200 "$A\n"; run; check 'первая годная версия разворачивается' 0 "$A"
: > "$T/docker.log"; run; check 'та же версия: ничего не делается' 0 "$A"; untouched 'та же версия'

# Негодные ответы сторожа: версия не меняется, docker не трогаем.
bad() { : > "$T/docker.log"; answer "$2" "$3"; run; check "$1" "$4" "$A"; untouched "$1"; }
bad '404: годной версии нет' 404 'not found' 0
bad '500 с верным хешем' 500 "$B" 1
bad '302 с верным хешем' 302 "$B" 1
bad 'короткий хеш' 200 "${B:0:7}" 1
bad 'заглавные буквы' 200 "${B^^}" 1
bad 'два перевода строки' 200 "$B\n\n" 1
bad 'пробел перед хешем' 200 " $B" 1
bad 'нулевой байт в теле' 200 "$B\\000" 1
bad 'хеш с хвостом' 200 "${B}x" 1
bad 'пустое тело' 200 '' 1
bad 'несуществующий хеш' 200 '0123456789abcdef0123456789abcdef01234567' 1
bad 'хеш не из main' 200 "$SIDE" 1
touch "$T/net-down"; bad 'ошибка сети или TLS' 200 "$B" 1; rm "$T/net-down"

answer 200 "$B"
touch "$T/bad-build"; run; check 'сборка упала: старая версия остаётся' 1 "$A"; rm "$T/bad-build"
[[ "$(cat "$T/site")" == "$A" ]] || fail 'сайт переключился при упавшей сборке'
touch "$T/bad-candidate"; run; check 'проверка не прошла: старая версия остаётся' 1 "$A"
[[ "$(cat "$T/site")" == "$A" ]] || fail 'сайт переключился при упавшей проверке'
grep -q 'up --detach' <(tail -n 3 "$T/docker.log") && fail 'compose up при упавшей проверке'
run; check 'третья неудача' 1 "$A"; rm "$T/bad-candidate"
: > "$T/docker.log"; run; check 'после трёх неудач версия пропускается' 0 "$A"; untouched 'после трёх неудач'
answer 200 "$C"; run; check 'следующая годная версия разворачивается' 0 "$C"
: > "$T/docker.log"; answer 200 "$B"; run; check 'назад по истории не идём' 0 "$C"; untouched 'назад по истории'

reset_env
answer 200 "$A"; run; answer 200 "$B"; echo "$B" > "$T/bad-site"
run; check 'сбой после переключения: откат' 1 "$A"
[[ "$(cat "$T/site")" == "$A" ]] || fail 'после отката сайт не на старой версии'

reset_env
answer 200 "$A"; run; answer 200 "$B"; echo system_data > "$T/volumes"
run; check 'есть данные, а копии нет: выкатка встаёт' 1 "$A"

reset_env
answer 200 "$A"; run
grep -E '^run ' "$T/docker.log" | grep -Eq -- '--volume|-v |--mount|--env|TOKEN' && fail 'боковой запуск получил тома или токен'
grep -Eq '^run .*127\.0\.0\.1:3001:3000' "$T/docker.log" || fail 'боковой запуск слушает не только 127.0.0.1'
pass=$((pass + 1)); echo 'ok: боковой запуск без томов и токена, только 127.0.0.1'

echo "Прошло: $pass"
