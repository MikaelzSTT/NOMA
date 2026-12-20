import { NextResponse } from "next/server";
import { extractOrderStatusBearerToken, orderStatusCookieName } from "@/lib/order-status";
import { getPublicOrder } from "@/lib/orders";

type Context = { params: Promise<{ order: string }> };

export async function GET(request: Request, context: Context) {
  const { order: orderNumber } = await context.params;
  const bearerToken = extractOrderStatusBearerToken(request.headers.get("authorization"));
  const cookieToken = cookieValue(request.headers.get("cookie"), orderStatusCookieName(orderNumber));
  const order = await getPublicOrder(orderNumber, bearerToken || cookieToken);

  if (!order || order.market !== "BR") {
    return NextResponse.json({ status: "not_found" }, {
      status: 404,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  if (
    order.paymentStatus === "APPROVED"
    && order.mercadoPagoPaymentId
    && order.paidAt
    && order.currency === "BRL"
  ) {
    return NextResponse.json({
      status: "approved",
      conversion: {
        transactionId: order.publicOrderNumber,
        value: Number(order.total),
        currency: "BRL",
      },
    }, { headers: { "Cache-Control": "private, no-store" } });
  }

  const status = ["REJECTED", "CANCELLED", "REFUNDED"].includes(order.paymentStatus)
    ? "terminal"
    : "pending";
  return NextResponse.json({ status }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

function cookieValue(header: string | null, name: string) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    return value.length <= 160 ? value : null;
  }
  return null;
}
