#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config

[[ "${1:-}" == "--apply" && "$#" == "1" ]] || dev_db_die "uso: NOMA_CONFIRM_SEED=noma_commercial_dev scripts/dev-db/seed.sh --apply"
[[ "${NOMA_CONFIRM_SEED:-}" == "$NOMA_DEV_DB_NAME" ]] || dev_db_die "confirmacao explicita de carga sintetica ausente"
dev_db_require_initialized
dev_db_assert_isolated_cluster
[[ -x "$DEV_DB_PROJECT_ROOT/node_modules/.bin/tsx" ]] || dev_db_die "tsx local ausente; nao instale nada sem autorizacao"

cd -- "$DEV_DB_PROJECT_ROOT"
exec "$DEV_DB_PROJECT_ROOT/node_modules/.bin/tsx" prisma/seed.dev.ts
