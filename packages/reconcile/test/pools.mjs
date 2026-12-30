import assert from "node:assert/strict";

export const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
export const exact = { id: "ref", kind: "exact_ref_amount" };
export const tolerance = { id: "weak", kind: "tolerance_1_to_1", maxDateWindowMs: "10" };

export function bank(n, m, currency = "USD", tag = "", miss = false) {
  const rows = (side, count, prefix, ref) => Array.from({ length: count }, (_, i) => ({
    side, id: `${tag}${prefix}${i}`, amountMinor: String(10000 + i), dateMs: "1", currency, ref: `${ref}${i}`,
  }));
  return [...rows("left", n, "l", "r"), ...rows("right", m, "r", miss ? "q" : "r")];
}

export function verify(kit, result, n, m) {
  const { state, diff } = result;
  assert.equal(state.items.length, n + m);
  assert.equal(state.events.length, n);
  assert.equal(state.items.filter(x => x.openAmountMinor !== "0").length, m - n);
  assert.deepEqual(diff.exceptions, []);
  for (const { group } of state.events) {
    const [left] = group.leftAllocations;
    const [right] = group.rightAllocations;
    assert.equal(left.itemId.replace("l", "r"), right.itemId);
    assert.equal(left.amountMinor, right.amountMinor);
    assert.deepEqual(group.variances, []);
  }
  assert.equal(kit.validate({ state }).tx, state.tx);
}
