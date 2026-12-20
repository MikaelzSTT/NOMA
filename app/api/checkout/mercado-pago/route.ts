import type { NextRequest } from "next/server";
import { handleMercadoPagoCheckoutRequest } from "@/lib/mercado-pago-checkout-route";

export async function POST(request: NextRequest) {
  // This is the historical WEB endpoint. Keep it compatible with already
  // published pages and browsers that still have the old bundle cached.
  return handleMercadoPagoCheckoutRequest(request, "WEB");
}
