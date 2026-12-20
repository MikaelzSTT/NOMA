import { db } from "../../lib/db";
import {
  inspectMercadoPagoPaymentReconciliation,
  reconcileMercadoPagoReturn,
} from "../../lib/orders";

const ORDER_NUMBER = "BR20E0524B0E64E42A";
const PAYMENT_ID = "184539127540";
const CONFIRMATION = `reconcile-existing:${ORDER_NUMBER}:${PAYMENT_ID}`;
const mode = process.argv[2];

async function main() {
  if (mode !== "--check" && mode !== "--apply") {
    fail("uso: reconcile-existing-mercado-pago-payment.sh --check|--apply");
  }
  const inspection = await inspectMercadoPagoPaymentReconciliation(ORDER_NUMBER, PAYMENT_ID);
  process.stdout.write(`${JSON.stringify({ mode, ...inspection })}\n`);
  if (!inspection.ready) process.exitCode = 2;
  if (mode === "--apply" && inspection.ready) {
    if (process.env.NOMA_CONFIRM_PAYMENT_RECONCILIATION !== CONFIRMATION) {
      fail("confirmacao explicita ausente; nenhuma atualizacao foi executada");
    }
    const result = await reconcileMercadoPagoReturn(ORDER_NUMBER, PAYMENT_ID);
    process.stdout.write(`${JSON.stringify({ mode: "--apply-result", ...result })}\n`);
    if (!result.updated) process.exitCode = 3;
  }
}

void main()
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : "reconciliation_failed"}\n`);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());

function fail(message: string): never {
  throw new Error(message);
}
