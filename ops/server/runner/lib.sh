# shellcheck shell=bash disable=SC2034
# Общие функции исполнителя ci (карточка 0.9, #116). Подключается из install.sh, ci-reset.sh и тестов.
# Без побочных действий при подключении.

# Версии и суммы закреплены; меняются только отдельным PR (ops/server/ — его сливает тимлид после проверки).
RUNNER_VERSION=2.338.2
# sha256 actions-runner-linux-x64-2.338.2.tar.gz: со страницы выпуска github.com/actions/runner (26.10.2026),
# совпал со скачанным файлом 14.12.2026.
RUNNER_SHA256=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
NODE_VERSION=26.15.0
# sha256 node-v26.15.0-linux-x64.tar.xz: из https://nodejs.org/dist/v26.15.0/SHASUMS256.txt (14.12.2026).
NODE_SHA256=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6
REPO_URL=https://github.com/MartynovArtyom/system

# Один исполнитель: только ci.yml (код PR). Робот (ревью, слияние) — на машинах GitHub: на постоянной машине
# задача из ветки могла бы закрепиться рядом с ключом ревьюеров (решение тимлида 14.12).
CI_USER=gha-ci
CI_LABEL=system-ci
RUNNER_NAME=system-ci
# Файлы исполнителя — root (gha-ci только читает; ключи исполнителя — группа gha-ci, 640).
RUNNER_DIR=/opt/system-runner/ci
LIB_DIR=/usr/local/lib/system-runner
SERVICE=system-runner-ci.service
NFT_SERVICE=system-runner-nft.service
# Дом gha-ci — своя файловая система фиксированного размера (файл-образ ext4), пересоздаётся перед каждой задачей.
CI_HOME=/home/gha-ci
CI_IMAGE=/var/lib/system-runner/gha-ci.ext4
CI_DISK_GB=12
# Свободного места на диске сервера после создания образа должно остаться не меньше этого.
CI_DISK_RESERVE_GB=6
# Сервер: 2 CPU, 4 ГБ, своп 2 ГБ. Сайту (система + база ≈ 0,5 ГБ) остаётся ≥ 1,5 ГБ памяти и ≥ 0,5 CPU в любой момент.
CI_MEMORY_HIGH=1800M
CI_MEMORY_MAX=2G
CI_SWAP_MAX=1G
CI_CPU_QUOTA=150%
# Вес ниже, чем у сайта (у остальных срезов 100): при споре за CPU и диск сайт первый.
GHA_CPU_WEIGHT=20
GHA_IO_WEIGHT=20
# Порты сайта: 3000 — сайт (туннель смотрит сюда), 3001 — сборка сбоку при выкатке, 20241 — cloudflared.
SITE_PORTS=(3000 3001 20241)
# Куда gha-ci не ходит: частные сети (мосты Docker сайта 172.16/12 и 192.168/16, его база), метаданные облака.
CI_BLOCKED_V4=(10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16)
CI_BLOCKED_V6=(fc00::/7 fe80::/10)
# Пакеты Docker сайта: установка исполнителя их не обновляет и не удаляет.
SITE_DOCKER_PKGS='docker-ce|docker-ce-cli|containerd\.io|docker-buildx-plugin|docker-compose-plugin'

# Начало нового диапазона subuid/subgid: после всех занятых, не ниже 1000000, кратно 65536.
# next_subid_start <файл subuid> <файл subgid>
next_subid_start() {
  local max=1000000 line start count end
  for f in "$1" "$2"; do
    [[ -f "$f" ]] || continue
    while IFS=: read -r _ start count; do
      [[ "$start" =~ ^[0-9]+$ && "$count" =~ ^[0-9]+$ ]] || continue
      end=$((start + count))
      ((end > max)) && max=$end
    done < "$f"
  done
  echo $(( (max + 65535) / 65536 * 65536 ))
}

# Есть ли у пользователя диапазон в файле: has_subid <пользователь> <файл>
has_subid() {
  [[ -f "$2" ]] && grep -q "^$1:" "$2"
}

# Ключ регистрации: из файла (только root, права 600) или со стандартного входа. Печатает ключ в stdout
# для подстановки в переменную; в журнал и аргументы команд не попадает.
# read_token <файл или ->
read_token() {
  local src="$1" tok
  if [[ "$src" == - ]]; then
    IFS= read -r tok || true
  else
    [[ -f "$src" ]] || { echo "нет файла ключа: $src" >&2; return 1; }
    [[ "$(stat -c '%a %U' "$src")" == "600 ${TOKEN_FILE_OWNER:-root}" ]] || { echo "файл ключа должен быть 600 и принадлежать root" >&2; return 1; }
    IFS= read -r tok < "$src" || true
  fi
  [[ "$tok" =~ ^[A-Za-z0-9_-]{20,200}$ ]] || { echo "ключ регистрации не похож на ключ GitHub" >&2; return 1; }
  printf '%s' "$tok"
}

# План apt-get -s на стандартном входе: отказ (код 1 и строки плана в stderr), если он ставит, обновляет
# или удаляет пакет Docker сайта — перезапуск Docker сайта положил бы сайт.
apt_plan_ok() {
  local bad
  bad="$(grep -E "^(Inst|Remv|Purg) ($SITE_DOCKER_PKGS) " || true)"
  [[ -z "$bad" ]] && return 0
  printf 'apt тронет Docker сайта:\n%s\n' "$bad" >&2
  return 1
}

# Drop-in среза user-<uid>.slice: пределы памяти и CPU, вес ниже сайта, запрет занимать порты сайта.
slice_conf() {
  echo "# Создано ops/server/runner/install.sh (карточка 0.9): пределы исполнителя ci, сайт важнее."
  echo "[Slice]"
  echo "MemoryAccounting=yes"
  echo "MemoryHigh=$CI_MEMORY_HIGH"
  echo "MemoryMax=$CI_MEMORY_MAX"
  echo "MemorySwapMax=$CI_SWAP_MAX"
  echo "CPUQuota=$CI_CPU_QUOTA"
  echo "CPUWeight=$GHA_CPU_WEIGHT"
  echo "IOWeight=$GHA_IO_WEIGHT"
  echo "TasksMax=4096"
  local p
  for p in "${SITE_PORTS[@]}"; do echo "SocketBindDeny=tcp:$p"; done
}

# Правила nftables для gha-ci: render_nft <uid>. Своя таблица, ufw и Docker сайта её не трогают.
render_nft() {
  local uid="$1" ports nets4 nets6
  ports="$(IFS=,; echo "${SITE_PORTS[*]}")"
  nets4="$(IFS=,; echo "${CI_BLOCKED_V4[*]}")"
  nets6="$(IFS=,; echo "${CI_BLOCKED_V6[*]}")"
  cat <<NFT
# Создано ops/server/runner/install.sh (карточка 0.9). Процессы gha-ci (uid $uid, и rootless Docker ci через
# slirp4netns) не ходят на порты сайта на этой машине и в частные сети (мосты Docker сайта, метаданные облака).
table inet system_runner
delete table inet system_runner
table inet system_runner {
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid $uid oifname "lo" tcp dport { $ports } reject with tcp reset
    meta skuid $uid ip daddr { $nets4 } reject
    meta skuid $uid ip6 daddr { $nets6 } reject
  }
}
NFT
}

# Временные папки на диске сервера, куда gha-ci может писать (их находит install.sh), — в tmpfs:
# render_tmpfs <папка…>. Память tmpfs идёт в предел среза, диск сервера не забивается.
render_tmpfs() {
  echo "# Создано ops/server/runner/install.sh (карточка 0.9): папки, куда может писать gha-ci, — tmpfs."
  echo "[Service]"
  local d size
  for d in "$@"; do
    size=256M; [[ "$d" == /tmp ]] && size=1G
    echo "TemporaryFileSystem=$d:mode=1777,size=$size"
  done
}

# Служба исполнителя (системная, от gha-ci, файлы root): render_service <uid>.
# Перед каждым запуском (то есть перед каждой задачей и после предыдущей) root пересоздаёт всё хозяйство gha-ci:
# ci-reset.sh. --once: исполнитель берёт одну задачу и выходит, служба запускает его заново.
render_service() {
  cat <<UNIT
# Создано ops/server/runner/install.sh (карточка 0.9). Исполнитель ci: одна задача на запуск, перед запуском
# root убивает все процессы gha-ci и пересоздаёт его файловую систему (ci-reset.sh).
[Unit]
Description=GitHub Actions runner $RUNNER_NAME (card 0.9)
Wants=network-online.target
After=network-online.target $NFT_SERVICE
Requires=$NFT_SERVICE

[Service]
Type=simple
User=$CI_USER
Group=$CI_USER
Slice=user-$1.slice
WorkingDirectory=$RUNNER_DIR
ExecStartPre=+$LIB_DIR/ci-reset.sh
ExecStart=$RUNNER_DIR/run.sh --once
Restart=always
RestartSec=3
Nice=10
NoNewPrivileges=yes
KillMode=control-group
KillSignal=SIGINT
TimeoutStopSec=60

[Install]
WantedBy=multi-user.target
UNIT
}

# Файл .env исполнителя (переменные окружения задач): runner_env <uid>
runner_env() {
  echo "LANG=C.UTF-8"
  echo "PATH=/usr/local/bin:/usr/bin:/bin"
  echo "DOCKER_HOST=unix:///run/user/$1/docker.sock"
  echo "XDG_RUNTIME_DIR=/run/user/$1"
}
