#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config

[[ "$#" -gt 0 ]] || dev_db_die "informe o comando a executar no ambiente isolado"
dev_db_require_initialized
dev_db_assert_isolated_cluster
cd -- "$DEV_DB_PROJECT_ROOT"
exec "$@"
