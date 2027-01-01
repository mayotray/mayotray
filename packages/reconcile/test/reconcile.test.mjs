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
const signed = { ...subset, id: "net", allowMixedSign: true };
const fee = { ...subset, id: "fee", maxVarianceMinor: "3000", varianceKind: "fee" };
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

describe("signed remittances", () => {
  it("nets the full AR wire and its AP mirror before a fee pass, without guessing partial allocations", () => {
    for (const sign of [1, -1]) {
      const books = [right(sign * 10000, "A"), right(sign * 8000, "B"), right(-sign * 3000, "CM")];
      const state = start(left(sign * 15000, "wire"), ...books);
      expect(propose(state, subset)).toEqual({ proposals: [], exceptions: [] });
      expect(propose(state, { ...fee, allowMixedSign: false }).proposals[0].variances[0].amountMinor)
        .toBe(String(sign * 3000));
      const matched = kit.autoMatch({ ...input(state), rules: [signed, fee] });
      expect(matched.exceptions).toEqual([]);
      expect(matched.state.events).toEqual([{ action: "clear", group: {
        id: "auto-1", ruleId: "net", leftAllocations: [allocation("wire", sign * 15000)],
        rightAllocations: books.map(i => allocation(i.id, i.amountMinor)), variances: [],
      } }]);
      expect(matched.state.items.every(x => x.openAmountMinor === "0")).toBe(true);
      expect(kit.toLedgerPostings({ state: matched.state })).toEqual([]);
      expect(kit.certificate({ state: matched.state, period: {
        cutoffMs: "10", statementStartMinor: "0", statementEndMinor: String(sign * 15000),
      } })).toMatchObject({ balanced: true, varianceTotals: { fee: "0" }, inTransit: [] });
      expect(unmatch(matched.state, "auto-1").items).toEqual(state.items);
      expect(propose(start(left(sign * 12000, "partial"), ...books), signed).proposals).toEqual([]);
    }
  });

  it("filters currency, counterparty and dates before bounding the pool and quarantines signed ties", () => {
    const party = { counterparty: " Acct " };
    const rule = { ...signed, maxCandidates: 3, maxGroupSize: 2, maxDateWindowMs: "10" };
    for (const reverse of [false, true]) {
      const [anchor, other] = reverse ? [right, left] : [left, right];
      const pass = { ...rule, kind: reverse ? "n_to_1" : rule.kind };
      const items = [anchor(15000, "wire", party), anchor(18000, "escape", party), other(18000, "A", party),
        other(-3000, "c1", { counterparty: "acct" }), other(-3000, "foreign", { ...party, currency: "EUR" }),
        other(-3000, "wrong", { counterparty: "other" }), other(-3000, "unlabelled"),
        other(-3000, "late", { ...party, dateMs: "12" })];
      expect(propose(start(...items), pass).proposals).toHaveLength(1);
      const state = start(...items.reverse(), other(-3000, "c2", party));
      const exceptions = [{ ruleId: "net", code: "AmbiguousCandidate", competingIds: ["A", "c1", "c2", "wire"] }];
      expect(propose(state, pass, date)).toEqual({ exceptions, proposals: [] });
      expect(kit.autoMatch({ ...input(state), rules: [pass, date] }).diff.exceptions).toEqual(exceptions);
      refused(() => propose(state, { ...pass, maxCandidates: 2 }), "LimitExceeded",
        { reason: "maxCandidates", observed: 3, limit: 2 });
      refused(() => propose(state, { ...pass, maxSteps: 2 }), "LimitExceeded",
        { reason: "maxSteps", observed: 3, limit: 2 });
    }
    const state = start(left(1), right(3), right(-2, "cm"));
    expect(propose(state, { ...signed, matchCounterparty: true }).proposals).toEqual([]);
    for (const pass of [exact, date]) refused(() => propose(state, { ...pass, allowMixedSign: true }), "InvalidRule");
    refused(() => propose(state, { ...signed, allowMixedSign: "true" }), "InvalidRequest");
  });

  it("agrees with exhaustive signed BigInt subsets including reverse deltas and all equal-score members", () => {
    for (let seed = 1; seed <= 96; seed++) {
      const reverse = seed % 2 === 0;
      const [anchor, other] = reverse ? [right, left] : [left, right];
      const target = BigInt((seed * 23) % 39 - 19 || 1);
      const amounts = Array.from({ length: 7 }, (_, i) => BigInt((seed * 13 + i * 7) % 31 - 15 || -1));
      const candidates = [];
      for (let mask = 1; mask < 128; mask++) {
        const members = amounts.flatMap((n, i) => mask & (1 << i) ? [allocation(`r${i}`, n)] : []);
        if (members.length < 2 || members.length > 4) continue;
        const sum = members.reduce((n, x) => n + BigInt(x.amountMinor), 0n);
        const delta = reverse ? target - sum : sum - target;
        const score = delta < 0n ? -delta : delta;
        if (score <= 2n) candidates.push({ members, delta, score });
      }
      const best = candidates.filter(c => !candidates.some(x => x.score < c.score));
      const state = start(anchor(target, "wire"), ...amounts.map((n, i) => other(n, `r${i}`)).reverse());
      const rule = { ...signed, kind: reverse ? "n_to_1" : signed.kind, maxGroupSize: 4, maxVarianceMinor: "2" };
      const { proposals, exceptions } = propose(state, rule);
      expect(proposals.length).toBe(Number(best.length === 1));
      expect(exceptions.length).toBe(Number(best.length > 1));
      if (best.length === 1) {
        expect(reverse ? proposals[0].leftAllocations : proposals[0].rightAllocations).toEqual(best[0].members);
        expect(proposals[0].variances.map(x => x.amountMinor)).toEqual(best[0].delta ? [String(best[0].delta)] : []);
      } else if (best.length) {
        const ids = new Set(best.flatMap(x => x.members.map(m => m.itemId)));
        expect(exceptions[0].competingIds).toEqual([...ids, "wire"].sort());
      }
    }
  });

  it("never wraps intermediate signed sums, suffix bounds, distances or penalties", () => {
    const state = start(left(max), right(max, "a1"), right(1, "b1"), right(-1, "c1"));
    refused(() => propose(state, signed), "Overflow");
    const wide = { ...signed, maxVarianceMinor: String(max), maxGroupSize: 2 };
    expect(propose(start(left(max), right(min), right(1, "c")), wide).proposals).toEqual([]);
    expect(propose(start(left(1), right(min), right(1, "c")), wide).proposals).toEqual([]);
    const edge = start(left(-1), right(min), right(max, "c"));
    expect(kit.autoMatch({ ...input(edge), rules: [signed] }).state.items.every(x => x.openAmountMinor === "0")).toBe(true);
    for (const n of [min, max]) {
      const dated = start(left(n, "a", { dateMs: String(n) }), right(n, "b", { dateMs: String(n) }));
      expect(propose(dated, { ...date, maxDateWindowMs: String(max), maxVarianceMinor: String(max) }).proposals)
        .toHaveLength(1);
    }
  });
});

describe("same-side cancellations", () => {
  const bank = [allocation("deposit", 10000), allocation("nsf", -10000)];
  const net = { id: "net", sameSideCancellation: true, leftAllocations: bank, rightAllocations: [], variances: [] };
  const cutoff = { statementStartMinor: "0", statementEndMinor: "0", currency: "USD", cutoffMs: "10" };

  it("keeps the invoice open after a dishonored payment; undo restores both legs only before close", () => {
    const initial = start(left(10000, "deposit"), right(10000, "invoice"));
    const paid = clear(initial, { id: "paid", leftAllocations: [bank[0]], rightAllocations: [allocation("invoice", 10000)], variances: [] });
    const returned = kit.apply({ ...input(paid), edits: [
      { op: "unmatch", clearingId: "paid" }, { op: "addItems", items: [left(-10000, "nsf", { dateMs: "3" })] },
    ] }).state;
    expect(propose(returned, date).proposals).toHaveLength(1);
    const { state, diff } = kit.clear({ ...input(returned), group: net });
    expect(diff.recomputedDependents.map(x => x.element.named.key)).toEqual(["certificate", "open/deposit", "open/nsf", "proposals"]);
    expect(state.items.map(x => x.openAmountMinor)).toEqual(["0", "10000", "0"]);
    expect(propose(state, date).proposals).toEqual([]);
    expect(kit.toLedgerPostings({ state })).toEqual([]);
    expect(fromRows(toRows(state))).toEqual(state);
    expect(unmatch(state, "net").items).toEqual(returned.items);
    refused(() => kit.closePeriod({ ...input(state), ...cutoff, cutoffMs: "2" }), "CrossPeriod");
    const closed = kit.closePeriod({ ...input(state), ...cutoff });
    expect(closed.certificate).toMatchObject({ balanced: true, clearedLeftMinor: "0", exceptions: [],
      inTransit: [{ itemId: "invoice", openAmountMinor: "10000" }] });
    refused(() => unmatch(closed.state, "net"), "PeriodClosed");
    refused(() => clear(closed.state, { ...net, id: "again" }), "PeriodClosed");
    const forged = structuredClone(closed.state);
    delete forged.events[2].group.sameSideCancellation;
    refused(() => kit.validate({ state: forged }), "InvalidAllocation");
    const settled = kit.closePeriod({ ...input(paid), ...cutoff, statementEndMinor: "10000" });
    refused(() => unmatch(settled.state, "paid"), "PeriodClosed");
  });

  it("refuses implicit, unbalanced, cross-currency, fabricated or variance-offset cancellations", () => {
    const state = start(left(10000, "deposit"), left(-10000, "nsf"), right(10000, "invoice"));
    const { sameSideCancellation, ...implicit } = net;
    for (const [group, code] of [
      [implicit, "InvalidAllocation"], [{ ...net, sameSideCancellation: false }, "InvalidAllocation"],
      [{ ...net, sameSideCancellation: 1 }, "InvalidRequest"], [{ ...net, leftAllocations: [] }, "InvalidAllocation"],
      [{ ...net, leftAllocations: [bank[0], allocation("nsf", -9000)] }, "UnbalancedClearing"],
      [{ ...net, variances: [variance(1), variance(-1)] }, "InvalidVariance"],
      [{ ...net, leftAllocations: [bank[0]], rightAllocations: [allocation("invoice", 10000)] }, "InvalidAllocation"],
      [{ ...net, leftAllocations: [bank[0], allocation("invoice", -10000)] }, "WrongSide"],
    ]) refused(() => clear(state, group), code);
    refused(() => clear(start(left(10000, "deposit"), left(-10000, "nsf", { currency: "EUR" })), net), "CurrencyMismatch");
  });

  it("checks right-only cancellations against their own cutoff without locking ordinary transit", () => {
    const state = start(right(10000, "deposit"), right(-10000, "nsf", { dateMs: "3" }));
    const group = { ...net, leftAllocations: [], rightAllocations: bank };
    const cleared = clear(state, group);
    expect(kit.toLedgerPostings({ state: cleared })).toEqual([]);
    expect(unmatch(cleared, "net").items).toEqual(state.items);
    refused(() => kit.certificate({ state: cleared, period: { ...cutoff, cutoffMs: "2" } }), "CrossPeriod");
    const closed = kit.closePeriod({ ...input(cleared), ...cutoff });
    expect(closed.certificate.inTransit).toEqual([]);
    refused(() => unmatch(closed.state, "net"), "PeriodClosed");
    const transit = kit.closePeriod({ ...input(state), ...cutoff }).state;
    refused(() => clear(transit, group), "PeriodClosed");
  });
});

describe("conservation and period replay", () => {
  it("clears and unmatches balanced allocations regardless of intermediate signed overflow", () => {
    for (const n of [min, max]) {
      const state = start(left(n), right(n), right(1, "c"), right(-1, "d"));
      const offsets = [allocation("c", 1), allocation("d", -1)];
      for (const order of [offsets, offsets.toReversed()]) {
        const next = clear(state, { ...pair(n), rightAllocations: [allocation("b", n), ...order] });
        expect(next.items.map(row => row.openAmountMinor)).toEqual(["0", "0", "0", "0"]);
        expect(unmatch(next).items).toEqual(state.items);
      }
    }
  });

  it("certifies the same signed allocation and variance sums used to clear", () => {
    const state = start(left(max), left(1, "c"), left(-1, "d"), right(max));
    const cleared = clear(state, {
      ...pair(max), leftAllocations: [allocation("a", max), allocation("c", 1), allocation("d", -1)],
      variances: [variance(max), variance(1), variance(-1), variance(-max)],
    });
    const statement = { ...period, statementStartMinor: "0", statementEndMinor: String(max) };
    const closed = kit.closePeriod({ ...input(cleared), ...statement });
    expect(closed.certificate).toMatchObject({ balanced: true, clearedLeftMinor: String(max), varianceTotals: { fee: "0" } });
    expect(kit.fork({ state: closed.state }).state.events).toEqual(closed.state.events);
  });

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
