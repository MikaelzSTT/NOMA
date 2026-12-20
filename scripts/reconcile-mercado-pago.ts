import { parsePaymentReconciliationArgs, runPaymentReconciliation } from "../lib/mercado-pago-reconciliation-cli";

async function main() {
  // Validate intent before importing anything that can connect to a service.
  const command = parsePaymentReconciliationArgs(process.argv.slice(2));
  if (!process.env.DATABASE_URL || !process.env.MERCADO_PAGO_ACCESS_TOKEN
    || !process.env.MERCADO_PAGO_SELLER_USER_ID && !process.env.MERCADO_PAGO_TEST_SELLER_USER_ID
    || !["test", "production"].includes(process.env.MERCADO_PAGO_CREDENTIAL_ENVIRONMENT ?? "")) {
    throw new Error("explicit_reconciliation_environment_required");
  }
  const { db } = await import("../lib/db");
  try {
    const { inspectMercadoPagoPaymentReconciliation, applyMercadoPagoPaymentUpdate } = await import("../lib/orders");
    const { searchMercadoPagoPaymentIds } = await import("../lib/mercado-pago");
    const result = await runPaymentReconciliation(command, {
      inspect: inspectMercadoPagoPaymentReconciliation,
      discover: async (orderNumber) => {
        const order = await db.order.findUnique({ where: { publicOrderNumber: orderNumber }, select: { externalReference: true } });
        if (!order) throw new Error("order_not_found");
        return searchMercadoPagoPaymentIds(order.externalReference);
      },
      apply: async (orderNumber, paymentId) => {
        const order = await db.order.findUnique({ where: { publicOrderNumber: orderNumber }, select: { externalReference: true } });
        if (!order) throw new Error("order_not_found");
        return applyMercadoPagoPaymentUpdate(paymentId, { expectedExternalReference: order.externalReference });
      },
    });
    // This allowlist deliberately excludes provider payloads and error messages.
    process.stdout.write(`${JSON.stringify({
      mode: command.mode, order: command.order, paymentId: "paymentId" in result ? result.paymentId : command.paymentId,
      ready: "ready" in result ? result.ready : undefined,
      updated: "updated" in result ? result.updated : undefined,
      reason: result.reason,
      candidates: "candidates" in result ? result.candidates : undefined,
      nextPaymentStatus: "nextPaymentStatus" in result ? result.nextPaymentStatus : undefined,
      nextOrderStatus: "nextOrderStatus" in result ? result.nextOrderStatus : undefined,
      paymentStatus: "paymentStatus" in result ? result.paymentStatus : undefined,
      orderStatus: "orderStatus" in result ? result.orderStatus : undefined,
    })}\n`);
    if (!("ready" in result && result.ready) && !("updated" in result && result.updated)) process.exitCode = 2;
  } finally {
    await db.$disconnect();
  }
}

main().catch(() => {
  process.stderr.write("reconciliation_failed: review arguments, configuration or service availability; no force applied\n");
  process.exitCode = 1;
});
