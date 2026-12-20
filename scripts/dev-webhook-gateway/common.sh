#!/usr/bin/env bash

set -Eeuo pipefail

WEBHOOK_GATEWAY_SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
WEBHOOK_GATEWAY_PROJECT_ROOT="$(cd -- "$WEBHOOK_GATEWAY_SCRIPT_DIR/../.." && pwd -P)"
WEBHOOK_GATEWAY_RUNTIME="$WEBHOOK_GATEWAY_PROJECT_ROOT/.runtime/noma-webhook-gateway"
WEBHOOK_GATEWAY_PID_FILE="$WEBHOOK_GATEWAY_RUNTIME/gateway.pid"
WEBHOOK_GATEWAY_LOG_FILE="$WEBHOOK_GATEWAY_RUNTIME/gateway.log"
WEBHOOK_TUNNEL_PID_FILE="$WEBHOOK_GATEWAY_RUNTIME/ngrok.pid"
WEBHOOK_TUNNEL_LOG_FILE="$WEBHOOK_GATEWAY_RUNTIME/ngrok.log"
WEBHOOK_TUNNEL_URL_FILE="$WEBHOOK_GATEWAY_RUNTIME/public-url"

readonly WEBHOOK_GATEWAY_SCRIPT_DIR WEBHOOK_GATEWAY_PROJECT_ROOT WEBHOOK_GATEWAY_RUNTIME
readonly WEBHOOK_GATEWAY_PID_FILE WEBHOOK_GATEWAY_LOG_FILE
readonly WEBHOOK_TUNNEL_PID_FILE WEBHOOK_TUNNEL_LOG_FILE WEBHOOK_TUNNEL_URL_FILE

webhook_gateway_die() {
  printf 'Erro: %s\n' "$*" >&2
  exit 1
}

webhook_gateway_require_command() {
  command -v "$1" >/dev/null 2>&1 || webhook_gateway_die "comando obrigatorio ausente: $1"
}

webhook_gateway_prepare_runtime() {
  umask 077
  mkdir -p -- "$WEBHOOK_GATEWAY_RUNTIME"
  chmod 700 -- "$WEBHOOK_GATEWAY_RUNTIME"
}

webhook_gateway_read_pid() {
  local file="$1"
  [[ -f "$file" && ! -L "$file" ]] || return 1
  local pid
  pid="$(<"$file")"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  printf '%s' "$pid"
}

webhook_gateway_process_contains() {
  local pid="$1"
  local expected="$2"
  [[ -r "/proc/$pid/cmdline" ]] || return 1
  tr '\0' '\n' < "/proc/$pid/cmdline" | grep -Fqx -- "$expected"
}

webhook_gateway_assert_backend() {
  webhook_gateway_require_command ss
  local listener pid
  listener="$(ss -ltnpH 'sport = :3001')"
  [[ -n "$listener" ]] || webhook_gateway_die "backend isolado ausente em 127.0.0.1:3001"
  [[ "$(wc -l <<<"$listener")" == "1" ]] || webhook_gateway_die "mais de um listener encontrado na porta 3001"
  awk '$4 == "127.0.0.1:3001" { found = 1 } END { exit !found }' <<<"$listener" || \
    webhook_gateway_die "a porta 3001 nao esta vinculada exclusivamente a 127.0.0.1"
  [[ "$listener" =~ pid=([0-9]+) ]] || webhook_gateway_die "nao foi possivel identificar o processo da porta 3001"
  pid="${BASH_REMATCH[1]}"
  [[ -r "/proc/$pid/environ" ]] || webhook_gateway_die "nao foi possivel validar o ambiente do backend 3001"
  tr '\0' '\n' < "/proc/$pid/environ" | grep -Fqx 'NOMA_DATABASE_TARGET=noma-isolated-development-v1' || \
    webhook_gateway_die "o processo da porta 3001 nao possui o marcador do ambiente isolado"
  tr '\0' '\n' < "/proc/$pid/environ" | grep -Fqx 'PGHOST=127.0.0.1' || \
    webhook_gateway_die "o processo da porta 3001 nao aponta para o host isolado"
  tr '\0' '\n' < "/proc/$pid/environ" | grep -Fqx 'PGPORT=55432' || \
    webhook_gateway_die "o processo da porta 3001 nao aponta para a porta isolada"
  tr '\0' '\n' < "/proc/$pid/environ" | grep -Fqx 'PGDATABASE=noma_commercial_dev' || \
    webhook_gateway_die "o processo da porta 3001 nao aponta para o banco isolado"
}

webhook_gateway_assert_gateway_process() {
  local pid
  pid="$(webhook_gateway_read_pid "$WEBHOOK_GATEWAY_PID_FILE")" || \
    webhook_gateway_die "gateway nao iniciado por estes scripts"
  kill -0 "$pid" 2>/dev/null || webhook_gateway_die "processo registrado do gateway nao esta ativo"
  webhook_gateway_process_contains "$pid" "$WEBHOOK_GATEWAY_SCRIPT_DIR/gateway.mjs" || \
    webhook_gateway_die "PID do gateway pertence a outro processo"
  ss -ltnH 'sport = :3002' | awk '$4 == "127.0.0.1:3002" { found = 1 } END { exit !found }' || \
    webhook_gateway_die "gateway nao esta restrito a 127.0.0.1:3002"
}

webhook_gateway_assert_tunnel_process() {
  local pid
  pid="$(webhook_gateway_read_pid "$WEBHOOK_TUNNEL_PID_FILE")" || \
    webhook_gateway_die "tunel nao iniciado por estes scripts"
  kill -0 "$pid" 2>/dev/null || webhook_gateway_die "processo registrado do tunel nao esta ativo"
  webhook_gateway_process_contains "$pid" "http://127.0.0.1:3002" || \
    webhook_gateway_die "PID do tunel aponta para outro destino"
  webhook_gateway_process_contains "$pid" "--inspect=false" || \
    webhook_gateway_die "tunel ativo sem a desativacao de inspecao HTTP"
}
