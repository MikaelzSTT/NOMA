import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  applyPaymentUpdate: vi.fn(),
  verifySignature: vi.fn(),
}));

vi.mock("@/lib/orders", () => ({
  applyMercadoPagoPaymentUpdate: mocks.applyPaymentUpdate,
}));

vi.mock("@/lib/mercado-pago", () => ({
  safeMercadoPagoErrorLog: (error: unknown) => ({
    code: error && typeof error === "object" && "code" in error ? String(error.code) : "unknown",
  }),
  verifyMercadoPagoWebhookSignature: mocks.verifySignature,
}));

import { POST } from "@/app/api/webhooks/mercado-pago/route";

describe("Mercado Pago webhook route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.verifySignature.mockReturnValue({ verified: true, reason: undefined });
    mocks.applyPaymentUpdate.mockResolvedValue({
      updated: true,
      orderNumber: "BRORDER0001",
      paymentStatus: "APPROVED",
      orderStatus: "PAID",
    });
  });

  it("processa webhook moderno assinado", async () => {
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=123&type=payment",
      { type: "payment", action: "payment.updated", data: { id: "123" } },
      { "x-signature": "ts=1,v1=abc", "x-request-id": "req-1" },
    ));

    expect(response.status).toBe(200);
    expect(mocks.verifySignature).toHaveBeenCalledWith({
      xSignature: "ts=1,v1=abc",
      xRequestId: "req-1",
      dataId: "123",
    });
    expect(mocks.applyPaymentUpdate).toHaveBeenCalledWith("123");
    await expect(response.json()).resolves.toMatchObject({ received: true, updated: true });
  });

  it("rejeita notificacao sem o data.id oficial mesmo com id legado", async () => {
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?id=456&topic=payment&status=approved",
      undefined,
    ));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ received: false, reason: "missing_data_id" });
    expect(mocks.verifySignature).not.toHaveBeenCalled();
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("nao usa body.data.id como substituto do data.id da query", async () => {
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?type=payment",
      { type: "payment", data: { id: "789" } },
    ));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ received: false, reason: "missing_data_id" });
    expect(mocks.verifySignature).not.toHaveBeenCalled();
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("rejeita data.id duplicado na query antes da validacao", async () => {
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=789&data.id=789&type=payment",
      { type: "payment", data: { id: "789" } },
    ));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ received: false, reason: "duplicate_data_id" });
    expect(mocks.verifySignature).not.toHaveBeenCalled();
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("rejeita data.id divergente entre query e body", async () => {
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=789&type=payment",
      { type: "payment", data: { id: "790" } },
    ));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ received: false, reason: "payment_id_mismatch" });
    expect(mocks.verifySignature).not.toHaveBeenCalled();
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("sem segredo configurado falha fechado antes da consulta autenticada", async () => {
    mocks.verifySignature.mockReturnValue({ verified: false, reason: "missing_secret" });
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=790&type=payment",
      {},
      { "x-request-id": "req-without-signature" },
    ));

    expect(response.status).toBe(503);
    expect(mocks.verifySignature).toHaveBeenCalledWith({
      xSignature: null,
      xRequestId: "req-without-signature",
      dataId: "790",
    });
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("rejeita webhook moderno sem assinatura quando o segredo esta configurado", async () => {
    mocks.verifySignature.mockReturnValue({ verified: false, reason: "missing_signature_parts" });

    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=791&type=payment",
      { type: "payment", data: { id: "791" } },
    ));

    expect(response.status).toBe(401);
    expect(mocks.verifySignature).toHaveBeenCalled();
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("rejeita timestamp de assinatura invalido antes da consulta autenticada", async () => {
    mocks.verifySignature.mockReturnValue({ verified: false, reason: "invalid_signature_timestamp" });

    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=792&type=payment",
      { type: "payment", data: { id: "792" } },
      { "x-signature": "ts=not-a-timestamp,v1=old", "x-request-id": "req-old" },
    ));

    expect(response.status).toBe(401);
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("valida a assinatura antes de ignorar notificacoes que nao sao payment", async () => {
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=merchant-order-1&type=merchant_order",
      { type: "merchant_order", data: { id: "merchant-order-1" } },
      { "x-signature": "ts=1,v1=abc", "x-request-id": "req-merchant-order" },
    ));

    expect(response.status).toBe(200);
    expect(mocks.verifySignature).toHaveBeenCalledWith({
      xSignature: "ts=1,v1=abc",
      xRequestId: "req-merchant-order",
      dataId: "merchant-order-1",
    });
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ received: true, ignored: true });
  });

  it("rejeita notificacao nao-payment sem assinatura", async () => {
    mocks.verifySignature.mockReturnValue({ verified: false, reason: "missing_signature_parts" });

    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=merchant-order-2&type=merchant_order",
      { type: "merchant_order", data: { id: "merchant-order-2" } },
    ));

    expect(response.status).toBe(401);
    expect(mocks.verifySignature).toHaveBeenCalled();
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });

  it("rejeita payment_id invalido antes de consultar o Mercado Pago", async () => {
    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=not-a-payment&type=payment",
      {},
    ));

    expect(response.status).toBe(400);
    expect(mocks.verifySignature).not.toHaveBeenCalled();
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({ received: false, reason: "invalid_payment_id" });
  });

  it("nao faz fallback quando headers de assinatura estao presentes mas invalidos", async () => {
    mocks.verifySignature.mockReturnValue({ verified: false, reason: "signature_mismatch" });

    const response = await POST(webhookRequest(
      "https://noma.test/api/webhooks/mercado-pago?data.id=123&type=payment",
      { type: "payment", data: { id: "123" } },
      { "x-signature": "ts=1,v1=invalid", "x-request-id": "req-1" },
    ));

    expect(response.status).toBe(401);
    expect(mocks.applyPaymentUpdate).not.toHaveBeenCalled();
  });
});

function webhookRequest(url: string, body?: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }));
}
