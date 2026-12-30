import { expect, it } from "vitest";
import { createReconcile } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";
import { bank, ctx, exact, tolerance, verify } from "./pools.mjs";

const kit = createReconcile({ wasm: loadReconcileWasm() });
const initial = kit.init({ ctx }).state;
const input = (state = initial) => ({ baseTx: state.tx, state, ctx });
const add = items => ({ op: "addItems", items });
const auto = (...rules) => ({ op: "autoMatch", rules });
const start = items => kit.addItems({ ...input(), items }).state;
const limit = (fn, reason, observed, cap) => expect(fn).toThrow(expect.objectContaining({
  code: "LimitExceeded", details: { reason, observed, limit: cap },
}));

it("clears the two currency shards together, including replay from their sorted union", () => {
  const usd = bank(1000, 1100, "USD", "U"), eur = bank(1000, 1100, "EUR", "E");
  const combined = kit.apply({ ...input(), edits: [add([...usd, ...eur]), auto(exact, tolerance)] });
  verify(kit, combined, 2000, 2200);
  const first = start(usd);
  const state = { ...first, items: [...start(eur).items, ...first.items] };
  const replay = kit.autoMatch({ ...input(state), rules: [exact] });
  expect(replay.state.events).toEqual(combined.state.events);
  verify(kit, replay, 2000, 2200);
}, 30_000);

it.each([[2048, 2048], [2000, 2200], [5000, 5400]])("indexes all reference misses before tolerance: %i × %i", (n, m) => {
  const items = bank(n, m, "USD", "", true);
  const result = kit.apply({ ...input(), edits: [add(items.reverse()), auto(exact, tolerance)] });
  verify(kit, result, n, m);
  expect(result.state.events.every(e => e.group.ruleId === "weak")).toBe(true);
  if (n === 2048) {
    const state = start(items);
    const plan = kit.proposeMatches({ state, rules: [exact, tolerance] });
    expect(plan.proposals).toEqual(result.state.events.map(e => e.group));
    expect(plan.exceptions).toEqual([]);
  }
}, 30_000);

it("accepts exactly 16,384 items, replays 8,192 exact matches and refuses the next item", () => {
  const items = bank(8192, 8192);
  const result = kit.apply({ ...input(), edits: [add(items), auto(exact, tolerance)] });
  verify(kit, result, 8192, 8192);
  expect(result.diff.changedInputs).toHaveLength(24576);
  limit(() => kit.addItems({ ...input(result.state), items: [{ ...items[0], id: "extra" }] }), "items", 16385, 16384);
}, 30_000);

it("never emits a metadata-heavy journal too large to replay within the ABI node budget", () => {
  const metadata = Object.fromEntries(Array.from("abcdefghijklmnop", key => [key, ""]));
  const state = start(bank(8000, 8000).map(row => ({ ...row, metadata })));
  limit(() => kit.autoMatch({ ...input(state), rules: [exact] }), "snapshotNodes", 528006, 499984);
  expect(kit.validate({ state }).tx).toBe("1");
}, 30_000);

it("accepts 256 allocations per side but not 257", () => {
  const state = start(bank(257, 257));
  const legs = side => state.items.filter(x => x.item.side === side)
    .map(({ item }) => ({ itemId: item.id, amountMinor: item.amountMinor }));
  const group = { id: "batch", leftAllocations: legs("left"), rightAllocations: legs("right"), variances: [] };
  limit(() => kit.clear({ ...input(state), group }), "leftAllocations", 257, 256);
  const result = kit.clear({ ...input(state), group: {
    ...group, leftAllocations: group.leftAllocations.slice(1), rightAllocations: group.rightAllocations.slice(1),
  } });
  expect(result.state.items.filter(x => x.openAmountMinor !== "0")).toHaveLength(2);
});

it("restricts repeated amounts by date before counting pairs, including signed endpoints of each window", () => {
  const items = bank(2500, 2700).map(item => {
    const i = Number(item.id.slice(1));
    const delta = item.side === "left" ? 0 : i % 2 ? -10 : 10;
    return { ...item, dateMs: String(i * 21 + delta), amountMinor: i % 5 ? "1" : "-1" };
  });
  verify(kit, kit.apply({ ...input(), edits: [add(items), auto(tolerance)] }), 2500, 2700);
}, 30_000);

it("quarantines a dense 180-item tie and refuses 8,193 choices without partial clearing", () => {
  const dense = n => bank(n, n).map(item => ({ ...item, amountMinor: "10000", ref: " same " }));
  const items = dense(90);
  for (const rule of [exact, tolerance]) {
    const result = kit.proposeMatches({ state: start(items), rules: [rule] });
    expect(result).toEqual({ proposals: [], exceptions: [{
      ruleId: rule.id, code: "AmbiguousCandidate", competingIds: items.map(x => x.id).sort(),
    }] });
    limit(() => kit.apply({ ...input(), edits: [add(dense(91)), auto(rule)] }), "choices", 8193, 8192);
  }
});

it("refuses incomplete subset searches on both sides, including after a successful pass", () => {
  const rule = { id: "set", kind: "subset_sum_1_to_n" };
  const [anchor, other] = bank(1, 1);
  const pool = (amount, count) => [{ ...anchor, amountMinor: String(amount), counterparty: "acct" },
    ...Array.from({ length: count }, (_, i) => ({ ...other, id: `b${i}`, ref: "", amountMinor: "10000",
      counterparty: i < 2 ? "acct" : "other" }))];
  const propose = (items, pass) => kit.proposeMatches({ state: start(items), rules: [pass] });
  for (const reverse of [false, true]) {
    const pass = reverse ? { ...rule, kind: "n_to_1" } : rule;
    const items = pool(30000, 1499).map((x, i) => ({
      ...x, side: reverse ? i ? "left" : "right" : x.side, amountMinor: i ? ["10000", "20000", "5000"][(i - 1) % 3] : x.amountMinor,
    }));
    limit(() => propose(items, pass), "maxCandidates", 25, 24);
    const narrowed = propose(items, { ...pass, matchCounterparty: true });
    expect(narrowed.proposals).toHaveLength(1);
    expect(narrowed.exceptions).toEqual([]);
    const square = bank(750, 750).map((x, i) => ({ ...x, amountMinor: ["10000", "20000", "5000"][i % 3] }));
    limit(() => kit.apply({ ...input(), edits: [add(square), auto(pass)] }), "maxCandidates", 25, 24);
  }
  for (const target of [100000, 50000]) limit(() => propose(pool(target, 24), rule), "maxSteps", 100001, 100000);
  limit(() => propose(pool(50000, 24), { ...rule, maxGroupSize: 5 }), "choices", 8193, 8192);
  const state = start([...pool(30000, 25), ...bank(1, 1, "USD", "ok").map(item => ({ ...item, amountMinor: "500" }))]);
  limit(() => kit.autoMatch({ ...input(state), rules: [exact, rule] }), "maxCandidates", 25, 24);
  expect(kit.proposeMatches({ state, rules: [exact] }).proposals).toHaveLength(1);
});
