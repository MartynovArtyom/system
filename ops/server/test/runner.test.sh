#!/usr/bin/env bash
# Проверка ops/server/runner (карточка 0.9) без сети, root и Docker: функции lib.sh и что делают (и чего не
# делают) install.sh, ci-reset.sh и службы. Вживую (rootless Docker, nftables, срезы) — на сервере, вывод «итог».
set -Euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../runner" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export T
pass=0
fail() { echo "НЕ ПРОШЛО: $1"; cat "$T/out" 2>/dev/null; exit 1; }
ok() { pass=$((pass + 1)); echo "ok: $1"; }

# shellcheck source=../runner/lib.sh
. "$here/lib.sh"

# --- lib.sh ---
printf 'a:100000:65536\nb:1165536:65536\n' > "$T/subuid"; printf 'a:100000:65536\n' > "$T/subgid"
[[ "$(next_subid_start "$T/subuid" "$T/subgid")" == 1245184 ]] || fail 'next_subid_start'
ok 'новый диапазон subuid/subgid после всех занятых, кратно 65536'
printf 'мусор\nx:y:z\n' > "$T/bad"
[[ "$(next_subid_start "$T/bad" "$T/none")" == 1048576 ]] || fail 'мусор в subuid'
ok 'мусорные строки в /etc/subuid не ломают расчёт'
has_subid a "$T/subuid" && ! has_subid c "$T/subuid" || fail 'has_subid'
ok 'has_subid'

tok=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789
[[ "$(printf '%s\n' "$tok" | read_token - 2> "$T/err")" == "$tok" && ! -s "$T/err" ]] || fail 'ключ со stdin'
ok 'ключ со стандартного входа читается, в stderr ничего'
out="$(printf 'bad key; rm -rf /\n' | read_token - 2>&1)" && fail 'негодный ключ принят'
[[ "$out" != *rm* ]] || fail 'негодный ключ напечатан'
ok 'негодный ключ не принят и не напечатан'
printf '%s\n' "$tok" > "$T/tok"; chmod 644 "$T/tok"
TOKEN_FILE_OWNER="$(id -un)" read_token "$T/tok" >/dev/null 2>&1 && fail 'файл 644 принят'
chmod 600 "$T/tok"
[[ "$(TOKEN_FILE_OWNER="$(id -un)" read_token "$T/tok")" == "$tok" ]] || fail 'файл 600 не принят'
[[ "$(id -un)" == root ]] || { read_token "$T/tok" >/dev/null 2>&1 && fail 'файл не root принят'; }
ok 'ключ из файла: только 600 и владелец root'

apt_plan_ok <<'APT' 2>/dev/null || fail 'чистый план отвергнут'
Inst uidmap (1:4.16 Ubuntu:26.04/resolute [amd64])
Inst docker-ce-rootless-extras (5:29.1.2-1~ubuntu.26.04~resolute Docker:resolute [amd64])
Inst libnss3 (2:3.110 Ubuntu:26.04/resolute [amd64])
APT
for line in 'Inst docker-ce [5:29.1.2] (5:29.2.0 Docker [amd64])' 'Inst containerd.io [2.1] (2.2 Docker [amd64])' \
  'Remv docker-compose-plugin [2.40]' 'Inst docker-ce-cli (5:29.2.0 Docker [amd64])'; do
  echo "$line" | apt_plan_ok 2>/dev/null && fail "план принят: $line"
done
ok 'apt: отказ, если план ставит, обновляет или удаляет Docker сайта; rootless-extras и прочее — можно'

slice_conf > "$T/slice"
for want in MemoryHigh=1800M MemoryMax=2G MemorySwapMax=1G CPUQuota=150% CPUWeight=20 IOWeight=20 \
  SocketBindDeny=tcp:3000 SocketBindDeny=tcp:3001 SocketBindDeny=tcp:20241; do
  grep -qx "$want" "$T/slice" || fail "срез: нет $want"
done
ok 'срез: пределы памяти и CPU, вес ниже сайта, порты сайта 3000/3001/20241 занять нельзя'

render_nft 1500 > "$T/nft"
grep -qF 'meta skuid 1500 oifname "lo" tcp dport { 3000,3001,20241 } reject' "$T/nft" || fail 'nft: порты сайта'
grep -qF 'meta skuid 1500 ip daddr { 10.0.0.0/8,100.64.0.0/10,169.254.0.0/16,172.16.0.0/12,192.168.0.0/16 } reject' "$T/nft" \
  || fail 'nft: частные сети'
grep -qF 'meta skuid 1500 ip6 daddr {' "$T/nft" || fail 'nft: IPv6'
grep -qx 'delete table inet system_runner' "$T/nft" || fail 'nft: повторная загрузка'
if command -v nft >/dev/null && nft -c -f "$T/nft" >/dev/null 2>&1; then echo '   (nft -c: синтаксис принят)'; fi
ok 'nftables: gha-ci не ходит на порты сайта, в мосты Docker сайта и к метаданным облака'

render_tmpfs /tmp /var/tmp /var/crash > "$T/tmpfs"
grep -qx 'TemporaryFileSystem=/tmp:mode=1777,size=1G' "$T/tmpfs" && grep -qx 'TemporaryFileSystem=/var/crash:mode=1777,size=256M' "$T/tmpfs" \
  || fail 'tmpfs'
ok 'папки, куда может писать gha-ci на диске сервера, — tmpfs в пределе памяти'

render_service 1500 > "$T/svc"
for want in User=gha-ci Slice=user-1500.slice "ExecStartPre=+$LIB_DIR/ci-reset.sh" "ExecStart=$RUNNER_DIR/run.sh --once" \
  Restart=always NoNewPrivileges=yes KillMode=control-group Requires=system-runner-nft.service; do
  grep -qxF "$want" "$T/svc" || fail "служба: нет $want"
done
grep -q '/home/' "$T/svc" && fail 'служба запускает что-то из дома gha-ci'
ok 'служба системная (файл root), одна задача на запуск, сброс от root перед каждым запуском, без правил nft не стартует'

runner_env 1500 > "$T/env"
grep -qx 'DOCKER_HOST=unix:///run/user/1500/docker.sock' "$T/env" || fail 'окружение: Docker'
grep -qi 'token\|HOOK' "$T/env" && fail 'окружение: лишнее'
ok 'окружение задач: свой rootless Docker, без ключей'

grep -v '^#' "$here/playwright-deps.txt" | tr -s ' \n' '\n' | grep -v '^$' > "$T/deps"
[[ "$(wc -l < "$T/deps")" == 33 ]] && grep -qx libnss3 "$T/deps" && ! grep -q '[^a-z0-9.+-]' "$T/deps" || fail 'список пакетов браузера'
ok 'пакеты браузера — явный список для apt (33 имени, только допустимые символы)'

# --- install.sh: что он делает и чего не делает ---
inst="$here/install.sh"
grep -Eq 'npx +[-a-z]' "$inst" && fail 'install.sh зовёт npx'
grep -Eq 'usermod[^#]*(docker|sudo)|adduser [^#]*(docker|sudo)' "$inst" && fail 'install.sh добавляет в docker или sudo'
grep -q 'gpasswd -d "$CI_USER" "$g"' "$inst" || fail 'лишние группы не снимаются'
ok 'пользователь без sudo, docker, deploy; npm от root не выполняется'
grep -q 'gha-robot\|system-robot' "$here"/*.sh "$here"/*.service && fail 'остался исполнитель робота'
ok 'исполнителя робота нет: ревью и слияние — на машинах GitHub'
grep -q 'ACTIONS_RUNNER_INPUT_TOKEN="$TOKEN" runuser' "$inst" || fail 'ключ не через окружение'
grep -Eq 'echo[^#]*\$TOKEN|printf[^#]*\$TOKEN|tee[^#]*TOKEN|> *[^ ]*token' "$inst" && fail 'ключ печатается или пишется'
grep -q "^TOKEN=''" "$inst" || fail 'ключ не стирается'
stop_line="$(grep -n 'pkill -KILL -u "$CI_UID"' "$inst" | head -1 | cut -d: -f1)"
reg_line="$(grep -n 'ACTIONS_RUNNER_INPUT_TOKEN=' "$inst" | head -1 | cut -d: -f1)"
[[ -n "$stop_line" && -n "$reg_line" ]] && ((stop_line < reg_line)) || fail 'регистрация до остановки процессов gha-ci'
grep -q 'systemctl stop "user@$CI_UID.service"' "$inst" || fail 'user@ не останавливается'
ok 'ключ регистрации: через окружение, процессов gha-ci в этот момент нет, не печатается, стирается'
grep -q -- '--disableupdate' "$inst" || fail 'нет --disableupdate'
grep -q 'chown -R root:root "$RUNNER_DIR"' "$inst" && grep -q 'chmod -R go-w "$RUNNER_DIR"' "$inst" || fail 'файлы исполнителя не root'
grep -q 'chown root:"$CI_USER" "$RUNNER_DIR/.env"' "$inst" || fail '.env не root'
ok 'файлы исполнителя и .env — root, без самообновления'
grep -q 'pgrep -u "$(id -u "$CI_USER")" -f Runner.Worker' "$inst" || fail 'нет проверки идущей задачи'
ok 'повторный запуск не рвёт идущую задачу'
grep -q 'apt-get -s install' "$inst" && grep -q 'apt_plan_ok' "$inst" && grep -q 'docker-ce-rootless-extras=$docker_ver' "$inst" \
  || fail 'apt без проверки плана'
ok 'apt: rootless-extras той же версии, что Docker сайта, план проверяется до установки'
grep -q 'sha256sum -c' "$inst" && grep -q 'RUNNER_SHA256' "$inst" && grep -q 'NODE_SHA256' "$inst" || fail 'загрузки без суммы'
grep -q -- '--url "$2"' "$inst" && [[ "$REPO_URL" == https://github.com/MartynovArtyom/system ]] || fail 'репозиторий'
ok 'исполнитель и Node — закреплённые версии с проверкой sha256, регистрация только на MartynovArtyom/system'
grep -q 'fallocate -l "${CI_DISK_GB}G"' "$inst" && grep -q 'CI_DISK_RESERVE_GB' "$inst" || fail 'диск'
grep -q 'find / -xdev -type d -writable' "$inst" || fail 'нет поиска папок, куда пишет gha-ci'
ok "диск: своя ФС ${CI_DISK_GB} ГБ (место занято сразу, запас на сервере проверяется), временные папки — tmpfs"

# --- ci-reset.sh ---
rst="$here/ci-reset.sh"
grep -q 'systemctl stop "user@$uid.service"' "$rst" && grep -q 'pkill -KILL -u "$uid"' "$rst" || fail 'сброс не убивает процессы'
grep -q 'mkfs.ext4 -q -F -m 0 -E nodiscard' "$rst" || fail 'mkfs без nodiscard'
grep -q 'mount -o loop,nodev,nosuid' "$rst" || fail 'mount без nodev,nosuid'
grep -q 'install -d -m 0700 -o root -g root "$CI_HOME"' "$rst" || fail 'точка монтирования не root'
grep -q 'for d in /dev/shm /dev/mqueue' "$rst" && grep -q -- '-user "$uid" -delete' "$rst" && grep -q 'rm -rf --one-file-system "/run/user/$uid"' "$rst" \
  || fail 'сброс не чистит /dev/shm, /dev/mqueue, /run/user'
ok 'сброс: все процессы gha-ci убиты, файлы в /dev/shm, /dev/mqueue, /run/user убраны, ФС пересоздана (nodev, nosuid), под ней — папка root'

svcf="$here/system-runner-nft.service"
grep -qx 'ExecStart=/usr/sbin/nft -f /usr/local/lib/system-runner/ci-net.nft' "$svcf" || fail 'служба nft'
grep -qx '"ip": "127.0.0.1",' <(tr -d ' ' < "$here/ci-daemon.json" | sed 's/:/: /') || fail 'порты ci не на 127.0.0.1'
grep -q '"/usr/bin/rootlesskit"' "$here/rootlesskit.apparmor" || fail 'AppArmor'
ok 'службы: правила nft, порты rootless Docker ci на 127.0.0.1, AppArmor только для rootlesskit'

echo "Прошло: $pass"
