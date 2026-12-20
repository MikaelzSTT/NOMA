import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";

const MERCADO_PAGO_API_BASE = "https://api.mercadopago.com";
const MERCADO_PAGO_CHECKOUT_DOMAINS = ["mercadopago.com", "mercadopago.com.br"] as const;

export type MercadoPagoPreferenceInput = {
  idempotencyKey: string;
  body: {
    items: Array<{
      id: string;
      title: string;
      quantity: number;
      unit_price: number;
      currency_id: "BRL";
    }>;
    shipments?: { cost: number; mode: "not_specified" };
    external_reference: string;
    notification_url: string;
    back_urls: { success: string; pending: string; failure: string };
    auto_return: "approved";
    metadata: Record<string, string | number | null>;
  };
};

export type MercadoPagoPreferenceResponse = {
  id: string;
  init_point: string;
  sandbox_init_point?: string;
};

export type MercadoPagoPayment = {
  id: number | string;
  status: string;
  status_detail?: string | null;
  live_mode?: boolean | null;
  collector_id?: number | string | null;
  preference_id?: string | null;
  transaction_amount?: number | string | null;
  shipping_amount?: number | string | null;
  transaction_amount_refunded?: number | string | null;
  coupon_amount?: number | string | null;
  transaction_details?: {
    total_paid_amount?: number | string | null;
    overpaid_amount?: number | string | null;
    installment_amount?: number | string | null;
  } | null;
  currency_id: string;
  external_reference?: string | null;
  date_approved?: string | null;
  date_last_updated?: string | null;
  metadata?: Record<string, unknown> | null;
};

export async function createMercadoPagoPreference(input: MercadoPagoPreferenceInput) {
  const token = requireMercadoPagoAccessToken();
  const response = await fetch(`${MERCADO_PAGO_API_BASE}/checkout/preferences`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-idempotency-key": input.idempotencyKey,
    },
    body: JSON.stringify(input.body),
  });

  const payload = await safeJson(response);
  if (!response.ok) {
    throw new MercadoPagoApiError("preference_create_failed", response.status, safeErrorResponse(payload));
  }

  const id = stringField(payload, "id");
  const initPoint = stringField(payload, "init_point");
  if (!id || !initPoint) throw new MercadoPagoApiError("preference_invalid_response", response.status);
  assertMercadoPagoTestPreferenceIdentity(payload, response.status);
  if (!isMercadoPagoCheckoutUrl(initPoint)) {
    throw new MercadoPagoApiError("preference_invalid_checkout_url", response.status);
  }
  return { id, init_point: initPoint, sandbox_init_point: stringField(payload, "sandbox_init_point") } satisfies MercadoPagoPreferenceResponse;
}

export async function getMercadoPagoPayment(paymentId: string) {
  if (!/^\d{1,32}$/.test(paymentId)) throw new MercadoPagoApiError("invalid_payment_id", 400);
  const token = requireMercadoPagoAccessToken();
  const response = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments/${encodeURIComponent(paymentId)}`, {
    method: "GET",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  });

  const payload = await safeJson(response);
  if (!response.ok) throw new MercadoPagoApiError("payment_fetch_failed", response.status);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new MercadoPagoApiError("payment_invalid_response", response.status);
  return payload as MercadoPagoPayment;
}

// Discovery only: every selected ID must still be fetched and validated by the
// reconciliation service. Never infer approval from a search response.
export async function searchMercadoPagoPaymentIds(externalReference: string) {
  if (!/^NOMA-BR[A-Z0-9]{1,30}$/.test(externalReference)) {
    throw new MercadoPagoApiError("invalid_external_reference", 400);
  }
  const query = new URLSearchParams({ external_reference: externalReference, limit: "100", offset: "0", sort: "date_created", criteria: "desc" });
  const response = await fetch(`${MERCADO_PAGO_API_BASE}/v1/payments/search?${query}`, {
    method: "GET",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${requireMercadoPagoAccessToken()}`, accept: "application/json" },
  });
  const payload = objectRecord(await safeJson(response));
  if (!response.ok) throw new MercadoPagoApiError("payment_search_failed", response.status);
  const paging = objectRecord(payload?.paging);
  if (!Array.isArray(payload?.results) || !Number.isSafeInteger(paging?.total)
    || Number(paging?.total) !== payload.results.length || payload.results.length > 100) {
    throw new MercadoPagoApiError("payment_search_incomplete", 502);
  }
  const ids: string[] = [];
  for (const result of payload.results) {
    const payment = objectRecord(result);
    const id = payment?.id;
    if (payment?.external_reference !== externalReference
      || !(typeof id === "string" || typeof id === "number" && Number.isSafeInteger(id))
      || !/^\d{1,32}$/.test(String(id))) {
      throw new MercadoPagoApiError("payment_search_invalid_response", 502);
    }
    ids.push(String(id));
  }
  return [...new Set(ids)];
}

export function verifyMercadoPagoWebhookSignature(input: {
  xSignature: string | null;
  xRequestId: string | null;
  dataId: string | null;
  secret?: string | null;
}) {
  const secret = input.secret ?? env.MERCADO_PAGO_WEBHOOK_SECRET;
  if (!secret) return { verified: false, reason: "missing_secret" as const };
  const parsed = parseSignatureHeader(input.xSignature);
  if (!parsed.ts || !parsed.v1 || !input.xRequestId || !input.dataId) {
    return { verified: false, reason: "missing_signature_parts" as const };
  }
  const signatureTimestamp = parseSignatureTimestamp(parsed.ts);
  if (signatureTimestamp == null) {
    return { verified: false, reason: "invalid_signature_timestamp" as const };
  }
  // The official contract signs `ts` but does not define a freshness window.
  // Mercado Pago can retry for up to 96 hours; rejecting after 10 minutes
  // could reject a legitimate retry if the signed headers are reused. Replay
  // impact remains bounded by the authenticated payment read and the
  // conditional, idempotent order transition.
  const manifest = [
    `id:${input.dataId.toLowerCase()}`,
    `request-id:${input.xRequestId}`,
    `ts:${parsed.ts}`,
    "",
  ].join(";");
  const expected = createHmac("sha256", secret).update(manifest).digest("hex");
  const verified = safeEqualHex(expected, parsed.v1);
  return {
    verified,
    reason: verified ? undefined : "signature_mismatch" as const,
  };
}

export function isMercadoPagoCheckoutUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const hostname = url.hostname.toLowerCase();
  return MERCADO_PAGO_CHECKOUT_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

export class MercadoPagoApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    public readonly responseBody: SafeMercadoPagoErrorResponse | null = null,
  ) {
    super(code);
  }
}

export function safeMercadoPagoErrorLog(error: unknown) {
  if (!(error instanceof MercadoPagoApiError)) return { code: "unknown" };
  // Provider error text may echo request data or credentials. Log codes only.
  return { code: error.code, status: error.status };
}

function requireMercadoPagoAccessToken() {
  if (!env.MERCADO_PAGO_ACCESS_TOKEN) {
    throw new MercadoPagoApiError("missing_access_token", 500);
  }
  if (
    env.NOMA_DATABASE_TARGET === "noma-isolated-development-v1"
    && env.MERCADO_PAGO_CREDENTIAL_ENVIRONMENT !== "test"
  ) {
    throw new MercadoPagoApiError("unsafe_credential_environment", 500);
  }
  return env.MERCADO_PAGO_ACCESS_TOKEN;
}

function assertMercadoPagoTestPreferenceIdentity(payload: unknown, status: number) {
  if (env.MERCADO_PAGO_CREDENTIAL_ENVIRONMENT !== "test") return;
  const record = objectRecord(payload);
  const clientId = numericIdentifier(record?.client_id);
  const collectorId = numericIdentifier(record?.collector_id);
  if (
    !clientId
    || !collectorId
    || clientId !== env.MERCADO_PAGO_TEST_APPLICATION_ID
    || collectorId !== env.MERCADO_PAGO_TEST_SELLER_USER_ID
  ) {
    throw new MercadoPagoApiError("test_credential_identity_mismatch", status);
  }
}

async function safeJson(response: Response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function stringField(payload: unknown, key: string) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : undefined;
}

type SafeMercadoPagoErrorResponse = {
  message: string | null;
  error: string | null;
  status: number | string | null;
  cause: Array<{
    code: number | string | null;
    description: string | null;
    message: string | null;
    field: string | null;
  }>;
};

function safeErrorResponse(payload: unknown): SafeMercadoPagoErrorResponse | null {
  const record = objectRecord(payload);
  if (!record) return null;
  const rawCause = Array.isArray(record.cause) ? record.cause.slice(0, 10) : [];
  return {
    message: limitedString(record.message, 500),
    error: limitedString(record.error, 200),
    status: safeStatus(record.status),
    cause: rawCause.map((item) => {
      const cause = objectRecord(item);
      return {
        code: safeStatus(cause?.code),
        description: limitedString(cause?.description, 500),
        message: limitedString(cause?.message, 500),
        field: limitedString(cause?.field, 200),
      };
    }),
  };
}

function objectRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function limitedString(value: unknown, maximum: number) {
  return typeof value === "string" ? value.slice(0, maximum) : null;
}

function safeStatus(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return typeof value === "string" ? value.slice(0, 100) : null;
}

function numericIdentifier(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^\d{5,32}$/.test(value)) return value;
  return null;
}

function parseSignatureHeader(value: string | null) {
  const entries = new Map<string, string>();
  for (const part of value?.split(",") ?? []) {
    const [key, item] = part.split("=", 2);
    if (key && item) entries.set(key.trim(), item.trim());
  }
  return { ts: entries.get("ts"), v1: entries.get("v1") };
}

function parseSignatureTimestamp(value: string) {
  if (!/^\d{10,13}$/.test(value)) return null;
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric)) return null;
  return value.length <= 10 ? numeric * 1_000 : numeric;
}

function safeEqualHex(left: string, right: string) {
  if (!/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
