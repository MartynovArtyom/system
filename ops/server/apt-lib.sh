# Хранилища пакетов: ключ с закреплённым отпечатком и gVisor. Подключают setup.sh и часть sandbox в ci.yml.
GVISOR_KEY_FPR=6F1DF85E3A71C24918E727D56FC6D554E32BD943

die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

# Ключ в файле обязан быть ровно один: apt поверил бы каждому ключу из файла, а не только закреплённому.
install_key() { # install_key <url> <отпечаток> <файл>
  local tmp found; tmp="$(mktemp)"
  curl --fail --silent --show-error --location --proto '=https' "$1" -o "$tmp"
  found="$(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1 == "pub" {pub = 1} $1 == "fpr" && pub {print $10; pub = 0}')" || found=''
  [[ "$found" == "$2" ]] || die "в $1 не ровно один ключ с записанным отпечатком $2"
  install -m 0644 "$tmp" "$3"
  rm -f "$tmp"
}

# gVisor (runsc) — граница среды, где выполняется код: исправления нужны сразу, поэтому он обновляется сам вместе
# с системными пакетами. Из его хранилища берём только пакет runsc, чтобы остальные не пришли оттуда по ошибке.
# В хранилище Ubuntu лежит свой runsc 2024 года, он запрещён: иначе при сбое сети молча встала бы старая версия.
gvisor_repo() {
  install -d -m 0755 /etc/apt/keyrings
  install_key https://gvisor.dev/archive.key "$GVISOR_KEY_FPR" /etc/apt/keyrings/gvisor.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/gvisor.asc] https://storage.googleapis.com/gvisor/releases release main" \
    > /etc/apt/sources.list.d/gvisor.list
  printf '%s\n' 'Package: *' 'Pin: origin storage.googleapis.com' 'Pin-Priority: -1' '' \
    'Package: runsc' 'Pin: origin storage.googleapis.com' 'Pin-Priority: 500' '' \
    'Package: runsc' 'Pin: release o=Ubuntu' 'Pin-Priority: -1' > /etc/apt/preferences.d/system-gvisor
  echo 'Unattended-Upgrade::Origins-Pattern { "origin=Google,archive=release,site=storage.googleapis.com"; };' \
    > /etc/apt/apt.conf.d/52system-gvisor
}
