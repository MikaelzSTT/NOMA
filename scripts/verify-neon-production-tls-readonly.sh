#!/usr/bin/env bash

# Read-only NOMA production TLS verifier. It never creates a backup and never
# invokes Prisma or a PostgreSQL write command.

set -Eeuo pipefail
set +x
umask 077

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)"

unset DATABASE_URL DIRECT_URL PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD PGSSLMODE PGOPTIONS PGSERVICE PGAPPNAME PGHOSTADDR PGSERVICEFILE PGPASSFILE NODE_PATH NODE_OPTIONS NODE_TLS_REJECT_UNAUTHORIZED

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 2
}

[[ -t 0 && -t 1 ]] || die 'execute este verificador em um terminal interativo normal.'
[[ -r "${REPO_DIR}/node_modules/pg/package.json" ]] || die 'dependência pg ausente em node_modules.'

printf '%s' 'Connection string direta do Neon (entrada oculta; não será exibida): ' >&2
IFS= read -r -s CONNECTION_STRING
printf '\n' >&2
[[ -n "${CONNECTION_STRING}" ]] || die 'connection string vazia.'

cd "${REPO_DIR}"
set +e
printf '%s' "${CONNECTION_STRING}" | node "${SCRIPT_DIR}/migrate-neon-production-safe.mjs" "${REPO_DIR}" verify-tls
VERIFY_STATUS=$?
set -e
unset CONNECTION_STRING

exit "${VERIFY_STATUS}"
