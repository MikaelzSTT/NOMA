import { NextRequest, NextResponse } from "next/server";
import { applyMercadoPagoPaymentUpdate } from "@/lib/orders";
import { safeMercadoPagoErrorLog, verifyMercadoPagoWebhookSignature } from "@/lib/mercado-pago";

type MercadoPagoWebhookBody = {
  type?: string;
  topic?: string;
  action?: string;
  data?: { id?: string | number };
  id?: string | number;
  payment_id?: string | number;
  resource?: string;
};

export async function POST(request: NextRequest) {
  let body: MercadoPagoWebhookBody = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
  } catch {
    // IPN legado pode enviar apenas query string, sem corpo JSON.
  }

  const notification = extractMercadoPagoNotification(request, body);
  if (notification.idError) {
    logNotification(notification, { updated: false, reason: notification.idError });
    return NextResponse.json({ received: false, reason: notification.idError }, { status: 400 });
  }
  if (!notification.paymentId) {
    logNotification(notification, { updated: false, reason: "missing_data_id" });
    return NextResponse.json({ received: false, reason: "missing_data_id" }, { status: 400 });
  }
  if (notification.isPayment && !/^\d{1,32}$/.test(notification.paymentId)) {
    logNotification(notification, { updated: false, reason: "invalid_payment_id" });
    return NextResponse.json({ received: false, reason: "invalid_payment_id" }, { status: 400 });
  }

  const signature = verifyMercadoPagoWebhookSignature({
    xSignature: request.headers.get("x-signature"),
    xRequestId: request.headers.get("x-request-id"),
    dataId: notification.paymentId,
  });

  if (!signature.verified) {
    logNotification(notification, { updated: false, reason: signature.reason ?? "invalid_signature" });
    const status = signature.reason === "missing_secret" ? 503 : 401;
    return NextResponse.json({ received: false, reason: signature.reason }, { status });
  }
  notification.signature = "verified";

  if (!notification.isPayment) {
    logNotification(notification, { updated: false, reason: "non_payment_notification" });
    return NextResponse.json({ received: true, ignored: true });
  }

  try {
    // O payload nao confirma status. Depois da assinatura valida, o ID serve
    // somente para buscar e validar o pagamento na API autenticada.
    const result = await applyMercadoPagoPaymentUpdate(notification.paymentId);
    logNotification(notification, result);
    if (["concurrent_payment_update", "missing_expected_seller", "payment_environment_unknown",
      "missing_payment_update_date", "conflicting_payment_update"].includes(result.reason ?? "")) {
      return NextResponse.json({ received: false, ...result }, { status: 503 });
    }
    const status = result.reason === "invalid_payment_id" ? 400 : 200;
    return NextResponse.json({ received: true, ...result }, { status });
  } catch (error) {
    console.error("[Mercado Pago webhook] processing failed", JSON.stringify({
      format: notification.format,
      signature: notification.signature,
      error: safeMercadoPagoErrorLog(error),
    }));
    return NextResponse.json({ received: false }, { status: 500 });
  }
}

type Notification = {
  format: "modern" | "legacy" | "unknown";
  topic: string | null;
  isPayment: boolean;
  paymentId: string | null;
  idError: "duplicate_data_id" | "payment_id_mismatch" | null;
  hasAnySignatureHeader: boolean;
  hasCompleteSignatureHeaders: boolean;
  signature: "absent" | "incomplete" | "present" | "verified";
};

function extractMercadoPagoNotification(request: NextRequest, body: MercadoPagoWebhookBody): Notification {
  const search = request.nextUrl.searchParams;
  const topic = firstText(body.type, body.topic, search.get("type"), search.get("topic"))?.toLowerCase() ?? null;
  const action = firstText(body.action)?.toLowerCase() ?? null;
  const queryDataIds = search.getAll("data.id");
  const queryDataId = queryDataIds.length === 1 ? firstText(queryDataIds[0]) : null;
  const bodyDataId = firstText(body.data?.id);
  const alternateDataId = firstText(
    search.get("data_id"),
    search.get("payment_id"),
    search.get("id"),
    body.payment_id,
    paymentIdFromResource(search.get("resource") ?? body.resource ?? null),
  );
  const idError = queryDataIds.length > 1
    ? "duplicate_data_id" as const
    : queryDataId && bodyDataId && queryDataId !== bodyDataId
      ? "payment_id_mismatch" as const
      : queryDataId && alternateDataId && queryDataId !== alternateDataId
        ? "payment_id_mismatch" as const
        : null;
  const paymentId = queryDataId;
  const hasSignature = Boolean(request.headers.get("x-signature"));
  const hasRequestId = Boolean(request.headers.get("x-request-id"));
  const hasAnySignatureHeader = hasSignature || hasRequestId;
  const hasCompleteSignatureHeaders = hasSignature && hasRequestId;
  const format = queryDataId ? "modern" : alternateDataId || bodyDataId ? "legacy" : "unknown";

  return {
    format,
    topic,
    isPayment: topic === "payment" || Boolean(action?.startsWith("payment.")),
    paymentId,
    idError,
    hasAnySignatureHeader,
    hasCompleteSignatureHeaders,
    signature: hasCompleteSignatureHeaders ? "present" : hasAnySignatureHeader ? "incomplete" : "absent",
  };
}

function firstText(...values: Array<string | number | null | undefined>) {
  for (const value of values) {
    if (value == null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return null;
}

function paymentIdFromResource(resource: string | null) {
  if (!resource) return null;
  const match = resource.match(/(?:^|\/)(\d{1,32})(?:\/?(?:\?.*)?)$/);
  return match?.[1] ?? null;
}

function logNotification(notification: Notification, result: { updated: boolean; reason?: string }) {
  console.info("[Mercado Pago webhook] processed notification", JSON.stringify({
    format: notification.format,
    topic: notification.isPayment ? "payment" : "other",
    signature: notification.signature,
    updated: result.updated,
    reason: result.reason ?? null,
  }));
}
