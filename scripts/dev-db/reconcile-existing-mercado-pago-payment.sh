#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"

[[ "$#" == "1" && ("$1" == "--check" || "$1" == "--apply") ]] || \
  dev_db_die "uso: scripts/dev-db/reconcile-existing-mercado-pago-payment.sh --check|--apply"

dev_db_load_config
dev_db_require_initialized
dev_db_assert_isolated_cluster
dev_db_load_mercado_pago_test_config

if [[ "$1" == "--apply" ]]; then
  readonly expected_confirmation="reconcile-existing:BR20E0524B0E64E42A:184539127540"
  [[ "${NOMA_CONFIRM_PAYMENT_RECONCILIATION:-}" == "$expected_confirmation" ]] || \
    dev_db_die "confirmacao explicita ausente; nenhuma atualizacao foi executada"
fi

cd -- "$DEV_DB_PROJECT_ROOT"
exec env -i \
  PATH="$PATH" \
  HOME="${HOME:-}" \
  USER="${USER:-}" \
  LOGNAME="${LOGNAME:-}" \
  LANG="${LANG:-C.UTF-8}" \
  NODE_OPTIONS="--conditions=react-server" \
  NOMA_DATABASE_TARGET="$NOMA_DATABASE_TARGET" \
  DATABASE_URL="$DATABASE_URL" \
  ORDER_STATUS_TOKEN_SECRET="$ORDER_STATUS_TOKEN_SECRET" \
  MERCADO_PAGO_ACCESS_TOKEN="$NOMA_MP_TEST_ACCESS_TOKEN" \
  MERCADO_PAGO_WEBHOOK_SECRET="$NOMA_MP_TEST_WEBHOOK_SECRET" \
  MERCADO_PAGO_CREDENTIAL_ENVIRONMENT="test" \
  MERCADO_PAGO_TEST_APPLICATION_ID="$NOMA_MP_TEST_APPLICATION_ID" \
  MERCADO_PAGO_TEST_SELLER_USER_ID="$NOMA_MP_TEST_SELLER_USER_ID" \
  MERCADO_PAGO_TEST_CREDENTIAL_SOURCE="$NOMA_MP_TEST_CREDENTIAL_SOURCE" \
  NEXT_PUBLIC_SITE_URL="$NOMA_MP_TEST_PUBLIC_BASE_URL" \
  NOMA_CONFIRM_PAYMENT_RECONCILIATION="${NOMA_CONFIRM_PAYMENT_RECONCILIATION:-}" \
  "$DEV_DB_PROJECT_ROOT/node_modules/.bin/tsx" \
  "$DEV_DB_PROJECT_ROOT/scripts/dev-db/reconcile-existing-mercado-pago-payment.ts" "$1"
