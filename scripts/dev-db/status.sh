#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config
dev_db_require_server_binary pg_ctl

if [[ ! -f "$DEV_DB_DATA_PATH/PG_VERSION" ]]; then
  printf '%s\n' "Cluster isolado: nao inicializado."
  exit 1
fi
dev_db_require_initialized
if "$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" status >/dev/null 2>&1; then
  dev_db_assert_isolated_cluster
  printf '%s\n' "Cluster isolado: ativo e identidade validada (127.0.0.1:55432/noma_commercial_dev)."
else
  printf '%s\n' "Cluster isolado: parado."
fi
