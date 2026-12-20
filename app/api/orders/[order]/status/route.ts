import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { env } from "@/lib/env";
import {
  extractOrderStatusBearerToken,
  getAuthorizedOrderStatus,
  isSecureOrderAccessRequest,
} from "@/lib/order-status";
import { checkRateLimit } from "@/lib/rate-limit";

type Context = { params: Promise<{ order: string }> };

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
  Vary: "Authorization",
};

export async function GET(request: NextRequest, context: Context) {
  if (!isSecureOrderAccessRequest(request)) {
    return NextResponse.json(
      { error: "https_required" },
      { status: 400, headers: PRIVATE_HEADERS },
    );
  }

  const { order: orderNumber } = await context.params;
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
    ?? request.headers.get("x-real-ip")
    ?? "local";
  const ipFingerprint = createHash("sha256").update(ip).digest("hex");
  const orderFingerprint = createHash("sha256").update(orderNumber).digest("hex");
  const ipLimit = checkRateLimit(
    `order-status:ip:${ipFingerprint}`,
    Math.min(env.PUBLIC_RATE_LIMIT_PER_MINUTE, 30),
  );
  const orderLimit = checkRateLimit(
    `order-status:order:${ipFingerprint}:${orderFingerprint}`,
    Math.min(env.PUBLIC_RATE_LIMIT_PER_MINUTE, 10),
  );
  if (!ipLimit.allowed || !orderLimit.allowed) {
    const resetAt = Math.max(ipLimit.resetAt, orderLimit.resetAt);
    return NextResponse.json(
      { error: "rate_limited" },
      {
        status: 429,
        headers: {
          ...PRIVATE_HEADERS,
          "Retry-After": String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1_000))),
        },
      },
    );
  }

  const token = extractOrderStatusBearerToken(request.headers.get("authorization"));
  const order = await getAuthorizedOrderStatus(orderNumber, token);
  if (!order) {
    return NextResponse.json(
      { error: "order_not_found" },
      { status: 404, headers: PRIVATE_HEADERS },
    );
  }

  return NextResponse.json(order, { headers: PRIVATE_HEADERS });
}
