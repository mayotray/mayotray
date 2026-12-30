import { expect, it } from "vitest";
import { run } from "@mayotray/host";
import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";

const wasm = new WebAssembly.Module(loadReconcileWasm());
const kit = createReconcile({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.init({ ctx });

function apply(metadata) {
  const edits = [{ op: "addItems", items: [
    { id: "a", side: "left", amountMinor: "3", currency: "USD", dateMs: "0", metadata },
  ] }];
  const frame = JSON.stringify({ v: 1, op: "apply", ctx, state, baseTx: "0", edits });
  return new TextDecoder().decode(run(wasm, new TextEncoder().encode(frame)));
}

it("returns the same raw refusal for either metadata key order", () => {
  expect(JSON.parse(apply({ a: "ok" })).ok).toBe(true);
  const z = "z".repeat(513), a = "a".repeat(514);
  const invalid = apply({ "!": "x", z });
  expect(JSON.parse(invalid)).toMatchObject({ ok: false, code: "InvalidItem" });
  expect(apply({ z, "!": "x" })).toBe(invalid);
  const oversized = apply({ a, z });
  expect(JSON.parse(oversized)).toMatchObject({ ok: false, code: "LimitExceeded", details: { observed: 514 } });
  expect(apply({ z, a })).toBe(oversized);
});

it.each(["0", "9223372036854775807"])("distinguishes no subset date bound from i64 max at %s", dateMs => {
  const currency = "USD";
  const input = kit.addItems({ state, baseTx: "0", ctx, items: [
    { id: "wire", side: "left", amountMinor: "3", currency, dateMs: "-9223372036854775808" },
    { id: "a", side: "right", amountMinor: "1", currency, dateMs },
    { id: "b", side: "right", amountMinor: "2", currency, dateMs },
  ] });
  const rule = { id: "split", kind: "subset_sum_1_to_n" };
  const propose = options => kit.proposeMatches({ state: input.state, rules: [{ ...rule, ...options }] });
  expect(propose({})).toMatchObject({ exceptions: [], proposals: [{
    leftAllocations: [{ itemId: "wire" }], rightAllocations: [{ itemId: "a" }, { itemId: "b" }],
  }] });
  expect(propose({ maxDateWindowMs: "9223372036854775807" }).proposals).toEqual([]);
});
