#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"

webhook_gateway_require_command node
webhook_gateway_require_command curl
webhook_gateway_assert_backend
webhook_gateway_prepare_runtime

if [[ -n "$(ss -ltnH 'sport = :3002')" ]]; then
  webhook_gateway_die "a porta local 3002 ja esta em uso"
fi

if pid="$(webhook_gateway_read_pid "$WEBHOOK_GATEWAY_PID_FILE" 2>/dev/null)" && kill -0 "$pid" 2>/dev/null; then
  webhook_gateway_die "ja existe um processo registrado para o gateway"
fi

# Next dev compila cada página dinâmica no primeiro acesso. Aqueça somente as
# três páginas de retorno com um identificador fora do formato real, antes de
# publicar 3002, para que o timeout do gateway continue curto e fail-closed.
warmup_order="WARMUP-NOT-AN-ORDER"
for state in sucesso pendente falha; do
  status="$(curl --silent --output /dev/null --write-out '%{http_code}' \
    --max-time 120 "http://127.0.0.1:3001/br/pedido/$warmup_order/$state")"
  [[ "$status" == "404" ]] || webhook_gateway_die "a pagina local de retorno $state nao aqueceu com 404 seguro"
done

: > "$WEBHOOK_GATEWAY_LOG_FILE"
chmod 600 -- "$WEBHOOK_GATEWAY_LOG_FILE"
nohup node "$WEBHOOK_GATEWAY_SCRIPT_DIR/gateway.mjs" \
  </dev/null >>"$WEBHOOK_GATEWAY_LOG_FILE" 2>&1 &
pid="$!"
printf '%s\n' "$pid" > "$WEBHOOK_GATEWAY_PID_FILE"
chmod 600 -- "$WEBHOOK_GATEWAY_PID_FILE"

cleanup_failed_start() {
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
  fi
  rm -f -- "$WEBHOOK_GATEWAY_PID_FILE"
}
trap cleanup_failed_start ERR

for _ in {1..50}; do
  if ss -ltnH 'sport = :3002' | awk '$4 == "127.0.0.1:3002" { found = 1 } END { exit !found }'; then
    break
  fi
  kill -0 "$pid" 2>/dev/null || webhook_gateway_die "gateway encerrou durante a inicializacao"
  sleep 0.1
done

webhook_gateway_assert_gateway_process
status="$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --max-time 3 http://127.0.0.1:3002/api/webhooks/mercado-pago)"
[[ "$status" == "405" ]] || webhook_gateway_die "gateway nao rejeitou GET como esperado"
status="$(curl --silent --output /dev/null --write-out '%{http_code}' \
  --max-time 3 http://127.0.0.1:3002/mercado-pago/retorno)"
[[ "$status" == "200" ]] || webhook_gateway_die "gateway nao publicou a pagina neutra de retorno"
trap - ERR
printf '%s\n' "Gateway Mercado Pago restrito ativo em 127.0.0.1:3002 -> 127.0.0.1:3001."
