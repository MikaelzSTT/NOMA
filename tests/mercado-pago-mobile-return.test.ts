import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mercadoPagoMobileReturnResponse,
  paymentIdFromMercadoPagoReturn,
  renderMercadoPagoMobileReturnPage,
} from "@/lib/mercado-pago-mobile-return";
import { NOMAPP_PAYMENT_RETURN_URL } from "@/lib/mercado-pago-return-contract";

describe("ponte HTTPS de retorno mobile", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renderiza uma página neutra com destino mobile fixo e fallback no navegador", () => {
    const html = renderMercadoPagoMobileReturnPage();

    expect(NOMAPP_PAYMENT_RETURN_URL).toBe("nomapp://pedido/retorno");
    expect(html).toContain('<a class="button" href="nomapp://pedido/retorno">Voltar ao aplicativo</a>');
    expect(html).toContain("você pode permanecer nesta página");
    expect(html).toContain("Nenhum pagamento é confirmado pelo navegador");
    expect(html).not.toMatch(/statusAccessToken|status_access_token|payment_id|collection_id|order(?:Id|_id)|external_reference/i);
    expect(html).not.toMatch(/Pagamento aprovado|Pagamento confirmado/i);
  });

  it("não reflete redirect, tokens, status ou identificadores na página e não reconcilia o preview", async () => {
    const reconcilePayment = vi.fn();
    const response = await mercadoPagoMobileReturnResponse(new Request(
      "https://return.example.test/mercado-pago/retorno?redirect=https%3A%2F%2Fevil.test&status=approved&statusAccessToken=secret&order_id=private",
      { headers: { "x-noma-return-gateway": "1" } },
    ), { reconcilePayment });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(reconcilePayment).not.toHaveBeenCalled();
    expect(html).not.toMatch(/evil\.test|approved|secret|private/);
    expect(html.match(/nomapp:\/\/pedido\/retorno/g)).toHaveLength(1);
  });

  it("usa somente um ID oficial válido e delega a confirmação à reconciliação autenticada", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const reconcilePayment = vi.fn().mockResolvedValue({
      updated: true,
      orderNumber: "BR0000000000000000",
      paymentStatus: "APPROVED",
      orderStatus: "PAID",
    });
    const response = await mercadoPagoMobileReturnResponse(new Request(
      "https://return.example.test/mercado-pago/retorno?payment_id=123&collection_id=123&status=rejected",
      { headers: { "x-noma-return-gateway": "1" } },
    ), { reconcilePayment });
    const html = await response.text();

    expect(reconcilePayment).toHaveBeenCalledOnce();
    expect(reconcilePayment).toHaveBeenCalledWith("123");
    expect(html).not.toMatch(/123|APPROVED|PAID|rejected/);
    expect(html).toContain("Nenhum pagamento é confirmado pelo navegador");
  });

  it("não permite que acesso direto ao MG acione reconciliação", async () => {
    const reconcilePayment = vi.fn();
    await mercadoPagoMobileReturnResponse(new Request(
      "https://return.example.test/mercado-pago/retorno?payment_id=123",
    ), { reconcilePayment });

    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it.each([
    "payment_id=1&payment_id=2",
    "collection_id=1&collection_id=2",
    "payment_id=1&collection_id=2",
    "payment_id=not-a-number",
    "payment_id=123%0A456",
    `payment_id=${"1".repeat(33)}`,
  ])("rejeita parâmetros de retorno ambíguos ou maliciosos: %s", (query) => {
    expect(paymentIdFromMercadoPagoReturn(new URLSearchParams(query))).toBeNull();
  });
});
