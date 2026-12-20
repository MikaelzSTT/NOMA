import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateMercadoPagoPayment,
  fetchMercadoPagoPayment,
  formatInspection,
} from "../scripts/inspect-mercado-pago-payment-readonly.mjs";

describe("inspecao somente leitura do pagamento Mercado Pago", () => {
  afterEach(() => vi.restoreAllMocks());

  it("compara produto e frete separadamente sem usar a taxa liquida", () => {
    const result = evaluateMercadoPagoPayment({
      status: "approved",
      currency_id: "BRL",
      transaction_amount: 20,
      shipping_amount: 169,
      transaction_details: { total_paid_amount: 189 },
      external_reference: "NOMA-BR20E0524B0E64E42A",
    });

    expect(result).toEqual({
      status: "approved",
      currency_id: "BRL",
      transaction_amount: 20,
      shipping_amount: 169,
      total_paid_amount: 189,
      external_reference_matches_expected: true,
      currency_matches_order: true,
      status_approved: true,
      transaction_amount_matches_order_subtotal_20: true,
      shipping_amount_matches_order_shipping_169: true,
      components_match_order_total_189: true,
      total_paid_amount_not_insufficient: true,
    });
    expect(formatInspection(result)).not.toContain("187.13");
  });

  it("reproduz a rejeicao antiga sem voltar a comparar produto com total", () => {
    const result = evaluateMercadoPagoPayment({
      status: "approved",
      currency_id: "BRL",
      transaction_amount: 20,
      shipping_amount: 169,
      external_reference: "NOMA-BR20E0524B0E64E42A",
    });

    expect(result.transaction_amount_matches_order_subtotal_20).toBe(true);
    expect(result.shipping_amount_matches_order_shipping_169).toBe(true);
    expect(result.components_match_order_total_189).toBe(true);
  });

  it("detecta referencia e moeda divergentes", () => {
    const result = evaluateMercadoPagoPayment({
      status: "approved",
      currency_id: "USD",
      transaction_amount: "189.004",
      external_reference: "NOMA-OUTRA-REFERENCIA",
    });

    expect(result.external_reference_matches_expected).toBe(false);
    expect(result.currency_matches_order).toBe(false);
    expect(result.transaction_amount_matches_order_subtotal_20).toBe(false);
    expect(result.components_match_order_total_189).toBe(false);
  });

  it("faz somente GET e envia o token apenas no cabecalho", async () => {
    const fetchMock = vi.fn(async (_url, options) => {
      expect(options.method).toBe("GET");
      expect(options.body).toBeUndefined();
      expect(options.headers.authorization).toBe("Bearer token-de-teste");
      return new Response(JSON.stringify({
        status: "approved",
        currency_id: "BRL",
        transaction_amount: 189,
        external_reference: "NOMA-BR20E0524B0E64E42A",
      }), { status: 200, headers: { "content-type": "application/json" } });
    });

    await expect(fetchMercadoPagoPayment("token-de-teste", "184539127540", fetchMock)).resolves.toMatchObject({
      status: "approved",
      transaction_amount: 189,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.mercadopago.com/v1/payments/184539127540");
  });
});
