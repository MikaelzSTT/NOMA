#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"

gateway_status="parado"
tunnel_status="parado"
if gateway_pid="$(webhook_gateway_read_pid "$WEBHOOK_GATEWAY_PID_FILE" 2>/dev/null)" \
  && kill -0 "$gateway_pid" 2>/dev/null \
  && webhook_gateway_process_contains "$gateway_pid" "$WEBHOOK_GATEWAY_SCRIPT_DIR/gateway.mjs" \
  && ss -ltnH 'sport = :3002' | awk '$4 == "127.0.0.1:3002" { found = 1 } END { exit !found }'; then
  gateway_status="ativo e restrito a 127.0.0.1:3002 -> 127.0.0.1:3001"
fi
if tunnel_pid="$(webhook_gateway_read_pid "$WEBHOOK_TUNNEL_PID_FILE" 2>/dev/null)" \
  && kill -0 "$tunnel_pid" 2>/dev/null \
  && webhook_gateway_process_contains "$tunnel_pid" "http://127.0.0.1:3002" \
  && webhook_gateway_process_contains "$tunnel_pid" "--inspect=false"; then
  tunnel_status="ativo com inspecao HTTP desabilitada"
fi

printf 'Gateway: %s.\n' "$gateway_status"
printf 'Tunel: %s.\n' "$tunnel_status"
if [[ "$tunnel_status" == ativo* && -f "$WEBHOOK_TUNNEL_URL_FILE" ]]; then
  printf 'Origem HTTPS de teste: %s\n' "$(<"$WEBHOOK_TUNNEL_URL_FILE")"
  printf 'Preview neutro: %s/mercado-pago/retorno\n' "$(<"$WEBHOOK_TUNNEL_URL_FILE")"
  printf 'Webhook de teste: %s/api/webhooks/mercado-pago\n' "$(<"$WEBHOOK_TUNNEL_URL_FILE")"
fi
