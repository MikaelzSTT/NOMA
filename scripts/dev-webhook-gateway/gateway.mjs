#!/usr/bin/env node

import { createHash } from "node:crypto";
import http from "node:http";
import { pathToFileURL } from "node:url";

const GATEWAY_HOST = "127.0.0.1";
const GATEWAY_PORT = 3002;
const UPSTREAM_HOST = "127.0.0.1";
const UPSTREAM_PORT = 3001;
const WEBHOOK_PATH = "/api/webhooks/mercado-pago";
const GENERIC_RETURN_PATH = "/mercado-pago/retorno";
const ORDER_NUMBER_PATTERN = "BR[0-9A-F]{16}";
const ORDER_RETURN_PATTERN = new RegExp(`^/br/pedido/(${ORDER_NUMBER_PATTERN})/(sucesso|pendente|falha)$`);
const ORDER_STATUS_PATTERN = new RegExp(`^/api/orders/(${ORDER_NUMBER_PATTERN})/status$`);
const RETURN_SESSION_PATTERN = new RegExp(`^/api/orders/(${ORDER_NUMBER_PATTERN})/return-session$`);
const STATIC_PATH_PATTERN = /^\/_next\/static\/[A-Za-z0-9._@()[\]/-]+$/;
const STATUS_TOKEN_PATTERN = /^noma_ord_[A-Za-z0-9_-]{43}$/;
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const MAX_RETURN_SESSION_BODY_BYTES = 4 * 1024;
const MAX_UPSTREAM_RESPONSE_BYTES = 1024 * 1024;
const MAX_TARGET_BYTES = 2 * 1024;
const MAX_CONCURRENT_REQUESTS = 12;
const RATE_LIMITS_PER_MINUTE = {
  blocked: 120,
  returnPage: 60,
  returnSession: 20,
  staticAsset: 300,
  status: 60,
  webhook: 30,
};
const RETURN_PAGE_SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};
const MOBILE_RETURN_SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

export function createWebhookGateway(options = {}) {
  const upstreamPort = options.upstreamPort ?? UPSTREAM_PORT;
  const rateLimits = { ...RATE_LIMITS_PER_MINUTE, ...options.rateLimits };
  if (options.rateLimitPerMinute != null) {
    for (const key of Object.keys(rateLimits)) rateLimits[key] = options.rateLimitPerMinute;
  }
  const now = options.now ?? Date.now;
  const rateWindows = new Map();
  let activeRequests = 0;

  const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
    const release = trackRequest(response, () => {
      activeRequests -= 1;
    });
    activeRequests += 1;

    if (activeRequests > MAX_CONCURRENT_REQUESTS) {
      reject(response, 503, "temporarily_unavailable");
      return;
    }

    void handleRequest(request, response, { upstreamPort, rateLimits, rateWindows, now }).catch(() => {
      if (!response.headersSent) reject(response, 502, "upstream_unavailable");
      else response.destroy();
    }).finally(release);
  });

  server.headersTimeout = 5_000;
  server.requestTimeout = 20_000;
  server.keepAliveTimeout = 2_000;
  server.maxRequestsPerSocket = 20;
  return server;
}

async function handleRequest(request, response, context) {
  const parsedTarget = parseRequestTarget(request.url);
  if (!parsedTarget) {
    reject(response, 400, "invalid_request_target");
    return;
  }

  const route = classifyRoute(parsedTarget.pathname, request.method);
  if (!consumeRateLimit(route.rateClass, context)) {
    reject(response, 429, "rate_limited", { "retry-after": "60" });
    return;
  }

  if (route.type === "method_not_allowed") {
    reject(response, 405, "method_not_allowed", { allow: route.allow });
    return;
  }
  if (route.type === "not_found") {
    reject(response, 404, "not_found");
    return;
  }
  if (route.type === "generic_return") {
    await handleGenericReturn(response, parsedTarget, context.upstreamPort);
    return;
  }
  if (route.type === "webhook") {
    await handleWebhook(request, response, parsedTarget.rawTarget, context.upstreamPort);
    return;
  }
  if (route.type === "status") {
    await handleStatus(request, response, route.orderNumber, context.upstreamPort);
    return;
  }
  if (route.type === "return_session") {
    await handleReturnSession(request, response, route.orderNumber, context.upstreamPort);
    return;
  }
  if (route.type === "return_page") {
    await handleReturnPage(request, response, route, parsedTarget, context.upstreamPort);
    return;
  }
  await proxyStaticAsset(response, parsedTarget.pathname, context.upstreamPort);
}

function parseRequestTarget(rawTarget = "") {
  if (
    rawTarget.length === 0
    || Buffer.byteLength(rawTarget) > MAX_TARGET_BYTES
    || !rawTarget.startsWith("/")
    || rawTarget.startsWith("//")
  ) return null;

  try {
    const parsed = new URL(rawTarget, "http://gateway.invalid");
    return { pathname: parsed.pathname, rawTarget, searchParams: parsed.searchParams };
  } catch {
    return null;
  }
}

function classifyRoute(pathname, method = "GET") {
  if (pathname === WEBHOOK_PATH) {
    return method === "POST"
      ? { type: "webhook", rateClass: "webhook" }
      : { type: "method_not_allowed", allow: "POST", rateClass: "blocked" };
  }
  if (pathname === GENERIC_RETURN_PATH) {
    return method === "GET"
      ? { type: "generic_return", rateClass: "returnPage" }
      : { type: "method_not_allowed", allow: "GET", rateClass: "blocked" };
  }

  const returnPage = pathname.match(ORDER_RETURN_PATTERN);
  if (returnPage) {
    return method === "GET"
      ? {
          type: "return_page",
          orderNumber: returnPage[1],
          state: returnPage[2],
          rateClass: "returnPage",
        }
      : { type: "method_not_allowed", allow: "GET", rateClass: "blocked" };
  }

  const status = pathname.match(ORDER_STATUS_PATTERN);
  if (status) {
    return method === "GET"
      ? { type: "status", orderNumber: status[1], rateClass: "status" }
      : { type: "method_not_allowed", allow: "GET", rateClass: "blocked" };
  }

  const returnSession = pathname.match(RETURN_SESSION_PATTERN);
  if (returnSession) {
    return method === "POST"
      ? { type: "return_session", orderNumber: returnSession[1], rateClass: "returnSession" }
      : { type: "method_not_allowed", allow: "POST", rateClass: "blocked" };
  }

  if (isSafeStaticPath(pathname)) {
    return method === "GET"
      ? { type: "static_asset", rateClass: "staticAsset" }
      : { type: "method_not_allowed", allow: "GET", rateClass: "blocked" };
  }
  return { type: "not_found", rateClass: "blocked" };
}

async function handleWebhook(request, response, rawTarget, upstreamPort) {
  const contentType = request.headers["content-type"];
  if (typeof contentType !== "string" || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    reject(response, 415, "unsupported_media_type");
    return;
  }

  const body = await readRequestBody(request, MAX_WEBHOOK_BODY_BYTES);
  if (body.type === "invalid_length") {
    reject(response, 400, "invalid_content_length");
    return;
  }
  if (body.type === "too_large") {
    reject(response, 413, "payload_too_large");
    return;
  }

  const headers = {
    "content-length": String(body.value.length),
    "content-type": contentType,
    host: `${UPSTREAM_HOST}:${upstreamPort}`,
  };
  copyHeader(request.headers, headers, "user-agent");
  copyHeader(request.headers, headers, "x-request-id");
  copyHeader(request.headers, headers, "x-signature");

  const upstream = await requestUpstream({
    upstreamPort,
    method: "POST",
    path: rawTarget,
    headers,
    body: body.value,
    maxResponseBytes: MAX_UPSTREAM_RESPONSE_BYTES,
  });
  sendBufferedResponse(response, upstream, {
    allowedContentTypes: ["application/json"],
    fallbackContentType: "application/json; charset=utf-8",
  });
}

async function handleStatus(request, response, orderNumber, upstreamPort) {
  const authorization = singleHeader(request.headers.authorization);
  if (!authorization || !/^Bearer noma_ord_[A-Za-z0-9_-]{43}$/.test(authorization)) {
    reject(response, 404, "not_found");
    return;
  }

  const upstream = await requestUpstream({
    upstreamPort,
    method: "GET",
    path: `/api/orders/${orderNumber}/status`,
    headers: {
      accept: "application/json",
      authorization,
      host: `${UPSTREAM_HOST}:${upstreamPort}`,
    },
    maxResponseBytes: 8 * 1024,
  });
  sendBufferedResponse(response, upstream, {
    allowedContentTypes: ["application/json"],
    fallbackContentType: "application/json; charset=utf-8",
    extraHeaders: { vary: "Authorization" },
  });
}

async function handleReturnSession(request, response, orderNumber, upstreamPort) {
  const contentType = singleHeader(request.headers["content-type"]);
  if (!contentType || !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(contentType)) {
    reject(response, 415, "unsupported_media_type");
    return;
  }

  const body = await readRequestBody(request, MAX_RETURN_SESSION_BODY_BYTES);
  if (body.type === "invalid_length") {
    reject(response, 400, "invalid_content_length");
    return;
  }
  if (body.type === "too_large") {
    reject(response, 413, "payload_too_large");
    return;
  }

  const form = new URLSearchParams(body.value.toString("utf8"));
  if ([...form.keys()].some((key) => !["status_access_token", "redirect_url"].includes(key))) {
    reject(response, 400, "invalid_request");
    return;
  }
  const token = form.get("status_access_token") ?? "";
  const redirectUrl = form.get("redirect_url") ?? "";
  if (!STATUS_TOKEN_PATTERN.test(token) || !isMercadoPagoCheckoutUrl(redirectUrl)) {
    reject(response, 400, "invalid_request");
    return;
  }

  const status = await requestUpstream({
    upstreamPort,
    method: "GET",
    path: `/api/orders/${orderNumber}/status`,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      host: `${UPSTREAM_HOST}:${upstreamPort}`,
    },
    maxResponseBytes: 8 * 1024,
  });
  if (status.statusCode !== 200) {
    reject(response, 404, "not_found");
    return;
  }

  response.writeHead(303, {
    "cache-control": "private, no-store",
    location: redirectUrl,
    "referrer-policy": "no-referrer",
    "set-cookie": `${orderStatusCookieName(orderNumber)}=${token}; Path=/br/pedido/${orderNumber}; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
    "x-content-type-options": "nosniff",
  });
  response.end();
}

async function handleReturnPage(request, response, route, parsedTarget, upstreamPort) {
  const expectedCookieName = orderStatusCookieName(route.orderNumber);
  const token = cookieValue(singleHeader(request.headers.cookie), expectedCookieName);
  if (!STATUS_TOKEN_PATTERN.test(token)) {
    const mobileReturnTarget = canonicalMercadoPagoReturnTarget(
      parsedTarget,
      GENERIC_RETURN_PATH,
    );
    response.writeHead(303, {
      "cache-control": "private, no-store",
      location: mobileReturnTarget,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    response.end();
    return;
  }

  const canonicalTarget = canonicalMercadoPagoReturnTarget(parsedTarget);
  if (parsedTarget.rawTarget !== canonicalTarget) {
    response.writeHead(303, {
      "cache-control": "private, no-store",
      location: canonicalTarget,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    response.end();
    return;
  }

  const upstream = await requestUpstream({
    upstreamPort,
    method: "GET",
    path: canonicalTarget,
    headers: {
      accept: "text/html",
      cookie: `${expectedCookieName}=${token}`,
      host: `${UPSTREAM_HOST}:${upstreamPort}`,
      "x-forwarded-proto": "https",
      "x-noma-return-gateway": "1",
    },
    maxResponseBytes: MAX_UPSTREAM_RESPONSE_BYTES,
    timeoutMs: 30_000,
  });
  sendBufferedResponse(response, upstream, {
    allowedContentTypes: ["text/html"],
    fallbackContentType: "text/html; charset=utf-8",
    extraHeaders: { ...RETURN_PAGE_SECURITY_HEADERS, vary: "Cookie" },
  });
}

function canonicalMercadoPagoReturnTarget(parsedTarget, pathname = parsedTarget.pathname) {
  const paymentIds = parsedTarget.searchParams.getAll("payment_id");
  const collectionIds = parsedTarget.searchParams.getAll("collection_id");
  if (paymentIds.length > 1 || collectionIds.length > 1) return pathname;

  const paymentId = paymentIds[0] ?? "";
  const collectionId = collectionIds[0] ?? "";
  if (
    (paymentId && !/^\d{1,32}$/.test(paymentId))
    || (collectionId && !/^\d{1,32}$/.test(collectionId))
    || (paymentId && collectionId && paymentId !== collectionId)
  ) return pathname;

  if (paymentId) return `${pathname}?payment_id=${paymentId}`;
  if (collectionId) return `${pathname}?collection_id=${collectionId}`;
  return pathname;
}

async function handleGenericReturn(response, parsedTarget, upstreamPort) {
  const canonicalTarget = canonicalMercadoPagoReturnTarget(parsedTarget, GENERIC_RETURN_PATH);
  if (parsedTarget.rawTarget !== canonicalTarget) {
    response.writeHead(303, {
      "cache-control": "private, no-store",
      location: canonicalTarget,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    response.end();
    return;
  }

  const upstream = await requestUpstream({
    upstreamPort,
    method: "GET",
    path: canonicalTarget,
    headers: {
      accept: "text/html",
      host: `${UPSTREAM_HOST}:${upstreamPort}`,
      "x-forwarded-proto": "https",
      "x-noma-return-gateway": "1",
    },
    maxResponseBytes: 128 * 1024,
  });
  if (canonicalTarget !== GENERIC_RETURN_PATH && upstream.statusCode === 200) {
    response.writeHead(303, {
      "cache-control": "private, no-store",
      location: GENERIC_RETURN_PATH,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    response.end();
    return;
  }
  sendBufferedResponse(response, upstream, {
    allowedContentTypes: ["text/html"],
    fallbackContentType: "text/html; charset=utf-8",
    extraHeaders: MOBILE_RETURN_SECURITY_HEADERS,
  });
}

async function proxyStaticAsset(response, pathname, upstreamPort) {
  const upstream = await requestUpstream({
    upstreamPort,
    method: "GET",
    path: pathname,
    headers: {
      accept: "*/*",
      host: `${UPSTREAM_HOST}:${upstreamPort}`,
    },
    maxResponseBytes: MAX_UPSTREAM_RESPONSE_BYTES,
  });
  sendBufferedResponse(response, upstream, {
    allowedContentTypes: [
      "application/javascript",
      "application/octet-stream",
      "application/wasm",
      "font/woff2",
      "text/css",
      "text/javascript",
    ],
    fallbackContentType: "application/octet-stream",
    cacheControl: "public, max-age=31536000, immutable",
  });
}

function requestUpstream({ upstreamPort, method, path, headers, body, maxResponseBytes, timeoutMs = 15_000 }) {
  return new Promise((resolve, rejectPromise) => {
    const upstream = http.request({
      host: UPSTREAM_HOST,
      port: upstreamPort,
      method,
      path,
      headers,
      timeout: timeoutMs,
    }, (upstreamResponse) => {
      const chunks = [];
      let length = 0;
      let exceeded = false;
      upstreamResponse.on("data", (chunk) => {
        length += chunk.length;
        if (length > maxResponseBytes) {
          exceeded = true;
          chunks.length = 0;
          upstreamResponse.destroy();
          return;
        }
        chunks.push(chunk);
      });
      upstreamResponse.once("end", () => {
        if (exceeded) {
          rejectPromise(new Error("upstream_response_too_large"));
          return;
        }
        resolve({
          statusCode: upstreamResponse.statusCode ?? 502,
          headers: upstreamResponse.headers,
          body: Buffer.concat(chunks, length),
        });
      });
      upstreamResponse.once("error", rejectPromise);
    });
    upstream.once("timeout", () => upstream.destroy(new Error("upstream_timeout")));
    upstream.once("error", rejectPromise);
    upstream.end(body);
  });
}

function sendBufferedResponse(response, upstream, options) {
  const contentType = safeResponseContentType(
    upstream.headers["content-type"],
    options.allowedContentTypes,
    options.fallbackContentType,
  );
  const headers = {
    ...options.extraHeaders,
    "cache-control": options.cacheControl ?? "private, no-store",
    "content-length": String(upstream.body.length),
    "content-type": contentType,
    "x-content-type-options": "nosniff",
  };
  if (options.copySecurityHeaders) {
    for (const name of ["content-security-policy", "permissions-policy", "referrer-policy", "x-frame-options"]) {
      copyHeader(upstream.headers, headers, name);
    }
  }
  response.writeHead(upstream.statusCode, headers);
  response.end(upstream.body);
}

function readRequestBody(request, maximumBytes) {
  const declaredLength = parseContentLength(request.headers["content-length"]);
  if (declaredLength === "invalid") return Promise.resolve({ type: "invalid_length" });
  if (declaredLength !== null && declaredLength > maximumBytes) {
    request.resume();
    return Promise.resolve({ type: "too_large" });
  }

  return new Promise((resolve, rejectPromise) => {
    const chunks = [];
    let length = 0;
    let exceeded = false;
    request.on("data", (chunk) => {
      if (exceeded) return;
      length += chunk.length;
      if (length > maximumBytes) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => resolve(exceeded
      ? { type: "too_large" }
      : { type: "body", value: Buffer.concat(chunks, length) }));
    request.once("aborted", () => rejectPromise(new Error("request_aborted")));
    request.once("error", rejectPromise);
  });
}

function consumeRateLimit(rateClass, { rateLimits, rateWindows, now }) {
  const timestamp = now();
  const current = rateWindows.get(rateClass);
  const window = !current || timestamp - current.startedAt >= 60_000
    ? { startedAt: timestamp, count: 0 }
    : current;
  window.count += 1;
  rateWindows.set(rateClass, window);
  return window.count <= rateLimits[rateClass];
}

function orderStatusCookieName(orderNumber) {
  const fingerprint = createHash("sha256").update(orderNumber, "utf8").digest("hex").slice(0, 24);
  return `noma_order_status_${fingerprint}`;
}

function cookieValue(header, name) {
  for (const entry of header?.split(";") ?? []) {
    const separator = entry.indexOf("=");
    if (separator < 0 || entry.slice(0, separator).trim() !== name) continue;
    return entry.slice(separator + 1).trim();
  }
  return "";
}

function isMercadoPagoCheckoutUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const hostname = url.hostname.toLowerCase();
  return ["mercadopago.com", "mercadopago.com.br"]
    .some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function isSafeStaticPath(pathname) {
  const encodings = pathname.match(/%[0-9a-f]{2}/gi) ?? [];
  if (encodings.some((value) => !["%40", "%5b", "%5d"].includes(value.toLowerCase()))) {
    return false;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  return STATIC_PATH_PATTERN.test(decoded) && !decoded.split("/").includes("..");
}

function copyHeader(source, destination, name) {
  const value = singleHeader(source[name]);
  if (value) destination[name] = value;
}

function singleHeader(value) {
  return typeof value === "string" ? value : undefined;
}

function safeResponseContentType(value, allowed, fallback) {
  const contentType = singleHeader(value);
  if (!contentType) return fallback;
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  return allowed.includes(mediaType) ? contentType : fallback;
}

function parseContentLength(value) {
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return "invalid";
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : "invalid";
}

function trackRequest(response, release) {
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    release();
  };
  response.once("finish", releaseOnce);
  response.once("close", releaseOnce);
  return releaseOnce;
}

function reject(response, status, code, extraHeaders = {}) {
  if (response.headersSent) return;
  response.writeHead(status, {
    ...extraHeaders,
    "cache-control": "private, no-store",
    "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify({ received: false, reason: code }));
}

function start() {
  const server = createWebhookGateway();
  server.listen(GATEWAY_PORT, GATEWAY_HOST, () => {
    console.info(`[mercado-pago-gateway] listening on ${GATEWAY_HOST}:${GATEWAY_PORT}`);
  });
  server.once("error", () => {
    console.error("[mercado-pago-gateway] failed to start");
    process.exitCode = 1;
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) start();
