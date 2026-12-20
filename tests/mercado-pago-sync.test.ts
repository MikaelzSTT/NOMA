import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: {
    MERCADO_PAGO_ACCESS_TOKEN: "unit-test-only-never-operational-token",
    MERCADO_PAGO_WEBHOOK_SECRET: "unit-test-only-webhook-secret",
    MERCADO_PAGO_SELLER_USER_ID: "654321" as string | undefined,
    MERCADO_PAGO_CREDENTIAL_ENVIRONMENT: "production",
  },
  db: { order: { findUnique: vi.fn(), updateMany: vi.fn() }, nomaPurchaseIntentEvent: { create: vi.fn() } },
}));
vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("@/lib/env", () => ({ env: mocks.env }));

import { POST } from "@/app/api/webhooks/mercado-pago/route";
import { applyMercadoPagoPaymentUpdate, canReleaseOrderForShipping, inspectMercadoPagoPaymentReconciliation } from "@/lib/orders";
import { MercadoPagoApiError, safeMercadoPagoErrorLog, searchMercadoPagoPaymentIds } from "@/lib/mercado-pago";

const SOURCE_DATE = "2026-10-29T12:00:00.000Z";
const secret = "unit-test-only-webhook-secret";
const baseOrder = () => ({
  id: "simulated-order", publicOrderNumber: "BR86FA0CF18D514907", market: "BR",
  externalReference: "NOMA-BR86FA0CF18D514907", currency: "BRL", paymentProvider: "MERCADO_PAGO",
  status: "PENDING_PAYMENT", paymentStatus: "PENDING", subtotal: 20, shippingAmount: 169, total: 189,
  mercadoPagoPaymentId: null as string | null, mercadoPagoPreferenceId: "simulated-preference",
  mercadoPagoPaymentUpdatedAt: null as Date | null, mercadoPagoPaymentStatus: null as string | null,
  mercadoPagoPaymentStatusDetail: null as string | null, paidAt: null as Date | null,
  cancelledAt: null, refundedAt: null, updatedAt: new Date(SOURCE_DATE),
  productId: "product", offerId: "offer", productSlugSnapshot: "simulated-product",
});
const basePayment = () => ({
  id: 184917529355, status: "approved", status_detail: "accredited", live_mode: true,
  collector_id: 654321, external_reference: "NOMA-BR86FA0CF18D514907", currency_id: "BRL",
  transaction_amount: 20, shipping_amount: 169, coupon_amount: 0, transaction_amount_refunded: 0,
  transaction_details: { total_paid_amount: 189, overpaid_amount: 0 },
  preference_id: "simulated-preference", date_last_updated: SOURCE_DATE, date_approved: SOURCE_DATE,
  metadata: { noma_order_id: "simulated-order", noma_order_number: "BR86FA0CF18D514907" },
});

describe("simulated official API + real HMAC + webhook + conditional persistence", () => {
  let order: ReturnType<typeof baseOrder>;
  let payment: Record<string, unknown>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.env.MERCADO_PAGO_SELLER_USER_ID = "654321";
    order = baseOrder();
    payment = basePayment();
    mocks.db.order.findUnique.mockImplementation(async () => ({ ...order }));
    mocks.db.order.updateMany.mockImplementation(async ({ where, data }) => {
      if (Object.entries(where).some(([key, value]) => order[key as keyof typeof order] !== value)) return { count: 0 };
      Object.assign(order, data, { updatedAt: new Date(order.updatedAt.getTime() + 1) });
      return { count: 1 };
    });
    mocks.db.nomaPurchaseIntentEvent.create.mockResolvedValue({ id: "simulated-event" });
    fetchMock = vi.fn(async () => Response.json(payment));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("Pix aprovado: R$20 + R$169 = R$189; libera somente com prova oficial", async () => {
    expect(canReleaseOrderForShipping(order as Parameters<typeof canReleaseOrderForShipping>[0])).toBe(false);
    const response = await POST(notification());
    expect(response.status).toBe(200);
    expect(order).toMatchObject({ status: "PAID", paymentStatus: "APPROVED", mercadoPagoPaymentId: "184917529355" });
    expect(canReleaseOrderForShipping(order as Parameters<typeof canReleaseOrderForShipping>[0])).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("https://api.mercadopago.com/v1/payments/184917529355", expect.objectContaining({ cache: "no-store", redirect: "error" }));
  });

  it.each([
    ["cancelled", "expired", "CANCELLED", "CANCELLED"],
    ["cancelled", "by_payer", "CANCELLED", "CANCELLED"],
    ["cancelled", "by_collector", "CANCELLED", "CANCELLED"],
    ["rejected", "bank_error", "REJECTED", "CANCELLED"],
    ["pending", "pending_waiting_transfer", "PENDING", "PENDING_PAYMENT"],
    ["in_process", "pending_contingency", "IN_PROCESS", "PENDING_PAYMENT"],
    ["authorized", "pending_capture", "IN_PROCESS", "PENDING_PAYMENT"],
    ["in_mediation", "pending", "IN_PROCESS", "PENDING_PAYMENT"],
    ["refunded", "refunded", "REFUNDED", "REFUNDED"],
    ["charged_back", "settled", "REFUNDED", "REFUNDED"],
  ])("%s / %s sem valor liquidado não fica indevidamente pendente", async (status, detail, paymentStatus, orderStatus) => {
    Object.assign(payment, { status, status_detail: detail, transaction_amount: null, shipping_amount: null, transaction_details: { total_paid_amount: 0 } });
    await POST(notification({ status: "approved" }));
    expect(order).toMatchObject({ paymentStatus, status: orderStatus, paidAt: null, mercadoPagoPaymentStatusDetail: detail });
    expect(mocks.db.nomaPurchaseIntentEvent.create).not.toHaveBeenCalled();
    expect(canReleaseOrderForShipping(order as Parameters<typeof canReleaseOrderForShipping>[0])).toBe(false);
  });

  it("não expira Pix pendente pelo relógio local", async () => {
    Object.assign(payment, { status: "pending", status_detail: "pending_waiting_transfer", date_of_expiration: "2020-01-01T00:00:00Z" });
    await POST(notification());
    expect(order.status).toBe("PENDING_PAYMENT");
  });

  it.each([0, null])("aprova valor total consolidado sem somar frete novamente (%s)", async (shipping) => {
    Object.assign(payment, { transaction_amount: 189, shipping_amount: shipping });
    await POST(notification());
    expect(order.paymentStatus).toBe("APPROVED");
  });

  it("aceita desconto da API com bruto, cupom e total efetivamente pago comprovados", async () => {
    Object.assign(payment, { coupon_amount: 10, transaction_details: { total_paid_amount: 179 } });
    await POST(notification());
    expect(order.paymentStatus).toBe("APPROVED");
    expect(order.total).toBe(189);
  });

  it.each([
    { transaction_amount: 19 }, { shipping_amount: 168 }, { shipping_amount: 338 },
    { transaction_amount: 189, shipping_amount: 169 },
    { coupon_amount: 10, transaction_details: { total_paid_amount: 178 } },
    { coupon_amount: 10, transaction_details: null },
    { transaction_amount: 20.001 },
    { currency_id: "USD" }, { collector_id: 999999 }, { live_mode: false },
    { external_reference: "NOMA-OTHER" }, { external_reference: "NOMA-BR86FA0CF18D514907 " },
    { id: 123 }, { preference_id: "other" }, { metadata: { noma_order_id: "other" } },
    { date_last_updated: null }, { status: "invented_status" },
  ])("não libera aprovação com divergência: %j", async (overrides) => {
    Object.assign(payment, overrides);
    // The order lookup represents a real unique-index lookup in these cases.
    mocks.db.order.findUnique.mockImplementation(async ({ where }) => where.externalReference && where.externalReference !== order.externalReference ? null : { ...order });
    await POST(notification());
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
    expect(order.paymentStatus).toBe("PENDING");
  });

  it("exige vendedor configurado", async () => {
    mocks.env.MERCADO_PAGO_SELLER_USER_ID = undefined;
    const result = await applyMercadoPagoPaymentUpdate("184917529355");
    expect(result).toMatchObject({ updated: false, reason: "missing_expected_seller" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("notificação duplicada escreve uma vez e confirma uma única compra", async () => {
    await POST(notification());
    await POST(notification());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.db.order.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.db.nomaPurchaseIntentEvent.create).toHaveBeenCalledTimes(1);
  });

  it("nova versão aprovada avança evidência e bloqueia mediação antiga", async () => {
    await POST(notification());
    payment.date_last_updated = "2026-10-29T14:00:00Z";
    await POST(notification());
    Object.assign(payment, { status: "in_mediation", date_last_updated: "2026-10-29T13:00:00Z" });
    await POST(notification());
    expect(order.paymentStatus).toBe("APPROVED");
    expect(order.mercadoPagoPaymentUpdatedAt?.toISOString()).toBe("2026-10-29T14:00:00.000Z");
    expect(mocks.db.nomaPurchaseIntentEvent.create).toHaveBeenCalledTimes(1);
  });

  it("versões contraditórias com mesmo timestamp não alteram o pedido", async () => {
    await POST(notification());
    payment.status = "in_mediation";
    const response = await POST(notification());
    expect(await response.json()).toMatchObject({ updated: false, reason: "conflicting_payment_update" });
    expect(order.paymentStatus).toBe("APPROVED");
  });

  it("reconcilia evidência ausente de pedido legado sem repetir compra nem regredir expedição", async () => {
    Object.assign(order, { paymentStatus: "APPROVED", status: "SHIPPED", mercadoPagoPaymentId: "184917529355", paidAt: new Date(SOURCE_DATE) });
    expect(await inspectMercadoPagoPaymentReconciliation(order.publicOrderNumber, "184917529355")).toMatchObject({ ready: true });
    await POST(notification());
    expect(order.status).toBe("SHIPPED");
    expect(order.mercadoPagoPaymentStatus).toBe("approved");
    expect(mocks.db.nomaPurchaseIntentEvent.create).not.toHaveBeenCalled();
  });

  it("cancelamento de outra tentativa não cancela um pedido já pago", async () => {
    await POST(notification());
    Object.assign(payment, { id: 456, status: "cancelled", date_last_updated: "2026-10-29T14:00:00Z" });
    expect(await applyMercadoPagoPaymentUpdate("456")).toMatchObject({ updated: false, reason: "out_of_order_payment_update" });
    expect(order.paymentStatus).toBe("APPROVED");
  });

  it("tentativa cancelada não substitui outra tentativa pendente vinculada", async () => {
    Object.assign(order, { mercadoPagoPaymentId: "123", mercadoPagoPaymentStatus: "pending" });
    payment.status = "cancelled";
    expect(await applyMercadoPagoPaymentUpdate("184917529355")).toMatchObject({ updated: false, reason: "different_payment_in_progress" });
    expect(order.mercadoPagoPaymentId).toBe("123");
  });

  it("reembolso confirmado prevalece sobre aprovação antiga", async () => {
    await POST(notification());
    Object.assign(payment, { status: "refunded", date_last_updated: "2026-10-29T14:00:00Z" });
    await POST(notification());
    Object.assign(payment, { status: "approved", date_last_updated: SOURCE_DATE });
    await POST(notification());
    expect(order.status).toBe("REFUNDED");
    expect(canReleaseOrderForShipping(order as Parameters<typeof canReleaseOrderForShipping>[0])).toBe(false);
  });

  it("reembolso parcial posterior bloqueia expedição mesmo mantendo status approved na API", async () => {
    await POST(notification());
    Object.assign(payment, { status_detail: "partially_refunded", transaction_amount_refunded: 10, date_last_updated: "2026-10-29T14:00:00Z" });
    await POST(notification());
    expect(order.paymentStatus).toBe("REFUNDED");
    expect(canReleaseOrderForShipping(order as Parameters<typeof canReleaseOrderForShipping>[0])).toBe(false);
  });

  it("mediação nova bloqueia pedido aprovado e aprovação antiga não o reabre", async () => {
    await POST(notification());
    Object.assign(payment, { status: "in_mediation", date_last_updated: "2026-10-29T14:00:00Z" });
    await POST(notification());
    expect(order.paymentStatus).toBe("IN_PROCESS");
    Object.assign(payment, { status: "approved", date_last_updated: SOURCE_DATE });
    await POST(notification());
    expect(order.paymentStatus).toBe("IN_PROCESS");
  });

  it("resolver mediação de pedido já enviado não libera segunda expedição", async () => {
    await POST(notification());
    order.status = "SHIPPED";
    Object.assign(payment, { status: "in_mediation", date_last_updated: "2026-10-29T14:00:00Z" });
    await POST(notification());
    expect(order).toMatchObject({ paymentStatus: "IN_PROCESS", status: "SHIPPED" });
    Object.assign(payment, { status: "approved", date_last_updated: "2026-10-29T15:00:00Z" });
    await POST(notification());
    expect(order).toMatchObject({ paymentStatus: "APPROVED", status: "SHIPPED" });
    expect(canReleaseOrderForShipping(order as Parameters<typeof canReleaseOrderForShipping>[0])).toBe(false);
  });

  it("não perde conflito concorrente: responde 503 para permitir nova tentativa", async () => {
    mocks.db.order.updateMany.mockResolvedValue({ count: 0 });
    const response = await POST(notification());
    expect(response.status).toBe(503);
    expect(order.paymentStatus).toBe("PENDING");
  });

  it("API temporariamente indisponível: nenhuma escrita; reenvio confirma pela API", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "temporary" }, { status: 503 }));
    expect((await POST(notification())).status).toBe(500);
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
    expect((await POST(notification())).status).toBe(200);
    expect(order.paymentStatus).toBe("APPROVED");
  });

  it.each(["missing", "forged", "tampered_id"])("falsificação %s não chega à API ou banco", async (attack) => {
    const request = notification();
    if (attack === "missing") request.headers.delete("x-signature");
    if (attack === "forged") request.headers.set("x-signature", `ts=1793289600,v1=${"0".repeat(64)}`);
    const response = await POST(attack === "tampered_id" ? new NextRequest(request.url.replace("184917529355", "184917529356"), { method: "POST", headers: request.headers }) : request);
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("status forjado no corpo não substitui o status da API", async () => {
    payment.status = "cancelled";
    await POST(notification({ status: "approved", transaction_amount: 189 }));
    expect(order.status).toBe("CANCELLED");
  });

  it("dry-run de Pix expirado mostra cancelamento sem escrever", async () => {
    Object.assign(payment, { status: "cancelled", status_detail: "expired", transaction_details: { total_paid_amount: 0 } });
    expect(await inspectMercadoPagoPaymentReconciliation(order.publicOrderNumber, "184917529355")).toMatchObject({ ready: true, nextOrderStatus: "CANCELLED" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("busca por referência é somente descoberta e não confirma pagamento", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ paging: { total: 1 }, results: [payment] }));
    expect(await searchMercadoPagoPaymentIds(order.externalReference)).toEqual(["184917529355"]);
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("busca incompleta falha fechado", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ paging: { total: 101 }, results: [payment] }));
    await expect(searchMercadoPagoPaymentIds(order.externalReference)).rejects.toMatchObject({ code: "payment_search_incomplete" });
  });

  it("logs de erro não reproduzem texto potencialmente sensível do provedor", () => {
    const error = new MercadoPagoApiError("preference_create_failed", 400, { message: "sensitive-text", error: "sensitive-text", status: 400, cause: [] });
    expect(safeMercadoPagoErrorLog(error)).toEqual({ code: "preference_create_failed", status: 400 });
  });
});

function notification(extra: Record<string, unknown> = {}) {
  const ts = "1793289600";
  const signature = createHmac("sha256", secret).update(`id:184917529355;request-id:simulated-request;ts:${ts};`).digest("hex");
  return new NextRequest("https://noma.test/api/webhooks/mercado-pago?data.id=184917529355&type=payment", {
    method: "POST", headers: { "content-type": "application/json", "x-request-id": "simulated-request", "x-signature": `ts=${ts},v1=${signature}` },
    body: JSON.stringify({ type: "payment", data: { id: "184917529355" }, ...extra }),
  });
}
