#!/usr/bin/env bash
# Сброс хозяйства gha-ci перед каждым запуском исполнителя (карточка 0.9, #116). Запускает systemd от root
# (ExecStartPre=+ службы system-runner-ci.service), исполнитель берёт одну задачу (--once), поэтому сброс идёт
# перед каждой задачей и сразу после предыдущей — и после упавшей или отменённой тоже.
# Что делает: убивает все процессы gha-ci (его systemd --user, rootless Docker, всё, что оставил код PR),
# пересоздаёт его файловую систему (дом, рабочая папка, данные Docker) с нуля и поднимает чистый rootless Docker.
# Так код одного PR не может оставить ничего следующему: ни процесса, ни службы, ни подменённого файла.
set -Eeuo pipefail

here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
# shellcheck source=lib.sh
. "${RUNNER_LIB:-$here/lib.sh}"

die() { echo "ci-reset: $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die "нужен root"
uid="$(id -u "$CI_USER")"

# 1. Все процессы gha-ci.
systemctl stop "user@$uid.service" 2>/dev/null || true
for _ in $(seq 20); do
  pkill -KILL -u "$uid" 2>/dev/null || true
  pgrep -u "$uid" >/dev/null || break
  sleep 0.5
done
pgrep -u "$uid" >/dev/null && die "процессы $CI_USER не завершились"
# Его файлы в общих tmpfs: разделяемая память, очереди сообщений, папка /run/user/<uid> (её убирает
# user-runtime-dir@; на случай, если она осталась, — сами).
systemctl stop "user-runtime-dir@$uid.service" 2>/dev/null || true
for d in /dev/shm /dev/mqueue; do
  [[ -d "$d" ]] && find "$d" -xdev -mindepth 1 -user "$uid" -delete 2>/dev/null || true
done
if [[ -d "/run/user/$uid" ]]; then
  mountpoint -q "/run/user/$uid" && umount "/run/user/$uid"
  rm -rf --one-file-system "/run/user/$uid"
fi

# 2. Файловая система с нуля. -E nodiscard: иначе mkfs пробивает дыры в файле-образе и размер перестаёт быть
# зарезервированным. nodev,nosuid: в доме ci нет устройств и setuid.
[[ -f "$CI_IMAGE" ]] || die "нет образа $CI_IMAGE (сначала install.sh)"
if mountpoint -q "$CI_HOME"; then umount "$CI_HOME" || die "не отмонтирован $CI_HOME"; fi
mkfs.ext4 -q -F -m 0 -E nodiscard -L gha-ci "$CI_IMAGE"
install -d -m 0700 -o root -g root "$CI_HOME"
mount -o loop,nodev,nosuid "$CI_IMAGE" "$CI_HOME"
chown "$CI_USER:$CI_USER" "$CI_HOME"
chmod 0700 "$CI_HOME"
install -d -m 0700 -o "$CI_USER" -g "$CI_USER" "$CI_HOME/work" "$CI_HOME/diag" "$CI_HOME/.config" "$CI_HOME/.config/docker"
install -m 0644 -o "$CI_USER" -g "$CI_USER" "$LIB_DIR/ci-daemon.json" "$CI_HOME/.config/docker/daemon.json"

# 3. Чистый systemd --user и rootless Docker.
systemctl start "user@$uid.service"
as_ci() {
  runuser -u "$CI_USER" -- env HOME="$CI_HOME" XDG_RUNTIME_DIR="/run/user/$uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" PATH=/usr/local/bin:/usr/bin:/bin "$@"
}
as_ci dockerd-rootless-setuptool.sh install >/dev/null
for _ in $(seq 60); do
  if as_ci env DOCKER_HOST="unix:///run/user/$uid/docker.sock" docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q rootless; then
    echo "ci-reset: $CI_USER сброшен, свободно $(df -BG --output=avail "$CI_HOME" | tail -1 | tr -d ' ')"
    exit 0
  fi
  sleep 1
done
die "rootless Docker $CI_USER не поднялся"
