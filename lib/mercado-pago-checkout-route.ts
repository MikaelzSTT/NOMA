import "server-only";

import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { env } from "@/lib/env";
import { safeMercadoPagoErrorLog } from "@/lib/mercado-pago";
import { isSecureOrderAccessRequest, orderStatusCookieName } from "@/lib/order-status";
import {
  createMercadoPagoCheckout,
  type MercadoPagoCheckoutChannel,
  NOMA_TRAFFIC_ATTRIBUTION_COOKIE,
  NOMA_TRAFFIC_SESSION_COOKIE,
} from "@/lib/orders";
import { checkRateLimit } from "@/lib/rate-limit";

const checkoutSchema = z.object({
  productId: z.string().min(1).max(120),
  offerId: z.string().min(1).max(120),
  variantId: z.string().min(1).max(120).nullable().optional(),
  quantity: z.coerce.number().int().positive().max(5).default(1),
  quoteId: z.string().min(1).max(120).nullable().optional(),
  destinationPostalCode: z.string().min(8).max(16).nullable().optional(),
  shippingAddress: z.object({
    recipientName: z.string().min(1).max(255),
    postalCode: z.string().min(8).max(16),
    street: z.string().min(1).max(255),
    number: z.string().min(1).max(40),
    complement: z.string().max(120).nullable().optional(),
    neighborhood: z.string().min(1).max(120),
    city: z.string().min(1).max(120),
    state: z.string().min(2).max(2),
  }).nullable().optional(),
});

const PRIVATE_HEADERS = { "Cache-Control": "private, no-store" };

export async function handleMercadoPagoCheckoutRequest(
  request: NextRequest,
  channel: MercadoPagoCheckoutChannel,
) {
  if (!isSecureOrderAccessRequest(request)) {
    return NextResponse.json(
      { type: "error", error: "https_required", message: "Conexao segura obrigatoria." },
      { status: 400, headers: PRIVATE_HEADERS },
    );
  }

  if (channel === "MOBILE" && env.MERCADO_PAGO_MOBILE_CHECKOUT_ENABLED !== "true") {
    return NextResponse.json(
      {
        type: "error",
        error: "mobile_checkout_disabled",
        message: "O checkout do aplicativo ainda nao esta liberado.",
      },
      { status: 503, headers: PRIVATE_HEADERS },
    );
  }

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0] ?? "local";
  const limit = checkRateLimit(`checkout-mp:${ip}`, Math.min(env.PUBLIC_RATE_LIMIT_PER_MINUTE, 20));
  if (!limit.allowed) {
    return NextResponse.json(
      { type: "error", error: "rate_limited", message: "Muitas tentativas. Aguarde um instante." },
      {
        status: 429,
        headers: {
          ...PRIVATE_HEADERS,
          "Retry-After": String(Math.ceil((limit.resetAt - Date.now()) / 1_000)),
        },
      },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { type: "error", error: "invalid_json", message: "Requisicao invalida." },
      { status: 400, headers: PRIVATE_HEADERS },
    );
  }

  const parsed = checkoutSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { type: "error", error: "invalid_request", message: "Revise a selecao do produto." },
      { status: 400, headers: PRIVATE_HEADERS },
    );
  }

  const idempotencyKey = request.headers.get("idempotency-key") || randomUUID();
  try {
    const result = await createMercadoPagoCheckout({
      ...parsed.data,
      idempotencyKey,
      attributionCookie: request.cookies.get(NOMA_TRAFFIC_ATTRIBUTION_COOKIE)?.value ?? null,
      sessionId: request.cookies.get(NOMA_TRAFFIC_SESSION_COOKIE)?.value ?? null,
    }, { channel });

    if (result.type === "error") {
      return NextResponse.json(
        { type: "error", error: result.code, message: result.message },
        { status: result.status, headers: PRIVATE_HEADERS },
      );
    }
    const response = NextResponse.json(result, { headers: PRIVATE_HEADERS });
    if (channel === "WEB" && result.type === "checkout" && result.statusAccessToken) {
      response.cookies.set({
        name: orderStatusCookieName(result.orderNumber),
        value: result.statusAccessToken,
        httpOnly: true,
        sameSite: "lax",
        secure: new URL(request.url).protocol === "https:",
        path: "/",
        maxAge: 60 * 60 * 24 * 365,
      });
    }
    return response;
  } catch (error) {
    console.error("[Mercado Pago checkout] failed", JSON.stringify(safeMercadoPagoErrorLog(error)));
    return NextResponse.json(
      { type: "error", error: "checkout_failed", message: "Nao foi possivel iniciar o checkout agora." },
      { status: 500, headers: PRIVATE_HEADERS },
    );
  }
}
