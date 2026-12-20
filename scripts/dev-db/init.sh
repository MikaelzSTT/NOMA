#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config
dev_db_require_server_binary initdb
dev_db_require_server_binary pg_ctl
dev_db_require_command createdb

[[ ! -e "$DEV_DB_DATA_PATH" ]] || dev_db_die "diretorio de dados ja existe; a inicializacao foi recusada"
dev_db_assert_port_free

umask 077
mkdir -p -- "$DEV_DB_RUNTIME_PATH" "$DEV_DB_SOCKET_PATH"
password_file="$(mktemp "$DEV_DB_RUNTIME_PATH/initdb-password.XXXXXX")"
cluster_started=0

cleanup() {
  rm -f -- "$password_file"
  if [[ "$cluster_started" == "1" ]]; then
    "$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" --wait stop --mode=fast >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

printf '%s' "$NOMA_DEV_DB_PASSWORD" > "$password_file"
"$DEV_DB_PG_BINDIR/initdb" \
  --pgdata="$DEV_DB_DATA_PATH" \
  --username="$NOMA_DEV_DB_USER" \
  --pwfile="$password_file" \
  --auth-local=scram-sha-256 \
  --auth-host=scram-sha-256 \
  --encoding=UTF8 \
  --locale=C.UTF-8

printf '%s\n' \
  "cluster_name = 'noma-commercial-dev'" \
  "listen_addresses = '$NOMA_DEV_DB_HOST'" \
  "port = $NOMA_DEV_DB_PORT" \
  "unix_socket_directories = '$DEV_DB_SOCKET_PATH'" \
  "password_encryption = 'scram-sha-256'" \
  >> "$DEV_DB_DATA_PATH/postgresql.conf"

"$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" --log="$DEV_DB_LOG_PATH" --wait start
cluster_started=1
dev_db_assert_cluster_database postgres
createdb --host="$NOMA_DEV_DB_HOST" --port="$NOMA_DEV_DB_PORT" --username="$NOMA_DEV_DB_USER" \
  --no-password --maintenance-db=postgres "$NOMA_DEV_DB_NAME"
dev_db_assert_isolated_cluster
"$DEV_DB_PG_BINDIR/pg_ctl" --pgdata="$DEV_DB_DATA_PATH" --wait stop --mode=fast
cluster_started=0

printf '%s\n' "Cluster isolado inicializado e parado. Nenhuma migracao ou carga foi executada."
