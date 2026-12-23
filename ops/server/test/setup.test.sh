#!/usr/bin/env bash
# Проверка docker-config.sh, db-env.sh, public-url.sh и файлов настроек без сети, root и Docker: команды подставные.
# Запуск: bash ops/server/test/setup.test.sh
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export T
mkdir "$T/bin"

# Подставной Docker: $T/containers — строки «id имя проект». Что лежит в $T/orphan-port, то «держит порт».
cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$T/log"
case "$*" in
  *'label=com.docker.compose.project=system'*) awk '$3 == "system" {print $1}' "$T/containers" ;;
  *'name=^/?system-candidate$'*) awk '$2 == "system-candidate" {print $1}' "$T/containers" ;;
  'ps --format'*) awk '{print $2, $3}' "$T/containers" ;;
  'ps --quiet') awk '{print $1}' "$T/containers" ;;
  'rm --force '*) [[ -f "$T/rm-fails" ]] && exit 1; sed -i "/^$3 /d" "$T/containers" ;;
  'info --format {{json .Runtimes}}') cat "$T/runtimes" ;;
  'volume ls --quiet --filter name=^system_db-data$') [[ -f "$T/docker-down" ]] && exit 1; cat "$T/volumes" 2>/dev/null || true ;;
  *) echo "неизвестная команда docker: $*" >&2; exit 9 ;;
esac
EOF
cat > "$T/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  cat) [[ ! -f "$T/no-docker" ]]; exit ;;
  reload) echo "reload $2" >> "$T/log" # настоящий Docker при негодных настройках тоже отвечает кодом 0
    [[ -f "$T/reload-ignored" ]] || jq '{runc: {path: "runc"}} + (.runtimes // {})' "$DAEMON_JSON" > "$T/runtimes" ;;
  restart) echo "restart $2" >> "$T/log"; [[ ! -f "$T/restart-fails" ]]; exit ;;
esac
EOF
cat > "$T/bin/ss" <<'EOF'
#!/usr/bin/env bash
cat "$T/orphan-port" 2>/dev/null || true
EOF
# Подставной cloudflared: отвечает телом из $T/body или ошибкой.
cat > "$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo x >> "$T/curl-calls"
[[ "${!#}" == http://127.0.0.1:20241/quicktunnel && ! -f "$T/curl-fails" ]] || exit 7
cat "$T/body"
EOF
printf '#!/bin/sh\n' > "$T/bin/sleep"
printf '#!/bin/sh\necho "chown $*" >> "$T/log"\n' > "$T/bin/chown"
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" SYSTEM_ROOT="$T/root" DAEMON_JSON="$T/daemon.json"

pass=0
fail() { echo "НЕ ПРОШЛО: $1"; cat "$T/out" "$T/log" 2>/dev/null; exit 1; }
ok() { pass=$((pass + 1)); echo "ok: $1"; }

# --- docker-config.sh ---
reset_env() { # старые настройки, работающий сайт и боковая сборка
  rm -rf "$T/root" "$T"/{no-docker,rm-fails,restart-fails,orphan-port,daemon.json.pending,reload-ignored}
  mkdir -p "$T/root/releases/a"; ln -s "$T/root/releases/a" "$T/root/current"; : > "$T/root/deploy.lock"
  echo '{}' > "$T/daemon.json"; : > "$T/log"
  printf 'c1 system-system-1 system\nc2 system-candidate\n' > "$T/containers"
}
config() { # config <ожидаемый код>
  local rc=0; bash "$here/docker-config.sh" "$here/daemon.json" > "$T/out" 2>&1 || rc=$?
  [[ "$rc" == "$1" ]] || fail "код $rc, ждали $1"
}
restarts() { grep -c '^restart docker.service$' "$T/log" || true; }

reset_env; config 0
[[ "$(restarts)" == 1 && ! -s "$T/containers" && ! -L "$T/root/current" && ! -e "$T/daemon.json.pending" ]] || fail 'смена настроек'
cmp -s "$here/daemon.json" "$T/daemon.json" || fail 'настройки не поставлены'
[[ "$(grep -n 'docker rm' "$T/log" | tail -1 | cut -d: -f1)" -lt "$(grep -n '^restart' "$T/log" | cut -d: -f1)" ]] || fail 'контейнеры сняты не до перезапуска'
ok 'настройки изменились: контейнеры и current сняты до перезапуска'

: > "$T/log"; echo 'c3 system-system-1 system' > "$T/containers"; ln -s "$T/root/releases/a" "$T/root/current"; config 0
[[ ! -s "$T/log" && -s "$T/containers" && -L "$T/root/current" ]] || fail 'без изменений что-то тронуто'
ok 'настройки те же: сайт не трогаем, Docker не перезапускаем'

reset_env; touch "$T/no-docker"; config 0
[[ ! -s "$T/log" ]] && cmp -s "$here/daemon.json" "$T/daemon.json" || fail 'первая установка'
ok 'Docker ещё не установлен: только кладём настройки'

reset_env; echo 'LISTEN 127.0.0.1:3000 docker-proxy' > "$T/orphan-port"; config 1
grep -q 'порт 3000 или 3001 занят' "$T/out" || fail 'сирота на порту: не та ошибка'
ok 'сирота держит порт: ошибка'
config 1; [[ "$(restarts)" == 2 ]] || fail 'повтор после сбоя не перепроверил'
ok 'повторный запуск при сироте снова даёт ошибку'
rm "$T/orphan-port"; config 0; [[ ! -e "$T/daemon.json.pending" ]] || fail 'отметка осталась'
ok 'сироту убрали: повторный запуск проходит'

reset_env; echo 'c9 other shop' >> "$T/containers"; config 1
[[ "$(restarts)" == 0 && -L "$T/root/current" && "$(wc -l < "$T/containers")" == 3 && "$(cat "$T/daemon.json")" == '{}' ]] || fail 'чужой контейнер'
ok 'работает чужой контейнер: отказ, ничего не тронуто'

reset_env; touch "$T/rm-fails"; config 1
[[ "$(restarts)" == 0 && "$(cat "$T/daemon.json")" == '{}' ]] || fail 'контейнер не снялся'
ok 'контейнер не снялся: Docker не перезапускаем'

reset_env; touch "$T/restart-fails"; config 1; rm "$T/restart-fails"; config 0
[[ "$(restarts)" == 2 ]] || fail 'перезапуск не повторён'
ok 'перезапуск упал: повторный запуск делает его снова'

# Изменился только раздел runtimes: Docker перечитывает настройки, сайт работает.
soft_env() { reset_env; jq 'del(.runtimes)' "$here/daemon.json" > "$T/daemon.json"; echo '{"runc":{"path":"runc"}}' > "$T/runtimes"; }
site_kept() { # site_kept <название>: контейнеры, current и Docker на месте
  [[ "$(restarts)" == 0 && "$(wc -l < "$T/containers")" == 2 && -L "$T/root/current" ]] || fail "$1: сайт тронут"
}
reloads() { grep -c '^reload docker.service$' "$T/log" || true; }
soft_env; config 0; site_kept 'новая среда запуска'
[[ "$(reloads)" == 1 && ! -e "$T/daemon.json.pending" ]] && cmp -s "$here/daemon.json" "$T/daemon.json" || fail 'новая среда запуска'
ok 'изменились только среды запуска: Docker перечитал настройки, сайт не тронут'

soft_env; touch "$T/reload-ignored"; config 1; site_kept 'Docker не принял среду'
grep -q 'Docker не принял новые среды запуска' "$T/out" || fail 'не та ошибка при непринятой среде'
config 1; site_kept 'повтор, пока Docker не принял среду'
rm "$T/reload-ignored"; config 0; site_kept 'Docker принял среду со второго раза'
[[ "$(reloads)" == 3 && ! -e "$T/daemon.json.pending" ]] || fail 'повтор после непринятой среды'
ok 'Docker не принял среду: ошибка, пока не примет; сайт не тронут'

# Среда с тем же путём, но параметр Docker не принял: это не успех.
soft_env; jq '.runtimes.runsc |= del(.runtimeArgs)' "$here/daemon.json" | tee "$T/daemon.json" | jq '.runtimes' > "$T/runtimes"
touch "$T/reload-ignored"; config 1; rm "$T/reload-ignored"; config 0; site_kept 'новый параметр среды'
ok 'Docker не принял параметр среды: ошибка, пока не примет'

soft_env; jq --sort-keys --indent 4 . "$here/daemon.json" > "$T/daemon.json"; config 0; site_kept 'файл переписан пакетом'
ok 'пакет runsc переписал файл в другом порядке ключей: сайт не тронут'

soft_env; jq '.runtimes = {} | .["userns-remap"] = ""' "$here/daemon.json" > "$T/daemon.json"; config 0
[[ "$(restarts)" == 1 && "$(reloads)" == 0 && ! -s "$T/containers" ]] || fail 'вместе со средами изменилось другое'
ok 'вместе со средами изменилось другое: обычный путь с перезапуском'

soft_env; : > "$T/daemon.json.pending"; config 0
[[ "$(restarts)" == 1 && "$(reloads)" == 0 ]] || fail 'незаконченный перезапуск принят за перечитывание'
ok 'прошлый перезапуск не закончен: перечитыванием его не заменяем'

# Сначала не прошло перечитывание, потом сорвался полный перезапуск: повтор обязан проверить порты.
soft_env; touch "$T/reload-ignored"; config 1; rm "$T/reload-ignored"
jq '.["log-driver"] = "json-file"' "$here/daemon.json" > "$T/daemon.json"
echo 'LISTEN 127.0.0.1:3000 docker-proxy' > "$T/orphan-port"; config 1; config 1
grep -q 'порт 3000 или 3001 занят' "$T/out" || fail 'сорванный перезапуск принят за перечитывание'
rm "$T/orphan-port"; config 0; [[ "$(restarts)" == 3 && ! -e "$T/daemon.json.pending" ]] || fail 'после сорванного перезапуска нужен полный повтор'
ok 'перечитывание не прошло, потом сорвался перезапуск: повтор снова перезапускает и проверяет порты'

# --- db-env.sh ---
db_env() { # db_env <ожидаемый код>
  local rc=0; : > "$T/log"; ( umask 022; bash "$here/db-env.sh" "$T/db.env" ) > "$T/out" 2>&1 || rc=$?
  [[ "$rc" == "$1" ]] || fail "db-env: код $rc, ждали $1"
}
db_env 0
[[ "$(wc -l < "$T/db.env")" == 1 && "$(stat -c %a "$T/db.env")" == 640 && ! -e "$T/db.env.new" ]] || fail 'файл пароля или права'
grep -Eq '^POSTGRES_PASSWORD=[0-9a-f]{64}$' "$T/db.env" || fail 'пароль не случайный'
grep -q '^chown root:deploy ' "$T/log" || fail 'владелец файла пароля'
grep -qF "$(cut -d= -f2 "$T/db.env")" "$T/out" "$T/log" && fail 'пароль напечатан'
ok 'пароль базы создан, права root:deploy 640, в вывод не попал'
cp "$T/db.env" "$T/db.env.first"; chmod 666 "$T/db.env"; echo system_db-data > "$T/volumes"; db_env 0
cmp -s "$T/db.env" "$T/db.env.first" && [[ "$(stat -c %a "$T/db.env")" == 640 ]] || fail 'повторный запуск изменил пароль или не вернул права'
grep -qF "$(cut -d= -f2 "$T/db.env")" "$T/out" "$T/log" && fail 'пароль напечатан при повторе'
ok 'повторный запуск пароль не меняет и возвращает права'
rm "$T/db.env"; db_env 1; [[ ! -e "$T/db.env" ]] || fail 'новый пароль к старым данным'
ok 'том базы есть, а файла нет: отказ'
rm "$T/volumes"; touch "$T/docker-down"; db_env 1; [[ ! -e "$T/db.env" ]] || fail 'пароль создан без ответа Docker'
ok 'Docker не отвечает: отказ'
rm "$T/docker-down"; db_env 0; cmp -s "$T/db.env" "$T/db.env.first" && fail 'пароль повторился'
ok 'каждый новый пароль другой'
echo 'OTHER=1' > "$T/db.env"; db_env 1; ok 'в файле нет пароля: отказ'
grep -qxF 'bash "$here/db-env.sh" /etc/system/db.env' "$here/setup.sh" || fail 'setup.sh не создаёт файл пароля'
ok 'setup.sh создаёт файл пароля'

# --- public-url.sh ---
url() { # url <ожидаемый код> <тело ответа>
  local rc=0; : > "$T/curl-calls"; printf '%s' "$2" > "$T/body"
  ( umask 077; bash "$here/public-url.sh" "$T/public-url" ) > "$T/out" 2>&1 || rc=$?
  [[ "$rc" == "$1" ]] || fail "public-url: код $rc, ждали $1, ответ: $2"
}
url 0 '{"hostname":"one-two-3.trycloudflare.com"}'
[[ "$(cat "$T/public-url")" == https://one-two-3.trycloudflare.com && "$(stat -c %a "$T/public-url")" == 644 && ! -e "$T/public-url.new" ]] || fail 'адрес или права'
ok 'адрес туннеля записан, права 644'
for body in '' '{}' 'не json' '{"hostname":""}' '{"hostname":"evil.example"}' '{"hostname":"a.trycloudflare.com.evil.example"}' \
    '{"hostname":"a.trycloudflare.com/x"}' '{"hostname":"a b.trycloudflare.com"}'; do
  url 1 "$body"
  [[ "$(cat "$T/public-url")" == https://one-two-3.trycloudflare.com && ! -e "$T/public-url.new" ]] || fail "негодный ответ записан: $body"
  ok "негодный ответ не записан: ${body:-пусто}"
done
[[ "$(wc -l < "$T/curl-calls")" == 60 ]] || fail 'число попыток не 60'
ok 'после 60 попыток служба получает ошибку'
touch "$T/curl-fails"; url 1 '{"hostname":"one.trycloudflare.com"}'; ok 'cloudflared не отвечает: ошибка'

# --- файлы настроек ---
jq -e '."userns-remap" == "default" and ."no-new-privileges" == true and .ip == "127.0.0.1"' "$here/daemon.json" >/dev/null || fail 'daemon.json'
ok 'daemon.json читается, защита включена'
jq -e '.runtimes == {runsc: {path: "/usr/bin/runsc", runtimeArgs: ["--directfs=false"]}}' "$here/daemon.json" >/dev/null || fail 'daemon.json: среды запуска'
ok 'daemon.json: лишних сред запуска нет, путь runsc как в пакете, прямой доступ к файлам выключен'
# Ключ хранилища: ровно один и с записанным отпечатком. gpg подставной, вид вывода снят с настоящего.
key() { # key <ожидаемый код> <вывод gpg>
  local rc=0
  ( set -Eeuo pipefail; . "$here/apt-lib.sh"
    curl() { echo x > "${!#}"; }; gpg() { printf "$KEYS_SEEN"; }; KEYS_SEEN="$2" install_key https://k.invalid AAAA "$T/key" ) > "$T/out" 2>&1 || rc=$?
  [[ "$rc" == "$1" ]] || fail "install_key: код $rc, ждали $1: $2"
}
rm -f "$T/key"
key 1 ''; key 1 'pub:-:\nfpr:::::::::BBBB:\n'; key 1 'pub:-:\nfpr:::::::::AAAA:\npub:-:\nfpr:::::::::BBBB:\n'
key 1 'pub:-:\nfpr:::::::::BBBB:\npub:-:\nfpr:::::::::AAAA:\n'; key 1 'pub:-:\nfpr:::::::::BBBB:\nsub:-:\nfpr:::::::::AAAA:\n'
[[ ! -e "$T/key" ]] || fail 'негодный ключ положен на место'
key 0 'pub:-:\nfpr:::::::::AAAA:\nsub:-:\nfpr:::::::::CCCC:\n'; [[ -e "$T/key" ]] || fail 'годный ключ не положен'
ok 'ключ хранилища: чужой, лишний или только подключ — отказ'
# gVisor: ключ закреплён, из его хранилища разрешён только runsc, старый runsc из Ubuntu запрещён, обновление само.
for line in 'GVISOR_KEY_FPR=6F1DF85E3A71C24918E727D56FC6D554E32BD943' \
    '  install_key https://gvisor.dev/archive.key "$GVISOR_KEY_FPR" /etc/apt/keyrings/gvisor.asc'; do
  grep -qxF "$line" "$here/apt-lib.sh" || fail "в apt-lib.sh нет: $line"
done
grep -qF 'signed-by=/etc/apt/keyrings/gvisor.asc] https://storage.googleapis.com/gvisor/releases release main"' "$here/apt-lib.sh" || fail 'хранилище gVisor'
prefs="$(sed -n "/^  printf '%s.n' 'Package: \*'/,/system-gvisor$/p" "$here/apt-lib.sh" | sed "s#> /etc/apt/.*##")"
diff <(bash -c "$prefs") - <<'EOF' || fail 'разрешённые пакеты хранилища gVisor'
Package: *
Pin: origin storage.googleapis.com
Pin-Priority: -1

Package: runsc
Pin: origin storage.googleapis.com
Pin-Priority: 500

Package: runsc
Pin: release o=Ubuntu
Pin-Priority: -1
EOF
grep -qF '"origin=Google,archive=release,site=storage.googleapis.com"' "$here/apt-lib.sh" || fail 'автообновление gVisor'
[[ "$(grep -n 'docker-config.sh" "$here' "$here/setup.sh" | cut -d: -f1)" -lt "$(grep -n 'install -y -qq runsc ' "$here/setup.sh" | cut -d: -f1)" ]] \
  || fail 'runsc ставится раньше настроек Docker: пакет сам допишет среду'
grep -qx gvisor_repo "$here/setup.sh" && grep -qxF '. "$here/apt-lib.sh" # die, install_key, gvisor_repo' "$here/setup.sh" || fail 'setup.sh не подключает хранилище gVisor'
ok 'gVisor: закреплённый ключ, только пакет runsc и только из своего хранилища, обновляется сам'
unit="$here/system-quick-tunnel.service"
for line in 'Conflicts=system-tunnel.service' 'AssertPathExistsGlob=!/etc/cloudflared/config.y*ml' \
    'AssertPathExistsGlob=!/usr/local/etc/cloudflared/config.y*ml' 'DynamicUser=yes'; do
  grep -qxF "$line" "$unit" || fail "в службе временного туннеля нет: $line"
done
grep -Eq '^ExecStart=.* --url http://127\.0\.0\.1:3000$' "$unit" || fail 'туннель смотрит не на сайт'
ok 'служба временного туннеля: только сайт, без чужих настроек, не вместе с постоянным'
grep -qF '"$here/docker-config.sh" "$here/daemon.json"' "$here/setup.sh" || fail 'setup.sh не вызывает docker-config.sh'
grep -Eq 'systemctl restart docker' "$here/setup.sh" && fail 'setup.sh перезапускает Docker в обход проверки'
ok 'setup.sh меняет настройки Docker только через docker-config.sh'

# Стоящие Docker, containerd и cloudflared повторный запуск не обновляет: сайт и адрес туннеля остаются.
pkgs="$(sed -e ':a' -e '/\\$/N; s/\\\n//; ta' "$here/setup.sh" | grep '^apt-get install')"
[[ "$(grep -Ec 'docker-ce|containerd|cloudflared' <<<"$pkgs")" == 1 ]] && grep -E 'docker-ce .*containerd.io .*cloudflared' <<<"$pkgs" | grep -q -- ' --no-upgrade ' || fail 'setup.sh обновляет Docker или cloudflared'
grep -Eq 'apt(-get)? .*(upgrade|dist-upgrade)( |$)' <<<"$(sed 's/--no-upgrade//' "$here/setup.sh" | grep -v '^ *#')" && fail 'setup.sh обновляет всё подряд'
ok 'setup.sh ставит только недостающее, обновляется один gVisor'

# --- sandbox-check.sh ---
# Подставные docker, runsc и прогон. В журнал прогона нарочно попадают адрес, имя и ключ: в вывод они выйти не должны.
S="$T/release/ops/server"; SHA="$(printf 'a%.0s' {1..40})"
mkdir -p "$S" "$T/release/sandbox/test"
cp "$here/sandbox-check.sh" "$here/runsc-check.sh" "$S/"
cat > "$T/release/sandbox/test/run.sh" <<'EOF'
echo "run $SANDBOX_IMAGE $(cat "$SANDBOX_MODULE")" >> "$T/log"
cat "$T/run-output"; [[ ! -f "$T/restart-in-run" ]] || echo 'c1 позже 1' > "$T/state"
sleep-real 2.2; exit "$(cat "$T/run-code")"
EOF
ln -sf "$(PATH=/usr/bin:/bin command -v sleep)" "$T/bin/sleep-real"
printf '#!/bin/sh\nexec sleep-real 1\n' > "$T/bin/sleep"
printf '#!/bin/sh\necho "runsc version release-$(cat "$T/runsc-version")"\n' > "$T/bin/runsc"
cat > "$T/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$T/log"
case "$*" in
  "image inspect system:"*) [[ ! -f "$T/no-image" ]] ;;
  'info --format {{json .Runtimes}}') echo '{"runc":{},"runsc":{}}' ;;
  'info --format {{.CgroupVersion}}') echo 2 ;;
  'info --format {{.ServerVersion}}') cat "$T/docker-version" ;;
  'compose version --short') [[ -f "$T/compose-version" ]] && cat "$T/compose-version" ;;
  'ps --all --quiet --filter label=com.docker.compose.project=system') echo c1 ;;
  'inspect --format {{.Id}} {{.State.StartedAt}} {{.RestartCount}} c1') cat "$T/state" ;;
  'inspect --format {{index .Config.Labels "com.docker.compose.service"}} c1') echo db ;;
  'stats --no-stream '*) echo 'c1 70MiB / 3.8GiB' ;;
  'build --tag system-sandbox:'*) echo 'https://secret-site.example ключ KEY-IN-LOG'; [[ ! -f "$T/build-fails" ]] ;;
  'run --rm --network none --entrypoint cat system:'*' /app/dist/sandbox.js') echo module ;;
  *) echo "неизвестная команда docker: $*" >&2; exit 9 ;;
esac
EOF
chmod +x "$T/bin/"*
good_run() {
  echo 0 > "$T/run-code"; echo 'c1 раньше 0' > "$T/state"; echo 20261223.0 > "$T/runsc-version"; echo 29.9.3 > "$T/docker-version"; echo v5.8.1 > "$T/compose-version"; rm -f "$T"/{no-image,build-fails,restart-in-run}
  printf 'MemTotal: 4000000 kB\nMemAvailable: 2097152 kB\n' > "$T/meminfo"
  cat > "$T/run-output" <<'EOF'
  от постановки до итога 812 мс, код 140 мс
✔ первый запуск на 10.20.30.40 у ivan@example.com (900ms)
  14 МБ, код 2100 мс
  14 МБ, код 2100 мс https://secret-site.example
  медиана и худший, мс: 5.1 40.2
  медиана и худший, мс: 10.20.30.40 5.1
  медиана и худший, мс: 5.1 10.20.30.40
Журнал: BAO_TOKEN=KEY-IN-LOG host server-name
ℹ tests 24
ℹ pass 24
EOF
}
measure() { # measure <ожидаемый код>
  local rc=0; : > "$T/log"
  SANDBOX_MARK="$T/mark" SANDBOX_LOG="$T/check.log" SYSTEM_ROOT="$T/root" MEMINFO="$T/meminfo" bash "$S/sandbox-check.sh" "$SHA" > "$T/out" 2>&1 || rc=$?
  [[ "$rc" == "$1" ]] || fail "sandbox-check: код $rc, ждали $1"
  grep -Eq 'docker (rm|stop|restart|kill|compose [^v]|update|exec|volume)' "$T/log" && fail 'замер трогает контейнеры'
  grep -Eq 'secret-site|KEY-IN-LOG|10\.20\.30|ivan|server-name|://|@' "$T/out" && fail 'в вывод замера попало лишнее'
  return 0
}
says() { grep -qF -- "$1" "$T/out" || fail "в выводе замера нет: $1"; }
idle() { grep -Eq 'docker (build|run)|^run ' "$T/log" && fail "$1: замер всё же шёл"; [[ "$(cat "$T/mark" 2>/dev/null)" == "$2" ]] || fail "$1: отметка изменилась"; ok "замер: $1"; }
rm -f "$T/mark"; good_run; measure 0
for line in 'Docker: 29.9.3. Compose: 5.8.1. gVisor: release-20261223.0' 'cgroup: v2' 'Память сервера: 3906 МБ, свободно до замера: 2048 МБ' '  db: 70MiB' \
    'Первый запуск: 812 мс от постановки до итога, сам код 140 мс' 'Таблица 14 МБ и книга Excel: 2100 мс' 'Запрос данных из кода: медиана 5.1 мс, худший 40.2 мс' \
    'Меньше всего свободной памяти за время замера: 2048 МБ' 'Контейнеры Системы: не перезапускались' 'Проверки: 24 из 24' 'Итог: песочница годится, отметка стоит'; do says "$line"; done
[[ -s "$T/mark" && "$(stat -c '%a' "$T/mark" "$T/check.log" | xargs)" == '644 600' ]] || fail 'отметка или права журнала'
[[ "$(tail -n 1 "$T/out")" == 'Итог: песочница годится, отметка стоит' && "$(wc -l < "$T/out")" == 15 ]] || fail 'в выводе лишние строки'
grep -qx "run system-sandbox:$SHA module" "$T/log" || fail 'проверялся не образ и модуль этой версии'
ok 'замер: 24 из 24, отметка стоит, в выводе только известные строки, контейнеры Системы не тронуты'
echo old > "$T/mark"; good_run; touch "$T/root/deploy.lock"
flock "$T/root/deploy.lock" sleep-real 2 & sleep-real 0.5; measure 0; wait "$!"; says 'Идёт выкатка, жду её окончания'; says 'отметка стоит'
ok 'замер ждёт конца выкатки и говорит об этом'
echo old > "$T/mark"
good_run; printf 'MemTotal: 4000000 kB\nMemAvailable: 1535000 kB\n' > "$T/meminfo"; measure 0; says 'свободно 1499 МБ памяти, нужно 1500'; idle 'мало памяти, ничего не собирается' old
good_run; touch "$T/no-image"; measure 0; says 'эта версия ещё не развёрнута'; idle 'версия не развёрнута' old
good_run; echo 20261116.0 > "$T/runsc-version"; measure 0; says 'нужен gVisor не старше 20261130'; idle 'старый gVisor' old
good_run; echo 2.38.2 > "$T/compose-version"; measure 0; says 'Compose: 2.38.2.'; says 'Compose ниже нужной версии: 2.38.2, нужна 5 или новее'; idle 'старый Compose назван' old
good_run; rm "$T/compose-version"; measure 0; says 'Compose ниже нужной версии: не определена'; idle 'Compose не ответил' old
good_run; echo 27.5.1 > "$T/docker-version"; measure 0; says 'Docker ниже нужной версии: 27.5.1, нужна 28 или новее'; idle 'старый Docker назван' old
bad_measure() { measure 1; says 'Итог: НЕ ПРОШЛО'; [[ ! -e "$T/mark" ]] || fail "$1: отметка осталась"; ok "замер: $1, отметка снята"; echo old > "$T/mark"; }
good_run; sed -i 's/pass 24/pass 23/' "$T/run-output"; bad_measure 'прошли не все проверки'
good_run; sed -i '/ℹ/d' "$T/run-output"; bad_measure 'проверки не посчитаны'
good_run; echo 1 > "$T/run-code"; bad_measure 'прогон закончился ошибкой'
good_run; touch "$T/build-fails"; bad_measure 'образ не собрался'
good_run; touch "$T/restart-in-run"; bad_measure 'контейнер Системы перезапустился'
# Обрыв посреди прогона, KILL бывает при нехватке памяти: старой отметки нет, блокировка выкатки свободна.
for sig in HUP TERM KILL; do
  good_run; : > "$T/log"; touch "$T/root/deploy.lock"
  SANDBOX_MARK="$T/mark" SANDBOX_LOG="$T/check.log" SYSTEM_ROOT="$T/root" MEMINFO="$T/meminfo" bash "$S/sandbox-check.sh" "$SHA" > "$T/out" 2>&1 & pid=$!
  for _ in $(seq 1 100); do grep -q '^run ' "$T/log" && break; sleep-real 0.1; done
  grep -q '^run ' "$T/log" || fail "обрыв $sig: прогон не начался"
  kill "-$sig" "$pid"; wait "$pid" 2>/dev/null && fail "обрыв $sig: замер закончился удачно"
  [[ ! -e "$T/mark" ]] || fail "обрыв $sig: отметка осталась"
  flock --nonblock "$T/root/deploy.lock" true || fail "обрыв $sig: выкатка заперта"
  sleep-real 2.5; pgrep -f "$S/sandbox-check.sh" > /dev/null && fail "обрыв $sig: счётчик памяти остался работать"
  ok "замер прерван ($sig): отметки нет, выкатка не заперта"; echo old > "$T/mark"
done
[[ "$(tail -n 1 "$here/setup.sh")" == 'bash "$here/sandbox-check.sh" || true' ]] || fail 'замер не последний в setup.sh'
ok 'замер идёт последним, его сбой установку не портит'

echo "Прошло: $pass"
