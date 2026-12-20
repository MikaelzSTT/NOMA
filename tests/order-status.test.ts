import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {
    order: { findUnique: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ db: mocks.db }));

import { GET } from "@/app/api/orders/[order]/status/route";
import {
  createOrderStatusCredential,
  hashOrderStatusToken,
  publicPaymentStatus,
} from "@/lib/order-status";

const SECRET = "order-status-test-secret-with-at-least-32-bytes";
const credential = createOrderStatusCredential(SECRET);
const otherCredential = createOrderStatusCredential(SECRET);

describe("GET /api/orders/[order]/status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as unknown as { requestBuckets: Map<string, unknown> }).requestBuckets.clear();
    mocks.db.order.findUnique.mockResolvedValue(orderFixture());
  });

  it("consulta o proprio pedido com Bearer token", async () => {
    const response = await statusRequest("BRORDER0001", credential.token);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Authorization");
    await expect(response.json()).resolves.toEqual({
      orderNumber: "BRORDER0001",
      status: "pending",
      updatedAt: "2026-10-18T12:00:00.000Z",
    });
    expect(mocks.db.order.findUnique).toHaveBeenCalledWith({
      where: { publicOrderNumber: "BRORDER0001" },
      select: {
        publicOrderNumber: true,
        paymentStatus: true,
        updatedAt: true,
        orderStatusTokenHash: true,
      },
    });
  });

  it("não autoriza token incorreto", async () => {
    const wrongToken = `${credential.token.slice(0, -1)}${credential.token.endsWith("A") ? "B" : "A"}`;

    const response = await statusRequest("BRORDER0001", wrongToken);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "order_not_found" });
  });

  it("não autoriza token pertencente a outro pedido", async () => {
    const response = await statusRequest("BRORDER0001", otherCredential.token);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "order_not_found" });
  });

  it("não diferencia pedido inexistente", async () => {
    mocks.db.order.findUnique.mockResolvedValue(null);

    const response = await statusRequest("BRMISSING0001", credential.token);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "order_not_found" });
  });

  it("não cria acesso para pedido antigo sem token", async () => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ orderStatusTokenHash: null }));

    const response = await statusRequest("BRORDER0001", credential.token);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "order_not_found" });
  });

  it.each([
    ["PENDING", "pending"],
    ["IN_PROCESS", "processing"],
    ["APPROVED", "approved"],
    ["REJECTED", "rejected"],
    ["CANCELLED", "cancelled"],
    ["REFUNDED", "refunded"],
  ] as const)("mapeia %s para %s", async (paymentStatus, expected) => {
    mocks.db.order.findUnique.mockResolvedValue(orderFixture({ paymentStatus }));

    const response = await statusRequest("BRORDER0001", credential.token);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: expected });
    expect(publicPaymentStatus(paymentStatus)).toBe(expected);
  });

  it("não aceita token em parâmetro da URL", async () => {
    const response = await GET(
      new NextRequest(`https://noma.test/api/orders/BRORDER0001/status?token=${credential.token}`),
      { params: Promise.resolve({ order: "BRORDER0001" }) },
    );

    expect(response.status).toBe(404);
  });

  it("exige HTTPS fora do desenvolvimento local", async () => {
    const response = await GET(
      new NextRequest(new Request("http://noma.test/api/orders/BRORDER0001/status", {
        headers: { authorization: `Bearer ${credential.token}` },
      })),
      { params: Promise.resolve({ order: "BRORDER0001" }) },
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.db.order.findUnique).not.toHaveBeenCalled();
  });
});

function statusRequest(orderNumber: string, token: string) {
  return GET(
    new NextRequest(new Request(`https://noma.test/api/orders/${orderNumber}/status`, {
      headers: {
        authorization: `Bearer ${token}`,
        "x-forwarded-for": "203.0.113.20",
      },
    })),
    { params: Promise.resolve({ order: orderNumber }) },
  );
}

function orderFixture(overrides: Record<string, unknown> = {}) {
  return {
    publicOrderNumber: "BRORDER0001",
    paymentStatus: "PENDING",
    updatedAt: new Date("2026-10-18T12:00:00.000Z"),
    orderStatusTokenHash: hashOrderStatusToken(credential.token),
    ...overrides,
  };
}
