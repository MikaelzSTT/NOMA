#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config
dev_db_require_server_binary pg_ctl
dev_db_require_initialized

if ! "$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" status >/dev/null 2>&1; then
  printf '%s\n' "Cluster isolado ja esta parado."
  exit 0
fi

dev_db_assert_isolated_cluster
"$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" --wait stop --mode=fast
printf '%s\n' "Cluster isolado interrompido. Os dados sinteticos permanecem no diretorio local ignorado pelo Git."
