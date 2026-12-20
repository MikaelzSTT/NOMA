import { mercadoPagoMobileReturnResponse } from "@/lib/mercado-pago-mobile-return";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return mercadoPagoMobileReturnResponse(request);
}
