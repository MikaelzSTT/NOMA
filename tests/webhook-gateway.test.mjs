import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { after, before, test } from "node:test";
import { createWebhookGateway } from "../scripts/dev-webhook-gateway/gateway.mjs";

const ORDER_NUMBER = `BR${"A".repeat(16)}`;
const STATUS_TOKEN = `noma_ord_${"A".repeat(43)}`;
const COOKIE_NAME = `noma_order_status_${createHash("sha256")
  .update(ORDER_NUMBER)
  .digest("hex")
  .slice(0, 24)}`;
const CHECKOUT_URL = "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=test";

let upstream;
let gateway;
let upstreamPort;
let gatewayPort;
let forwardedRequests = [];

before(async () => {
  upstream = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      forwardedRequests.push({
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });

      if (request.url === `/api/orders/${ORDER_NUMBER}/status`) {
        if (request.headers.authorization !== `Bearer ${STATUS_TOKEN}`) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end('{"error":"order_not_found"}');
          return;
        }
        response.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "private=value",
        });
        response.end(`{"orderNumber":"${ORDER_NUMBER}","status":"pending"}`);
        return;
      }

      if (request.url?.startsWith(`/br/pedido/${ORDER_NUMBER}/`)) {
        response.writeHead(200, {
          "content-security-policy": "default-src 'self'",
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "private=value",
        });
        response.end("<!doctype html><title>Pedido autenticado</title>");
        return;
      }

      if (request.url?.startsWith("/mercado-pago/retorno")) {
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "private=value",
        });
        response.end('<!doctype html><a href="nomapp://pedido/retorno">Voltar ao aplicativo</a><p>Nenhum pagamento é confirmado pelo navegador.</p>');
        return;
      }

      if (request.url?.startsWith("/_next/static/")) {
        response.writeHead(200, { "content-type": "application/javascript" });
        response.end("export{};");
        return;
      }

      response.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "private=value",
      });
      response.end('{"received":true}');
    });
  });
  await listen(upstream);
  upstreamPort = upstream.address().port;

  gateway = createWebhookGateway({ upstreamPort, rateLimitPerMinute: 100 });
  await listen(gateway);
  gatewayPort = gateway.address().port;
});

after(async () => {
  await Promise.all([close(gateway), close(upstream)]);
});

test("encaminha somente o POST exato do Webhook e preserva a assinatura", async () => {
  forwardedRequests = [];
  const response = await fetch(
    gatewayUrl("/api/webhooks/mercado-pago?data.id=123&type=payment"),
    {
      method: "POST",
      headers: {
        authorization: "Bearer must-not-pass",
        cookie: "must-not-pass=true",
        "content-type": "application/json",
        "x-request-id": "request-1",
        "x-signature": "ts=1,v1=abc",
      },
      body: '{"type":"payment","data":{"id":"123"}}',
    },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(forwardedRequests.length, 1);
  assert.equal(forwardedRequests[0].url, "/api/webhooks/mercado-pago?data.id=123&type=payment");
  assert.equal(forwardedRequests[0].headers["x-request-id"], "request-1");
  assert.equal(forwardedRequests[0].headers["x-signature"], "ts=1,v1=abc");
  assert.equal(forwardedRequests[0].headers.authorization, undefined);
  assert.equal(forwardedRequests[0].headers.cookie, undefined);
});

test("retorno legado sem cookie preserva só o ID até reconciliar e limpa a URL visível", async () => {
  forwardedRequests = [];
  const response = await fetch(
    gatewayUrl(`/br/pedido/${ORDER_NUMBER}/sucesso?payment_id=123&external_reference=private`),
    { redirect: "manual" },
  );

  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/mercado-pago/retorno?payment_id=123");
  assert.equal(forwardedRequests.length, 0);

  const reconciliation = await fetch(gatewayUrl(response.headers.get("location")), { redirect: "manual" });
  assert.equal(reconciliation.status, 303);
  assert.equal(reconciliation.headers.get("location"), "/mercado-pago/retorno");
  assert.equal(forwardedRequests.length, 1);
  assert.equal(forwardedRequests[0].url, "/mercado-pago/retorno?payment_id=123");
  assert.equal(forwardedRequests[0].headers.cookie, undefined);
  assert.equal(forwardedRequests[0].headers.authorization, undefined);
  assert.equal(forwardedRequests[0].headers["x-noma-return-gateway"], "1");
  assert.doesNotMatch(JSON.stringify(forwardedRequests[0]), /external_reference|private/);

  const landing = await fetch(gatewayUrl(reconciliation.headers.get("location")));
  assert.equal(landing.status, 200);
  assert.equal(landing.headers.get("cache-control"), "private, no-store");
  assert.equal(landing.headers.get("set-cookie"), null);
  assert.match(landing.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  const html = await landing.text();
  assert.doesNotMatch(html, new RegExp(ORDER_NUMBER));
  assert.doesNotMatch(html, /payment_id|status_access_token/);
  assert.match(html, /href="nomapp:\/\/pedido\/retorno"/);
  assert.equal(forwardedRequests.length, 2);
  assert.equal(forwardedRequests[1].url, "/mercado-pago/retorno");
});

test("preview neutro não envia IDs e rejeita redirect arbitrário", async () => {
  forwardedRequests = [];
  const preview = await fetch(gatewayUrl("/mercado-pago/retorno"));
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("cache-control"), "private, no-store");
  assert.equal(preview.headers.get("set-cookie"), null);
  assert.equal(forwardedRequests.length, 1);
  assert.equal(forwardedRequests[0].url, "/mercado-pago/retorno");
  assert.match(await preview.text(), /Nenhum pagamento é confirmado pelo navegador/);

  forwardedRequests = [];
  const malicious = await fetch(
    gatewayUrl("/mercado-pago/retorno?redirect=https%3A%2F%2Fevil.test&status=approved&payment_id=not-an-id"),
    { redirect: "manual" },
  );
  assert.equal(malicious.status, 303);
  assert.equal(malicious.headers.get("location"), "/mercado-pago/retorno");
  assert.equal(forwardedRequests.length, 0);
  assert.doesNotMatch(malicious.headers.get("location") ?? "", /evil|approved|payment/);
});

test("retorno com cookie preserva somente payment_id permitido e remove dados privados", async () => {
  forwardedRequests = [];
  const sanitized = await fetch(
    gatewayUrl(`/br/pedido/${ORDER_NUMBER}/pendente?payment_id=123&status=approved&external_reference=private&status_access_token=must-not-pass`),
    {
      redirect: "manual",
      headers: {
        authorization: "Bearer must-not-pass",
        cookie: `unrelated=private; ${COOKIE_NAME}=${STATUS_TOKEN}; another=private`,
      },
    },
  );

  assert.equal(sanitized.status, 303);
  assert.equal(sanitized.headers.get("location"), `/br/pedido/${ORDER_NUMBER}/pendente?payment_id=123`);
  assert.equal(forwardedRequests.length, 0);

  const response = await fetch(
    gatewayUrl(sanitized.headers.get("location")),
    { headers: { cookie: `${COOKIE_NAME}=${STATUS_TOKEN}` } },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("vary"), "Cookie");
  assert.match(response.headers.get("content-security-policy") ?? "", /connect-src 'self'/);
  assert.doesNotMatch(response.headers.get("content-security-policy") ?? "", /google|https:/);
  assert.match(await response.text(), /Pedido autenticado/);
  assert.equal(forwardedRequests.length, 1);
  assert.equal(forwardedRequests[0].url, `/br/pedido/${ORDER_NUMBER}/pendente?payment_id=123`);
  assert.equal(forwardedRequests[0].headers.cookie, `${COOKIE_NAME}=${STATUS_TOKEN}`);
  assert.equal(forwardedRequests[0].headers.authorization, undefined);
  assert.equal(forwardedRequests[0].headers["x-noma-return-gateway"], "1");
  assert.doesNotMatch(JSON.stringify(forwardedRequests[0]), /must-not-pass|external_reference|status=approved/);
});

test("retorno HTTPS aceita collection_id isolado e descarta IDs ambiguos", async () => {
  forwardedRequests = [];
  const allowed = await fetch(
    gatewayUrl(`/br/pedido/${ORDER_NUMBER}/sucesso?collection_id=456`),
    { headers: { cookie: `${COOKIE_NAME}=${STATUS_TOKEN}` } },
  );
  assert.equal(allowed.status, 200);
  assert.equal(forwardedRequests[0].url, `/br/pedido/${ORDER_NUMBER}/sucesso?collection_id=456`);

  forwardedRequests = [];
  const ambiguous = await fetch(
    gatewayUrl(`/br/pedido/${ORDER_NUMBER}/sucesso?payment_id=123&collection_id=456`),
    { redirect: "manual", headers: { cookie: `${COOKIE_NAME}=${STATUS_TOKEN}` } },
  );
  assert.equal(ambiguous.status, 303);
  assert.equal(ambiguous.headers.get("location"), `/br/pedido/${ORDER_NUMBER}/sucesso`);
  assert.equal(forwardedRequests.length, 0);
});

test("consulta móvel exige Bearer token e nunca encaminha cookie", async () => {
  forwardedRequests = [];
  const denied = await fetch(gatewayUrl(`/api/orders/${ORDER_NUMBER}/status`));
  assert.equal(denied.status, 404);
  assert.equal(forwardedRequests.length, 0);

  const response = await fetch(gatewayUrl(`/api/orders/${ORDER_NUMBER}/status`), {
    headers: {
      authorization: `Bearer ${STATUS_TOKEN}`,
      cookie: "must-not-pass=true",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("vary"), "Authorization");
  assert.deepEqual(await response.json(), { orderNumber: ORDER_NUMBER, status: "pending" });
  assert.equal(forwardedRequests[0].headers.authorization, `Bearer ${STATUS_TOKEN}`);
  assert.equal(forwardedRequests[0].headers.cookie, undefined);
});

test("ponte valida o token no MG, cria cookie host-only e redireciona somente ao Mercado Pago", async () => {
  forwardedRequests = [];
  const form = new URLSearchParams({
    status_access_token: STATUS_TOKEN,
    redirect_url: CHECKOUT_URL,
  });
  const response = await fetch(
    gatewayUrl(`/api/orders/${ORDER_NUMBER}/return-session`),
    {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    },
  );

  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), CHECKOUT_URL);
  const cookie = response.headers.get("set-cookie") ?? "";
  assert.match(cookie, new RegExp(`^${COOKIE_NAME}=${STATUS_TOKEN};`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, new RegExp(`Path=/br/pedido/${ORDER_NUMBER}`));
  assert.doesNotMatch(cookie, /Domain=/);
  assert.equal(forwardedRequests.length, 1);
  assert.equal(forwardedRequests[0].url, `/api/orders/${ORDER_NUMBER}/status`);
  assert.equal(forwardedRequests[0].headers.authorization, `Bearer ${STATUS_TOKEN}`);
  assert.equal(forwardedRequests[0].body, "");
});

test("ponte recusa open redirect e campos extras antes do upstream", async () => {
  for (const form of [
    new URLSearchParams({ status_access_token: STATUS_TOKEN, redirect_url: "https://mercadopago.com.br.evil.test/checkout" }),
    new URLSearchParams({ status_access_token: STATUS_TOKEN, redirect_url: CHECKOUT_URL, extra: "private" }),
  ]) {
    forwardedRequests = [];
    const response = await fetch(gatewayUrl(`/api/orders/${ORDER_NUMBER}/return-session`), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    assert.equal(response.status, 400);
    assert.equal(forwardedRequests.length, 0);
  }
});

test("ativos estáticos não recebem cookies nem Authorization", async () => {
  forwardedRequests = [];
  const response = await fetch(gatewayUrl("/_next/static/chunks/app/test.js?private=query"), {
    headers: { authorization: "private", cookie: "private=true" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(forwardedRequests[0].url, "/_next/static/chunks/app/test.js");
  assert.equal(forwardedRequests[0].headers.authorization, undefined);
  assert.equal(forwardedRequests[0].headers.cookie, undefined);

  forwardedRequests = [];
  const encoded = await fetch(gatewayUrl("/_next/static/chunks/%5Bturbopack%5D_node_modules_%40swc.js"));
  assert.equal(encoded.status, 200);
  assert.equal(forwardedRequests[0].url, "/_next/static/chunks/%5Bturbopack%5D_node_modules_%40swc.js");
});

test("bloqueia rotas comerciais, administrativas e formatos de pedido inesperados", async () => {
  forwardedRequests = [];
  for (const path of [
    "/",
    "/api/checkout/mercado-pago",
    "/api/web/checkout/mercado-pago",
    "/api/mobile/checkout/mercado-pago",
    "/api/shipping/quote",
    "/api/catalog/products",
    "/admin",
    "/br/pedido/BRORDER0001/sucesso",
    `/api/orders/${ORDER_NUMBER}/google-ads-conversion`,
  ]) {
    const response = await fetch(gatewayUrl(path));
    assert.equal(response.status, 404, path);
  }
  assert.equal(forwardedRequests.length, 0);
});

test("rejeita métodos diferentes dos estritamente permitidos", async () => {
  const webhook = await fetch(gatewayUrl("/api/webhooks/mercado-pago"));
  assert.equal(webhook.status, 405);
  assert.equal(webhook.headers.get("allow"), "POST");

  const returnPage = await fetch(gatewayUrl(`/br/pedido/${ORDER_NUMBER}/falha`), { method: "POST" });
  assert.equal(returnPage.status, 405);
  assert.equal(returnPage.headers.get("allow"), "GET");

  const genericReturn = await fetch(gatewayUrl("/mercado-pago/retorno"), { method: "POST" });
  assert.equal(genericReturn.status, 405);
  assert.equal(genericReturn.headers.get("allow"), "GET");
});

test("falha fechada e sem cache quando o upstream está indisponível", async () => {
  const unavailableUpstream = http.createServer();
  await listen(unavailableUpstream);
  const unavailablePort = unavailableUpstream.address().port;
  await close(unavailableUpstream);

  const isolatedGateway = createWebhookGateway({ upstreamPort: unavailablePort });
  await listen(isolatedGateway);
  const isolatedPort = isolatedGateway.address().port;
  try {
    const response = await fetch(`http://127.0.0.1:${isolatedPort}/mercado-pago/retorno`);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response.json(), {
      received: false,
      reason: "upstream_unavailable",
    });
  } finally {
    await close(isolatedGateway);
  }
});

test("rejeita payload de Webhook acima de 64 KiB", async () => {
  forwardedRequests = [];
  const response = await fetch(gatewayUrl("/api/webhooks/mercado-pago"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ value: "x".repeat(65 * 1024) }),
  });
  assert.equal(response.status, 413);
  assert.equal(forwardedRequests.length, 0);
});

test("limita abuso por classe sem consumir a cota do Webhook", async () => {
  const limitedGateway = createWebhookGateway({
    upstreamPort,
    rateLimits: { blocked: 1, webhook: 1 },
  });
  await listen(limitedGateway);
  const limitedPort = limitedGateway.address().port;
  try {
    const first = await fetch(`http://127.0.0.1:${limitedPort}/blocked`);
    const second = await fetch(`http://127.0.0.1:${limitedPort}/blocked`);
    const webhook = await fetch(`http://127.0.0.1:${limitedPort}/api/webhooks/mercado-pago`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(first.status, 404);
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("retry-after"), "60");
    assert.equal(webhook.status, 200);
  } finally {
    await close(limitedGateway);
  }
});

function gatewayUrl(path) {
  return `http://127.0.0.1:${gatewayPort}${path}`;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}
