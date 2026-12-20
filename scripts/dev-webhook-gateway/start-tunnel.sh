#!/usr/bin/env bash

set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"

webhook_gateway_require_command ngrok
webhook_gateway_require_command curl
webhook_gateway_require_command node
webhook_gateway_assert_backend
webhook_gateway_assert_gateway_process
webhook_gateway_prepare_runtime

ngrok config check >/dev/null
if [[ -n "$(ss -ltnH 'sport = :4040')" ]]; then
  webhook_gateway_die "a porta local de controle 4040 ja esta em uso; recuse iniciar um segundo agente ngrok"
fi
if pid="$(webhook_gateway_read_pid "$WEBHOOK_TUNNEL_PID_FILE" 2>/dev/null)" && kill -0 "$pid" 2>/dev/null; then
  webhook_gateway_die "ja existe um processo registrado para o tunel"
fi

: > "$WEBHOOK_TUNNEL_LOG_FILE"
chmod 600 -- "$WEBHOOK_TUNNEL_LOG_FILE"
nohup ngrok http http://127.0.0.1:3002 \
  --inspect=false \
  --log=stdout \
  --log-format=json \
  --log-level=info \
  </dev/null >>"$WEBHOOK_TUNNEL_LOG_FILE" 2>&1 &
pid="$!"
printf '%s\n' "$pid" > "$WEBHOOK_TUNNEL_PID_FILE"
chmod 600 -- "$WEBHOOK_TUNNEL_PID_FILE"

cleanup_failed_start() {
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
  fi
  rm -f -- "$WEBHOOK_TUNNEL_PID_FILE" "$WEBHOOK_TUNNEL_URL_FILE"
}
trap cleanup_failed_start ERR

public_url=""
for _ in {1..100}; do
  kill -0 "$pid" 2>/dev/null || webhook_gateway_die "ngrok encerrou durante a inicializacao"
  tunnel_json="$(curl --silent --max-time 1 http://127.0.0.1:4040/api/tunnels 2>/dev/null || true)"
  if [[ -n "$tunnel_json" ]]; then
    public_url="$(node -e '
      const chunks = [];
      process.stdin.on("data", (chunk) => chunks.push(chunk));
      process.stdin.on("end", () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks));
          const tunnel = payload.tunnels?.find((item) =>
            item.public_url?.startsWith("https://")
            && item.config?.addr === "http://127.0.0.1:3002");
          if (tunnel) process.stdout.write(tunnel.public_url);
        } catch {}
      });
    ' <<<"$tunnel_json")"
  fi
  [[ -z "$public_url" ]] || break
  sleep 0.1
done

[[ "$public_url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || \
  webhook_gateway_die "ngrok nao publicou uma origem HTTPS valida para o gateway"
printf '%s\n' "$public_url" > "$WEBHOOK_TUNNEL_URL_FILE"
chmod 600 -- "$WEBHOOK_TUNNEL_URL_FILE"
webhook_gateway_assert_tunnel_process

status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$public_url/admin")"
[[ "$status" == "404" ]] || webhook_gateway_die "a verificacao HTTPS externa de rota bloqueada falhou"
status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$public_url/mercado-pago/retorno")"
[[ "$status" == "200" ]] || webhook_gateway_die "a verificacao HTTPS externa da pagina de retorno falhou"
trap - ERR
printf '%s\n' "Tunel HTTPS temporario ativo (inspecao de payload desabilitada):"
printf 'Origem publica: %s\n' "$public_url"
printf 'Preview neutro: %s/mercado-pago/retorno\n' "$public_url"
printf '%s/api/webhooks/mercado-pago\n' "$public_url"
