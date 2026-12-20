import type { NextRequest } from "next/server";
import { handleMercadoPagoCheckoutRequest } from "@/lib/mercado-pago-checkout-route";

export async function POST(request: NextRequest) {
  return handleMercadoPagoCheckoutRequest(request, "MOBILE");
}
