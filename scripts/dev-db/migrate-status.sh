#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config
dev_db_require_initialized
dev_db_assert_isolated_cluster

[[ -x "$DEV_DB_PROJECT_ROOT/node_modules/.bin/prisma" ]] || dev_db_die "Prisma CLI local ausente; nao instale nada sem autorizacao"
cd -- "$DEV_DB_PROJECT_ROOT"
exec "$DEV_DB_PROJECT_ROOT/node_modules/.bin/prisma" migrate status
