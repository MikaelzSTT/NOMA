#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config
dev_db_require_server_binary pg_ctl
dev_db_require_initialized

mkdir -p -- "$DEV_DB_RUNTIME_PATH" "$DEV_DB_SOCKET_PATH"
if "$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" status >/dev/null 2>&1; then
  dev_db_assert_isolated_cluster
  printf '%s\n' "Cluster isolado ja esta em execucao em 127.0.0.1:55432."
  exit 0
fi

dev_db_assert_port_free
"$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" --log="$DEV_DB_LOG_PATH" --wait start
started_here=1
cleanup_start() {
  if [[ "$started_here" == "1" ]]; then
    "$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" --wait stop --mode=fast >/dev/null 2>&1 || true
  fi
}
trap cleanup_start EXIT
dev_db_assert_isolated_cluster
started_here=0
trap - EXIT
printf '%s\n' "Cluster isolado iniciado em 127.0.0.1:55432."
