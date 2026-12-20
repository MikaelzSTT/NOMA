#!/usr/bin/env bash

# NOMA production migration executor.
# The connection string is read only from hidden terminal input and is never
# placed in argv, shell history, a file, or diagnostic output.

set -Eeuo pipefail
set +x
umask 077

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)"
OFFICIAL_HOST='ep-dry-dream-aehzdsps.c-2.us-east-2.aws.neon.tech'
STATE_ROOT='/home/mikaelz/.local/state/noma-production-migration'
CLIENT_DIR='/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/bin'

# Do not allow .env, Vercel, pooler, local, or inherited libpq variables to
# influence this workflow. The only connection string accepted is typed below.
unset DATABASE_URL DIRECT_URL PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD PGSSLMODE PGSSLROOTCERT PGOPTIONS PGSERVICE PGAPPNAME PGHOSTADDR PGSERVICEFILE PGPASSFILE NODE_PATH NODE_OPTIONS NODE_TLS_REJECT_UNAUTHORIZED NOMA_PG_CLIENT_DIR LD_PRELOAD LD_AUDIT

die() {
  printf 'ERRO: %s\n' "$*" >&2
  exit 2
}

[[ -t 0 && -t 1 ]] || die 'execute este executor em um terminal interativo normal.'
[[ -r "${REPO_DIR}/node_modules/pg/package.json" ]] || die 'dependência pg ausente em node_modules.'
[[ -x "${CLIENT_DIR}/pg_dump" && -x "${CLIENT_DIR}/pg_restore" ]] || die 'pg_dump/pg_restore PostgreSQL 18.x não encontrados.'

printf '%s\n' 'Alvo fixo: NOMA / Neon production / neondb / public / neondb_owner.' >&2
printf '%s' 'Confirme que o snapshot Neon de 21/10/2026 ainda está disponível [SIM/NAO]: ' >&2
IFS= read -r SNAPSHOT_CONFIRMATION
[[ "${SNAPSHOT_CONFIRMATION}" == 'SIM' ]] || die 'snapshot não confirmado pelo operador; nenhuma escrita foi feita.'

printf '%s' 'Connection string direta do Neon (entrada oculta; não será exibida): ' >&2
IFS= read -r -s CONNECTION_STRING
printf '\n' >&2
[[ -n "${CONNECTION_STRING}" ]] || die 'connection string vazia.'

mkdir -p "${STATE_ROOT}"
chmod 700 "${STATE_ROOT}"
BACKUP_DIR="$(mktemp -d "${STATE_ROOT}/run.XXXXXX")"
chmod 700 "${BACKUP_DIR}"
STATE_FILE="${BACKUP_DIR}/preflight-state.json"
BACKUP_FILE="${BACKUP_DIR}/noma-neondb-production.dump"

cd "${REPO_DIR}"
set +e
printf '%s' "${CONNECTION_STRING}" | NOMA_PG_CLIENT_DIR="${CLIENT_DIR}" node "${SCRIPT_DIR}/migrate-neon-production-safe.mjs" "${REPO_DIR}" preflight "${STATE_FILE}" "${BACKUP_FILE}"
PREFLIGHT_STATUS=$?
set -e
unset CONNECTION_STRING SNAPSHOT_CONFIRMATION
[[ "${PREFLIGHT_STATUS}" == 0 ]] || die 'proteções A/B falharam; Prisma não foi executado.'

printf '%s\n' 'Backup atualizado e preflight concluídos. O snapshot existente não foi alterado.' >&2
printf '%s' 'Digite exatamente NOMA/production para autorizar a única tentativa de prisma migrate deploy: ' >&2
IFS= read -r FINAL_CONFIRMATION
[[ "${FINAL_CONFIRMATION}" == 'NOMA/production' ]] || die 'alvo não confirmado; nenhuma escrita foi feita.'
unset FINAL_CONFIRMATION

printf '%s' 'Connection string direta novamente (entrada oculta; não será exibida): ' >&2
IFS= read -r -s CONNECTION_STRING
printf '\n' >&2
[[ -n "${CONNECTION_STRING}" ]] || die 'connection string vazia.'

set +e
printf '%s' "${CONNECTION_STRING}" | NOMA_PG_CLIENT_DIR="${CLIENT_DIR}" node "${SCRIPT_DIR}/migrate-neon-production-safe.mjs" "${REPO_DIR}" execute "${STATE_FILE}" "${BACKUP_FILE}"
EXECUTION_STATUS=$?
set -e
unset CONNECTION_STRING

if [[ "${EXECUTION_STATUS}" != 0 ]]; then
  die 'a tentativa autorizada terminou com erro; não haverá retry automático.'
fi
printf '%s\n' 'Migração e verificação posterior concluídas.'
