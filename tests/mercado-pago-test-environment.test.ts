import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "@/lib/env";
import {
  createMercadoPagoPreference,
  getMercadoPagoPayment,
  MercadoPagoApiError,
  type MercadoPagoPreferenceInput,
} from "@/lib/mercado-pago";

const originalEnvironment = {
  NOMA_DATABASE_TARGET: env.NOMA_DATABASE_TARGET,
  MERCADO_PAGO_ACCESS_TOKEN: env.MERCADO_PAGO_ACCESS_TOKEN,
  MERCADO_PAGO_CREDENTIAL_ENVIRONMENT: env.MERCADO_PAGO_CREDENTIAL_ENVIRONMENT,
  MERCADO_PAGO_TEST_APPLICATION_ID: env.MERCADO_PAGO_TEST_APPLICATION_ID,
  MERCADO_PAGO_TEST_SELLER_USER_ID: env.MERCADO_PAGO_TEST_SELLER_USER_ID,
};

describe("isolamento do Mercado Pago de teste", () => {
  afterEach(() => {
    Object.assign(env, originalEnvironment);
    vi.unstubAllGlobals();
  });

  it("aceita somente a identidade esperada na resposta mockada da preferencia", async () => {
    configureTestEnvironment();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(preferenceResponse({
      client_id: 123456,
      collector_id: 654321,
    })));

    await expect(createMercadoPagoPreference(preferenceInput())).resolves.toMatchObject({
      id: "mock-preference-id",
      init_point: "https://www.mercadopago.com.br/checkout/mock",
    });
  });

  it("falha sem devolver checkout quando a identidade mockada nao corresponde", async () => {
    configureTestEnvironment();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(preferenceResponse({
      client_id: 123456,
      collector_id: 999999,
    })));

    await expect(createMercadoPagoPreference(preferenceInput())).rejects.toMatchObject({
      code: "test_credential_identity_mismatch",
    } satisfies Partial<MercadoPagoApiError>);
  });

  it("consulta status por GET autenticado sem colocar token na URL ou no corpo", async () => {
    configureTestEnvironment();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: 184075794385,
      status: "approved",
      currency_id: "BRL",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getMercadoPagoPayment("184075794385")).resolves.toMatchObject({
      id: 184075794385,
      status: "approved",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.mercadopago.com/v1/payments/184075794385",
      {
        method: "GET",
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
        headers: {
          authorization: "Bearer APP_USR-unit-test-token-never-operational",
          "content-type": "application/json",
        },
      },
    );
    const serializedCall = JSON.stringify(fetchMock.mock.calls[0]);
    expect(serializedCall.match(/APP_USR-unit-test-token-never-operational/g)).toHaveLength(1);
    expect(serializedCall).not.toMatch(/access_token|status_access_token|cookie/i);
  });
});

function configureTestEnvironment() {
  Object.assign(env, {
    NOMA_DATABASE_TARGET: "noma-isolated-development-v1",
    MERCADO_PAGO_ACCESS_TOKEN: "APP_USR-unit-test-token-never-operational",
    MERCADO_PAGO_CREDENTIAL_ENVIRONMENT: "test",
    MERCADO_PAGO_TEST_APPLICATION_ID: "123456",
    MERCADO_PAGO_TEST_SELLER_USER_ID: "654321",
  });
}

function preferenceResponse(identity: { client_id: number; collector_id: number }) {
  return new Response(JSON.stringify({
    id: "mock-preference-id",
    init_point: "https://www.mercadopago.com.br/checkout/mock",
    ...identity,
  }), { status: 201, headers: { "content-type": "application/json" } });
}

function preferenceInput(): MercadoPagoPreferenceInput {
  return {
    idempotencyKey: "unit-test-idempotency-key",
    body: {
      items: [{
        id: "mock-item",
        title: "Item de teste unitario",
        quantity: 1,
        unit_price: 1,
        currency_id: "BRL",
      }],
      external_reference: "MOCK-ORDER",
      notification_url: "https://development.example.test/webhook",
      back_urls: {
        success: "https://development.example.test/success",
        pending: "https://development.example.test/pending",
        failure: "https://development.example.test/failure",
      },
      auto_return: "approved",
      metadata: {},
    },
  };
}
