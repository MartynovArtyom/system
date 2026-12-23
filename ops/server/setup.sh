#!/usr/bin/env bash
# Подготовка сервера Системы (Ubuntu 26.04). Запускать от root из папки ops/server; повторный запуск безопасен.
# Вход по SSH не меняет. Выкатку и туннель НЕ включает: см. README.md.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT=/srv/system
DOCKER_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
CLOUDFLARE_KEY_FPR=CC94B39C77AE7342A68B89628A682D308D4E5E73
GVISOR_KEY_FPR=6F1DF85E3A71C24918E727D56FC6D554E32BD943

step() { printf '\n== %s\n' "$*"; }
die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "нужен root"
. /etc/os-release
[[ "$ID" == ubuntu ]] || die "скрипт проверен только на Ubuntu"

# Ключ в файле обязан быть ровно один: apt поверил бы каждому ключу из файла, а не только закреплённому.
install_key() { # install_key <url> <отпечаток> <файл>
  local tmp found; tmp="$(mktemp)"
  curl --fail --silent --show-error --location --proto '=https' "$1" -o "$tmp"
  found="$(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1 == "pub" {pub = 1} $1 == "fpr" && pub {print $10; pub = 0}')" || found=''
  [[ "$found" == "$2" ]] || die "в $1 не ровно один ключ с записанным отпечатком $2"
  install -m 0644 "$tmp" "$3"
  rm -f "$tmp"
}

step "своп 2 ГБ"
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  if [[ ! -f /swapfile ]]; then
    fallocate -l 2G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
  fi
  swapon /swapfile
fi
grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
echo 'vm.swappiness=10' > /etc/sysctl.d/60-system.conf
sysctl --quiet --load /etc/sysctl.d/60-system.conf

step "Docker, cloudflared и gVisor из официальных хранилищ"
install -d -m 0755 /etc/apt/keyrings
install_key https://download.docker.com/linux/ubuntu/gpg "$DOCKER_KEY_FPR" /etc/apt/keyrings/docker.asc
install_key https://pkg.cloudflare.com/cloudflare-main.gpg "$CLOUDFLARE_KEY_FPR" /etc/apt/keyrings/cloudflare-main.gpg
install_key https://gvisor.dev/archive.key "$GVISOR_KEY_FPR" /etc/apt/keyrings/gvisor.asc
arch="$(dpkg --print-architecture)"
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" \
  > /etc/apt/sources.list.d/docker.list
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
  > /etc/apt/sources.list.d/cloudflared.list
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/gvisor.asc] https://storage.googleapis.com/gvisor/releases release main" \
  > /etc/apt/sources.list.d/gvisor.list
# gVisor (runsc) — граница среды, где выполняется код: исправления нужны сразу, поэтому он обновляется сам вместе
# с системными пакетами. Из его хранилища берём только пакет runsc, чтобы остальные не пришли оттуда по ошибке.
# В хранилище Ubuntu лежит свой runsc 2024 года, он запрещён: иначе при сбое сети молча встала бы старая версия.
printf '%s\n' 'Package: *' 'Pin: origin storage.googleapis.com' 'Pin-Priority: -1' '' \
  'Package: runsc' 'Pin: origin storage.googleapis.com' 'Pin-Priority: 500' '' \
  'Package: runsc' 'Pin: release o=Ubuntu' 'Pin-Priority: -1' > /etc/apt/preferences.d/system-gvisor
echo 'Unattended-Upgrade::Origins-Pattern { "origin=Google,archive=release,site=storage.googleapis.com"; };' \
  > /etc/apt/apt.conf.d/52system-gvisor

# Настройки Docker кладём до установки: опубликованные порты по умолчанию видны только самому серверу,
# потому что Docker открывает порты в обход ufw. Если Docker уже стоит, а настройки изменились,
# скрипт снимает контейнеры Системы, перезапускает Docker и проверяет, что сирот не осталось.
# Изменился только список сред запуска (runtimes) — Docker лишь перечитывает настройки, сайт работает.
install -d -m 0755 /etc/docker
bash "$here/docker-config.sh" "$here/daemon.json"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
  cloudflared runsc unattended-upgrades git curl jq ufw >/dev/null
systemctl enable --now docker.service >/dev/null

step "пользователь deploy"
# Входа по SSH и пароля нет. Группа docker по силе равна root: это записано в README.
id deploy >/dev/null 2>&1 || useradd --system --create-home --home-dir "$ROOT" --shell /usr/sbin/nologin deploy
usermod --append --groups docker deploy
install -d -m 0750 -o deploy -g deploy "$ROOT"
install -d -m 0700 -o deploy -g deploy "$ROOT/.ssh"

step "ключ развёртывания (только чтение)"
if [[ ! -f "$ROOT/.ssh/id_ed25519" ]]; then
  runuser -u deploy -- ssh-keygen -q -t ed25519 -N '' -C system-server-deploy-readonly -f "$ROOT/.ssh/id_ed25519"
fi

step "пароль базы"
install -d -m 0755 /etc/system
bash "$here/db-env.sh" /etc/system/db.env

step "скрипты и службы"
install -d -m 0755 /usr/local/lib/system
install -m 0644 "$here/github_known_hosts" /etc/system/github_known_hosts
install -m 0755 "$here/deploy.sh" "$here/check-compose.sh" "$here/public-url.sh" /usr/local/lib/system/
install -m 0644 "$here/system-deploy.service" "$here/system-deploy.timer" "$here/system-tunnel.service" \
  "$here/system-quick-tunnel.service" /etc/systemd/system/
systemctl daemon-reload

step "файрвол: входящий только SSH"
if ! ufw status | grep -q '^Status: active'; then
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw allow 22/tcp >/dev/null
  # Страховка: если новый вход по SSH не получится, файрвол сам выключится через 5 минут.
  systemd-run --quiet --unit=ufw-rollback --on-active=5min /usr/sbin/ufw --force disable
  ufw --force enable >/dev/null
  echo "Откройте НОВОЕ соединение SSH и выполните: systemctl stop ufw-rollback.timer"
fi

step "итог"
docker --version
docker compose version
cloudflared --version
runsc --version
[[ "$(apt-config dump --format '%v' APT::Periodic::Unattended-Upgrade)" == [1-9]* ]] \
  || echo "ВНИМАНИЕ: автообновление пакетов Ubuntu выключено, gVisor сам не обновится" >&2
swapon --show
ufw status verbose
ss -tlnp
echo "Открытая часть ключа развёртывания (добавить в репозиторий с правом только чтения):"
cat "$ROOT/.ssh/id_ed25519.pub"
