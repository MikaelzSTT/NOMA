#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"

stop_registered_process() {
  local label="$1"
  local pid_file="$2"
  local expected_argument="$3"
  local pid
  if ! pid="$(webhook_gateway_read_pid "$pid_file" 2>/dev/null)"; then
    printf '%s\n' "$label: sem processo registrado."
    return
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    rm -f -- "$pid_file"
    printf '%s\n' "$label: processo ja estava parado."
    return
  fi
  webhook_gateway_process_contains "$pid" "$expected_argument" || \
    webhook_gateway_die "$label: PID registrado pertence a outro processo; nada foi encerrado"
  kill "$pid"
  for _ in {1..50}; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -0 "$pid" 2>/dev/null && webhook_gateway_die "$label nao encerrou apos SIGTERM"
  rm -f -- "$pid_file"
  printf '%s\n' "$label: encerrado."
}

stop_registered_process "Tunel ngrok" "$WEBHOOK_TUNNEL_PID_FILE" "http://127.0.0.1:3002"
stop_registered_process "Gateway" "$WEBHOOK_GATEWAY_PID_FILE" "$WEBHOOK_GATEWAY_SCRIPT_DIR/gateway.mjs"
rm -f -- "$WEBHOOK_TUNNEL_URL_FILE"
printf '%s\n' "Backend 3001 e PostgreSQL 55432 nao foram alterados."
