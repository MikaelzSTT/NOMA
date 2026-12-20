import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {
    productMarketOffer: { findFirst: vi.fn() },
    order: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    shippingQuote: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    nomaPurchaseIntentEvent: { create: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return { ...actual, env: { ...actual.env, MERCADO_PAGO_SELLER_USER_ID: "654321" } };
});

import {
  ASSISTED_PURCHASE_THRESHOLD,
  applyMercadoPagoPaymentUpdate,
  createMercadoPagoCheckout,
  getPublicOrder,
  inspectMercadoPagoPaymentReconciliation,
  reconcileMercadoPagoReturn,
} from "@/lib/orders";
import { ASSISTED_PURCHASE_MINIMUM_BRL } from "@/lib/assisted-purchase-policy";
import { isMercadoPagoCheckoutUrl, verifyMercadoPagoWebhookSignature } from "@/lib/mercado-pago";
import type { MercadoPagoPayment, MercadoPagoPreferenceInput } from "@/lib/mercado-pago";

const ORDER_STATUS_SECRET = "order-status-test-secret-with-at-least-32-bytes";
const ORDER_STATUS_NONCE = Buffer.alloc(32, 7).toString("base64url");
const ORDER_STATUS_TOKEN = `noma_ord_${createHmac("sha256", ORDER_STATUS_SECRET)
  .update(`noma-order-status-v1:${ORDER_STATUS_NONCE}`)
  .digest("base64url")}`;
const ORDER_STATUS_TOKEN_HASH = createHash("sha256").update(ORDER_STATUS_TOKEN).digest("hex");

describe("Mercado Pago Checkout Pro NOMA", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture());
    mocks.db.order.findUnique.mockResolvedValue(null);
    mocks.db.order.create.mockImplementation(async ({ data }) => ({ id: "order-1", ...data }));
    mocks.db.order.update.mockImplementation(async ({ data }) => ({ ...orderFixture(), ...data }));
    mocks.db.order.updateMany.mockResolvedValue({ count: 1 });
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture());
    mocks.db.shippingQuote.update.mockResolvedValue(shippingQuoteFixture());
    mocks.db.nomaPurchaseIntentEvent.create.mockResolvedValue({ id: "event-1" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("checkout WEB preserva as paginas originais de retorno", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://return-gateway.example.test");
    const createPreference = vi.fn(async (_input: MercadoPagoPreferenceInput) => {
      void _input;
      return { id: "pref-1", init_point: mercadoPagoCheckoutUrl("checkout"), sandbox_init_point: undefined };
    });

    const result = await createMercadoPagoCheckout({
      productId: "product-1",
      offerId: "offer-1",
      variantId: "variant-1",
      quantity: 1,
      quoteId: "quote-1",
      destinationPostalCode: "01310-100",
      shippingAddress: shippingAddressFixture(),
      idempotencyKey: "idem-valid-0001",
      attributionCookie: "utm_source=google&gclid=abc123",
      sessionId: "session-1",
    }, {
      channel: "WEB",
      createPreference,
      now: new Date("2026-09-03T12:00:00.000Z"),
      orderStatusTokenSecret: ORDER_STATUS_SECRET,
    });

    expect(result).toMatchObject({
      type: "checkout",
      orderNumber: expect.stringMatching(/^BR/),
      redirectUrl: mercadoPagoCheckoutUrl("checkout"),
      statusAccessToken: expect.stringMatching(/^noma_ord_[A-Za-z0-9_-]{43}$/),
    });
    expect(mocks.db.order.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      market: "BR",
      currency: "BRL",
      productId: "product-1",
      offerId: "offer-1",
      variantId: "variant-1",
      unitPriceSnapshot: 1234.56,
      subtotal: 1234.56,
      shippingAmount: 120,
      shippingQuoteId: "quote-1",
      shippingServiceCode: "fixed",
      shippingServiceName: "Entrega",
      shippingEstimatedMinDays: 8,
      shippingEstimatedMaxDays: 12,
      destinationPostalCode: "01310100",
      buyerName: "Maria Silva",
      shippingAddress: shippingAddressFixture({ postalCode: "01310100" }),
      total: 1354.56,
      paymentProvider: "MERCADO_PAGO",
      paymentStatus: "PENDING",
      checkoutChannel: "WEB",
      orderStatusTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      orderStatusTokenNonce: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      utmSource: "google",
      gclid: "abc123",
    }) });
    const persistedOrder = mocks.db.order.create.mock.calls[0]?.[0]?.data;
    expect(persistedOrder).not.toHaveProperty("statusAccessToken");
    expect(JSON.stringify(persistedOrder)).not.toContain("noma_ord_");
    expect(createPreference).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({
        items: [expect.objectContaining({ unit_price: 1234.56, currency_id: "BRL", quantity: 1 })],
        shipments: { cost: 120, mode: "not_specified" },
        external_reference: expect.stringMatching(/^NOMA-BR/),
        notification_url: "https://return-gateway.example.test/api/webhooks/mercado-pago",
        back_urls: {
          success: expect.stringMatching(/^https:\/\/return-gateway\.example\.test\/br\/pedido\/BR[0-9A-F]{16}\/sucesso$/),
          pending: expect.stringMatching(/^https:\/\/return-gateway\.example\.test\/br\/pedido\/BR[0-9A-F]{16}\/pendente$/),
          failure: expect.stringMatching(/^https:\/\/return-gateway\.example\.test\/br\/pedido\/BR[0-9A-F]{16}\/falha$/),
        },
        auto_return: "approved",
        metadata: expect.objectContaining({ checkout_channel: "WEB" }),
      }),
    }));
  });

  it("checkout MOBILE usa somente a ponte HTTPS neutra", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://return-gateway.example.test");
    const createPreference = vi.fn(async () => ({
      id: "pref-mobile",
      init_point: mercadoPagoCheckoutUrl("mobile"),
      sandbox_init_point: undefined,
    }));

    const result = await baseCheckout(
      { idempotencyKey: "idem-mobile-valid-0001" },
      { channel: "MOBILE", createPreference },
    );

    expect(result).toMatchObject({ type: "checkout", redirectUrl: mercadoPagoCheckoutUrl("mobile") });
    expect(mocks.db.order.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ checkoutChannel: "MOBILE" }),
    });
    expect(createPreference).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({
        back_urls: {
          success: "https://return-gateway.example.test/mercado-pago/retorno",
          pending: "https://return-gateway.example.test/mercado-pago/retorno",
          failure: "https://return-gateway.example.test/mercado-pago/retorno",
        },
        auto_return: "approved",
        metadata: expect.objectContaining({ checkout_channel: "MOBILE" }),
      }),
    }));
  });

  it("rejeita oferta US nesse endpoint de dominio", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({ market: "US", currency: "USD" }));

    await expectCheckoutError("market_not_supported");
  });

  it("rejeita produto inexistente", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(null);

    await expectCheckoutError("product_unavailable");
  });

  it("rejeita variante inexistente", async () => {
    await expectCheckoutError("variant_unavailable", { variantId: "missing-variant" });
  });

  it("rejeita variante de outra oferta", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({
      variants: [{ ...variantFixture(), id: "variant-1", offerId: "other-offer" }],
    }));

    await expectCheckoutError("variant_unavailable");
  });

  it("rejeita produto inativo", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({ product: { ...productFixture(), active: false } }));

    await expectCheckoutError("product_unavailable");
  });

  it("ignora preco de produto e frete adulterado pelo navegador porque o input nao participa do calculo", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({
      shippingCost: null,
      estimatedDeliveryMinDays: null,
      estimatedDeliveryMaxDays: null,
      supplier: supplierFixture({ shippingStrategy: "TABLE", shippingActive: true, shippingCheckoutEnabled: true }),
    }));
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture({
      serviceCode: "br-region-table",
      serviceName: "Entrega",
      price: 169,
      estimatedMinDays: null,
      estimatedMaxDays: null,
      strategy: "TABLE",
    }));
    const createPreference = vi.fn(async (_input: MercadoPagoPreferenceInput) => {
      void _input;
      return { id: "pref-1", init_point: mercadoPagoCheckoutUrl("checkout"), sandbox_init_point: undefined };
    });
    const tamperedInput = {
      productId: "product-1",
      offerId: "offer-1",
      variantId: "variant-1",
      quantity: 1,
      quoteId: "quote-1",
      destinationPostalCode: "01310-100",
      shippingAddress: shippingAddressFixture(),
      idempotencyKey: "idem-price-0001",
      amount: 1,
      shippingPrice: 1,
    } as unknown as Parameters<typeof createMercadoPagoCheckout>[0];

    await createMercadoPagoCheckout(tamperedInput, {
      channel: "WEB",
      createPreference,
      now: new Date("2026-09-03T12:00:00.000Z"),
      orderStatusTokenSecret: ORDER_STATUS_SECRET,
    });

    const preferenceInput = createPreference.mock.calls[0]?.[0];
    expect(preferenceInput?.body.items[0]?.unit_price).toBe(1234.56);
    expect(preferenceInput?.body.shipments?.cost).toBe(169);
    expect(mocks.db.order.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      shippingAmount: 169,
      shippingServiceCode: "br-region-table",
      shippingEstimatedMinDays: null,
      shippingEstimatedMaxDays: null,
      total: 1403.56,
    }) });
  });

  it(">= R$ 10.000 entra em compra assistida", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({
      variants: [{ ...variantFixture(), salePrice: 10_000 }],
    }));

    const result = await baseCheckout();

    expect(result).toMatchObject({ type: "assisted_purchase", reason: "high_value" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("mantem R$ 9.999,99 no checkout automatico", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({
      variants: [{ ...variantFixture(), salePrice: 9_879.99 }],
    }));

    const result = await baseCheckout({ idempotencyKey: "idem-below-threshold-0001" });

    expect(result).toMatchObject({ type: "checkout" });
    expect(mocks.db.order.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ subtotal: 9_879.99, shippingAmount: 120, total: 9_999.99 }),
    });
  });

  it("ativa compra assistida quando o frete leva o total a R$ 10.000", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({
      shippingCost: 100,
      variants: [{ ...variantFixture(), salePrice: 9_900 }],
    }));
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture({ price: 100 }));

    const createPreference = vi.fn();
    const result = await baseCheckout(
      { idempotencyKey: "idem-shipping-threshold-0001" },
      { createPreference },
    );

    expect(result).toMatchObject({ type: "assisted_purchase", reason: "high_value" });
    expect(createPreference).not.toHaveBeenCalled();
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("retorna o WhatsApp ativo em uma estrutura validada", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({
      variants: [{ ...variantFixture(), salePrice: 10_000 }],
    }));

    const result = await baseCheckout({ idempotencyKey: "idem-assisted-url-0001" });

    expect(result).toMatchObject({
      type: "assisted_purchase",
      assistance: {
        channel: "whatsapp",
        url: "https://wa.me/5511993595887?text=Ol%C3%A1%2C%20vim%20pelo%20site%20da%20NOMA%20e%20gostaria%20de%20atendimento.",
      },
    });
  });

  it("usa a mesma constante de compra assistida em checkout e politica publica", () => {
    expect(ASSISTED_PURCHASE_THRESHOLD).toBe(ASSISTED_PURCHASE_MINIMUM_BRL);
    expect(ASSISTED_PURCHASE_THRESHOLD).toBe(10_000);
  });

  it("bloqueia checkout automatico quando frete nao esta cadastrado", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({ shippingCost: null }));

    const result = await baseCheckout();

    expect(result).toMatchObject({ type: "assisted_purchase", reason: "shipping_required" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("exige endereco completo antes do Mercado Pago", async () => {
    const result = await baseCheckout({ shippingAddress: null, idempotencyKey: "idem-address-required-0001" });

    expect(result).toMatchObject({ type: "error", code: "shipping_address_required" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("bloqueia quote expirada no checkout", async () => {
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture({ expiresAt: new Date("2026-09-03T11:59:59.000Z") }));

    const result = await baseCheckout({ idempotencyKey: "idem-expired-0001" }, { now: new Date("2026-09-03T12:00:00.000Z") });

    expect(result).toMatchObject({ type: "error", code: "shipping_quote_expired" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("bloqueia quote de outro produto", async () => {
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture({ offerId: "other-offer" }));

    const result = await baseCheckout({ idempotencyKey: "idem-other-offer-0001" });

    expect(result).toMatchObject({ type: "error", code: "shipping_quote_mismatch" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("bloqueia quote de outra variante", async () => {
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture({ variantId: "other-variant" }));

    const result = await baseCheckout({ idempotencyKey: "idem-other-variant-0001" });

    expect(result).toMatchObject({ type: "error", code: "shipping_quote_variant_mismatch" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("bloqueia quote de quantidade diferente", async () => {
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture({ quantity: 2 }));

    const result = await baseCheckout({ idempotencyKey: "idem-other-quantity-0001" });

    expect(result).toMatchObject({ type: "error", code: "shipping_quote_quantity_mismatch" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("bloqueia checkout quando recotacao muda o preco", async () => {
    mocks.db.productMarketOffer.findFirst.mockResolvedValue(offerFixture({ shippingCost: 130 }));

    const result = await baseCheckout({ idempotencyKey: "idem-shipping-changed-0001" });

    expect(result).toMatchObject({ type: "error", code: "shipping_quote_changed" });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("double click com mesma chave reaproveita pedido e URL existente", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ mercadoPagoCheckoutUrl: mercadoPagoCheckoutUrl("existing") }));

    const result = await baseCheckout({ idempotencyKey: "idem-double-0001" });

    expect(result).toEqual({
      type: "checkout",
      orderNumber: "BRORDER0001",
      redirectUrl: mercadoPagoCheckoutUrl("existing"),
      statusAccessToken: ORDER_STATUS_TOKEN,
    });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it.each([
    ["APPROVED", "PAID"],
    ["CANCELLED", "CANCELLED"],
    ["REFUNDED", "REFUNDED"],
  ])("nao reabre checkout %s/%s com a mesma chave", async (paymentStatus, status) => {
    const createPreference = vi.fn();
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      paymentStatus,
      status,
      mercadoPagoCheckoutUrl: mercadoPagoCheckoutUrl("existing"),
    }));

    const result = await baseCheckout(
      { idempotencyKey: `idem-closed-${paymentStatus}` },
      { createPreference },
    );

    expect(result).toMatchObject({ type: "error", code: "checkout_closed", status: 409 });
    expect(createPreference).not.toHaveBeenCalled();
  });

  it("trata endereco diferente como conflito de idempotencia", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      mercadoPagoCheckoutUrl: mercadoPagoCheckoutUrl("existing"),
      shippingAddress: shippingAddressFixture({ postalCode: "01310100", number: "999" }),
    }));

    const result = await baseCheckout({ idempotencyKey: "idem-address-conflict-0001" });

    expect(result).toMatchObject({ type: "error", code: "idempotency_conflict", status: 409 });
  });

  it("nao reaproveita a mesma chave de idempotencia entre WEB e MOBILE", async () => {
    const createPreference = vi.fn();
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      checkoutChannel: "WEB",
      mercadoPagoCheckoutUrl: mercadoPagoCheckoutUrl("web-existing"),
    }));

    const result = await baseCheckout(
      { idempotencyKey: "idem-cross-channel-0001" },
      { channel: "MOBILE", createPreference },
    );

    expect(result).toMatchObject({
      type: "error",
      code: "idempotency_channel_conflict",
      status: 409,
    });
    expect(createPreference).not.toHaveBeenCalled();
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("recupera corrida de criacao pela chave de idempotencia", async () => {
    const racedOrder = orderFixture({ mercadoPagoPreferenceId: null, mercadoPagoCheckoutUrl: null });
    const createPreference = vi.fn(async () => ({
      id: "pref-race",
      init_point: mercadoPagoCheckoutUrl("race"),
      sandbox_init_point: undefined,
    }));
    mocks.db.order.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(racedOrder);
    mocks.db.order.create.mockRejectedValueOnce({ code: "P2002" });

    const result = await baseCheckout(
      { idempotencyKey: "idem-race-0001" },
      { createPreference },
    );

    expect(result).toEqual({
      type: "checkout",
      orderNumber: "BRORDER0001",
      redirectUrl: mercadoPagoCheckoutUrl("race"),
      statusAccessToken: ORDER_STATUS_TOKEN,
    });
    expect(createPreference).toHaveBeenCalledTimes(1);
  });

  it("preserva o token depois de falha parcial e retry com a mesma chave", async () => {
    let createdOrder: Record<string, unknown> | null = null;
    mocks.db.order.create.mockImplementationOnce(async ({ data }) => {
      createdOrder = { id: "order-partial", ...data };
      return createdOrder;
    });
    const failedPreference = vi.fn().mockRejectedValueOnce(new Error("temporary_failure"));

    await expect(baseCheckout(
      { idempotencyKey: "idem-partial-failure-0001" },
      { createPreference: failedPreference },
    )).rejects.toThrow("temporary_failure");

    expect(createdOrder).not.toBeNull();
    const partialOrder = createdOrder as unknown as {
      orderStatusTokenNonce: string;
      orderStatusTokenHash: string;
    };
    const expectedToken = `noma_ord_${createHmac("sha256", ORDER_STATUS_SECRET)
      .update(`noma-order-status-v1:${partialOrder.orderStatusTokenNonce}`)
      .digest("base64url")}`;
    expect(partialOrder.orderStatusTokenHash).toBe(
      createHash("sha256").update(expectedToken).digest("hex"),
    );
    mocks.db.order.findUnique.mockResolvedValueOnce(createdOrder);
    mocks.db.shippingQuote.findUnique.mockResolvedValue(shippingQuoteFixture({
      expiresAt: new Date("2026-09-03T11:59:59.000Z"),
    }));
    const retry = await baseCheckout(
      { idempotencyKey: "idem-partial-failure-0001" },
      { createPreference: async () => ({
        id: "pref-retry",
        init_point: mercadoPagoCheckoutUrl("retry"),
        sandbox_init_point: undefined,
      }) },
    );

    expect(retry).toMatchObject({
      type: "checkout",
      orderNumber: expect.stringMatching(/^BR/),
      redirectUrl: mercadoPagoCheckoutUrl("retry"),
      statusAccessToken: expectedToken,
    });
    expect(mocks.db.shippingQuote.findUnique).toHaveBeenCalledTimes(1);
  });

  it("preserva checkout legado sem inventar token de acompanhamento", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      mercadoPagoCheckoutUrl: mercadoPagoCheckoutUrl("legacy"),
      orderStatusTokenHash: null,
      orderStatusTokenNonce: null,
    }));

    const result = await baseCheckout({ idempotencyKey: "idem-legacy-order-0001" });

    expect(result).toEqual({
      type: "checkout",
      orderNumber: "BRORDER0001",
      redirectUrl: mercadoPagoCheckoutUrl("legacy"),
    });
  });

  it("não cria pedido sem segredo seguro para a credencial", async () => {
    const result = await baseCheckout(
      { idempotencyKey: "idem-missing-token-secret-0001" },
      { orderStatusTokenSecret: "" },
    );

    expect(result).toMatchObject({ type: "error", code: "checkout_unavailable", status: 503 });
    expect(mocks.db.order.create).not.toHaveBeenCalled();
  });

  it("não emite novo token quando o segredo não corresponde ao hash persistido", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      mercadoPagoCheckoutUrl: mercadoPagoCheckoutUrl("existing"),
    }));

    const result = await baseCheckout(
      { idempotencyKey: "idem-wrong-token-secret-0001" },
      { orderStatusTokenSecret: "a-different-order-status-secret-with-32-bytes" },
    );

    expect(result).toMatchObject({ type: "error", code: "checkout_unavailable", status: 503 });
  });

  it("rejeita URL de checkout nao pertencente ao Mercado Pago", async () => {
    const result = await baseCheckout(
      { idempotencyKey: "idem-url-invalid-0001" },
      { createPreference: async () => ({ id: "pref-invalid", init_point: "https://evil.example/checkout", sandbox_init_point: undefined }) },
    );

    expect(result).toMatchObject({ type: "error", code: "invalid_checkout_url", status: 502 });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("nao devolve URL persistida fora da allowlist", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ mercadoPagoCheckoutUrl: "javascript:alert(1)" }));

    const result = await baseCheckout({ idempotencyKey: "idem-url-stored-invalid-0001" });

    expect(result).toMatchObject({ type: "error", code: "invalid_checkout_url", status: 502 });
  });

  it("webhook duplicado nao duplica evento de compra confirmada", async () => {
    mocks.db.order.findUnique
      .mockResolvedValueOnce(orderFixture({ paymentStatus: "PENDING" }))
      .mockResolvedValueOnce(orderFixture({ paymentStatus: "APPROVED", status: "PAID", mercadoPagoPaymentId: "123", mercadoPagoPaymentUpdatedAt: new Date("2026-09-03T12:00:00Z"), mercadoPagoPaymentStatus: "approved" }));
    mocks.db.order.update.mockImplementation(async ({ data }) => ({ ...orderFixture(), ...data }));
    const getPayment = vi.fn(async () => paymentFixture());

    await applyMercadoPagoPaymentUpdate("123", { getPayment });
    await applyMercadoPagoPaymentUpdate("123", { getPayment });

    expect(mocks.db.order.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.db.nomaPurchaseIntentEvent.create).toHaveBeenCalledTimes(1);
  });

  it("valida assinatura oficial do webhook com data.id, x-request-id e ts", () => {
    const secret = "webhook-secret-123";
    const manifest = "id:123;request-id:req-1;ts:1704908010;";
    const signature = createHmac("sha256", secret).update(manifest).digest("hex");

    expect(verifyMercadoPagoWebhookSignature({
      xSignature: `ts=1704908010,v1=${signature}`,
      xRequestId: "req-1",
      dataId: "123",
      secret,
    })).toEqual({ verified: true, reason: undefined });
    expect(verifyMercadoPagoWebhookSignature({
      xSignature: "ts=1704908010,v1=0000000000000000000000000000000000000000000000000000000000000000",
      xRequestId: "req-1",
      dataId: "123",
      secret,
    })).toMatchObject({ verified: false, reason: "signature_mismatch" });
  });

  it("valida timestamp em segundos e milissegundos sem impor TTL local", () => {
    const secret = "webhook-secret-123";
    const secondsTimestamp = "1704908010";
    const secondsManifest = `id:123;request-id:req-1;ts:${secondsTimestamp};`;
    const secondsSignature = createHmac("sha256", secret).update(secondsManifest).digest("hex");
    expect(verifyMercadoPagoWebhookSignature({
      xSignature: `ts=${secondsTimestamp},v1=${secondsSignature}`,
      xRequestId: "req-1",
      dataId: "123",
      secret,
    })).toEqual({ verified: true, reason: undefined });

    const millisecondsTimestamp = "1704908010000";
    const currentManifest = `id:123;request-id:req-1;ts:${millisecondsTimestamp};`;
    const currentSignature = createHmac("sha256", secret).update(currentManifest).digest("hex");
    expect(verifyMercadoPagoWebhookSignature({
      xSignature: `ts=${millisecondsTimestamp},v1=${currentSignature}`,
      xRequestId: "req-1",
      dataId: "123",
      secret,
    })).toEqual({ verified: true, reason: undefined });
  });

  it("aceita somente checkout HTTPS em dominio controlado pelo Mercado Pago", () => {
    expect(isMercadoPagoCheckoutUrl("https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=1")).toBe(true);
    expect(isMercadoPagoCheckoutUrl("https://sandbox.mercadopago.com/checkout/pay?pref_id=1")).toBe(true);
    expect(isMercadoPagoCheckoutUrl("http://www.mercadopago.com.br/checkout")).toBe(false);
    expect(isMercadoPagoCheckoutUrl("https://mercadopago.com.br.evil.example/checkout")).toBe(false);
    expect(isMercadoPagoCheckoutUrl("javascript:alert(1)")).toBe(false);
  });

  it("webhook com amount diferente nao aprova Order", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture());

    const result = await applyMercadoPagoPaymentUpdate("123", { getPayment: async () => paymentFixture({ transaction_amount: 1 }) });

    expect(result).toEqual({ updated: false, reason: "amount_mismatch" });
    expect(mocks.db.order.update).not.toHaveBeenCalled();
  });

  it("aceita produto de R$ 20 mais frete de R$ 169 sem comparar o produto com o total", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      subtotal: 20,
      shippingAmount: 169,
      total: 189,
    }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        transaction_amount: 20,
        shipping_amount: 169,
        transaction_details: { total_paid_amount: 189, overpaid_amount: 0 },
      }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "APPROVED", orderStatus: "PAID" });
  });

  it("aceita produto de R$ 189 sem frete quando o campo de frete vem zero", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      subtotal: 189,
      shippingAmount: 0,
      total: 189,
    }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        transaction_amount: 189,
        shipping_amount: 0,
        transaction_details: { total_paid_amount: 189, overpaid_amount: 0 },
      }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "APPROVED", orderStatus: "PAID" });
  });

  it("rejeita frete duplicado mesmo quando total_paid_amount fecha com o valor inflado", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      subtotal: 20,
      shippingAmount: 169,
      total: 189,
    }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        transaction_amount: 20,
        shipping_amount: 338,
        transaction_details: { total_paid_amount: 358, overpaid_amount: 0 },
      }),
    });

    expect(result).toEqual({ updated: false, reason: "shipping_amount_mismatch" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("aceita a composição quando total_paid_amount está ausente, sem usá-lo como autoridade", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      subtotal: 20,
      shippingAmount: 169,
      total: 189,
    }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        transaction_amount: 20,
        shipping_amount: 169,
        transaction_details: { overpaid_amount: 0 },
      }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "APPROVED" });
  });

  it("não usa juros do parcelamento para substituir a composição do pedido", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      subtotal: 20,
      shippingAmount: 169,
      total: 189,
    }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        transaction_amount: 20,
        shipping_amount: 169,
        transaction_details: {
          total_paid_amount: 198,
          installment_amount: 99,
          overpaid_amount: 0,
        },
      }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "APPROVED" });
  });

  it("rejeita pagamento insuficiente mesmo quando total_paid_amount não está disponível", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      subtotal: 20,
      shippingAmount: 169,
      total: 189,
    }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        transaction_amount: 19,
        shipping_amount: 169,
        transaction_details: { overpaid_amount: 0 },
      }),
    });

    expect(result).toEqual({ updated: false, reason: "amount_mismatch" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("aprova R$ 4.800,00 de subtotal mais R$ 149,90 de frete conferindo os tres valores", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      subtotal: 4800,
      shippingAmount: 149.9,
      total: 4949.9,
    }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        transaction_amount: 4800,
        shipping_amount: 149.9,
        transaction_details: { total_paid_amount: 4949.9, overpaid_amount: 0 },
      }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "APPROVED", orderStatus: "PAID" });
  });

  it("nao aprova pagamento com frete divergente", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture());

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ shipping_amount: 119 }),
    });

    expect(result).toEqual({ updated: false, reason: "shipping_amount_mismatch" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("aceita frete zero quando subtotal e total pago tambem fecham", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ shippingAmount: 0, total: 1234.56 }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        shipping_amount: 0,
        transaction_details: { total_paid_amount: 1234.56, overpaid_amount: 0 },
      }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "APPROVED" });
  });

  it("falha fechado quando os campos monetarios essenciais estao ausentes", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture());

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ shipping_amount: null }),
    });

    expect(result).toEqual({ updated: false, reason: "missing_payment_amounts" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("interrompe desconto cuja composicao monetaria nao esta comprovada", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture());

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ coupon_amount: 10, transaction_details: null }),
    });

    expect(result).toEqual({ updated: false, reason: "unsupported_payment_discount" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("webhook com currency diferente nao aprova Order", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture());

    const result = await applyMercadoPagoPaymentUpdate("123", { getPayment: async () => paymentFixture({ currency_id: "USD" }) });

    expect(result).toEqual({ updated: false, reason: "currency_mismatch" });
    expect(mocks.db.order.update).not.toHaveBeenCalled();
  });

  it("webhook de vendedor divergente nao aprova Order", async () => {
    const result = await applyMercadoPagoPaymentUpdate("123", {
      expectedCollectorId: "654321",
      getPayment: async () => paymentFixture({ collector_id: 999999 }),
    });

    expect(result).toEqual({ updated: false, reason: "seller_mismatch" });
    expect(mocks.db.order.findUnique).not.toHaveBeenCalled();
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("rejeita preference_id divergente quando o Payment o informa", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ mercadoPagoPreferenceId: "pref-expected" }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ preference_id: "pref-other" }),
    });

    expect(result).toEqual({ updated: false, reason: "preference_mismatch" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("falha fechado quando a API omite o sinal de ambiente do pagamento", async () => {
    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ live_mode: null }),
    });

    expect(result).toEqual({ updated: false, reason: "payment_environment_unknown" });
    expect(mocks.db.order.findUnique).not.toHaveBeenCalled();
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("webhook com external_reference invalida nao aprova Order", async () => {
    mocks.db.order.findUnique.mockResolvedValue(null);

    const result = await applyMercadoPagoPaymentUpdate("123", { getPayment: async () => paymentFixture({ external_reference: "NOMA-INVALID" }) });

    expect(result).toEqual({ updated: false, reason: "order_not_found" });
    expect(mocks.db.order.update).not.toHaveBeenCalled();
  });

  it("payment_id invalido nao consulta a API do Mercado Pago", async () => {
    const getPayment = vi.fn();

    const result = await applyMercadoPagoPaymentUpdate("payment-not-a-number", { getPayment });

    expect(result).toEqual({ updated: false, reason: "invalid_payment_id" });
    expect(getPayment).not.toHaveBeenCalled();
    expect(mocks.db.order.update).not.toHaveBeenCalled();
  });

  it("resposta da API com outro payment_id nao atualiza Order", async () => {
    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ id: 456 }),
    });

    expect(result).toEqual({ updated: false, reason: "payment_id_mismatch" });
    expect(mocks.db.order.update).not.toHaveBeenCalled();
  });

  it("fallback do retorno vincula payment_id ao external_reference do pedido", async () => {
    mocks.db.order.findUnique.mockResolvedValueOnce({
      externalReference: "NOMA-BRORDER0001",
      paymentStatus: "PENDING",
      mercadoPagoPaymentId: null,
    mercadoPagoPaymentUpdatedAt: null,
    mercadoPagoPaymentStatus: null,
    mercadoPagoPaymentStatusDetail: null,
    });

    const result = await reconcileMercadoPagoReturn("BRORDER0001", "123", {
      getPayment: async () => paymentFixture({ external_reference: "NOMA-BROTHERORDER" }),
    });

    expect(result).toEqual({ updated: false, reason: "external_reference_mismatch" });
    expect(mocks.db.order.update).not.toHaveBeenCalled();
  });

  it("inspecao operacional valida o pagamento exato sem escrita persistente", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      publicOrderNumber: "BR8AD83642A94F65C9",
      externalReference: "NOMA-BR8AD83642A94F65C9",
      subtotal: 4800,
      shippingAmount: 149.9,
      total: 4949.9,
    }));

    const result = await inspectMercadoPagoPaymentReconciliation("BR8AD83642A94F65C9", "184075794385", {
      expectedCollectorId: "654321",
      getPayment: async () => paymentFixture({
        id: 184075794385,
        external_reference: "NOMA-BR8AD83642A94F65C9",
        transaction_amount: 4800,
        shipping_amount: 149.9,
        transaction_details: { total_paid_amount: 4949.9, overpaid_amount: 0 },
      }),
    });

    expect(result).toMatchObject({
      ready: true,
      orderNumber: "BR8AD83642A94F65C9",
      paymentId: "184075794385",
      nextPaymentStatus: "APPROVED",
      nextOrderStatus: "PAID",
    });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
    expect(mocks.db.nomaPurchaseIntentEvent.create).not.toHaveBeenCalled();
  });

  it("success URL falsa nao marca pedido como pago", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ paymentStatus: "PENDING", status: "PENDING_PAYMENT" }));

    const order = await getPublicOrder("BRORDER0001", ORDER_STATUS_TOKEN);

    expect(order?.paymentStatus).toBe("PENDING");
    expect(mocks.db.order.update).not.toHaveBeenCalled();
  });

  it("não expõe o pedido web novo sem a credencial emitida no checkout", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture());

    await expect(getPublicOrder("BRORDER0001")).resolves.toBeNull();
    await expect(getPublicOrder("BRORDER0001", "noma_ord_invalid")).resolves.toBeNull();
    await expect(getPublicOrder("BRORDER0001", ORDER_STATUS_TOKEN)).resolves.toMatchObject({
      publicOrderNumber: "BRORDER0001",
      paymentStatus: "PENDING",
    });
  });

  it("pagamento aprovado corretamente atualiza Order", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ paymentStatus: "PENDING" }));
    mocks.db.order.update.mockImplementation(async ({ data }) => ({ ...orderFixture(), ...data }));

    const result = await applyMercadoPagoPaymentUpdate("123", { getPayment: async () => paymentFixture() });

    expect(result).toMatchObject({ updated: true, paymentStatus: "APPROVED", orderStatus: "PAID" });
    expect(mocks.db.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ mercadoPagoPaymentId: "123", paymentStatus: "APPROVED", status: "PAID", paidAt: expect.any(Date) }),
    }));
  });

  it("pagamento pending mantem pedido pendente usando o status real da API", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ paymentStatus: "PENDING" }));
    mocks.db.order.update.mockImplementation(async ({ data }) => ({ ...orderFixture(), ...data }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ status: "pending", date_approved: "" }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "PENDING", orderStatus: "PENDING_PAYMENT" });
    expect(mocks.db.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ mercadoPagoPaymentId: "123", paymentStatus: "PENDING", status: "PENDING_PAYMENT", paidAt: null }),
    }));
  });

  it("pagamento rejected persiste rejeicao sem marcar pedido como pago", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ paymentStatus: "PENDING" }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({ status: "rejected", date_approved: "" }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "REJECTED", orderStatus: "CANCELLED" });
    expect(mocks.db.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ paymentStatus: "REJECTED", status: "CANCELLED", paidAt: null }),
    }));
  });

  it.each(["pending", "in_process", "rejected", "cancelled"])(
    "nao regride pedido aprovado com webhook %s fora de ordem",
    async (status) => {
      mocks.db.order.findUnique.mockResolvedValue(orderFixture({
        paymentStatus: "APPROVED",
        status: "PAID",
        mercadoPagoPaymentId: "123",
        paidAt: new Date("2026-09-03T12:00:00.000Z"),
      }));

      const result = await applyMercadoPagoPaymentUpdate("123", {
        getPayment: async () => paymentFixture({ status, date_approved: "" }),
      });

      expect(result).toEqual({ updated: false, reason: "out_of_order_payment_update" });
      expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
    },
  );

  it("permite reembolso apenas para o pagamento aprovado vinculado", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      paymentStatus: "APPROVED",
      status: "PAID",
      mercadoPagoPaymentId: "123",
      paidAt: new Date("2026-09-03T12:00:00.000Z"),
    }));

    const refunded = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        status: "refunded",
        date_approved: "",
        transaction_amount_refunded: 1234.56,
      }),
      now: new Date("2026-09-04T12:00:00.000Z"),
    });

    expect(refunded).toMatchObject({ updated: true, paymentStatus: "REFUNDED", orderStatus: "REFUNDED" });
    expect(mocks.db.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ mercadoPagoPaymentId: "123", paymentStatus: "REFUNDED", status: "REFUNDED" }),
    }));
  });

  it("nao trata reembolso parcial ainda aprovado como pagamento integral", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ paymentStatus: "PENDING" }));

    const result = await applyMercadoPagoPaymentUpdate("123", {
      getPayment: async () => paymentFixture({
        status: "approved",
        status_detail: "partially_refunded",
        transaction_amount_refunded: 100,
      }),
    });

    expect(result).toMatchObject({ updated: true, paymentStatus: "REFUNDED", orderStatus: "REFUNDED" });
    expect(mocks.db.nomaPurchaseIntentEvent.create).not.toHaveBeenCalled();
  });

  it("ignora reembolso de outro payment_id depois de uma aprovacao", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({
      paymentStatus: "APPROVED",
      status: "PAID",
      mercadoPagoPaymentId: "123",
    }));

    const result = await applyMercadoPagoPaymentUpdate("456", {
      getPayment: async () => paymentFixture({ id: 456, status: "refunded" }),
    });

    expect(result).toEqual({ updated: false, reason: "out_of_order_payment_update" });
    expect(mocks.db.order.updateMany).not.toHaveBeenCalled();
  });

  it("repete leitura quando uma transicao concorrente vence a escrita condicional", async () => {
    mocks.db.order.findUnique
      .mockResolvedValueOnce(orderFixture({ paymentStatus: "PENDING" }))
      .mockResolvedValueOnce(orderFixture({ paymentStatus: "APPROVED", status: "PAID", mercadoPagoPaymentId: "123", mercadoPagoPaymentUpdatedAt: new Date("2026-09-03T12:00:00Z"), mercadoPagoPaymentStatus: "approved" }));
    mocks.db.order.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await applyMercadoPagoPaymentUpdate("123", { getPayment: async () => paymentFixture() });

    expect(result).toEqual({ updated: false, reason: "duplicate_payment_update" });
    expect(mocks.db.order.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.db.nomaPurchaseIntentEvent.create).not.toHaveBeenCalled();
  });
});

async function expectCheckoutError(code: string, overrides: Partial<Parameters<typeof createMercadoPagoCheckout>[0]> = {}) {
  const result = await baseCheckout(overrides);
  expect(result).toMatchObject({ type: "error", code });
  expect(mocks.db.order.create).not.toHaveBeenCalled();
}

function baseCheckout(
  overrides: Partial<Parameters<typeof createMercadoPagoCheckout>[0]> = {},
  context: Partial<Parameters<typeof createMercadoPagoCheckout>[1]> = {},
) {
  return createMercadoPagoCheckout({
    productId: "product-1",
    offerId: "offer-1",
    variantId: "variant-1",
    quantity: 1,
    quoteId: "quote-1",
    destinationPostalCode: "01310-100",
    shippingAddress: shippingAddressFixture(),
    idempotencyKey: "idem-base-0001",
    ...overrides,
  }, {
    channel: "WEB",
    now: new Date("2026-09-03T12:00:00.000Z"),
    createPreference: async () => ({ id: "pref-1", init_point: mercadoPagoCheckoutUrl("checkout"), sandbox_init_point: undefined }),
    orderStatusTokenSecret: ORDER_STATUS_SECRET,
    ...context,
  });
}

function offerFixture(overrides: Record<string, unknown> & { product?: Record<string, unknown>; supplier?: Record<string, unknown>; shippingCost?: number | null; variants?: Array<Record<string, unknown>> } = {}) {
  return {
    ...baseOffer(),
    ...overrides,
    product: overrides.product ?? productFixture(),
    variants: overrides.variants?.map((variant) => ({ ...variantFixture(), ...variant })) ?? [variantFixture()],
  };
}

function baseOffer() {
  return {
    id: "offer-1",
    productId: "product-1",
    market: "BR",
    supplierId: "supplier-1",
    supplierProductId: "supplier-product-1",
    sku: "SOFA-1",
    title: "Sofa Arco",
    slug: "sofa-arco",
    shortDescription: null,
    description: null,
    images: null,
    seoTitle: null,
    seoDescription: null,
    currency: "BRL",
    costPrice: 900,
    sellingPrice: 1300,
    compareAtPrice: null,
    discountPercent: null,
    stockQuantity: 3,
    availability: "AVAILABLE",
    shippingCost: 120,
    estimatedDelivery: null,
    estimatedDeliveryMinDays: 8,
    estimatedDeliveryMaxDays: 12,
    sourceUrl: null,
    active: true,
    featured: false,
    popularityScore: 0,
    manualPriceOverride: false,
    pricingRuleType: null,
    pricingRuleValue: null,
    internalNotes: null,
    syncStatus: "SYNCED",
    syncError: null,
    syncErrorAt: null,
    lastPriceSyncAt: null,
    lastStockSyncAt: null,
    lastSyncedAt: new Date("2026-09-03T12:00:00.000Z"),
    firstSeenAt: new Date("2026-09-03T12:00:00.000Z"),
    removedAt: null,
    createdAt: new Date("2026-09-03T12:00:00.000Z"),
    updatedAt: new Date("2026-09-03T12:00:00.000Z"),
    product: productFixture(),
    supplier: supplierFixture(),
    variants: [variantFixture()],
  };
}

function supplierFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "supplier-1",
    name: "Fornecedor",
    slug: "fornecedor",
    adapterKey: "mock-catalog",
    baseUrl: null,
    active: true,
    authorized: true,
    settings: {},
    credentialsEncrypted: null,
    shippingStrategy: "FIXED",
    shippingActive: true,
    shippingCheckoutEnabled: true,
    shippingOriginPostalCode: "04309011",
    shippingConfig: {},
    capabilities: [],
    supportedMarkets: ["BR"],
    syncCursor: null,
    lastSyncedAt: null,
    createdAt: new Date("2026-09-03T12:00:00.000Z"),
    updatedAt: new Date("2026-09-03T12:00:00.000Z"),
    ...overrides,
  };
}

function productFixture() {
  return {
    id: "product-1",
    supplierProductId: "supplier-product-1",
    supplierName: "Fornecedor",
    sku: "SOFA-1",
    canonicalHash: null,
    slug: "sofa-arco",
    title: "Sofa Arco",
    shortDescription: null,
    description: null,
    subcategory: null,
    costPrice: 900,
    sellingPrice: 1300,
    compareAtPrice: null,
    discountPercent: null,
    currency: "BRL",
    stock: 3,
    availability: "AVAILABLE",
    shippingCost: 120,
    estimatedDelivery: null,
    sourceUrl: null,
    attributes: {},
    source: "manual",
    active: true,
    featured: false,
    archivedAt: null,
    manualPriceOverride: false,
    pricingRuleType: null,
    pricingRuleValue: null,
    rating: null,
    reviewCount: null,
    installmentText: null,
    popularityScore: 0,
    internalNotes: null,
    syncStatus: "SYNCED",
    syncError: null,
    syncErrorAt: null,
    lastPriceSyncAt: null,
    lastStockSyncAt: null,
    lastSyncedAt: new Date("2026-09-03T12:00:00.000Z"),
    firstSeenAt: new Date("2026-09-03T12:00:00.000Z"),
    removedAt: null,
    createdAt: new Date("2026-09-03T12:00:00.000Z"),
    updatedAt: new Date("2026-09-03T12:00:00.000Z"),
    supplierId: "supplier-1",
    categoryId: "category-1",
    brandId: null,
  };
}

function variantFixture() {
  return {
    id: "variant-1",
    label: "Linho natural",
    sku: "SOFA-1-LINHO",
    attributes: { tecido: "Linho" },
    costPrice: 900,
    salePrice: 1234.56,
    compareAtPrice: null,
    manualPriceOverride: false,
    stock: 2,
    active: true,
    availability: "AVAILABLE",
    sourceUrl: null,
    imageUrl: null,
    isDefault: true,
    position: 0,
    createdAt: new Date("2026-09-03T12:00:00.000Z"),
    updatedAt: new Date("2026-09-03T12:00:00.000Z"),
    offerId: "offer-1",
  };
}

function orderFixture(overrides: Record<string, unknown> = {}) {
  return { ...baseOrder(), ...overrides };
}

function baseOrder() {
  return {
    id: "order-1",
    publicOrderNumber: "BRORDER0001",
    market: "BR",
    currency: "BRL",
    status: "PENDING_PAYMENT",
    paymentStatus: "PENDING",
    paymentProvider: "MERCADO_PAGO",
    productId: "product-1",
    offerId: "offer-1",
    variantId: "variant-1",
    productNameSnapshot: "Sofa Arco",
    productSlugSnapshot: "sofa-arco",
    variantNameSnapshot: "Linho natural",
    unitPriceSnapshot: 1234.56,
    quantity: 1,
    subtotal: 1234.56,
    shippingAmount: 120,
    shippingQuoteId: "quote-1",
    shippingServiceCode: "fixed",
    shippingServiceName: "Entrega",
    shippingEstimatedMinDays: 8,
    shippingEstimatedMaxDays: 12,
    destinationPostalCode: "01310100",
    total: 1354.56,
    buyerEmail: null,
    buyerName: null,
    buyerPhone: null,
    shippingAddress: shippingAddressFixture({ postalCode: "01310100" }),
    mercadoPagoPreferenceId: "pref-1",
    mercadoPagoPaymentId: null,
    mercadoPagoPaymentUpdatedAt: null,
    mercadoPagoPaymentStatus: null,
    mercadoPagoPaymentStatusDetail: null,
    mercadoPagoCheckoutUrl: null,
    externalReference: "NOMA-BRORDER0001",
    checkoutIdempotencyKey: "idem-base-0001",
    checkoutChannel: "WEB",
    orderStatusTokenHash: ORDER_STATUS_TOKEN_HASH,
    orderStatusTokenNonce: ORDER_STATUS_NONCE,
    sessionHash: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    gclid: null,
    referrer: null,
    createdAt: new Date("2026-09-03T12:00:00.000Z"),
    updatedAt: new Date("2026-09-03T12:00:00.000Z"),
    paidAt: null,
    cancelledAt: null,
    refundedAt: null,
  };
}

function shippingQuoteFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "quote-1",
    market: "BR",
    supplierId: "supplier-1",
    offerId: "offer-1",
    variantId: "variant-1",
    destinationPostalCode: "01310100",
    quantity: 1,
    serviceCode: "fixed",
    serviceName: "Entrega",
    price: 120,
    currency: "BRL",
    estimatedMinDays: 8,
    estimatedMaxDays: 12,
    strategy: "FIXED",
    adapterKey: "mock-catalog",
    rawResponse: {},
    expiresAt: new Date("2026-09-03T12:30:00.000Z"),
    createdAt: new Date("2026-09-03T12:00:00.000Z"),
    updatedAt: new Date("2026-09-03T12:00:00.000Z"),
    revalidatedAt: null,
    ...overrides,
  };
}

function shippingAddressFixture(overrides: Record<string, unknown> = {}) {
  return {
    recipientName: "Maria Silva",
    postalCode: "01310-100",
    street: "Avenida Paulista",
    number: "1000",
    complement: "Apto 101",
    neighborhood: "Bela Vista",
    city: "Sao Paulo",
    state: "SP",
    ...overrides,
  };
}

function mercadoPagoCheckoutUrl(label: string) {
  return `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${label}`;
}

function paymentFixture(overrides: Partial<MercadoPagoPayment> = {}): MercadoPagoPayment {
  return {
    id: 123,
    status: "approved",
    status_detail: "accredited",
    live_mode: true,
    collector_id: 654321,
    transaction_amount: 1234.56,
    shipping_amount: 120,
    transaction_amount_refunded: 0,
    coupon_amount: 0,
    transaction_details: {
      total_paid_amount: 1354.56,
      overpaid_amount: 0,
    },
    currency_id: "BRL",
    external_reference: "NOMA-BRORDER0001",
    date_approved: "2026-09-03T12:00:00.000Z",
    date_last_updated: "2026-09-03T12:00:00.000Z",
    ...overrides,
  };
}
