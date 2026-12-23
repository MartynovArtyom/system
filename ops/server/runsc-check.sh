#!/usr/bin/env bash
# Годится ли gVisor этого сервера для песочницы. Да — код 0 и ни слова; нет — код 1 и причина.
# Зовут deploy.sh (копия с сервера) и sandbox-check.sh.
set -Eeuo pipefail
MIN_RUNSC=20261130 # в более старых версиях gVisor есть известные ошибки безопасности

no() { echo "$1. Нужен повторный setup.sh"; exit 1; }
read -r version < <(runsc --version 2>/dev/null) || version='не установлен'
[[ "$version" =~ release-([0-9]{8})\. ]] && (( BASH_REMATCH[1] >= MIN_RUNSC )) \
  || no "нужен gVisor не старше $MIN_RUNSC, на сервере: $version"
docker info --format '{{json .Runtimes}}' | jq -e 'has("runsc")' >/dev/null || no 'Docker не знает среду runsc'
