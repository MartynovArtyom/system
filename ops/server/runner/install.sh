#!/usr/bin/env bash
# Свой исполнитель GitHub Actions для ci на сервере Системы (карточка 0.9, #116). Запускать от root из папки
# ops/server/runner верха main, когда задачи ci не идёт (скрипт сам откажет, если идёт); повторный запуск безопасен.
#
#   bash install.sh                         — поставить всё, без регистрации
#   bash install.sh --token-file /root/t    — и зарегистрировать (файл root, 600; ключ из GitHub → Settings →
#   bash install.sh --token-stdin < …         Actions → Runners → New self-hosted runner, живёт 1 час)
#
# Пользователь gha-ci без sudo и без групп сайта, метка system-ci, только ci.yml. Файлы исполнителя и его служба —
# root. Перед каждой задачей root убивает все процессы gha-ci и пересоздаёт его файловую систему (ci-reset.sh).
# Пределы памяти и CPU, запрет портов сайта — срез user-<uid>.slice; сеть — nftables по uid. Ключ регистрации
# не пишется ни в файлы, ни в журнал, ни в аргументы команд.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"
CACHE=/var/cache/system-runner

step() { printf '\n== %s\n' "$*"; }
die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

token_src=''
case "${1:-}" in
  '') ;;
  --token-file) token_src="${2:?нужен путь к файлу ключа}" ;;
  --token-stdin) token_src=- ;;
  *) die "неизвестный аргумент: $1" ;;
esac

[[ $EUID -eq 0 ]] || die "нужен root"
. /etc/os-release
[[ "$ID" == ubuntu ]] || die "скрипт проверен только на Ubuntu"
command -v docker >/dev/null || die "сначала ops/server/setup.sh (Docker из официального хранилища)"

# Повторный запуск не рвёт идущую задачу.
if id "$CI_USER" >/dev/null 2>&1 && pgrep -u "$(id -u "$CI_USER")" -f Runner.Worker >/dev/null; then
  die "идёт задача ci — запустите, когда она закончится"
fi

TOKEN=''
if [[ -n "$token_src" ]]; then
  TOKEN="$(read_token "$token_src")" || die "ключ регистрации не прочитан"
fi

fetch() { # fetch <url> <sha256> <файл>
  if [[ -f "$3" ]] && echo "$2  $3" | sha256sum -c --quiet - 2>/dev/null; then return 0; fi
  curl --fail --silent --show-error --location --proto '=https' --retry 3 "$1" -o "$3.part"
  echo "$2  $3.part" | sha256sum -c --quiet - || { rm -f "$3.part"; die "сумма не совпала: $1"; }
  mv "$3.part" "$3"
}

step "пакеты: rootless Docker той же версии, что Docker сайта, и зависимости браузера (без npx)"
export DEBIAN_FRONTEND=noninteractive
docker_ver="$(dpkg-query -W -f='${Version}' docker-ce)" || die "docker-ce не установлен"
mapfile -t pw_deps < <(grep -v '^#' "$here/playwright-deps.txt" | tr -s ' \n' '\n' | grep -v '^$')
pkgs=(uidmap dbus-user-session slirp4netns "docker-ce-rootless-extras=$docker_ver" git curl jq xz-utils nftables
  e2fsprogs "${pw_deps[@]}")
apt-get -s install -y --no-install-recommends "${pkgs[@]}" | apt_plan_ok || die "остановлено: Docker сайта не трогаю"
apt-get install -y -qq --no-install-recommends "${pkgs[@]}" >/dev/null

step "Node $NODE_VERSION (первый шаг ci до setup-node)"
install -d -m 0755 "$CACHE"
node_dir="/opt/node-v$NODE_VERSION"
if [[ ! -x "$node_dir/bin/node" ]]; then
  fetch "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" "$NODE_SHA256" "$CACHE/node.tar.xz"
  install -d -m 0755 "$node_dir"
  tar -xJf "$CACHE/node.tar.xz" -C "$node_dir" --strip-components=1 --no-same-owner
fi
for b in node npm npx; do ln -sfn "$node_dir/bin/$b" "/usr/local/bin/$b"; done

step "AppArmor: userns для rootlesskit"
if [[ -d /etc/apparmor.d ]]; then
  if ! cmp -s "$here/rootlesskit.apparmor" /etc/apparmor.d/usr.bin.rootlesskit; then
    install -m 0644 "$here/rootlesskit.apparmor" /etc/apparmor.d/usr.bin.rootlesskit
    apparmor_parser -r /etc/apparmor.d/usr.bin.rootlesskit
  fi
fi

step "пользователь $CI_USER"
id "$CI_USER" >/dev/null 2>&1 || useradd --no-create-home --home-dir "$CI_HOME" --shell /usr/sbin/nologin --user-group "$CI_USER"
# Ни sudo, ни Docker сайта, ни группы deploy: группа docker по силе равна root.
for g in sudo docker deploy; do
  if id -nG "$CI_USER" | tr ' ' '\n' | grep -qx "$g"; then gpasswd -d "$CI_USER" "$g" >/dev/null; fi
done
loginctl enable-linger "$CI_USER"
CI_UID="$(id -u "$CI_USER")"
if ! has_subid "$CI_USER" /etc/subuid || ! has_subid "$CI_USER" /etc/subgid; then
  start="$(next_subid_start /etc/subuid /etc/subgid)"
  has_subid "$CI_USER" /etc/subuid || echo "$CI_USER:$start:65536" >> /etc/subuid
  has_subid "$CI_USER" /etc/subgid || echo "$CI_USER:$start:65536" >> /etc/subgid
fi
# cron и at — не для gha-ci (на случай, если пакеты появятся).
for f in /etc/cron.deny /etc/at.deny; do
  grep -qx "$CI_USER" "$f" 2>/dev/null || echo "$CI_USER" >> "$f"
done

step "остановка всего, что запущено от $CI_USER (до регистрации: ключ не должен быть виден его процессам)"
systemctl stop "$SERVICE" 2>/dev/null || true
systemctl stop "user@$CI_UID.service" 2>/dev/null || true
pkill -KILL -u "$CI_UID" 2>/dev/null || true
sleep 1
pgrep -u "$CI_UID" >/dev/null && die "процессы $CI_USER не завершились"

step "диск $CI_USER: своя файловая система ${CI_DISK_GB} ГБ (файл-образ, место занято сразу)"
install -d -m 0700 "$(dirname "$CI_IMAGE")"
if mountpoint -q "$CI_HOME"; then umount "$CI_HOME"; fi
install -d -m 0700 -o root -g root "$CI_HOME"
if [[ ! -f "$CI_IMAGE" ]] || (( $(stat -c %s "$CI_IMAGE") != CI_DISK_GB * 1024 * 1024 * 1024 )); then
  rm -f "$CI_IMAGE"
  free_gb="$(df -BG --output=avail "$(dirname "$CI_IMAGE")" | tail -1 | tr -dc '0-9')"
  (( free_gb >= CI_DISK_GB + CI_DISK_RESERVE_GB )) || die "свободно ${free_gb} ГБ, нужно ${CI_DISK_GB} + ${CI_DISK_RESERVE_GB} запаса"
  fallocate -l "${CI_DISK_GB}G" "$CI_IMAGE"
  chmod 0600 "$CI_IMAGE"
fi

step "пределы и запрет портов сайта: срез user-$CI_UID.slice"
install -d -m 0755 "/etc/systemd/system/user-$CI_UID.slice.d"
slice_conf > "/etc/systemd/system/user-$CI_UID.slice.d/50-system-runner.conf"

step "сеть: $CI_USER не ходит на порты сайта и в частные сети"
install -d -m 0755 "$LIB_DIR"
render_nft "$CI_UID" > "$LIB_DIR/ci-net.nft"
nft -c -f "$LIB_DIR/ci-net.nft" || die "правила nftables не прошли проверку"
install -m 0644 "$here/$NFT_SERVICE" "/etc/systemd/system/$NFT_SERVICE"

step "временные папки, куда может писать $CI_USER, — в tmpfs (диск сервера не забить)"
mapfile -t writable < <(runuser -u "$CI_USER" -- find / -xdev -type d -writable 2>/dev/null \
  | grep -v -e "^$CI_HOME" -e "^$RUNNER_DIR" | sort)
echo "найдено: ${writable[*]:-нет}"
for d in "${writable[@]}"; do
  [[ "$(stat -c %a "$d")" =~ ^[13]777$ ]] || die "$CI_USER может писать в $d, а это не общая временная папка — разберитесь"
done
for unit in "$SERVICE" "user@$CI_UID.service"; do
  install -d -m 0755 "/etc/systemd/system/$unit.d"
  render_tmpfs "${writable[@]}" > "/etc/systemd/system/$unit.d/50-system-runner-tmp.conf"
done

step "сброс перед задачей"
install -m 0644 "$here/lib.sh" "$LIB_DIR/lib.sh"
install -m 0644 "$here/ci-daemon.json" "$LIB_DIR/ci-daemon.json"
install -m 0755 "$here/ci-reset.sh" "$LIB_DIR/ci-reset.sh"

step "исполнитель GitHub Actions $RUNNER_VERSION: файлы root, без самообновления"
fetch "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz" \
  "$RUNNER_SHA256" "$CACHE/runner.tar.gz"
install -d -m 0755 -o root -g root "$(dirname "$RUNNER_DIR")" "$RUNNER_DIR"
if [[ "$(cat "$RUNNER_DIR/.system-runner-version" 2>/dev/null)" != "$RUNNER_VERSION" ]]; then
  tar -xzf "$CACHE/runner.tar.gz" -C "$RUNNER_DIR" --no-same-owner
  echo "$RUNNER_VERSION" > "$RUNNER_DIR/.system-runner-version"
fi
lock_runner() { # всё root, gha-ci только читает; ключи исполнителя — 640 root:gha-ci; журнал — в доме ci
  chown -R root:root "$RUNNER_DIR"
  chmod -R go-w "$RUNNER_DIR"
  local f
  for f in .runner .credentials .credentials_rsaparams; do
    [[ -f "$RUNNER_DIR/$f" ]] && { chgrp "$CI_USER" "$RUNNER_DIR/$f"; chmod 0640 "$RUNNER_DIR/$f"; }
  done
  rm -rf "$RUNNER_DIR/_diag"
  ln -sfn "$CI_HOME/diag" "$RUNNER_DIR/_diag"
}
if [[ ! -f "$RUNNER_DIR/.runner" ]]; then
  if [[ -n "$TOKEN" ]]; then
    # На время регистрации папка — gha-ci (config.sh пишет туда ключи исполнителя); его процессов сейчас нет.
    rm -f "$RUNNER_DIR/_diag"
    chown -R "$CI_USER:$CI_USER" "$RUNNER_DIR"
    # Ключ — через окружение (ACTIONS_RUNNER_INPUT_TOKEN читает config.sh), не аргументом: аргументы любого
    # процесса видны всем пользователям в /proc. runuser без -l окружение сохраняет.
    # shellcheck disable=SC2016 # $1..$4 раскрывает внутренний bash
    ACTIONS_RUNNER_INPUT_TOKEN="$TOKEN" runuser -u "$CI_USER" -- env HOME="$RUNNER_DIR" bash -c \
      'cd "$1" && ./config.sh --unattended --url "$2" --name "$3" --labels "$4" --work "$5" --replace --disableupdate >/dev/null' \
      _ "$RUNNER_DIR" "$REPO_URL" "$RUNNER_NAME" "$CI_LABEL" "$CI_HOME/work" || { lock_runner; die "регистрация не прошла"; }
    echo "зарегистрирован: $RUNNER_NAME (метки self-hosted, $CI_LABEL), без самообновления"
  else
    echo "не зарегистрирован — запустите с --token-file или --token-stdin"
  fi
fi
TOKEN=''
lock_runner
runner_env "$CI_UID" > "$RUNNER_DIR/.env"
echo "/usr/local/bin:/usr/bin:/bin" > "$RUNNER_DIR/.path"
chown root:"$CI_USER" "$RUNNER_DIR/.env" "$RUNNER_DIR/.path"
chmod 0640 "$RUNNER_DIR/.env" "$RUNNER_DIR/.path"

step "службы"
render_service "$CI_UID" > "/etc/systemd/system/$SERVICE"
systemctl daemon-reload
systemctl enable --now "$NFT_SERVICE" >/dev/null
systemctl restart "$NFT_SERVICE"
if [[ -f "$RUNNER_DIR/.runner" ]]; then
  systemctl enable "$SERVICE" >/dev/null
  systemctl restart "$SERVICE"
fi

step "итог"
printf '%s: uid %s, группы: %s\n' "$CI_USER" "$CI_UID" "$(id -nG "$CI_USER")"
systemctl show "user-$CI_UID.slice" -p MemoryHigh -p MemoryMax -p MemorySwapMax -p CPUQuotaPerSecUSec -p CPUWeight -p IOWeight -p SocketBindDeny
nft list table inet system_runner
stat -c '%U:%G %a %n' "$RUNNER_DIR" "$RUNNER_DIR/.env" "$RUNNER_DIR/bin/Runner.Listener" "$RUNNER_DIR"/.credentials* 2>/dev/null || true
if [[ -f "$RUNNER_DIR/.runner" ]]; then
  for _ in $(seq 90); do
    systemctl is-active --quiet "$SERVICE" && mountpoint -q "$CI_HOME" && pgrep -u "$CI_UID" -f Runner.Listener >/dev/null && break
    sleep 1
  done
  printf 'служба %s: %s\n' "$SERVICE" "$(systemctl is-active "$SERVICE" || true)"
  findmnt -no SOURCE,SIZE,OPTIONS "$CI_HOME" || true
  journalctl -u "$SERVICE" -n 5 --no-pager -o cat || true
fi
