#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
dev_db_load_config
dev_db_require_initialized
dev_db_assert_isolated_cluster
dev_db_require_command ss

readonly NOMA_DEV_HTTP_HOST="127.0.0.1"
readonly NOMA_DEV_HTTP_PORT="3001"
readonly NOMA_DEV_NEXT_RUNTIME="$DEV_DB_PROJECT_ROOT/.runtime/noma-dev-next"
readonly NOMA_DEV_NEXT_PROJECT="$NOMA_DEV_NEXT_RUNTIME/project-copy"

mercado_pago_test_enabled=0
case "$#" in
  0)
    ;;
  1)
    [[ "$1" == "--with-mercado-pago-test" ]] || \
      dev_db_die "uso: scripts/dev-db/serve-app.sh [--with-mercado-pago-test]"
    [[ "${NOMA_CONFIRM_MERCADO_PAGO_TEST:-}" == "noma-mercado-pago-test-v1" ]] || \
      dev_db_die "a ativacao de credenciais de teste exige confirmacao explicita"
    dev_db_load_mercado_pago_test_config
    mercado_pago_test_enabled=1
    ;;
  *)
    dev_db_die "uso: scripts/dev-db/serve-app.sh [--with-mercado-pago-test]"
    ;;
esac

mercado_pago_access_token=""
mercado_pago_webhook_secret=""
mercado_pago_credential_environment=""
mercado_pago_test_application_id=""
mercado_pago_test_seller_user_id=""
mercado_pago_test_credential_source=""
public_site_url="http://$NOMA_DEV_HTTP_HOST:$NOMA_DEV_HTTP_PORT"
if [[ "$mercado_pago_test_enabled" == "1" ]]; then
  mercado_pago_access_token="$NOMA_MP_TEST_ACCESS_TOKEN"
  mercado_pago_webhook_secret="$NOMA_MP_TEST_WEBHOOK_SECRET"
  mercado_pago_credential_environment="test"
  mercado_pago_test_application_id="$NOMA_MP_TEST_APPLICATION_ID"
  mercado_pago_test_seller_user_id="$NOMA_MP_TEST_SELLER_USER_ID"
  mercado_pago_test_credential_source="$NOMA_MP_TEST_CREDENTIAL_SOURCE"
  public_site_url="$NOMA_MP_TEST_PUBLIC_BASE_URL"
fi

if [[ -n "$(ss -ltnH "sport = :$NOMA_DEV_HTTP_PORT")" ]]; then
  dev_db_die "a porta local $NOMA_DEV_HTTP_PORT ja esta em uso"
fi

[[ -x "$DEV_DB_PROJECT_ROOT/node_modules/.bin/next" ]] || \
  dev_db_die "Next.js local ausente; nao instale nada sem autorizacao"
dev_db_require_command rsync
cd -- "$DEV_DB_PROJECT_ROOT"
umask 077

# Next.js 16 keeps a per-project development lock under .next/dev. A second
# project root gives this instance its own lock and build/runtime state without
# editing next.config.ts (which would restart the server already on port 3000).
# Turbopack needs real source files below that root, so refresh a small runtime
# copy while sharing only node_modules. Env files are deliberately absent: the
# sanitized process environment below is authoritative.
mkdir -p -- "$NOMA_DEV_NEXT_PROJECT"
chmod 700 -- "$NOMA_DEV_NEXT_RUNTIME" "$NOMA_DEV_NEXT_PROJECT"
readonly -a project_directories=(
  app components fixtures generated jobs lib prisma providers public services suppliers types
)
for entry in "${project_directories[@]}"; do
  mkdir -p -- "$NOMA_DEV_NEXT_PROJECT/$entry"
  rsync --archive --delete -- "$DEV_DB_PROJECT_ROOT/$entry/" "$NOMA_DEV_NEXT_PROJECT/$entry/"
done
readonly -a project_files=(
  next-env.d.ts next.config.ts package.json package-lock.json postcss.config.mjs proxy.ts tsconfig.json
)
for entry in "${project_files[@]}"; do
  rsync --archive -- "$DEV_DB_PROJECT_ROOT/$entry" "$NOMA_DEV_NEXT_PROJECT/$entry"
done
if [[ -L "$NOMA_DEV_NEXT_PROJECT/node_modules" ]]; then
  [[ "$(readlink -f -- "$NOMA_DEV_NEXT_PROJECT/node_modules")" == "$(readlink -f -- "$DEV_DB_PROJECT_ROOT/node_modules")" ]] || \
    dev_db_die "link inesperado para node_modules no projeto Next.js isolado"
elif [[ -e "$NOMA_DEV_NEXT_PROJECT/node_modules" ]]; then
  dev_db_die "caminho inesperado para node_modules no projeto Next.js isolado"
else
  ln -s -- "../../../node_modules" "$NOMA_DEV_NEXT_PROJECT/node_modules"
fi

# Start from an empty environment so no commercial DATABASE_URL, credentials,
# proxy settings or integration flags can leak in from the caller. Next.js will
# still read project env files, so every sensitive key used there is explicitly
# shadowed below. The isolated DATABASE_URL is constructed by common.sh only
# after the physical PostgreSQL identity has been verified.
exec env -i \
  PATH="$PATH" \
  HOME="${HOME:-}" \
  USER="${USER:-}" \
  LOGNAME="${LOGNAME:-}" \
  LANG="${LANG:-C.UTF-8}" \
  TERM="${TERM:-dumb}" \
  NOMA_DATABASE_TARGET="$NOMA_DATABASE_TARGET" \
  DATABASE_URL="$DATABASE_URL" \
  ORDER_STATUS_TOKEN_SECRET="$ORDER_STATUS_TOKEN_SECRET" \
  PGHOST="$PGHOST" \
  PGPORT="$PGPORT" \
  PGDATABASE="$PGDATABASE" \
  PGUSER="$PGUSER" \
  PGPASSWORD="$PGPASSWORD" \
  PGCONNECT_TIMEOUT="$PGCONNECT_TIMEOUT" \
  MERCADO_PAGO_ACCESS_TOKEN="$mercado_pago_access_token" \
  MERCADO_PAGO_WEBHOOK_SECRET="$mercado_pago_webhook_secret" \
  MERCADO_PAGO_CREDENTIAL_ENVIRONMENT="$mercado_pago_credential_environment" \
  MERCADO_PAGO_TEST_APPLICATION_ID="$mercado_pago_test_application_id" \
  MERCADO_PAGO_TEST_SELLER_USER_ID="$mercado_pago_test_seller_user_id" \
  MERCADO_PAGO_TEST_CREDENTIAL_SOURCE="$mercado_pago_test_credential_source" \
  BLOB_READ_WRITE_TOKEN="" \
  VERCEL_OIDC_TOKEN="" \
  SUPPLIER_CONFIG_ENCRYPTION_KEY="" \
  AUTH_SECRET="" \
  ADMIN_EMAIL="" \
  ADMIN_PASSWORD_HASH="" \
  CRON_SECRET="" \
  NEXT_PUBLIC_GA_MEASUREMENT_ID="" \
  NEXT_PUBLIC_GOOGLE_ADS_ID="" \
  NEXT_PUBLIC_GOOGLE_ADS_CONVERSION_LABEL="" \
  NEXT_PUBLIC_SITE_URL="$public_site_url" \
  CATALOG_CORS_ORIGINS="" \
  CATALOG_IMAGE_ORIGINS="" \
  CATALOG_TRUST_PROXY="false" \
  PUBLIC_MAINTENANCE_MODE="false" \
  NEXT_TELEMETRY_DISABLED="1" \
  "$DEV_DB_PROJECT_ROOT/node_modules/.bin/next" dev \
  "$NOMA_DEV_NEXT_PROJECT" \
  --hostname "$NOMA_DEV_HTTP_HOST" \
  --port "$NOMA_DEV_HTTP_PORT"
