#!/usr/bin/env bash
# Подготовка сервера Системы (Ubuntu 26.04). Запускать от root из папки ops/server; повторный запуск безопасен.
# Вход по SSH не меняет. Выкатку и туннель НЕ включает: см. README.md.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT=/srv/system
DOCKER_KEY_FPR=9DC858229FC7DD38854AE2D88D81803C0EBFCD88
CLOUDFLARE_KEY_FPR=CC94B39C77AE7342A68B89628A682D308D4E5E73

step() { printf '\n== %s\n' "$*"; }
die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "нужен root"
. /etc/os-release
[[ "$ID" == ubuntu ]] || die "скрипт проверен только на Ubuntu"

install_key() { # install_key <url> <отпечаток> <файл>
  local tmp; tmp="$(mktemp)"
  curl --fail --silent --show-error --location --proto '=https' "$1" -o "$tmp"
  gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '/^fpr/{print $10}' | grep -qx "$2" \
    || die "ключ $1 не совпал с записанным отпечатком $2"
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

step "Docker и cloudflared из официальных хранилищ"
install -d -m 0755 /etc/apt/keyrings
install_key https://download.docker.com/linux/ubuntu/gpg "$DOCKER_KEY_FPR" /etc/apt/keyrings/docker.asc
install_key https://pkg.cloudflare.com/cloudflare-main.gpg "$CLOUDFLARE_KEY_FPR" /etc/apt/keyrings/cloudflare-main.gpg
arch="$(dpkg --print-architecture)"
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $VERSION_CODENAME stable" \
  > /etc/apt/sources.list.d/docker.list
echo "deb [arch=$arch signed-by=/etc/apt/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
  > /etc/apt/sources.list.d/cloudflared.list

# Настройки Docker кладём до установки: опубликованные порты по умолчанию видны только самому серверу,
# потому что Docker открывает порты в обход ufw. Если Docker уже стоит, а настройки изменились,
# скрипт снимает контейнеры Системы, перезапускает Docker и проверяет, что сирот не осталось.
install -d -m 0755 /etc/docker
bash "$here/docker-config.sh" "$here/daemon.json"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
  cloudflared git curl jq ufw >/dev/null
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
swapon --show
ufw status verbose
ss -tlnp
echo "Открытая часть ключа развёртывания (добавить в репозиторий с правом только чтения):"
cat "$ROOT/.ssh/id_ed25519.pub"
