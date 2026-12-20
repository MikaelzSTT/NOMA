#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config

[[ "${1:-}" == "--apply" && "$#" == "1" ]] || dev_db_die "uso: NOMA_CONFIRM_MIGRATIONS=noma_commercial_dev scripts/dev-db/migrate.sh --apply"
[[ "${NOMA_CONFIRM_MIGRATIONS:-}" == "$NOMA_DEV_DB_NAME" ]] || dev_db_die "confirmacao explicita de migracao ausente"
dev_db_require_initialized
dev_db_assert_isolated_cluster
[[ -x "$DEV_DB_PROJECT_ROOT/node_modules/.bin/prisma" ]] || dev_db_die "Prisma CLI local ausente; nao instale nada sem autorizacao"

cd -- "$DEV_DB_PROJECT_ROOT"
"$DEV_DB_PROJECT_ROOT/node_modules/.bin/prisma" migrate deploy
"$DEV_DB_PROJECT_ROOT/node_modules/.bin/prisma" generate
printf '%s\n' "Migracoes existentes aplicadas somente ao cluster isolado; Prisma Client regenerado."
