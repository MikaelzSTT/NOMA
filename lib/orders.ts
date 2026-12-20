import "server-only";

import { createHash, randomBytes } from "node:crypto";
import type { Order, OrderStatus, PaymentStatus, Prisma } from "@/generated/prisma/client";
import { assistedPurchaseContact, type AssistedPurchaseContact } from "@/lib/assisted-purchase-contact";
import { ASSISTED_PURCHASE_MINIMUM_BRL } from "@/lib/assisted-purchase-policy";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import {
  createMercadoPagoPreference,
  getMercadoPagoPayment,
  isMercadoPagoCheckoutUrl,
  type MercadoPagoPayment,
} from "@/lib/mercado-pago";
import { MERCADO_PAGO_MOBILE_RETURN_PATH } from "@/lib/mercado-pago-return-contract";
import { NOMA_TRAFFIC_ATTRIBUTION_COOKIE, NOMA_TRAFFIC_SESSION_COOKIE, purchaseAttributionFromCookie } from "@/lib/noma-traffic";
import {
  createOrderStatusCredential,
  matchesOrderStatusToken,
  recoverOrderStatusToken,
} from "@/lib/order-status";
import { resolveBrazilianStateFromPostalCode } from "@/lib/shipping/br-postal-code";
import { normalizeBrazilianPostalCode, revalidateShippingQuote, shippingOfferInclude } from "@/lib/shipping/engine";
import { ShippingQuoteError, type NormalizedShippingQuote, type ShippingAdapter, type ShippingStrategyCode } from "@/lib/shipping/types";
import { absoluteUrl } from "@/lib/utils";

const MAX_CHECKOUT_QUANTITY = 5;
const CHECKOUT_CLOSED_PAYMENT_STATUSES: PaymentStatus[] = ["APPROVED", "CANCELLED", "REFUNDED"];
const CHECKOUT_CLOSED_ORDER_STATUSES: OrderStatus[] = ["PAID", "PROCESSING", "SHIPPED", "DELIVERED", "CANCELLED", "REFUNDED"];
const PAYMENT_UPDATE_MAX_ATTEMPTS = 3;

type CheckoutInput = {
  productId: string;
  offerId: string;
  variantId?: string | null;
  quantity: number;
  quoteId?: string | null;
  destinationPostalCode?: string | null;
  shippingAddress?: ShippingAddressInput | null;
  idempotencyKey: string;
  attributionCookie?: string | null;
  sessionId?: string | null;
};

type CheckoutContext = {
  channel: MercadoPagoCheckoutChannel;
  createPreference?: typeof createMercadoPagoPreference;
  now?: Date;
  shippingAdapters?: Partial<Record<ShippingStrategyCode, ShippingAdapter>>;
  orderStatusTokenSecret?: string;
};

export type MercadoPagoCheckoutChannel = "WEB" | "MOBILE";

type WebhookContext = {
  getPayment?: typeof getMercadoPagoPayment;
  now?: Date;
  expectedExternalReference?: string;
  expectedCollectorId?: string;
};

type ShippingAddressInput = {
  recipientName?: string | null;
  postalCode?: string | null;
  street?: string | null;
  number?: string | null;
  complement?: string | null;
  neighborhood?: string | null;
  city?: string | null;
  state?: string | null;
};

type NormalizedShippingAddress = {
  recipientName: string;
  postalCode: string;
  street: string;
  number: string;
  complement: string | null;
  neighborhood: string;
  city: string;
  state: string;
};

export type CheckoutResult =
  | { type: "checkout"; orderNumber: string; redirectUrl: string; statusAccessToken?: string }
  | {
    type: "assisted_purchase";
    reason: "high_value" | "shipping_required";
    message: string;
    assistance: AssistedPurchaseContact;
  }
  | { type: "error"; code: string; status: number; message: string };

type OfferForCheckout = Prisma.ProductMarketOfferGetPayload<{
  include: typeof shippingOfferInclude;
}>;

export async function createMercadoPagoCheckout(input: CheckoutInput, context: CheckoutContext): Promise<CheckoutResult> {
  const channel = context.channel;
  const quantity = normalizeQuantity(input.quantity);
  if (!quantity) return publicError("invalid_quantity", 400, "Quantidade invalida.");
  const idempotencyKey = sanitizeText(input.idempotencyKey, 120);
  if (!idempotencyKey || idempotencyKey.length < 12) return publicError("invalid_idempotency_key", 400, "Requisicao invalida.");

  const offer = await db.productMarketOffer.findFirst({
    where: { id: sanitizeText(input.offerId, 120) ?? "", productId: sanitizeText(input.productId, 120) ?? "" },
    include: shippingOfferInclude,
  });
  const validation = validateOfferForCheckout(offer, input.variantId);
  if (validation.type !== "valid") return validation.result;

  const { variant, unitPrice, stock } = validation;
  const statusTokenSecret = context.orderStatusTokenSecret ?? env.ORDER_STATUS_TOKEN_SECRET;
  let order = await db.order.findUnique({ where: { checkoutIdempotencyKey: idempotencyKey } });
  if (order) {
    if (order.checkoutChannel !== channel) {
      return publicError("idempotency_channel_conflict", 409, "Esta tentativa de compra pertence a outro canal.");
    }
    const shippingAddress = checkoutShippingAddress(input);
    if (shippingAddress.type === "error") return shippingAddress.result;
    const expectedOrder = {
      offer: offer!,
      variantId: variant?.id ?? null,
      quantity,
      shippingQuoteId: sanitizeText(input.quoteId, 120) ?? "",
      shippingAddress: shippingAddress.value,
    };
    const existingResult = resultForExistingCheckout(order, expectedOrder, channel, statusTokenSecret);
    if (existingResult) return existingResult;
  } else {
    const subtotal = roundMoney(unitPrice * quantity);
    if (subtotal >= ASSISTED_PURCHASE_MINIMUM_BRL) {
      return assisted("high_value", "Esta compra precisa de atendimento personalizado.");
    }
    if (stock != null && quantity > stock) return publicError("insufficient_stock", 409, "Estoque indisponivel para a quantidade solicitada.");

    const normalizedAddress = checkoutShippingAddress(input);
    if (normalizedAddress.type === "error") return normalizedAddress.result;
    const shippingAddress = normalizedAddress.value;

    let shippingQuote: NormalizedShippingQuote;
    try {
      shippingQuote = await revalidateShippingQuote({
        quoteId: input.quoteId ?? "",
        offer: offer!,
        variant,
        destinationPostalCode: shippingAddress.postalCode,
        quantity,
      }, { now: context.now, adapters: context.shippingAdapters });
    } catch (error) {
      if (error instanceof ShippingQuoteError) {
        if (["shipping_quote_required", "shipping_quote_unavailable", "shipping_adapter_unavailable"].includes(error.code)) {
          return assisted("shipping_required", "Esta compra precisa de atendimento para confirmar o frete.");
        }
        return publicError(error.code, error.status, error.message);
      }
      throw error;
    }

    const shippingAmount = roundMoney(shippingQuote.price);
    const total = roundMoney(subtotal + shippingAmount);
    if (total >= ASSISTED_PURCHASE_MINIMUM_BRL) {
      return assisted("high_value", "Esta compra precisa de atendimento personalizado.");
    }
    const expectedOrder = {
      offer: offer!,
      variantId: variant?.id ?? null,
      quantity,
      shippingQuoteId: shippingQuote.quoteId,
      shippingAddress,
    };
    if (!statusTokenSecret) {
      return publicError("checkout_unavailable", 503, "Nao foi possivel iniciar o checkout agora.");
    }
    let statusCredential: ReturnType<typeof createOrderStatusCredential>;
    try {
      statusCredential = createOrderStatusCredential(statusTokenSecret);
    } catch {
      return publicError("checkout_unavailable", 503, "Nao foi possivel iniciar o checkout agora.");
    }
    try {
      order = await createPendingOrder({
        offer: offer!,
        variant,
        unitPrice,
        quantity,
        subtotal,
        shippingAmount,
        shippingQuote,
        shippingAddress,
        total,
        idempotencyKey,
        checkoutChannel: channel,
        orderStatusTokenHash: statusCredential.tokenHash,
        orderStatusTokenNonce: statusCredential.nonce,
        attributionCookie: input.attributionCookie,
        sessionId: input.sessionId,
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      order = await db.order.findUnique({ where: { checkoutIdempotencyKey: idempotencyKey } });
      if (!order) throw error;
      const racedResult = resultForExistingCheckout(order, expectedOrder, channel, statusTokenSecret);
      if (racedResult) return racedResult;
    }
  }

  const preference = await (context.createPreference ?? createMercadoPagoPreference)({
    idempotencyKey,
    body: buildPreferenceBody(order, offer!, variant, channel),
  });
  if (!isMercadoPagoCheckoutUrl(preference.init_point)) {
    return publicError("invalid_checkout_url", 502, "Nao foi possivel iniciar o checkout agora.");
  }

  const saved = await db.order.updateMany({
    where: {
      id: order.id,
      paymentStatus: { notIn: CHECKOUT_CLOSED_PAYMENT_STATUSES },
      status: { notIn: CHECKOUT_CLOSED_ORDER_STATUSES },
    },
    data: {
      mercadoPagoPreferenceId: preference.id,
      mercadoPagoCheckoutUrl: preference.init_point,
    },
  });
  if (saved.count !== 1) {
    return publicError("checkout_closed", 409, "Este pedido nao aceita mais pagamentos.");
  }

  return checkoutResult(order, preference.init_point, statusTokenSecret);
}

export async function getPublicOrder(publicOrderNumber: string, statusAccessToken?: string | null) {
  const orderNumber = sanitizeText(publicOrderNumber, 32);
  if (!orderNumber) return null;
  const order = await db.order.findUnique({
    where: { publicOrderNumber: orderNumber },
    select: {
      publicOrderNumber: true,
      market: true,
      currency: true,
      status: true,
      paymentStatus: true,
      paymentProvider: true,
      productNameSnapshot: true,
      variantNameSnapshot: true,
      quantity: true,
      subtotal: true,
      shippingAmount: true,
      total: true,
      mercadoPagoPaymentId: true,
      createdAt: true,
      paidAt: true,
      cancelledAt: true,
      refundedAt: true,
      orderStatusTokenHash: true,
    },
  });
  if (!order) return null;
  if (
    order.orderStatusTokenHash
    && !matchesOrderStatusToken(order.orderStatusTokenHash, statusAccessToken)
  ) {
    return null;
  }
  const { orderStatusTokenHash: _orderStatusTokenHash, ...publicOrder } = order;
  void _orderStatusTokenHash;
  return publicOrder;
}

export async function applyMercadoPagoPaymentUpdate(paymentId: string, context: WebhookContext = {}) {
  const normalizedPaymentId = normalizeMercadoPagoPaymentId(paymentId);
  if (!normalizedPaymentId) return { updated: false, reason: "invalid_payment_id" as const };

  const payment = await (context.getPayment ?? getMercadoPagoPayment)(normalizedPaymentId);
  if (String(payment.id) !== normalizedPaymentId) {
    return { updated: false, reason: "payment_id_mismatch" as const };
  }
  const externalReference = payment.external_reference;
  if (typeof externalReference !== "string" || externalReference.length > 80 || externalReference !== sanitizeText(externalReference, 80)) {
    return { updated: false, reason: "invalid_external_reference" as const };
  }
  if (!externalReference) return { updated: false, reason: "missing_external_reference" as const };
  if (context.expectedExternalReference && externalReference !== context.expectedExternalReference) {
    return { updated: false, reason: "external_reference_mismatch" as const };
  }
  const expectedCollectorId = context.expectedCollectorId
    ?? env.MERCADO_PAGO_SELLER_USER_ID
    ?? env.MERCADO_PAGO_TEST_SELLER_USER_ID;
  const collectorId = normalizeMercadoPagoIdentifier(payment.collector_id);
  if (!expectedCollectorId) return { updated: false, reason: "missing_expected_seller" as const };
  if (!collectorId || collectorId !== expectedCollectorId) {
    return { updated: false, reason: "seller_mismatch" as const };
  }
  if (typeof payment.live_mode !== "boolean") {
    return { updated: false, reason: "payment_environment_unknown" as const };
  }
  if (payment.live_mode !== (env.MERCADO_PAGO_CREDENTIAL_ENVIRONMENT !== "test")) {
    return { updated: false, reason: "payment_environment_mismatch" as const };
  }

  const next = statusFromMercadoPago(payment);
  if (!next) return { updated: false, reason: "unsupported_payment_status" as const };
  const paymentUpdatedAt = paymentSourceDate(payment);
  if (!paymentUpdatedAt) return { updated: false, reason: "missing_payment_update_date" as const };
  const now = context.now ?? new Date();
  for (let attempt = 0; attempt < PAYMENT_UPDATE_MAX_ATTEMPTS; attempt += 1) {
    const order = await db.order.findUnique({ where: { externalReference } });
    if (!order) return { updated: false, reason: "order_not_found" as const };
    const preferenceValidation = validateMercadoPagoPreference(order, payment);
    if (!preferenceValidation.valid) return { updated: false, reason: preferenceValidation.reason };
    if (order.currency !== "BRL" || payment.currency_id !== "BRL" || order.currency !== payment.currency_id) {
      return { updated: false, reason: "currency_mismatch" as const };
    }
    const sourceValidation = validatePaymentSourceOrder(order, payment, normalizedPaymentId);
    if (!sourceValidation.valid) return { updated: false, reason: sourceValidation.reason };
    const amountValidation = next.paymentStatus === "APPROVED"
      ? validateMercadoPagoAmounts(order, payment) : { valid: true } as const;
    if (!amountValidation.valid) return { updated: false, reason: amountValidation.reason };

    const transition = resolveVersionedPaymentTransition(order, next, normalizedPaymentId, payment);
    if (!transition.apply) return { updated: false, reason: transition.reason };

    const updated = {
      ...order,
      mercadoPagoPaymentId: normalizedPaymentId,
      paymentStatus: next.paymentStatus,
      status: nextOrderStatusForPayment(order, next),
      mercadoPagoPaymentUpdatedAt: paymentUpdatedAt,
      mercadoPagoPaymentStatus: payment.status,
      mercadoPagoPaymentStatusDetail: payment.status_detail?.slice(0, 100) ?? null,
      paidAt: next.paymentStatus === "APPROVED" ? order.paidAt ?? approvedDate(payment) ?? now : order.paidAt,
      cancelledAt: next.orderStatus === "CANCELLED" ? order.cancelledAt ?? now : order.cancelledAt,
      refundedAt: next.orderStatus === "REFUNDED" ? order.refundedAt ?? now : order.refundedAt,
    };
    const write = await db.order.updateMany({
      where: {
        id: order.id,
        status: order.status,
        paymentStatus: order.paymentStatus,
        mercadoPagoPaymentId: order.mercadoPagoPaymentId,
        mercadoPagoPaymentUpdatedAt: order.mercadoPagoPaymentUpdatedAt,
        updatedAt: order.updatedAt,
      },
      data: {
        mercadoPagoPaymentId: updated.mercadoPagoPaymentId,
        mercadoPagoPaymentUpdatedAt: updated.mercadoPagoPaymentUpdatedAt,
        mercadoPagoPaymentStatus: updated.mercadoPagoPaymentStatus,
        mercadoPagoPaymentStatusDetail: updated.mercadoPagoPaymentStatusDetail,
        paymentStatus: updated.paymentStatus,
        status: updated.status,
        paidAt: updated.paidAt,
        cancelledAt: updated.cancelledAt,
        refundedAt: updated.refundedAt,
      },
    });
    if (write.count !== 1) continue;

    if (next.paymentStatus === "APPROVED" && order.paymentStatus !== "APPROVED") {
      await recordPurchaseConfirmed(updated);
    }

    return { updated: true, orderNumber: updated.publicOrderNumber, paymentStatus: updated.paymentStatus, orderStatus: updated.status };
  }

  return { updated: false, reason: "concurrent_payment_update" as const };
}

export async function reconcileMercadoPagoReturn(
  publicOrderNumber: string,
  paymentId: string,
  context: WebhookContext = {},
) {
  const orderNumber = sanitizeText(publicOrderNumber, 32);
  const normalizedPaymentId = normalizeMercadoPagoPaymentId(paymentId);
  if (!orderNumber) return { updated: false, reason: "invalid_order_number" as const };
  if (!normalizedPaymentId) return { updated: false, reason: "invalid_payment_id" as const };

  const order = await db.order.findUnique({
    where: { publicOrderNumber: orderNumber },
    select: {
      externalReference: true,
      paymentStatus: true,
      mercadoPagoPaymentId: true,
    },
  });
  if (!order) return { updated: false, reason: "order_not_found" as const };
  if (order.paymentStatus === "APPROVED" && order.mercadoPagoPaymentId) {
    return { updated: false, reason: "already_approved" as const };
  }

  return applyMercadoPagoPaymentUpdate(normalizedPaymentId, {
    ...context,
    expectedExternalReference: order.externalReference,
  });
}

export async function inspectMercadoPagoPaymentReconciliation(
  publicOrderNumber: string,
  paymentId: string,
  context: WebhookContext = {},
) {
  const orderNumber = sanitizeText(publicOrderNumber, 32);
  const normalizedPaymentId = normalizeMercadoPagoPaymentId(paymentId);
  if (!orderNumber) return { ready: false, reason: "invalid_order_number" as const };
  if (!normalizedPaymentId) return { ready: false, reason: "invalid_payment_id" as const };

  const order = await db.order.findUnique({ where: { publicOrderNumber: orderNumber } });
  if (!order) return { ready: false, reason: "order_not_found" as const };
  const payment = await (context.getPayment ?? getMercadoPagoPayment)(normalizedPaymentId);
  if (String(payment.id) !== normalizedPaymentId) {
    return { ready: false, reason: "payment_id_mismatch" as const };
  }
  if (payment.external_reference !== order.externalReference) {
    return { ready: false, reason: "external_reference_mismatch" as const };
  }
  const expectedCollectorId = context.expectedCollectorId
    ?? env.MERCADO_PAGO_SELLER_USER_ID
    ?? env.MERCADO_PAGO_TEST_SELLER_USER_ID;
  const collectorId = normalizeMercadoPagoIdentifier(payment.collector_id);
  if (!expectedCollectorId) return { ready: false, reason: "missing_expected_seller" as const };
  if (!collectorId || collectorId !== expectedCollectorId) {
    return { ready: false, reason: "seller_mismatch" as const };
  }
  if (typeof payment.live_mode !== "boolean") {
    return { ready: false, reason: "payment_environment_unknown" as const };
  }
  if (payment.live_mode !== (env.MERCADO_PAGO_CREDENTIAL_ENVIRONMENT !== "test")) {
    return { ready: false, reason: "payment_environment_mismatch" as const };
  }
  if (order.currency !== "BRL" || payment.currency_id !== "BRL" || order.currency !== payment.currency_id) {
    return { ready: false, reason: "currency_mismatch" as const };
  }
  const preferenceValidation = validateMercadoPagoPreference(order, payment);
  if (!preferenceValidation.valid) return { ready: false, reason: preferenceValidation.reason };
  const next = statusFromMercadoPago(payment);
  if (!next) return { ready: false, reason: "unsupported_payment_status" as const };
  const sourceValidation = validatePaymentSourceOrder(order, payment, normalizedPaymentId);
  if (!sourceValidation.valid) return { ready: false, reason: sourceValidation.reason };
  const amounts = next.paymentStatus === "APPROVED"
    ? validateMercadoPagoAmounts(order, payment) : { valid: true } as const;
  if (!amounts.valid) return { ready: false, reason: amounts.reason };
  const transition = resolveVersionedPaymentTransition(order, next, normalizedPaymentId, payment);
  if (!transition.apply) return { ready: false, reason: transition.reason };
  return {
    ready: true,
    orderNumber: order.publicOrderNumber,
    paymentId: normalizedPaymentId,
    currentPaymentStatus: order.paymentStatus,
    currentOrderStatus: order.status,
    nextPaymentStatus: next.paymentStatus,
    nextOrderStatus: nextOrderStatusForPayment(order, next),
  } as const;
}

function validateOfferForCheckout(offer: OfferForCheckout | null, variantId: string | null | undefined):
  | { type: "valid"; variant: OfferForCheckout["variants"][number] | null; unitPrice: number; stock: number | null }
  | { type: "invalid"; result: CheckoutResult } {
  if (!offer || !offer.product.active || offer.product.archivedAt || !offer.active) {
    return invalid("product_unavailable", 404, "Produto indisponivel.");
  }
  if (offer.market !== "BR" || offer.currency !== "BRL") {
    return invalid("market_not_supported", 400, "Checkout Mercado Pago disponivel apenas para o Brasil.");
  }
  if (!["AVAILABLE", "PREORDER"].includes(offer.availability)) {
    return invalid("product_unavailable", 409, "Produto indisponivel.");
  }

  const activeVariants = offer.variants.filter((variant) => variant.active);
  if (activeVariants.length > 0) {
    const variant = activeVariants.find((item) => item.id === sanitizeText(variantId ?? "", 120));
    if (!variant) return invalid("variant_unavailable", 400, "Selecione uma variante disponivel.");
    if (variant.offerId !== offer.id) return invalid("variant_unavailable", 400, "Selecione uma variante disponivel.");
    if (!["AVAILABLE", "PREORDER"].includes(variant.availability)) return invalid("variant_unavailable", 409, "Variante indisponivel.");
    if (variant.availability === "AVAILABLE" && variant.stock <= 0) return invalid("variant_unavailable", 409, "Variante indisponivel.");
    const unitPrice = roundMoney(Number(variant.salePrice));
    if (unitPrice <= 0) return invalid("invalid_price", 409, "Preco indisponivel.");
    return { type: "valid", variant, unitPrice, stock: variant.availability === "AVAILABLE" ? variant.stock : null };
  }

  if (variantId) return invalid("variant_unavailable", 400, "Selecione uma variante disponivel.");
  const unitPrice = offer.sellingPrice == null ? 0 : roundMoney(Number(offer.sellingPrice));
  if (unitPrice <= 0) return invalid("invalid_price", 409, "Preco indisponivel.");
  if (offer.availability === "AVAILABLE" && offer.stockQuantity <= 0) return invalid("product_unavailable", 409, "Produto indisponivel.");
  return { type: "valid", variant: null, unitPrice, stock: offer.availability === "AVAILABLE" ? offer.stockQuantity : null };
}

async function createPendingOrder(input: {
  offer: OfferForCheckout;
  variant: OfferForCheckout["variants"][number] | null;
  unitPrice: number;
  quantity: number;
  subtotal: number;
  shippingAmount: number;
  shippingQuote: NormalizedShippingQuote;
  shippingAddress: NormalizedShippingAddress;
  total: number;
  idempotencyKey: string;
  checkoutChannel: MercadoPagoCheckoutChannel;
  orderStatusTokenHash: string;
  orderStatusTokenNonce: string;
  attributionCookie?: string | null;
  sessionId?: string | null;
}) {
  const publicOrderNumber = generatePublicOrderNumber();
  const attribution = purchaseAttributionFromCookie(input.attributionCookie);
  const sessionHash = hashSession(input.sessionId);
  return db.order.create({
    data: {
      publicOrderNumber,
      market: "BR",
      currency: "BRL",
      status: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      paymentProvider: "MERCADO_PAGO",
      productId: input.offer.productId,
      offerId: input.offer.id,
      variantId: input.variant?.id ?? null,
      productNameSnapshot: input.offer.title ?? input.offer.product.title,
      productSlugSnapshot: input.offer.slug,
      variantNameSnapshot: input.variant?.label ?? null,
      unitPriceSnapshot: input.unitPrice,
      quantity: input.quantity,
      subtotal: input.subtotal,
      shippingAmount: input.shippingAmount,
      shippingQuoteId: input.shippingQuote.quoteId,
      shippingServiceCode: input.shippingQuote.serviceCode,
      shippingServiceName: input.shippingQuote.serviceName,
      shippingEstimatedMinDays: input.shippingQuote.estimatedMinDays,
      shippingEstimatedMaxDays: input.shippingQuote.estimatedMaxDays,
      destinationPostalCode: input.shippingQuote.destinationPostalCode,
      total: input.total,
      buyerName: input.shippingAddress.recipientName,
      shippingAddress: input.shippingAddress as Prisma.InputJsonValue,
      externalReference: `NOMA-${publicOrderNumber}`,
      checkoutIdempotencyKey: input.idempotencyKey,
      checkoutChannel: input.checkoutChannel,
      orderStatusTokenHash: input.orderStatusTokenHash,
      orderStatusTokenNonce: input.orderStatusTokenNonce,
      sessionHash,
      utmSource: attribution.utmSource,
      utmMedium: attribution.utmMedium,
      utmCampaign: attribution.utmCampaign,
      utmContent: attribution.utmContent,
      utmTerm: attribution.utmTerm,
      gclid: attribution.gclid,
      referrer: attribution.referrer,
    },
  });
}

function buildPreferenceBody(
  order: Order,
  offer: OfferForCheckout,
  variant: OfferForCheckout["variants"][number] | null,
  channel: MercadoPagoCheckoutChannel,
) {
  const shippingAmount = roundMoney(Number(order.shippingAmount));
  const orderPath = `/br/pedido/${order.publicOrderNumber}`;
  const backUrls = channel === "MOBILE"
    ? mobileBackUrls()
    : {
      success: absoluteUrl(`${orderPath}/sucesso`),
      pending: absoluteUrl(`${orderPath}/pendente`),
      failure: absoluteUrl(`${orderPath}/falha`),
    };
  return {
    items: [{
      id: variant?.sku ?? offer.sku,
      title: order.variantNameSnapshot ? `${order.productNameSnapshot} - ${order.variantNameSnapshot}` : order.productNameSnapshot,
      quantity: order.quantity,
      unit_price: roundMoney(Number(order.unitPriceSnapshot)),
      currency_id: "BRL" as const,
    }],
    ...(shippingAmount > 0 ? { shipments: { cost: shippingAmount, mode: "not_specified" as const } } : {}),
    external_reference: order.externalReference,
    notification_url: absoluteUrl("/api/webhooks/mercado-pago"),
    back_urls: backUrls,
    auto_return: "approved" as const,
    metadata: {
      noma_order_number: order.publicOrderNumber,
      noma_order_id: order.id,
      product_id: offer.productId,
      offer_id: offer.id,
      variant_id: variant?.id ?? null,
      shipping_quote_id: order.shippingQuoteId,
      shipping_service_code: order.shippingServiceCode,
      market: "BR",
      checkout_channel: channel,
    },
  };
}

function mobileBackUrls() {
  const returnUrl = absoluteUrl(MERCADO_PAGO_MOBILE_RETURN_PATH);
  return { success: returnUrl, pending: returnUrl, failure: returnUrl };
}

type ExistingCheckoutInput = {
  offer: OfferForCheckout;
  variantId: string | null;
  quantity: number;
  shippingQuoteId: string;
  shippingAddress: NormalizedShippingAddress;
};

function resultForExistingCheckout(
  order: Order,
  input: ExistingCheckoutInput,
  channel: MercadoPagoCheckoutChannel,
  statusTokenSecret: string | undefined,
): CheckoutResult | null {
  if (order.checkoutChannel !== channel) {
    return publicError("idempotency_channel_conflict", 409, "Esta tentativa de compra pertence a outro canal.");
  }
  if (!matchesExistingOrder(order, input)) {
    return publicError("idempotency_conflict", 409, "Esta tentativa de compra ja foi usada em outra selecao.");
  }
  if (isCheckoutClosed(order)) {
    return publicError("checkout_closed", 409, "Este pedido nao aceita mais pagamentos.");
  }
  if (!order.mercadoPagoCheckoutUrl) return null;
  if (!isMercadoPagoCheckoutUrl(order.mercadoPagoCheckoutUrl)) {
    return publicError("invalid_checkout_url", 502, "Nao foi possivel iniciar o checkout agora.");
  }
  return checkoutResult(order, order.mercadoPagoCheckoutUrl, statusTokenSecret);
}

function checkoutResult(
  order: Order,
  redirectUrl: string,
  statusTokenSecret: string | undefined,
): CheckoutResult {
  const hasStoredCredential = Boolean(order.orderStatusTokenHash || order.orderStatusTokenNonce);
  if (!hasStoredCredential) {
    // Compatibilidade com pedidos anteriores a Fase 2: o checkout continua
    // acessivel, mas nenhum token pode ser recuperado ou recriado com seguranca.
    return { type: "checkout", orderNumber: order.publicOrderNumber, redirectUrl };
  }
  if (!statusTokenSecret) {
    return publicError("checkout_unavailable", 503, "Nao foi possivel iniciar o checkout agora.");
  }

  try {
    const credential = recoverOrderStatusToken(order, statusTokenSecret);
    if (credential.type !== "credential") {
      return publicError("checkout_unavailable", 503, "Nao foi possivel iniciar o checkout agora.");
    }
    return {
      type: "checkout",
      orderNumber: order.publicOrderNumber,
      redirectUrl,
      statusAccessToken: credential.token,
    };
  } catch {
    return publicError("checkout_unavailable", 503, "Nao foi possivel iniciar o checkout agora.");
  }
}

function matchesExistingOrder(order: {
  productId: string;
  offerId: string;
  variantId: string | null;
  quantity: number;
  total: unknown;
  shippingQuoteId?: string | null;
  shippingAddress: unknown;
}, input: ExistingCheckoutInput) {
  return order.productId === input.offer.productId
    && order.offerId === input.offer.id
    && (order.variantId ?? null) === input.variantId
    && order.quantity === input.quantity
    && (order.shippingQuoteId ?? null) === input.shippingQuoteId
    && matchesShippingAddress(order.shippingAddress, input.shippingAddress);
}

function matchesShippingAddress(stored: unknown, expected: NormalizedShippingAddress) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
  try {
    const normalized = normalizeShippingAddress(stored as ShippingAddressInput);
    return normalized != null
      && normalized.recipientName === expected.recipientName
      && normalized.postalCode === expected.postalCode
      && normalized.street === expected.street
      && normalized.number === expected.number
      && normalized.complement === expected.complement
      && normalized.neighborhood === expected.neighborhood
      && normalized.city === expected.city
      && normalized.state === expected.state;
  } catch {
    return false;
  }
}

function isCheckoutClosed(order: Pick<Order, "status" | "paymentStatus">) {
  return CHECKOUT_CLOSED_PAYMENT_STATUSES.includes(order.paymentStatus)
    || CHECKOUT_CLOSED_ORDER_STATUSES.includes(order.status);
}

function statusFromMercadoPago(payment: MercadoPagoPayment) {
  switch (payment.status) {
    case "approved":
      if (payment.status_detail === "partially_refunded" || Number(payment.transaction_amount_refunded) > 0) {
        return { paymentStatus: "REFUNDED" as const, orderStatus: "REFUNDED" as const };
      }
      return { paymentStatus: "APPROVED" as const, orderStatus: "PAID" as const };
    case "rejected":
      return { paymentStatus: "REJECTED" as const, orderStatus: "CANCELLED" as const };
    case "cancelled":
      return { paymentStatus: "CANCELLED" as const, orderStatus: "CANCELLED" as const };
    case "refunded":
    case "charged_back":
      return { paymentStatus: "REFUNDED" as const, orderStatus: "REFUNDED" as const };
    case "in_process":
    case "in_mediation":
    case "authorized":
      return { paymentStatus: "IN_PROCESS" as const, orderStatus: "PENDING_PAYMENT" as const };
    case "pending":
      return { paymentStatus: "PENDING" as const, orderStatus: "PENDING_PAYMENT" as const };
    default:
      return null;
  }
}

type MercadoPagoStatus = NonNullable<ReturnType<typeof statusFromMercadoPago>>;

function nextOrderStatusForPayment(order: Order, next: MercadoPagoStatus) {
  // A dispute blocks payment eligibility without erasing physical fulfillment.
  // Once resolved, another approval must never make a shipped order dispatchable again.
  if (next.paymentStatus === "IN_PROCESS" && ["PROCESSING", "SHIPPED", "DELIVERED"].includes(order.status)) {
    return order.status;
  }
  return next.paymentStatus === "APPROVED" && ["PAID", "PROCESSING", "SHIPPED", "DELIVERED"].includes(order.status)
    ? order.status : next.orderStatus;
}

function resolveVersionedPaymentTransition(order: Order, next: MercadoPagoStatus, paymentId: string, payment: MercadoPagoPayment) {
  const transition = resolvePaymentTransition(order, next, paymentId, payment.status === "in_mediation");
  // Persist newer evidence even if the business status is unchanged, and hydrate
  // legacy records only after all identity and amount checks have passed.
  // Otherwise an old mediation snapshot could supersede a newer approval.
  const sourceDate = paymentSourceDate(payment);
  if (!transition.apply && transition.reason === "duplicate_payment_update" && sourceDate
    && (!order.mercadoPagoPaymentUpdatedAt || sourceDate > order.mercadoPagoPaymentUpdatedAt)) {
    return { apply: true } as const;
  }
  return transition;
}

function resolvePaymentTransition(order: Order, next: MercadoPagoStatus, paymentId: string, inMediation = false):
  | { apply: true }
  | { apply: false; reason: "duplicate_payment_update" | "out_of_order_payment_update" | "different_payment_in_progress" } {
  const existingPaymentId = order.mercadoPagoPaymentId;
  const samePayment = existingPaymentId === paymentId;
  const sameOrUnboundPayment = samePayment || existingPaymentId == null;

  if (order.paymentStatus === "REFUNDED" || order.status === "REFUNDED") {
    return { apply: false, reason: samePayment && next.paymentStatus === "REFUNDED" ? "duplicate_payment_update" : "out_of_order_payment_update" };
  }

  const paidOrder = order.paymentStatus === "APPROVED"
    || ["PAID", "PROCESSING", "SHIPPED", "DELIVERED"].includes(order.status);
  if (paidOrder) {
    if ((next.paymentStatus === "REFUNDED" || inMediation) && sameOrUnboundPayment) return { apply: true };
    if (next.paymentStatus === "APPROVED" && sameOrUnboundPayment) {
      return samePayment ? { apply: false, reason: "duplicate_payment_update" } : { apply: true };
    }
    return { apply: false, reason: "out_of_order_payment_update" };
  }

  // Uma aprovacao autenticada sempre vence estados nao pagos, inclusive uma
  // tentativa anterior rejeitada ou cancelada com a mesma referencia externa.
  if (next.paymentStatus === "APPROVED") return { apply: true };

  if (next.paymentStatus === "REFUNDED") {
    return sameOrUnboundPayment
      ? { apply: true }
      : { apply: false, reason: "different_payment_in_progress" };
  }

  if (existingPaymentId && !samePayment) {
    return { apply: false, reason: "different_payment_in_progress" };
  }

  if (samePayment && order.paymentStatus === next.paymentStatus && order.status === next.orderStatus) {
    return { apply: false, reason: "duplicate_payment_update" };
  }

  const rank: Record<Exclude<PaymentStatus, "APPROVED" | "REFUNDED">, number> = {
    PENDING: 0,
    IN_PROCESS: 1,
    REJECTED: 2,
    CANCELLED: 3,
  };
  const currentRank = order.paymentStatus in rank
    ? rank[order.paymentStatus as keyof typeof rank]
    : Number.POSITIVE_INFINITY;
  const nextRank = next.paymentStatus in rank
    ? rank[next.paymentStatus as keyof typeof rank]
    : Number.POSITIVE_INFINITY;
  if (nextRank < currentRank) return { apply: false, reason: "out_of_order_payment_update" };
  return { apply: true };
}

async function recordPurchaseConfirmed(order: {
  id: string;
  market: "BR" | "US";
  productId: string;
  offerId: string;
  variantId: string | null;
  productNameSnapshot: string;
  productSlugSnapshot: string;
  variantNameSnapshot: string | null;
  unitPriceSnapshot: unknown;
  currency: string;
  referrer: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  gclid: string | null;
  sessionHash: string | null;
}) {
  await db.nomaPurchaseIntentEvent.create({
    data: {
      eventType: "purchase_confirmed",
      market: order.market,
      productId: order.productId,
      productOfferId: order.offerId,
      productSlug: order.productSlugSnapshot,
      productTitle: order.productNameSnapshot,
      variantId: order.variantId,
      variantLabel: order.variantNameSnapshot,
      displayedPrice: Number(order.unitPriceSnapshot),
      currency: order.currency,
      pathname: "/api/webhooks/mercado-pago",
      referrer: order.referrer,
      utmSource: order.utmSource,
      utmMedium: order.utmMedium,
      utmCampaign: order.utmCampaign,
      utmContent: order.utmContent,
      utmTerm: order.utmTerm,
      gclid: order.gclid,
      userAgentSummary: "Mercado Pago webhook",
      sessionHash: order.sessionHash,
      orderId: order.id,
      dedupeKey: createHash("sha256").update(`purchase_confirmed:${order.id}`).digest("hex"),
    },
  }).catch((error: unknown) => {
    if (!isUniqueConstraintError(error)) throw error;
  });
}

function approvedDate(payment: MercadoPagoPayment) {
  if (!payment.date_approved) return null;
  const date = new Date(payment.date_approved);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeQuantity(value: number) {
  return Number.isInteger(value) && value > 0 && value <= MAX_CHECKOUT_QUANTITY ? value : null;
}

function normalizeMercadoPagoPaymentId(value: string) {
  const cleaned = value.trim();
  return /^\d{1,32}$/.test(cleaned) ? cleaned : null;
}

function normalizeMercadoPagoIdentifier(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^\d{1,32}$/.test(value)) return value;
  return null;
}

function paymentSourceDate(payment: MercadoPagoPayment) {
  if (typeof payment.date_last_updated !== "string") return null;
  const date = new Date(payment.date_last_updated);
  return Number.isFinite(date.getTime()) ? date : null;
}

function validatePaymentSourceOrder(order: Order, payment: MercadoPagoPayment, paymentId: string) {
  const sourceDate = paymentSourceDate(payment);
  if (!sourceDate) return { valid: false, reason: "missing_payment_update_date" } as const;
  if (order.mercadoPagoPaymentId === paymentId && order.mercadoPagoPaymentUpdatedAt
    && sourceDate < order.mercadoPagoPaymentUpdatedAt) {
    return { valid: false, reason: "out_of_order_payment_update" } as const;
  }
  if (order.mercadoPagoPaymentId === paymentId && order.mercadoPagoPaymentUpdatedAt
    && sourceDate.getTime() === order.mercadoPagoPaymentUpdatedAt.getTime()
    && order.mercadoPagoPaymentStatus && payment.status !== order.mercadoPagoPaymentStatus) {
    return { valid: false, reason: "conflicting_payment_update" } as const;
  }
  if (order.paymentProvider !== "MERCADO_PAGO" || order.market !== "BR") {
    return { valid: false, reason: "order_provider_mismatch" } as const;
  }
  if (payment.metadata?.noma_order_id != null && payment.metadata.noma_order_id !== order.id
    || payment.metadata?.noma_order_number != null && payment.metadata.noma_order_number !== order.publicOrderNumber) {
    return { valid: false, reason: "order_metadata_mismatch" } as const;
  }
  return { valid: true } as const;
}

/** Mandatory guard for any future dispatch integration. Admin currently only reads orders. */
export function canReleaseOrderForShipping(order: Pick<Order,
  "paymentStatus" | "status" | "paidAt" | "mercadoPagoPaymentId" | "mercadoPagoPaymentStatus" | "mercadoPagoPaymentUpdatedAt"
>) {
  return order.paymentStatus === "APPROVED" && order.mercadoPagoPaymentStatus === "approved"
    && !!order.paidAt && !!order.mercadoPagoPaymentId && !!order.mercadoPagoPaymentUpdatedAt
    && ["PAID", "PROCESSING"].includes(order.status);
}

function validateMercadoPagoPreference(
  order: Pick<Order, "mercadoPagoPreferenceId">,
  payment: MercadoPagoPayment,
):
  | { valid: true }
  | { valid: false; reason: "preference_mismatch" } {
  const expectedPreferenceId = order.mercadoPagoPreferenceId?.trim() || null;
  const suppliedPreferenceIds = [payment.preference_id, payment.metadata?.preference_id]
    .filter((value): value is unknown => value != null);
  const paymentPreferenceIds = suppliedPreferenceIds.map(normalizeMercadoPagoPreferenceId);

  // The Payments API does not guarantee preference_id in GET /v1/payments/{id}.
  // When MP supplies it, bind it to the preference persisted with the order; the
  // external_reference and collector_id checks remain mandatory independently.
  if (
    suppliedPreferenceIds.length > 0
    && (!expectedPreferenceId || paymentPreferenceIds.some((value) => !value || value !== expectedPreferenceId))
  ) {
    return { valid: false, reason: "preference_mismatch" };
  }
  return { valid: true };
}

function normalizeMercadoPagoPreferenceId(value: unknown) {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  return cleaned && cleaned.length <= 120 ? cleaned : null;
}

function validateMercadoPagoAmounts(
  order: Pick<Order, "subtotal" | "shippingAmount" | "total">,
  payment: MercadoPagoPayment,
):
  | { valid: true }
  | {
    valid: false;
    reason:
      | "invalid_order_amounts"
      | "missing_payment_amounts"
      | "amount_mismatch"
      | "shipping_amount_mismatch"
      | "total_paid_amount_mismatch"
      | "unsupported_payment_discount"
      | "unsupported_payment_adjustment"
      | "unsupported_partial_refund";
  } {
  const orderSubtotal = moneyToCents(order.subtotal);
  const orderShipping = moneyToCents(order.shippingAmount);
  const orderTotal = moneyToCents(order.total);
  if (
    orderSubtotal == null
    || orderShipping == null
    || orderTotal == null
    || orderSubtotal + orderShipping !== orderTotal
  ) {
    return { valid: false, reason: "invalid_order_amounts" };
  }

  const transactionAmount = moneyToCents(payment.transaction_amount);
  const shippingAmount = payment.shipping_amount == null
    ? orderShipping === 0 ? 0 : null
    : moneyToCents(payment.shipping_amount);
  const consolidated = transactionAmount === orderTotal
    && (payment.shipping_amount == null || shippingAmount === 0);
  if (transactionAmount == null || (!consolidated && shippingAmount == null)) {
    return { valid: false, reason: "missing_payment_amounts" };
  }
  if (!consolidated && transactionAmount !== orderSubtotal) return { valid: false, reason: "amount_mismatch" };
  if (!consolidated && shippingAmount !== orderShipping) return { valid: false, reason: "shipping_amount_mismatch" };
  if (!consolidated && transactionAmount + (shippingAmount ?? 0) !== orderTotal) {
    return { valid: false, reason: "amount_mismatch" };
  }

  const couponAmount = optionalMoneyToCents(payment.coupon_amount);
  if (couponAmount == null) return { valid: false, reason: "missing_payment_amounts" };
  if (couponAmount > orderTotal) return { valid: false, reason: "unsupported_payment_discount" };

  const overpaidAmount = optionalMoneyToCents(payment.transaction_details?.overpaid_amount);
  if (overpaidAmount == null) return { valid: false, reason: "missing_payment_amounts" };
  if (overpaidAmount !== 0) return { valid: false, reason: "unsupported_payment_adjustment" };

  const rawTotalPaidAmount = payment.transaction_details?.total_paid_amount;
  if (couponAmount > 0 && rawTotalPaidAmount == null) {
    return { valid: false, reason: "unsupported_payment_discount" };
  }
  if (rawTotalPaidAmount != null) {
    const totalPaidAmount = moneyToCents(rawTotalPaidAmount);
    if (totalPaidAmount == null) return { valid: false, reason: "missing_payment_amounts" };
    // This is only a lower-bound check. The authoritative composition is the
    // product component plus the shipping component above. Financing interest
    // can affect what the buyer pays without changing the order amount, so it
    // must not be used to replace or double-count those components.
    if (totalPaidAmount + couponAmount < orderTotal) {
      return { valid: false, reason: "total_paid_amount_mismatch" };
    }
  }

  const refundedAmount = optionalMoneyToCents(payment.transaction_amount_refunded);
  if (refundedAmount == null) return { valid: false, reason: "missing_payment_amounts" };
  if (refundedAmount > 0 && !["refunded", "charged_back"].includes(payment.status)) {
    return { valid: false, reason: "unsupported_partial_refund" };
  }
  return { valid: true };
}

function optionalMoneyToCents(value: unknown) {
  return value == null ? 0 : moneyToCents(value);
}

function moneyToCents(value: unknown): number | null {
  let decimal: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    decimal = value.toFixed(2);
    if (Math.abs(Number(decimal) - value) > 1e-9) return null;
  } else if (typeof value === "string") {
    decimal = value;
  } else if (value && typeof value === "object" && "toString" in value) {
    decimal = String(value);
  } else {
    return null;
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(decimal);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

function roundMoney(value: number) {
  return Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;
}

function generatePublicOrderNumber() {
  return `BR${randomBytes(8).toString("hex").toUpperCase()}`;
}

function hashSession(value: string | null | undefined) {
  const cleaned = sanitizeText(value ?? "", 120);
  return cleaned ? createHash("sha256").update(cleaned).digest("hex") : null;
}

function checkoutShippingAddress(input: Pick<CheckoutInput, "shippingAddress" | "destinationPostalCode">):
  | { type: "valid"; value: NormalizedShippingAddress }
  | { type: "error"; result: CheckoutResult } {
  try {
    const shippingAddress = normalizeShippingAddress(input.shippingAddress);
    if (!shippingAddress) {
      return { type: "error", result: publicError("shipping_address_required", 400, "Informe o endereco de entrega antes de comprar.") };
    }
    const destinationPostalCode = normalizeBrazilianPostalCode(input.destinationPostalCode ?? shippingAddress.postalCode);
    if (destinationPostalCode !== shippingAddress.postalCode) {
      return { type: "error", result: publicError("shipping_postal_code_mismatch", 400, "O CEP do endereco precisa ser o mesmo usado na cotacao.") };
    }
    return { type: "valid", value: shippingAddress };
  } catch (error) {
    if (error instanceof ShippingQuoteError) {
      return { type: "error", result: publicError(error.code, error.status, error.message) };
    }
    throw error;
  }
}

function normalizeShippingAddress(value: ShippingAddressInput | null | undefined): NormalizedShippingAddress | null {
  if (!value || typeof value !== "object") return null;
  const recipientName = sanitizeText(value.recipientName, 255);
  const postalCode = normalizeBrazilianPostalCode(value.postalCode ?? "");
  const street = sanitizeText(value.street, 255);
  const number = sanitizeText(value.number, 40);
  const complement = sanitizeText(value.complement, 120);
  const neighborhood = sanitizeText(value.neighborhood, 120);
  const city = sanitizeText(value.city, 120);
  const submittedState = sanitizeText(value.state, 2)?.toUpperCase() ?? null;
  const resolvedState = resolveBrazilianStateFromPostalCode(postalCode);
  if (!recipientName || !street || !number || !neighborhood || !city) return null;
  if (submittedState && submittedState !== resolvedState) {
    throw new ShippingQuoteError("shipping_address_state_mismatch", 400, "O estado do endereco precisa corresponder ao CEP.");
  }
  return { recipientName, postalCode, street, number, complement, neighborhood, city, state: resolvedState };
}

function sanitizeText(value: string | null | undefined, maxLength: number) {
  const cleaned = value?.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned ? cleaned.slice(0, maxLength) : null;
}

function assisted(reason: "high_value" | "shipping_required", message: string): CheckoutResult {
  return { type: "assisted_purchase", reason, message, assistance: assistedPurchaseContact() };
}

function invalid(code: string, status: number, message: string) {
  return { type: "invalid" as const, result: publicError(code, status, message) };
}

function publicError(code: string, status: number, message: string): CheckoutResult {
  return { type: "error", code, status, message };
}

function isUniqueConstraintError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

export {
  ASSISTED_PURCHASE_MINIMUM_BRL as ASSISTED_PURCHASE_THRESHOLD,
  MAX_CHECKOUT_QUANTITY,
  NOMA_TRAFFIC_ATTRIBUTION_COOKIE,
  NOMA_TRAFFIC_SESSION_COOKIE,
};
