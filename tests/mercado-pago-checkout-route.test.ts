import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createCheckout: vi.fn(),
}));

vi.mock("@/lib/orders", () => ({
  createMercadoPagoCheckout: mocks.createCheckout,
  NOMA_TRAFFIC_ATTRIBUTION_COOKIE: "noma_attribution",
  NOMA_TRAFFIC_SESSION_COOKIE: "noma_session",
}));

vi.mock("@/lib/mercado-pago", () => ({
  safeMercadoPagoErrorLog: () => ({ code: "test_error" }),
}));

import { POST as postLegacyWeb } from "@/app/api/checkout/mercado-pago/route";
import { POST as postMobile } from "@/app/api/mobile/checkout/mercado-pago/route";
import { POST as postExplicitWeb } from "@/app/api/web/checkout/mercado-pago/route";
import { env } from "@/lib/env";

const originalMobileCheckoutEnabled = env.MERCADO_PAGO_MOBILE_CHECKOUT_ENABLED;

describe("rotas WEB e MOBILE do checkout Mercado Pago", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.MERCADO_PAGO_MOBILE_CHECKOUT_ENABLED = "false";
    (globalThis as unknown as { requestBuckets: Map<string, unknown> }).requestBuckets.clear();
  });

  afterEach(() => {
    env.MERCADO_PAGO_MOBILE_CHECKOUT_ENABLED = originalMobileCheckoutEnabled;
  });

  it("entrega o token apenas na resposta privada do checkout", async () => {
    mocks.createCheckout.mockResolvedValue({
      type: "checkout",
      orderNumber: "BRORDER0001",
      redirectUrl: "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=1",
      statusAccessToken: "noma_ord_test-token",
    });

    const response = await postExplicitWeb(checkoutRequest(
      "https://noma.test/api/web/checkout/mercado-pago",
      "MOBILE",
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("SameSite=lax");
    expect(response.headers.get("set-cookie")).not.toContain("Domain=");
    await expect(response.json()).resolves.toMatchObject({
      type: "checkout",
      orderNumber: "BRORDER0001",
      statusAccessToken: "noma_ord_test-token",
    });
    expect(mocks.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        productId: "product-1",
        offerId: "offer-1",
        idempotencyKey: "checkout-route-idempotency-0001",
      }),
      { channel: "WEB" },
    );
    expect(mocks.createCheckout.mock.calls[0]?.[0]).not.toHaveProperty("channel");
  });

  it("mantem a rota historica como WEB e cria cookie web", async () => {
    mocks.createCheckout.mockResolvedValue({
      type: "checkout",
      orderNumber: "BRORDER0002",
      redirectUrl: "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=2",
      statusAccessToken: "noma_ord_legacy-test-token",
    });

    const response = await postLegacyWeb(checkoutRequest(
      "https://noma.test/api/checkout/mercado-pago",
      "MOBILE",
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(mocks.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "checkout-route-idempotency-0001" }),
      { channel: "WEB" },
    );
    expect(mocks.createCheckout.mock.calls[0]?.[0]).not.toHaveProperty("channel");
  });

  it("bloqueia MOBILE no servidor antes de qualquer criacao comercial", async () => {
    const response = await postMobile(checkoutRequest(
      "https://noma.test/api/mobile/checkout/mercado-pago",
      "WEB",
    ));

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toMatchObject({ error: "mobile_checkout_disabled" });
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });

  it("quando liberada explicitamente no servidor, MOBILE usa a rota propria sem cookie WEB", async () => {
    env.MERCADO_PAGO_MOBILE_CHECKOUT_ENABLED = "true";
    mocks.createCheckout.mockResolvedValue({
      type: "checkout",
      orderNumber: "BRORDER0003",
      redirectUrl: "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=3",
      statusAccessToken: "noma_ord_mobile-test-token",
    });

    const response = await postMobile(checkoutRequest(
      "https://noma.test/api/mobile/checkout/mercado-pago",
      "WEB",
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(mocks.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "checkout-route-idempotency-0001" }),
      { channel: "MOBILE" },
    );
  });

  it("recusa entregar credencial de checkout por HTTP fora do desenvolvimento local", async () => {
    const response = await postExplicitWeb(checkoutRequest("http://noma.test/api/web/checkout/mercado-pago"));

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.json()).resolves.toMatchObject({ error: "https_required" });
    expect(mocks.createCheckout).not.toHaveBeenCalled();
  });
});

function checkoutRequest(url: string, untrustedChannel?: "WEB" | "MOBILE") {
  return new NextRequest(new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "checkout-route-idempotency-0001",
      "x-forwarded-for": "203.0.113.21",
    },
    body: JSON.stringify({
      productId: "product-1",
      offerId: "offer-1",
      variantId: "variant-1",
      quantity: 1,
      quoteId: "quote-1",
      destinationPostalCode: "01310-100",
      shippingAddress: {
        recipientName: "Maria Silva",
        postalCode: "01310-100",
        street: "Avenida Paulista",
        number: "1000",
        neighborhood: "Bela Vista",
        city: "Sao Paulo",
        state: "SP",
      },
      ...(untrustedChannel ? { channel: untrustedChannel } : {}),
    }),
  }));
}
