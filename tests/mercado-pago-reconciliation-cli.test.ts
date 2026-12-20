import { describe, expect, it, vi } from "vitest";
import { parsePaymentReconciliationArgs, runPaymentReconciliation } from "@/lib/mercado-pago-reconciliation-cli";

function dependencies() {
  return {
    inspect: vi.fn().mockResolvedValue({ ready: true, nextPaymentStatus: "CANCELLED", nextOrderStatus: "CANCELLED" }),
    apply: vi.fn().mockResolvedValue({ updated: true }),
    discover: vi.fn().mockResolvedValue(["123"]),
  };
}

describe("explicit, bounded operational reconciliation", () => {
  it.each([
    [], ["--apply", "BRTEST", "123"], ["--apply", "BRTEST", "123", "confirm:OTHER:123"],
    ["--apply", "BRTEST"], ["--check", "BRTEST", "invalid"],
    ["--check", "BRTEST", "123", "extra"], ["--check", "BRTEST", "123", "", "extra"],
  ].map((args) => ({ args })))("rejects unsafe or ambiguous command arguments: %j", ({ args }) => {
    expect(() => parsePaymentReconciliationArgs(args)).toThrow();
  });

  it("check with exact pair cannot write", async () => {
    const deps = dependencies();
    await runPaymentReconciliation(parsePaymentReconciliationArgs(["--check", "BRTEST", "123"]), deps);
    expect(deps.inspect).toHaveBeenCalledWith("BRTEST", "123");
    expect(deps.discover).not.toHaveBeenCalled();
    expect(deps.apply).not.toHaveBeenCalled();
  });

  it("discovers missing payment ID by order but still inspects official payment", async () => {
    const deps = dependencies();
    await runPaymentReconciliation(parsePaymentReconciliationArgs(["--check", "BRTEST"]), deps);
    expect(deps.discover).toHaveBeenCalledWith("BRTEST");
    expect(deps.inspect).toHaveBeenCalledWith("BRTEST", "123");
    expect(deps.apply).not.toHaveBeenCalled();
  });

  it.each([[], ["123", "456"]].map((candidates) => ({ candidates })))("does not select a payment from ambiguous or empty search: %j", async ({ candidates }) => {
    const deps = dependencies();
    deps.discover.mockResolvedValue(candidates);
    const result = await runPaymentReconciliation(parsePaymentReconciliationArgs(["--check", "BRTEST"]), deps);
    expect(result).toMatchObject({ ready: false });
    expect(deps.inspect).not.toHaveBeenCalled();
    expect(deps.apply).not.toHaveBeenCalled();
  });

  it("requires exact pair confirmation and fetches again on application", async () => {
    const deps = dependencies();
    await runPaymentReconciliation(parsePaymentReconciliationArgs(["--apply", "BRTEST", "123", "confirm:BRTEST:123"]), deps);
    expect(deps.inspect).toHaveBeenCalledBefore(deps.apply);
    expect(deps.apply).toHaveBeenCalledWith("BRTEST", "123");
  });

  it("failed inspection never applies", async () => {
    const deps = dependencies();
    deps.inspect.mockResolvedValue({ ready: false });
    await runPaymentReconciliation(parsePaymentReconciliationArgs(["--apply", "BRTEST", "123", "confirm:BRTEST:123"]), deps);
    expect(deps.apply).not.toHaveBeenCalled();
  });

  it("temporary API failure cannot become approval", async () => {
    const deps = dependencies();
    deps.inspect.mockRejectedValue(new Error("temporary"));
    await expect(runPaymentReconciliation(parsePaymentReconciliationArgs(["--check", "BRTEST", "123"]), deps)).rejects.toThrow("temporary");
    expect(deps.apply).not.toHaveBeenCalled();
  });
});
