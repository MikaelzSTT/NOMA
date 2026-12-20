#!/usr/bin/env bash

set -Eeuo pipefail

DEV_DB_SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
DEV_DB_PROJECT_ROOT="$(cd -- "$DEV_DB_SCRIPT_DIR/../.." && pwd -P)"
DEV_DB_CONFIG="$DEV_DB_PROJECT_ROOT/config/dev-db.local"
DEV_MP_TEST_CONFIG="$DEV_DB_PROJECT_ROOT/config/mercado-pago-test.local"

dev_db_die() {
  printf 'Erro: %s\n' "$*" >&2
  exit 1
}

dev_db_require_command() {
  command -v "$1" >/dev/null 2>&1 || dev_db_die "comando obrigatorio ausente: $1"
}

dev_db_load_config() {
  [[ -f "$DEV_DB_CONFIG" ]] || dev_db_die \
    "configuracao ausente. Copie config/dev-db.example para config/dev-db.local somente apos autorizacao."

  declare -A seen=()
  local raw line key value
  while IFS= read -r raw || [[ -n "$raw" ]]; do
    line="${raw%$'\r'}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=([^[:space:]]+)$ ]] || \
      dev_db_die "linha invalida em config/dev-db.local"
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    case "$key" in
      NOMA_DEV_DB_MARKER|NOMA_DEV_DB_HOST|NOMA_DEV_DB_PORT|NOMA_DEV_DB_NAME|NOMA_DEV_DB_USER|NOMA_DEV_DB_PASSWORD|NOMA_DEV_ORDER_STATUS_TOKEN_SECRET|NOMA_DEV_DB_DATA_DIR|NOMA_DEV_DB_SOCKET_DIR)
        ;;
      *)
        dev_db_die "chave nao permitida em config/dev-db.local: $key"
        ;;
    esac
    [[ -z "${seen[$key]:-}" ]] || dev_db_die "chave duplicada em config/dev-db.local: $key"
    seen[$key]=1
    printf -v "$key" '%s' "$value"
    export "$key"
  done < "$DEV_DB_CONFIG"

  local required=(
    NOMA_DEV_DB_MARKER NOMA_DEV_DB_HOST NOMA_DEV_DB_PORT NOMA_DEV_DB_NAME
    NOMA_DEV_DB_USER NOMA_DEV_DB_PASSWORD NOMA_DEV_ORDER_STATUS_TOKEN_SECRET
    NOMA_DEV_DB_DATA_DIR NOMA_DEV_DB_SOCKET_DIR
  )
  for key in "${required[@]}"; do
    [[ -n "${!key:-}" ]] || dev_db_die "chave obrigatoria ausente em config/dev-db.local: $key"
  done

  [[ "$NOMA_DEV_DB_MARKER" == "noma-isolated-development-v1" ]] || dev_db_die "marcador de ambiente invalido"
  [[ "$NOMA_DEV_DB_HOST" == "127.0.0.1" ]] || dev_db_die "host deve ser exatamente 127.0.0.1"
  [[ "$NOMA_DEV_DB_PORT" == "55432" ]] || dev_db_die "porta deve ser exatamente 55432"
  [[ "$NOMA_DEV_DB_NAME" == "noma_commercial_dev" ]] || dev_db_die "nome do banco isolado invalido"
  [[ "$NOMA_DEV_DB_USER" == "noma_dev" ]] || dev_db_die "usuario do banco isolado invalido"
  [[ "$NOMA_DEV_DB_DATA_DIR" == ".runtime/noma-dev-db/postgres-14" ]] || dev_db_die "diretorio de dados invalido"
  [[ "$NOMA_DEV_DB_SOCKET_DIR" == ".runtime/noma-dev-db/socket" ]] || dev_db_die "diretorio de socket invalido"
  [[ "$NOMA_DEV_DB_PASSWORD" =~ ^[A-Za-z0-9_-]{32,128}$ ]] || dev_db_die "senha local deve ter 32 a 128 caracteres URL-safe"
  [[ "$NOMA_DEV_DB_PASSWORD" != replace-* ]] || dev_db_die "substitua a senha de exemplo"
  [[ "$NOMA_DEV_ORDER_STATUS_TOKEN_SECRET" =~ ^[A-Fa-f0-9]{64}$ ]] || \
    dev_db_die "ORDER_STATUS_TOKEN_SECRET local deve conter exatamente 64 caracteres hexadecimais"

  DEV_DB_DATA_PATH="$DEV_DB_PROJECT_ROOT/$NOMA_DEV_DB_DATA_DIR"
  DEV_DB_SOCKET_PATH="$DEV_DB_PROJECT_ROOT/$NOMA_DEV_DB_SOCKET_DIR"
  DEV_DB_RUNTIME_PATH="$DEV_DB_PROJECT_ROOT/.runtime/noma-dev-db"
  DEV_DB_LOG_PATH="$DEV_DB_RUNTIME_PATH/postgres.log"

  export DEV_DB_DATA_PATH DEV_DB_SOCKET_PATH DEV_DB_RUNTIME_PATH DEV_DB_LOG_PATH
  export NOMA_DATABASE_TARGET="$NOMA_DEV_DB_MARKER"
  export PGHOST="$NOMA_DEV_DB_HOST"
  export PGPORT="$NOMA_DEV_DB_PORT"
  export PGDATABASE="$NOMA_DEV_DB_NAME"
  export PGUSER="$NOMA_DEV_DB_USER"
  export PGPASSWORD="$NOMA_DEV_DB_PASSWORD"
  export PGCONNECT_TIMEOUT=3
  export DATABASE_URL="postgresql://$NOMA_DEV_DB_USER:$NOMA_DEV_DB_PASSWORD@$NOMA_DEV_DB_HOST:$NOMA_DEV_DB_PORT/$NOMA_DEV_DB_NAME?schema=public"
  export ORDER_STATUS_TOKEN_SECRET="$NOMA_DEV_ORDER_STATUS_TOKEN_SECRET"

  # Empty process variables take precedence over .env files in Next.js. This
  # keeps the isolated workflow incapable of using real commerce credentials.
  export MERCADO_PAGO_ACCESS_TOKEN=""
  export MERCADO_PAGO_WEBHOOK_SECRET=""
  export BLOB_READ_WRITE_TOKEN=""
  export VERCEL_OIDC_TOKEN=""
  export SUPPLIER_CONFIG_ENCRYPTION_KEY=""

  dev_db_require_command pg_config
  DEV_DB_PG_BINDIR="$(pg_config --bindir)"
  [[ "$DEV_DB_PG_BINDIR" == /* ]] || dev_db_die "pg_config retornou um caminho invalido"
  export DEV_DB_PG_BINDIR
}

dev_db_load_mercado_pago_test_config() {
  [[ -f "$DEV_MP_TEST_CONFIG" ]] || dev_db_die \
    "credenciais de teste ausentes. Prepare config/mercado-pago-test.local; o Mercado Pago continua desabilitado"
  [[ ! -L "$DEV_MP_TEST_CONFIG" ]] || dev_db_die \
    "config/mercado-pago-test.local nao pode ser um link simbolico"
  local permissions
  permissions="$(stat -c '%a' -- "$DEV_MP_TEST_CONFIG")"
  [[ "$permissions" == "600" ]] || dev_db_die \
    "config/mercado-pago-test.local deve ter permissao 600"

  declare -A seen=()
  local raw line key value
  while IFS= read -r raw || [[ -n "$raw" ]]; do
    line="${raw%$'\r'}"
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=([^[:space:]]+)$ ]] || \
      dev_db_die "linha invalida em config/mercado-pago-test.local"
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    case "$key" in
      NOMA_MP_TEST_MARKER|NOMA_MP_TEST_CREDENTIAL_SOURCE|NOMA_MP_TEST_APPLICATION_ID|NOMA_MP_TEST_SELLER_USER_ID|NOMA_MP_TEST_ACCESS_TOKEN|NOMA_MP_TEST_WEBHOOK_SECRET|NOMA_MP_TEST_PUBLIC_BASE_URL)
        ;;
      *)
        dev_db_die "chave nao permitida em config/mercado-pago-test.local: $key"
        ;;
    esac
    [[ -z "${seen[$key]:-}" ]] || \
      dev_db_die "chave duplicada em config/mercado-pago-test.local: $key"
    seen[$key]=1
    printf -v "$key" '%s' "$value"
    export "$key"
  done < "$DEV_MP_TEST_CONFIG"

  local required=(
    NOMA_MP_TEST_MARKER NOMA_MP_TEST_CREDENTIAL_SOURCE
    NOMA_MP_TEST_APPLICATION_ID NOMA_MP_TEST_SELLER_USER_ID
    NOMA_MP_TEST_ACCESS_TOKEN NOMA_MP_TEST_WEBHOOK_SECRET
    NOMA_MP_TEST_PUBLIC_BASE_URL
  )
  for key in "${required[@]}"; do
    [[ -n "${!key:-}" ]] || \
      dev_db_die "chave obrigatoria ausente em config/mercado-pago-test.local: $key"
  done

  [[ "$NOMA_MP_TEST_MARKER" == "noma-mercado-pago-test-v1" ]] || \
    dev_db_die "marcador do Mercado Pago de teste invalido"
  [[ "$NOMA_MP_TEST_CREDENTIAL_SOURCE" == "developers-test-credentials-tab" ]] || \
    dev_db_die "a origem das credenciais de teste nao foi confirmada"
  [[ "$NOMA_MP_TEST_APPLICATION_ID" =~ ^[0-9]{5,32}$ ]] || \
    dev_db_die "Application ID de teste invalido"
  [[ "$NOMA_MP_TEST_SELLER_USER_ID" =~ ^[0-9]{5,32}$ ]] || \
    dev_db_die "User ID do vendedor de teste invalido"
  [[ "$NOMA_MP_TEST_ACCESS_TOKEN" =~ ^APP_USR-[A-Za-z0-9._-]{20,500}$ ]] || \
    dev_db_die "formato do Access Token de teste invalido"
  [[ "$NOMA_MP_TEST_WEBHOOK_SECRET" =~ ^[A-Za-z0-9._-]{16,512}$ ]] || \
    dev_db_die "formato do segredo de Webhook de teste invalido"
  [[ "$NOMA_MP_TEST_PUBLIC_BASE_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$ ]] || \
    dev_db_die "a URL publica de teste deve ser uma origem HTTPS sem caminho, credenciais, query ou fragmento"
  [[ "$NOMA_MP_TEST_PUBLIC_BASE_URL" != *localhost* \
    && "$NOMA_MP_TEST_PUBLIC_BASE_URL" != *127.0.0.1* \
    && "$NOMA_MP_TEST_PUBLIC_BASE_URL" != *.invalid* ]] || \
    dev_db_die "a URL publica de teste nao pode ser local nem placeholder"
}

dev_db_require_server_binary() {
  [[ -x "$DEV_DB_PG_BINDIR/$1" ]] || dev_db_die "binario PostgreSQL ausente: $DEV_DB_PG_BINDIR/$1"
}

dev_db_require_initialized() {
  [[ -f "$DEV_DB_DATA_PATH/PG_VERSION" ]] || dev_db_die "cluster isolado ainda nao foi inicializado"
  [[ "$(<"$DEV_DB_DATA_PATH/PG_VERSION")" == "14" ]] || dev_db_die "versao inesperada do cluster isolado"
}

dev_db_assert_port_free() {
  dev_db_require_command ss
  if [[ -n "$(ss -ltnH "sport = :$NOMA_DEV_DB_PORT")" ]]; then
    dev_db_die "a porta local $NOMA_DEV_DB_PORT ja esta em uso"
  fi
}

dev_db_assert_cluster_database() {
  local database_name="$1"
  dev_db_require_command psql
  dev_db_require_server_binary pg_controldata
  local control_identifier identity expected
  control_identifier="$(LC_ALL=C "$DEV_DB_PG_BINDIR/pg_controldata" "$DEV_DB_DATA_PATH" \
    | sed -n 's/^Database system identifier:[[:space:]]*//p')"
  [[ "$control_identifier" =~ ^[0-9]+$ ]] || dev_db_die "nao foi possivel ler o identificador fisico do cluster isolado"

  expected="noma-commercial-dev|$database_name|$NOMA_DEV_DB_PORT|$NOMA_DEV_DB_HOST|$DEV_DB_DATA_PATH|$control_identifier"
  identity="$(psql -X --no-password --tuples-only --no-align --set=ON_ERROR_STOP=1 \
    --host="$NOMA_DEV_DB_HOST" \
    --port="$NOMA_DEV_DB_PORT" \
    --username="$NOMA_DEV_DB_USER" \
    --dbname="$database_name" \
    --command="SELECT current_setting('cluster_name') || '|' || current_database() || '|' || inet_server_port() || '|' || host(inet_server_addr()) || '|' || current_setting('data_directory') || '|' || system_identifier FROM pg_control_system();" \
    2>/dev/null)" || dev_db_die "nao foi possivel autenticar no cluster isolado"
  [[ "$identity" == "$expected" ]] || dev_db_die "a identidade do PostgreSQL local nao corresponde ao ambiente isolado"
}

dev_db_assert_isolated_cluster() {
  dev_db_assert_cluster_database "$NOMA_DEV_DB_NAME"
}
