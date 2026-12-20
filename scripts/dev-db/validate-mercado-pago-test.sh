#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config
dev_db_load_mercado_pago_test_config

printf '%s\n' \
  "Configuracao local do Mercado Pago de teste estruturalmente valida; nenhuma chamada externa foi realizada."
