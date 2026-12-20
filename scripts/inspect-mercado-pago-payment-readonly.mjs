#!/usr/bin/env node

const API_BASE_URL = "https://api.mercadopago.com";
export const DEFAULT_PAYMENT_ID = "184539127540";
export const EXPECTED_EXTERNAL_REFERENCE = "NOMA-BR20E0524B0E64E42A";
export const EXPECTED_ORDER_SUBTOTAL = 20;
export const EXPECTED_ORDER_SHIPPING = 169;
export const EXPECTED_ORDER_TOTAL = 189;

export async function fetchMercadoPagoPayment(accessToken, paymentId = DEFAULT_PAYMENT_ID, fetchImpl = fetch) {
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("Access Token ausente.");
  }
  if (!/^\d{1,32}$/.test(paymentId)) {
    throw new Error("Payment ID invalido.");
  }

  const response = await fetchImpl(`${API_BASE_URL}/v1/payments/${encodeURIComponent(paymentId)}`, {
    method: "GET",
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(`Mercado Pago respondeu HTTP ${response.status}.`);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Resposta JSON invalida.");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Resposta JSON invalida.");
  }
  return payload;
}

export function evaluateMercadoPagoPayment(payment, {
  expectedExternalReference = EXPECTED_EXTERNAL_REFERENCE,
  expectedOrderSubtotal = EXPECTED_ORDER_SUBTOTAL,
  expectedOrderShipping = EXPECTED_ORDER_SHIPPING,
  expectedOrderTotal = EXPECTED_ORDER_TOTAL,
} = {}) {
  const externalReference = sanitizePublishedText(payment.external_reference, 80);
  const transactionAmount = roundMoney(Number(payment.transaction_amount));
  const shippingAmount = optionalNumber(payment.shipping_amount);
  const orderTotal = roundMoney(Number(expectedOrderTotal));
  const expectedSubtotal = roundMoney(Number(expectedOrderSubtotal));
  const expectedShipping = roundMoney(Number(expectedOrderShipping));
  const totalPaidAmount = optionalNumber(payment.transaction_details?.total_paid_amount);

  return {
    status: safeStatus(payment.status),
    currency_id: safeCurrency(payment.currency_id),
    transaction_amount: safeNumber(payment.transaction_amount),
    shipping_amount: shippingAmount,
    total_paid_amount: totalPaidAmount,
    external_reference_matches_expected: externalReference === expectedExternalReference,
    currency_matches_order: payment.currency_id === "BRL",
    status_approved: payment.status === "approved",
    transaction_amount_matches_order_subtotal_20: transactionAmount === expectedSubtotal,
    shipping_amount_matches_order_shipping_169: shippingAmount === expectedShipping,
    components_match_order_total_189: shippingAmount !== null && transactionAmount + shippingAmount === orderTotal,
    total_paid_amount_not_insufficient: totalPaidAmount === null || totalPaidAmount >= orderTotal,
  };
}

export function formatInspection(result) {
  const lines = [
    `status=${result.status}`,
    `currency_id=${result.currency_id}`,
    `transaction_amount=${result.transaction_amount}`,
  ];
  if (result.shipping_amount !== null) lines.push(`shipping_amount=${result.shipping_amount}`);
  if (result.total_paid_amount !== null) lines.push(`transaction_details.total_paid_amount=${result.total_paid_amount}`);
  lines.push(`external_reference_matches_expected=${result.external_reference_matches_expected ? "SIM" : "NAO"}`);
  lines.push(`currency_matches_order=${result.currency_matches_order ? "SIM" : "NAO"}`);
  lines.push(`status_approved=${result.status_approved ? "SIM" : "NAO"}`);
  lines.push(`transaction_amount_matches_order_subtotal_20=${result.transaction_amount_matches_order_subtotal_20 ? "SIM" : "NAO"}`);
  lines.push(`shipping_amount_matches_order_shipping_169=${result.shipping_amount_matches_order_shipping_169 ? "SIM" : "NAO"}`);
  lines.push(`components_match_order_total_189=${result.components_match_order_total_189 ? "SIM" : "NAO"}`);
  lines.push(`total_paid_amount_not_insufficient=${result.total_paid_amount_not_insufficient ? "SIM" : "NAO"}`);
  return `${lines.join("\n")}\n`;
}

function sanitizePublishedText(value, maxLength) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, maxLength) : null;
}

function roundMoney(value) {
  return Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;
}

function safeStatus(value) {
  return typeof value === "string" && value.length > 0 ? value.slice(0, 80) : "unknown";
}

function safeCurrency(value) {
  return typeof value === "string" && /^[A-Za-z]{3}$/.test(value) ? value : "unknown";
}

function safeNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : "unknown";
}

function optionalNumber(value) {
  if (value == null) return null;
  return safeNumber(value);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const input = Buffer.concat(chunks).toString("utf8");
  const separator = input.indexOf("\n");
  if (separator < 0 || input.slice(0, separator).trim() !== "CONFIRMO") {
    throw new Error("Confirmacao explicita ausente; nenhuma consulta foi realizada.");
  }
  return input.slice(separator + 1).trim();
}

async function main() {
  const accessToken = await readStdin();
  const payment = await fetchMercadoPagoPayment(accessToken);
  process.stdout.write(formatInspection(evaluateMercadoPagoPayment(payment)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "Falha na consulta."}\n`);
    process.exitCode = 1;
  });
}
