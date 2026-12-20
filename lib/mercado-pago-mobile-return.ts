import "server-only";

import { applyMercadoPagoPaymentUpdate } from "@/lib/orders";
import { NOMAPP_PAYMENT_RETURN_URL } from "@/lib/mercado-pago-return-contract";

const RESPONSE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

type ReconciliationResult = Awaited<ReturnType<typeof applyMercadoPagoPaymentUpdate>>;

type MobileReturnContext = {
  reconcilePayment?: (paymentId: string) => Promise<ReconciliationResult>;
};

export async function mercadoPagoMobileReturnResponse(
  request: Request,
  context: MobileReturnContext = {},
) {
  const paymentId = paymentIdFromMercadoPagoReturn(new URL(request.url).searchParams);

  // Somente o gateway isolado pode transformar o ID oficial de retorno em uma
  // consulta autenticada. A visita e os campos de status nunca confirmam nada.
  if (paymentId && request.headers.get("x-noma-return-gateway") === "1") {
    try {
      const result = await (context.reconcilePayment ?? applyMercadoPagoPaymentUpdate)(paymentId);
      console.info("[Mercado Pago mobile return] authenticated reconciliation", JSON.stringify({
        updated: result.updated,
        reason: "reason" in result ? result.reason : null,
      }));
    } catch {
      // A página permanece neutra e utilizável. O Webhook autenticado continua
      // sendo a via assíncrona de confirmação caso a consulta esteja indisponível.
      console.error("[Mercado Pago mobile return] authenticated reconciliation failed");
    }
  }

  return new Response(renderMercadoPagoMobileReturnPage(), {
    status: 200,
    headers: RESPONSE_HEADERS,
  });
}

export function paymentIdFromMercadoPagoReturn(searchParams: URLSearchParams) {
  const paymentIds = searchParams.getAll("payment_id");
  const collectionIds = searchParams.getAll("collection_id");
  if (paymentIds.length > 1 || collectionIds.length > 1) return null;

  const paymentId = paymentIds[0] ?? "";
  const collectionId = collectionIds[0] ?? "";
  if (
    (paymentId && !/^\d{1,32}$/.test(paymentId))
    || (collectionId && !/^\d{1,32}$/.test(collectionId))
    || (paymentId && collectionId && paymentId !== collectionId)
  ) return null;

  return paymentId || collectionId || null;
}

export function renderMercadoPagoMobileReturnPage() {
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex,nofollow,noarchive">
  <title>Voltar ao aplicativo | NOMA</title>
  <style>
    :root { color-scheme: light; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; min-height: 100svh; display: grid; place-items: center; padding: max(24px, env(safe-area-inset-top)) 24px max(24px, env(safe-area-inset-bottom)); background: #fff; color: #111; }
    main { width: min(100%, 420px); text-align: center; }
    .brand { margin: 0 0 40px; font-size: 14px; font-weight: 800; letter-spacing: .28em; }
    h1 { margin: 0; font-size: clamp(26px, 7vw, 34px); line-height: 1.12; letter-spacing: -.03em; }
    p { margin: 18px auto 0; max-width: 36ch; color: #595959; font-size: 16px; line-height: 1.6; }
    .button { display: block; width: 100%; margin-top: 32px; border-radius: 4px; padding: 16px 20px; background: #000; color: #fff; font-size: 16px; font-weight: 700; text-decoration: none; }
    .fallback { margin-top: 20px; color: #737373; font-size: 14px; }
  </style>
</head>
<body>
  <main>
    <p class="brand" aria-label="NOMA">NOMA</p>
    <h1>Continue no aplicativo</h1>
    <p>Abra a NOMA para consultar o status atualizado do pedido com segurança.</p>
    <a class="button" href="${NOMAPP_PAYMENT_RETURN_URL}">Voltar ao aplicativo</a>
    <p class="fallback">Se o aplicativo não estiver instalado, você pode permanecer nesta página ou fechá-la. Nenhum pagamento é confirmado pelo navegador.</p>
  </main>
</body>
</html>`;
}
