#!/usr/bin/env bash

set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
NODE_SCRIPT="${SCRIPT_DIR}/inspect-mercado-pago-payment-readonly.mjs"

[[ -t 0 && -t 1 ]] || {
  printf '%s\n' 'Execute este utilitario em um terminal interativo.' >&2
  exit 2
}
command -v node >/dev/null 2>&1 || {
  printf '%s\n' 'Node.js nao encontrado.' >&2
  exit 2
}
[[ -r "${NODE_SCRIPT}" ]] || {
  printf '%s\n' 'Modulo de consulta nao encontrado.' >&2
  exit 2
}

ACCESS_TOKEN=''
trap 'unset ACCESS_TOKEN' EXIT HUP INT TERM
printf '%s\n' 'Consulta somente GET do pagamento 184539127540.' >&2
printf '%s\n' 'Nenhum pedido, preference ou webhook sera alterado.' >&2
read -r -p 'Digite CONFIRMO para autorizar uma unica consulta GET: ' CONFIRMATION
printf '\n' >&2
if [[ "${CONFIRMATION}" != "CONFIRMO" ]]; then
  unset CONFIRMATION ACCESS_TOKEN
  printf '%s\n' 'Consulta cancelada; era necessario digitar CONFIRMO.' >&2
  exit 0
fi
unset CONFIRMATION
read -r -s -p 'Access Token do Mercado Pago (nao sera exibido): ' ACCESS_TOKEN
printf '\n' >&2

if [[ -z "${ACCESS_TOKEN}" ]]; then
  unset ACCESS_TOKEN
  printf '%s\n' 'Access Token vazio.' >&2
  exit 2
fi

set +e
printf 'CONFIRMO\n%s' "${ACCESS_TOKEN}" | node "${NODE_SCRIPT}"
STATUS=$?
set -e
unset ACCESS_TOKEN
exit "${STATUS}"
