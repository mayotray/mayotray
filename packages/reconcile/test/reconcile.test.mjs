import { describe, expect, it } from "vitest";
import { canonical, compileBuild, HostError, loadEngine, run } from "@mayotray/host";
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createReconcile, fromRows, ReconcileError, toRows } from "@mayotray/reconcile";
import { loadReconcileWasm } from "@mayotray/reconcile/node";
import { ctx, exercise } from "./statement.mjs";

const bytes = loadReconcileWasm();
const wasm = compileBuild(bytes);
const kit = createReconcile({ wasm });
const root = kit.init({ ctx }).state;
const input = state => ({ state, ctx, baseTx: state.tx });
const item = (id, side, amount, extra = {}) => ({ id, side, dateMs: "1", currency: "USD", amountMinor: String(amount), ...extra });
const left = (n, id = "a", extra) => item(id, "left", n, extra);
const right = (n, id = "b", extra) => item(id, "right", n, extra);
const start = (...items) => kit.addItems({ ...input(root), items }).state;
const allocation = (itemId, n) => ({ itemId, amountMinor: String(n) });
const variance = (n, kind = "fee") => ({ kind, amountMinor: String(n), reason: "adjustment" });
const pair = (n, m = n, variances = []) => ({
  id: "group", leftAllocations: [allocation("a", n)], rightAllocations: [allocation("b", m)], variances,
});
const clear = (state, group) => kit.clear({ ...input(state), group }).state;
const unmatch = (state, clearingId = "group") => kit.unmatch({ ...input(state), clearingId }).state;
const period = { statementStartMinor: "10", statementEndMinor: "110", cutoffMs: "1" };
const min = -(1n << 63n), max = -min - 1n;
const exact = { id: "ref", kind: "exact_ref_amount" };
const date = { id: "date", kind: "tolerance_1_to_1", maxDateWindowMs: "1" };
const subset = { id: "multiple", kind: "subset_sum_1_to_n" };
const propose = (state, ...rules) => kit.proposeMatches({ state, rules });
const refused = (fn, code, details = {}) => {
  expect(fn).toThrow(expect.objectContaining({ code, details: expect.objectContaining(details) }));
};

it("clears the full statement and transfers active adjustments into an independent trial balance", () => {
  const { state, postings } = exercise(bytes);
  expect(fromRows(toRows(state).reverse())).toEqual(state);
  const ledger = createLedger({ wasm: loadLedgerWasm() });
  const accounts = [...new Set(postings.flatMap(p => p.lines.map(line => line.accountId)))];
  const journal = ledger.apply({ ...input(ledger.init({ ctx }).state), edits: [
    ...accounts.map(id => ({ op: "createAccount", id, kind: id === "reconciliation" ? "asset" : "expense", currency: "USD" })),
    ...postings.map(({ lines }, i) => ({ op: "post", date: "2026-12-31", id: `adjustment-${i}`, lines })),
  ] });
  expect(ledger.trialBalance({ state: journal.state }).totals).toEqual([{ currency: "USD", credits: "2278", debits: "2278" }]);
});

describe("matching", () => {
  it("uses pass priority, nonblank folded references, currency and remaining signed balances", () => {
    const state = start(left(10, "a", { ref: " Invoice-12 " }), right(10, "b", { ref: "invoice-12", dateMs: "999" }),
      right(10, "near"), right(10, "eur", { ref: "invoice-12", currency: "EUR" }), right(-10, "refund", { ref: "invoice-12" }));
    expect(propose(state, exact, date).proposals[0].rightAllocations).toEqual([allocation("b", 10)]);
    expect(propose(state, date, exact).proposals[0].rightAllocations).toEqual([allocation("near", 10)]);
    expect(propose(start(left(10), right(10)), exact).proposals).toEqual([]);
    const partial = clear(start(left(-60), right(-100), left(-40, "later")), pair(-60));
    expect(propose(partial, date).proposals[0].rightAllocations).toEqual([allocation("b", -40)]);
  });

  it("scores variance then distance, enforces optional counterparty and never compares i64-overflow dates", () => {
    const state = start(left(10, "a", { counterparty: "payer" }), right(10, "wrong"),
      right(11, "close", { counterparty: "payer" }), right(10, "far", { dateMs: "2", counterparty: " PAYER " }));
    expect(propose(state, { ...date, maxVarianceMinor: "1", matchCounterparty: true }).proposals[0].rightAllocations)
      .toEqual([allocation("far", 10)]);
    expect(propose(state, date).proposals[0].rightAllocations).toEqual([allocation("wrong", 10)]);
    const distant = start(left(min, "a", { dateMs: String(min) }), right(min, "b", { dateMs: String(max) }));
    expect(propose(distant, { ...date, maxDateWindowMs: String(max) }).proposals).toEqual([]);
  });

  it("quarantines equal-score overlaps on either side before falling back, independent of input order", () => {
    const items = [left(100), left(100, "c"), right(100), right(100, "d"), right(101, "other")];
    const rules = [date, { ...date, id: "second", maxVarianceMinor: "1" }];
    const result = kit.autoMatch({ ...input(start(...items)), rules });
    const exceptions = [{ code: "AmbiguousCandidate", competingIds: ["a", "b", "c", "d"], ruleId: "date" }];
    expect(result.exceptions).toEqual(exceptions);
    expect(result.state.events).toEqual([]);
    expect(propose(start(...items.reverse()), ...rules)).toEqual({ proposals: [], exceptions });
    const refs = [left(1), right(1), right(1, "later", { dateMs: "42" })].map(i => ({ ...i, ref: "SAME" }));
    expect(propose(start(...refs), exact, date).exceptions[0].competingIds).toEqual(["a", "b", "later"]);
  });

  it("handles signed reverse batches, overlapping subsets and checked subset overflow", () => {
    const state = start(left(-40), left(-60, "c"), right(-102));
    const rules = [{ ...subset, kind: "n_to_1", maxVarianceMinor: "2", varianceKind: "fx" }];
    const result = kit.autoMatch({ ...input(state), rules }).state;
    expect(result.items.map(row => row.openAmountMinor)).toEqual(["0", "0", "0"]);
    expect(kit.toLedgerPostings({ state: result })[0].lines[0]).toEqual(
      { accountId: "fx", currency: "USD", amount: "2", side: "credit" });
    expect(propose(start(left(10), right(3), right(7, "c"), right(7, "d")), subset).exceptions[0].competingIds)
      .toEqual(["a", "b", "c", "d"]);
    const large = start(left(max), right(max - 1n), right(2, "large"), right(1, "unit"));
    expect(propose(large, subset).proposals[0].rightAllocations.map(a => a.itemId)).toEqual(["b", "unit"]);
  });

  it("matches exhaustive small-pool subset oracles without ID tiebreaks", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const amounts = Array.from({ length: 6 }, (_, i) => BigInt(((seed * 13 + i * 7) % 17) + 1));
      const target = BigInt((seed * 31) % 50 + 1);
      const candidates = [];
      for (let mask = 1; mask < 64; mask++) {
        const indices = amounts.map((_, i) => i).filter(i => mask & (1 << i));
        if (indices.length < 2 || indices.length > 4) continue;
        const delta = indices.reduce((sum, i) => sum + amounts[i], -target);
        const score = delta < 0n ? -delta : delta;
        if (score <= 2n) candidates.push({ score, indices });
      }
      const best = candidates.filter(c => !candidates.some(other => other.score < c.score));
      const state = start(left(target), ...amounts.map((n, i) => right(n, `r${i}`)));
      const result = propose(state, { ...subset, maxGroupSize: 4, maxVarianceMinor: "2" });
      expect(result.proposals.length).toBe(Number(best.length === 1));
      expect(result.exceptions.length).toBe(Number(best.length > 1));
      if (best.length === 1) expect(result.proposals[0].rightAllocations.map(x => x.itemId))
        .toEqual(best[0].indices.map(i => `r${i}`));
    }
  });

  it("refuses incomplete searches with measured limits, even after a valid subset", () => {
    const state = start(left(10), right(3), right(7, "c"), right(7, "d"));
    for (const [key, value, observed, limit] of [["maxSteps", 2, 3, 2], ["maxCandidates", 2, 3, 2], ["maxGroupSize", 9, 9, 8]]) {
      refused(() => kit.autoMatch({ ...input(state), rules: [{ ...subset, [key]: value }] }), "LimitExceeded",
        { reason: key, observed, limit });
    }
    refused(() => propose(state, { ...date, predicate: "ignored" }), "InvalidRequest");
    refused(() => propose(state, { ...date, maxDateWindowMs: "-1" }), "InvalidRule");
    refused(() => propose(state, { ...date, kind: "script" }), "InvalidRule");
  });
});

describe("conservation and period replay", () => {
  it("permits many-to-many partial allocations and reverses them exactly, keeping an audit trail", () => {
    const state = start(left(100), right(90), left(70, "c"), right(200, "d"));
    const group = { ...pair(70, 89), leftAllocations: [allocation("a", 70), allocation("c", 70)],
      rightAllocations: [allocation("b", 89), allocation("d", 50)], variances: [variance(-1, "write_off")] };
    const next = clear(state, group);
    expect(next.items.map(x => x.openAmountMinor)).toEqual(["30", "1", "0", "150"]);
    const restored = unmatch(next);
    expect(restored.items).toEqual(state.items);
    expect(restored.events).toEqual([{ action: "clear", group }, { action: "unmatch", clearingId: "group" }]);
    expect(kit.toLedgerPostings({ state: restored })).toEqual([]);
    refused(() => unmatch(restored), "AlreadyReversed");
    refused(() => clear(restored, group), "DuplicateId");
    expect(kit.fork({ state: restored }).state).toEqual({ ...restored, tx: "0" });
  });

  it("refuses forged or overdrawn groups and rolls back an entire failed batch", () => {
    const state = start(left(-100), right(-110));
    const before = canonical(state);
    for (const [group, error] of [
      [pair(-101), "OverAllocated"], [pair(1), "InvalidAllocation"], [pair(-90, -91), "UnbalancedClearing"],
      [pair(-90, -91, [variance(1)]), "UnbalancedClearing"], [pair(-90, -90, [variance(0)]), "InvalidVariance"],
      [{ ...pair(-90), leftAllocations: [allocation("b", -90)] }, "WrongSide"],
      [{ ...pair(-90), leftAllocations: [allocation("missing", -90)] }, "UnknownItem"],
      [{ ...pair(-90), leftAllocations: [allocation("a", -45), allocation("a", -45)] }, "InvalidAllocation"],
    ]) refused(() => clear(state, group), error);
    refused(() => kit.apply({ ...input(state), edits: [{ op: "clear", group: pair(-90) },
      { op: "clear", group: { ...pair(-20), id: "more" } }] }), "OverAllocated");
    expect(canonical(state)).toBe(before);
    refused(() => clear(start(left(1), right(1, "b", { currency: "CAD" })), pair(1)), "CurrencyMismatch");
  });

  it("checks i64 at every addition and accepts the exact signed endpoints", () => {
    for (const n of [min, max]) {
      const state = start(left(n), right(n));
      expect(unmatch(clear(state, pair(n))).items).toEqual(state.items);
    }
    const state = start(left(max), left(1, "extra"), right(max));
    refused(() => clear(state, { ...pair(max), leftAllocations: [allocation("a", max), allocation("extra", 1)] }), "Overflow");
    refused(() => clear(state, pair(max, max, [variance(1)])), "Overflow");
    refused(() => clear(state, pair(1, 1, [variance(max), variance(1)])), "Overflow");
    refused(() => kit.certificate({ state: clear(state, pair(max)), period }), "Overflow");
    for (const n of [String(min - 1n), String(max + 1n), "-0", "01", "1.0", "1e3", "+1"]) {
      refused(() => start(left(n)), "InvalidRequest");
    }
  });

  it("locks only closed statement activity; in-transit items may clear in the next period", () => {
    const state = start(left(100), right(100), right(20, "pending"));
    refused(() => kit.closePeriod({ ...input(state), ...period }), "UnbalancedPeriod");
    const paid = clear(state, pair(100));
    refused(() => kit.closePeriod({ ...input(paid), ...period, statementEndMinor: "100" }), "UnbalancedPeriod");
    const { state: closed, certificate } = kit.closePeriod({ ...input(paid), ...period });
    expect(certificate.inTransit).toEqual([{ itemId: "pending", openAmountMinor: "20" }]);
    refused(() => unmatch(closed), "PeriodClosed");
    refused(() => kit.addItems({ ...input(closed), items: [left(20, "late")] }), "PeriodClosed");
    const later = kit.addItems({ ...input(closed), items: [left(20, "later", { dateMs: "2" })] }).state;
    const matched = kit.autoMatch({ ...input(later), rules: [date] }).state;
    expect(matched.items.every(row => row.openAmountMinor === "0")).toBe(true);
    expect(unmatch(matched, "auto-3").items).toEqual(later.items);
    refused(() => kit.closePeriod({ ...input(matched), ...period, cutoffMs: "2" }), "UnbalancedPeriod");
    const tampered = structuredClone(matched);
    tampered.events[1].certificate.inTransit = [];
    refused(() => kit.validate({ state: tampered }), "InvalidSnapshot");
  });

  it("keeps statement currencies separate and refuses groups straddling a cutoff", () => {
    const mixed = clear(start(left(100), right(100), left(20, "cad", { currency: "CAD" })), pair(100));
    refused(() => kit.certificate({ state: mixed, period }), "CurrencyMismatch");
    expect(kit.closePeriod({ ...input(mixed), ...period, currency: "USD" }).closed).toBe(true);
    const state = clear(start(left(50), left(50, "c", { dateMs: "2" }), right(100)),
      { ...pair(100), leftAllocations: [allocation("a", 50), allocation("c", 50)] });
    refused(() => kit.closePeriod({ ...input(state), ...period }), "CrossPeriod");
  });
});

it("checks exact ABI shape, stale tx, tampered balances, row keys and typed error causes", () => {
  const engine = loadEngine(wasm);
  expect(engine.info).toEqual({ abi: 1, schema: 1, kit: "mayotray.reconcile", hooks: [],
    capabilities: ["apply", "certificate", "fork", "init", "proposeMatches", "toLedgerPostings", "validate"] });
  for (const state of [{}, { ...root, unknown: true }, { ...root, schema: "1" }]) {
    expect(engine.run({ v: 1, op: "validate", state })).toMatchObject({ ok: false, code: "InvalidRequest" });
  }
  const state = start(left("9007199254740993", "a", { memo: "café", metadata: { source: "付款", z: "Ω" } }));
  expect(fromRows(toRows(state))).toEqual(state);
  const rows = toRows(state);
  refused(() => fromRows([...rows, rows[1]]), "CorruptHistory");
  refused(() => kit.validate({ state: { ...state, items: [{ ...state.items[0], openAmountMinor: "0" }] } }), "InvalidSnapshot");
  refused(() => kit.clear({ ...input(state), group: pair(1), baseTx: "0" }), "Conflict", { headTx: "1" });
  refused(() => kit.transition({ ...input(state), target: root }), "AppendOnly");
  refused(() => start(left(100, "a", { memo: "x".repeat(513) })), "LimitExceeded", { reason: "memoBytes", observed: 513, limit: 512 });
  const cause = new Error("cause");
  const error = new ReconcileError("Overflow", { key: "a" }, { cause });
  expect(error).toBeInstanceOf(HostError);
  expect(error.cause).toBe(cause);
});

it("canonicalizes caller-defined metadata keys even on unsorted raw ABI frames", () => {
  const metadata = { z: "last", a: "first" };
  const line = left(1, "wire", { metadata });
  const requests = [
    { op: "apply", v: 1, ...input(root), edits: [{ op: "addItems", items: [line] }] },
    { op: "fork", v: 1, state: { ...root, items: [{ item: line, openAmountMinor: "1" }] } },
  ];
  for (const request of requests) {
    const frame = text => run(wasm, new TextEncoder().encode(text));
    expect(frame(JSON.stringify(request))).toEqual(frame(canonical(request)));
  }
});
