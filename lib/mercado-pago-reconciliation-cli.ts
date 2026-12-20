// No credentials, database or network imports: this command's safety contract is
// independently testable before the runtime dependencies are loaded.
export function parsePaymentReconciliationArgs(args: string[]) {
  const [mode, order, paymentId, confirmation, ...extra] = args;
  if ((mode !== "--check" && mode !== "--apply") || !/^BR[A-Z0-9]{1,30}$/.test(order ?? "")
    || (paymentId != null && !/^\d{1,32}$/.test(paymentId)) || extra.length) {
    throw new Error("invalid_arguments");
  }
  if (mode === "--apply" && (!paymentId || confirmation !== `confirm:${order}:${paymentId}`)) {
    throw new Error("explicit_pair_confirmation_required");
  }
  if (mode === "--check" && confirmation) throw new Error("invalid_arguments");
  return { mode, order, paymentId } as const;
}

type Inspection = { ready: boolean; reason?: string; nextPaymentStatus?: string; nextOrderStatus?: string };
type Dependencies = {
  inspect: (order: string, paymentId: string) => Promise<Inspection>;
  apply: (order: string, paymentId: string) => Promise<{ updated: boolean; reason?: string; paymentStatus?: string; orderStatus?: string }>;
  discover: (order: string) => Promise<string[]>;
};

export async function runPaymentReconciliation(
  command: ReturnType<typeof parsePaymentReconciliationArgs>, dependencies: Dependencies,
) {
  let paymentId = command.paymentId;
  if (!paymentId) {
    const candidates = await dependencies.discover(command.order);
    if (candidates.length !== 1) {
      return { ready: false, reason: candidates.length ? "ambiguous_payments" : "no_payments_found", candidates };
    }
    [paymentId] = candidates;
  }
  const inspection = await dependencies.inspect(command.order, paymentId);
  if (command.mode === "--check" || !inspection.ready) return { ...inspection, paymentId };
  // Re-fetch the official payment at application time; never apply a dry-run
  // snapshot or force a transition after concurrent changes.
  return { ...await dependencies.apply(command.order, paymentId), paymentId };
}
